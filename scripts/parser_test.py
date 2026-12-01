#!/usr/bin/env python3
"""
Test for the ORYX live Python parser. No device needed.

The script poses as a network share and sends lines that exercise the
parser: normal lines, empty lines, a multi-line result, an exception inside
parse(), non-UTF-8 bytes, print() output and a fast burst. Afterwards it
checks the PRS / ERR / WRN lines ORYX wrote to its log.

    pip install websockets cryptography
    python3 scripts/parser_test.py [--burst 5000]

In ORYX, before connecting:
  1. PARSER → Load .py → scripts/parser_example.py, tick Enable parser, Save.
  2. Text view, Logging ON.
  3. REMOTE tab, address 127.0.0.1:48551, token ABCD-EFGH-JKLM-NPQR, Connect.

The log is read from ~/Documents/ORYX_Logs (--log auto, the default), or
pass --log <file>.
"""
import argparse
import asyncio
import json
import re
import sys
import time

from bridge_stress import M_DATA, M_INFO, M_PING, M_PONG
from selection_test import PORT, TOKEN
from selection_test import handshake as server_handshake
from timestamp_test import get_log

try:
    from websockets.asyncio.server import serve
except ImportError:  # websockets < 14
    from websockets import serve

TEMPS = 20
LOG_LINE = re.compile(r"^\[\d\d:\d\d:\d\d\.\d{3}\] (PRS|ERR|WRN) (.*)$")


def temp(n: int) -> bytes:
    return f"TEMP:{20 + n / 10:.1f},HUM:{40 + n % 7}\r\n".encode()


def expected_prs() -> list[str]:
    want = [f"T={20 + n / 10:.1f} H={40 + n % 7} n={n}" for n in range(1, TEMPS + 1)]
    want += ["first of two", "second of two"]
    want += ["BIN 42 49 4e 20 ff fe 00 41 0d 0a"]
    want += [f"T={20 + (TEMPS + 1) / 10:.1f} H={40 + (TEMPS + 1) % 7} n={TEMPS + 1}"]
    return want


def check(path: str, burst: int) -> bool:
    prs, err, wrn = [], [], []
    with open(path, encoding="utf-8", errors="replace") as f:
        for raw in f:
            m = LOG_LINE.match(raw.rstrip("\n"))
            if m:
                {"PRS": prs, "ERR": err, "WRN": wrn}[m.group(1)].append(m.group(2))

    ok = True

    def result(passed: bool, what: str, detail: str = ""):
        nonlocal ok
        ok &= passed
        print(f"  {'PASS' if passed else 'FAIL'}  {what}{'' if passed or not detail else ' — ' + detail}")

    fixed = [p for p in prs if not p.startswith("B") or p.startswith("BIN")]
    want = expected_prs()
    result(fixed == want, "parsed lines, in order (incl. state kept across lines and a multi-line result)",
           f"expected {want}, got {fixed}")
    result(any("ValueError: test exception BOOM" in e for e in err), "exception in parse() logged as ERR",
           f"ERR lines: {err}")
    result(any("debug print from parse()" in w for w in wrn), "print() output shown as a parser message",
           f"WRN lines: {wrn}")
    result(not any("Parser stopped" in e for e in err), "parser kept running after the exception")

    got = sorted({int(p[1:]) for p in prs if re.fullmatch(r"B\d+", p)})
    # Running reports ("N messages skipped") add up; the one on disconnect is the session total
    running = sum(int(m.group(1)) for w in wrn if (m := re.search(r"(\d+) messages skipped", w)))
    total = [int(m.group(1)) for w in wrn if (m := re.search(r"(\d+) messages were skipped this session", w))]
    skipped = total[-1] if total else running
    burst_lines = [int(p[1:]) for p in prs if re.fullmatch(r"B\d+", p)]
    in_order = all(a < b for a, b in zip(burst_lines, burst_lines[1:]))
    print(f"\n  Burst: {len(got)} of {burst} lines parsed, {burst - len(got)} missing, "
          f"{skipped} reported as skipped by ORYX")
    result(in_order, "burst output in order")
    # Lines may be skipped under load, but never silently
    result(len(got) == burst or skipped > 0, "every missing burst line was reported as skipped",
           "lines are missing but no 'skipped' warning was logged")
    return ok


async def run(args) -> int:
    done: asyncio.Future = asyncio.get_running_loop().create_future()

    async def handler(ws):
        ch = await server_handshake(ws)
        if ch is None:
            print("  (a client failed the handshake — wrong token?)")
            return
        lock = asyncio.Lock()

        async def send(kind, payload=b""):
            async with lock:
                await ws.send(ch.seal(kind, payload))

        async def keepalive():
            async for frame in ws:
                kind, _ = ch.open(frame)
                if kind == M_PING:
                    await send(M_PONG)

        asyncio.ensure_future(keepalive())
        info = {"host": "parser-test", "port_name": "TEST", "baud": 115200, "serial_connected": True}
        await send(M_INFO, json.dumps(info).encode())
        await asyncio.sleep(1.0)
        started = time.time()

        for n in range(1, TEMPS + 1):
            await send(M_DATA, temp(n))
            await asyncio.sleep(0.02)
        await send(M_DATA, b"\r\n\r\n   \r\n")             # empty lines: nothing parsed
        await send(M_DATA, b"MULTI\r\n")
        await send(M_DATA, b"BOOM 1\r\n")                   # exception inside parse()
        await send(M_DATA, b"BIN \xff\xfe\x00A\r\n")        # not UTF-8
        await send(M_DATA, b"PRINT\r\n")
        await send(M_DATA, temp(TEMPS + 1))                 # still alive, state kept
        await asyncio.sleep(1.0)

        print(f"Sending a burst of {args.burst} lines as fast as possible…")
        data = b"".join(f"BURST {i}\r\n".encode() for i in range(1, args.burst + 1))
        for off in range(0, len(data), 16384):
            await send(M_DATA, data[off:off + 16384])
        if not done.done():
            done.set_result(started)
        await asyncio.sleep(3600)  # keep the link up until the user disconnects

    async with serve(handler, "127.0.0.1", PORT, max_size=None, ping_interval=None):
        print(f"In ORYX: load scripts/parser_example.py in PARSER and enable it, turn Logging on (Text view),\n"
              f"then connect: REMOTE tab, 127.0.0.1:{PORT}, token {TOKEN}")
        started = await done
        await asyncio.to_thread(input, "\nSent. Wait for ORYX to settle, press Disconnect in ORYX, then Enter here: ")
        path = await get_log(args.log, started)
    if not path:
        return 1
    print(f"\nChecking {path}")
    ok = check(path, args.burst)
    print("\nPASS" if ok else "\nFAIL")
    return 0 if ok else 1


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--burst", type=int, default=5000, help="lines in the fast burst (default 5000)")
    p.add_argument("--log", default="auto", help="ORYX log file to check (default: newest in ~/Documents/ORYX_Logs)")
    sys.exit(asyncio.run(run(p.parse_args())))


if __name__ == "__main__":
    main()
