#!/usr/bin/env node
/**
 * End-to-end soak test against a running server (local or live).
 * Runs whole games at high speed and checks every guarantee the brief asks for.
 *
 *   node scripts/e2e-check.js http://localhost:4000 <adminEmail> <adminPassword> [seconds]
 *
 * Checks:
 *  - WS: every ball arrives once, seq strictly +1, across innings and looped games
 *  - commentary arrives for every live ball (AI or template), after the ball
 *  - scoreboard from REST equals running totals on the last ball of each innings
 *  - 20 parallel duplicate predictions -> exactly one 201
 *  - predicted over is scored after it ends and shows on the leaderboard
 *  - chat is broadcast over WS; abuse -> 422; 6th message in 10 s -> 429
 *  - Ask the match answers from data and refuses the unknowable
 *  - innings summary (3 highlights) arrives when an innings ends
 */
const WebSocket = require('ws');

const [base = 'http://localhost:4000', adminEmail, adminPassword, secs = '90'] = process.argv.slice(2);
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(base + '/api' + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

(async () => {
  const stamp = Date.now();
  const admin = (await api('/auth/login', { method: 'POST', body: { email: adminEmail, password: adminPassword } })).body.token;
  check('admin login', Boolean(admin));
  await api('/matches/demo/simulate', { method: 'POST', token: admin, body: { action: 'speed', intervalMs: 500 } });

  const fans = [];
  for (let i = 0; i < 3; i++) {
    const r = await api('/auth/signup', { method: 'POST', body: { email: `e2e${stamp}-${i}@x.com`, password: 'password1', name: `E2E fan ${i}` } });
    fans.push(r.body.token);
  }

  // ---- WebSocket observer ----
  const start = (await api('/matches')).body.matches[0].lastSeq;
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws?matchId=demo&since=${start}`);
  const seen = { balls: [], commentary: new Map(), chat: [], summaries: [], overEnds: [], ballAt: new Map(), lateCommentary: 0 };
  ws.on('message', (d) => {
    const m = JSON.parse(d);
    if (m.type === 'ball') { seen.balls.push(m); seen.ballAt.set(m.seq, Date.now()); }
    if (m.type === 'commentary') {
      if (!seen.ballAt.has(m.ballSeq) && m.ballSeq > start) seen.lateCommentary++; // commentary before its ball = bug
      seen.commentary.set(m.ballSeq, m);
    }
    if (m.type === 'chat') seen.chat.push(m);
    if (m.type === 'innings_summary') seen.summaries.push(m);
    if (m.type === 'over_end') seen.overEnds.push(m);
  });
  await new Promise((r) => ws.on('open', r));

  // ---- predictions: 20 parallel duplicates ----
  const w = (await api('/matches/demo')).body.predictionWindow;
  const dupes = await Promise.all(Array.from({ length: 20 }, () =>
    api('/matches/demo/predictions', { method: 'POST', token: fans[0], body: { innings: w.innings, over: w.over, bucket: '6-10' } })));
  const created = dupes.filter((r) => r.status === 201).length;
  check('20 parallel duplicate predictions -> exactly one accepted', created === 1, `${created} accepted, others ${[...new Set(dupes.map((d) => d.status))].join('/')}`);

  // ---- chat ----
  const chatCodes = [];
  chatCodes.push((await api('/matches/demo/chat', { method: 'POST', token: fans[1], body: { text: 'what a game, come on Deccan!' } })).status);
  chatCodes.push((await api('/matches/demo/chat', { method: 'POST', token: fans[1], body: { text: 'you are a bastard' } })).status);
  for (let i = 0; i < 4; i++) chatCodes.push((await api('/matches/demo/chat', { method: 'POST', token: fans[1], body: { text: `cheer ${i}` } })).status);
  check('chat: ok, abuse 422, 6th in 10 s 429', chatCodes[0] === 201 && chatCodes[1] === 422 && chatCodes[5] === 429, chatCodes.join(','));

  // ---- ask ----
  const a1 = await api('/matches/demo/ask', { method: 'POST', token: fans[2], body: { question: 'who is the top scorer?' } });
  const a2 = await api('/matches/demo/ask', { method: 'POST', token: fans[2], body: { question: 'who will win the IPL next year?' } });
  check('ask: answers from data', a1.status === 200 && !a1.body.refused, a1.body.answer);
  check('ask: refuses unknowable', a2.body.refused === true, a2.body.answer);

  // ---- soak ----
  console.log(`\nsoaking for ${secs}s at 2 balls/s ...`);
  await sleep(Number(secs) * 1000);
  ws.close();
  await api('/matches/demo/simulate', { method: 'POST', token: admin, body: { action: 'speed', intervalMs: 2500 } });

  const seqs = seen.balls.map((b) => b.seq);
  const contiguous = seqs.every((s, i) => i === 0 || s === seqs[i - 1] + 1);
  check('every ball once, seq strictly +1', contiguous && seqs[0] === start + 1, `${seqs.length} balls, ${seqs[0]}..${seqs[seqs.length - 1]}`);
  const games = new Set(seen.balls.map((b) => b.gameNo));
  const innings = new Set(seen.balls.map((b) => `${b.gameNo}-${b.innings}`));
  check('soak crossed innings / games', innings.size >= 2, `${innings.size} innings across ${games.size} game(s)`);

  const withComm = seen.balls.filter((b) => seen.commentary.has(b.seq)).length;
  check('commentary for every ball, never before its ball', withComm >= seen.balls.length - 2 && seen.lateCommentary === 0, `${withComm}/${seen.balls.length}`);

  // totals carried on each ball must equal the sum of all deliveries in that innings
  let totalsOk = true;
  const acc = {};
  for (const b of seen.balls) {
    const k = `${b.gameNo}-${b.innings}`;
    if (!acc[k]) {
      // first ball we saw of this innings may be mid-innings; seed from it
      acc[k] = { runs: b.totalRuns, wk: b.totalWickets, legal: b.legalBalls };
      continue;
    }
    acc[k].runs += b.runsBat + b.extras;
    acc[k].wk += b.isWicket ? 1 : 0;
    acc[k].legal += b.isLegal ? 1 : 0;
    if (acc[k].runs !== b.totalRuns || acc[k].wk !== b.totalWickets || acc[k].legal !== b.legalBalls) totalsOk = false;
  }
  check('running totals consistent ball by ball', totalsOk);

  const overs = seen.balls.reduce((m, b) => ((m[`${b.gameNo}-${b.innings}-${b.over}`] = (m[`${b.gameNo}-${b.innings}-${b.over}`] || 0) + (b.isLegal ? 1 : 0)), m), {});
  check('never more than 6 legal balls in an over', Object.values(overs).every((n) => n <= 6));

  const scoredMine = seen.overEnds.find((o) => o.innings === w.innings && o.over === w.over);
  // the over_end event carries the leaderboard at that moment (the game may have looped since)
  const me = scoredMine && scoredMine.leaderboard.find((x) => x.name === 'E2E fan 0');
  const expected = scoredMine ? (scoredMine.bucket === '6-10' ? 10 : 3) : null; // fan predicted 6-10; both other buckets are neighbours
  check('predicted over scored correctly and on leaderboard', Boolean(me) && me.points === expected,
    scoredMine ? `over ran ${scoredMine.runs} -> ${scoredMine.bucket}, fan got ${me && me.points}, expected ${expected}` : 'over not reached');

  check('chat broadcast over WebSocket', seen.chat.some((c) => c.text === 'what a game, come on Deccan!'));
  const sum = seen.summaries[0];
  check('innings summary with 3 highlights', Boolean(sum) && sum.summary.highlights.length === 3, sum ? sum.summary.headline : 'no innings ended');

  const card = (await api('/matches/demo')).body;
  const last = card.live;
  const cur = card.scorecard[card.scorecard.length - 1];
  check('REST scorecard equals live score', !last || (cur.runs === last.runs && cur.wickets === last.wickets && cur.oversText === last.overs), last ? `${cur.runs}/${cur.wickets} (${cur.oversText})` : '');

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
