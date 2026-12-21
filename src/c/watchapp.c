#include <pebble.h>
#include "calendar.h"

#define KEY_LAST_SOURCE 3  // a SRC_* value (key 2 held a menu row before v2.1)

static Window *s_menu_window, *s_day_window;
static MenuLayer *s_menu;
static TextLayer *s_date_layer, *s_emoji_layer, *s_name_layer, *s_counter_layer;

static CalendarList s_list;
static int s_rows[1 + BUNDLED + MAX_CUSTOM];  // menu rows: All, then every followed calendar
static int s_nrows;
static int s_source = SRC_ALL;
static int s_offset = 0;      // days from today
static int s_index = 0;       // event within the day
static bool s_show_desc = false;
static bool s_has_emoji = true;
static Day s_day;
static bool s_missing;        // the chosen calendars have nothing on the watch for the shown day
static bool s_pending;        // ... and the phone was asked for it
static int s_requested;       // date last asked of the phone (yyyymmdd)
static time_t s_requested_at;
static AppTimer *s_retry;

static char s_date_buf[32], s_counter_buf[48], s_row_buf[1 + BUNDLED + MAX_CUSTOM][32];

static void render(void);

static bool followed(int b) { return s_list.bundled & (1 << b); }

static void build_rows(void) {
  s_nrows = 0;
  s_rows[s_nrows++] = SRC_ALL;
  for (int b = 0; b < BUNDLED; b++) {
    if (followed(b)) s_rows[s_nrows++] = SRC_BUNDLED(b);
  }
  for (int i = 1; i <= s_list.n; i++) s_rows[s_nrows++] = SRC_CUSTOM(i);
}

static int row_of(int source) {
  for (int i = 0; i < s_nrows; i++) {
    if (s_rows[i] == source) return i;
  }
  return -1;
}

static const char *source_name(int source) {
  if (SRC_IS_BUNDLED(source)) return BUNDLED_NAMES[source - 1];
  if (SRC_IS_CUSTOM(source) && source - 10 <= s_list.n) return s_list.cal[source - 11].name;
  return "All";
}

// ------------------------------------------------------------------------ live days

static void retry(void *ctx) {
  s_retry = NULL;
  render();
}

// Past the offline window, the phone sends the days from that date on. True while an
// answer is awaited.
static bool request_day(int y, int m, int d) {
  if (s_list.n == 0 || !connection_service_peek_pebble_app_connection()) return false;
  int key = y * 10000 + m * 100 + d;
  if (key == s_requested && time(NULL) - s_requested_at < 8) return true;
  DictionaryIterator *it;
  if (app_message_outbox_begin(&it) != APP_MSG_OK) {  // busy: try again shortly
    if (!s_retry) s_retry = app_timer_register(500, retry, NULL);
    return true;
  }
  dict_write_int32(it, MESSAGE_KEY_REQUEST, key);
  if (app_message_outbox_send() != APP_MSG_OK) return false;
  s_requested = key;
  s_requested_at = time(NULL);
  if (s_retry) app_timer_cancel(s_retry);
  s_retry = app_timer_register(9000, retry, NULL);  // no answer: ask again
  return true;
}

static bool add_custom(int source, int m, int d, int y) {
  bool known = custom_add(&s_day, source, m, d, y);
  // a calendar the phone could not fetch sits in the window as empty days: not "nothing"
  if (known && SRC_IS_CUSTOM(source) && s_list.cal[source - 11].synced == 0) known = false;
  if (!known) {
    s_missing = true;
    s_pending = request_day(y, m, d);
  }
  return known;
}

// Loads the shown day. "All" reads International Days, Astronomy, the chosen calendars, and
// Emoji of the Day last (it has a few every day and would push the rest back).
static bool load_day(struct tm *tm) {
  int m = tm->tm_mon + 1, d = tm->tm_mday, y = tm->tm_year + 1900;
  s_missing = s_pending = false;
  if (SRC_IS_BUNDLED(s_source)) return calendar_add(&s_day, s_source, m, d, y);
  if (SRC_IS_CUSTOM(s_source)) return add_custom(s_source, m, d, y);
  bool known = s_list.n == 0 && !(s_list.bundled & ((1 << BUNDLED) - 1));  // follows nothing
  for (int b = 0; b < BUNDLED - 1; b++) {
    if (followed(b) && calendar_add(&s_day, SRC_BUNDLED(b), m, d, y)) known = true;
  }
  if (s_list.n && add_custom(SRC_ALL, m, d, y)) known = true;
  if (followed(BUNDLED - 1) && calendar_add(&s_day, SRC_BUNDLED(BUNDLED - 1), m, d, y)) known = true;
  return known;
}

// ------------------------------------------------------------------------ day view

