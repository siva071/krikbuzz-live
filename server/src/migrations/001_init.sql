-- Krikbuzz Live: initial schema
-- Design rules:
--  * balls are append-only and identified by (match_id, seq). seq is a strictly
--    increasing integer per match; it never resets, even when the demo match loops.
--  * Uniqueness that matters for correctness is enforced by the database, not by
--    application code (no double predictions, no duplicate seq).

CREATE TABLE IF NOT EXISTS users (
  id            BIGSERIAL PRIMARY KEY,
  email         TEXT NOT NULL,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- emails are compared case-insensitively
CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_uq ON users (lower(email));

CREATE TABLE IF NOT EXISTS matches (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  team_a      TEXT NOT NULL,
  team_b      TEXT NOT NULL,
  max_overs   INT  NOT NULL DEFAULT 10 CHECK (max_overs BETWEEN 1 AND 50),
  game_no     INT  NOT NULL DEFAULT 1,       -- increments each time the demo loops
  status      TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('scheduled', 'live', 'paused', 'completed')),
  state       JSONB NOT NULL DEFAULT '{}',   -- simulator state, written in the same tx as each ball
  last_seq    BIGINT NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS balls (
  match_id      TEXT    NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seq           BIGINT  NOT NULL CHECK (seq > 0),
  game_no       INT     NOT NULL,
  innings       SMALLINT NOT NULL CHECK (innings IN (1, 2)),
  over_no       SMALLINT NOT NULL CHECK (over_no >= 0),      -- 0-based over index
  ball_in_over  SMALLINT NOT NULL CHECK (ball_in_over BETWEEN 0 AND 6), -- legal balls bowled in this over after this delivery
  batting_team  TEXT    NOT NULL,
  bowling_team  TEXT    NOT NULL,
  batter        TEXT    NOT NULL,
  non_striker   TEXT    NOT NULL,
  bowler        TEXT    NOT NULL,
  runs_bat      SMALLINT NOT NULL DEFAULT 0 CHECK (runs_bat BETWEEN 0 AND 7),
  extras        SMALLINT NOT NULL DEFAULT 0 CHECK (extras BETWEEN 0 AND 7),
  extra_type    TEXT    CHECK (extra_type IN ('wd', 'nb', 'lb', 'b')),
  is_legal      BOOLEAN NOT NULL,
  is_wicket     BOOLEAN NOT NULL DEFAULT false,
  wicket_kind   TEXT    CHECK (wicket_kind IN ('bowled', 'caught', 'lbw', 'run out', 'stumped')),
  player_out    TEXT,
  -- running totals after this delivery (denormalised so a single row is self-describing)
  total_runs    SMALLINT NOT NULL,
  total_wkts    SMALLINT NOT NULL,
  legal_balls   SMALLINT NOT NULL,
  target        SMALLINT,
  commentary        TEXT,
  commentary_source TEXT CHECK (commentary_source IN ('nvidia', 'groq', 'gemini', 'auto')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, seq),
  CHECK (NOT is_wicket OR wicket_kind IS NOT NULL),
  CHECK (is_legal = (extra_type IS NULL OR extra_type IN ('lb', 'b')))
);
-- the "Ask the match" and scoreboard queries read one game at a time
CREATE INDEX IF NOT EXISTS balls_match_game_idx ON balls (match_id, game_no, seq);

CREATE TABLE IF NOT EXISTS predictions (
  id         BIGSERIAL PRIMARY KEY,
  match_id   TEXT   NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  game_no    INT    NOT NULL,
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  innings    SMALLINT NOT NULL CHECK (innings IN (1, 2)),
  over_no    SMALLINT NOT NULL CHECK (over_no >= 0),
  bucket     TEXT   NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
  points     SMALLINT,                       -- NULL until the over is scored
  actual_runs SMALLINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  scored_at  TIMESTAMPTZ,
  -- one prediction per fan per over: enforced here, so a race between two
  -- requests can never create a duplicate
  CONSTRAINT predictions_one_per_over UNIQUE (match_id, game_no, user_id, innings, over_no)
);
CREATE INDEX IF NOT EXISTS predictions_scoring_idx ON predictions (match_id, game_no, innings, over_no) WHERE points IS NULL;
CREATE INDEX IF NOT EXISTS predictions_leaderboard_idx ON predictions (match_id, game_no, user_id) WHERE points IS NOT NULL;

CREATE TABLE IF NOT EXISTS chat_messages (
  id         BIGSERIAL PRIMARY KEY,
  match_id   TEXT   NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text       TEXT   NOT NULL CHECK (char_length(text) BETWEEN 1 AND 280),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_match_idx ON chat_messages (match_id, id DESC);

CREATE TABLE IF NOT EXISTS innings_summaries (
  match_id   TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  game_no    INT  NOT NULL,
  innings    SMALLINT NOT NULL,
  summary    JSONB NOT NULL,
  source     TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, game_no, innings)
);
