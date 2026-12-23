/**
 * Ball simulator for the always-live "demo" match.
 *
 * Pipeline for every delivery (the order is the whole point):
 *   1. compute next ball from state           (pure, cricket.js)
 *   2. INSERT ball + UPDATE state in one tx   (seq assigned by the DB row lock)
 *   3. publish to WebSocket hub               (only after it is durable, so a replay
 *                                              can never miss a ball a fan already saw)
 *   4. fire-and-forget: AI commentary, over scoring, innings summary
 *
 * There is exactly one writer per match (this loop), so seq order == bowling order.
 */
const crypto = require('crypto');
const config = require('./config');
const cricket = require('./cricket');
const repo = require('./repo');
const ai = require('./ai');

class Simulator {
  constructor({ hub, matchId = 'demo', intervalMs = config.simulator.intervalMs, maxOvers = config.simulator.maxOvers }) {
    this.hub = hub;
    this.matchId = matchId;
    this.intervalMs = intervalMs;
    this.maxOvers = maxOvers;
    this.running = false;
    this.paused = false; // admin pause
    this.idle = false; // auto pause when nobody watches
    this.lastActivity = Date.now();
    this.busy = Promise.resolve();
    this.commentaryQueue = [];
    this.commentaryBusy = false;
    this.lastBallAt = 0;
  }

  async start() {
    await repo.matches.ensureDemo(this.maxOvers);
    let m = await repo.matches.get(this.matchId);
    // The configured match length wins, and the DB row is updated to match, so the UI
    // (which reads max_overs from the row) and the simulator can never disagree.
    if (m.max_overs !== this.maxOvers) {
      await repo.matches.setMaxOvers(this.matchId, this.maxOvers);
      m = await repo.matches.get(this.matchId);
    }
    this.meta = m;
    const saved = m.state && m.state.gameNo ? m.state : null;
    if (saved && saved.maxOvers === this.maxOvers) {
      this.state = saved; // resume exactly where we stopped
    } else {
      // no saved game, or one played to a different length: start a clean game
      this.state = cricket.newGame((m.game_no || 0) + (saved ? 1 : 0) || 1, this.maxOvers);
    }
    this.random = cricket.rng(crypto.randomInt(1, 2 ** 31));
    this.running = true;
    this.schedule();
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
  }

  /** Called on every WS connection or match API request. Wakes the simulator if idle. */
  touch() {
    this.lastActivity = Date.now();
    if (this.idle) {
      this.idle = false;
      console.log('[sim] viewer arrived, resuming');
      clearTimeout(this.timer);
      this.schedule(0);
    }
  }

  isIdle() {
    if (config.simulator.alwaysOn) return false;
    const watching = this.hub ? this.hub.viewers(this.matchId) > 0 : false;
    return !watching && Date.now() - this.lastActivity > config.simulator.idlePauseMs;
  }

  schedule(delay = this.intervalMs) {
    if (!this.running) return;
    this.timer = setTimeout(() => this.tick(), delay);
  }

  async tick() {
    if (!this.running) return;
    if (this.paused) return this.schedule();
    if (this.isIdle()) {
      if (!this.idle) console.log('[sim] nobody watching, pausing so the database can sleep');
      this.idle = true;
      return; // touch() restarts the loop
    }
    const started = Date.now();
    try {
      await this.bowl();
    } catch (e) {
      console.error('[sim] tick failed:', e.message);
    }
    // keep a steady cadence: subtract the time spent writing
    this.schedule(Math.max(200, this.intervalMs - (Date.now() - started)));
  }

  /** Bowl one ball. Serialised so admin "next ball" can never race the timer. */
  bowl(forced) {
    return this.exclusive(() => this._bowl(forced));
  }

  /**
   * Runs fn with no ball being bowled at the same time. Predictions use this, so
   * "is this over still open?" and the INSERT happen before the over's first ball.
   */
  exclusive(fn) {
    const run = this.busy.then(fn);
    this.busy = run.catch(() => {});
    return run;
  }

  async _bowl(forced) {
    if (this.state.result) await this.startNextGame();

    const { ball, state, events } = cricket.nextDelivery(this.state, this.random, forced);
    const saved = await repo.balls.insert(this.matchId, ball, state); // durable first
    this.state = state;
    this.lastBallAt = Date.now();

    // serverTs = moment of broadcast, lets clients (and our load test) measure delivery latency
    const msg = {
      ...saved,
      score: cricket.liveScore(saved, this.state.maxOvers),
      // which over is open for predictions after this ball, so clients lock/unlock without polling
      predictionWindow: this.predictionWindow(),
      serverTs: Date.now(),
    };
    this.hub && this.hub.publish(this.matchId, msg); // then broadcast

    this.queueCommentary(saved);
    if (events.includes('over_end')) this.scoreOver(saved).catch((e) => console.error('[sim] scoring:', e.message));
    if (events.includes('innings_end')) this.summarise(saved).catch((e) => console.error('[sim] summary:', e.message));
    if (events.includes('game_end')) {
      this.hub && this.hub.publish(this.matchId, { type: 'game_end', matchId: this.matchId, gameNo: saved.gameNo, result: state.result });
    }
    return msg;
  }

