# Architecture

## Overview

```mermaid
flowchart LR
  subgraph Browser["Fan's browser (Next.js on Vercel)"]
    UI[Match Pulse UI]
    Feed[useMatchFeed hook<br/>WebSocket + REST gap fill]
  end

  subgraph API["Node 22 API (Render, Singapore)"]
    REST[Express REST /api]
    Hub[WebSocket hub /ws]
    Sim[Match simulator<br/>single writer]
    AI[AI layer<br/>commentary, ask, moderation]
  end

  DB[(Neon Postgres<br/>Singapore)]
  LLM[[NVIDIA / Groq / Gemini]]

  UI --> Feed
  Feed -- "REST: auth, balls?since, predictions, chat, ask" --> REST
  Feed <-- "WS: ball, commentary, over_end, chat, innings_summary" --> Hub
  Sim -- "1. save ball + seq in one transaction" --> DB
  Sim -- "2. publish after commit" --> Hub
  Sim -- "3. fire and forget" --> AI
  AI --> LLM
  AI -- "commentary saved, then published" --> DB
  REST --> DB
  REST --> AI
```

### Life of one ball

1. The simulator picks the next delivery from the saved match state.
2. In **one transaction** it locks the match row, takes `last_seq + 1`, inserts the ball with running totals, and saves the new state. A crash can never leave a ball without its seq or a seq without its ball.
3. Only after the commit, the ball is published to every socket in the match room. Fans never see a ball that is not in the database.
4. Commentary is requested **after** publishing, so a slow or failed AI call never delays the score. When it arrives it is saved and published as a separate `commentary` message.
5. On the last ball of an over, predictions for that over are scored in one `UPDATE` and an `over_end` message carries the new leaderboard.

### Reconnect and replay

- The client remembers the last `seq` it saw and reconnects with `/ws?since=<seq>`.
- The hub **joins the room first**, then replays from the database, buffering live balls that arrive meanwhile, removes duplicates by `seq`, and then flushes. A ball bowled during the replay is neither lost nor sent twice.
- If the client sees a gap in `seq` (or no message for 12 s), it calls `GET /balls?since=` to fill it.
- If more than a couple of balls were missed, the UI shows a **catch-up capsule** (runs, wickets, boundaries, key moments) built by `GET /catchup?since=`.

## Running several instances

```mermaid
flowchart LR
  F1[Fans] --> LB[nginx]
  F2[Fans] --> LB
  LB --> A1[api1<br/>simulator leader]
  LB --> A2[api2<br/>follower]
  A1 -- "PUBLISH ball/chat/commentary" --> R[(Redis)]
  A2 -- "PUBLISH chat" --> R
  R -- "every event" --> A1
  R -- "every event" --> A2
  A2 -- "admin simulate, fan arrived (forwarded)" --> R
  A1 & A2 --> DB[(Postgres)]
```

- **Fan-out:** an instance never writes straight to its sockets; it publishes to Redis and delivers what Redis sends back, so all instances see the same events in the same order.
- **One writer:** `SET kb:leader:demo <instance> NX PX 10000`, renewed every 3 s with a compare-and-expire script. Only the holder runs the simulator. If it stops renewing, another instance gets the lock and calls the same `start()` that resumes from the saved state.
- **Predictions on a follower:** one transaction does `SELECT state ... FOR SHARE` on the match row, checks the open over and inserts. Bowling updates that row, so the two can never interleave.
- **Idle pause:** each instance writes its socket count to Redis; the leader pauses only when the total is zero.

## Data model

