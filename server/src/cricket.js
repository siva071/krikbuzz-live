/**
 * Pure cricket logic. No I/O here, so every rule is unit-testable:
 *  - nextDelivery(): the ball simulator's state machine
 *  - scoreboard(): runs / wickets / overs / run rate from stored balls
 *  - catchUp(): the "while you were away" summary for a reconnecting fan
 *  - bucketFor() / pointsFor(): prediction scoring
 */

const TEAMS = {
  'Deccan Strikers': {
    short: 'DS',
    batters: ['R. Varma', 'A. Iyer', 'K. Reddy', 'S. Nair', 'P. Rao', 'V. Kumar', 'M. Das', 'H. Shetty', 'J. Pillai', 'T. Menon', 'B. Naidu'],
  },
  'Coastal Kings': {
    short: 'CK',
    batters: ['D. Joseph', 'N. Fernandes', 'L. Pinto', 'G. Mathew', 'Y. Khan', 'C. Gomes', 'E. Lobo', 'F. Dsouza', 'I. Sequeira', 'O. Coelho', 'U. Bhat'],
  },
};
const TEAM_NAMES = Object.keys(TEAMS);
// the last five in each XI bowl
const bowlersOf = (team) => TEAMS[team].batters.slice(6);

/** Seeded PRNG so a game can be replayed deterministically in tests. */
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

function newGame(gameNo, maxOvers) {
  return {
    gameNo,
    maxOvers,
    innings: 1,
    battingTeam: TEAM_NAMES[(gameNo + 1) % 2],
    bowlingTeam: TEAM_NAMES[gameNo % 2],
    ...freshInnings(),
    target: null,
    firstInningsTotal: null,
    result: null,
  };
}

function freshInnings() {
  return {
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    strikerIdx: 0,
    nonStrikerIdx: 1,
    nextBatterIdx: 2,
    bowlerIdx: 0,
    lastOverBowlerIdx: -1,
    overHasStarted: false,
  };
}

// outcome table for one delivery. Weights only; they are normalised below.
const OUTCOMES = [
  { w: 34, runs: 0 },
  { w: 30, runs: 1 },
  { w: 8, runs: 2 },
  { w: 1, runs: 3 },
  { w: 11, runs: 4 },
  { w: 5, runs: 6 },
  { w: 4.5, wicket: true },
  { w: 3, extra: 'wd' },
  { w: 1, extra: 'nb' },
  { w: 1.5, extra: 'lb' },
];
const OUTCOME_TOTAL = OUTCOMES.reduce((a, o) => a + o.w, 0);
const WICKET_KINDS = ['bowled', 'caught', 'caught', 'caught', 'lbw', 'run out', 'stumped'];

function pickOutcome(r) {
  let x = r() * OUTCOME_TOTAL;
  for (const o of OUTCOMES) {
    if ((x -= o.w) < 0) return o;
  }
  return OUTCOMES[0];
}

/**
 * Advance the match by one delivery.
 * @param {object} state  current simulator state (not mutated)
 * @param {() => number} r random source in [0,1)
 * @param {object} [forced] optional admin override, e.g. { runs: 6 } or { wicket: true } or { extra: 'wd' }
 * @returns {{ ball: object, state: object, events: string[] }}
 *   events can contain 'over_end', 'innings_end', 'game_end'.
 */
