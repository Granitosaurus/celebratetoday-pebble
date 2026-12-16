// Phone side: keeps the calendars chosen in settings fresh and leaves a window of days on
// the watch (persistent storage is only 4 KB, so it is a couple of weeks per calendar).
// Plain ES5: the phone's JS engine is old.

var SITE = 'https://celebratetoday.app';
var MAX_AGE = 24 * 3600 * 1000;      // re-check a calendar at most daily
var CHUNK = 240;                     // must match CHUNK in calendar.c
var STORAGE = 3800;                  // bytes of watch persist we may fill
var MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function load(key, fallback) {
  try { var v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch (e) { return fallback; }
}
function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
}

// -------------------------------------------------------------------------- fetching

// Calls done(payload or null). The cached copy answers while it is fresh, and when offline.
function fetchCalendar(id, done) {
  var entry = load('cal:' + id, null);
  if (entry && Date.now() - entry.fetched < MAX_AGE) return done(entry);
  var xhr = new XMLHttpRequest();
  xhr.open('GET', SITE + '/api/calendars/' + id + '/export.json?full=1');
  if (entry && entry.etag) xhr.setRequestHeader('If-None-Match', entry.etag);
  var token = load('token', '');
  if (token) xhr.setRequestHeader('Authorization', 'Bearer ' + token);
  xhr.timeout = 15000;
  xhr.onload = function () {
    if (xhr.status === 304 && entry) {
      entry.fetched = Date.now();
      save('cal:' + id, entry);
      return done(entry);
    }
    if (xhr.status === 200) {
      try {
        entry = { etag: xhr.getResponseHeader('ETag'), fetched: Date.now(), payload: JSON.parse(xhr.responseText) };
        save('cal:' + id, entry);
        return done(entry);
      } catch (e) {}
    }
    if (xhr.status === 401) save('token', '');  // revoked on the website
    done(entry);  // 404 (made private?) or an error: keep what we have
  };
  xhr.onerror = xhr.ontimeout = function () { done(entry); };
  xhr.send();
}

// -------------------------------------------------------------------------- packing

function utf8(str) {
  var out = [];
  var s = unescape(encodeURIComponent(str));
  for (var i = 0; i < s.length; i++) out.push(s.charCodeAt(i));
  return out;
}
function clip(str, max) {
  var bytes = utf8(str);
  if (bytes.length <= max) return str;
  var cut = str;
  while (cut.length && utf8(cut + '…').length > max) cut = cut.slice(0, -1);
  return cut + '…';
}
function pad2(n) { return n < 10 ? '0' + n : '' + n; }
function dayOfYear(m, d) {
  var n = 0;
  for (var i = 0; i < m - 1; i++) n += MONTH_DAYS[i];
  return n + d - 1;
}

function block(events, year, withDesc) {
  var out = [];
  var kept = [];
  for (var i = 0; i < events.length && kept.length < 24; i++) {
    if (!events[i].y || events[i].y === year) kept.push(events[i]);
  }
  out.push(kept.length);
  kept.forEach(function (e) {
    out.push(0, 0);  // year 0: the year filter was applied here
    [clip(e.n, 80), e.e || '', (e.s || '').slice(0, 2), withDesc ? clip(e.d || '', 110) : ''].forEach(function (s) {
      out = out.concat(utf8(s), [0]);
    });
  });
  return out;
}

// The window blob for one calendar: today - 1 onwards, as many days as fit in `budget`.
function windowBlob(payload, budget) {
  var day = new Date();
  day.setDate(day.getDate() - 1);
  var start = { m: day.getMonth() + 1, d: day.getDate() };
  var blocks = [];
  var size = 4 + 2;
  for (var n = 0; n < 30; n++) {
    var key = pad2(day.getMonth() + 1) + '-' + pad2(day.getDate());
    // Descriptions are long: only today's and tomorrow's fit in 4 KB next to two weeks of names.
    var b = block((payload.days || {})[key] || [], day.getFullYear(), n === 1 || n === 2);
    if (size + 2 + b.length > budget && n >= 1) break;
    blocks.push(b);
    size += 2 + b.length;
    day.setDate(day.getDate() + 1);
  }
  var out = [start.m, start.d, blocks.length, 0];
  var pos = 4 + 2 * (blocks.length + 1);
  blocks.forEach(function (b) {
    out.push(pos & 255, pos >> 8);
    pos += b.length;
  });
  out.push(pos & 255, pos >> 8);
  blocks.forEach(function (b) { out = out.concat(b); });
  return out;
}

function u32(n) { return [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255]; }

function listBlob(cals) {
  var out = [cals.length];
  cals.forEach(function (c) {
    out = out.concat(u32(c.id), u32(c.synced || 0));
    var name = utf8(clip(c.name || '', 22));
    for (var i = 0; i < 24; i++) out.push(i < name.length ? name[i] : 0);
  });
  return out;
}

// ------------------------------------------------------------------------- sending

var queue = [];
var sending = false;

function enqueue(slot, bytes) {
  for (var off = 0; off < bytes.length || off === 0; off += CHUNK) {
    queue.push({ SLOT: slot, OFFSET: off, TOTAL: bytes.length, DATA: bytes.slice(off, off + CHUNK) });
    if (!bytes.length) break;
  }
  pump();
}

function pump(retries) {
  if (sending || !queue.length) return;
  sending = true;
  Pebble.sendAppMessage(queue[0], function () {
    queue.shift();
    sending = false;
    pump();
  }, function () {
    sending = false;
    if ((retries || 0) < 3) setTimeout(function () { pump((retries || 0) + 1); }, 500);
    else queue = [];  // give up until the next launch
  });
}

function sync() {
  var chosen = load('cals', []).slice(0, 5);
  var budget = Math.floor(STORAGE / Math.max(chosen.length, 1)) - 6;
  var pending = chosen.length;
  var results = [];
  if (!pending) return enqueue(0, listBlob([]));
  chosen.forEach(function (c, i) {
    fetchCalendar(c.id, function (entry) {
      results[i] = entry;
      if (--pending) return;
      var list = chosen.map(function (c, k) {
        return { id: c.id, name: (results[k] && results[k].payload && results[k].payload.name) || c.name, synced: results[k] ? Math.floor(results[k].fetched / 1000) : 0 };
      });
      enqueue(0, listBlob(list));
      results.forEach(function (r, k) {
        if (r) enqueue(k + 1, windowBlob(r.payload, budget));
      });
    });
  });
}

// ------------------------------------------------------------------ settings page
// The settings page (config.html, bundled in the app) reads and writes the choices here.

Pebble.addEventListener('ready', sync);

Pebble.addEventListener('configmessage', function (e) {
  var m = (e && (e.message || e.data)) || e || {};
  if (m.type === 'save') {
    save('cals', (m.cals || []).slice(0, 5).map(function (c) { return { id: c.id, name: c.name }; }));
    save('token', m.token || '');
    sync();
  }
  e.respond({ cals: load('cals', []), token: load('token', ''), ok: true });
});
