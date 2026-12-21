#pragma once
#include <pebble.h>

// One day of a calendar. Formats are described in tools/pack.py and src/pkjs/index.js.
#define DAY_MAX_EVENTS 64  // a day of the "All" view: every followed calendar together
#define MAX_CUSTOM 20      // calendars chosen in settings (the phone holds the limit too)
#define NAME_LEN 24
#define BUNDLED 3          // calendars packed into the app: work without the phone
#define MAX_BUFS 4         // a day reads at most the bundled calendars + one custom block

// A source is what the day view shows: SRC_ALL merges every followed calendar.
// Values are persisted (last opened view), so do not renumber them.
#define SRC_ALL 0
#define SRC_BUNDLED(b) (1 + (b))        // b = 0 .. BUNDLED-1
#define SRC_CUSTOM(k) (10 + (k))        // k = 1 .. MAX_CUSTOM, the order chosen in settings
#define SRC_IS_BUNDLED(s) ((s) >= 1 && (s) <= BUNDLED)
#define SRC_IS_CUSTOM(s) ((s) > 10 && (s) <= 10 + MAX_CUSTOM)

// Blob slots the phone sends: the list and the offline window are persisted, the live
// days (fetched on demand when the phone is near) only live in RAM.
#define SLOT_LIST 0
#define SLOT_WINDOW 1
#define SLOT_LIVE 255

extern const char *const BUNDLED_NAMES[BUNDLED];

typedef struct {
  const char *name;
  const char *emoji;  // "" when the event has none
  const char *scope;
  const char *desc;
  uint8_t source;
} Event;

typedef struct {
  uint8_t count;
  Event events[DAY_MAX_EVENTS];
  uint8_t nbufs;
  uint8_t *bufs[MAX_BUFS];  // owned; events point into them
} Day;

// What the phone last told us: the chosen calendars, and which bundled ones are followed.
typedef struct {
  uint8_t n;
  uint8_t bundled;  // bit b = bundled calendar b is followed (all of them until told otherwise)
  struct {
    uint32_t synced;  // unix time of the phone's copy, 0 = it could not fetch it
    char name[NAME_LEN];
  } cal[MAX_CUSTOM];
} CalendarList;

// Appends a bundled calendar's events for that date.
bool calendar_add(Day *day, int source, int month, int mday, int year);
// Appends the chosen calendars' events for that date: one of them (SRC_CUSTOM(k)) or all
// (SRC_ALL). False when the watch has nothing for that date: past the offline window and
// not fetched live.
bool custom_add(Day *day, int source, int month, int mday, int year);
void day_free(Day *day);
// True when the phone's live answer (with descriptions) has that date.
bool live_covers(int month, int mday, int year);

// Stores a chunk of a blob from the phone. True when it completed the blob.
bool blob_store_chunk(int slot, int offset, int total, const uint8_t *data, int len);
void window_cache_drop(void);
void calendar_list_load(CalendarList *list);
void storage_migrate(void);
