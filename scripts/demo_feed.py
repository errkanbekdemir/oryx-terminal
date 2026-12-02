#!/usr/bin/env python3
"""
Feeds ORYX a realistic-looking device stream for screenshots and demo videos.

It plays a small "sensor node". It stays silent until ORYX sends a command:
"start" prints a boot banner and begins a coloured log stream (with an
occasional warning/error); "stream off" / "stream on" pause and resume it.
Other commands: status, temp, led on, led off, reboot, help.

Without hardware (macOS / Linux) — the script opens a virtual port:

    python3 scripts/demo_feed.py
    ORYX: type the printed path (e.g. /tmp/oryx-demo) into the port box, Connect

With hardware — two adapters wired TX<->RX, or any port ORYX can listen to:

    pip install pyserial
    python3 scripts/demo_feed.py --port /dev/tty.usbserial-XXXX     (macOS/Linux)
    python3 scripts/demo_feed.py --port COM7                        (Windows)

Options: --baud 115200, --speed 0.5 (half speed), --lines 20 (pause after 20
lines), --autostart (stream without waiting for a command), --hex (binary
frames for the Hex view; begin with 'stream on'), --no-color.
"""
import argparse
import os
import random
import select
import sys
import time

RESET, BOLD = "\x1b[0m", "\x1b[1m"
RED, GREEN, YELLOW, BLUE, CYAN, GREY = "\x1b[31m", "\x1b[32m", "\x1b[33m", "\x1b[34m", "\x1b[36m", "\x1b[90m"


class PtyLink:
    """A virtual serial port: ORYX opens the slave side, we talk on the master."""

    def __init__(self, link: str):
        import tty
        self.master, self.slave = os.openpty()  # slave stays open so a disconnect isn't an error for us
        tty.setraw(self.slave)
        path = os.ttyname(self.slave)
        if link:
            try:
                if os.path.islink(link):
                    os.unlink(link)
                os.symlink(path, link)
                path = link
            except OSError as e:
                print(f"(could not create {link}: {e.strerror} — using the device name instead)")
        os.set_blocking(self.master, False)
        self.name = path
        self.pending = b""

    def write(self, data: bytes):
        # The pty buffer is small (~1 KB). When the reader is slow or absent,
        # queue whole lines and drop new ones past a limit — never half a line.
        if len(self.pending) + len(data) <= 8192:
            self.pending += data
        self.flush()

    def flush(self):
        while self.pending:
            try:
                sent = os.write(self.master, self.pending)
            except BlockingIOError:
                return
            self.pending = self.pending[sent:]

    def read(self) -> bytes:
        self.flush()
        if select.select([self.master], [], [], 0)[0]:
            try:
                return os.read(self.master, 1024)
            except OSError:
                return b""
        return b""


class SerialLink:
    def __init__(self, port: str, baud: int):
        try:
            import serial
        except ImportError:
            sys.exit("--port needs pyserial:  pip install pyserial")
        self.ser = serial.Serial(port, baud, timeout=0)
        self.name = port

    def write(self, data: bytes):
        self.ser.write(data)

    def read(self) -> bytes:
        return self.ser.read(1024)


