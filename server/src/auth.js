const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const config = require('./config');
const repo = require('./repo');
const { HttpError } = require('./errors');

const DUMMY_HASH = bcrypt.hashSync('timing-equaliser', 10);
const EMAIL_RE =/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const publicUser = (u) => ({ id: Number(u.id), email: u.email, name: u.name, role: u.role });

function sign(user) {
  return jwt.sign({ sub: String(user.id), role: user.role, name: user.name }, config.jwtSecret, {
    expiresIn: config.jwtTtl,
    algorithm: 'HS256',
  });
}

async function signup({ email, password, name }) {
  email = typeof email === 'string' ? email.trim() : '';
  name = typeof name === 'string' ? name.trim() : '';
  if (!EMAIL_RE.test(email) || email.length > 254) throw new HttpError(400, 'invalid_email', 'A valid email is required');
  if (typeof password !== 'string' || password.length < 8 || password.length > 72) {
    throw new HttpError(400, 'invalid_password', 'Password must be 8 to 72 characters');
  }
  if (name.length < 1 || name.length > 40) throw new HttpError(400, 'invalid_name', 'Name must be 1 to 40 characters');

  const passwordHash = await bcrypt.hash(password, 10);
  try {
    // role is never taken from the request: every signup is a fan
    const user = await repo.users.create({ email, name, passwordHash, role: 'fan' });
    return { token: sign(user), user: publicUser(user) };
  } catch (e) {
    if (e.code === '23505') throw new HttpError(409, 'email_taken', 'An account with this email already exists');
    throw e;
  }
}

async function login({ email, password }) {
  if (typeof email !== 'string' || typeof password !== 'string') {
    throw new HttpError(400, 'invalid_body', 'email and password are required');
  }
  const user = await repo.users.byEmail(email.trim());
  // same error and similar timing whether the email exists or not
  const ok = await bcrypt.compare(password, user ? user.password_hash : DUMMY_HASH);
  if (!user || !ok) throw new HttpError(401, 'invalid_credentials', 'Email or password is incorrect');
  return { token: sign(user), user: publicUser(user) };
}

/** Express middleware: requires a valid Bearer token. Sets req.user. */
function requireAuth(req, _res, next) {
  const h = req.headers.authorization || '';
  const [scheme, token] = h.split(' ');
  if (scheme !== 'Bearer' || !token) return next(new HttpError(401, 'unauthorized', 'Bearer token required'));
  try {
    const p = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    req.user = { id: Number(p.sub), role: p.role, name: p.name };
    next();
  } catch {
    next(new HttpError(401, 'invalid_token', 'Token is invalid or expired'));
  }
}

/** Role check happens on the server, from the signed token, never from the client. */
const requireRole = (role) => (req, _res, next) =>
  req.user && req.user.role === role ? next() : next(new HttpError(403, 'forbidden', `${role} role required`));

async function seedAdmin() {
  const { email, password, name } = config.admin;
  if (email && password) {
    await repo.users.upsertAdmin({ email, name, passwordHash: await bcrypt.hash(password, 10) });
    console.log(`[auth] admin account ready: ${email}`);
  }
  const r = config.reviewerAdmin;
  if (r && r.enabled && r.email && r.password) {
    await repo.users.upsertAdmin({ email: r.email, name: r.name, passwordHash: await bcrypt.hash(r.password, 10) });
    console.log(`[auth] reviewer admin account ready: ${r.email}`);
  }
}

module.exports = { signup, login, requireAuth, requireRole, seedAdmin, sign };
