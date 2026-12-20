'use strict';
// All money logic lives here. Rules:
//  - amounts are whole kobo (integers)
//  - every transaction writes entries that add up to zero
//  - accounts are locked in id order, so two payments can never deadlock or overspend
const crypto = require('crypto');
const { pool, tx } = require('./db');
const realtime = require('./realtime');

class AppError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

async function createUserWithWallet({ email, fullName, passHash }) {
  return tx(async (c) => {
    const u = await c.query(
      'INSERT INTO users (email, full_name, pass_hash) VALUES ($1, $2, $3) ON CONFLICT (email) DO NOTHING RETURNING id, email, full_name',
      [email, fullName, passHash]
    );
    if (u.rowCount === 0) throw new AppError(409, 'email_taken', 'That email is already registered.');
    const user = u.rows[0];
    await c.query("INSERT INTO accounts (user_id, kind, name) VALUES ($1, 'wallet', $2)", [user.id, 'wallet:' + user.id]);
    return user;
  });
}

async function walletOf(db, userId) {
  const r = await db.query(
    "SELECT id, balance_kobo FROM accounts WHERE user_id = $1 AND kind = 'wallet'", [userId]);
  return r.rows[0] || null;
}

async function initiateDeposit(userId, amountKobo) {
  const wallet = await walletOf(pool, userId);
  const funding = await pool.query("SELECT id FROM accounts WHERE kind = 'system' AND name = 'FUNDING'");
  const reference = 'dep_' + crypto.randomBytes(8).toString('hex');
  const r = await pool.query(
    `INSERT INTO transactions (kind, status, amount_kobo, from_account_id, to_account_id, initiator_user_id, reference, narration)
     VALUES ('deposit', 'pending', $1, $2, $3, $4, $5, 'Wallet funding') RETURNING public_id, reference, amount_kobo, status`,
    [amountKobo, funding.rows[0].id, wallet.id, userId, reference]
  );
  return r.rows[0];
}

// Called when the payment provider tells us (by signed webhook) that a payment succeeded.
async function settleDeposit(reference, paidKobo) {
  return tx(async (c) => {
    const t = await c.query('SELECT * FROM transactions WHERE reference = $1 AND kind = $2 FOR UPDATE', [reference, 'deposit']);
    if (t.rowCount === 0) return { outcome: 'unknown_reference' };
    const txn = t.rows[0];
    if (txn.status === 'success') return { outcome: 'already_processed' };
    if (txn.status === 'failed') return { outcome: 'already_failed' };
    if (Number(txn.amount_kobo) !== paidKobo) {
      await c.query("UPDATE transactions SET status = 'failed', completed_at = now() WHERE id = $1", [txn.id]);
      return { outcome: 'amount_mismatch' };
    }
    const ids = [txn.from_account_id, txn.to_account_id].map(Number).sort((a, b) => a - b);
    await c.query('SELECT id FROM accounts WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE', [ids]);
    await c.query('INSERT INTO ledger_entries (txn_id, account_id, amount_kobo) VALUES ($1, $2, $3), ($1, $4, $5)',
      [txn.id, txn.from_account_id, -txn.amount_kobo, txn.to_account_id, txn.amount_kobo]);
    await c.query('UPDATE accounts SET balance_kobo = balance_kobo - $2 WHERE id = $1', [txn.from_account_id, txn.amount_kobo]);
    const upd = await c.query('UPDATE accounts SET balance_kobo = balance_kobo + $2 WHERE id = $1 RETURNING balance_kobo', [txn.to_account_id, txn.amount_kobo]);
    await c.query("UPDATE transactions SET status = 'success', completed_at = now() WHERE id = $1", [txn.id]);
    await realtime.notify(c, txn.initiator_user_id, {
      type: 'credit', txn: txn.public_id, kind: 'deposit', amount_kobo: Number(txn.amount_kobo),
      balance_kobo: Number(upd.rows[0].balance_kobo), counterparty: 'Demo payment provider', narration: 'Wallet funding',
      at: new Date().toISOString(),
    });
    return { outcome: 'credited' };
  });
}

function hashRequest(toEmail, amountKobo, narration) {
  return crypto.createHash('sha256').update(JSON.stringify([toEmail, amountKobo, narration])).digest('hex');
}

