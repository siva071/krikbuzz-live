const c = require('../src/cricket');

const ball = (o) => ({
  gameNo: 1, innings: 1, over: 0, ballInOver: 1, battingTeam: 'A', bowlingTeam: 'B', batter: 'X', nonStriker: 'Y',
  bowler: 'Z', runsBat: 0, extras: 0, extraType: null, isLegal: true, isWicket: false, wicketKind: null, playerOut: null,
  totalRuns: 0, totalWickets: 0, legalBalls: 1, target: null, ...o,
});

describe('scoreboard', () => {
  test('wides and no-balls add runs but not legal balls', () => {
    const balls = [
      ball({ runsBat: 4 }),
      ball({ extraType: 'wd', extras: 1, isLegal: false }),
      ball({ extraType: 'nb', extras: 1, runsBat: 1, isLegal: false }),
      ball({ extraType: 'lb', extras: 1 }),
    ];
    const [inn] = c.scoreboard(balls);
    expect(inn.runs).toBe(8);
    expect(inn.legalBalls).toBe(2);
    expect(inn.oversText).toBe('0.2');
    expect(inn.runRate).toBe(24);
    expect(inn.extras).toMatchObject({ wd: 1, nb: 1, lb: 1, total: 3 });
    const bowler = inn.bowlers[0];
    expect(bowler.runs).toBe(7); // leg bye not charged to the bowler
    const batter = inn.batters.find((b) => b.name === 'X');
    expect(batter.balls).toBe(3); // wide is not a ball faced
  });

  test('run outs count as wickets but not for the bowler', () => {
    const [inn] = c.scoreboard([ball({ isWicket: true, wicketKind: 'run out', playerOut: 'X' }), ball({ isWicket: true, wicketKind: 'bowled', playerOut: 'Y' })]);
    expect(inn.wickets).toBe(2);
    expect(inn.bowlers[0].wickets).toBe(1);
    expect(inn.fallOfWickets).toHaveLength(2);
  });
});

describe('simulator state machine', () => {
  test('a full game is internally consistent and matches the scoreboard', () => {
    const r = c.rng(42);
    let s = c.newGame(1, 5);
    const balls = [];
    for (let i = 0; i < 400 && !s.result; i++) {
      const out = c.nextDelivery(s, r);
      balls.push(out.ball);
      s = out.state;
    }
    expect(s.result).toBeTruthy();
    const card = c.scoreboard(balls);
    expect(card).toHaveLength(2);
    for (const inn of card) {
      const last = balls.filter((b) => b.innings === inn.innings).pop();
      expect(inn.runs).toBe(last.totalRuns);
      expect(inn.wickets).toBe(last.totalWickets);
      expect(inn.legalBalls).toBe(last.legalBalls);
      expect(inn.legalBalls).toBeLessThanOrEqual(30);
      // never more than 6 legal balls in an over
      for (const ov of inn.overs) {
        const legal = balls.filter((b) => b.innings === inn.innings && b.over === ov.over && b.isLegal).length;
        expect(legal).toBeLessThanOrEqual(6);
      }
    }
    expect(card[1].target).toBe(card[0].runs + 1);
  });

  test('the same bowler never bowls two overs in a row', () => {
    const r = c.rng(7);
    let s = c.newGame(1, 10);
    const bowlerOfOver = {};
    while (!s.result) {
      const { ball, state } = c.nextDelivery(s, r);
      bowlerOfOver[`${ball.innings}-${ball.over}`] = ball.bowler;
      s = state;
    }
    for (const [k, b] of Object.entries(bowlerOfOver)) {
      const [inn, ov] = k.split('-').map(Number);
      if (ov > 0 && bowlerOfOver[`${inn}-${ov - 1}`]) expect(bowlerOfOver[`${inn}-${ov - 1}`]).not.toBe(b);
    }
  });

  test('forced balls are applied exactly', () => {
    const s = c.newGame(1, 10);
    expect(c.nextDelivery(s, c.rng(1), { runs: 6 }).ball.runsBat).toBe(6);
    expect(c.nextDelivery(s, c.rng(1), { wicket: true }).ball.isWicket).toBe(true);
    const wd = c.nextDelivery(s, c.rng(1), { extra: 'wd' });
    expect(wd.ball.isLegal).toBe(false);
    expect(wd.state.legalBalls).toBe(0);
    expect(() => c.nextDelivery(s, c.rng(1), { runs: 5 })).toThrow();
  });
});

describe('predictions scoring', () => {
  test.each([
    [0, '0-5'], [5, '0-5'], [6, '6-10'], [10, '6-10'], [11, '11+'], [30, '11+'],
  ])('%i runs is bucket %s', (runs, b) => expect(c.bucketFor(runs)).toBe(b));

  test('10 for exact, 3 for neighbour, 0 otherwise', () => {
    expect(c.pointsFor('6-10', 8)).toBe(10);
    expect(c.pointsFor('0-5', 8)).toBe(3);
    expect(c.pointsFor('11+', 8)).toBe(3);
    expect(c.pointsFor('0-5', 15)).toBe(0);
  });
});

describe('catch-up capsule', () => {
  test('summarises only what was missed', () => {
    const missed = [
      ball({ seq: 11, runsBat: 4, totalRuns: 4 }),
      ball({ seq: 12, isWicket: true, wicketKind: 'caught', playerOut: 'X', totalWickets: 1, totalRuns: 4 }),
      ball({ seq: 13, runsBat: 6, totalRuns: 10, totalWickets: 1, legalBalls: 3 }),
    ];
    const cap = c.catchUp(missed);
    expect(cap).toMatchObject({ balls: 3, runs: 10, wickets: 1, fours: 1, sixes: 1, fromSeq: 11, toSeq: 13 });
    expect(cap.scoreNow).toBe('A 10/1 (0.3)');
    expect(c.catchUp([])).toBeNull();
  });
});
