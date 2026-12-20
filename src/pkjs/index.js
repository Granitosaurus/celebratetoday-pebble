// Phone side: keeps the calendars chosen in settings fresh and leaves a window of days on
// the watch (persistent storage is only 4 KB, so it is a couple of weeks per calendar).
// "My today" (id 0) is one of those choices: the linked account's subscriptions, merged.
// Plain ES5: the phone's JS engine is old.

var SITE = 'https://celebratetoday.app';
var MAX_AGE = 24 * 3600 * 1000;      // re-check a calendar at most daily
var MY_TODAY = 0;                    // calendar id that stands for "My today" (no real calendar has id 0)
var MY_AGE = 3600 * 1000;            // subscriptions change: re-check My today hourly
var MY_DAYS = 15;                    // yesterday and the two weeks after it
var CHUNK = 240;                     // must match CHUNK in calendar.c
var STORAGE = 3800;                  // bytes of watch persist we may fill
var MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

// ------------------------------------------------------------------------- language
// The site translates day names and descriptions (falling back to English). By default the
// phone sends the watch's language as Accept-Language, which the site ranks below the
// language saved on a linked account; a language picked in settings goes in the URL as
// `lang` and wins over both.

// The watch's language as a BCP 47 tag ("en_US" -> "en-US"), or '' when unknown.
function watchLanguage() {
  try {
    var info = Pebble.getActiveWatchInfo && Pebble.getActiveWatchInfo();
    var tag = (info && info.language) || '';
    return /^[A-Za-z]{2,3}([_-][A-Za-z0-9]{1,8})*$/.test(tag) ? tag.replace(/_/g, '-') : '';
  } catch (e) { return ''; }
}

// Adds the language to a request: `url` gets `lang=` for a picked language, otherwise the
// open xhr gets the watch's language as Accept-Language. Returns the url to open.
function langUrl(url) {
  var picked = load('lang', '');
  return picked ? url + (url.indexOf('?') < 0 ? '?' : '&') + 'lang=' + encodeURIComponent(picked) : url;
}
function langHeader(xhr) {
  var watch = watchLanguage();
  if (!load('lang', '') && watch) xhr.setRequestHeader('Accept-Language', watch);
}

// Cached days are in the language they were fetched in: drop them when that changes.
function checkLanguage() {
  var key = load('lang', '') || 'auto:' + watchLanguage();
  if (load('langKey', null) === key) return;
  load('cals', []).forEach(function (c) {
    try { localStorage.removeItem('cal:' + c.id); } catch (e) {}
  });
  try { localStorage.removeItem('mytoday'); } catch (e) {}
  save('langKey', key);
}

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
  xhr.open('GET', langUrl(SITE + '/api/calendars/' + id + '/export.json?full=1'));
  langHeader(xhr);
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

// "My today": every calendar the linked account subscribes to on celebratetoday.app/mytoday,
// merged by the site, one day per /mytoday.json request. Calls done(entry, label): entry is
// shaped like fetchCalendar's (payload.days keyed MM-DD, payload.span days from yesterday),
// label replaces the menu name when something needs the user.
function isoDay(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }

function fetchMyToday(done) {
  var token = load('token', '');
  if (!token) return done(null, 'My today: link phone');
  var cache = load('mytoday', {});
  var day = new Date();
  day.setDate(day.getDate() - 1);
  var dates = [];
  for (var i = 0; i < MY_DAYS; i++) {
    dates.push(isoDay(day));
    day.setDate(day.getDate() + 1);
  }
  var got = {};
  var pending = dates.length;
  var unlinked = false;
  function finish() {
    if (unlinked) {
      save('token', '');
      try { localStorage.removeItem('mytoday'); } catch (e) {}
      return done(null, 'My today: link phone');
    }
    save('mytoday', got);  // only the window's days: older ones drop out
    var days = {};
    var span = 0;
    var fetched = Date.now();
    var subscribed = 0;
    for (var k = 0; k < dates.length && got[dates[k]]; k++, span++) {
      var g = got[dates[k]];
      days[dates[k].slice(5)] = g.events;
      if (g.fetched < fetched) fetched = g.fetched;
      if (g.calendars > subscribed) subscribed = g.calendars;
    }
    if (!span) return done(null);  // offline with nothing cached
    var entry = { fetched: fetched, payload: { name: 'My today', days: days, span: span } };
    done(entry, subscribed ? '' : 'My today: no calendars');
  }
  dates.forEach(function (iso) {
    var old = cache[iso];
    if (old && Date.now() - old.fetched < MY_AGE) {
      got[iso] = old;
      if (--pending === 0) finish();
      return;
    }
    var called = false;
    function end(value) {
      if (called) return;
      called = true;
      if (value) got[iso] = value;
      if (--pending === 0) finish();
    }
    var xhr = new XMLHttpRequest();
    xhr.open('GET', langUrl(SITE + '/mytoday.json?date=' + iso));
    langHeader(xhr);
    xhr.setRequestHeader('Authorization', 'Bearer ' + token);
    if (old && old.etag) xhr.setRequestHeader('If-None-Match', old.etag);
    xhr.timeout = 15000;
    xhr.onload = function () {
      try {
        if (xhr.status === 304 && old) {
          old.fetched = Date.now();
          return end(old);
        }
        if (xhr.status === 401) {  // unlinked on the website
          unlinked = true;
          return end(null);
        }
        if (xhr.status === 200) {
          var p = JSON.parse(xhr.responseText);
          var events = (p.events || []).slice(0, 24).map(function (e) {
            // the site already kept only this year's floating events, so no `y` here
            return { n: e.name || '', e: e.emoji || '', s: e.scope || '', d: clip(e.description || '', 120) };
          });
          return end({ etag: xhr.getResponseHeader('ETag'), fetched: Date.now(), calendars: (p.calendars || []).length, events: events });
        }
      } catch (e) {}
      end(old);  // an error (server down): keep what we have
    };
    xhr.onerror = xhr.ontimeout = function () { end(old); };
    xhr.send();
  });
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
  var span = payload.span || 30;  // My today only holds the days it fetched
  for (var n = 0; n < span; n++) {
    var m = day.getMonth() + 1, d = day.getDate();
    if (prev && prev.m === 2 && prev.d === 28 && m === 3 && d === 1) {
      blocks.push([0]);  // Feb 29 does not exist this year
      size += 3;
    }
    var key = pad2(m) + '-' + pad2(d);
    // Descriptions are long: only today's and tomorrow's fit in 4 KB next to two weeks of names.
    // A busy day (My today merges many calendars) must not crowd out the rest: yesterday gets
    // at most half the room and today whatever is left, so today is always there. Today and
    // tomorrow keep their descriptions only when all their events still fit with them and
    // leave some room (a tenth after today, half after tomorrow) for the days after them.
    var events = (payload.days || {})[key] || [];
    var room = budget - size - 2;
    var max = n === 0 ? Math.floor(cap / 2) : n === 1 ? room : 0;
    var b = block(events, day.getFullYear(), false, max);
    if (n === 1 || n === 2) {
      var withDesc = block(events, day.getFullYear(), true, max);
      if (withDesc[0] === b[0] && withDesc.length <= room * (n === 1 ? 0.9 : 0.5)) b = withDesc;
    }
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
  checkLanguage();
  queue = [];
  var chosen = load('cals', []).slice(0, 5);
  var budget = Math.floor(STORAGE / Math.max(chosen.length, 1)) - 6;
  var pending = chosen.length;
  var results = [];
  var labels = [];
  function finish() {
    if (mine !== generation) return;  // superseded by a newer sync
    var list = chosen.map(function (c, k) {
      var r = results[k];
      return { id: c.id, name: labels[k] || (r && r.payload && r.payload.name) || c.name, synced: r ? Math.floor(r.fetched / 1000) : 0 };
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
    (c.id === MY_TODAY ? fetchMyToday : fetchCalendar.bind(null, c.id))(function (entry, label) {
      if (called) return;
      called = true;
      results[i] = entry;
      labels[i] = label || '';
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
    // My today is per account: drop its days when it is unticked or the phone is (re)linked
    if (!keep[MY_TODAY] || (m.token || '') !== load('token', '')) {
      try { localStorage.removeItem('mytoday'); } catch (err) {}
    }
    save('cals', next);
    save('token', m.token || '');
    save('lang', typeof m.lang === 'string' && /^[A-Za-z-]{0,12}$/.test(m.lang) ? m.lang : '');
    sync();
  }
  e.respond({ cals: load('cals', []), token: load('token', ''), lang: load('lang', ''), watchLang: watchLanguage(), ok: true });
});