  async startNextGame() {
    const gameNo = this.state.gameNo + 1;
    this.state = cricket.newGame(gameNo, this.maxOvers);
    const pruned = await repo.balls.pruneGames(this.matchId, gameNo - config.simulator.keepGames + 1);
    if (pruned) console.log(`[sim] pruned ${pruned} balls from old games`);
    this.hub && this.hub.publish(this.matchId, { type: 'game_start', matchId: this.matchId, gameNo });
  }

  /** Over finished: score every prediction for it, then push the new leaderboard. */
  async scoreOver(lastBall) {
    const overBalls = (await repo.balls.forGame(this.matchId, lastBall.gameNo)).filter(
      (b) => b.innings === lastBall.innings && b.over === lastBall.over
    );
    const runs = overBalls.reduce((a, b) => a + b.runsBat + b.extras, 0);
    const bucket = cricket.bucketFor(runs);
    const scored = await repo.predictions.scoreOver({
      matchId: this.matchId, gameNo: lastBall.gameNo, innings: lastBall.innings, over: lastBall.over, runs, bucket,
    });
    const leaderboard = await repo.predictions.leaderboard(this.matchId, lastBall.gameNo);
    this.hub && this.hub.publish(this.matchId, {
      type: 'over_end', matchId: this.matchId, innings: lastBall.innings, over: lastBall.over, runs, bucket, scored, leaderboard,
    });
  }

  async summarise(lastBall) {
    const card = cricket.scoreboard(await repo.balls.forGame(this.matchId, lastBall.gameNo));
    const inn = card.find((i) => i.innings === lastBall.innings);
    if (!inn) return;
    const { summary, source } = await ai.inningsSummary(this.meta, inn);
    await repo.summaries.save(this.matchId, lastBall.gameNo, lastBall.innings, summary, source);
    this.hub && this.hub.publish(this.matchId, { type: 'innings_summary', matchId: this.matchId, gameNo: lastBall.gameNo, innings: lastBall.innings, summary, source });
  }

  /**
   * Commentary runs beside the feed, never in front of it. If AI is slow and balls pile up,
   * we only send the newest one to the AI and give older ones the instant template line,
   * so commentary can never fall further and further behind the score.
   */
  queueCommentary(ball) {
    this.commentaryQueue.push(ball);
    if (!this.commentaryBusy) this.drainCommentary();
  }

  async drainCommentary() {
    this.commentaryBusy = true;
    try {
      while (this.commentaryQueue.length) {
        const backlog = this.commentaryQueue.splice(0, this.commentaryQueue.length - 1);
        for (const b of backlog) await this.saveCommentary(b, { text: ai.templateCommentary(b), source: 'auto' });
        const ball = this.commentaryQueue.shift();
        const useAi = this.hub ? this.hub.viewers(this.matchId) > 0 : true;
        const recent = this.recentLines || [];
        const c = await ai.commentary(ball, { useAi, recent });
        this.recentLines = [...recent, c.text].slice(-5);
        await this.saveCommentary(ball, c);
      }
    } catch (e) {
      console.error('[sim] commentary:', e.message);
    } finally {
      this.commentaryBusy = false;
    }
  }

  async saveCommentary(ball, c) {
    await repo.balls.setCommentary(this.matchId, ball.seq, c.text, c.source);
    this.hub && this.hub.publish(this.matchId, { type: 'commentary', matchId: this.matchId, ballSeq: ball.seq, text: c.text, source: c.source });
  }

  /** Which over fans may still predict on. Locks as soon as the over's first delivery is bowled. */
  predictionWindow() {
    const s = this.state;
    if (!s || s.result) return null;
    const currentOver = Math.floor(s.legalBalls / 6);
    const nextOpen = s.overHasStarted ? currentOver + 1 : currentOver;
    if (nextOpen >= s.maxOvers) return null;
    return { innings: s.innings, over: nextOpen, gameNo: s.gameNo, maxOver: Math.min(nextOpen + 1, s.maxOvers - 1) };
  }

  info() {
    return {
      running: this.running, paused: this.paused, idle: this.idle, intervalMs: this.intervalMs,
      gameNo: this.state?.gameNo, innings: this.state?.innings, lastBallAt: this.lastBallAt,
    };
  }
}

module.exports = { Simulator };
