const express = require('express');
const config = require('./config');
const repo = require('./repo');
const cricket = require('./cricket');
const ai = require('./ai');
const auth = require('./auth');
const { HttpError } = require('./errors');
const { SlidingWindow } = require('./ratelimit');

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function buildRouter({ hub, sim }) {
  const r = express.Router();
  const chatLimiter = new SlidingWindow(config.chat.limit, config.chat.windowMs);
  const askLimiter = new SlidingWindow(10, 60000);
  const authLimiter = new SlidingWindow(20, 60000);

  const simFor = (id) => (sim && sim.matchId === id ? sim : null);

  /** Loads the match and wakes its simulator (fans are around). */
  const loadMatch = wrap(async (req, _res, next) => {
    const m = await repo.matches.get(req.params.id);
    if (!m) throw new HttpError(404, 'match_not_found', `Match ${req.params.id} not found`);
    req.match = m;
    req.sim = simFor(m.id);
    if (req.sim) req.sim.touch();
    next();
  });

  // ---------- health ----------
  // Must stay cheap and must not touch the database: uptime pingers call it every few minutes
  // and we want Neon to be able to sleep.
  r.get('/health', (_req, res) => res.json({ status: 'ok' }));

  r.get('/health/details', wrap(async (_req, res) => {
    res.json({ status: 'ok', viewers: hub.viewers(), hub: hub.stats, simulator: sim && sim.info(), ai: ai.status() });
  }));

  // ---------- auth ----------
  const limitAuth = (req, _res, next) => {
    const t = authLimiter.take(req.ip);
    return t.allowed ? next() : next(new HttpError(429, 'too_many_attempts', 'Too many attempts, try again in a minute'));
  };
  r.post('/auth/signup', limitAuth, wrap(async (req, res) => res.status(201).json(await auth.signup(req.body || {}))));
  r.post('/auth/login', limitAuth, wrap(async (req, res) => res.json(await auth.login(req.body || {}))));
  r.get('/auth/me', auth.requireAuth, wrap(async (req, res) => {
    const u = await repo.users.byId(req.user.id);
    if (!u) throw new HttpError(401, 'invalid_token', 'User no longer exists');
    res.json({ user: { id: Number(u.id), email: u.email, name: u.name, role: u.role } });
  }));

  // ---------- matches ----------
  r.get('/matches', wrap(async (_req, res) => {
    if (sim) sim.touch();
    const rows = await repo.matches.list();
    res.json({
      matches: rows.map((m) => ({
        id: m.id, title: m.title, teams: [m.team_a, m.team_b], status: m.status, maxOvers: m.max_overs,
        gameNo: m.game_no, lastSeq: Number(m.last_seq), viewers: hub.viewers(m.id),
      })),
    });
  }));

  r.get('/matches/:id', loadMatch, wrap(async (req, res) => {
    const m = req.match;
    const balls = await repo.balls.forGame(m.id, m.game_no);
    res.json({
      match: { id: m.id, title: m.title, teams: [m.team_a, m.team_b], status: m.status, maxOvers: m.max_overs, gameNo: m.game_no, lastSeq: Number(m.last_seq) },
      scorecard: cricket.scoreboard(balls),
      live: balls.length ? cricket.liveScore(balls[balls.length - 1], m.max_overs) : null,
      predictionWindow: req.sim ? req.sim.predictionWindow() : null,
      summaries: await repo.summaries.forGame(m.id, m.game_no),
    });
  }));

  // Contract: GET /api/matches/:id/balls?since=<seq> -> { balls: [...] } every ball after seq
  r.get('/matches/:id/balls', loadMatch, wrap(async (req, res) => {
    const since = req.query.since === undefined ? 0 : Number(req.query.since);
    if (!Number.isInteger(since) || since < 0) throw new HttpError(400, 'invalid_since', 'since must be a non-negative integer');
    const limit = Math.min(Number(req.query.limit) || 5000, 5000);
    const balls = await repo.balls.since(req.match.id, since, limit);
    const oldest = balls.length ? balls[0].seq : null;
    res.json({
      balls,
      lastSeq: balls.length ? balls[balls.length - 1].seq : since,
      // old looped games are pruned; tell the client if part of the range no longer exists
      truncated: oldest != null && oldest > since + 1,
    });
  }));

  // "Catch-up capsule": what a fan missed since seq, summarised from stored balls
  r.get('/matches/:id/catchup', loadMatch, wrap(async (req, res) => {
    const since = Number(req.query.since);
    if (!Number.isInteger(since) || since < 0) throw new HttpError(400, 'invalid_since', 'since must be a non-negative integer');
    res.json({ capsule: cricket.catchUp(await repo.balls.since(req.match.id, since, 5000)) });
  }));

  // ---------- predictions ----------
  r.post('/matches/:id/predictions', auth.requireAuth, loadMatch, wrap(async (req, res) => {
    const { innings, over, bucket } = req.body || {};
    if (!cricket.BUCKETS.includes(bucket)) throw new HttpError(400, 'invalid_bucket', 'bucket must be "0-5", "6-10" or "11+"');
    if (!Number.isInteger(innings) || !Number.isInteger(over)) throw new HttpError(400, 'invalid_over', 'innings and over must be integers');
    if (!req.sim) throw new HttpError(409, 'not_live', 'Predictions are only open on a live match');

    // check-and-insert runs exclusively with the simulator: the over cannot start in between
    const created = await req.sim.exclusive(async () => {
      const w = req.sim.predictionWindow();
      if (!w) throw new HttpError(409, 'prediction_locked', 'No over is open for predictions right now');
      if (innings !== w.innings || over < w.over || over > w.maxOver) {
        throw new HttpError(409, 'prediction_locked', `Over ${over} of innings ${innings} is not open. Open over: ${w.over} of innings ${w.innings}`, { open: { innings: w.innings, over: w.over } });
      }
      try {
        return await repo.predictions.create({ matchId: req.match.id, gameNo: w.gameNo, userId: req.user.id, innings, over, bucket });
      } catch (e) {
        if (e.code === '23505') throw new HttpError(409, 'already_predicted', 'You already predicted this over');
        throw e;
      }
    });
    res.status(201).json({ prediction: { id: Number(created.id), innings: created.innings, over: created.over_no, bucket: created.bucket } });
  }));

  r.get('/matches/:id/predictions/me', auth.requireAuth, loadMatch, wrap(async (req, res) => {
    const [predictions, stats] = await Promise.all([
      repo.predictions.mine(req.match.id, req.match.game_no, req.user.id),
      repo.predictions.stats(req.match.id, req.match.game_no, req.user.id),
    ]);
    res.json({ predictions, stats, window: req.sim ? req.sim.predictionWindow() : null });
  }));

  r.get('/matches/:id/leaderboard', loadMatch, wrap(async (req, res) => {
    res.json({ leaderboard: await repo.predictions.leaderboard(req.match.id, req.match.game_no) });
  }));

  // ---------- chat ----------
  r.get('/matches/:id/chat', loadMatch, wrap(async (req, res) => {
    res.json({ messages: await repo.chat.recent(req.match.id) });
  }));

  r.post('/matches/:id/chat', auth.requireAuth, loadMatch, wrap(async (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text || text.length > 280) throw new HttpError(400, 'invalid_text', 'text must be 1 to 280 characters');

    const t = chatLimiter.take(`${req.user.id}`);
    if (!t.allowed) {
      res.set('Retry-After', String(Math.ceil(t.retryAfterMs / 1000)));
      throw new HttpError(429, 'rate_limited', `Slow down: ${config.chat.limit} messages per ${config.chat.windowMs / 1000} seconds`, { retryAfterMs: t.retryAfterMs });
    }
    const mod = await ai.moderate(text);
    if (mod.blocked) throw new HttpError(422, 'message_blocked', 'Message blocked by moderation', { reason: mod.reason });

    const saved = await repo.chat.create(req.match.id, req.user.id, text);
    const msg = { type: 'chat', id: Number(saved.id), matchId: req.match.id, userId: req.user.id, name: req.user.name, text, ts: new Date(saved.created_at).getTime() };
    hub.publish(req.match.id, msg);
    res.status(201).json({ message: msg });
  }));

  // ---------- ask the match ----------
  r.post('/matches/:id/ask', auth.requireAuth, loadMatch, wrap(async (req, res) => {
    const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
    if (!question || question.length > 200) throw new HttpError(400, 'invalid_question', 'question must be 1 to 200 characters');
    const t = askLimiter.take(`${req.user.id}`);
    if (!t.allowed) throw new HttpError(429, 'rate_limited', 'Too many questions, try again in a minute');

    const balls = await repo.balls.forGame(req.match.id, req.match.game_no);
    const facts = ai.matchFacts(req.match, cricket.scoreboard(balls));
    const result = await ai.ask(question, facts);
    res.json({ answer: result.answer, grounded: result.grounded, refused: result.refused, source: result.source, asOfSeq: balls.length ? balls[balls.length - 1].seq : 0 });
  }));

  // ---------- admin ----------
  r.post('/matches/:id/simulate', auth.requireAuth, auth.requireRole('admin'), loadMatch, wrap(async (req, res) => {
    if (!req.sim) throw new HttpError(409, 'no_simulator', 'This match has no simulator');
    const { action = 'next', ball, intervalMs } = req.body || {};
    switch (action) {
      case 'next': {
        let forced;
        try {
          forced = ball ? { ...ball } : undefined;
          if (forced) cricket.nextDelivery(req.sim.state, Math.random, forced); // validate only
        } catch (e) {
          throw new HttpError(400, 'invalid_ball', e.message);
        }
        const b = await req.sim.bowl(forced);
        return res.json({ ok: true, ball: b });
      }
      case 'pause':
        req.sim.paused = true;
        await repo.matches.setStatus(req.match.id, 'paused');
        break;
      case 'resume':
        req.sim.paused = false;
        await repo.matches.setStatus(req.match.id, 'live');
        break;
      case 'speed':
        if (!Number.isInteger(intervalMs) || intervalMs < 500 || intervalMs > 3000) {
          throw new HttpError(400, 'invalid_interval', 'intervalMs must be 500 to 3000 (the brief needs a ball at least every 3 s)');
        }
        req.sim.intervalMs = intervalMs;
        break;
      default:
        throw new HttpError(400, 'invalid_action', 'action must be next, pause, resume or speed');
    }
    res.json({ ok: true, simulator: req.sim.info() });
  }));

  return r;
}

module.exports = { buildRouter };
