'use strict';
const crypto = require('crypto');
const path = require('path');
const express = require('express');
const cfg = require('./src/config');
const { pool, migrateWithRetry } = require('./src/db');
const auth = require('./src/auth');
const ledger = require('./src/ledger');
const realtime = require('./src/realtime');

const { AppError } = ledger;
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // we sit behind the Kubernetes ingress

let shuttingDown = false;

// ---------- basic protections and a one-line log per request ----------
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:",
  });
  const start = Date.now();
  res.on('finish', () => {
    if (req.path === '/health' || req.path === '/ready') return;
    console.log(req.method + ' ' + req.path + ' ' + res.statusCode + ' ' + (Date.now() - start) + 'ms');
  });
  next();
});

// ---------- probes ----------
app.get('/health', (req, res) => res.json({ status: 'ok' }));           // liveness: is the process alive?
app.get('/ready', async (req, res) => {                                  // readiness: can it do real work?
  if (shuttingDown) return res.status(503).json({ status: 'shutting_down' });
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ready', realtime: realtime.isListening() });
  } catch (_) {
    res.status(503).json({ status: 'database_unreachable' });
  }
});

// ---------- the payment provider's webhook ----------
// It must read the RAW body, because the signature is computed over the exact bytes.
app.post('/webhooks/pay', express.raw({ type: '*/*', limit: '20kb' }), async (req, res, next) => {
  try {
    const given = req.get('x-signature') || '';
    const expected = crypto.createHmac('sha512', cfg.webhookSecret).update(req.body).digest('hex');
    const ok = given.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
    if (!ok) {
      console.warn('[webhook] rejected: bad signature');
      return res.status(401).json({ error: 'bad_signature' });
    }
    let event;
    try { event = JSON.parse(req.body.toString('utf8')); } catch (_) { return res.status(400).json({ error: 'bad_json' }); }
    if (event.event !== 'charge.success' || !event.data || typeof event.data.reference !== 'string' ||
        !Number.isInteger(event.data.amount_kobo)) {
      await pool.query("INSERT INTO webhook_log (event_id, outcome) VALUES ($1, 'ignored')", [String(event.id || '')]);
      return res.json({ received: true, outcome: 'ignored' });
    }
    const result = await ledger.settleDeposit(event.data.reference, event.data.amount_kobo);
    await pool.query('INSERT INTO webhook_log (event_id, reference, outcome) VALUES ($1, $2, $3)',
      [String(event.id || ''), event.data.reference, result.outcome]);
    // Always answer 200 to a correctly signed event, so the provider does not keep retrying.
    res.json({ received: true, outcome: result.outcome });
  } catch (err) { next(err); }
});

app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: 0, etag: true }));

// ---------- small validators ----------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function cleanEmail(v) {
  const e = String(v || '').trim().toLowerCase();
  if (!EMAIL_RE.test(e) || e.length > 254) throw new AppError(400, 'invalid_email', 'Enter a valid email address.');
  return e;
}
function cleanAmount(v) {
  if (!Number.isInteger(v) || v < 100 || v > cfg.maxAmountKobo) {
    throw new AppError(400, 'invalid_amount', 'amount_kobo must be a whole number between 100 (1 naira) and ' + cfg.maxAmountKobo + '.');
  }
  return v;
}
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------- accounts ----------
app.post('/api/auth/register', wrap(async (req, res) => {
  const email = cleanEmail(req.body.email);
  const fullName = String(req.body.full_name || '').trim();
  const password = String(req.body.password || '');
  if (fullName.length < 1 || fullName.length > 80) throw new AppError(400, 'invalid_name', 'Enter your name (up to 80 characters).');
  if (password.length < 8 || password.length > 128) throw new AppError(400, 'invalid_password', 'Password must be 8 to 128 characters.');
  const user = await ledger.createUserWithWallet({ email, fullName, passHash: await auth.hashPassword(password) });
  const wallet = await ledger.walletOf(pool, user.id);
  res.status(201).json({ token: auth.signToken(user), user: { id: Number(user.id), email: user.email, full_name: user.full_name },
    balance_kobo: Number(wallet.balance_kobo) });
}));

app.post('/api/auth/login', wrap(async (req, res) => {
  if (!auth.loginAllowed(req.ip)) throw new AppError(429, 'too_many_attempts', 'Too many failed logins. Try again in a few minutes.');
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const r = await pool.query('SELECT id, email, full_name, pass_hash FROM users WHERE email = $1', [email]);
  const user = r.rows[0];
  // Always do the password work, even for unknown emails, so timing does not reveal who has an account.
  const good = await auth.verifyPassword(password, user ? user.pass_hash : auth.DUMMY_HASH);
  if (!user || !good) {
    auth.loginFailed(req.ip);
    throw new AppError(401, 'bad_credentials', 'Wrong email or password.');
  }
  auth.loginOk(req.ip);
  const wallet = await ledger.walletOf(pool, user.id);
  res.json({ token: auth.signToken(user), user: { id: Number(user.id), email: user.email, full_name: user.full_name },
    balance_kobo: Number(wallet.balance_kobo) });
}));