class Device:
    def __init__(self, link, color: bool, speed: float, lines: int = 0, autostart: bool = False):
        self.link, self.color, self.speed = link, color, speed
        self.streaming = autostart  # otherwise silent until 'start' / 'stream on'
        self.lines_limit = lines
        self.auto_stop = lines  # stop the stream by itself after this many lines (0 = never)
        self.start = time.monotonic()
        self.led = False
        self.temp, self.hum, self.vbat = 24.6, 41.0, 3.92
        self.packets = 0
        self.tick = 0
        self.rx = b""

    def paint(self, code: str, text: str) -> str:
        return f"{code}{text}{RESET}" if self.color else text

    def line(self, text: str = ""):
        self.link.write((text + "\r\n").encode())

    def log(self, tag: str, code: str, text: str):
        up = time.monotonic() - self.start
        self.line(f"{self.paint(GREY, f'[{up:8.3f}]')} {self.paint(code, f'{tag:<5}')} {text}")

    def sleep(self, seconds: float):
        """Wait, answering any command that arrives meanwhile."""
        end = time.monotonic() + seconds / self.speed
        while time.monotonic() < end:
            self.poll()
            time.sleep(0.01)

    def poll(self):
        self.rx += self.link.read()
        while b"\n" in self.rx or b"\r" in self.rx:
            cut = min(i for i in (self.rx.find(b"\n"), self.rx.find(b"\r")) if i != -1)
            cmd, self.rx = self.rx[:cut].decode(errors="replace").strip(), self.rx[cut + 1:]
            if cmd:
                self.command(cmd.lower())

    def command(self, cmd: str):
        ok = self.paint(GREEN + BOLD, "OK")
        if cmd == "help":
            self.line(self.paint(CYAN, "Commands: start, stream on, stream off, status, temp, led on, led off, reboot, help"))
        elif cmd == "status":
            self.line(f"{ok} uptime={time.monotonic() - self.start:.0f}s led={'on' if self.led else 'off'} "
                      f"packets={self.packets} vbat={self.vbat:.2f}V")
        elif cmd == "temp":
            self.line(f"{ok} temp={self.temp:.1f}C hum={self.hum:.0f}%")
        elif cmd in ("led on", "led off"):
            self.led = cmd.endswith("on")
            self.line(f"{ok} led {'on' if self.led else 'off'}")
        elif cmd == "start":
            # Boot banner, then the log stream
            self.boot()
            self.streaming, self.auto_stop, self.tick = True, self.lines_limit, 0
        elif cmd in ("stream on", "stream off"):
            self.streaming = cmd.endswith("on")
            self.auto_stop = 0
            self.line(f"{ok} stream {'on' if self.streaming else 'off'}")
        elif cmd == "reboot":
            self.line(f"{ok} rebooting...")
            self.sleep(0.6)
            self.boot()
        else:
            self.line(f"{self.paint(RED + BOLD, 'ERR')} unknown command '{cmd}' (try: help)")

    def boot(self):
        self.start = time.monotonic()
        self.line()
        self.line(self.paint(CYAN + BOLD, "========================================"))
        self.line(self.paint(CYAN + BOLD, "  ORYX DEMO NODE   fw 2.4.1   rev C"))
        self.line(self.paint(CYAN + BOLD, "========================================"))
        for delay, tag, code, text in [
            (0.25, "BOOT", BLUE, "reset cause: power-on"),
            (0.20, "BOOT", BLUE, "clock 168 MHz, flash 1024 KB, ram 192 KB"),
            (0.30, "INIT", BLUE, "i2c: sensor SHT31 found at 0x44"),
            (0.25, "INIT", BLUE, "spi: flash W25Q64 id=EF4017"),
            (0.35, "INIT", BLUE, "radio: LoRa SX1262 ready, 868.1 MHz"),
            (0.20, "INFO", GREEN, "config loaded, crc OK"),
            (0.30, "INFO", GREEN, "system ready — type 'help'"),
        ]:
            self.sleep(delay)
            self.log(tag, code, text)

    def run_text(self):
        if self.streaming:
            self.boot()
        while True:
            self.sleep(random.uniform(0.25, 0.6))
            if not self.streaming:
                continue  # quiet, but still answering commands
            if self.auto_stop and self.tick >= self.auto_stop:
                self.streaming = False
                self.log("INFO", GREEN, "stream paused — send 'stream on' to resume")
                continue
            self.tick += 1
            tick = self.tick
            self.temp += random.uniform(-0.15, 0.17)
            self.hum += random.uniform(-0.4, 0.4)
            self.vbat = max(3.3, self.vbat - 0.0005)
            # A fixed pattern, so every 20 lines show a warning, an error and
            # radio traffic — a short demo take always has all the colours.
            step = tick % 20
            if step == 6:
                self.log("WARN", YELLOW, f"sensor read slow ({random.randint(55, 140)} ms)")
            elif step == 13:
                self.log("ERROR", RED + BOLD, "i2c timeout on 0x44, retrying")
                self.sleep(0.2)
                self.log("INFO", GREEN, "i2c recovered")
            elif step in (4, 10, 17):
                self.packets += 1
                self.log("RADIO", BLUE, f"uplink #{self.packets} sent, rssi={random.randint(-92, -61)} dBm snr={random.uniform(5, 11):.1f}")
            else:
                self.log("DATA", GREEN, f"temp={self.temp:5.1f} C  hum={self.hum:4.0f} %  vbat={self.vbat:.2f} V")

    def run_hex(self):
        """Binary frames: AA 55 | seq | len | payload | xor checksum"""
        seq = 0
        while True:
            self.sleep(random.uniform(0.15, 0.4))
            if not self.streaming:
                continue
            payload = bytes([0x10, int(self.temp * 2) & 0xFF, int(self.hum) & 0xFF]) + os.urandom(random.randint(2, 9))
            self.temp += random.uniform(-0.15, 0.17)
            frame = bytes([0xAA, 0x55, seq & 0xFF, len(payload)]) + payload
            checksum = 0
            for b in frame:
                checksum ^= b
            self.link.write(frame + bytes([checksum]) + b"\r\n")
            seq += 1


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--port", help="serial port to write to (needs pyserial); omit for a virtual port")
    p.add_argument("--baud", type=int, default=115200)
    p.add_argument("--link", default="/tmp/oryx-demo",
                   help="name for the virtual port (default /tmp/oryx-demo); any path you can write to, e.g.\n"
                        "/tmp/tty.usbserial-A50285BI. Pass \"\" to use the real device name (/dev/ttysNNN)")
    p.add_argument("--speed", type=float, default=1.0, help="speed multiplier, e.g. 2 for twice as fast")
    p.add_argument("--lines", type=int, default=0,
                   help="pause the stream by itself after this many log lines (resume with 'stream on')")
    p.add_argument("--autostart", action="store_true",
                   help="start streaming right away instead of waiting for 'start' / 'stream on'")
    p.add_argument("--hex", action="store_true", help="send binary frames instead of text (for the Hex view)")
    p.add_argument("--no-color", action="store_true", help="plain text, no ANSI colours")
    args = p.parse_args()

    if args.port:
        link = SerialLink(args.port, args.baud)
        print(f"Sending demo data to {link.name} at {args.baud} baud. Connect ORYX to the port wired to it.")
    else:
        if os.name == "nt":
            sys.exit("Virtual ports need macOS or Linux — on Windows pass --port COMx")
        link = PtyLink(args.link)
        print(f"Virtual port ready:  {link.name}\nIn ORYX, type that path into the port box and Connect (any baud rate).")
    if not args.autostart:
        print("Silent until ORYX sends a command:  start  (boot banner + stream)  or  stream on")
    print("Ctrl+C to stop.")

    device = Device(link, not args.no_color, args.speed, args.lines, args.autostart)
    try:
        device.run_hex() if args.hex else device.run_text()
    except KeyboardInterrupt:
        print("\nstopped")


if __name__ == "__main__":
    main()
