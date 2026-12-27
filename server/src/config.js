require('dotenv').config();

function int(name, def) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) ? v : def;
}

const config = {
  env: process.env.NODE_ENV || 'development',
  port: int('PORT', 4000),
  databaseUrl: process.env.DATABASE_URL,
  // set to run several API instances behind a load balancer (see cluster.js and docker-compose.yml)
  redisUrl: process.env.REDIS_URL || '',
  jwtSecret: process.env.JWT_SECRET,
  jwtTtl: process.env.JWT_TTL || '7d',
  corsOrigins: (process.env.CORS_ORIGINS || '*').split(',').map((s) => s.trim()),
  admin: {
    email: process.env.ADMIN_EMAIL,
    password: process.env.ADMIN_PASSWORD,
    name: process.env.ADMIN_NAME || 'Match Admin',
  },
  // A second admin whose login is published in the README so reviewers can test the
  // admin-only simulate endpoint. It can only restart the demo match. Set REVIEWER_ADMIN=false to turn it off.
  reviewerAdmin: {
    enabled: process.env.REVIEWER_ADMIN !== 'false',
    email: process.env.REVIEWER_ADMIN_EMAIL || 'reviewer@krikbuzz.app',
    password: process.env.REVIEWER_ADMIN_PASSWORD || 'krikbuzz-review-2026',
    name: 'Reviewer (admin)',
  },
  simulator: {
    enabled: process.env.SIMULATOR_ENABLED !== 'false',
    intervalMs: int('BALL_INTERVAL_MS', 2500), // brief: at least one ball every 3 s
    maxOvers: int('MAX_OVERS', 10),
    // pause the simulator when nobody is watching, so the database can scale to zero
    idlePauseMs: int('IDLE_PAUSE_MS', 10 * 60 * 1000),
    alwaysOn: process.env.SIMULATOR_ALWAYS_ON === 'true',
    keepGames: int('KEEP_GAMES', 3), // older looped games are pruned to cap storage
  },
  chat: { limit: int('CHAT_LIMIT', 5), windowMs: int('CHAT_WINDOW_MS', 10000) },
  ai: {
    timeoutMs: int('AI_TIMEOUT_MS', 4000),
    commentaryDayShare: Number(process.env.AI_COMMENTARY_DAY_SHARE || 0.3), // commentary may use 30% of a daily cap
    providers: {
      nvidia: {
        key: process.env.NVIDIA_API_KEY,
        baseUrl: 'https://integrate.api.nvidia.com/v1',
        model: process.env.NVIDIA_MODEL || 'nvidia/nemotron-3.5-bolt-e4b',
        // NVIDIA retires catalogue models; if the chosen one is gone we pick the first of these that the key can use
        candidates: [
          'nvidia/nemotron-3.5-bolt-e4b', 'nvidia/nemotron-3.5-lightning-30b-a3b', 'qwen/qwen4-35b-a3b', 'minimaxai/minimax-m3.1-flash',
          'meta/llama-4-maverick-17b-128e-instruct', 'google/gemma-4-31b-it', 'mistralai/mistral-small-3.2-24b-instruct',
          'meta/llama-3.3-70b-instruct', 'qwen/qwen3-next-80b-a3b-instruct', 'mistralai/mistral-large-3-675b-instruct-2512',
          'meta/llama-4-scout-17b-16e-instruct', 'mistralai/mistral-medium-3-instruct', 'google/gemma-3-27b-it',
          'nvidia/llama-3.3-nemotron-super-49b-v1.5', 'nvidia/llama-3.1-nemotron-nano-8b-v1', 'meta/llama-3.1-70b-instruct',
        ],
        rpm: int('NVIDIA_RPM', 40),
        reserve: 0.15, // 6 of 40 per minute kept for Ask/moderation; a ball every 2.5 s needs 24
      },
      groq: {
        key: process.env.GROQ_API_KEY,
        baseUrl: 'https://api.groq.com/openai/v1',
        // llama-3.1-8b-instant became enterprise-only (404 on normal keys), gpt-oss-20b is the fastest public model
        model: process.env.GROQ_MODEL || 'openai/gpt-oss-20b',
        rpm: int('GROQ_RPM', 10),
        rpd: int('GROQ_RPD', 100), // free plan: 100 requests per day per model // the live key's limit per Groq's own 429 message; raise via env if the plan allows
        extra: { reasoning_effort: 'low' },
        reasoning: true,
      },
      gemini: {
        key: process.env.GEMINI_API_KEY,
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        // gemini-2.0-flash was retired; the API's own 404 names gemini-3.8-flash as the replacement
        model: process.env.GEMINI_MODEL || 'gemini-3.8-flash',
        rpm: int('GEMINI_RPM', 10),
        rpd: int('GEMINI_RPD', 20), // free plan daily cap is small; the 429 tells us when it is spent
        extra: { reasoning_effort: 'low' },
        reasoning: true,
      },
    },
  },
};

if (!config.jwtSecret) {
  if (config.env === 'production') throw new Error('JWT_SECRET must be set in production');
  config.jwtSecret = 'dev-only-secret';
}

// set to run several API instances behind a load balancer (see cluster.js and docker-compose.yml)
module.exports = config;
