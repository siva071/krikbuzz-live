/**
 * One entry point for every LLM call, with an automatic fallback chain.
 *
 *   commentary : NVIDIA -> Groq -> Gemini -> template ("auto")
 *   ask / mod  : Groq   -> Gemini -> NVIDIA -> deterministic code
 *
 * A provider that returns 429/5xx or times out is put on cooldown, so the next
 * call skips it immediately instead of waiting for another timeout.
 *
 * Grounding rule (no invented numbers): every number in an AI sentence must
 * already exist in the facts we computed from the database. If not, we discard
 * the AI text and use the deterministic version.
 */
const config = require('./config');
const { oversString } = require('./cricket');

const cooldownUntil = {};
const usage = { calls: {}, failures: {}, lastError: {} };

// Per-provider request budget (requests per minute). Fan-facing calls (Ask, moderation) are
// "high" priority; commentary is "low" and may only use the budget minus a reserve, so a busy
// match can never starve the features a fan is waiting on.
const recentCalls = {};
function usedLastMinute(name, now = Date.now()) {
  const arr = (recentCalls[name] || []).filter((t) => now - t < 60000);
  recentCalls[name] = arr;
  return arr.length;
}

// Free tiers also cap requests per day (Groq: 100/day per model). Commentary fires on every ball,
// so it may only spend a slice of the daily budget; the rest is kept for Ask and moderation.
const dayCalls = {};
function usedLastDay(name, now = Date.now()) {
  const arr = (dayCalls[name] || []).filter((t) => now - t < 86400000);
  dayCalls[name] = arr;
  return arr.length;
}

function available(name, priority = 'high') {
  const p = config.ai.providers[name];
  if (!p || !p.key || cooldownUntil[name] > Date.now()) return false;
  if (p.rpd) {
    const dayShare = priority === 'low' ? Math.floor(p.rpd * config.ai.commentaryDayShare) : p.rpd;
    if (usedLastDay(name) >= dayShare) return false;
  }
  const rpm = p.rpm;
  if (!rpm) return true;
  // part of each minute is kept for Ask and moderation; NVIDIA has no daily cap, so it can give commentary more
  const reserve = Math.max(2, Math.ceil(rpm * (p.reserve ?? 0.4)));
  return usedLastMinute(name) < (priority === 'low' ? rpm - reserve : rpm);
}

// Catalogue models get retired (NVIDIA answers 410 Gone, or 404 for a model the account cannot call even though
// /models still lists it). Instead of failing every ball until someone edits the env, probe candidates with a
// tiny request and move to the first that really answers. Models that failed are never tried again.
const resolving = {};
const badModels = {};
const probeLog = {};
const emptyStreak = {};
const catalogue = {}; // last model probes per provider, shown in /api/health/details
// Many current catalogue models think before they answer; with a 60-token budget the visible reply comes back
// empty. Ask them not to think (chat_template_kwargs), and fall back to a plain request if a model rejects that.
const NO_THINK = { chat_template_kwargs: { enable_thinking: false, thinking: false } };
async function probeOnce(p, model, extra) {
  const started = Date.now();
  const res = await fetch(`${p.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${p.key}` },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Describe a cricket boundary in one short sentence.' }], max_tokens: 60, temperature: 0.7, ...extra }),
    signal: AbortSignal.timeout(15000),
  });
  const ms = Date.now() - started;
  if (!res.ok) return { status: res.status, ms, why: (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 70) };
  const text = (await res.json().catch(() => ({}))).choices?.[0]?.message?.content?.trim();
  return { status: 200, ms, text };
}
async function probe(p, model, name) {
  const log = (probeLog[name] ||= []);
  try {
    for (const extra of [NO_THINK, {}]) {
      const r = await probeOnce(p, model, extra);
      const ok = r.status === 200 && !!r.text && r.ms <= config.ai.timeoutMs;
      log.push(`${model}${extra === NO_THINK ? ' (no-think)' : ''} ${r.status} ${r.ms}ms ${r.status === 200 ? (r.text ? 'text' : 'empty') : r.why}${ok ? ' OK' : ''}`);
      if (ok) {
        p.modelExtra = extra;
        return true;
      }
      // gone / unknown / not allowed for this account: the other variant will not help
      if ([401, 403, 404, 410].includes(r.status)) return false;
    }
    return false;
  } catch (e) {
    log.push(`${model} ${e.name}`);
    return false;
  } finally {
    if (log.length > 50) log.splice(0, log.length - 50);
  }
}

