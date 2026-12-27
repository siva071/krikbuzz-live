# Krikbuzz Live

[![CI](https://github.com/siva071/krikbuzz-live/actions/workflows/ci.yml/badge.svg)](https://github.com/siva071/krikbuzz-live/actions/workflows/ci.yml)

A live cricket match centre with AI. Fans watch a simulated T20 match ball by ball, call the runs in the next over, chat with other fans and ask questions about the match. AI writes commentary for every ball and answers questions only from the stored match data.

- **Live app:** https://krikbuzz-live-ecru.vercel.app
- **API:** https://krikbuzz-api.onrender.com/api/health
- **Architecture, data model and trade-offs:** [ARCHITECTURE.md](ARCHITECTURE.md)

> The API runs on Render's free plan. If nobody has opened it for a while, the first request can take up to a minute while the server wakes up. An UptimeRobot check every 5 minutes keeps it awake most of the time.

## Test logins

| Role  | Email | Password |
|-------|-------|----------|
| Admin (for reviewers) | `reviewer@krikbuzz.app` | `krikbuzz-review-2026` |
| Fan   | Sign up from the app with any email (takes 5 seconds) | |

The reviewer admin is a demo account made for testing: it can do what the admin can, which is only `POST /api/matches/:id/simulate` (restart the demo match). It is created at startup and can be turned off with `REVIEWER_ADMIN=false`. The owner's own admin account comes from `ADMIN_EMAIL` / `ADMIN_PASSWORD` set in the Render dashboard and is not published.

## Feature status

| # | Requirement | Status | Where |
|---|-------------|--------|-------|
| M1 | Signup / login, JWT bearer auth, fan and admin roles | Done | `server/src/auth.js` |
| M2 | Ball feed with a per-match increasing `seq`, correct scorecard | Done | `server/src/simulator.js`, `cricket.js` |
| M3 | WebSocket fan-out under 1 s, reconnect with `since` replays missed balls | Done (live test: 60 sockets, max spread 209 ms) | `server/src/hub.js`, `web/lib/useMatchFeed.ts` |
| M4 | Predictions: locked when the over starts, one per fan per over, 10 exact / 3 adjacent, live leaderboard | Done | `routes.js`, `repo.js` (DB unique constraint) |
| M5 | Chat: 5 messages per 10 s, AI moderation returns 422 | Done | `ratelimit.js`, `ai.js` |
| M6 | AI commentary for every ball without blocking the feed; grounded "Ask the match" | Done | `ai.js` |
| M7 | Product quality: catch-up capsule, offline banner, mobile layout, your-points strip | Done | `web/components` |
| G | Innings summary (AI, grounded) | Done | `simulator.js` → `innings_summary` event |
| G | Redis with 2 instances | Done: Redis pub/sub fan-out, one simulator leader by Redis lock with automatic failover. Demo with `docker compose up` (2 API instances + nginx). The live deploy runs one instance (Render free plan) | `server/src/cluster.js`, `docker-compose.yml` |
| B | PWA: installable, app shell works offline (service worker) | Done | `web/public/sw.js`, `manifest.webmanifest` |
| B | Voice ask: tap the mic, speak the question, the answer is read aloud | Done (Chrome, Edge, Safari) | `web/lib/voice.ts`, `AskMatch.tsx` |
| B | Match alerts: wicket, six and your over result as notifications while the tab is in the background | Done as browser notifications (opt-in). Server-sent Web Push to a closed browser is not done | `web/lib/alerts.ts` |

## API

All JSON. Auth is `Authorization: Bearer <token>`.

| Method | Path | Notes |
|--------|------|-------|
| GET | `/api/health` | `{ "status": "ok" }` |
| GET | `/api/health/details` | uptime, sockets, simulator state, AI provider usage |
| POST | `/api/auth/signup` | `{ email, password, name }` → `{ token, user }` |
| POST | `/api/auth/login` | `{ email, password }` → `{ token, user }` |
| GET | `/api/auth/me` | current user |
| GET | `/api/matches` | list |
| GET | `/api/matches/:id` | match, prediction window, innings summaries |
| GET | `/api/matches/:id/balls?since=<seq>` | `{ balls: [...] }` with `seq > since` |
| GET | `/api/matches/:id/catchup?since=<seq>` | catch-up capsule for missed balls |
| POST | `/api/matches/:id/predictions` | `{ innings, over, bucket }`, bucket is `0-5`, `6-10` or `11+` |
| GET | `/api/matches/:id/predictions/me` | your picks and your points |
| GET | `/api/matches/:id/leaderboard` | |
| GET / POST | `/api/matches/:id/chat` | POST `{ text }`; 422 if moderation blocks it, 429 over the rate limit |
| POST | `/api/matches/:id/ask` | `{ question }` → `{ answer }` |
| POST | `/api/matches/:id/simulate` | admin only; bowls one ball now |
| WS | `/ws?matchId=<id>&since=<seq>` | messages carry `"type"`; ball messages carry an increasing integer `"seq"` |

A Postman collection with 27 requests and 76 assertions is in `server/postman/`.

## Run it locally

Needs Node 22 and a Postgres database (a free Neon project works).

```bash
# 1. API
cd server
cp .env.example .env        # fill in DATABASE_URL, JWT_SECRET, ADMIN_EMAIL, ADMIN_PASSWORD
npm install
npm run dev                 # http://localhost:4000, runs migrations on start

# 2. Web
cd ../web
cp .env.example .env.local  # NEXT_PUBLIC_API_URL=http://localhost:4000
npm install
npm run dev                 # http://localhost:3000
```

AI keys are optional. Without any key the app still works: commentary uses factual templates and Ask uses rule-based answers from the same data.

### Environment variables (server)

See `server/.env.example`. The main ones:

| Variable | Purpose |
|----------|---------|
| `DATABASE_URL` | Postgres connection string (`sslmode=verify-full`) |
| `JWT_SECRET` | signing key for tokens |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | admin account created at startup |
| `NVIDIA_API_KEY`, `GROQ_API_KEY`, `GEMINI_API_KEY` | AI providers, all optional |
| `BALL_INTERVAL_MS`, `MAX_OVERS` | simulator speed and match length |
| `IDLE_PAUSE_MS` | pause the simulator when nobody is watching |
| `CORS_ORIGINS` | allowed web origins |

## Two instances (Redis)

```bash
docker compose up --build        # Postgres, Redis, api1 (:4101), api2 (:4102), nginx load balancer (:8080)
node server/scripts/cluster-check.js http://localhost:4101 http://localhost:4102 admin@demo.local admin-password-123
```

Set `REDIS_URL` and every instance publishes events through Redis and delivers them to its own sockets, so a fan can be on any instance. One instance holds a Redis lock and runs the simulator; if it dies, another takes over within about 10 seconds and resumes from the last saved ball. The check script verifies all of this, including killing the leader (pass its pid as the last argument).

## Tests

```bash
cd server
npm test                     # unit, contract and (with TEST_REDIS_URL) two-instance tests; needs Postgres
npm run load-test -- <url>   # 60 WebSocket clients, checks order, gaps and latency
npm run e2e -- <url> <adminEmail> <adminPassword>   # 14 end-to-end checks
```

## Continuous integration

Every push runs `.github/workflows/ci.yml`: the backend tests against a real Postgres 16 and Redis 7 (including the two-instance tests), and type check, lint and a production build of the web app.

## Final live check (27 Dec 2026)

Run against the deployed API and site before submission:

| Check | Result |
|---|---|
| `GET /api/health` | 200 `{"status":"ok"}` |
| Signup / login / wrong password | 201 / 200 / 401 |
| `GET /api/matches`, `GET /balls?since=0` | 200; 256 balls, integer `seq`, strictly increasing |
| `GET /balls?since=<last-3>` | returns exactly the next three balls |
| Prediction with bad bucket / without token | 400 / 401 |
| Leaderboard, chat, ask | 200 / 201 / 200 (answer grounded in the live score) |
| Simulate as non-admin, unknown match | 403 / 404 |
| WebSocket `since=<last-2>` for 12 s | 7 balls, consecutive from since+1; only `ball` messages carry `seq` |
| Web app | live score, points strip and feed render; no console errors |

## Deployment

- **API:** Render web service from `render.yaml` (Singapore, free plan). Secrets are entered in the Render dashboard, not in the repo.
- **Database:** Neon Postgres (Singapore).
- **Web:** Vercel, root directory `web`, env `NEXT_PUBLIC_API_URL`.
- **Monitoring:** UptimeRobot on `/api/health` every 5 minutes.

## AI usage log

**AI inside the product**

| Feature | Providers (in order) | Guard rails |
|---------|----------------------|-------------|
| Ball commentary | NVIDIA → Groq → Gemini → template | Runs after the ball is saved and broadcast, so it never delays the feed. Every number in the line must exist in the ball's facts, otherwise the template is used. Uses at most 30% of a provider's daily cap. |
| Ask the match | Groq → Gemini → NVIDIA → rules | The model gets only a facts JSON computed by our code (scorecard, chase maths). Answers with any number not in the facts are discarded. Questions outside the match (careers, other games, predictions) are refused. |
| Chat moderation | local word list → Groq → Gemini → NVIDIA | Obvious abuse and threats are blocked instantly even if every AI provider is down. |
| Innings summary | same chain as Ask | Same grounding check. |

The server watches each provider: per-minute and per-day budgets, cooldown after 429 / 5xx, and if a model is retired (404 / 410) it probes the provider's catalogue and switches to the first model that answers with text inside the per-ball timeout. Usage and the last error per provider are visible at `/api/health/details`.

**AI used while building**

| Tool | Used for | How the output was checked |
|------|----------|----------------------------|
| Claude (Anthropic) | Planning, writing most of the code, tests, Postman collection, load-test and e2e scripts, these docs | Unit and contract tests, load test with 60 sockets, live tests against the deployed API, manual walkthrough of every feature in the browser |
| Figma community file "Krikbuzz Live — Match Pulse" | UI reference | Compared screen by screen |

Mistakes found and fixed during testing are recorded in the git history, for example: a ball bowled during a WebSocket connect could be missed (fixed in the hub), Ask answered a career question from the score (added an out-of-scope refusal), and the NVIDIA model was retired by the provider (added automatic model selection).
