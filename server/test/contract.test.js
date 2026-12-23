/**
 * Contract tests: the exact endpoints and shapes the evaluators' tests use.
 * Needs a Postgres in TEST_DATABASE_URL (a throwaway local database).
 */
const request = require('supertest');
const WebSocket = require('ws');
const { setup } = require('./helpers');

let ctx;
beforeAll(async () => (ctx = await setup({ intervalMs: 60000 }))); // timer effectively off; we bowl manually
afterAll(async () => ctx.teardown());

const api = () => request(ctx.server.server);

function collect(url, until) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const msgs = [];
    const t = setTimeout(() => { ws.terminate(); reject(new Error('timeout; got ' + JSON.stringify(msgs.map((m) => m.type)))); }, 8000);
    ws.on('message', (d) => {
      const m = JSON.parse(d);
      msgs.push(m);
      if (until(m, msgs)) { clearTimeout(t); ws.close(); resolve(msgs); }
    });
    ws.on('error', reject);
  });
}

describe('health and auth', () => {
  test('GET /api/health', async () => {
    const r = await api().get('/api/health');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'ok' });
  });

  test('signup then login return token + user, role is always fan', async () => {
    const s = await api().post('/api/auth/signup').send({ email: 'Fan1@x.com', password: 'password1', name: 'Fan One', role: 'admin' });
    expect(s.status).toBe(201);
    expect(s.body.token).toEqual(expect.any(String));
    expect(s.body.user).toMatchObject({ email: 'Fan1@x.com', name: 'Fan One', role: 'fan' });
    expect(s.body.user.password_hash).toBeUndefined();

    const l = await api().post('/api/auth/login').send({ email: 'fan1@x.com', password: 'password1' });
    expect(l.status).toBe(200);
    expect(l.body.user.role).toBe('fan');

    expect((await api().post('/api/auth/login').send({ email: 'fan1@x.com', password: 'nope-nope' })).status).toBe(401);
    expect((await api().post('/api/auth/signup').send({ email: 'fan1@x.com', password: 'password1', name: 'Dup' })).status).toBe(409);
    expect((await api().post('/api/auth/signup').send({ email: 'bad', password: 'password1', name: 'X' })).status).toBe(400);
  });

  test('simulate is admin only, enforced on the server', async () => {
    const fan = await ctx.fan('fan-sim@x.com');
    expect((await api().post('/api/matches/demo/simulate').send({})).status).toBe(401);
    expect((await api().post('/api/matches/demo/simulate').set('Authorization', `Bearer ${fan}`).send({})).status).toBe(403);
    const ok = await api().post('/api/matches/demo/simulate').set('Authorization', `Bearer ${ctx.adminToken}`).send({ action: 'next' });
    expect(ok.status).toBe(200);
    expect(ok.body.ball.type).toBe('ball');
  });
});

describe('live feed and replay', () => {
  test('GET /api/matches lists demo', async () => {
    const r = await api().get('/api/matches');
    expect(r.body.matches.map((m) => m.id)).toContain('demo');
  });

  test('balls?since returns every ball after seq, in order', async () => {
    for (let i = 0; i < 5; i++) await ctx.server.sim.bowl();
    const all = (await api().get('/api/matches/demo/balls?since=0')).body.balls;
    expect(all.length).toBeGreaterThanOrEqual(5);
    all.forEach((b, i) => i && expect(b.seq).toBe(all[i - 1].seq + 1));
    const mid = all[1].seq;
    const after = (await api().get(`/api/matches/demo/balls?since=${mid}`)).body.balls;
    expect(after[0].seq).toBe(mid + 1);
    expect(after.length).toBe(all.length - 2);
    expect((await api().get('/api/matches/demo/balls?since=-1')).status).toBe(400);
    expect((await api().get('/api/matches/nope/balls?since=0')).status).toBe(404);
  });

  test('WebSocket replays missed balls in order, then goes live without gaps or duplicates', async () => {
    const before = (await api().get('/api/matches/demo/balls?since=0')).body.balls;
    const since = before[0].seq; // pretend we only saw the first ball
    const target = before[before.length - 1].seq + 3;

    const done = collect(`${ctx.wsUrl}?matchId=demo&since=${since}`, (m) => m.type === 'ball' && m.seq >= target);
    // bowl live balls while the replay may still be running: this is the race the hub handles
    await new Promise((r) => setTimeout(r, 20));
    for (let i = 0; i < 3; i++) await ctx.server.sim.bowl();
    const msgs = await done;

    const seqs = msgs.filter((m) => m.type === 'ball').map((m) => m.seq);
    expect(seqs[0]).toBe(since + 1);
    seqs.forEach((s, i) => i && expect(s).toBe(seqs[i - 1] + 1)); // strictly consecutive
    expect(msgs[0].type).toBe('hello');
    const doneIdx = msgs.findIndex((m) => m.type === 'replay_done');
    expect(doneIdx).toBeGreaterThan(0);
    msgs.slice(1, doneIdx).forEach((m) => expect(m.replay).toBe(true));
    // contract: only "type":"ball" messages carry seq, so the seq stream a client sees is strictly increasing
    const withSeq = msgs.filter((m) => m.seq !== undefined);
    withSeq.forEach((m, i) => {
      expect(m.type).toBe('ball');
      expect(Number.isInteger(m.seq)).toBe(true);
      if (i) expect(m.seq).toBeGreaterThan(withSeq[i - 1].seq);
    });
  });

  test('unknown match is rejected', async () => {
    const msgs = await collect(`${ctx.wsUrl}?matchId=nope&since=0`, (m) => m.type === 'error');
    expect(msgs[0].code).toBe('not_found');
  });

  test('catch-up capsule summarises missed balls', async () => {
    const r = await api().get('/api/matches/demo/catchup?since=0');
    expect(r.body.capsule.balls).toBeGreaterThan(0);
    expect(r.body.capsule.scoreNow).toMatch(/\d+\/\d+ \(\d+\.\d\)/);
  });
});

