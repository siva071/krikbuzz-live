const { createServer } = require('./app');
const db = require('./db');

(async () => {
  const srv = await createServer();
  const port = await srv.start();
  console.log(`[server] listening on :${port}  (REST /api, WebSocket /ws)`);

  const shutdown = async (sig) => {
    console.log(`[server] ${sig}, shutting down`);
    await srv.stop().catch(() => {});
    await db.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
})().catch((e) => {
  console.error('[server] failed to start:', e);
  process.exit(1);
});
