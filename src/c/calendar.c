#include "calendar.h"

#define HEADER 4
#define DAYS 366
#define CHUNK 240
#define MAX_CHUNKS 16
#define LIVE_MAX 8192  // bytes of live days the phone may send (RAM only)
#define BLOB_KEY(slot, chunk) (1000 + (slot) * 32 + (chunk))
#define META_KEY(slot) (1100 + (slot))  // total bytes the phone announced for the slot

const char *const BUNDLED_NAMES[BUNDLED] = {"International Days", "Astronomy", "Emoji of the Day"};
static const uint32_t BUNDLED_RES[BUNDLED] = {RESOURCE_ID_INTERNATIONAL, RESOURCE_ID_ASTRONOMY, RESOURCE_ID_EMOJI};

static const uint8_t MONTH_DAYS[12] = {31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};

static int day_of_year(int month, int mday) {
  int n = 0;
  for (int i = 0; i < month - 1; i++) n += MONTH_DAYS[i];
  return n + mday - 1;
}

void day_free(Day *day) {
  for (int i = 0; i < day->nbufs; i++) free(day->bufs[i]);
  day->nbufs = 0;
  day->count = 0;
}

static bool keep(Day *day, uint8_t *buf) {
  if (day->nbufs >= MAX_BUFS) {
    free(buf);
    return false;
  }
  day->bufs[day->nbufs++] = buf;
  return true;
}

// One block: u8 count, then per event [u8 calendar, if tagged] u16 year + 4 NUL-terminated
// strings. Bundled blocks are untagged (source is the bundled calendar); the phone's blocks
// are tagged with the chosen calendar's index, and `want` keeps one of them (or SRC_ALL).
static void parse(Day *day, uint8_t *buf, size_t size, int year, int source, bool tagged, int want) {
  if (size < 1) return;
  uint8_t n = buf[0];
  size_t p = 1;
  for (uint8_t i = 0; i < n && p + 2 + tagged < size; i++) {
    int src = source;
    if (tagged) src = SRC_CUSTOM(buf[p++] + 1);
    uint16_t y = buf[p] | (buf[p + 1] << 8);
    p += 2;
    const char *s[4];
    for (int k = 0; k < 4; k++) {
      s[k] = (const char *)buf + p;
      while (p < size && buf[p]) p++;
      p++;
    }
    if (p > size) break;
    if (y && y != year) continue;
    if (want != SRC_ALL && src != want) continue;
    if (day->count < DAY_MAX_EVENTS) {
      day->events[day->count++] = (Event){.name = s[0], .emoji = s[1], .scope = s[2], .desc = s[3], .source = src};
    }
  }
}

static bool load_bundled(Day *day, int b, int month, int mday, int year) {
  ResHandle h = resource_get_handle(BUNDLED_RES[b]);
  uint32_t off[2];
  if (resource_load_byte_range(h, HEADER + 4 * day_of_year(month, mday), (uint8_t *)off, 8) != 8) return false;
  uint32_t size = off[1] - off[0];
  if (size == 0 || size > 4096) return true;  // a day without events
  uint8_t *buf = malloc(size + 1);
  if (!buf) return false;
  if (resource_load_byte_range(h, off[0], buf, size) != size) {
    free(buf);
    return false;
  }
  buf[size] = 0;
  if (keep(day, buf)) parse(day, buf, size, year, SRC_BUNDLED(b), false, SRC_ALL);
  return true;
}

bool calendar_add(Day *day, int source, int month, int mday, int year) {
  return SRC_IS_BUNDLED(source) && load_bundled(day, source - 1, month, mday, year);
}

// ---------------------------------------------------------------- blobs from the phone

// Persisted blobs (list, offline window) are split over keys: a value holds 256 bytes at
// most, and the whole app gets 4 KB.
static int blob_read(int slot, uint8_t *buf, int max) {
  if (!persist_exists(META_KEY(slot))) return -1;
  int total = persist_read_int(META_KEY(slot));
  if (total < 0 || total > max) return -1;
  int len = 0;
  for (int c = 0; c < MAX_CHUNKS && len < total && persist_exists(BLOB_KEY(slot, c)); c++) {
    len += persist_read_data(BLOB_KEY(slot, c), buf + len, total - len < CHUNK ? total - len : CHUNK);
  }
  // a transfer that stopped half way must not look like a window with quiet days
  return len == total ? len : -1;
}

static uint8_t *s_win;  // the offline window, read once
static int s_win_len = -1;

static uint8_t *s_live;  // days the phone sent on request
static int s_live_len, s_live_got;

void window_cache_drop(void) {
  free(s_win);
  s_win = NULL;
  s_win_len = -1;
}

static bool window_open(void) {
  if (s_win) return true;
  uint8_t *buf = malloc(CHUNK * MAX_CHUNKS);
  if (!buf) return false;
  int len = blob_read(SLOT_WINDOW, buf, CHUNK * MAX_CHUNKS);
  if (len < HEADER) {
    free(buf);
    return false;
  }
  s_win = buf;
  s_win_len = len;
  return true;
}