function nextDelivery(state, r, forced) {
  const s = { ...state };
  const outcome = forced ? normaliseForced(forced) : pickOutcome(r);
  const batting = TEAMS[s.battingTeam].batters;
  const bowlers = bowlersOf(s.bowlingTeam);

  // pick a new bowler at the start of each over (never the same one twice in a row)
  if (!s.overHasStarted) {
    let idx = Math.floor(r() * bowlers.length);
    if (idx === s.lastOverBowlerIdx) idx = (idx + 1) % bowlers.length;
    s.bowlerIdx = idx;
    s.overHasStarted = true;
  }

  const overNo = Math.floor(s.legalBalls / 6);
  const batter = batting[s.strikerIdx];
  const nonStriker = batting[s.nonStrikerIdx];
  const bowler = bowlers[s.bowlerIdx];

  let runsBat = 0;
  let extras = 0;
  let extraType = null;
  let isWicket = false;
  let wicketKind = null;
  let playerOut = null;

  if (outcome.extra === 'wd') {
    extraType = 'wd';
    extras = 1;
  } else if (outcome.extra === 'nb') {
    extraType = 'nb';
    extras = 1;
    runsBat = forced && forced.runs != null ? forced.runs : [0, 1, 4][Math.floor(r() * 3)];
  } else if (outcome.extra === 'lb') {
    extraType = 'lb';
    extras = forced && forced.runs != null ? forced.runs : 1;
  } else if (outcome.wicket) {
    isWicket = true;
    wicketKind = outcome.kind || WICKET_KINDS[Math.floor(r() * WICKET_KINDS.length)];
    playerOut = batter;
  } else {
    runsBat = outcome.runs;
  }

  const isLegal = extraType === null || extraType === 'lb' || extraType === 'b';
  const runsThisBall = runsBat + extras;

  s.runs += runsThisBall;
  if (isLegal) s.legalBalls += 1;
  if (isWicket) s.wickets += 1;

  const ballInOver = isLegal ? ((s.legalBalls - 1) % 6) + 1 : s.legalBalls % 6;

  // strike rotation: odd runs actually run (bat runs or leg byes) swap ends
  const ranRuns = extraType === 'wd' ? 0 : extraType === 'lb' ? extras : runsBat;
  if (isWicket) {
    s.strikerIdx = s.nextBatterIdx;
    s.nextBatterIdx += 1;
  } else if (ranRuns % 2 === 1) {
    [s.strikerIdx, s.nonStrikerIdx] = [s.nonStrikerIdx, s.strikerIdx];
  }

  const events = [];
  const overComplete = isLegal && s.legalBalls % 6 === 0;
  if (overComplete) {
    [s.strikerIdx, s.nonStrikerIdx] = [s.nonStrikerIdx, s.strikerIdx];
    s.lastOverBowlerIdx = s.bowlerIdx;
    s.overHasStarted = false;
    events.push('over_end');
  }

  const allOut = s.wickets >= 10;
  const oversDone = s.legalBalls >= s.maxOvers * 6;
  const chased = s.innings === 2 && s.target != null && s.runs >= s.target;

  const ball = {
    gameNo: s.gameNo,
    innings: s.innings,
    over: overNo,
    ballInOver,
    battingTeam: s.battingTeam,
    bowlingTeam: s.bowlingTeam,
    batter,
    nonStriker,
    bowler,
    runsBat,
    extras,
    extraType,
    isLegal,
    isWicket,
    wicketKind,
    playerOut,
    totalRuns: s.runs,
    totalWickets: s.wickets,
    legalBalls: s.legalBalls,
    target: s.target,
  };

  if (allOut || oversDone || chased) {
    if (!overComplete) events.push('over_end'); // a partial last over is still scored
    events.push('innings_end');
    if (s.innings === 1) {
      const first = s.runs;
      Object.assign(s, freshInnings(), {
        innings: 2,
        battingTeam: s.bowlingTeam,
        bowlingTeam: s.battingTeam,
        target: first + 1,
        firstInningsTotal: first,
      });
    } else {
      s.result = resultText(s, chased);
      events.push('game_end');
    }
  }
  return { ball, state: s, events };
}

function resultText(s, chased) {
  if (chased) return `${s.battingTeam} won by ${10 - s.wickets} wickets`;
  const margin = s.target - 1 - s.runs;
  if (margin === 0) return 'Match tied';
  return `${s.bowlingTeam} won by ${margin} runs`;
}

function normaliseForced(f) {
  if (f.wicket) return { wicket: true, kind: f.kind };
  if (f.extra) return { extra: f.extra };
  const runs = Number(f.runs);
  if ([0, 1, 2, 3, 4, 6].includes(runs)) return { runs };
  throw new Error('forced ball must be {runs:0|1|2|3|4|6} | {wicket:true} | {extra:"wd"|"nb"|"lb"}');
}

/** "4.3" style overs string from legal balls. */
const oversString = (legal) => `${Math.floor(legal / 6)}.${legal % 6}`;
const runRate = (runs, legal) => (legal === 0 ? 0 : Math.round((runs / (legal / 6)) * 100) / 100);

/**
 * Builds the full scorecard for one game from its stored balls (ordered by seq).
 * This is the single source of truth for numbers shown to fans and given to the AI.
 */
function scoreboard(balls) {
  const innings = {};
  for (const b of balls) {
    const inn = (innings[b.innings] ||= {
      innings: b.innings,
      battingTeam: b.battingTeam,
      bowlingTeam: b.bowlingTeam,
      runs: 0,
      wickets: 0,
      legalBalls: 0,
      extras: { wd: 0, nb: 0, lb: 0, b: 0, total: 0 },
      fours: 0,
      sixes: 0,
      target: b.target,
      batters: {},
      bowlers: {},
      overs: [],
      fallOfWickets: [],
    });
    const runs = b.runsBat + b.extras;
    inn.runs += runs;
    if (b.isLegal) inn.legalBalls += 1;
    if (b.extraType) {
      inn.extras[b.extraType] += b.extras;
      inn.extras.total += b.extras;
    }
    if (b.runsBat === 4) inn.fours += 1;
    if (b.runsBat === 6) inn.sixes += 1;

    const bat = (inn.batters[b.batter] ||= { name: b.batter, runs: 0, balls: 0, fours: 0, sixes: 0, out: null });
    bat.runs += b.runsBat;
    if (b.extraType !== 'wd') bat.balls += 1;
    if (b.runsBat === 4) bat.fours += 1;
    if (b.runsBat === 6) bat.sixes += 1;
    inn.batters[b.nonStriker] ||= { name: b.nonStriker, runs: 0, balls: 0, fours: 0, sixes: 0, out: null };

    const bowl = (inn.bowlers[b.bowler] ||= { name: b.bowler, legalBalls: 0, runs: 0, wickets: 0 });
    if (b.isLegal) bowl.legalBalls += 1;
    // byes and leg byes are not charged to the bowler; run outs are not credited
    bowl.runs += b.runsBat + (b.extraType === 'wd' || b.extraType === 'nb' ? b.extras : 0);

    if (b.isWicket) {
      inn.wickets += 1;
      if (b.wicketKind !== 'run out') bowl.wickets += 1;
      if (inn.batters[b.playerOut]) inn.batters[b.playerOut].out = b.wicketKind;
      inn.fallOfWickets.push({ wicket: inn.wickets, runs: inn.runs, over: oversString(inn.legalBalls), player: b.playerOut });
    }

    const ov = (inn.overs[b.over] ||= { over: b.over, bowler: b.bowler, runs: 0, wickets: 0, deliveries: 0 });
    ov.runs += runs;
    ov.deliveries += 1;
    if (b.isWicket) ov.wickets += 1;
  }

  const list = Object.values(innings).map((inn) => {
    const out = {
      ...inn,
      overs: inn.overs.filter(Boolean),
      oversText: oversString(inn.legalBalls),
      runRate: runRate(inn.runs, inn.legalBalls),
      batters: Object.values(inn.batters).map((x) => ({
        ...x,
        strikeRate: x.balls ? Math.round((x.runs / x.balls) * 10000) / 100 : 0,
      })),
      bowlers: Object.values(inn.bowlers).map((x) => ({
        ...x,
        oversText: oversString(x.legalBalls),
        economy: runRate(x.runs, x.legalBalls),
      })),
    };
    return out;
  });
  return list;
}

