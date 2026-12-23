/**
 * Running more than one API instance (good-to-have G1).
 *
 * Off unless REDIS_URL is set; a single instance never touches Redis.
 *
 * What changes with N instances:
 *  - Fan-out: every event is PUBLISHed to Redis and every instance (including the sender)
 *    delivers it to its own sockets. A fan can be connected to any instance.
 *  - One writer: exactly one instance is the simulator "leader" for a match, chosen with a
 *    Redis lock (SET NX PX, renewed every few seconds). If it dies, the lock expires and
 *    another instance takes over and resumes from the state saved with the last ball, so
 *    seq continues without a gap.
 *  - Viewer count: each instance reports how many sockets it holds; the leader uses the
 *    total to decide whether to pause when nobody watches.
 *  - Commands: an admin "simulate" call or a viewer arriving on a follower instance is
 *    forwarded to the leader over Redis.
 */
const crypto = require('crypto');
const Redis = require('ioredis');

const LOCK_MS = 10000;
const BEAT_MS = 3000;
const CMD_TIMEOUT_MS = 5000;

// renew the lock only if we still hold it
const RENEW = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;

class Cluster {
  constructor({ url, matchId = 'demo', instanceId = process.env.INSTANCE_ID || crypto.randomBytes(3).toString('hex') }) {
    this.url = url;
    this.matchId = matchId;
    this.id = instanceId;
    this.pub = new Redis(url, { maxRetriesPerRequest: 2, lazyConnect: true });
    this.sub = new Redis(url, { maxRetriesPerRequest: 2, lazyConnect: true });
    this.isLeader = false;
    this.leaderId = null;
    this.totalViewers = 0;
    this.pending = new Map(); // command id -> {resolve, reject, timer}
    this.handlers = { onEvent: () => {}, onLead: () => {}, onLose: () => {}, onCommand: async () => null, localViewers: () => 0 };
    this.stats = { published: 0, received: 0, commandsSent: 0, commandsRun: 0, leaderChanges: 0 };
  }

  key(kind) {
    return `kb:${kind}:${this.matchId}`;
  }

  async start(handlers) {
    Object.assign(this.handlers, handlers);
    await Promise.all([this.pub.connect(), this.sub.connect()]);
    await this.sub.subscribe(this.key('events'), this.key('cmd'), `kb:reply:${this.id}`);
    this.sub.on('message', (channel, raw) => this.onMessage(channel, raw));
    await this.beat();
    this.timer = setInterval(() => this.beat().catch((e) => console.error('[cluster] beat:', e.message)), BEAT_MS);
    this.timer.unref();
    console.log(`[cluster] instance ${this.id} joined, leader: ${this.leaderId}${this.isLeader ? ' (me)' : ''}`);
  }

  /** Publish to every instance's sockets, this one included. */
  publish(matchId, event) {
    this.stats.published++;
    this.pub.publish(`kb:events:${matchId}`, JSON.stringify(event)).catch((e) => console.error('[cluster] publish:', e.message));
  }

  viewers() {
    return this.totalViewers;
  }

  onMessage(channel, raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (channel === this.key('events')) {
      this.stats.received++;
      this.handlers.onEvent(this.matchId, msg);
    } else if (channel === this.key('cmd')) {
      if (!this.isLeader) return; // only the leader runs commands
      this.stats.commandsRun++;
      Promise.resolve(this.handlers.onCommand(msg.cmd, msg.args || {}))
        .then((result) => ({ ok: true, result }), (e) => ({ ok: false, status: e.status || 500, code: e.code, message: e.message }))
        .then((reply) => msg.replyTo && this.pub.publish(msg.replyTo, JSON.stringify({ id: msg.id, ...reply })));
    } else if (channel === `kb:reply:${this.id}`) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(msg.id);
      msg.ok ? p.resolve(msg.result) : p.reject(Object.assign(new Error(msg.message), { status: msg.status, code: msg.code }));
    }
  }

  /** Ask the leader to run a command and wait for its answer (or fire and forget). */
  command(cmd, args = {}, { wait = true } = {}) {
    this.stats.commandsSent++;
    const id = crypto.randomBytes(6).toString('hex');
    const msg = JSON.stringify({ id, cmd, args, replyTo: wait ? `kb:reply:${this.id}` : null, from: this.id });
    if (!wait) {
      this.pub.publish(this.key('cmd'), msg).catch(() => {});
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error('The simulator leader did not answer in time'), { status: 503, code: 'leader_unavailable' }));
      }, CMD_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.pub.publish(this.key('cmd'), msg).catch((e) => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      });
    });
  }

  /** Every few seconds: report viewers, keep or try to take the leader lock, sum viewers. */
  async beat() {
    const lockKey = this.key('leader');
    await this.pub.set(`${this.key('viewers')}:${this.id}`, String(this.handlers.localViewers()), 'PX', LOCK_MS);

    let leading = false;
    if (this.isLeader) leading = (await this.pub.eval(RENEW, 1, lockKey, this.id, LOCK_MS)) === 1;
    if (!leading) leading = (await this.pub.set(lockKey, this.id, 'PX', LOCK_MS, 'NX')) === 'OK';
    this.leaderId = leading ? this.id : await this.pub.get(lockKey);

    if (leading && !this.isLeader) {
      this.isLeader = true;
      this.stats.leaderChanges++;
      console.log(`[cluster] ${this.id} is now the simulator leader`);
      await this.handlers.onLead();
    } else if (!leading && this.isLeader) {
      this.isLeader = false;
      this.stats.leaderChanges++;
      console.log(`[cluster] ${this.id} lost the leader lock, stopping the simulator`);
      this.handlers.onLose();
    }

    const keys = await this.pub.keys(`${this.key('viewers')}:*`);
    const counts = keys.length ? await this.pub.mget(keys) : [];
    this.totalViewers = counts.reduce((n, v) => n + (Number(v) || 0), 0);
  }

  info() {
    return { instanceId: this.id, leader: this.leaderId, isLeader: this.isLeader, totalViewers: this.totalViewers, ...this.stats };
  }

  async stop() {
    clearInterval(this.timer);
    if (this.isLeader) await this.pub.eval(`if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`, 1, this.key('leader'), this.id).catch(() => {});
    await this.pub.del(`${this.key('viewers')}:${this.id}`).catch(() => {});
    this.sub.disconnect();
    this.pub.disconnect();
  }
}

module.exports = { Cluster };
