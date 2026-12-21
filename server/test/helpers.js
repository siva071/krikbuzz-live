const request = require('supertest');

async function setup(opts = {}) {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/krikbuzz_test';
  process.env.ADMIN_EMAIL = 'admin@test.local';
  process.env.ADMIN_PASSWORD = 'admin-password';
  process.env.SIMULATOR_ALWAYS_ON = 'true';
  for (const k of ['NVIDIA_API_KEY', 'GROQ_API_KEY', 'GEMINI_API_KEY']) delete process.env[k];
  jest.resetModules();
  const db = require('../src/db');
  // fresh schema for every test file
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  const { createServer } = require('../src/app');
  const server = await createServer(opts);
  const port = await server.start(0);
  const base = `http://127.0.0.1:${port}`;
  const login = await request(server.server).post('/api/auth/login').send({ email: 'admin@test.local', password: 'admin-password' });

  return {
    server,
    base,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    adminToken: login.body.token,
    async fan(email) {
      const r = await request(server.server).post('/api/auth/signup').send({ email, password: 'password1', name: email.split('@')[0] });
      return r.body.token;
    },
    async teardown() {
      await server.stop();
      await db.close();
    },
  };
}

module.exports = { setup };
