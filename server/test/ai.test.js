// No API keys in tests: every AI path must fall back to deterministic, grounded output.
delete process.env.NVIDIA_API_KEY;
delete process.env.GROQ_API_KEY;
delete process.env.GEMINI_API_KEY;
const ai = require('../src/ai');
const c = require('../src/cricket');

function playedGame() {
  const r = c.rng(99);
  let s = c.newGame(1, 5);
  const balls = [];
  for (let i = 0; i < 40; i++) {
    const o = c.nextDelivery(s, r);
    balls.push(o.ball);
    s = o.state;
  }
  return balls;
}

describe('grounding', () => {
  test('rejects text containing numbers not in the facts', () => {
    const facts = { runs: 42, wickets: 3 };
    expect(ai.isGrounded('They are 42 for 3', facts)).toBe(true);
    expect(ai.isGrounded('They are 45 for 3', facts)).toBe(false);
  });
});

describe('Ask the match', () => {
  const balls = playedGame();
  const facts = ai.matchFacts({ title: 'T', max_overs: 5 }, c.scoreboard(balls));

  test('top scorer comes from stored data', async () => {
    const res = await ai.ask('Who is the top scorer?', facts);
    const top = facts.innings[0].batters.slice().sort((a, b) => b.runs - a.runs)[0];
    expect(res.answer).toContain(top.name);
    expect(res.answer).toContain(String(top.runs));
    expect(ai.isGrounded(res.answer, facts)).toBe(true);
  });

  test.each([
    'Who will win the next World Cup?',
    'How many centuries has the opener scored in his career?',
    'What was the score in the last match?',
  ])('refuses what the data cannot answer: %s', async (q) => {
    const res = await ai.ask(q, facts);
    expect(res.refused).toBe(true);
    expect(res.answer).toBe(ai.REFUSAL);
  });

  test('best economy and the chase are answered from computed facts', async () => {
    const eco = await ai.ask('Which bowler has the best economy?', facts);
    expect(eco.refused).toBe(false);
    expect(eco.answer).toMatch(/best economy/);
    expect(ai.isGrounded(eco.answer, facts)).toBe(true);
    const chase = facts.innings.find((i) => i.target);
    if (chase) {
      expect(chase.runsNeeded).toBe(Math.max(0, chase.target - chase.runs));
      const need = await ai.ask('How many runs are needed to win?', facts);
      expect(ai.isGrounded(need.answer, facts)).toBe(true);
    }
  });

  test('still answers in-scope questions that mention score', async () => {
    const res = await ai.ask("What's the score?", facts);
    expect(res.refused).toBe(false);
  });
});

describe('commentary', () => {
  test('falls back to a factual template and never blocks', async () => {
    const [b] = playedGame();
    const res = await ai.commentary({ ...b, runsBat: 6, isWicket: false, extraType: null }, { useAi: true });
    expect(res.source).toBe('auto');
    expect(res.text).toMatch(/SIX/);
  });
});

describe('moderation', () => {
  test.each(['you are a f*ck1ng idiot b1tch', 'go die', 'kill yourself', 'I will find you and hurt you, you worthless trash'])('blocks %s', async (t) => {
    expect((await ai.moderate(t)).blocked).toBe(true);
  });
  test.each(['What a shot!', 'die-hard Deccan fan here', 'grand idea to bowl spin'])('allows %s', async (t) => {
    expect((await ai.moderate(t)).blocked).toBe(false);
  });
});

