'use strict';
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const cfg = require('./config');

const pool = new Pool({
  connectionString: cfg.databaseUrl,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});
// Without this handler, a dropped idle connection would crash the whole app.
pool.on('error', (err) => console.error('[db] idle client error:', err.message));

// Run a function inside one database transaction: all or nothing.
async function tx(fn) {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { broken = true; }
    throw err;
  } finally {
    client.release(broken);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Create the tables. An advisory lock makes several app copies starting together take turns.
async function migrate() {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(727001)');
    await client.query(sql);
    await client.query(
      "INSERT INTO accounts (kind, name) VALUES ('system', 'FUNDING') ON CONFLICT (name) WHERE kind = 'system' DO NOTHING"
    );
  } finally {
    try { await client.query('SELECT pg_advisory_unlock(727001)'); } catch (_) { /* ignore */ }
    client.release();
  }
}

// The database pod may start after the app pod, so we wait for it instead of crashing.
async function migrateWithRetry(tries = 40) {
  for (let i = 1; i <= tries; i++) {
    try {
      await migrate();
      console.log('[db] schema ready');
      return;
    } catch (err) {
      console.log('[db] not ready yet (' + i + '/' + tries + '): ' + err.message);
      await sleep(2000);
    }
  }
  throw new Error('database never became ready');
}

module.exports = { pool, tx, migrateWithRetry };
