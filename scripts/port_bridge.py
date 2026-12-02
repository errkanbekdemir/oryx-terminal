#!/usr/bin/env python3
"""
Bridges a virtual port to a real serial port, both directions.

ORYX connects to the virtual port and talks to the real device behind it:

    real device <-> real port <-> this script <-> virtual port <-> ORYX

    pip install pyserial
    python3 scripts/port_bridge.py /dev/tty.usbserial-XXXX --baud 115200
    ORYX: type the printed path (default /tmp/oryx-demo) into the port box, Connect

macOS / Linux only (virtual ports are pseudo-terminals). The baud rate that
matters is the one given here — the one chosen in ORYX has no effect on a
virtual port.
"""
import argparse
import os
import select
import sys
import time
import tty


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("port", help="the real serial port, e.g. /dev/tty.usbserial-XXXX")
    p.add_argument("--baud", type=int, default=115200)
    p.add_argument("--link", default="/tmp/oryx-demo", help='name for the virtual port; "" for the real device name')
    args = p.parse_args()

    if os.name == "nt":
        sys.exit("Virtual ports need macOS or Linux.")
    try:
        import serial
    except ImportError:
        sys.exit("This script needs pyserial:  pip install pyserial")

    try:
        ser = serial.Serial(args.port, args.baud, timeout=0)
    except serial.SerialException as e:
        sys.exit(f"Cannot open {args.port}: {e}\n(Is ORYX or another program already connected to it?)")

    master, slave = os.openpty()  # slave stays open so ORYX disconnecting isn't an error here
    tty.setraw(slave)
    name = os.ttyname(slave)
    if args.link:
        try:
            if os.path.islink(args.link):
                os.unlink(args.link)
            os.symlink(name, args.link)
            name = args.link
        except OSError as e:
            print(f"(could not create {args.link}: {e.strerror} — using the device name instead)")
    os.set_blocking(master, False)

    print(f"Bridging {args.port} @ {args.baud} baud  <->  {name}")
    print("In ORYX, type that path into the port box and Connect. Ctrl+C to stop.")

    to_oryx = to_device = 0
    last_report = time.monotonic()
    try:
        while True:
            ready, _, _ = select.select([master, ser.fileno()], [], [], 0.5)
            if ser.fileno() in ready:
                data = ser.read(4096)
                if data:
                    to_oryx += len(data)
                    try:
                        os.write(master, data)
                    except BlockingIOError:
                        pass  # ORYX isn't reading (not connected) — drop rather than stall the device
            if master in ready:
                try:
                    data = os.read(master, 4096)
                except OSError:
                    data = b""
                if data:
                    to_device += len(data)
                    ser.write(data)
            if time.monotonic() - last_report > 2:
                last_report = time.monotonic()
                print(f"\r  device -> ORYX: {to_oryx:,} bytes   ORYX -> device: {to_device:,} bytes", end="", flush=True)
    except KeyboardInterrupt:
        print("\nstopped")
    except serial.SerialException as e:
        sys.exit(f"\nReal port lost: {e}")


if __name__ == "__main__":
    main()