describe('predictions', () => {
  test('one per fan per over, locked once the over starts, scored after it', async () => {
    const token = await ctx.fan('predictor@x.com');
    const auth = { Authorization: `Bearer ${token}` };
    let w = (await api().get('/api/matches/demo')).body.predictionWindow;
    expect(w).toEqual(expect.objectContaining({ innings: expect.any(Number), over: expect.any(Number) }));

    const ok = await api().post('/api/matches/demo/predictions').set(auth).send({ innings: w.innings, over: w.over, bucket: '6-10' });
    expect(ok.status).toBe(201);
    const dup = await api().post('/api/matches/demo/predictions').set(auth).send({ innings: w.innings, over: w.over, bucket: '0-5' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('already_predicted');
    expect((await api().post('/api/matches/demo/predictions').set(auth).send({ innings: w.innings, over: w.over, bucket: '7' })).status).toBe(400);

    // bowl until the predicted over has started: it must now be locked for everyone
    while (ctx.server.sim.predictionWindow() && ctx.server.sim.predictionWindow().over <= w.over && ctx.server.sim.state.innings === w.innings) {
      await ctx.server.sim.bowl({ runs: 1 });
    }
    const other = await ctx.fan('late@x.com');
    const late = await api().post('/api/matches/demo/predictions').set({ Authorization: `Bearer ${other}` }).send({ innings: w.innings, over: w.over, bucket: '0-5' });
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('prediction_locked');

    // finish that over, then the leaderboard has the fan
    while (ctx.server.sim.state.innings === w.innings && Math.floor(ctx.server.sim.state.legalBalls / 6) <= w.over) {
      await ctx.server.sim.bowl({ runs: 1 });
    }
    await new Promise((r) => setTimeout(r, 300)); // scoring runs right after the over_end event
    const lb = (await api().get('/api/matches/demo/leaderboard')).body.leaderboard;
    const me = lb.find((x) => x.name === 'predictor');
    expect(me).toBeTruthy();
    expect(me.points).toBe(10); // six singles = 6 runs = bucket 6-10

    // the fan's own dashboard numbers
    const mine = (await api().get('/api/matches/demo/predictions/me').set(auth)).body;
    expect(mine.stats).toEqual(expect.objectContaining({ gamePoints: 10, gameRank: 1, totalPoints: 10, scored: 1, exact: 1, close: 0 }));
  });
});

describe('chat', () => {
  test('rate limit 5 per 10 s, abuse blocked with 422', async () => {
    const token = await ctx.fan('chatter@x.com');
    const auth = { Authorization: `Bearer ${token}` };
    expect((await api().post('/api/matches/demo/chat').set(auth).send({ text: 'you bastard' })).status).toBe(422);
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await api().post('/api/matches/demo/chat').set(auth).send({ text: `msg ${i}` })).status);
    expect(codes.slice(0, 4)).toEqual([201, 201, 201, 201]); // the blocked message above counted as 1 of 5
    expect(codes[5]).toBe(429);
    expect((await api().post('/api/matches/demo/chat').send({ text: 'hi' })).status).toBe(401);
  });
});

describe('ask the match', () => {
  test('answers from data and refuses what it cannot know', async () => {
    const token = await ctx.fan('asker@x.com');
    const auth = { Authorization: `Bearer ${token}` };
    const a = await api().post('/api/matches/demo/ask').set(auth).send({ question: 'Who is the top scorer?' });
    expect(a.status).toBe(200);
    expect(a.body.answer).toEqual(expect.any(String));
    expect(a.body.refused).toBe(false);
    const b = await api().post('/api/matches/demo/ask').set(auth).send({ question: 'What will the weather be tomorrow?' });
    expect(b.body.refused).toBe(true);
  });
});

describe('match length', () => {
  test('simulator and match row always agree on max overs', async () => {
    const m = (await api().get('/api/matches/demo')).body.match;
    expect(m.maxOvers).toBe(ctx.server.sim.state.maxOvers);
    expect(ctx.server.sim.state.legalBalls).toBeLessThanOrEqual(m.maxOvers * 6);
  });
});
