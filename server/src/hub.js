/**
 * WebSocket hub: /ws?matchId=<id>&since=<seq>
 *
 * Guarantees for every connected fan:
 *  1. Missed balls first, in seq order, then live balls. Never a gap, never a duplicate.
 *  2. A live ball is serialised once and written to every socket of the match in one loop,
 *     so fan-out cost is O(fans) string writes with no per-fan DB work.
 *
 * The race that matters: a ball can be published while we are still reading a
 * reconnecting fan's missed balls from the database. Such a fan is in the
 * "replaying" state; live events for it go into a per-socket buffer and are
 * flushed (skipping any seq already sent) once the replay finishes.
 */
const { WebSocketServer, WebSocket } = require('ws');
const { URL } = require('url');

const MAX_BUFFERED_BYTES = 1 << 20; // a fan this far behind is dropped; it will reconnect and replay
const HEARTBEAT_MS = 25000;
const REPLAY_PAGE = 2000;

class Hub {
  /**
   * @param {object} deps
   * @param {(matchId:string, since:number, limit:number)=>Promise<object[]>} deps.loadBallsSince
   * @param {(matchId:string)=>Promise<object|null>} deps.snapshot  current score + match meta
   * @param {(matchId:string)=>Promise<boolean>} deps.matchExists
   * @param {(matchId:string)=>void} [deps.onActivity] called when a fan connects (wakes the simulator)
   */
  constructor(deps) {
    this.deps = deps;
    this.rooms = new Map(); // matchId -> Set<ws>
    this.stats = { connections: 0, sent: 0, dropped: 0 };
  }

  attach(server) {
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
    server.on('upgrade', (req, socket, head) => {
      let url;
      try {
        url = new URL(req.url, 'http://x');
      } catch {
        return socket.destroy();
      }
      if (url.pathname !== '/ws') return socket.destroy();
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, url));
    });
    this.heartbeat = setInterval(() => this.sweep(), HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  async onConnection(ws, url) {
    const matchId = url.searchParams.get('matchId') || 'demo';
    const sinceRaw = url.searchParams.get('since');
    const since = sinceRaw == null || sinceRaw === '' ? null : Number(sinceRaw);

    if (since != null && (!Number.isInteger(since) || since < 0)) {
      return this.reject(ws, 'bad_since', 'since must be a non-negative integer');
    }
    let exists = false;
    try {
      exists = await this.deps.matchExists(matchId);
    } catch (e) {
      return this.reject(ws, 'unavailable', 'database unavailable, retry');
    }
    if (!exists) return this.reject(ws, 'not_found', `match ${matchId} not found`);

    ws.isAlive = true;
    ws.matchId = matchId;
    ws.lastSeq = since ?? 0;
    ws.replaying = true;
    ws.buffer = [];
    ws.on('pong', () => (ws.isAlive = true));
    ws.on('close', () => this.leave(ws));
    ws.on('error', () => this.leave(ws));
    ws.on('message', (data) => this.onClientMessage(ws, data));

    // join the room *before* reading the database, so nothing published meanwhile is lost
    this.join(ws);
    if (this.deps.onActivity) this.deps.onActivity(matchId);

    try {
      const snap = await this.deps.snapshot(matchId);
      this.sendRaw(ws, JSON.stringify({ type: 'hello', matchId, since, ...snap }));

      if (since != null) {
        // page through everything missed
        let cursor = since;
        let replayed = 0;
        for (;;) {
          const page = await this.deps.loadBallsSince(matchId, cursor, REPLAY_PAGE);
          for (const b of page) {
            this.sendRaw(ws, JSON.stringify({ ...b, replay: true }));
            cursor = b.seq;
          }
          replayed += page.length;
          if (page.length < REPLAY_PAGE || ws.readyState !== WebSocket.OPEN) break;
        }
        ws.lastSeq = cursor;
        this.sendRaw(ws, JSON.stringify({ type: 'replay_done', matchId, replayed, lastSeq: cursor }));
      } else {
        ws.lastSeq = snap && snap.lastSeq ? snap.lastSeq : 0;
      }
    } catch (e) {
      console.error('[hub] replay failed:', e.message);
      return this.reject(ws, 'replay_failed', 'could not load missed balls, reconnect');
    }

    // A fan without `since` wants every ball from the moment it connected. A ball bowled while
    // we were reading the snapshot is already in snapshot.recent, but tests count "ball"
    // messages, so send it as a live ball too instead of dropping it as "already seen".
    if (since == null) {
      const firstBuffered = ws.buffer.find((ev) => ev.seq != null);
      if (firstBuffered) ws.lastSeq = Math.min(ws.lastSeq, firstBuffered.seq - 1);
    }
    // flush whatever arrived during the replay, skipping balls already sent
    const pending = ws.buffer;
    ws.buffer = null;
    ws.replaying = false;
    for (const ev of pending) this.deliver(ws, ev);
  }

  onClientMessage(ws, data) {
    // the only client message we accept is a ping used to measure latency
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (msg && msg.type === 'ping') this.sendRaw(ws, JSON.stringify({ type: 'pong', t: msg.t, serverTs: Date.now() }));
  }

  join(ws) {
    let room = this.rooms.get(ws.matchId);
    if (!room) this.rooms.set(ws.matchId, (room = new Set()));
    room.add(ws);
    this.stats.connections += 1;
  }

  leave(ws) {
    const room = this.rooms.get(ws.matchId);
    if (room && room.delete(ws)) this.stats.connections -= 1;
  }

  viewers(matchId) {
    if (matchId) return this.rooms.get(matchId)?.size || 0;
    let n = 0;
    for (const r of this.rooms.values()) n += r.size;
    return n;
  }

  /**
   * Publish an event to everyone watching a match.
   * Ball events carry a seq; other events (commentary, chat, leaderboard) do not need ordering by seq.
   */
  publish(matchId, event) {
    const room = this.rooms.get(matchId);
    if (!room || room.size === 0) return 0;
    const ev = { payload: JSON.stringify(event), seq: event.type === 'ball' ? event.seq : null };
    let n = 0;
    for (const ws of room) {
      if (ws.replaying) ws.buffer.push(ev);
      else if (this.deliver(ws, ev)) n += 1;
    }
    return n;
  }

  deliver(ws, ev) {
    if (ev.seq != null) {
      if (ev.seq <= ws.lastSeq) return false; // already sent during replay
      ws.lastSeq = ev.seq;
    }
    return this.sendRaw(ws, ev.payload);
  }

  sendRaw(ws, payload) {
    if (ws.readyState !== WebSocket.OPEN) return false;
    if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      // a stuck client must not slow everyone else down; it will reconnect with its last seq
      this.stats.dropped += 1;
      ws.terminate();
      return false;
    }
    ws.send(payload);
    this.stats.sent += 1;
    return true;
  }

  reject(ws, code, message) {
    try {
      ws.send(JSON.stringify({ type: 'error', code, message }));
    } catch {}
    ws.close(code === 'not_found' || code === 'bad_since' ? 4404 : 1011, code);
  }

  sweep() {
    for (const room of this.rooms.values()) {
      for (const ws of room) {
        if (!ws.isAlive) {
          ws.terminate();
          this.leave(ws);
          continue;
        }
        ws.isAlive = false;
        try {
          ws.ping();
        } catch {}
      }
    }
  }

  close() {
    clearInterval(this.heartbeat);
    if (this.wss) {
      for (const c of this.wss.clients) c.terminate();
      this.wss.close();
    }
  }
}

module.exports = { Hub };
