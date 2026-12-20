'use strict';
// A narrated demo of the money rules. Usage: node scripts/demo.js [BASE_URL]
// Needs WEBHOOK_SECRET and ADMIN_KEY in the environment (they are inside the app container).
const crypto = require('crypto');
const BASE = (process.argv[2] || 'http://localhost:8080').replace(/\/$/, '');
const naira = (k) => '\u20A6' + (k / 100).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const say = (t) => console.log(t);
async function call(method, path, token, body, headers) {
  const r = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(headers || {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
async function webhook(obj, secret) {
  const raw = JSON.stringify(obj);
  const sig = crypto.createHmac('sha512', secret).update(raw).digest('hex');
  const r = await fetch(BASE + '/webhooks/pay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Signature': sig }, body: raw });
  return { status: r.status, json: await r.json() };
}
async function bal(t) { return (await call('GET', '/api/me', t)).json.balance_kobo; }
(async () => {
  const tag = crypto.randomBytes(3).toString('hex');
  const mk = async (n) => (await call('POST', '/api/auth/register', null, { email: n + '-' + tag + '@example.test', full_name: n, password: 'correct horse battery' })).json.token;
  const ada = await mk('ada'); const tobi = await mk('tobi');
  const tobiEmail = 'tobi-' + tag + '@example.test';
  say('STEP 1. Two new customers, Ada and Tobi. Both start with ' + naira(0) + '.');

  const dep = await call('POST', '/api/deposits', ada, { amount_kobo: 100000 });
  say('\nSTEP 2. Ada starts a ' + naira(100000) + ' top-up. Status: ' + dep.json.status + '. Her balance is still ' + naira(await bal(ada)) + '.');
  const evt = { id: 'evt_demo', event: 'charge.success', data: { reference: dep.json.reference, amount_kobo: 100000 } };
  const fake = await webhook(evt, 'a-secret-the-attacker-guessed');
  say('   A forged webhook (wrong secret): HTTP ' + fake.status + ' ' + fake.json.error + '. Balance: ' + naira(await bal(ada)) + '.');
  const real = await webhook(evt, process.env.WEBHOOK_SECRET);
  say('   The real, signed webhook: HTTP ' + real.status + ' ' + real.json.outcome + '. Balance: ' + naira(await bal(ada)) + '.');
  const again = await webhook(evt, process.env.WEBHOOK_SECRET);
  say('   The provider sends it a second time: ' + again.json.outcome + '. Balance still ' + naira(await bal(ada)) + '. (No double credit.)');

  const key = crypto.randomUUID();
  const body = { to_email: tobiEmail, amount_kobo: 10000, narration: 'demo' };
  const s1 = await call('POST', '/api/transfers', ada, body, { 'Idempotency-Key': key });
  say('\nSTEP 3. Ada sends Tobi ' + naira(10000) + ' with Idempotency-Key ' + key.slice(0, 8) + '... -> HTTP ' + s1.status + ', ' + s1.json.status + '.');
  say('   Ada: ' + naira(await bal(ada)) + '   Tobi: ' + naira(await bal(tobi)));
  const s2 = await call('POST', '/api/transfers', ada, body, { 'Idempotency-Key': key });
  say('\nSTEP 4. Her phone loses signal and sends the SAME request again (same key) -> HTTP ' + s2.status + ', replayed=' + s2.json.replayed + '.');
  say('   Ada: ' + naira(await bal(ada)) + '   Tobi: ' + naira(await bal(tobi)) + '   (unchanged: the money moved once)');

  const key2 = crypto.randomUUID();
  const burst = await Promise.all(Array.from({ length: 10 }, () => call('POST', '/api/transfers', ada, { to_email: tobiEmail, amount_kobo: 5000 }, { 'Idempotency-Key': key2 })));
  say('\nSTEP 5. Ten copies of one request arrive at the SAME instant. Created: ' + burst.filter((r) => r.status === 201).length + ', replayed: ' + burst.filter((r) => r.status === 200).length + '.');
  say('   Ada: ' + naira(await bal(ada)) + '   Tobi: ' + naira(await bal(tobi)));

  const rec = await call('GET', '/api/admin/reconcile', null, null, { 'X-Admin-Key': process.env.ADMIN_KEY });
  say('\nSTEP 6. The books check. Every transaction adds up to zero: ' + (rec.json.unbalanced_transactions.length === 0) +
      '. Every balance equals its ledger: ' + (rec.json.mismatched_accounts.length === 0) + '. All accounts together: ' + naira(rec.json.sum_of_all_accounts_kobo) + '.');
})().catch((e) => { console.error('Demo crashed:', e.message); process.exit(1); });
