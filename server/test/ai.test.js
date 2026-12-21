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
