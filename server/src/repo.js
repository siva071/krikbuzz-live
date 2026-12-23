/** All SQL lives here, so routes and the simulator never build queries themselves. */
const db = require('./db');

const BALL_COLS = `seq, game_no, innings, over_no, ball_in_over, batting_team, bowling_team, batter,
  non_striker, bowler, runs_bat, extras, extra_type, is_legal, is_wicket, wicket_kind, player_out,
  total_runs, total_wkts, legal_balls, target, commentary, commentary_source, created_at`;

function rowToBall(r, matchId) {
  return {
    type: 'ball',
    matchId,
    seq: Number(r.seq),
    gameNo: r.game_no,
    innings: r.innings,
    over: r.over_no,
    ballInOver: r.ball_in_over,
    battingTeam: r.batting_team,
    bowlingTeam: r.bowling_team,
    batter: r.batter,
    nonStriker: r.non_striker,
    bowler: r.bowler,
    runsBat: r.runs_bat,
    extras: r.extras,
    extraType: r.extra_type,
    isLegal: r.is_legal,
    isWicket: r.is_wicket,
    wicketKind: r.wicket_kind,
    playerOut: r.player_out,
    totalRuns: r.total_runs,
    totalWickets: r.total_wkts,
    legalBalls: r.legal_balls,
    target: r.target,
    commentary: r.commentary,
    commentarySource: r.commentary_source,
    ts: new Date(r.created_at).getTime(),
  };
}

const matches = {
  async ensureDemo(maxOvers) {
    await db.query(
      `INSERT INTO matches (id, title, team_a, team_b, max_overs, status)
       VALUES ('demo', 'Deccan Strikers vs Coastal Kings', 'Deccan Strikers', 'Coastal Kings', $1, 'live')
       ON CONFLICT (id) DO NOTHING`,
      [maxOvers]
    );
  },
  async list() {
    const { rows } = await db.query(
      `SELECT id, title, team_a, team_b, max_overs, game_no, status, last_seq, state FROM matches ORDER BY created_at`
    );
    return rows;
  },
  async get(id) {
    const { rows } = await db.query(
      `SELECT id, title, team_a, team_b, max_overs, game_no, status, last_seq, state FROM matches WHERE id = $1`,
      [id]
    );
    return rows[0] || null;
  },
  async setMaxOvers(id, maxOvers) {
    await db.query(`UPDATE matches SET max_overs = $2, updated_at = now() WHERE id = $1`, [id, maxOvers]);
  },
  async setStatus(id, status) {
    await db.query(`UPDATE matches SET status = $2, updated_at = now() WHERE id = $1`, [id, status]);
  },
};

const balls = {
  /**
   * Persist one delivery and the simulator state atomically, assigning the next seq.
   * The row lock on matches serialises writers, so seq can never repeat or skip.
   */
  async insert(matchId, ball, state) {
    return db.tx(async (c) => {
      const { rows } = await c.query(
        `UPDATE matches SET last_seq = last_seq + 1, state = $2, game_no = $3, updated_at = now()
         WHERE id = $1 RETURNING last_seq`,
        [matchId, state, state.gameNo]
      );
      if (!rows.length) throw new Error(`match ${matchId} not found`);
      const seq = Number(rows[0].last_seq);
      const ins = await c.query(
        `INSERT INTO balls (match_id, seq, game_no, innings, over_no, ball_in_over, batting_team, bowling_team,
           batter, non_striker, bowler, runs_bat, extras, extra_type, is_legal, is_wicket, wicket_kind,
           player_out, total_runs, total_wkts, legal_balls, target)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
         RETURNING ${BALL_COLS}`,
        [matchId, seq, ball.gameNo, ball.innings, ball.over, ball.ballInOver, ball.battingTeam, ball.bowlingTeam,
          ball.batter, ball.nonStriker, ball.bowler, ball.runsBat, ball.extras, ball.extraType, ball.isLegal,
          ball.isWicket, ball.wicketKind, ball.playerOut, ball.totalRuns, ball.totalWickets, ball.legalBalls,
          ball.target]
      );
      return rowToBall(ins.rows[0], matchId);
    });
  },
  /** Every ball after `since`, in order. Used by REST replay and WebSocket catch-up. */
  async since(matchId, since, limit = 5000) {
    const { rows } = await db.query(
      `SELECT ${BALL_COLS} FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq LIMIT $3`,
      [matchId, since, limit]
    );
    return rows.map((r) => rowToBall(r, matchId));
  },
  async forGame(matchId, gameNo) {
    const { rows } = await db.query(
      `SELECT ${BALL_COLS} FROM balls WHERE match_id = $1 AND game_no = $2 ORDER BY seq`,
      [matchId, gameNo]
    );
    return rows.map((r) => rowToBall(r, matchId));
  },
  async oldestSeq(matchId) {
    const { rows } = await db.query(`SELECT min(seq) AS s FROM balls WHERE match_id = $1`, [matchId]);
    return rows[0].s == null ? null : Number(rows[0].s);
  },
  async setCommentary(matchId, seq, text, source) {
    await db.query(
      `UPDATE balls SET commentary = $3, commentary_source = $4 WHERE match_id = $1 AND seq = $2`,
      [matchId, seq, text, source]
    );
  },
  async recentCommentary(matchId, gameNo, limit = 6) {
    const { rows } = await db.query(
      `SELECT commentary FROM balls WHERE match_id = $1 AND game_no = $2 AND commentary IS NOT NULL
       ORDER BY seq DESC LIMIT $3`,
      [matchId, gameNo, limit]
    );
    return rows.map((r) => r.commentary).reverse();
  },
  /** Keeps storage bounded: the demo loops forever, so old games are dropped. */
  async pruneGames(matchId, keepFromGame) {
    const r = await db.query(`DELETE FROM balls WHERE match_id = $1 AND game_no < $2`, [matchId, keepFromGame]);
    await db.query(`DELETE FROM chat_messages WHERE match_id = $1 AND created_at < now() - interval '2 days'`, [matchId]);
    return r.rowCount;
  },
};

