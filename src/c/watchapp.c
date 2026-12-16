#include <pebble.h>
#include "calendar.h"

#define KEY_LAST_SOURCE 2

static Window *s_menu_window, *s_day_window;
static MenuLayer *s_menu;
static TextLayer *s_date_layer, *s_emoji_layer, *s_name_layer, *s_counter_layer;

static CalendarList s_list;
static int s_source = 0;      // 0 = Official (bundled), 1..n = custom calendars
static int s_offset = 0;      // days from today
static int s_index = 0;       // event within the day
static bool s_show_desc = false;
static bool s_has_emoji = true;
static Day s_day;

static char s_date_buf[32], s_counter_buf[40], s_row_buf[MAX_CUSTOM + 1][32];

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
  bool known = calendar_load(&s_day, s_source, tm->tm_mon + 1, tm->tm_mday, tm->tm_year + 1900);
  if (s_index >= s_day.count) s_index = 0;
  text_layer_set_text(s_emoji_layer, "");
  text_layer_set_text(s_counter_layer, "");

  if (!known) {
    text_layer_set_text(s_name_layer, "Not on the watch yet.\nOpen the app near your phone.");
    return;
  }
  if (s_day.count == 0) {
    text_layer_set_text(s_name_layer, "Nothing to celebrate");
    return;
  }
  const Event *e = &s_day.events[s_index];
  if (s_has_emoji) text_layer_set_text(s_emoji_layer, e->emoji);
  text_layer_set_text(s_name_layer, !s_show_desc ? e->name : e->desc[0] ? e->desc : s_source == 0 ? "No description" : "No description stored for this day");
  text_layer_set_font(s_name_layer, fonts_get_system_font(s_show_desc ? FONT_KEY_GOTHIC_18 : FONT_KEY_GOTHIC_24_BOLD));
  snprintf(s_counter_buf, sizeof(s_counter_buf), "%d of %d", s_index + 1, s_day.count);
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
  s_name_layer = add_text(root, GRect(inset, top, w - 2 * inset, h - top - 22), fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD), GColorWhite);
  text_layer_set_overflow_mode(s_name_layer, GTextOverflowModeWordWrap);
  s_counter_layer = add_text(root, GRect(0, h - 20, w, 18), fonts_get_system_font(FONT_KEY_GOTHIC_14), GColorDarkGray);
}

static void day_appear(Window *window) { render(); }

static void day_unload(Window *window) {
  day_free(&s_day);
  window_cache_drop();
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

static uint16_t menu_rows(MenuLayer *m, uint16_t section, void *ctx) { return 1 + s_list.n; }

static void menu_draw_row(GContext *g, const Layer *cell, MenuIndex *idx, void *ctx) {
  int i = idx->row;
  const char *sub;
  if (i == 0) {
    sub = "Works without your phone";
  } else if (!window_has(i) || s_list.cal[i - 1].synced == 0) {
    sub = "Needs your phone";
  } else {
    time_t t = s_list.cal[i - 1].synced;
    char d[16];
    strftime(d, sizeof(d), "%b %e", localtime(&t));
    snprintf(s_row_buf[i], sizeof(s_row_buf[i]), "Synced %s", d);
    sub = s_row_buf[i];
  }
  menu_cell_basic_draw(g, cell, i == 0 ? "Official" : s_list.cal[i - 1].name, sub, NULL);
}

static void menu_select(MenuLayer *m, MenuIndex *idx, void *ctx) { open_day(idx->row); }

static void menu_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  s_menu = menu_layer_create(layer_get_bounds(root));
  menu_layer_set_callbacks(s_menu, NULL, (MenuLayerCallbacks){.get_num_rows = menu_rows, .draw_row = menu_draw_row, .select_click = menu_select});
  menu_layer_set_click_config_onto_window(s_menu, window);
  menu_layer_set_normal_colors(s_menu, GColorBlack, GColorWhite);
  menu_layer_set_highlight_colors(s_menu, GColorWhite, GColorBlack);
  int last = persist_exists(KEY_LAST_SOURCE) ? persist_read_int(KEY_LAST_SOURCE) : 0;
  if (last > s_list.n) last = 0;
  menu_layer_set_selected_index(s_menu, (MenuIndex){0, last}, MenuRowAlignCenter, false);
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
  window_store_chunk(slot->value->int32, off->value->int32, total->value->int32, data->value->data, data->length);
  calendar_list_load(&s_list);
  if (s_menu_window && s_menu) menu_layer_reload_data(s_menu);
  render();
}

// ------------------------------------------------------------------------------- main

int main(void) {
  WatchInfoVersion v = watch_info_get_firmware_version();
  APP_LOG(APP_LOG_LEVEL_INFO, "firmware %d.%d.%d", v.major, v.minor, v.patch);
  s_has_emoji = v.major > 4 || (v.major == 4 && v.minor >= 33);  // earlier firmware draws a box

  calendar_list_load(&s_list);
  app_message_register_inbox_received(inbox_received);
  app_message_open(512, 16);

  if (s_list.n == 0) {
    open_day(0);  // only the Official calendar: straight to the days
  } else {
    s_menu_window = window_create();
    window_set_window_handlers(s_menu_window, (WindowHandlers){.load = menu_load, .unload = menu_unload});
    window_stack_push(s_menu_window, true);
  }
  app_event_loop();
  if (s_menu_window) window_destroy(s_menu_window);
}
