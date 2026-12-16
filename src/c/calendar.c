#include "calendar.h"

#define HEADER 4
#define DAYS 366
#define CHUNK 240
#define MAX_CHUNKS 16
#define SLOT_KEY(slot, chunk) (100 + (slot) * MAX_CHUNKS + (chunk))
#define META_KEY(slot) (300 + (slot))  // total bytes the phone announced for the slot

static const uint8_t MONTH_DAYS[12] = {31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};

static int day_of_year(int month, int mday) {
  int n = 0;
  for (int i = 0; i < month - 1; i++) n += MONTH_DAYS[i];
  return n + mday - 1;
}

void day_free(Day *day) {
  free(day->buf);
  day->buf = NULL;
  day->count = 0;
}

// One block: u8 count, then u16 year + 4 NUL-terminated strings per event.
static void parse(Day *day, uint8_t *buf, size_t size, int year) {
  day->count = 0;
  if (size < 1) return;
  uint8_t n = buf[0];
  size_t p = 1;
  for (uint8_t i = 0; i < n && p + 2 < size; i++) {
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
    if (day->count < DAY_MAX_EVENTS) {
      day->events[day->count++] = (Event){.name = s[0], .emoji = s[1], .scope = s[2], .desc = s[3]};
    }
  }
}

static bool load_bundled(Day *day, int month, int mday, int year) {
  ResHandle h = resource_get_handle(RESOURCE_ID_OFFICIAL);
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
  day->buf = buf;
  parse(day, buf, size, year);
  return true;
}

// ---------------------------------------------------------------- persisted windows

static uint8_t *s_win;     // cached blob of s_win_slot
static int s_win_slot = -1;
static int s_win_len;

void window_cache_drop(void) {
  free(s_win);
  s_win = NULL;
  s_win_slot = -1;
}

bool window_has(int slot) { return persist_exists(SLOT_KEY(slot, 0)); }

static bool window_open(int slot) {
  if (s_win_slot == slot && s_win) return true;
  window_cache_drop();
  if (!window_has(slot) || !persist_exists(META_KEY(slot))) return false;
  uint8_t *buf = malloc(CHUNK * MAX_CHUNKS);
  if (!buf) return false;
  int len = 0;
  for (int c = 0; c < MAX_CHUNKS && persist_exists(SLOT_KEY(slot, c)); c++) {
    len += persist_read_data(SLOT_KEY(slot, c), buf + len, CHUNK);
  }
  // a transfer that stopped half way must not look like a window with quiet days
  if (len != persist_read_int(META_KEY(slot))) {
    free(buf);
    return false;
  }
  s_win = buf;
  s_win_slot = slot;
  s_win_len = len;
  return true;
}

void window_store_chunk(int slot, int offset, int total, const uint8_t *data, int len) {
  if (slot < 0 || slot > MAX_CUSTOM || offset < 0 || offset % CHUNK != 0 || len < 0 || len > CHUNK) return;
  if (offset == 0) {  // a new transfer replaces the old window
    for (int c = 0; c < MAX_CHUNKS; c++) persist_delete(SLOT_KEY(slot, c));
    persist_delete(META_KEY(slot));
    if (total > 0 && total <= CHUNK * MAX_CHUNKS) persist_write_int(META_KEY(slot), total);
  }
  int c = offset / CHUNK;
  if (total > 0 && c < MAX_CHUNKS && len > 0) persist_write_data(SLOT_KEY(slot, c), data, len);
  if (s_win_slot == slot) window_cache_drop();
}

void calendar_list_load(CalendarList *list) {
  memset(list, 0, sizeof(*list));
  uint8_t buf[1 + MAX_CUSTOM * (8 + NAME_LEN)];
  if (!persist_exists(SLOT_KEY(0, 0))) return;
  int len = persist_read_data(SLOT_KEY(0, 0), buf, sizeof(buf));
  if (len < 1) return;
  int n = buf[0] > MAX_CUSTOM ? MAX_CUSTOM : buf[0];
  for (int i = 0; i < n && 1 + (i + 1) * (8 + NAME_LEN) <= len; i++) {
    const uint8_t *e = buf + 1 + i * (8 + NAME_LEN);
    memcpy(&list->cal[i].id, e, 4);
    memcpy(&list->cal[i].synced, e + 4, 4);
    memcpy(list->cal[i].name, e + 8, NAME_LEN);
    list->cal[i].name[NAME_LEN - 1] = 0;
    list->n = i + 1;
  }
}

// Window blob: u8 start month, u8 start day, u8 ndays, u8 0, u16 offset[ndays + 1], blocks.
static bool load_window(Day *day, int slot, int month, int mday, int year) {
  if (!window_open(slot) || s_win_len < HEADER) return false;
  int sm = s_win[0], sd = s_win[1], ndays = s_win[2];
  if (sm < 1 || sm > 12 || sd < 1 || sd > MONTH_DAYS[sm - 1]) return false;
  int idx = ((day_of_year(month, mday) - day_of_year(sm, sd)) % DAYS + DAYS) % DAYS;
  if (idx >= ndays || s_win_len < HEADER + 2 * (ndays + 1)) return false;
  const uint8_t *o = s_win + HEADER + 2 * idx;
  int from = o[0] | (o[1] << 8), to = o[2] | (o[3] << 8);
  if (from > to || to > s_win_len) return false;  // damaged: say "not on the watch", not "no events"
  if (from == to) return true;                    // inside the window, no events
  parse(day, s_win + from, to - from, year);
  return true;
}

bool calendar_load(Day *day, int source, int month, int mday, int year) {
  day->buf = NULL;
  day->count = 0;
  return source == 0 ? load_bundled(day, month, mday, year) : load_window(day, source, month, mday, year);
}