const users = {
  async create({ email, name, passwordHash, role = 'fan' }) {
    const { rows } = await db.query(
      `INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, $3, $4)
       RETURNING id, email, name, role, created_at`,
      [email, name, passwordHash, role]
    );
    return rows[0];
  },
  async byEmail(email) {
    const { rows } = await db.query(`SELECT * FROM users WHERE lower(email) = lower($1)`, [email]);
    return rows[0] || null;
  },
  async byId(id) {
    const { rows } = await db.query(`SELECT id, email, name, role, created_at FROM users WHERE id = $1`, [id]);
    return rows[0] || null;
  },
  async upsertAdmin({ email, name, passwordHash }) {
    await db.query(
      `INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, $3, 'admin')
       ON CONFLICT (lower(email)) DO UPDATE SET role = 'admin', password_hash = EXCLUDED.password_hash`,
      [email, name, passwordHash]
    );
  },
};

const predictions = {
  /**
   * Multi-instance path: the open-over check and the INSERT run in one transaction that
   * holds a share lock on the match row. Bowling a ball updates that row, so it waits for us
   * (or we wait for it): an over can never start between our check and our insert.
   */
  async createIfOpen({ matchId, userId, innings, over, bucket, windowOf }) {
    return db.tx(async (c) => {
      const { rows } = await c.query('SELECT state FROM matches WHERE id = $1 FOR SHARE', [matchId]);
      const w = windowOf(rows[0] && rows[0].state);
      if (!w) return { locked: true, window: null };
      if (innings !== w.innings || over < w.over || over > w.maxOver) return { locked: true, window: w };
      const ins = await c.query(
        `INSERT INTO predictions (match_id, game_no, user_id, innings, over_no, bucket)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, innings, over_no, bucket, created_at`,
        [matchId, w.gameNo, userId, innings, over, bucket]
      );
      return { created: ins.rows[0], window: w };
    });
  },
  async create({ matchId, gameNo, userId, innings, over, bucket }) {
    const { rows } = await db.query(
      `INSERT INTO predictions (match_id, game_no, user_id, innings, over_no, bucket)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, innings, over_no, bucket, created_at`,
      [matchId, gameNo, userId, innings, over, bucket]
    );
    return rows[0];
  },
  /** Scores every open prediction for one over in a single statement. Idempotent. */
  async scoreOver({ matchId, gameNo, innings, over, runs, bucket }) {
    const { rowCount } = await db.query(
      `UPDATE predictions
         SET actual_runs = $5,
             points = CASE
               WHEN bucket = $6 THEN 10
               WHEN abs(array_position(ARRAY['0-5','6-10','11+'], bucket)
                      - array_position(ARRAY['0-5','6-10','11+'], $6::text)) = 1 THEN 3
               ELSE 0 END,
             scored_at = now()
       WHERE match_id = $1 AND game_no = $2 AND innings = $3 AND over_no = $4 AND points IS NULL`,
      [matchId, gameNo, innings, over, runs, bucket]
    );
    return rowCount;
  },
  async leaderboard(matchId, gameNo, limit = 20) {
    const { rows } = await db.query(
      `SELECT u.id AS user_id, u.name, sum(p.points)::int AS points,
              count(*)::int AS predictions,
              count(*) FILTER (WHERE p.points = 10)::int AS exact
         FROM predictions p JOIN users u ON u.id = p.user_id
        WHERE p.match_id = $1 AND p.game_no = $2 AND p.points IS NOT NULL
        GROUP BY u.id, u.name
        ORDER BY points DESC, exact DESC, min(p.created_at) ASC
        LIMIT $3`,
      [matchId, gameNo, limit]
    );
    return rows.map((r, i) => ({ rank: i + 1, userId: Number(r.user_id), name: r.name, points: r.points, predictions: r.predictions, exact: r.exact }));
  },
  /** the fan's own numbers for the dashboard: this game (points + rank) and every game of this match */
  async stats(matchId, gameNo, userId) {
    const { rows } = await db.query(
      `WITH board AS (
         SELECT user_id, sum(points)::int AS points,
                rank() OVER (ORDER BY sum(points) DESC)::int AS rank
           FROM predictions
          WHERE match_id = $1 AND game_no = $2 AND points IS NOT NULL
          GROUP BY user_id
       )
       SELECT
         (SELECT rank FROM board WHERE user_id = $3) AS game_rank,
         (SELECT count(*)::int FROM board) AS players,
         coalesce(sum(p.points) FILTER (WHERE p.game_no = $2), 0)::int AS g_pts,
         coalesce(sum(p.points), 0)::int AS total_points,
         count(*) FILTER (WHERE p.points IS NOT NULL)::int AS scored,
         count(*) FILTER (WHERE p.points = 10)::int AS exact,
         count(*) FILTER (WHERE p.points = 3)::int AS close,
         count(DISTINCT p.game_no)::int AS games
       FROM predictions p WHERE p.match_id = $1 AND p.user_id = $3`,
      [matchId, gameNo, userId]
    );
    const r = rows[0];
    return {
      gamePoints: r.g_pts,
      gameRank: r.game_rank ?? null,
      players: r.players,
      totalPoints: r.total_points,
      scored: r.scored,
      exact: r.exact,
      close: r.close,
      games: r.games,
    };
  },
  async mine(matchId, gameNo, userId) {
    const { rows } = await db.query(
      `SELECT innings, over_no, bucket, points, actual_runs FROM predictions
        WHERE match_id = $1 AND game_no = $2 AND user_id = $3 ORDER BY innings, over_no`,
      [matchId, gameNo, userId]
    );
    return rows.map((r) => ({ innings: r.innings, over: r.over_no, bucket: r.bucket, points: r.points, actualRuns: r.actual_runs }));
  },
};

