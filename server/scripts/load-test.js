#!/usr/bin/env node
/**
 * Realtime load test, modelled on the evaluators' test:
 *   N clients (default 60: the brief tests 50, we test 20% above it) on the live link, every ball to every client within 1 s, plus reconnect replay.
 *
 * Usage: node scripts/load-test.js [baseUrl] [clients=60] [seconds]
 *   node scripts/load-test.js http://localhost:4000 60 30
 *   node scripts/load-test.js https://krikbuzz-api.onrender.com 60 60
 *
 * Latency per (ball, client) = client receive time - server broadcast time (ball.serverTs),
 * corrected for clock difference measured with ping/pong. We report the MAX, not the average:
 * the brief needs every ball at every client within 1 s.
 */
const WebSocket = require('ws');

const base = (process.argv[2] || 'http://localhost:4000').replace(/\/$/, '');
const N = Number(process.argv[3] || 60);
const SECONDS = Number(process.argv[4] || 30);
const wsBase = base.replace(/^http/, 'ws') + '/ws?matchId=demo';

function clockOffset(ws) {
  // offset = server clock - client clock, estimated from 5 ping/pong round trips
  return new Promise((resolve) => {
    const samples = [];
    const onMsg = (d) => {
      const m = JSON.parse(d);
      if (m.type !== 'pong') return;
      const now = Date.now();
      samples.push({ rtt: now - m.t, offset: m.serverTs - (m.t + now) / 2 });
      if (samples.length < 5) ws.send(JSON.stringify({ type: 'ping', t: Date.now() }));
      else {
        ws.off('message', onMsg);
        samples.sort((a, b) => a.rtt - b.rtt);
        resolve(samples[0]); // the fastest round trip gives the best estimate
      }
    };
    ws.on('message', onMsg);
    ws.send(JSON.stringify({ type: 'ping', t: Date.now() }));
  });
}

function client(id, since, offsetRef, stats) {
  return new Promise((resolve, reject) => {
    const url = since == null ? wsBase : `${wsBase}&since=${since}`;
    const ws = new WebSocket(url);
    const c = { id, ws, seqs: [], lastSeq: since };
    ws.on('open', () => resolve(c));
    ws.on('error', reject);
    ws.on('message', (d) => {
      const m = JSON.parse(d);
      if (m.type !== 'ball') return;
      c.seqs.push(m.seq);
      c.lastSeq = m.seq;
      if (!m.replay && m.serverTs) {
        const latency = Date.now() + offsetRef.offset - m.serverTs;
        stats.latencies.push(latency);
        stats.perBall[m.seq] = (stats.perBall[m.seq] || 0) + 1;
      }
    });
  });
}

const pct = (arr, p) => {
  const s = [...arr].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : NaN;
};

function checkContiguous(c) {
  for (let i = 1; i < c.seqs.length; i++) {
    if (c.seqs[i] !== c.seqs[i - 1] + 1) return `client ${c.id}: gap/dup between ${c.seqs[i - 1]} and ${c.seqs[i]}`;
  }
  return null;
}

(async () => {
  console.log(`Target ${base}  clients=${N}  duration=${SECONDS}s`);
  const health = await fetch(`${base}/api/health`).then((r) => r.json());
  if (health.status !== 'ok') throw new Error('health check failed');

  const probe = new WebSocket(wsBase);
  await new Promise((r, j) => { probe.on('open', r); probe.on('error', j); });
  const offsetRef = await clockOffset(probe);
  console.log(`clock offset ${offsetRef.offset.toFixed(1)} ms, best RTT ${offsetRef.rtt} ms`);
  probe.close();

  const stats = { latencies: [], perBall: {} };
  const t0 = Date.now();
  const clients = await Promise.all(Array.from({ length: N }, (_, i) => client(i, null, offsetRef, stats)));
  console.log(`${N} clients connected in ${Date.now() - t0} ms`);

  // phase 1: live fan-out
  await new Promise((r) => setTimeout(r, (SECONDS * 1000) / 2));

  // phase 2: drop 20% of clients, keep their last seq, reconnect after a few balls
  const dropped = clients.slice(0, Math.max(1, Math.floor(N / 5)));
  for (const c of dropped) c.ws.terminate();
  console.log(`dropped ${dropped.length} clients, reconnecting in 7 s with ?since=<lastSeq>`);
  await new Promise((r) => setTimeout(r, 7000));
  const reconnected = await Promise.all(dropped.map(async (c) => {
    const n = await client(c.id, c.lastSeq, offsetRef, stats);
    n.seqs = [...c.seqs]; // continue the same sequence history
    return n;
  }));
  await new Promise((r) => setTimeout(r, (SECONDS * 1000) / 2));

  const all = [...clients.slice(dropped.length), ...reconnected];
  for (const c of all) c.ws.close();

  const problems = all.map(checkContiguous).filter(Boolean);
  const balls = Object.keys(stats.perBall).length;
  const fullFanout = Object.values(stats.perBall).filter((n) => n >= N - dropped.length).length;
  const max = Math.max(...stats.latencies);
  const over1s = stats.latencies.filter((l) => l > 1000).length;

  console.log('\n--- results ---');
  console.log(`live balls observed      ${balls}`);
  console.log(`deliveries measured      ${stats.latencies.length}`);
  console.log(`latency p50 / p95 / p99  ${pct(stats.latencies, 50)} / ${pct(stats.latencies, 95)} / ${pct(stats.latencies, 99)} ms`);
  console.log(`latency MAX              ${max} ms   (deliveries over 1 s: ${over1s})`);
  console.log(`balls reaching all live  ${fullFanout}/${balls}`);
  console.log(`reconnect gaps/dups      ${problems.length ? problems.join('; ') : 'none, every client has a contiguous seq history'}`);
  const pass = max < 1000 && problems.length === 0;
  console.log(pass ? '\nPASS' : '\nFAIL');
  process.exit(pass ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
