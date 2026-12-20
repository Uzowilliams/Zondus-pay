'use strict';
// Live updates. Two pieces:
//  1. Browsers keep a stream open to THIS app copy (Server-Sent Events).
//  2. Every app copy listens to the database channel "wallet_events".
// So a payment handled by copy A reaches a browser connected to copy B.
const { Client } = require('pg');
const cfg = require('./config');

const CHANNEL = 'wallet_events';
const MAX_STREAMS_PER_USER = 5;
const streams = new Map(); // userId -> Set of open responses

function sse(res, event, data) {
  res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
}

function addStream(userId, res) {
  let set = streams.get(userId);
  if (!set) { set = new Set(); streams.set(userId, set); }
  if (set.size >= MAX_STREAMS_PER_USER) {
    const oldest = set.values().next().value;
    set.delete(oldest);
    try { oldest.end(); } catch (_) { /* already closed */ }
  }
  set.add(res);
}

function removeStream(userId, res) {
  const set = streams.get(userId);
  if (!set) return;
  set.delete(res);
  if (set.size === 0) streams.delete(userId);
}

function pushToUser(userId, event, data) {
  const set = streams.get(Number(userId));
  if (!set) return;
  for (const res of set) sse(res, event, data);
}

function pushToAll(event, data) {
  for (const set of streams.values()) for (const res of set) sse(res, event, data);
}

function openStreamCount() {
  let n = 0;
  for (const set of streams.values()) n += set.size;
  return n;
}

// Called INSIDE a database transaction. Postgres delivers it only if the transaction commits.
async function notify(client, userId, payload) {
  const body = JSON.stringify({ user_id: userId, origin: cfg.podName, ...payload });
  await client.query('SELECT pg_notify($1, $2)', [CHANNEL, body]);
}

let listener = null;
let stopping = false;
let reconnectTimer = null;
let listening = false;

function scheduleReconnect(delay) {
  if (stopping || reconnectTimer) return;
  reconnectTimer = setTimeout(() => { reconnectTimer = null; startListener(); }, delay);
}

async function startListener() {
  if (stopping) return;
  const client = new Client({ connectionString: cfg.databaseUrl });
  let dead = false;
  const onDead = (why) => {
    if (dead) return;
    dead = true;
    listening = false;
    console.error('[realtime] listener lost: ' + why + '. Reconnecting in 2s.');
    try { client.end().catch(() => {}); } catch (_) { /* ignore */ }
    scheduleReconnect(2000);
  };
  client.on('error', (e) => onDead(e.message));
  client.on('end', () => onDead('connection ended'));
  client.on('notification', (msg) => {
    try {
      const p = JSON.parse(msg.payload);
      const { user_id: userId, type, ...rest } = p;
      pushToUser(userId, type, { ...rest, via: cfg.podName });
    } catch (e) {
      console.error('[realtime] bad notification:', e.message);
    }
  });
  try {
    await client.connect();
    await client.query('LISTEN ' + CHANNEL);
    listener = client;
    const wasDown = !listening;
    listening = true;
    console.log('[realtime] listening on channel ' + CHANNEL);
    // NOTIFY is not a queue. Anything sent while we were offline is gone,
    // so we tell every connected browser to reload its numbers.
    if (wasDown) pushToAll('resync', { via: cfg.podName });
  } catch (e) {
    onDead(e.message);
  }
}

// Keeps proxies from closing quiet streams.
const heartbeat = setInterval(() => {
  for (const set of streams.values()) for (const res of set) res.write(': ping\n\n');
}, 25000);
heartbeat.unref();

async function shutdown() {
  stopping = true;
  clearInterval(heartbeat);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  for (const set of streams.values()) for (const res of set) { try { res.end(); } catch (_) { /* ignore */ } }
  streams.clear();
  if (listener) { try { await listener.end(); } catch (_) { /* ignore */ } }
}

module.exports = {
  sse, addStream, removeStream, notify, startListener, shutdown, openStreamCount,
  isListening: () => listening,
};