const chat = {
  async create(matchId, userId, text) {
    const { rows } = await db.query(
      `INSERT INTO chat_messages (match_id, user_id, text) VALUES ($1, $2, $3) RETURNING id, created_at`,
      [matchId, userId, text]
    );
    return rows[0];
  },
  async recent(matchId, limit = 50) {
    const { rows } = await db.query(
      `SELECT m.id, m.text, m.created_at, u.id AS user_id, u.name
         FROM chat_messages m JOIN users u ON u.id = m.user_id
        WHERE m.match_id = $1 ORDER BY m.id DESC LIMIT $2`,
      [matchId, limit]
    );
    return rows.reverse().map((r) => ({ type: 'chat', id: Number(r.id), matchId, userId: Number(r.user_id), name: r.name, text: r.text, ts: new Date(r.created_at).getTime() }));
  },
};

const summaries = {
  async save(matchId, gameNo, innings, summary, source) {
    await db.query(
      `INSERT INTO innings_summaries (match_id, game_no, innings, summary, source) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT DO NOTHING`,
      [matchId, gameNo, innings, summary, source]
    );
  },
  async forGame(matchId, gameNo) {
    const { rows } = await db.query(
      `SELECT innings, summary, source FROM innings_summaries WHERE match_id = $1 AND game_no = $2 ORDER BY innings`,
      [matchId, gameNo]
    );
    return rows;
  },
};

module.exports = { matches, balls, users, predictions, chat, summaries, rowToBall };