```mermaid
erDiagram
  users ||--o{ predictions : makes
  users ||--o{ chat_messages : writes
  matches ||--o{ balls : has
  matches ||--o{ predictions : has
  matches ||--o{ chat_messages : has
  matches ||--o{ innings_summaries : has

  users {
    bigint id PK
    text email "unique on lower(email)"
    text name
    text password_hash "bcrypt"
    text role "fan | admin"
  }
  matches {
    text id PK
    int max_overs
    int game_no "increments when the demo loops"
    text status
    jsonb state "simulator state, saved with each ball"
    bigint last_seq
  }
  balls {
    text match_id PK
    bigint seq PK "strictly increasing per match"
    int game_no
    smallint innings
    smallint over_no
    text batter_bowler_etc
    smallint runs_bat_extras
    bool is_wicket
    smallint total_runs_wkts "running totals"
    text commentary
    text commentary_source "nvidia | groq | gemini | auto"
  }
  predictions {
    bigint id PK
    text match_id
    int game_no
    bigint user_id
    smallint innings
    smallint over_no
    text bucket "0-5 | 6-10 | 11+"
    smallint points "null until scored"
  }
  chat_messages {
    bigint id PK
    text match_id
    bigint user_id
    text text "1 to 280 chars"
  }
  innings_summaries {
    text match_id PK
    int game_no PK
    smallint innings PK
    jsonb summary
    text source
  }
```

Rules the database enforces, so application bugs or races cannot break them:

- `balls` primary key `(match_id, seq)`: no duplicate or reused seq.
- `predictions` unique `(match_id, game_no, user_id, innings, over_no)`: one pick per fan per over, even with two requests at once.
- Check constraints on buckets, roles, wicket kinds and legal-ball rules.

The schema is in `server/src/migrations/001_init.sql` and runs automatically on start.

## Key decisions and trade-offs

| Decision | Why | Cost |
|----------|-----|------|
| **Single writer per match** (the simulator owns the match row) | seq, totals and state stay consistent without distributed locks | Only one API instance can run the simulator for a match |
| **Plain `ws` instead of Socket.IO** | small, fast, the contract only needs JSON messages with `seq` | reconnect, heartbeat and backpressure are written by hand (`hub.js`, `useMatchFeed.ts`) |
| **Predictions locked by the server, not the client** | the lock check and the insert run inside `sim.exclusive()`, serialised with bowling, plus the DB unique constraint | a pick sent in the same instant the over starts is rejected |
| **AI never on the critical path** | commentary is fire-and-forget after publish; ask and moderation have rule-based fallbacks | when every provider is down, commentary is template text |
| **Grounding check on every AI answer** | each number in the AI's text must appear in the facts we computed; otherwise we use the rule answer | some correct but re-phrased answers are thrown away |
| **Arithmetic done by code** (runs needed, balls left, required rate) | models make arithmetic mistakes | facts JSON is slightly larger |
| **Provider chain with budgets** | free tiers have per-minute and per-day caps; commentary gets at most 30% of a daily cap so Ask and moderation keep working | commentary quality depends on which provider has quota |
| **Automatic model selection** | NVIDIA retires catalogue models; the server probes for one that returns text within 4 s | first ball after a retirement uses a template |
| **Simulator pauses when nobody watches** | saves Neon compute hours and AI quota | first viewer after a pause waits for the next ball (2.5 s) |
| **Old games pruned** (keep last 3) | stays inside Neon's free storage | history of older looped games is gone |
| **Redis for more than one instance, off by default** | the live deploy is one instance (Render free plan; one process handled 60 sockets with a 209 ms worst-case spread). With `REDIS_URL` set: events go through Redis pub/sub, one instance wins a Redis lock and is the only simulator writer, followers forward admin commands to it, and predictions on a follower use a DB transaction that share-locks the match row | failover takes up to the 10 s lock lifetime, during which no ball is bowled; nothing is lost because the new leader resumes from the state saved with the last ball |
| **Neon and Render both in Singapore** | DB round trip stays under 5 ms; server time per request is under 25 ms | Indian users see about 60 ms network time |

## Measured numbers

| Check | Result |
|-------|--------|
| 60 WebSocket clients, live API | every ball reached all 60; spread max 209 ms, average 31 ms |
| REST server time (`Server-Timing`) | 0.3 to 23 ms |
| Gzip on the balls response | 158 KB → 9.7 KB |
| Crash and restart | seq continued from the last saved ball, no gap |
| AI commentary latency (NVIDIA) | about 0.6 s per ball |
