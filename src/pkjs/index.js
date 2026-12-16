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
    try { onLoad(); } catch (e) { done(entry); }
  };
  function onLoad() {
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
    if (xhr.status === 401 || xhr.status === 404) {
      // revoked, made private or deleted: do not keep serving what we cached
      if (xhr.status === 401) {  // a revoked token must not break public calendars: retry without it
        save('token', '');
        return fetchCalendar(id, done);
      }
      try { localStorage.removeItem('cal:' + id); } catch (e) {}
      return done(null);
    }
    done(entry);  // an error (server down): keep what we have
  }
  xhr.onerror = xhr.ontimeout = function () { done(entry); };
  xhr.send();
}

// -------------------------------------------------------------------------- packing

function utf8(str) {
  var out = [];
  var s;
  try {
    s = unescape(encodeURIComponent(str));
  } catch (e) {  // a lone surrogate half (cut through an emoji): drop it
    s = unescape(encodeURIComponent(str.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]/g, '')));
  }
  for (var i = 0; i < s.length; i++) out.push(s.charCodeAt(i));
  return out;
}
function clip(str, max) {
  var bytes = utf8(str);
  if (bytes.length <= max) return str;
  var cut = str;
  while (cut.length && utf8(cut + '…').length > max) {
    cut = cut.slice(0, -1);
    if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);  // do not leave half an emoji
  }
  return cut + '…';
}
function pad2(n) { return n < 10 ? '0' + n : '' + n; }
function dayOfYear(m, d) {
  var n = 0;
  for (var i = 0; i < m - 1; i++) n += MONTH_DAYS[i];
  return n + d - 1;
}

function block(events, year, withDesc, maxBytes) {
  var out = [];
  var kept = [];
  for (var i = 0; i < events.length && kept.length < 24; i++) {
    if (!events[i].y || events[i].y === year) kept.push(events[i]);
  }
  out.push(kept.length);
  var kept2 = 0;
  for (var k = 0; k < kept.length; k++) {
    var e = kept[k];
    var ev = [0, 0];  // year 0: the year filter was applied here
    [clip(e.n, 80), e.e || '', (e.s || '').slice(0, 2), withDesc ? clip(e.d || '', 110) : ''].forEach(function (s) {
      ev = ev.concat(utf8(s).filter(function (c) { return c !== 0; }), [0]);
    });
    if (maxBytes && out.length + ev.length > maxBytes) break;  // a single day must fit its slot
    out = out.concat(ev);
    kept2++;
  }
  out[0] = kept2;
  return out;
}

// The window blob for one calendar: today - 1 onwards, as many days as fit in `budget`.
// The watch indexes days with a fixed 366-day table, so blocks follow that table: in a
// year without Feb 29 an empty block stands in for it.
function windowBlob(payload, budget) {
  var day = new Date();
  day.setDate(day.getDate() - 1);
  var start = { m: day.getMonth() + 1, d: day.getDate() };
  var blocks = [];
  var size = 4 + 2;
  var cap = budget - size - 2 - 4;
  var prev = null;
  for (var n = 0; n < 30; n++) {
    var m = day.getMonth() + 1, d = day.getDate();
    if (prev && prev.m === 2 && prev.d === 28 && m === 3 && d === 1) {
      blocks.push([0]);  // Feb 29 does not exist this year
      size += 3;
    }
    var key = pad2(m) + '-' + pad2(d);
    // Descriptions are long: only today's and tomorrow's fit in 4 KB next to two weeks of names.
    var b = block((payload.days || {})[key] || [], day.getFullYear(), n === 1 || n === 2, n === 0 ? cap : 0);
    if (size + 2 + b.length > budget && n >= 1) break;
    blocks.push(b);
    size += 2 + b.length;
    prev = { m: m, d: d };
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
var generation = 0;  // a newer sync replaces whatever an older one still had to send

function enqueue(slot, bytes) {
  for (var off = 0; off < bytes.length || off === 0; off += CHUNK) {
    queue.push({ SLOT: slot, OFFSET: off, TOTAL: bytes.length, DATA: bytes.length ? bytes.slice(off, off + CHUNK) : [0] });
    if (!bytes.length) break;
  }
  pump();
}

function pump(retries) {
  if (sending || !queue.length) return;
  sending = true;
  var item = queue[0];
  Pebble.sendAppMessage(item, function () {
    if (queue[0] === item) queue.shift();  // not if a newer sync replaced the queue meanwhile
    sending = false;
    pump();
  }, function () {
    sending = false;
    if ((retries || 0) < 3) setTimeout(function () { pump((retries || 0) + 1); }, 500);
    else queue = [];  // give up until the next launch
  });
}

function sync() {
  var mine = ++generation;
  queue = [];
  var chosen = load('cals', []).slice(0, 5);
  var budget = Math.floor(STORAGE / Math.max(chosen.length, 1)) - 6;
  var pending = chosen.length;
  var results = [];
  function finish() {
    if (mine !== generation) return;  // superseded by a newer sync
    var list = chosen.map(function (c, k) {
      var r = results[k];
      return { id: c.id, name: (r && r.payload && r.payload.name) || c.name, synced: r ? Math.floor(r.fetched / 1000) : 0 };
    });
    // windows first, the list (with its "synced" dates) last, and every unused slot emptied
    for (var k = 0; k < 5; k++) {
      var r = results[k];
      if (k < chosen.length && r) {
        try { enqueue(k + 1, windowBlob(r.payload, budget)); } catch (e) { enqueue(k + 1, []); }
      } else {
        enqueue(k + 1, []);
      }
    }
    enqueue(0, listBlob(list));
  }
  if (!pending) return finish();
  chosen.forEach(function (c, i) {
    var called = false;
    fetchCalendar(c.id, function (entry) {
      if (called) return;
      called = true;
      results[i] = entry;
      if (--pending === 0) finish();
    });
  });
}

// ------------------------------------------------------------------ settings page
// The settings page (config.html, bundled in the app) reads and writes the choices here.

Pebble.addEventListener('ready', sync);

Pebble.addEventListener('configmessage', function (e) {
  var m = (e && (e.message || e.data)) || e || {};
  if (m.type === 'save') {
    var next = (m.cals || []).slice(0, 5).map(function (c) { return { id: c.id, name: c.name }; });
    var keep = {};
    next.forEach(function (c) { keep[c.id] = true; });
    load('cals', []).forEach(function (c) {
      if (!keep[c.id]) { try { localStorage.removeItem('cal:' + c.id); } catch (err) {} }
    });
    save('cals', next);
    save('token', m.token || '');
    sync();
  }
  e.respond({ cals: load('cals', []), token: load('token', ''), ok: true });
});