bool blob_store_chunk(int slot, int offset, int total, const uint8_t *data, int len) {
  if (offset < 0 || offset % CHUNK != 0 || len < 0 || len > CHUNK || total < 0) return false;
  if (slot == SLOT_LIVE) {
    if (offset == 0) {  // a new answer replaces the old one
      free(s_live);
      s_live = total > 0 && total <= LIVE_MAX ? malloc(total) : NULL;
      s_live_len = s_live ? total : 0;
      s_live_got = 0;
    }
    if (!s_live || total != s_live_len || offset + len > total) return false;  // a chunk of an older answer
    memcpy(s_live + offset, data, len);
    s_live_got += len;
    return s_live_got == s_live_len;
  }
  if (slot != SLOT_LIST && slot != SLOT_WINDOW) return false;
  if (offset == 0) {  // a new transfer replaces the old blob
    for (int c = 0; c < MAX_CHUNKS; c++) persist_delete(BLOB_KEY(slot, c));
    persist_delete(META_KEY(slot));
    if (total > 0 && total <= CHUNK * MAX_CHUNKS) persist_write_int(META_KEY(slot), total);
  }
  int c = offset / CHUNK;
  if (total > 0 && c < MAX_CHUNKS && len > 0) persist_write_data(BLOB_KEY(slot, c), data, len);
  if (slot == SLOT_WINDOW) window_cache_drop();
  return offset + len >= total;
}

// List blob: u8 n, u8 followed bundled calendars, then per calendar u32 synced + name\0.
void calendar_list_load(CalendarList *list) {
  memset(list, 0, sizeof(*list));
  list->bundled = (1 << BUNDLED) - 1;
  uint8_t buf[2 + MAX_CUSTOM * (4 + NAME_LEN)];
  int len = blob_read(SLOT_LIST, buf, sizeof(buf));
  if (len < 2) return;
  list->bundled = buf[1];
  int p = 2;
  for (int i = 0; i < buf[0] && i < MAX_CUSTOM && p + 5 <= len; i++) {
    memcpy(&list->cal[i].synced, buf + p, 4);
    p += 4;
    int k = 0;
    while (p < len && buf[p]) {
      if (k < NAME_LEN - 1) list->cal[i].name[k++] = buf[p];
      p++;
    }
    p++;
    list->n = i + 1;
  }
}

// Window blob (offline window and live days alike): u8 start month, u8 start day, u8 ndays,
// u8 start year - 2000, u16 offset[ndays + 1], blocks. Days follow the 366-day table: in a
// year without Feb 29 an empty block stands in for it.
static bool lookup(const uint8_t *w, int len, int month, int mday, int year, int *from, int *to) {
  if (!w || len < HEADER) return false;
  int sm = w[0], sd = w[1], ndays = w[2], sy = 2000 + w[3];
  if (sm < 1 || sm > 12 || sd < 1 || sd > MONTH_DAYS[sm - 1]) return false;
  int idx = (year - sy) * DAYS + day_of_year(month, mday) - day_of_year(sm, sd);
  if (idx < 0 || idx >= ndays || len < HEADER + 2 * (ndays + 1)) return false;
  const uint8_t *o = w + HEADER + 2 * idx;
  *from = o[0] | (o[1] << 8);
  *to = o[2] | (o[3] << 8);
  return *from <= *to && *to <= len;  // damaged: say "not on the watch", not "no events"
}

static bool live_lookup(int month, int mday, int year, int *from, int *to) {
  return s_live && s_live_got == s_live_len && lookup(s_live, s_live_len, month, mday, year, from, to);
}

bool live_covers(int month, int mday, int year) {
  int from, to;
  return live_lookup(month, mday, year, &from, &to);
}

bool custom_add(Day *day, int source, int month, int mday, int year) {
  int from, to;
  const uint8_t *w;
  // Live days first: the phone sent them on request, with every description (the offline
  // window drops descriptions when they cost days), in the same event order.
  if (live_lookup(month, mday, year, &from, &to)) {
    w = s_live;
  } else if (window_open() && lookup(s_win, s_win_len, month, mday, year, &from, &to)) {
    w = s_win;
  } else {
    return false;
  }
  if (from == to) return true;  // known, no events
  // a copy: the live days can be replaced while the day is shown
  uint8_t *buf = malloc(to - from + 1);
  if (!buf) return false;
  memcpy(buf, w + from, to - from);
  buf[to - from] = 0;
  if (keep(day, buf)) parse(day, buf, to - from, year, SRC_ALL, true, source);
  return true;
}

// v2.0 kept one window per calendar under keys 100..195 and 300..305: free that space.
void storage_migrate(void) {
  if (!persist_exists(300) && !persist_exists(100)) return;
  for (int k = 100; k < 196; k++) persist_delete(k);
  for (int k = 300; k < 306; k++) persist_delete(k);
}
