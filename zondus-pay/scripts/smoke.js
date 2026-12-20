'use strict';
// End-to-end check of a running Zondus Pay. Usage:
//   node scripts/smoke.js [BASE_URL] [SECOND_BASE_URL]
// Needs WEBHOOK_SECRET and ADMIN_KEY in the environment (they are inside the app container).
// The second URL (optional) is another app copy: used to prove live updates cross between copies.
const crypto = require('crypto');

const BASE = (process.argv[2] || process.env.BASE_URL || 'http://localhost:8080').replace(/\/$/, '');
const BASE2 = (process.argv[3] || process.env.BASE_URL_2 || '').replace(/\/$/, '');
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
const ADMIN_KEY = process.env.ADMIN_KEY;
if (!WEBHOOK_SECRET || !ADMIN_KEY) { console.error('Set WEBHOOK_SECRET and ADMIN_KEY first.'); process.exit(2); }

let failed = 0; let passed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (extra ? '  -> ' + extra : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const section = (t) => console.log('\n' + t);

async function call(method, path, { token, body, headers, base } = {}) {
  const h = { 'Content-Type': 'application/json', ...(headers || {}) };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch((base || BASE) + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = {}; try { json = await r.json(); } catch (_) { /* no body */ }
  return { status: r.status, json };
}
function signed(bodyObj, secret) {
  const raw = JSON.stringify(bodyObj);
  return { raw, sig: crypto.createHmac('sha512', secret || WEBHOOK_SECRET).update(raw).digest('hex') };
}
async function webhook(bodyObj, secret) {
  const { raw, sig } = signed(bodyObj, secret);
  const r = await fetch(BASE + '/webhooks/pay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Signature': sig }, body: raw });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

// Opens the live stream and collects events until closed.
function openStream(token, base) {
  const events = []; const ctrl = new AbortController(); let ready;
  const opened = new Promise((r) => { ready = r; });
  (async () => {
    try {
      const r = await fetch((base || BASE) + '/api/stream', { headers: { Authorization: 'Bearer ' + token }, signal: ctrl.signal });
      const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const x = await reader.read(); if (x.done) break;
        buf += dec.decode(x.value, { stream: true });
        const parts = buf.split('\n\n'); buf = parts.pop();
        for (const block of parts) {
          let name = 'message'; let data = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) name = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          if (data) { const d = JSON.parse(data); events.push({ name, data: d }); if (name === 'snapshot') ready(); }
        }
      }
    } catch (_) { /* aborted */ }
  })();
  return { events, opened, close: () => ctrl.abort() };
}
async function waitFor(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(50); }
  return fn();
}

async function register(tag) {
  const email = 'smoke-' + Date.now() + '-' + tag + '-' + crypto.randomBytes(3).toString('hex') + '@example.test';
  const r = await call('POST', '/api/auth/register', { body: { email, full_name: 'Smoke ' + tag, password: 'correct horse battery' } });
  return { email, token: r.json.token, status: r.status };
}
async function fund(user, kobo) {
  const d = await call('POST', '/api/deposits', { token: user.token, body: { amount_kobo: kobo } });
  const w = await webhook({ id: 'evt_' + crypto.randomBytes(4).toString('hex'), event: 'charge.success', data: { reference: d.json.reference, amount_kobo: kobo } });
  return { reference: d.json.reference, deposit: d, webhook: w };
}
const balance = async (u, base) => (await call('GET', '/api/me', { token: u.token, base })).json.balance_kobo;

