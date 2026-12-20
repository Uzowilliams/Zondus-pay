'use strict';
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var token = sessionStorage.getItem('zpay_token') || '';
  var mode = 'login';
  var demoMode = false;
  var streamAbort = null;
  var streamRun = 0;

  // ---- money helpers: whole kobo only, no floating point maths on money ----
  function fmt(kobo) {
    var neg = kobo < 0; var k = Math.abs(kobo);
    var naira = Math.floor(k / 100); var rest = String(k % 100).padStart(2, '0');
    return (neg ? '-' : '') + '\u20A6' + String(naira).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + rest;
  }
  function toKobo(text) {
    var t = String(text).replace(/[,\s\u20A6]/g, '');
    var m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(t);
    if (!m) return null;
    return parseInt(m[1], 10) * 100 + parseInt((m[2] || '0').padEnd(2, '0'), 10);
  }

  function say(id, text, cls) { var el = $(id); el.textContent = text || ''; el.className = 'msg' + (cls ? ' ' + cls : ''); }
  function toast(text) {
    var t = $('toast'); t.textContent = text; t.classList.remove('hidden');
    clearTimeout(toast.timer); toast.timer = setTimeout(function () { t.classList.add('hidden'); }, 4000);
  }
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'k' + Date.now() + '-' + Math.random().toString(16).slice(2);
  }

  function api(method, path, body, extraHeaders) {
    var headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    for (var k in (extraHeaders || {})) headers[k] = extraHeaders[k];
    return fetch(path, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) {
          if (r.status === 401 && token && path.indexOf('/api/auth/') !== 0) { logout(); }
          if (!r.ok) { var e = new Error(j.message || j.error || 'Request failed'); e.code = j.error; throw e; }
          return j;
        });
      });
  }

  // ---- screens ----
  function show(loggedIn) {
    $('auth').classList.toggle('hidden', loggedIn);
    $('app').classList.toggle('hidden', !loggedIn);
  }
  function setBalance(kobo, flash) {
    var el = $('balance'); el.textContent = fmt(kobo);
    if (flash) { el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }
  }
  function renderItem(it, isNew) {
    var li = document.createElement('li'); if (isNew) li.className = 'new';
    var left = document.createElement('div');
    var who = document.createElement('div'); who.className = 'who';
    var sign = it.amount_kobo >= 0;
    who.textContent = (sign ? 'From ' : 'To ') + (it.counterparty || 'Unknown');
    var note = document.createElement('div'); note.className = 'note';
    note.textContent = (it.narration ? it.narration + ' \u00B7 ' : '') + new Date(it.created_at || it.at).toLocaleString();
    left.appendChild(who); left.appendChild(note);
    var amt = document.createElement('div'); amt.className = sign ? 'plus' : 'minus';
    amt.textContent = (sign ? '+' : '') + fmt(it.amount_kobo);
    li.appendChild(left); li.appendChild(amt);
    return li;
  }
  function refreshEmpty() { $('empty').classList.toggle('hidden', $('activity').children.length > 0); }
  function loadHistory() {
    return api('GET', '/api/transactions?limit=20').then(function (r) {
      var ul = $('activity'); ul.textContent = '';
      r.items.forEach(function (it) { ul.appendChild(renderItem(it, false)); });
      refreshEmpty();
    });
  }
  function loadMe() {
    return api('GET', '/api/me').then(function (r) {
      $('who').textContent = r.user.full_name; $('who-email').textContent = r.user.email; setBalance(r.balance_kobo, false);
    });
  }

  // ---- live stream ----
  function setLive(on, text) { $('dot').classList.toggle('on', on); $('live-text').textContent = text; }
  function handleEvent(name, data) {
    if (data.via) $('via').textContent = data.via;
    if (name === 'snapshot') { setBalance(data.balance_kobo, false); setLive(true, 'live'); return; }
    if (name === 'resync') { loadMe(); loadHistory(); return; }
    if (name === 'credit' || name === 'debit') {
      setBalance(data.balance_kobo, true);
      var signed = name === 'credit' ? data.amount_kobo : -data.amount_kobo;
      $('activity').insertBefore(renderItem({ amount_kobo: signed, counterparty: data.counterparty, narration: data.narration, at: data.at }, true), $('activity').firstChild);
      refreshEmpty();
      var who = data.counterparty || 'someone';
      toast(name === 'credit' ? 'You received ' + fmt(data.amount_kobo) + ' from ' + who : 'You sent ' + fmt(data.amount_kobo) + ' to ' + who);
    }
  }
  function parseBlock(block) {
    var name = 'message'; var data = '';
    block.split('\n').forEach(function (line) {
      if (line.indexOf('event:') === 0) name = line.slice(6).trim();
      else if (line.indexOf('data:') === 0) data += line.slice(5).trim();
    });
    if (!data) return;
    try { handleEvent(name, JSON.parse(data)); } catch (e) { /* ignore a broken event */ }
  }
  function startStream() {
    stopStream();
    var run = ++streamRun; streamAbort = new AbortController();
    (function loop() {
      if (run !== streamRun) return;
      setLive(false, 'connecting');
      fetch('/api/stream', { headers: { Authorization: 'Bearer ' + token }, signal: streamAbort.signal })
        .then(function (r) {
          if (r.status === 401) { logout(); return; }
          if (!r.ok || !r.body) throw new Error('stream refused');
          var reader = r.body.getReader(); var dec = new TextDecoder(); var buf = '';
          function pump() {
            return reader.read().then(function (x) {
              if (x.done) return;
              buf += dec.decode(x.value, { stream: true });
              var parts = buf.split('\n\n'); buf = parts.pop();
              parts.forEach(parseBlock);
              return pump();
            });
          }
          return pump();
        })
        .catch(function () { /* fall through to retry */ })
        .then(function () {
          if (run !== streamRun) return;
          setLive(false, 'reconnecting');
          setTimeout(function () { if (run === streamRun) { loadMe().catch(function () {}); loop(); } }, 3000);
        });
    })();
  }
  function stopStream() { streamRun++; if (streamAbort) { streamAbort.abort(); streamAbort = null; } }

  function enter(newToken) {
    token = newToken; sessionStorage.setItem('zpay_token', token);
    show(true); loadMe().then(loadHistory).then(startStream).catch(function () {});
  }
  function logout() {
    stopStream(); token = ''; sessionStorage.removeItem('zpay_token');
    $('activity').textContent = ''; show(false); say('msg-auth', '');
  }

  // ---- events from the page ----
  function setMode(m) {
    mode = m;
    $('tab-login').classList.toggle('active', m === 'login'); $('tab-register').classList.toggle('active', m === 'register');
    $('row-name').classList.toggle('hidden', m === 'login');
    $('btn-auth').textContent = m === 'login' ? 'Log in' : 'Create account';
    $('in-pass').autocomplete = m === 'login' ? 'current-password' : 'new-password';
    say('msg-auth', '');
  }
  $('tab-login').addEventListener('click', function () { setMode('login'); });
  $('tab-register').addEventListener('click', function () { setMode('register'); });
  $('btn-logout').addEventListener('click', logout);

  $('form-auth').addEventListener('submit', function (e) {
    e.preventDefault(); say('msg-auth', 'Please wait...');
    var body = { email: $('in-email').value, password: $('in-pass').value };
    if (mode === 'register') body.full_name = $('in-name').value;
    api('POST', mode === 'login' ? '/api/auth/login' : '/api/auth/register', body)
      .then(function (r) { $('in-pass').value = ''; enter(r.token); })
      .catch(function (err) { say('msg-auth', err.message, 'err'); });
  });

  $('form-add').addEventListener('submit', function (e) {
    e.preventDefault();
    var kobo = toKobo($('in-add').value);
    if (kobo === null || kobo < 100) return say('msg-add', 'Enter an amount of at least 1 naira, like 5000 or 2500.50.', 'err');
    say('msg-add', 'Contacting the demo payment provider...');
    api('POST', '/api/deposits', { amount_kobo: kobo })
      .then(function (d) { return api('POST', '/api/demo/pay', { reference: d.reference }); })
      .then(function () { $('in-add').value = ''; say('msg-add', 'Payment confirmed by the provider.', 'ok'); })
      .catch(function (err) { say('msg-add', err.message, 'err'); });
  });

  // One Idempotency-Key per send attempt. If the button is pressed again after a network
  // wobble, the same key is reused, so the server will not send the money twice.
  var pendingKey = null; var pendingFingerprint = '';
  $('form-send').addEventListener('submit', function (e) {
    e.preventDefault();
    var kobo = toKobo($('in-amt').value);
    if (kobo === null || kobo < 100) return say('msg-send', 'Enter an amount of at least 1 naira.', 'err');
    var payload = { to_email: $('in-to').value, amount_kobo: kobo, narration: $('in-note').value };
    var fp = JSON.stringify(payload);
    if (fp !== pendingFingerprint) { pendingKey = uuid(); pendingFingerprint = fp; }
    say('msg-send', 'Sending...');
    api('POST', '/api/transfers', payload, { 'Idempotency-Key': pendingKey })
      .then(function () {
        pendingKey = null; pendingFingerprint = '';
        $('in-amt').value = ''; $('in-note').value = ''; say('msg-send', 'Sent.', 'ok');
      })
      .catch(function (err) { say('msg-send', err.message, 'err'); });
  });

  // ---- start ----
  fetch('/api/info').then(function (r) { return r.json(); }).then(function (i) {
    $('pod').textContent = i.pod; demoMode = i.demo_mode;
    $('card-add').classList.toggle('hidden', !demoMode);
  }).catch(function () {});
  if (token) { enter(token); } else { show(false); }
})();
