// Phone side: keeps the calendars chosen in settings fresh, leaves one shared window of
// days on the watch for offline use (persistent storage is only 4 KB), and answers the
// watch's requests for days past that window while the phone is near.
// Plain ES5: the phone's JS engine is old.

var SITE = 'https://celebratetoday.app';
var MAX_AGE = 24 * 3600 * 1000;      // re-check a calendar at most daily
var CHUNK = 240;                     // must match CHUNK in calendar.c
var STORAGE = 3700;                  // bytes of watch persist we may fill (list + window)
var MAX_CALS = 20;                   // MAX_CUSTOM in calendar.h
var DAY_EVENTS = 40;                 // per day, all chosen calendars (the watch adds its own)
var LIVE_DAYS = 8;                   // days per answer to a watch request
var LIVE_BUDGET = 8000;              // LIVE_MAX in calendar.c
var SLOT_LIST = 0, SLOT_WINDOW = 1, SLOT_LIVE = 255;
var MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
// Packed into the app (resources/*.bin), in the watch's order: bit b of 'bundled' = followed.
// Never synced: choosing one of them in settings only follows it.
var BUNDLED_IDS = [1, 2, 7];         // International Days, Astronomy, Emoji of the Day
var ALL_BUNDLED = 7;

function isBundled(id) { return BUNDLED_IDS.indexOf(Number(id)) >= 0; }
function chosenCals() {
  return load('cals', []).filter(function (c) { return !isBundled(c.id); }).slice(0, MAX_CALS);
}

var mem = {};  // id -> fetched entry, in case localStorage is full

function load(key, fallback) {
  try { var v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch (e) { return fallback; }
}
function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
}

// -------------------------------------------------------------------------- fetching

function keepEntry(id, entry) {
  mem[id] = entry;
  save('cal:' + id, entry);
}

// Calls done([entry or null per calendar]).
function fetchAll(cals, done) {
  var results = [];
  var pending = cals.length;
  if (!pending) return done(results);
  cals.forEach(function (c, i) {
    var called = false;
    fetchCalendar(c.id, function (entry) {
      if (called) return;
      called = true;
      results[i] = entry;
      if (--pending === 0) done(results);
    });
  });
}

