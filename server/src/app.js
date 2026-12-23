const http = require('http');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const onHeaders = require('on-headers');
const config = require('./config');
const db = require('./db');
const repo = require('./repo');
const cricket = require('./cricket');
const auth = require('./auth');
const { Hub } = require('./hub');
const { Simulator } = require('./simulator');
const { buildRouter, runSimulate } = require('./routes');
const { Cluster } = require('./cluster');
const { errorHandler, HttpError } = require('./errors');

/**
 * Builds the whole server (HTTP + WebSocket + simulator) without listening,
 * so tests can start it on a random port.
 */
async function createServer({ simulator = config.simulator.enabled, intervalMs, maxOvers, redisUrl = config.redisUrl } = {}) {
  await db.migrate();
  await repo.matches.ensureDemo(config.simulator.maxOvers);
  await auth.seedAdmin();
  require('./ai').verifyModels(); // background, never blocks boot

  let sim = null;
  const hub = new Hub({
    matchExists: async (id) => Boolean(await repo.matches.get(id)),
    loadBallsSince: (id, since, limit) => repo.balls.since(id, since, limit),
    snapshot: async (id) => {
      const m = await repo.matches.get(id);
      const recent = await repo.balls.since(id, Math.max(0, Number(m.last_seq) - 12), 12);
      const last = recent[recent.length - 1];
      return {
        lastSeq: Number(m.last_seq),
        gameNo: m.game_no,
        status: m.status,
        score: last ? cricket.liveScore(last, m.max_overs) : null,
        recent,
        predictionWindow: live.windowFor(m),
      };
    },
    onActivity: (id) => live.touch(id),
  });

  // Several instances (REDIS_URL set): events go through Redis, one instance runs the simulator.
  const cluster = redisUrl ? new Cluster({ url: redisUrl }) : null;
  const deliverLocal = hub.publish.bind(hub);
  const localViewers = hub.viewers.bind(hub);
  if (cluster) {
    hub.publish = (matchId, event) => cluster.publish(matchId, event);
    // the leader decides "is anyone watching?" from every instance's sockets, not just its own
    hub.viewers = (matchId) => (matchId ? cluster.viewers() : localViewers());
  }

  if (simulator) sim = new Simulator({ hub, intervalMs, maxOvers });

  let lastForwardedTouch = 0;
  const live = {
    windowFor: (m) => {
      if (!sim || sim.matchId !== m.id) return null;
      return sim.running ? sim.predictionWindow() : cricket.predictionWindow(m.state);
    },
    touch: (id) => {
      if (!sim || sim.matchId !== id) return;
      if (sim.running || !cluster) return sim.touch();
      // a fan arrived on a follower: wake the leader (at most every 2 s)
      if (Date.now() - lastForwardedTouch > 2000) {
        lastForwardedTouch = Date.now();
        cluster.command('touch', {}, { wait: false });
      }
    },
    isLocal: (id) => Boolean(sim && sim.matchId === id && sim.running),
    hasSimulator: (id) => Boolean(sim && sim.matchId === id),
    remoteSimulate: (id, body) => cluster.command('simulate', body),
    clusterInfo: () => (cluster ? cluster.info() : null),
  };

  const app = express();
  app.set('trust proxy', 1); // Render / Vercel put us behind one proxy
  app.disable('x-powered-by');
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(cors({ origin: config.corsOrigins.includes('*') ? true : config.corsOrigins }));
  // Server-Timing: lets anyone (browser devtools, Postman, our tests) see how much of a
  // response time is our server versus the network
  app.use((req, res, next) => {
    const start = process.hrtime.bigint();
    onHeaders(res, () => {
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      res.setHeader('Server-Timing', `app;dur=${ms.toFixed(1)}`);
    });
    next();
  });
  // gzip larger JSON (a full replay of balls is ~100 KB raw, ~10 KB gzipped); tiny bodies are left alone
  app.use(compression({ threshold: 1024 }));
  app.use(express.json({ limit: '10kb' }));
  app.get('/', (_req, res) => res.json({ name: 'Krikbuzz Live API', health: '/api/health', ws: '/ws?matchId=demo&since=0' }));
  app.use('/api', buildRouter({ hub, sim, live }));
  app.use((_req, _res, next) => next(new HttpError(404, 'not_found', 'Route not found')));
  app.use(errorHandler);

  const server = http.createServer(app);
  hub.attach(server);

  return {
    app, server, hub, sim, cluster,
    async start(port = config.port) {
      await new Promise((resolve) => server.listen(port, resolve));
      if (cluster) {
        await cluster.start({
          onEvent: deliverLocal,
          localViewers: () => localViewers(),
          onLead: async () => { if (sim) await sim.start(); },
          onLose: () => { if (sim) sim.stop(); },
          onCommand: async (cmd, args) => {
            if (!sim || !sim.running) throw Object.assign(new Error('not the leader'), { status: 503 });
            if (cmd === 'touch') return sim.touch();
            if (cmd === 'simulate') return runSimulate(sim, sim.matchId, args);
            throw new Error(`unknown command ${cmd}`);
          },
        });
      } else if (sim) {
        await sim.start();
      }
      return server.address().port;
    },
    async stop() {
      if (sim) {
        sim.stop();
        await sim.busy;
      }
      if (cluster) await cluster.stop();
      hub.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

module.exports = { createServer };