static void render(void) {
  if (!s_day_window || !window_stack_contains_window(s_day_window)) return;
  time_t now = time(NULL);
  struct tm shown = *localtime(&now);
  shown.tm_mday += s_offset;  // calendar days, so a daylight saving change cannot skip or repeat one
  shown.tm_isdst = -1;
  time_t t = mktime(&shown);
  struct tm *tm = localtime(&t);
  strftime(s_date_buf, sizeof(s_date_buf), "%B %e", tm);
  text_layer_set_text(s_date_layer, s_date_buf);

  day_free(&s_day);
  bool known = load_day(tm);
  if (s_missing && !s_pending && s_day.count) {  // the built-in calendars only, the rest need the phone
    size_t n = strlen(s_date_buf);
    snprintf(s_date_buf + n, sizeof(s_date_buf) - n, " (phone)");
  }
  if (s_index >= s_day.count) s_index = 0;
  text_layer_set_text(s_emoji_layer, "");
  text_layer_set_text(s_counter_layer, "");

  if (!known || (s_day.count == 0 && s_missing)) {
    text_layer_set_text(s_name_layer, s_pending ? "Loading..."
                                      : known ? "Nothing offline. Your other calendars need your phone for this day."
                                              : "Not on the watch for this day.\nOpen the app near your phone.");
    return;
  }
  if (s_day.count == 0) {
    text_layer_set_text(s_name_layer, "Nothing to celebrate");
    return;
  }
  const Event *e = &s_day.events[s_index];
  if (s_has_emoji) text_layer_set_text(s_emoji_layer, e->emoji);
  const char *text = e->name;
  if (s_show_desc) {
    int m = tm->tm_mon + 1, d = tm->tm_mday, y = tm->tm_year + 1900;
    if (e->desc[0]) text = e->desc;
    // the offline window may have left it out: the phone's answer for the day has it
    else if (SRC_IS_BUNDLED(e->source) || live_covers(m, d, y)) text = "No description";
    else text = request_day(y, m, d) ? "Loading..." : "The description needs your phone";
  }
  text_layer_set_text(s_name_layer, text);
  text_layer_set_font(s_name_layer, fonts_get_system_font(s_show_desc ? FONT_KEY_GOTHIC_18 : FONT_KEY_GOTHIC_24_BOLD));
  if (s_source == SRC_ALL) {
    snprintf(s_counter_buf, sizeof(s_counter_buf), "%d of %d · %s", s_index + 1, s_day.count, source_name(e->source));
  } else {
    snprintf(s_counter_buf, sizeof(s_counter_buf), "%d of %d", s_index + 1, s_day.count);
  }
  text_layer_set_text(s_counter_layer, s_counter_buf);
}

static void select_click(ClickRecognizerRef r, void *c) {
  s_show_desc = false;
  if (s_day.count > 1) s_index = (s_index + 1) % s_day.count;
  render();
}
static void select_long(ClickRecognizerRef r, void *c) { s_show_desc = !s_show_desc; render(); }
static void up_click(ClickRecognizerRef r, void *c) { s_offset--; s_index = 0; s_show_desc = false; render(); }
static void down_click(ClickRecognizerRef r, void *c) { s_offset++; s_index = 0; s_show_desc = false; render(); }

static void day_click_config(void *context) {
  window_single_click_subscribe(BUTTON_ID_SELECT, select_click);
  window_long_click_subscribe(BUTTON_ID_SELECT, 500, select_long, NULL);
  window_single_repeating_click_subscribe(BUTTON_ID_UP, 150, up_click);
  window_single_repeating_click_subscribe(BUTTON_ID_DOWN, 150, down_click);
}

static TextLayer *add_text(Layer *root, GRect frame, GFont font, GColor color) {
  TextLayer *l = text_layer_create(frame);
  text_layer_set_background_color(l, GColorClear);
  text_layer_set_text_color(l, color);
  text_layer_set_text_alignment(l, GTextAlignmentCenter);
  text_layer_set_font(l, font);
  layer_add_child(root, text_layer_get_layer(l));
  return l;
}

static void day_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  GRect b = layer_get_bounds(root);
  int16_t w = b.size.w, h = b.size.h;
  s_date_layer = add_text(root, GRect(0, 6, w, 22), fonts_get_system_font(FONT_KEY_GOTHIC_18), GColorLightGray);
  int16_t top = h > 200 ? 78 : 66;  // smaller screens give the emoji less room
  int16_t inset = PBL_IF_ROUND_ELSE(14, 6);
  s_emoji_layer = add_text(root, GRect(0, 28, w, top - 30), fonts_get_system_font(FONT_KEY_GOTHIC_28_BOLD), GColorWhite);
  int16_t foot = PBL_IF_ROUND_ELSE(46, 22);  // the bottom line ("2 of 6 · Astronomy") clears the round bezel
  s_name_layer = add_text(root, GRect(inset, top, w - 2 * inset, h - top - foot), fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD), GColorWhite);
  text_layer_set_overflow_mode(s_name_layer, GTextOverflowModeWordWrap);
  s_counter_layer = add_text(root, GRect(0, h - foot + 2, w, 18), fonts_get_system_font(FONT_KEY_GOTHIC_14), GColorDarkGray);
}

static void day_appear(Window *window) { render(); }