// Calls done(payload or null). The cached copy answers while it is fresh, and when offline.
function fetchCalendar(id, done) {
  var entry = mem[id] || load('cal:' + id, null);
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
      keepEntry(id, entry);
      return done(entry);
    }
    if (xhr.status === 200) {
      try {
        entry = { etag: xhr.getResponseHeader('ETag'), fetched: Date.now(), payload: JSON.parse(xhr.responseText) };
        keepEntry(id, entry);
        return done(entry);
      } catch (e) {}
    }
    if (xhr.status === 401 || xhr.status === 404) {
      // revoked, made private or deleted: do not keep serving what we cached
      if (xhr.status === 401) {  // a revoked token must not break public calendars: retry without it
        save('token', '');
        return fetchCalendar(id, done);
      }
      delete mem[id];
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

function event(k, e, withDesc) {
  var ev = [k, 0, 0];  // calendar index; year 0: the year filter was applied here
  [clip(e.n, 80), e.e || '', (e.s || '').slice(0, 2), withDesc ? clip(e.d || '', 110) : ''].forEach(function (s) {
    ev = ev.concat(utf8(s).filter(function (c) { return c !== 0; }), [0]);
  });
  return ev;
}

// One day of every chosen calendar: u8 count, then per event u8 calendar index, u16 year,
// name\0 emoji\0 scope\0 desc\0. A calendar keeps its order in settings.
function dayBlock(payloads, key, year, withDesc, maxBytes) {
  var out = [0];
  var count = 0;
  for (var k = 0; k < payloads.length; k++) {
    var events = (payloads[k] && payloads[k].days || {})[key] || [];
    var own = 0;
    for (var i = 0; i < events.length && own < 24 && count < DAY_EVENTS; i++) {
      var e = events[i];
      if (e.y && e.y !== year) continue;
      var ev = event(k, e, withDesc);
      if (maxBytes && out.length + ev.length > maxBytes) { out[0] = count; return out; }  // the day must fit
      out = out.concat(ev);
      count++;
      own++;
    }
  }
  out[0] = count;
  return out;
}

// A window blob: u8 start month, u8 start day, u8 ndays, u8 start year - 2000,
// u16 offset[ndays + 1], blocks. Starts at `start`, as many days as fit in `budget`. The watch
// indexes days with a fixed 366-day table, so in a year without Feb 29 an empty block stands
// in for it.
function windowBlob(payloads, start, maxDays, budget, withDesc) {
  var day = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  var head = [day.getMonth() + 1, day.getDate(), 0, day.getFullYear() - 2000];
  var blocks = [];
  var size = 4 + 2;
  var prev = null;
  for (var n = 0; n < maxDays; n++) {
    var m = day.getMonth() + 1, d = day.getDate();
    if (prev && prev.m === 2 && prev.d === 28 && m === 3 && d === 1) {
      blocks.push([0]);  // Feb 29 does not exist this year
      size += 3;
    }
    var key = pad2(m) + '-' + pad2(d);
    var b = dayBlock(payloads, key, day.getFullYear(), withDesc(n), n === 0 ? budget - size - 2 - 4 : 0);
    if (size + 2 + b.length > budget && n >= 1) break;
    blocks.push(b);
    size += 2 + b.length;
    prev = { m: m, d: d };
    day.setDate(day.getDate() + 1);
  }
  head[2] = blocks.length;
  var out = head;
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

// u8 n, u8 followed bundled calendars, then per calendar u32 synced + name\0.
function listBlob(cals, bundled) {
  var out = [cals.length, bundled & ALL_BUNDLED];
  cals.forEach(function (c) {
    out = out.concat(u32(c.synced || 0), utf8(clip(c.name || '', 22)).filter(function (x) { return x !== 0; }), [0]);
  });
  return out;
}

// ------------------------------------------------------------------------- sending

var queue = [];
var sending = false;
var generation = 0;  // a newer sync replaces whatever an older one still had to send

function chunks(slot, bytes) {
  var items = [];
  for (var off = 0; off < bytes.length || off === 0; off += CHUNK) {
    items.push({ SLOT: slot, OFFSET: off, TOTAL: bytes.length, DATA: bytes.length ? bytes.slice(off, off + CHUNK) : [0] });
    if (!bytes.length) break;
  }
  return items;
}

function enqueue(slot, bytes) {
  queue = queue.concat(chunks(slot, bytes));
  pump();
}

// Live days jump the queue (someone is looking at the watch) and replace an older answer.
function enqueueLive(bytes) {
  var busy = sending ? queue.slice(0, 1) : [];
  var rest = queue.slice(busy.length).filter(function (it) { return it.SLOT !== SLOT_LIVE; });
  queue = busy.concat(chunks(SLOT_LIVE, bytes), rest);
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

function payloadsOf(results) {
  return results.map(function (r) { return (r && r.payload) || null; });
}

function sync() {
  var mine = ++generation;
  queue = queue.filter(function (it) { return it.SLOT === SLOT_LIVE; });
  var chosen = chosenCals();
  fetchAll(chosen, function (results) {
    if (mine !== generation) return;  // superseded by a newer sync
    var list = listBlob(chosen.map(function (c, k) {
      var r = results[k];
      return { name: (r && r.payload && r.payload.name) || c.name, synced: r ? Math.floor(r.fetched / 1000) : 0 };
    }), load('bundled', ALL_BUNDLED));
    // From yesterday on. Descriptions are long (the watch gets them live when the phone is
    // near): today's only stay offline if a week of names still fits.
    var start = new Date();
    start.setDate(start.getDate() - 1);
    var win = [];
    if (chosen.length) {
      try {
        var budget = STORAGE - list.length;
        win = windowBlob(payloadsOf(results), start, 60, budget, function (n) { return n === 1; });
        if (win[2] < 8) win = windowBlob(payloadsOf(results), start, 60, budget, function () { return false; });
      } catch (e) { win = []; }
    }
    save('offlineDays', win.length ? win[2] - 1 : 0);
    enqueue(SLOT_WINDOW, win);  // the window first, the list (with its "synced" dates) last
    enqueue(SLOT_LIST, list);
  });
}

// The watch asks for a day past its window: send it and the days after, with descriptions.
Pebble.addEventListener('appmessage', function (e) {
  var r = e && e.payload && e.payload.REQUEST;
  if (!r) return;
  r = Number(r);
  var start = new Date(Math.floor(r / 10000), Math.floor(r / 100) % 100 - 1, r % 100);
  start.setDate(start.getDate() - 1);  // one back, for the Up button
  fetchAll(chosenCals(), function (results) {
    try {
      enqueueLive(windowBlob(payloadsOf(results), start, LIVE_DAYS, LIVE_BUDGET, function () { return true; }));
    } catch (err) {}
  });
});

// ------------------------------------------------------------------ settings page
// The settings page (config.html, bundled in the app) reads and writes the choices here.

Pebble.addEventListener('ready', sync);

Pebble.addEventListener('configmessage', function (e) {
  var m = (e && (e.message || e.data)) || e || {};
  if (m.type === 'save') {
    var next = (m.cals || []).filter(function (c) { return !isBundled(c.id); }).slice(0, MAX_CALS).map(function (c) { return { id: c.id, name: c.name }; });
    var keep = {};
    next.forEach(function (c) { keep[c.id] = true; });
    load('cals', []).forEach(function (c) {
      if (!keep[c.id]) { delete mem[c.id]; try { localStorage.removeItem('cal:' + c.id); } catch (err) {} }
    });
    save('cals', next);
    save('token', m.token || '');
    if (typeof m.bundled === 'number') save('bundled', m.bundled & ALL_BUNDLED);
    sync();
  }
  e.respond({ cals: load('cals', []), token: load('token', ''), bundled: load('bundled', ALL_BUNDLED), offlineDays: load('offlineDays', null), ok: true });
});