(async () => {
  console.log('Zondus Pay smoke test against ' + BASE + (BASE2 ? ' and ' + BASE2 : ''));

  section('1. The app is alive and talks to its database');
  check('/health answers ok', (await call('GET', '/health')).json.status === 'ok');
  const ready = await call('GET', '/ready');
  check('/ready answers ready (database reachable)', ready.status === 200 && ready.json.status === 'ready', JSON.stringify(ready.json));

  section('2. Accounts and passwords');
  const alice = await register('alice'); const bob = await register('bob');
  check('can register two users', alice.status === 201 && bob.status === 201);
  const dup = await call('POST', '/api/auth/register', { body: { email: alice.email, full_name: 'Again', password: 'correct horse battery' } });
  check('same email cannot register twice (409)', dup.status === 409);
  const weak = await call('POST', '/api/auth/register', { body: { email: 'x' + alice.email, full_name: 'Weak', password: 'short' } });
  check('short password is refused (400)', weak.status === 400);
  const bad = await call('POST', '/api/auth/login', { body: { email: alice.email, password: 'wrong password!' } });
  check('wrong password is refused (401)', bad.status === 401);
  const noTok = await call('GET', '/api/me');
  check('no token means no access (401)', noTok.status === 401);
  check('a forged token is refused (401)', (await call('GET', '/api/me', { token: alice.token.slice(0, -3) + 'abc' })).status === 401);

  section('3. Funding by signed webhook');
  const dep = await call('POST', '/api/deposits', { token: alice.token, body: { amount_kobo: 500000 } });
  check('deposit starts as pending', dep.status === 201 && dep.json.status === 'pending');
  check('balance is still zero before the provider confirms', (await balance(alice)) === 0);
  const evt = { id: 'evt_1', event: 'charge.success', data: { reference: dep.json.reference, amount_kobo: 500000 } };
  const forged = await webhook(evt, 'not-the-real-secret-at-all');
  check('webhook with a wrong signature is rejected (401)', forged.status === 401);
  check('balance is still zero after a forged webhook', (await balance(alice)) === 0);
  const wrongAmt = await call('POST', '/api/deposits', { token: bob.token, body: { amount_kobo: 100000 } });
  const mismatch = await webhook({ id: 'evt_2', event: 'charge.success', data: { reference: wrongAmt.json.reference, amount_kobo: 999999 } });
  check('a webhook with the wrong amount credits nothing', mismatch.json.outcome === 'amount_mismatch' && (await balance(bob)) === 0);
  const good = await webhook(evt);
  check('correctly signed webhook credits the wallet', good.status === 200 && good.json.outcome === 'credited');
  check('balance is now 500000 kobo (5,000 naira)', (await balance(alice)) === 500000);
  const again = await webhook(evt);
  check('sending the same webhook again does NOT credit twice', again.json.outcome === 'already_processed' && (await balance(alice)) === 500000);
  check('a webhook for an unknown reference is harmless', (await webhook({ id: 'evt_3', event: 'charge.success', data: { reference: 'dep_nope', amount_kobo: 100 } })).json.outcome === 'unknown_reference');

  section('4. Transfers and idempotency');
  const key = crypto.randomUUID();
  const t1 = await call('POST', '/api/transfers', { token: alice.token, headers: { 'Idempotency-Key': key }, body: { to_email: bob.email, amount_kobo: 150000, narration: 'rent' } });
  check('transfer succeeds (201)', t1.status === 201 && t1.json.status === 'success');
  check('sender 350000 and receiver 150000', (await balance(alice)) === 350000 && (await balance(bob)) === 150000);
  const t2 = await call('POST', '/api/transfers', { token: alice.token, headers: { 'Idempotency-Key': key }, body: { to_email: bob.email, amount_kobo: 150000, narration: 'rent' } });
  check('repeating the same request returns the same transaction (replayed)', t2.status === 200 && t2.json.replayed === true && t2.json.txn === t1.json.txn);
  check('money moved only once', (await balance(alice)) === 350000 && (await balance(bob)) === 150000);
  const t3 = await call('POST', '/api/transfers', { token: alice.token, headers: { 'Idempotency-Key': key }, body: { to_email: bob.email, amount_kobo: 999, narration: 'rent' } });
  check('same key with a different amount is refused (422)', t3.status === 422 && t3.json.error === 'idempotency_key_reused');
  check('a transfer without an Idempotency-Key is refused (400)', (await call('POST', '/api/transfers', { token: alice.token, body: { to_email: bob.email, amount_kobo: 100 } })).status === 400);
  const over = await call('POST', '/api/transfers', { token: bob.token, headers: { 'Idempotency-Key': crypto.randomUUID() }, body: { to_email: alice.email, amount_kobo: 99999999 } });
  check('sending more than you have is refused (422)', over.status === 422 && over.json.error === 'insufficient_funds');
  check('sending to yourself is refused (422)', (await call('POST', '/api/transfers', { token: bob.token, headers: { 'Idempotency-Key': crypto.randomUUID() }, body: { to_email: bob.email, amount_kobo: 100 } })).status === 422);
  check('sending to nobody is refused (404)', (await call('POST', '/api/transfers', { token: bob.token, headers: { 'Idempotency-Key': crypto.randomUUID() }, body: { to_email: 'nobody-here@example.test', amount_kobo: 100 } })).status === 404);
  check('decimals are refused, money is whole kobo (400)', (await call('POST', '/api/transfers', { token: bob.token, headers: { 'Idempotency-Key': crypto.randomUUID() }, body: { to_email: alice.email, amount_kobo: 100.5 } })).status === 400);
  const hist = await call('GET', '/api/transactions', { token: bob.token });
  check('history shows what bob received', hist.json.items.some((i) => i.amount_kobo === 150000 && i.narration === 'rent'));

  section('5. Races: many requests at the same moment');
  const carol = await register('carol'); const dave = await register('dave');
  await fund(carol, 100000); // 1,000 naira
  const burst = await Promise.all(Array.from({ length: 20 }, () =>
    call('POST', '/api/transfers', { token: carol.token, headers: { 'Idempotency-Key': crypto.randomUUID() }, body: { to_email: dave.email, amount_kobo: 15000 } })));
  const okCount = burst.filter((r) => r.status === 201).length;
  const refused = burst.filter((r) => r.status === 422).length;
  check('20 simultaneous transfers of 150 naira from a 1,000 naira wallet: exactly 6 succeed', okCount === 6, 'succeeded=' + okCount);
  check('the other 14 are refused for insufficient funds', refused === 14, 'refused=' + refused);
  check('the wallet is never negative: carol 10000, dave 90000', (await balance(carol)) === 10000 && (await balance(dave)) === 90000);
  const sameKey = crypto.randomUUID();
  const dupes = await Promise.all(Array.from({ length: 10 }, () =>
    call('POST', '/api/transfers', { token: dave.token, headers: { 'Idempotency-Key': sameKey }, body: { to_email: carol.email, amount_kobo: 1000 } })));
  check('10 simultaneous copies of ONE request move the money once', dupes.filter((r) => r.status === 201).length === 1 && dupes.filter((r) => r.status === 200).length === 9);
  check('so dave 89000 and carol 11000', (await balance(dave)) === 89000 && (await balance(carol)) === 11000);

  section('6. Live updates');
  const erin = await register('erin'); const frank = await register('frank');
  await fund(erin, 200000);
  const s = openStream(frank.token); await s.opened;
  check('stream opens with a snapshot of the balance', s.events.some((e) => e.name === 'snapshot' && e.data.balance_kobo === 0));
  await call('POST', '/api/transfers', { token: erin.token, headers: { 'Idempotency-Key': crypto.randomUUID() }, body: { to_email: frank.email, amount_kobo: 25000, narration: 'live' } });
  const got = await waitFor(() => s.events.some((e) => e.name === 'credit' && e.data.amount_kobo === 25000));
  const ev = s.events.find((e) => e.name === 'credit' && e.data.amount_kobo === 25000);
  check('the receiver gets a live credit event with the new balance', got && ev.data.balance_kobo === 25000, JSON.stringify(ev));
  const dRes = await fund(frank, 10000);
  check('a funded wallet also pushes a live event', dRes.webhook.json.outcome === 'credited' && await waitFor(() => s.events.some((e) => e.name === 'credit' && e.data.amount_kobo === 10000)));
  const notMine = openStream(erin.token); await notMine.opened;
  await call('POST', '/api/transfers', { token: erin.token, headers: { 'Idempotency-Key': crypto.randomUUID() }, body: { to_email: frank.email, amount_kobo: 100, narration: 'x' } });
  await sleep(300);
  check('a stream only receives its own user events (erin sees debits, never frank credits)', notMine.events.every((e) => e.name !== 'credit'));
  check('erin does see her own debit', notMine.events.some((e) => e.name === 'debit'));
  s.close(); notMine.close();

  if (BASE2) {
    section('7. Live updates across two app copies');
    const g = await register('gina'); const h = await register('hank');
    await fund(g, 500000);
    const watcher = openStream(h.token, BASE); await watcher.opened;
    const viaB = await call('POST', '/api/transfers', { base: BASE2, token: g.token, headers: { 'Idempotency-Key': crypto.randomUUID() }, body: { to_email: h.email, amount_kobo: 7000, narration: 'cross' } });
    check('transfer handled by the second copy', viaB.status === 201);
    const arrived = await waitFor(() => watcher.events.some((e) => e.name === 'credit' && e.data.amount_kobo === 7000));
    const ev2 = watcher.events.find((e) => e.name === 'credit' && e.data.amount_kobo === 7000);
    check('the stream on the FIRST copy still receives it', arrived, 'no event');
    if (ev2) console.log('        handled by ' + ev2.data.origin + ', delivered by ' + ev2.data.via);
    check('origin and delivering copy differ (proves it crossed between copies)', !!ev2 && ev2.data.origin !== ev2.data.via);
    watcher.close();
  }

  section('8. The books add up');
  const rec = await call('GET', '/api/admin/reconcile', { headers: { 'X-Admin-Key': ADMIN_KEY } });
  check('reconcile: every transaction sums to zero', rec.json.unbalanced_transactions && rec.json.unbalanced_transactions.length === 0);
  check('reconcile: every balance equals its ledger entries', rec.json.mismatched_accounts && rec.json.mismatched_accounts.length === 0);
  check('reconcile: all accounts together add up to exactly zero', rec.json.sum_of_all_accounts_kobo === 0);
  check('reconcile overall ok', rec.status === 200 && rec.json.ok === true);
  check('admin route refuses a wrong key (401)', (await call('GET', '/api/admin/reconcile', { headers: { 'X-Admin-Key': 'wrong-wrong-wrong-wrong' } })).status === 401);

  console.log('\nResult: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('Smoke test crashed:', e); process.exit(2); });