/** Compact live score sent with every ball (keeps WS messages small). */
function liveScore(ball, maxOvers) {
  const score = {
    innings: ball.innings,
    battingTeam: ball.battingTeam,
    runs: ball.totalRuns,
    wickets: ball.totalWickets,
    overs: oversString(ball.legalBalls),
    runRate: runRate(ball.totalRuns, ball.legalBalls),
  };
  if (ball.target) {
    const need = ball.target - ball.totalRuns;
    const ballsLeft = maxOvers * 6 - ball.legalBalls;
    score.target = ball.target;
    score.need = Math.max(need, 0);
    score.ballsLeft = Math.max(ballsLeft, 0);
    score.requiredRate = ballsLeft > 0 && need > 0 ? Math.round((need / (ballsLeft / 6)) * 100) / 100 : 0;
  }
  return score;
}

/**
 * "Catch-up capsule": what happened in the balls a fan missed. Built only from
 * stored balls, so every number is real.
 */
function catchUp(missed) {
  if (!missed.length) return null;
  const first = missed[0];
  const last = missed[missed.length - 1];
  const sum = { balls: missed.length, runs: 0, wickets: 0, fours: 0, sixes: 0, extras: 0, events: [] };
  for (const b of missed) {
    sum.runs += b.runsBat + b.extras;
    sum.extras += b.extras;
    if (b.runsBat === 4) sum.fours += 1;
    if (b.runsBat === 6) sum.sixes += 1;
    if (b.isWicket) {
      sum.wickets += 1;
      sum.events.push({ seq: b.seq, kind: 'wicket', text: `${b.playerOut} ${b.wicketKind}`, over: `${b.over}.${b.ballInOver}` });
    } else if (b.runsBat === 6 || b.runsBat === 4) {
      sum.events.push({ seq: b.seq, kind: b.runsBat === 6 ? 'six' : 'four', text: `${b.batter} hits ${b.runsBat}`, over: `${b.over}.${b.ballInOver}` });
    }
  }
  sum.fromSeq = first.seq;
  sum.toSeq = last.seq;
  sum.inningsChanged = first.innings !== last.innings || first.gameNo !== last.gameNo;
  sum.scoreNow = `${last.battingTeam} ${last.totalRuns}/${last.totalWickets} (${oversString(last.legalBalls)})`;
  sum.events = sum.events.slice(-8);
  return sum;
}

const BUCKETS = ['0-5', '6-10', '11+'];
function bucketFor(runs) {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}
/** 10 points for the right bucket, 3 for the neighbouring one, 0 otherwise. */
function pointsFor(predicted, runs) {
  const d = Math.abs(BUCKETS.indexOf(predicted) - BUCKETS.indexOf(bucketFor(runs)));
  return d === 0 ? 10 : d === 1 ? 3 : 0;
}

/** Which over fans may predict right now, from the saved game state. Pure, so any instance can compute it. */
function predictionWindow(s) {
  if (!s || !s.gameNo || s.result) return null;
  const currentOver = Math.floor(s.legalBalls / 6);
  const nextOpen = s.overHasStarted ? currentOver + 1 : currentOver;
  if (nextOpen >= s.maxOvers) return null;
  return { innings: s.innings, over: nextOpen, gameNo: s.gameNo, maxOver: Math.min(nextOpen + 1, s.maxOvers - 1) };
}

module.exports = {
  predictionWindow,
  TEAMS, TEAM_NAMES, BUCKETS, rng, newGame, nextDelivery, scoreboard, liveScore,
  catchUp, bucketFor, pointsFor, oversString, runRate,
};
