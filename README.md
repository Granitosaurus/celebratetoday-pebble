# celebratetoday-pebble

The [celebratetoday.app](https://celebratetoday.app) watchapp for Pebble: today's events,
each with its key emoji, and the next days a button press away. Sister repo of
[Granitosaurus/celebratetoday](https://github.com/Granitosaurus/celebratetoday), the website.

<p align="center">
  <img src="screenshots/emery-day.png" width="200" alt="Day view on Pebble Time 2">
  <img src="screenshots/emery-event.png" width="200" alt="Next event of the day">
  <img src="screenshots/emery-description.png" width="200" alt="Event description (hold Select)">
  <img src="screenshots/gabbro-day.png" width="200" alt="Day view on Pebble Round 2">
</p>

- **Official calendar, offline.** It is packed into the app (`resources/official.bin`), so the
  whole year works with no phone connected.
- **More calendars.** Pick up to five listed or link-only calendars in the app's settings
  (it opens `celebratetoday.app/pebble/config`). Each time the app starts with the phone
  connected, the phone refreshes them and leaves the next couple of weeks on the watch.
- **Buttons.** Up / Down: previous / next day. Select: next event of the day. Hold Select: its description.
- **Emoji** need firmware 4.33 or newer; older firmware shows the names only.

Install the `.pbw` from the [releases](https://github.com/Granitosaurus/celebratetoday-pebble/releases).

## Build

```sh
nix develop                          # pebble tool + SDK (optional; any Pebble SDK >= 4.44 works)
pebble build                         # all platforms: basalt chalk diorite emery flint gabbro
pebble install --emulator emery
```

The flake's pebble-tool can be older than the SDK needs. If `pebble sdk install latest` refuses,
use `uvx --from pebble-tool pebble ...` for the SDK commands and the build.

## How the data gets onto the watch

Calendars come from the website's export, `GET /api/calendars/<id>/export.json?full=1`
(JSON, ETag). Two binary forms, both defined in `tools/pack.py` and read by `src/c/calendar.c`:

- **Bundled Official**: `tools/pack.py` turns the export into `resources/official.bin` (about
  340 KB with full descriptions). The documented resource cap is 256 KB for basalt/chalk (128 KB
  aplite); no cap is documented for diorite/emery/gabbro/flint, the store only documents a 4.4 MB
  limit on the whole `.pbw`, and the firmware accepted the 340 KB build on a Pebble Time 2. If a
  store submission rejects it, pack with `--desc 60` (222 KB). Regenerate it when the Official calendar changes:

  ```sh
  python3 tools/pack.py 'https://celebratetoday.app/api/calendars/1/export.json?full=1' resources/official.bin
  ```

- **Windows**: persistent storage is only 4 KB, so the phone (`src/pkjs/index.js`) builds the
  same block format for the days around today, per chosen calendar, and sends it in 240 byte
  chunks. A calendar the phone could not fetch shows "Needs your phone".

Private calendars cannot be used: a watch has no login.

## Release

Push a tag (`git tag v2.1.0 && git push origin v2.1.0`); the release workflow builds
`celebratetoday.pbw` and attaches it to a GitHub release.

## License

AGPL-3.0, see `LICENSE.md`.