static void day_unload(Window *window) {
  day_free(&s_day);
  window_cache_drop();
  if (s_retry) app_timer_cancel(s_retry);
  s_retry = NULL;
  text_layer_destroy(s_date_layer);
  text_layer_destroy(s_emoji_layer);
  text_layer_destroy(s_name_layer);
  text_layer_destroy(s_counter_layer);
  window_destroy(s_day_window);
  s_day_window = NULL;
}

static void open_day(int source) {
  s_source = source;
  s_offset = 0;
  s_index = 0;
  s_show_desc = false;
  persist_write_int(KEY_LAST_SOURCE, source);
  s_day_window = window_create();
  window_set_background_color(s_day_window, GColorBlack);
  window_set_click_config_provider(s_day_window, day_click_config);
  window_set_window_handlers(s_day_window, (WindowHandlers){.load = day_load, .appear = day_appear, .unload = day_unload});
  window_stack_push(s_day_window, true);
}

// ----------------------------------------------------------------------- calendar menu

static uint16_t menu_rows(MenuLayer *m, uint16_t section, void *ctx) { return s_nrows; }

static void menu_draw_row(GContext *g, const Layer *cell, MenuIndex *idx, void *ctx) {
  int i = idx->row, src = s_rows[i];
  const char *sub;
  if (src == SRC_ALL) {
    sub = "Every calendar you follow";
  } else if (SRC_IS_BUNDLED(src)) {
    sub = "Works without your phone";
  } else if (s_list.cal[src - 11].synced == 0) {
    sub = "Needs your phone";
  } else {
    time_t t = s_list.cal[src - 11].synced;
    char d[16];
    strftime(d, sizeof(d), "%b %e", localtime(&t));
    snprintf(s_row_buf[i], sizeof(s_row_buf[i]), "Synced %s", d);
    sub = s_row_buf[i];
  }
  menu_cell_basic_draw(g, cell, source_name(src), sub, NULL);
}

static void menu_select(MenuLayer *m, MenuIndex *idx, void *ctx) { open_day(s_rows[idx->row]); }

static void menu_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  s_menu = menu_layer_create(layer_get_bounds(root));
  menu_layer_set_callbacks(s_menu, NULL, (MenuLayerCallbacks){.get_num_rows = menu_rows, .draw_row = menu_draw_row, .select_click = menu_select});
  menu_layer_set_click_config_onto_window(s_menu, window);
  menu_layer_set_normal_colors(s_menu, GColorBlack, GColorWhite);
  menu_layer_set_highlight_colors(s_menu, GColorWhite, GColorBlack);
  int row = row_of(s_source);
  menu_layer_set_selected_index(s_menu, (MenuIndex){0, row < 0 ? 0 : row}, MenuRowAlignCenter, false);
  layer_add_child(root, menu_layer_get_layer(s_menu));
}

static void menu_unload(Window *window) { menu_layer_destroy(s_menu); }

// ------------------------------------------------------------------------ phone messages

static void inbox_received(DictionaryIterator *iter, void *context) {
  Tuple *slot = dict_find(iter, MESSAGE_KEY_SLOT);
  Tuple *off = dict_find(iter, MESSAGE_KEY_OFFSET);
  Tuple *total = dict_find(iter, MESSAGE_KEY_TOTAL);
  Tuple *data = dict_find(iter, MESSAGE_KEY_DATA);
  if (!slot || !off || !total || !data) return;
  int s = slot->value->int32;
  if (!blob_store_chunk(s, off->value->int32, total->value->int32, data->value->data, data->length)) return;
  if (s == SLOT_LIST) {
    calendar_list_load(&s_list);
    build_rows();
    if (s_menu_window && s_menu) menu_layer_reload_data(s_menu);
  }
  render();
}

static void app_connection(bool connected) {
  if (connected) render();  // fetch what the watch was missing
}

// ------------------------------------------------------------------------------- main

int main(void) {
  WatchInfoVersion v = watch_info_get_firmware_version();
  APP_LOG(APP_LOG_LEVEL_INFO, "firmware %d.%d.%d", v.major, v.minor, v.patch);
  s_has_emoji = v.major > 4 || (v.major == 4 && v.minor >= 33);  // earlier firmware draws a box

  storage_migrate();
  calendar_list_load(&s_list);
  build_rows();
  app_message_register_inbox_received(inbox_received);
  app_message_open(512, 64);
  connection_service_subscribe((ConnectionHandlers){.pebble_app_connection_handler = app_connection});

  // Open on the last view (All the first time), with the calendar menu one Back away.
  persist_delete(2);  // the pre-v2.1 menu row
  int last = persist_exists(KEY_LAST_SOURCE) ? persist_read_int(KEY_LAST_SOURCE) : SRC_ALL;
  if (row_of(last) < 0) last = SRC_ALL;
  s_source = last;
  s_menu_window = window_create();
  window_set_window_handlers(s_menu_window, (WindowHandlers){.load = menu_load, .unload = menu_unload});
  window_stack_push(s_menu_window, false);
  open_day(last);
  app_event_loop();
  window_destroy(s_menu_window);
}
