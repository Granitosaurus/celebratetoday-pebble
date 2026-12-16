#pragma once
#include <pebble.h>

// One day of a calendar. Formats are described in tools/pack.py.
#define DAY_MAX_EVENTS 24
#define MAX_CUSTOM 5
#define NAME_LEN 24

typedef struct {
  const char *name;
  const char *emoji;  // "" when the event has none
  const char *scope;
  const char *desc;
} Event;

typedef struct {
  uint8_t count;
  Event events[DAY_MAX_EVENTS];
  uint8_t *buf;  // owned (bundled calendar); the window's events point into its own buffer
} Day;

// What the phone last told us about the calendars chosen in settings.
typedef struct {
  uint8_t n;
  struct {
    uint32_t id;
    uint32_t synced;  // unix time of the last sync, 0 = never
    char name[NAME_LEN];
  } cal[MAX_CUSTOM];
} CalendarList;

// Source 0 is the Official calendar bundled in the app (needs no phone); 1..n are the
// chosen calendars, held as a ~2 week window in persistent storage.
bool calendar_load(Day *day, int source, int month, int mday, int year);
void day_free(Day *day);

// Window storage. The phone sends blobs in chunks: slot 0 is the CalendarList, slot i the
// window of custom calendar i.
void window_store_chunk(int slot, int offset, int total, const uint8_t *data, int len);
void window_cache_drop(void);
void calendar_list_load(CalendarList *list);
bool window_has(int slot);