app.get('/api/me', auth.requireAuth, wrap(async (req, res) => {
  const r = await pool.query('SELECT id, email, full_name FROM users WHERE id = $1', [req.user.id]);
  if (r.rowCount === 0) throw new AppError(401, 'unauthorized', 'Please log in again.');
  const wallet = await ledger.walletOf(pool, req.user.id);
  res.json({ user: { id: Number(r.rows[0].id), email: r.rows[0].email, full_name: r.rows[0].full_name }, balance_kobo: Number(wallet.balance_kobo) });
}));

app.get('/api/info', (req, res) => res.json({ pod: cfg.podName, demo_mode: cfg.demoMode, max_amount_kobo: cfg.maxAmountKobo }));

// ---------- money ----------
app.post('/api/deposits', auth.requireAuth, wrap(async (req, res) => {
  const amount = cleanAmount(req.body.amount_kobo);
  const d = await ledger.initiateDeposit(req.user.id, amount);
  res.status(201).json({ reference: d.reference, amount_kobo: Number(d.amount_kobo), status: d.status });
}));

// Demo only: stands in for the customer paying on the provider's checkout page.
// It sends a correctly signed webhook to ourselves, so the real code path is exercised.
app.post('/api/demo/pay', auth.requireAuth, wrap(async (req, res) => {
  if (!cfg.demoMode) throw new AppError(404, 'not_found', 'Not found.');
  const reference = String(req.body.reference || '');
  const t = await pool.query(
    "SELECT amount_kobo FROM transactions WHERE reference = $1 AND kind = 'deposit' AND initiator_user_id = $2 AND status = 'pending'",
    [reference, req.user.id]);
  if (t.rowCount === 0) throw new AppError(404, 'no_pending_deposit', 'No pending deposit with that reference.');
  const body = JSON.stringify({ id: 'evt_' + crypto.randomBytes(6).toString('hex'), event: 'charge.success',
    data: { reference, amount_kobo: Number(t.rows[0].amount_kobo) } });
  const signature = crypto.createHmac('sha512', cfg.webhookSecret).update(body).digest('hex');
  const r = await fetch('http://127.0.0.1:' + cfg.port + '/webhooks/pay', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Signature': signature }, body });
  res.status(r.ok ? 200 : 502).json(await r.json());
}));

app.post('/api/transfers', auth.requireAuth, wrap(async (req, res) => {
  const idemKey = String(req.get('idempotency-key') || '').trim();
  if (idemKey.length < 8 || idemKey.length > 100) {
    throw new AppError(400, 'idempotency_key_required', 'Send an Idempotency-Key header (8 to 100 characters).');
  }
  const toEmail = cleanEmail(req.body.to_email);
  const amount = cleanAmount(req.body.amount_kobo);
  const narration = String(req.body.narration || '').trim().slice(0, 100);
  const result = await ledger.transfer({ fromUserId: req.user.id, toEmail, amountKobo: amount, narration, idemKey });
  res.status(result.replayed ? 200 : 201).json(result);
}));

app.get('/api/transactions', auth.requireAuth, wrap(async (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  res.json({ items: await ledger.history(req.user.id, limit) });
}));

// ---------- live stream (Server-Sent Events) ----------
app.get('/api/stream', auth.requireAuth, wrap(async (req, res) => {
  if (shuttingDown) return res.status(503).end();
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  const wallet = await ledger.walletOf(pool, req.user.id);
  realtime.sse(res, 'snapshot', { balance_kobo: Number(wallet.balance_kobo), via: cfg.podName });
  realtime.addStream(req.user.id, res);
  req.on('close', () => realtime.removeStream(req.user.id, res));
}));

// ---------- the books check (admin only) ----------
app.get('/api/admin/reconcile', auth.requireAdmin, wrap(async (req, res) => {
  const r = await ledger.reconcile();
  res.status(r.ok ? 200 : 500).json(r);
}));

app.use('/api', (req, res) => res.status(404).json({ error: 'not_found' }));

// ---------- errors ----------
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err instanceof AppError) return res.status(err.status).json({ error: err.code, message: err.message });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'bad_json', message: 'The request body is not valid JSON.' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'too_large' });
  console.error('[error]', err);
  res.status(500).json({ error: 'internal', message: 'Something went wrong on our side.' });
});

// ---------- start, and stop politely ----------
let server;
async function main() {
  await migrateWithRetry();
  await realtime.startListener();
  server = app.listen(cfg.port, () => console.log('[app] zondus-pay listening on ' + cfg.port + ' as ' + cfg.podName + (cfg.demoMode ? ' (DEMO_MODE on)' : '')));
}

async function stop(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[app] ' + signal + ' received: closing streams and finishing requests');
  const force = setTimeout(() => process.exit(1), 10000);
  force.unref();
  await realtime.shutdown();
  if (server) server.close(async () => { await pool.end().catch(() => {}); process.exit(0); });
  else process.exit(0);
}
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));

main().catch((e) => { console.error('[fatal]', e); process.exit(1); });
