'use strict';
const crypto = require('crypto');
const { promisify } = require('util');
const jwt = require('jsonwebtoken');
const cfg = require('./config');

const scrypt = promisify(crypto.scrypt);

// Passwords are never stored. We store a salted scrypt hash.
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, 64);
  return 'scrypt$' + salt.toString('hex') + '$' + hash.toString('hex');
}

async function verifyPassword(password, stored) {
  const parts = String(stored).split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1], 'hex');
  const expected = Buffer.from(parts[2], 'hex');
  const actual = await scrypt(password, salt, expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

const DUMMY_HASH =
  'scrypt$00000000000000000000000000000000$' + '00'.repeat(64);

function signToken(user) {
  return jwt.sign({ sub: String(user.id), email: user.email }, cfg.jwtSecret, {
    algorithm: 'HS256',
    expiresIn: '2h',
  });
}

function requireAuth(req, res, next) {
  const header = req.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  try {
    const payload = jwt.verify(token, cfg.jwtSecret, { algorithms: ['HS256'] });
    req.user = { id: Number(payload.sub), email: payload.email };
    next();
  } catch (_) {
    res.status(401).json({ error: 'unauthorized', message: 'Please log in again.' });
  }
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function requireAdmin(req, res, next) {
  if (!safeEqual(req.get('x-admin-key') || '', cfg.adminKey)) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
}

// A tiny login limiter: 8 failed tries per 5 minutes per address.
// It lives in this one copy of the app. Several copies would each count separately.
const failures = new Map();
function loginAllowed(ip) {
  const f = failures.get(ip);
  if (!f) return true;
  if (Date.now() > f.until) { failures.delete(ip); return true; }
  return f.count < 8;
}
function loginFailed(ip) {
  const f = failures.get(ip) || { count: 0, until: Date.now() + 5 * 60 * 1000 };
  f.count += 1;
  failures.set(ip, f);
}
function loginOk(ip) { failures.delete(ip); }
setInterval(() => {
  const now = Date.now();
  for (const [ip, f] of failures) if (now > f.until) failures.delete(ip);
}, 60000).unref();

module.exports = {
  hashPassword, verifyPassword, DUMMY_HASH, signToken, requireAuth, requireAdmin,
  safeEqual, loginAllowed, loginFailed, loginOk,
};