async function resolveModel(name) {
  const p = config.ai.providers[name];
  if (!p.candidates || !p.key) return false;
  if (resolving[name]) return resolving[name];
  resolving[name] = (async () => {
    const bad = (badModels[name] ||= new Set());
    let listed = null;
    try {
      const res = await fetch(`${p.baseUrl}/models`, { headers: { authorization: `Bearer ${p.key}` }, signal: AbortSignal.timeout(8000) });
      if (res.ok) listed = new Set(((await res.json()).data || []).map((m) => m.id));
      catalogue[name] = listed ? [...listed] : null;
      (probeLog[name] ||= []).push(`catalogue ${res.status} ${listed ? listed.size + ' models' : ''}`);
    } catch { /* probe the candidates anyway */ }
    const order = [...p.candidates];
    if (listed) {
      // listed candidates first, then any other listed chat model: plain instruct models before reasoning ones
      order.sort((a, b) => Number(listed.has(b)) - Number(listed.has(a)));
      const chat = [...listed].filter((id) => !/embed|guard|reward|safety|parse|rerank|retriev|clip|vl\b|-vl-|vision|omni|whisper|tts|asr|coder|ocr|detect/i.test(id) && !order.includes(id));
      const thinking = (id) => /reason|think|r1|qwq|magistral/i.test(id);
      chat.sort((a, b) => Number(thinking(a)) - Number(thinking(b)) || Number(/instruct|-it\b|chat/i.test(b)) - Number(/instruct|-it\b|chat/i.test(a)));
      order.push(...chat);
    }
    for (const m of order.slice(0, 45)) {
      if (bad.has(m)) continue;
      if (await probe(p, m, name)) {
        if (m !== p.model) console.log(`[ai] ${name}: using model ${m} (was ${p.model})`);
        p.model = m;
        delete cooldownUntil[name];
        return true;
      }
      bad.add(m);
    }
    console.warn(`[ai] ${name}: no usable model found`);
    return false;
  })().finally(() => { setTimeout(() => { delete resolving[name]; }, 30000); });
  return resolving[name];
}

/** at startup: make sure the configured model answers; if not, switch before the first ball */
async function verifyModels() {
  for (const [name, p] of Object.entries(config.ai.providers)) {
    if (!p.candidates || !p.key) continue;
    if (await probe(p, p.model, name)) continue;
    (badModels[name] ||= new Set()).add(p.model);
    await resolveModel(name);
  }
}

