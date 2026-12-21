# celebratetoday-pebble

![Celebrate Today for Pebble Time 2 and Pebble Round 2](store/banner.jpg)

The [celebratetoday.app](https://celebratetoday.app) watchapp for Pebble: today's events,
each with its key emoji, and the next days a button press away. Sister repo of
[Granitosaurus/celebratetoday](https://github.com/Granitosaurus/celebratetoday), the website.

<p align="center">
  <img src="screenshots/emery-all.png" width="200" alt="All view: today from every followed calendar, on Pebble Time 2">
  <img src="screenshots/emery-event.png" width="200" alt="Next event of the day">
  <img src="screenshots/emery-description.png" width="200" alt="Event description (hold Select)">
  <img src="screenshots/emery-menu.png" width="200" alt="Calendar menu (Back)">
</p>
<p align="center">
  <img src="screenshots/gabbro-all.png" width="200" alt="All view on Pebble Round 2">
  <img src="screenshots/gabbro-description.png" width="200" alt="Event description on Pebble Round 2">
  <img src="screenshots/gabbro-menu.png" width="200" alt="Calendar menu on Pebble Round 2">
</p>

- **Built-in calendars, offline.** International Days, Astronomy and Emoji of the Day are packed
  into the app (`resources/*.bin`), so the whole year works with no phone connected. Everyone
  follows all three until they turn one off in the app's settings.
- **More calendars.** Follow up to 20 listed, link-only or (with a linked account) private
  calendars in the app's settings. Each time the app starts with the phone connected, the phone
  refreshes them and leaves the next days of all of them on the watch for offline use (how many
  depends on how busy they are; settings shows it). Further ahead, the watch asks the phone, and
  a day it cannot get shows the built-in calendars with "(phone)" next to the date.
- **My today.** Link your account in the settings and tick My today: one list of everything
  in the calendars you subscribe to on [celebratetoday.app/mytoday](https://celebratetoday.app/mytoday),
  private ones included. It counts as one of the 20 and comes first among them in the menu.
- **All.** The app opens on today from every followed calendar together, each event labelled
  with its calendar. Back shows the calendar menu (All, then each followed calendar).
- **Language.** Day names and descriptions come translated where celebratetoday.app has
  them, otherwise in English. By default the phone sends the watch's language
  (`Accept-Language`), which the site ranks below the language saved on a linked account;
  a language picked in the settings goes in the URL (`lang=`) and wins. Changing either
  refetches the calendars. The built-in calendars stay English.
  The watch's system font draws Latin with every accent the Latin-script languages use
  (Lithuanian, Latvian, Polish, Czech, Hungarian, Croatian...); Bulgarian (Cyrillic), Greek,
  Japanese, Chinese, Korean and Thai need a matching language pack on the watch, or show boxes.
- **Buttons.** Up / Down: previous / next day. Select: next event of the day. Hold Select: its description.
  A description left out of the offline days to save space comes from the phone when it is near.
- **Emoji** need firmware 4.33 or newer; older firmware shows the names only.

Install the `.pbw` from the [releases](https://github.com/Granitosaurus/celebratetoday-pebble/releases).

## Build

```sh
nix develop                          # pebble tool + SDK (optional; any Pebble SDK >= 4.44 works)
pebble build                         # builds for emery (Pebble Time 2) and gabbro (Pebble Round 2)
pebble install --emulator emery
```

The flake's pebble-tool can be older than the SDK needs. If `pebble sdk install latest` refuses,
use `uvx --from pebble-tool pebble ...` for the SDK commands and the build.

## How the data gets onto the watch

Calendars come from the website's export, `GET /api/calendars/<id>/export.json?full=1`
(JSON, ETag). Two binary forms, both defined in `tools/pack.py` and read by `src/c/calendar.c`:

- **Bundled calendars**: `tools/pack.py` turns an export into a `.bin` resource: International
  Days (id 1, `international.bin`), Astronomy (id 2, `astronomy.bin`) and Emoji of the Day
  (id 7, `emoji.bin`), about 260 KB together. The ids are also in `src/pkjs/index.js` and
  `config.html` (so settings treat them as built in), and their order is the watch's
  (`BUNDLED_NAMES` in `src/c/calendar.c`). The SDK warns past 256 KB of resources, but the
  store took v2.0.1 at 340 KB; it limits the whole `.pbw` to 4.4 MB. If a submission is ever
  rejected for size, pack with `--desc 60`. Regenerate when those calendars change:

  ```sh
  for c in international:1 astronomy:2 emoji:7; do
    python3 tools/pack.py "https://celebratetoday.app/api/calendars/${c#*:}/export.json?full=1" "resources/${c%%:*}.bin"
  done
  ```

- **Window and live days**: persistent storage is only 4 KB, so the phone (`src/pkjs/index.js`)
  merges all chosen calendars into one window from yesterday on (each event tagged with its
  calendar; today's descriptions only if a week still fits) and sends it in 240 byte chunks.
  Past the window the watch sends `REQUEST` (yyyymmdd) and the phone answers with 8 days in the
  same format, kept in RAM only. A calendar the phone could not fetch shows "Needs your phone".

- **My today**: the phone asks `GET /mytoday.json?date=YYYY-MM-DD` with the linked token
  (`Authorization: Bearer`) one day per request, keeps the answers for an hour (ETag), and
  merges them in like any other calendar. The site has already merged the subscriptions and
  kept only this year's floating days. The offline window ends after its first two weeks
  (yesterday on); the days after come live like any other. Not linked, or unlinked on the
  site, shows "My today: link phone"; no subscriptions shows "My today: no calendars".

Private calendars need a linked account (Link my account in the settings); the watch itself
has no login.

## Release

Push a tag (`git tag v2.1.0 && git push origin v2.1.0`); the release workflow builds
`celebratetoday.pbw` and attaches it to a GitHub release.

## License

AGPL-3.0, see `LICENSE.md`.
