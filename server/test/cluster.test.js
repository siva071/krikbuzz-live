/**
 * Two API instances sharing Postgres and Redis (good-to-have G1).
 * Needs a Redis: set TEST_REDIS_URL (CI starts one). Skipped otherwise.
 */
const request = require('supertest');
const WebSocket = require('ws');

const REDIS = process.env.TEST_REDIS_URL;
const maybe = REDIS ? describe : describe.skip;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

maybe('two instances', () => {
  let db, one, two, ports, leader, follower;

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/krikbuzz_test';
    process.env.ADMIN_EMAIL = 'admin@test.local';
    process.env.ADMIN_PASSWORD = 'admin-password';
    process.env.SIMULATOR_ALWAYS_ON = 'true';
    for (const k of ['NVIDIA_API_KEY', 'GROQ_API_KEY', 'GEMINI_API_KEY']) delete process.env[k];
    jest.resetModules();
    db = require('../src/db');
    await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    const Redis = require('ioredis');
    const r = new Redis(REDIS);
    await r.flushdb();
    r.disconnect();
    const { createServer } = require('../src/app');
    // one at a time, so the first one is sure to become the leader
    one = await createServer({ intervalMs: 60000, redisUrl: REDIS });
    const p1 = await one.start(0);
    two = await createServer({ intervalMs: 60000, redisUrl: REDIS });
    const p2 = await two.start(0);
    ports = [p1, p2];
    leader = one.cluster.isLeader ? one : two;
    follower = leader === one ? two : one;
  }, 30000);

  afterAll(async () => {
    for (const s of [one, two]) await s.stop().catch(() => {});
    await db.close();
  });

  const http = (s) => request(s.server);

  test('exactly one instance runs the simulator', () => {
    expect([one.cluster.isLeader, two.cluster.isLeader].filter(Boolean)).toHaveLength(1);
    expect(follower.sim.running).toBe(false);
    expect(leader.sim.running).toBe(true);
  });

  test('a ball bowled on the leader reaches sockets on both instances, in order', async () => {
    const since = (await http(follower).get('/api/matches')).body.matches[0].lastSeq;
    const got = [[], []];
    const sockets = ports.map((p, i) => {
      const ws = new WebSocket(`ws://127.0.0.1:${p}/ws?matchId=demo&since=${since}`);
      ws.on('message', (d) => { const m = JSON.parse(d); if (m.type === 'ball') got[i].push(m.seq); });
      return new Promise((res) => ws.on('open', () => res(ws)));
    });
    const open = await Promise.all(sockets);
    for (let i = 0; i < 3; i++) await leader.sim.bowl();
    await sleep(500);
    open.forEach((ws) => ws.close());
    expect(got[0]).toEqual([since + 1, since + 2, since + 3]);
    expect(got[1]).toEqual(got[0]);
  });

  test('admin simulate and predictions work through the follower', async () => {
    const admin = (await http(follower).post('/api/auth/login').send({ email: 'admin@test.local', password: 'admin-password' })).body.token;
    const sim = await http(follower).post('/api/matches/demo/simulate').set('Authorization', `Bearer ${admin}`).send({ action: 'next' });
    expect(sim.status).toBe(200);
    expect(sim.body.ball.type).toBe('ball');

    const fan = (await http(follower).post('/api/auth/signup').send({ email: 'cl@x.com', password: 'password1', name: 'CL' })).body.token;
    const w = (await http(follower).get('/api/matches/demo')).body.predictionWindow;
    const ok = await http(follower).post('/api/matches/demo/predictions').set('Authorization', `Bearer ${fan}`).send({ innings: w.innings, over: w.over, bucket: '6-10' });
    expect(ok.status).toBe(201);
    const dup = await http(follower).post('/api/matches/demo/predictions').set('Authorization', `Bearer ${fan}`).send({ innings: w.innings, over: w.over, bucket: '0-5' });
    expect(dup.status).toBe(409);
  });

  test('when the leader goes away the other instance takes over and seq continues', async () => {
    const lastSeq = (await http(follower).get('/api/matches')).body.matches[0].lastSeq;
    await leader.stop(); // releases the lock
    for (let i = 0; i < 20 && !follower.cluster.isLeader; i++) await sleep(300);
    expect(follower.cluster.isLeader).toBe(true);
    expect(follower.sim.running).toBe(true);
    const b = await follower.sim.bowl();
    expect(b.seq).toBe(lastSeq + 1);
  }, 15000);
});