async function callProvider(name, messages, { maxTokens = 80, temperature = 0.7 } = {}) {
  const p = config.ai.providers[name];
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), config.ai.timeoutMs);
  usage.calls[name] = (usage.calls[name] || 0) + 1;
  try {
    const res = await fetch(`${p.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${p.key}` },
      // reasoning models spend tokens thinking before they answer; give them room or the reply comes back empty
      body: JSON.stringify({
        model: p.model,
        messages,
        max_tokens: p.reasoning ? Math.max(maxTokens * 6, 400) : maxTokens,
        temperature,
        ...(p.extra || {}),
        ...(p.modelExtra || {}),
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      // keep a short, key-free reason so /api/health/details shows why a provider fails
      const body = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
      usage.lastError[name] = `${res.status} ${body}`;
      if (res.status === 429 && /per day|RPD|quota/i.test(body)) {
        // a daily cap, not a burst: retrying every minute would only add failures; wait an hour
        cooldownUntil[name] = Date.now() + 60 * 60000;
      } else if (res.status === 429 || res.status >= 500) {
        const retry = Number(res.headers.get('retry-after'));
        cooldownUntil[name] = Date.now() + (Number.isFinite(retry) && retry > 0 ? retry * 1000 : 60000);
      } else if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410) {
        // bad key or unknown model: retrying every ball would only burn quota; back off 5 min
        cooldownUntil[name] = Date.now() + 5 * 60000;
        if (res.status === 404 || res.status === 410) {
          (badModels[name] ||= new Set()).add(p.model);
          resolveModel(name);
        }
      }
      throw new Error(`${name} ${res.status}`);
    }
    const json = await res.json();
    const text = json.choices?.[0]?.message?.content?.trim();
    if (!text) {
      usage.lastError[name] = `empty reply from ${p.model}`;
      emptyStreak[name] = (emptyStreak[name] || 0) + 1;
      if (emptyStreak[name] >= 3 && p.candidates) {
        (badModels[name] ||= new Set()).add(p.model);
        emptyStreak[name] = 0;
        resolveModel(name);
      }
      throw new Error(`${name} empty`);
    }
    emptyStreak[name] = 0;
    return text;
  } catch (e) {
    usage.failures[name] = (usage.failures[name] || 0) + 1;
    if (e.name === 'AbortError') {
      usage.lastError[name] = `timeout after ${config.ai.timeoutMs}ms`;
      cooldownUntil[name] = Date.now() + 15000;
    } else if (!/ (empty|\d{3})$/.test(e.message)) {
      usage.lastError[name] = e.message.slice(0, 200);
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** Try providers in order; returns { text, source } or null if all failed / none configured. */
async function complete(order, messages, opts = {}) {
  for (const name of order) {
    if (!available(name, opts.priority)) continue;
    (recentCalls[name] ||= []).push(Date.now());
    (dayCalls[name] ||= []).push(Date.now());
    try {
      return { text: await callProvider(name, messages, opts), source: name };
    } catch (e) {
      console.warn(`[ai] ${e.message}, falling back`);
    }
  }
  return null;
}

// ---------- grounding helpers ----------

const numbersIn = (s) => (String(s).match(/\d+(?:\.\d+)?/g) || []).map(Number);

/** True when every number in `text` appears somewhere in `facts`. */
function isGrounded(text, facts) {
  const allowed = new Set(numbersIn(JSON.stringify(facts)));
  return numbersIn(text).every((n) => allowed.has(n));
}

const clean = (t) => t.replace(/^["'\s]+|["'\s]+$/g, '').replace(/\s+/g, ' ').slice(0, 220);

// ---------- (a) commentary ----------

/** Plain-words outcome of a delivery, so the model describes what happened instead of guessing. */
function outcomeOf(b) {
  if (b.isWicket) return `wicket (${b.wicketKind})`;
  if (b.extraType === 'wd') return 'wide';
  if (b.extraType === 'nb') return b.runsBat ? `no ball, ${b.runsBat} off the bat` : 'no ball';
  if (b.extraType === 'lb' || b.extraType === 'b') return b.extraType === 'lb' ? 'leg bye' : 'bye';
  return { 0: 'dot ball, no run', 1: 'single', 2: 'two runs, not a boundary', 3: 'three runs, not a boundary', 4: 'FOUR, boundary along the ground', 5: 'five runs', 6: 'SIX, over the boundary' }[b.runsBat] || `${b.runsBat} runs`;
}

/**
 * The grounding check catches wrong numbers; this catches wrong events, e.g. "drives it to the boundary" for a 2,
 * or a wicket line for a dot ball. Any mismatch falls back to the template line, which is always correct.
 */
function matchesOutcome(text, b, recent = []) {
  const t = text.toLowerCase();
  const boundary = /\b(four|boundary|fence|rope|ropes|maximum|six)\b/.test(t);
  const sixWords = /\b(six|maximum|into the stands|over the ropes?)\b/.test(t);
  const wicketWords = /\b(wicket|out|bowled|caught|lbw|stumped|dismiss(ed|es)?|run out|gone|departs|walks back)\b/.test(t);
  if (boundary && b.runsBat !== 4 && b.runsBat !== 6) return false;
  if (sixWords && b.runsBat !== 6) return false;
  if (b.runsBat === 4 && !/\b(four|boundary|fence|rope)\b/.test(t)) return false;
  if (b.runsBat === 6 && !/\b(six|maximum|stands|rope|ropes|boundary)\b/.test(t)) return false;
  if (wicketWords && !b.isWicket) return false;
  if (b.isWicket && !wicketWords) return false;
  if (!b.isWicket && !b.extraType && b.runsBat === 0 && /\b(single|couple|two|three|runs? (to|for))\b/.test(t)) return false;
  // a dot-ball line for a ball that scored ("Menon delivers a dot ball" for a single)
  const scored = b.runsBat > 0 || (b.extras || 0) > 0;
  if (scored && /\b(dot|no run|unchanged|stays|remains)\b/.test(t)) return false;
  // the same sentence twice in a row reads like a bug
  const body = t.replace(/^\d+\.\d+\s*/, '');
  if (recent.some((r) => String(r).toLowerCase().replace(/^\d+\.\d+\s*/, '') === body)) return false;
  return true;
}

function ballFacts(b) {
  return {
    over: `${b.over}.${b.ballInOver}`,
    outcome: outcomeOf(b),
    bowler: b.bowler,
    batter: b.batter,
    runsOffBat: b.runsBat,
    extraType: b.extraType,
    extraRuns: b.extras,
    wicket: b.isWicket ? { how: b.wicketKind, out: b.playerOut } : null,
    score: `${b.totalRuns}/${b.totalWickets}`,
    target: b.target,
  };
}

/** Deterministic commentary: always correct, used when AI is slow, down or ungrounded. */
function templateCommentary(b) {
  const at = `${b.over}.${b.ballInOver}`;
  if (b.isWicket) {
    const how = { bowled: 'clean bowled', caught: 'caught', lbw: 'trapped lbw', 'run out': 'run out', stumped: 'stumped' }[b.wicketKind];
    return `${at} WICKET! ${b.playerOut} is ${how}, ${b.bowler} strikes. ${b.battingTeam} ${b.totalRuns}/${b.totalWickets}.`;
  }
  if (b.extraType === 'wd') return `${at} Wide from ${b.bowler}, one extra.`;
  if (b.extraType === 'nb') return `${at} No ball from ${b.bowler}${b.runsBat ? `, ${b.batter} takes ${b.runsBat} off it` : ''}. Free hit next.`;
  if (b.extraType === 'lb') return `${at} Leg bye, ${b.extras} run${b.extras === 1 ? '' : 's'}.`;
  const lines = {
    0: `${at} Dot ball. ${b.bowler} beats ${b.batter}.`,
    1: `${at} ${b.batter} works it away for a single.`,
    2: `${at} ${b.batter} pushes into the gap, they come back for 2.`,
    3: `${at} Good running, 3 taken by ${b.batter}.`,
    4: `${at} FOUR! ${b.batter} finds the boundary off ${b.bowler}.`,
    6: `${at} SIX! ${b.batter} sends ${b.bowler} into the stands.`,
  };
  return lines[b.runsBat] || `${at} ${b.runsBat} run(s) to ${b.batter}.`;
}

/**
 * Commentary for one ball. Never throws, never blocks the feed (the caller does not await it
 * before publishing the ball).
 * @param {object} ball
 * @param {{ useAi: boolean, recent: string[] }} opts  useAi is false when nobody is watching
 */
async function commentary(ball, { useAi = true, recent = [] } = {}) {
  const fallback = { text: templateCommentary(ball), source: 'auto' };
  if (!useAi) return fallback;
  const facts = ballFacts(ball);
  const res = await complete(['nvidia', 'groq', 'gemini'], [
    {
      role: 'system',
      content:
        'You are a lively T20 cricket commentator. Write ONE line (max 22 words) about the delivery described in the JSON. ' +
        'Describe exactly the "outcome" field: never call it a boundary unless it is a FOUR or SIX, never mention a wicket unless there is one. ' +
        'Use ONLY facts from the JSON. Do not mention any number that is not in the JSON. No hashtags, no emojis, no quotes. ' +
        'Do not repeat phrasing from the recent lines.',
    },
    { role: 'user', content: `Delivery: ${JSON.stringify(facts)}\nRecent lines: ${JSON.stringify(recent.slice(-3))}` },
  ], { maxTokens: 60, temperature: 0.8, priority: 'low' });
  if (!res) return fallback;
  const text = clean(res.text);
  // the over marker is prefixed by us, so the AI cannot get it wrong
  const line = `${facts.over} ${text.replace(/^\d+\.\d+\s*/, '')}`;
  if (!isGrounded(line, facts)) return fallback;
  if (!matchesOutcome(text, ball, recent)) return fallback;
  return { text: line, source: res.source };
}

// ---------- (b) Ask the match ----------

/** Facts the AI is allowed to use, computed by our code from stored balls. */
function matchFacts(meta, card) {
  const innings = card.map((inn) => {
    const topBat = [...inn.batters].sort((a, b) => b.runs - a.runs || a.balls - b.balls)[0];
    const topBowl = [...inn.bowlers].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0];
    const lastOver = inn.overs[inn.overs.length - 1];
    return {
      innings: inn.innings,
      battingTeam: inn.battingTeam,
      score: `${inn.runs}/${inn.wickets}`,
      runs: inn.runs,
      wickets: inn.wickets,
      overs: inn.oversText,
      runRate: inn.runRate,
      fours: inn.fours,
      sixes: inn.sixes,
      extras: inn.extras.total,
      target: inn.target,
      // chase maths done here, by code, so neither the AI nor the rules ever do arithmetic
      ...(inn.target && meta.max_overs ? (() => {
        const ballsLeft = Math.max(0, meta.max_overs * 6 - inn.legalBalls);
        const runsNeeded = Math.max(0, inn.target - inn.runs);
        return { runsNeeded, ballsLeft, requiredRate: ballsLeft ? Number(((runsNeeded * 6) / ballsLeft).toFixed(2)) : null };
      })() : {}),
      topScorer: topBat ? { name: topBat.name, runs: topBat.runs, balls: topBat.balls } : null,
      bestBowler: topBowl ? { name: topBowl.name, wickets: topBowl.wickets, runs: topBowl.runs, overs: topBowl.oversText } : null,
      lastOver: lastOver ? { over: lastOver.over + 1, runs: lastOver.runs, wickets: lastOver.wickets, bowler: lastOver.bowler } : null,
      batters: inn.batters.map((x) => ({ name: x.name, runs: x.runs, balls: x.balls, fours: x.fours, sixes: x.sixes, strikeRate: x.strikeRate, out: x.out })),
      bowlers: inn.bowlers.map((x) => ({ name: x.name, overs: x.oversText, runs: x.runs, wickets: x.wickets, economy: x.economy })),
      fallOfWickets: inn.fallOfWickets,
    };
  });
  return { match: meta.title, maxOvers: meta.max_overs, innings };
}

/** Deterministic answers for the common questions. Returns null when it cannot tell. */
// Questions about anything outside this one match's recorded balls. Checked before the
// keyword rules, so "how many centuries in his career" is refused instead of matching "score".
const OUT_OF_SCOPE = /\b(career|history|historical|previous|last (season|year|match|game)|next (season|year|match|game)|tomorrow|yesterday|will (win|happen|score)|who will|predict|forecast|weather|pitch report|ipl|world cup|ranking|salary|age|born|centur(y|ies)|average in|record in|biography|news)\b/;

function ruleAnswer(question, facts) {
  const q = question.toLowerCase();
  if (OUT_OF_SCOPE.test(q)) return { answer: REFUSAL, used: [], refused: true };
  const cur = facts.innings[facts.innings.length - 1];
  if (!cur) return { answer: 'The match has not started yet, so there is no data to answer that.', used: [] };

  const player = [...facts.innings.flatMap((i) => i.batters)].find((b) => q.includes(b.name.toLowerCase().split(' ').pop()));
  if (player && /(run|score|how many|how much)/.test(q)) {
    return { answer: `${player.name} has ${player.runs} runs off ${player.balls} balls (${player.fours} fours, ${player.sixes} sixes)${player.out ? `, out ${player.out}` : ''}.`, used: ['batters'] };
  }
  if (/top scorer|highest scorer|most runs|top bat/.test(q)) {
    const all = facts.innings.flatMap((i) => i.batters.map((b) => ({ ...b, team: i.battingTeam })));
    const best = all.sort((a, b) => b.runs - a.runs)[0];
    return { answer: `${best.name} (${best.team}) is the top scorer with ${best.runs} off ${best.balls} balls.`, used: ['batters'] };
  }
  if (/wicket.?taker|best bowler|most wickets|top bowler/.test(q)) {
    const all = facts.innings.flatMap((i) => i.bowlers);
    const best = all.sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0];
    return { answer: `${best.name} has the most wickets: ${best.wickets} for ${best.runs} in ${best.overs} overs.`, used: ['bowlers'] };
  }
  if (/econom/.test(q)) {
    // at least one full over bowled, so a single dot ball does not win "best economy"
    const all = facts.innings.flatMap((i) => i.bowlers).filter((b) => parseFloat(b.overs) >= 1);
    if (!all.length) return { answer: 'No bowler has completed an over yet.', used: [] };
    const best = all.sort((a, b) => a.economy - b.economy)[0];
    return { answer: `${best.name} has the best economy: ${best.economy} (${best.runs} runs in ${best.overs} overs).`, used: ['bowlers'] };
  }
  if (/run rate|rr\b/.test(q) && !/required/.test(q)) {
    return { answer: `${cur.battingTeam} are scoring at ${cur.runRate} runs per over (${cur.score} in ${cur.overs} overs).`, used: ['runRate'] };
  }
  if (/six/.test(q)) return { answer: `${cur.battingTeam} have hit ${cur.sixes} sixes this innings.`, used: ['sixes'] };
  if (/four|boundar/.test(q)) return { answer: `${cur.battingTeam} have hit ${cur.fours} fours and ${cur.sixes} sixes this innings.`, used: ['fours', 'sixes'] };
  if (/extra/.test(q)) return { answer: `${cur.extras} extras conceded so far this innings.`, used: ['extras'] };
  if (/target|need|required|chase/.test(q)) {
    if (!cur.target) return { answer: `There is no target yet: ${cur.battingTeam} are batting first.`, used: [] };
    if (cur.runsNeeded === 0) return { answer: `${cur.battingTeam} have reached the target of ${cur.target}.`, used: ['target'] };
    return { answer: `${cur.battingTeam} need ${cur.runsNeeded} runs from ${cur.ballsLeft} balls to reach ${cur.target} (required rate ${cur.requiredRate}).`, used: ['runsNeeded', 'ballsLeft', 'target'] };
  }
  if (/score|how many runs|status|what.*happening/.test(q)) {
    return { answer: `${cur.battingTeam} are ${cur.score} after ${cur.overs} overs.`, used: ['score'] };
  }
  if (/last over/.test(q) && cur.lastOver) {
    return { answer: `Over ${cur.lastOver.over} by ${cur.lastOver.bowler} went for ${cur.lastOver.runs} runs and ${cur.lastOver.wickets} wicket(s).`, used: ['lastOver'] };
  }
  return null;
}

const REFUSAL = "I can only answer from this match's recorded balls, and that isn't in the data.";

/**
 * Answers a fan's question from stored match data only.
 * Strategy: let the LLM phrase an answer from our facts JSON, then verify every number.
 * If the LLM is unavailable or adds a number we did not give it, use the rule-based answer.
 */
async function ask(question, facts) {
  const rule = ruleAnswer(question, facts);
  // clearly out of scope: refuse without spending an AI call
  if (rule && rule.refused) return { answer: REFUSAL, grounded: true, source: 'rules', refused: true };
  const res = await complete(['groq', 'gemini', 'nvidia'], [
    {
      role: 'system',
      content:
        'You answer cricket fans\' questions about ONE match using ONLY the JSON facts given. ' +
        'Never invent or estimate numbers, players or events. Never do arithmetic that is not already in the facts. ' +
        `If the facts do not contain the answer (e.g. predictions about the future, other matches, player history, weather), reply exactly: "${REFUSAL}" ` +
        'Answer in at most 2 short sentences.',
    },
    { role: 'user', content: `Facts: ${JSON.stringify(facts)}\n\nQuestion: ${question}` },
  ], { maxTokens: 120, temperature: 0.1 });

  if (res) {
    const text = clean(res.text);
    if (text.includes(REFUSAL.slice(0, 30))) return { answer: rule ? rule.answer : REFUSAL, grounded: true, source: rule ? 'rules' : res.source, refused: !rule };
    if (isGrounded(text, facts)) return { answer: text, grounded: true, source: res.source, refused: false };
    console.warn('[ai] ask: discarded ungrounded answer');
  }
  if (rule) return { answer: rule.answer, grounded: true, source: 'rules', refused: false };
  return { answer: REFUSAL, grounded: true, source: 'rules', refused: true };
}

// ---------- chat moderation ----------

// A small local list catches the obvious cases instantly and works even when every AI is down.
const BLOCKLIST = [
  'fuck', 'shit', 'bitch', 'bastard', 'asshole', 'dick', 'cunt', 'slut', 'whore', 'retard',
  'moron', 'kill yourself', 'kys', 'go die', 'madarchod', 'bhenchod', 'chutiya',
  // threats and harassment, so they are blocked even when every AI provider is down
  'hurt you', 'kill you', 'find you', 'beat you', 'rape', 'worthless trash', 'piece of shit',
  'gandu', 'randi', 'harami', 'lanja', 'dengey', 'modda',
];
const normalise = (t) =>
  t.toLowerCase().replace(/[@4]/g, 'a').replace(/[1!|]/g, 'i').replace(/0/g, 'o').replace(/3/g, 'e').replace(/\$/g, 's').replace(/[^a-z\s]/g, '');

function localModeration(text) {
  const n = ` ${normalise(text)} `;
  const squashed = n.replace(/\s+/g, '');
  const hit = BLOCKLIST.find((w) => (w.includes(' ') ? n.includes(` ${w} `) || squashed.includes(w.replace(/ /g, '')) : new RegExp(`\\b${w}\\b`).test(n) || (w.length > 5 && squashed.includes(w))));
  return hit ? { blocked: true, reason: 'abusive language', source: 'rules' } : null;
}

async function moderate(text) {
  const local = localModeration(text);
  if (local) return local;
  const res = await complete(['groq', 'gemini', 'nvidia'], [
    {
      role: 'system',
      content:
        'You moderate a cricket fan chat. Reply with exactly one word: BLOCK if the message is abusive, hateful, harassing, sexual, threatening, ' +
        'or contains slurs in any language (including Hindi, Telugu, Tamil written in English letters); otherwise ALLOW. ' +
        'Banter about teams and players is ALLOW.',
    },
    { role: 'user', content: text },
  ], { maxTokens: 3, temperature: 0 });
  if (res && /^block/i.test(res.text)) return { blocked: true, reason: 'flagged by AI moderation', source: res.source };
  return { blocked: false, source: res ? res.source : 'rules' };
}

// ---------- G2: innings summary ----------

async function inningsSummary(meta, inn) {
  const facts = matchFacts(meta, [inn]).innings[0];
  const top = [...inn.batters].sort((a, b) => b.runs - a.runs)[0];
  const bowl = [...inn.bowlers].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0];
  const bestOver = [...inn.overs].sort((a, b) => b.runs - a.runs)[0];
  const fallback = {
    headline: `${inn.battingTeam} finish on ${inn.runs}/${inn.wickets} in ${inn.oversText} overs`,
    highlights: [
      top ? `${top.name} top-scored with ${top.runs} off ${top.balls}` : 'No batter reached double figures',
      bowl ? `${bowl.name} took ${bowl.wickets} for ${bowl.runs}` : 'No wickets fell',
      bestOver ? `Biggest over: over ${bestOver.over + 1} went for ${bestOver.runs}` : `${inn.fours} fours and ${inn.sixes} sixes`,
    ],
  };
  const res = await complete(['groq', 'gemini', 'nvidia'], [
    {
      role: 'system',
      content:
        'Summarise a cricket innings using ONLY the JSON facts. Return strict JSON: {"headline": string, "highlights": [string, string, string]}. ' +
        'Exactly 3 highlights, each under 15 words. Do not use any number that is not in the facts.',
    },
    { role: 'user', content: JSON.stringify(facts) },
  ], { maxTokens: 200, temperature: 0.4 });
  if (res) {
    try {
      const parsed = JSON.parse(res.text.replace(/^```json|```$/g, '').trim());
      if (parsed.headline && Array.isArray(parsed.highlights) && parsed.highlights.length === 3 && isGrounded(JSON.stringify(parsed), facts)) {
        return { summary: parsed, source: res.source };
      }
    } catch {}
  }
  return { summary: fallback, source: 'auto' };
}

function status() {
  const now = Date.now();
  return Object.fromEntries(
    Object.keys(config.ai.providers).map((n) => [n, {
      configured: Boolean(config.ai.providers[n].key),
      coolingDownForMs: Math.max(0, (cooldownUntil[n] || 0) - now),
      model: config.ai.providers[n].model,
      calls: usage.calls[n] || 0,
      failures: usage.failures[n] || 0,
      lastError: usage.lastError[n] || null,
      rpmLimit: config.ai.providers[n].rpm || null,
      usedLastDay: usedLastDay(n),
      rpdLimit: config.ai.providers[n].rpd || null,
      ...(probeLog[n] ? { probes: probeLog[n] } : {}),
      ...(catalogue[n] ? { catalogue: catalogue[n] } : {}),
      usedLastMinute: usedLastMinute(n),
    }])
  );
}

module.exports = {
  matchesOutcome,
  resolveModel,
  verifyModels,
  commentary, templateCommentary, ask, ruleAnswer, matchFacts, moderate, localModeration,
  inningsSummary, isGrounded, status, REFUSAL, oversString,
};