async function transfer({ fromUserId, toEmail, amountKobo, narration, idemKey }) {
  const hash = hashRequest(toEmail, amountKobo, narration);
  return tx(async (c) => {
    const to = await c.query('SELECT id, full_name FROM users WHERE email = $1', [toEmail]);
    if (to.rowCount === 0) throw new AppError(404, 'recipient_not_found', 'No wallet exists for that email.');
    const toUserId = Number(to.rows[0].id);
    if (toUserId === fromUserId) throw new AppError(422, 'same_account', 'You cannot send money to yourself.');
    const from = await c.query('SELECT full_name FROM users WHERE id = $1', [fromUserId]);

    const mine = await walletOf(c, fromUserId);
    const theirs = await walletOf(c, toUserId);
    // Lock both wallets, always lowest id first. This is what prevents deadlocks and double spending.
    const ids = [Number(mine.id), Number(theirs.id)].sort((a, b) => a - b);
    const locked = await c.query('SELECT id, balance_kobo FROM accounts WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE', [ids]);
    const balanceOf = (id) => Number(locked.rows.find((r) => Number(r.id) === Number(id)).balance_kobo);

    const ins = await c.query(
      `INSERT INTO transactions (kind, status, amount_kobo, from_account_id, to_account_id, initiator_user_id, idempotency_key, request_hash, narration)
       VALUES ('transfer', 'pending', $1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (initiator_user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
       RETURNING id, public_id`,
      [amountKobo, mine.id, theirs.id, fromUserId, idemKey, hash, narration]
    );
    if (ins.rowCount === 0) {
      const prev = await c.query(
        'SELECT public_id, status, amount_kobo, request_hash FROM transactions WHERE initiator_user_id = $1 AND idempotency_key = $2',
        [fromUserId, idemKey]);
      if (prev.rows[0].request_hash !== hash) {
        throw new AppError(422, 'idempotency_key_reused', 'This Idempotency-Key was already used for a different request.');
      }
      return { replayed: true, txn: prev.rows[0].public_id, status: prev.rows[0].status, amount_kobo: Number(prev.rows[0].amount_kobo) };
    }
    const txnId = ins.rows[0].id;

    if (balanceOf(mine.id) < amountKobo) {
      throw new AppError(422, 'insufficient_funds', 'Your balance is too low for this transfer.');
    }
    await c.query('INSERT INTO ledger_entries (txn_id, account_id, amount_kobo) VALUES ($1, $2, $3), ($1, $4, $5)',
      [txnId, mine.id, -amountKobo, theirs.id, amountKobo]);
    const a = await c.query('UPDATE accounts SET balance_kobo = balance_kobo - $2 WHERE id = $1 RETURNING balance_kobo', [mine.id, amountKobo]);
    const b = await c.query('UPDATE accounts SET balance_kobo = balance_kobo + $2 WHERE id = $1 RETURNING balance_kobo', [theirs.id, amountKobo]);
    await c.query("UPDATE transactions SET status = 'success', completed_at = now() WHERE id = $1", [txnId]);

    const at = new Date().toISOString();
    const publicId = ins.rows[0].public_id;
    await realtime.notify(c, fromUserId, { type: 'debit', txn: publicId, kind: 'transfer', amount_kobo: amountKobo,
      balance_kobo: Number(a.rows[0].balance_kobo), counterparty: to.rows[0].full_name, narration, at });
    await realtime.notify(c, toUserId, { type: 'credit', txn: publicId, kind: 'transfer', amount_kobo: amountKobo,
      balance_kobo: Number(b.rows[0].balance_kobo), counterparty: from.rows[0].full_name, narration, at });
    return { replayed: false, txn: publicId, status: 'success', amount_kobo: amountKobo, balance_kobo: Number(a.rows[0].balance_kobo) };
  });
}

async function history(userId, limit) {
  const w = await walletOf(pool, userId);
  const r = await pool.query(
    `SELECT e.id, e.amount_kobo, t.public_id AS txn, t.kind, t.narration, t.created_at,
            COALESCE(cu.full_name, CASE WHEN t.kind = 'deposit' THEN 'Demo payment provider' END) AS counterparty
       FROM ledger_entries e
       JOIN transactions t ON t.id = e.txn_id
       LEFT JOIN ledger_entries oe ON oe.txn_id = e.txn_id AND oe.account_id <> e.account_id
       LEFT JOIN accounts oa ON oa.id = oe.account_id
       LEFT JOIN users cu ON cu.id = oa.user_id
      WHERE e.account_id = $1
      ORDER BY e.id DESC LIMIT $2`, [w.id, limit]);
  return r.rows.map((x) => ({ ...x, amount_kobo: Number(x.amount_kobo) }));
}

// The honesty check: do the books add up?
async function reconcile() {
  const unbalanced = await pool.query(
    'SELECT txn_id, SUM(amount_kobo)::bigint AS total FROM ledger_entries GROUP BY txn_id HAVING SUM(amount_kobo) <> 0');
  const mismatched = await pool.query(
    `SELECT a.id, a.balance_kobo, COALESCE(SUM(e.amount_kobo), 0)::bigint AS ledger_total
       FROM accounts a LEFT JOIN ledger_entries e ON e.account_id = a.id
      GROUP BY a.id HAVING a.balance_kobo <> COALESCE(SUM(e.amount_kobo), 0)`);
  const totals = await pool.query(
    `SELECT COALESCE(SUM(balance_kobo), 0)::bigint AS all_accounts,
            COALESCE(SUM(balance_kobo) FILTER (WHERE kind = 'wallet'), 0)::bigint AS wallets,
            COUNT(*) FILTER (WHERE kind = 'wallet')::int AS wallet_count
       FROM accounts`);
  const txns = await pool.query("SELECT COUNT(*)::int AS n FROM transactions WHERE status = 'success'");
  const t = totals.rows[0];
  return {
    ok: unbalanced.rowCount === 0 && mismatched.rowCount === 0 && Number(t.all_accounts) === 0,
    unbalanced_transactions: unbalanced.rows,
    mismatched_accounts: mismatched.rows,
    sum_of_all_accounts_kobo: Number(t.all_accounts),
    total_in_wallets_kobo: Number(t.wallets),
    wallet_count: t.wallet_count,
    successful_transactions: txns.rows[0].n,
  };
}

module.exports = { AppError, createUserWithWallet, walletOf, initiateDeposit, settleDeposit, transfer, history, reconcile };