describe('AI request budget', () => {
  test('commentary leaves a reserve so Ask and moderation are never starved', async () => {
    jest.resetModules();
    process.env.GROQ_API_KEY = 'test-key';
    process.env.GROQ_RPM = '10';
    const calls = [];
    global.fetch = jest.fn(async (_url, opts) => {
      calls.push(JSON.parse(opts.body).messages[0].content.slice(0, 20));
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'ALLOW' } }] }), headers: { get: () => null } };
    });
    const fresh = require('../src/ai');
    const ball = { over: 0, ballInOver: 1, bowler: 'A', batter: 'B', runsBat: 0, extras: 0, extraType: null, isWicket: false, totalRuns: 0, totalWickets: 0, battingTeam: 'X' };
    for (let i = 0; i < 20; i++) await fresh.commentary(ball, { useAi: true });
    const commentaryCalls = calls.length;
    expect(commentaryCalls).toBe(6); // 10 rpm minus a reserve of 4
    const mod = await fresh.moderate('nice shot');
    expect(mod.source).toBe('groq'); // the reserve is still there for a fan-facing call
    delete process.env.GROQ_API_KEY;
    delete process.env.GROQ_RPM;
  });

  test('commentary spends only its share of the daily cap; a daily 429 pauses the provider', async () => {
    jest.resetModules();
    process.env.GROQ_API_KEY = 'test-key';
    process.env.GROQ_RPM = '1000';
    process.env.GROQ_RPD = '10';
    let n = 0;
    global.fetch = jest.fn(async () => {
      n += 1;
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'ALLOW' } }] }), headers: { get: () => null } };
    });
    const fresh = require('../src/ai');
    const ball = { over: 0, ballInOver: 1, bowler: 'A', batter: 'B', runsBat: 0, extras: 0, extraType: null, isWicket: false, totalRuns: 0, totalWickets: 0, battingTeam: 'X' };
    for (let i = 0; i < 10; i++) await fresh.commentary(ball, { useAi: true });
    expect(n).toBe(3); // 30% of 10 per day
    expect((await fresh.moderate('nice shot')).source).toBe('groq');

    // the provider says the day is used up: it is skipped instead of retried every ball
    global.fetch = jest.fn(async () => ({ ok: false, status: 429, text: async () => 'Rate limit reached on requests per day (RPD)', headers: { get: () => null } }));
    expect((await fresh.moderate('good game')).source).toBe('rules');
    expect(fresh.status().groq.coolingDownForMs).toBeGreaterThan(30 * 60000);
    delete process.env.GROQ_API_KEY;
    delete process.env.GROQ_RPM;
    delete process.env.GROQ_RPD;
  });

  test('a retired model (410) is replaced by an available candidate', async () => {
    jest.resetModules();
    process.env.NVIDIA_API_KEY = 'test-key';
    process.env.NVIDIA_MODEL = 'meta/old-model';
    const seen = [];
    global.fetch = jest.fn(async (url, opts) => {
      if (url.endsWith('/models')) return { ok: true, status: 200, json: async () => ({ data: [{ id: 'google/gemma-4-31b-it' }, { id: 'meta/llama-3.3-70b-instruct' }] }) };
      const model = JSON.parse(opts.body).model;
      seen.push(model);
      // listed but not callable for this account, like NVIDIA's 404 "Function not found"
      if (model === 'google/gemma-4-31b-it') return { ok: false, status: 404, text: async () => 'Not found for account', headers: { get: () => null } };
      if (model === 'meta/old-model') return { ok: false, status: 410, text: async () => 'Gone: end of life', headers: { get: () => null } };
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '0.1 Dot ball from A to B.' } }] }), headers: { get: () => null } };
    });
    const fresh = require('../src/ai');
    const ball = { over: 0, ballInOver: 1, bowler: 'A', batter: 'B', runsBat: 0, extras: 0, extraType: null, isWicket: false, totalRuns: 0, totalWickets: 0, battingTeam: 'X' };
    expect((await fresh.commentary(ball, { useAi: true })).source).not.toBe('nvidia');
    await fresh.resolveModel('nvidia');
    expect(fresh.status().nvidia.model).toBe('meta/llama-3.3-70b-instruct');
    expect((await fresh.commentary(ball, { useAi: true })).source).toBe('nvidia');
    delete process.env.NVIDIA_API_KEY;
    delete process.env.NVIDIA_MODEL;
  });

  test('commentary that describes the wrong event is rejected', () => {
    const two = { runsBat: 2, isWicket: false, extraType: null };
    expect(ai.matchesOutcome('Lobo lands it outside off, Iyer drives it confidently to the boundary.', two)).toBe(false);
    expect(ai.matchesOutcome('Iyer pushes into the gap and they come back for two.', two)).toBe(true);
    const dot = { runsBat: 0, isWicket: false, extraType: null };
    expect(ai.matchesOutcome('Bowled him! What a delivery.', dot)).toBe(false);
    expect(ai.matchesOutcome('Good length outside off, Iyer leaves it alone.', dot)).toBe(true);
    const one = { runsBat: 1, isWicket: false, extraType: null };
    expect(ai.matchesOutcome('Menon delivers a dot ball to Fernandes, keeping the score at 28/0.', one)).toBe(false);
    expect(ai.matchesOutcome('Fernandes nudges it to square leg for a single.', one)).toBe(true);
    const four = { runsBat: 4, isWicket: false, extraType: null };
    expect(ai.matchesOutcome('Iyer pushes it for a quiet single.', four)).toBe(false);
    expect(ai.matchesOutcome('Crunched through cover for FOUR!', four)).toBe(true);
    const w = { runsBat: 0, isWicket: true, extraType: null, wicketKind: 'caught' };
    expect(ai.matchesOutcome('Edged and caught behind, Iyer has to go.', w)).toBe(true);
    // same sentence as the previous ball
    expect(ai.matchesOutcome('Iyer pushes into the gap and they come back for two.', two, ['8.1 Iyer pushes into the gap and they come back for two.'])).toBe(false);
  });
});
