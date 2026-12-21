#!/usr/bin/env python3
"""Pack a celebratetoday.app export (v2 JSON) into the watch's binary calendar.

    python3 tools/pack.py https://celebratetoday.app/api/calendars/1/export.json?full=1 resources/international.bin
    python3 tools/pack.py export.json out.bin
    python3 tools/pack.py <export> out.bin --desc 60     # clip descriptions (app-store size cap)

Layout (little endian), shared by the C reader (src/c/calendar.c) and the phone
(src/pkjs/index.js builds the same block format for the phone's window):

    "CT" u8 version(1) u8 0
    u32 offset[367]          block of day i is offset[i]..offset[i+1] (leap-year day order)
    block: u8 count, then per event: u16 year (0 = every year), name\\0 emoji\\0 scope\\0 desc\\0
"""
import json
import struct
import sys
import urllib.request

MONTHS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
DAYS = 366
NAME_MAX, DESC_MAX = 80, 220


def doy(month: int, day: int) -> int:
    return sum(MONTHS[: month - 1]) + day - 1


def clip(s: str, limit: int) -> bytes:
    b = s.encode("utf-8")
    if len(b) <= limit:
        return b
    return b[: limit - 3].decode("utf-8", "ignore").rstrip().encode("utf-8") + "…".encode("utf-8")


MAX_EVENTS = 24  # DAY_MAX_EVENTS in calendar.h
MAX_BLOCK = 4096  # the watch refuses bigger days


def text(value: str, limit: int) -> bytes:
    return clip(value.replace("\0", ""), limit)


def block(events: list[dict]) -> bytes:
    out = bytearray([0])
    count = 0
    for e in events[:MAX_EVENTS]:
        item = struct.pack("<H", e.get("y") or 0)
        for part in (
            text(e["n"], NAME_MAX),
            e.get("e", "").replace("\0", "").encode(),
            e.get("s", "")[:2].encode(),
            text(e.get("d", ""), DESC_MAX),
        ):
            item += part + b"\0"
        if len(out) + len(item) > MAX_BLOCK:
            break  # a day that big would be shown empty, so cut it instead
        out += item
        count += 1
    out[0] = count
    return bytes(out)


def pack(payload: dict) -> bytes:
    by_day = [b""] * DAYS
    for key, events in payload["days"].items():
        m, d = (int(x) for x in key.split("-"))
        by_day[doy(m, d)] = block(events)
    head = 4 + 4 * (DAYS + 1)
    offsets, pos = [], head
    for b in by_day:
        offsets.append(pos)
        pos += len(b) or 1
    offsets.append(pos)
    out = bytearray(b"CT\x01\x00") + struct.pack(f"<{DAYS + 1}I", *offsets)
    for b in by_day:
        out += b or b"\0"
    return bytes(out)


def main() -> None:
    args = sys.argv[1:]
    global DESC_MAX
    if "--desc" in args:
        i = args.index("--desc")
        DESC_MAX = int(args[i + 1])
        del args[i : i + 2]
    src, dest = args[:2]
    if src.startswith("http"):
        req = urllib.request.Request(src, headers={"User-Agent": "celebratetoday-watchapp-pack"})
        with urllib.request.urlopen(req) as r:
            payload = json.load(r)
    else:
        payload = json.load(open(src))
    data = pack(payload)
    open(dest, "wb").write(data)
    n = sum(len(v) for v in payload["days"].values())
    print(f"{payload['name']}: {n} events -> {len(data)} bytes")


if __name__ == "__main__":
    main()
