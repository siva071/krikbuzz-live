#!/usr/bin/env node
/**
 * Two-instance check (good-to-have G1). Start two API instances that share Postgres and Redis,
 * then run:   node scripts/cluster-check.js http://localhost:4101 http://localhost:4102 <adminEmail> <adminPassword> [leaderPid]
 *
 * Checks: both instances deliver the same balls in the same order; chat and admin commands
 * sent to the follower reach everyone; predictions on the follower lock and score correctly;
 * and, if the leader's pid is given, killing it hands the simulator to the other instance
 * with seq continuing and no gap.
 */
const WebSocket = require('ws');

const [A, B, adminEmail, adminPassword, leaderPid] = process.argv.slice(2);
if (!A || !B || !adminEmail || !adminPassword) {
  console.error('usage: cluster-check.js <urlA> <urlB> <adminEmail> <adminPassword> [leaderPid]');
  process.exit(2);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

async function api(base, path, { method = 'GET', token, body } = {}) {
  const res = await fetch(base + '/api' + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json };
}

function listen(base, since) {
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws?matchId=demo&since=${since}`);
  const got = { balls: [], chat: [], at: new Map() };
  ws.on('message', (d) => {
    const m = JSON.parse(d);
    if (m.type === 'ball') { got.balls.push(m.seq); got.at.set(m.seq, Date.now()); }
    if (m.type === 'chat') got.chat.push(m.text);
  });
  return { ws, got, open: new Promise((r) => ws.on('open', r)) };
}

const consecutive = (seqs) => seqs.every((s, i) => i === 0 || s === seqs[i - 1] + 1);

(async () => {
  const hA = (await api(A, '/health/details')).body.cluster;
  const hB = (await api(B, '/health/details')).body.cluster;
  check('both instances joined the same cluster', hA && hB && hA.leader === hB.leader, `leader ${hA?.leader}`);
  const [leaderUrl, followerUrl] = hA.isLeader ? [A, B] : [B, A];

  const start = (await api(A, '/matches')).body.matches[0].lastSeq;
  const a = listen(A, start);
  const b = listen(B, start);
  await Promise.all([a.open, b.open]);
  await sleep(6000);

  const common = a.got.balls.filter((s) => b.got.balls.includes(s));
  check('instance A delivers every ball in order', a.got.balls.length >= 5 && consecutive(a.got.balls), `${a.got.balls.length} balls`);
  check('instance B delivers the same balls in the same order', JSON.stringify(a.got.balls.slice(0, common.length)) === JSON.stringify(b.got.balls.slice(0, common.length)) && common.length >= 5);
  const spread = common.map((s) => Math.abs(a.got.at.get(s) - b.got.at.get(s)));
  check('cross-instance delivery spread under 1 s', spread.every((x) => x < 1000), `max ${Math.max(...spread)} ms`);
  const total = (await api(leaderUrl, '/health/details')).body.cluster.totalViewers;
  check('leader counts viewers on every instance', total >= 2, `${total} viewers`);

  // fan signs up and predicts through the FOLLOWER (database-atomic path)
  const email = `cluster${Date.now()}@test.local`;
  const fan = (await api(followerUrl, '/auth/signup', { method: 'POST', body: { email, password: 'password1', name: 'Cluster Fan' } })).body.token;
  let w = null;
  for (let i = 0; i < 40 && !w; i++) { w = (await api(followerUrl, '/matches/demo')).body.predictionWindow; if (!w) await sleep(300); }
  const p1 = await api(followerUrl, '/matches/demo/predictions', { method: 'POST', token: fan, body: { innings: w.innings, over: w.over, bucket: '6-10' } });
  check('prediction accepted on the follower', p1.status === 201, `${p1.status} over ${w.over}`);
  const p2 = await api(followerUrl, '/matches/demo/predictions', { method: 'POST', token: fan, body: { innings: w.innings, over: w.over, bucket: '0-5' } });
  check('second pick for the same over rejected', p2.status === 409, p2.body?.error?.code);
  const p3 = await api(followerUrl, '/matches/demo/predictions', { method: 'POST', token: fan, body: { innings: w.innings, over: Math.max(0, w.over - 1), bucket: '0-5' } });
  check('pick for an over that already started rejected', w.over === 0 || p3.status === 409, p3.status);

  // chat on the follower reaches a fan on the leader
  await api(followerUrl, '/matches/demo/chat', { method: 'POST', token: fan, body: { text: 'hello from the other instance' } });
  await sleep(800);
  const leaderListener = leaderUrl === A ? a : b;
  check('chat sent to the follower reaches fans on the leader', leaderListener.got.chat.includes('hello from the other instance'));

  // admin command on the follower is forwarded to the leader
  const admin = (await api(followerUrl, '/auth/login', { method: 'POST', body: { email: adminEmail, password: adminPassword } })).body.token;
  const sim = await api(followerUrl, '/matches/demo/simulate', { method: 'POST', token: admin, body: { action: 'next' } });
  check('admin simulate on the follower runs on the leader', sim.status === 200 && sim.body.ball?.type === 'ball', `seq ${sim.body?.ball?.seq}`);

  // wait for the predicted over to end and be scored by the leader
  let scored = null;
  for (let i = 0; i < 60 && !scored; i++) {
    const mine = (await api(followerUrl, '/matches/demo/predictions/me', { token: fan })).body.predictions || [];
    const p = mine.find((x) => x.over === w.over && x.innings === w.innings);
    if (p && p.points != null) scored = p;
    else await sleep(1000);
  }
  check('follower prediction scored by the leader after the over', scored != null, scored ? `${scored.points} pts, ${scored.actualRuns ?? scored.actual_runs} runs` : 'not scored');

  if (leaderPid) {
    const before = b.got.balls.length + a.got.balls.length;
    const survivor = leaderUrl === A ? b : a;
    const survivorUrl = followerUrl;
    process.kill(Number(leaderPid), 'SIGKILL');
    const t0 = Date.now();
    let took = null;
    for (let i = 0; i < 40 && !took; i++) {
      await sleep(500);
      const c = (await api(survivorUrl, '/health/details')).body.cluster;
      if (c.isLeader) took = Date.now() - t0;
    }
    check('other instance takes over the simulator after the leader dies', took != null, `${took} ms`);
    const n = survivor.got.balls.length;
    await sleep(5000);
    const after = survivor.got.balls.slice(n - 1);
    check('balls keep coming after failover', survivor.got.balls.length > n, `${survivor.got.balls.length - n} new`);
    check('seq continues with no gap or repeat across the failover', consecutive(survivor.got.balls), `${survivor.got.balls.slice(-6).join(',')}`);
    void before; void after;
  }

  a.ws.close();
  b.ws.close();
  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
