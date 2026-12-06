# ORYX - Premium Serial Terminal

[![Tauri](https://img.shields.io/badge/Tauri-v2-FFC131?logo=tauri&logoColor=white)](https://tauri.app/)
[![React](https://img.shields.io/badge/React-v19-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![Rust](https://img.shields.io/badge/Rust-v1.75+-000000?logo=rust&logoColor=white)](https://www.rust-lang.org/)
[![License](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-1.11.0-blue.svg)]()

**ORYX** is a premium, high-performance serial terminal designed for modern developers and engineers. Built with the speed of **Rust** and the flexibility of **React**, it offers a rock-solid cross-platform experience for all your serial communication needs.

<img src="app_preview.png" alt="ORYX Preview" width="800"/>

### 🎬 See it in action

<img src="app_demo.gif" alt="ORYX demo: connect, live colour-coded data, macros, search, JavaScript parser" width="800"/>

---

## ✨ Key Features

- 💎 **Premium UI**: Stunning design with glassmorphism, smooth animations, and handcrafted themes (Dark & Light).
- 🚀 **High Performance**: Virtualized terminal view capable of handling massive data streams without breaking a sweat.
- 🛠️ **Advanced Configuration**: Granular control over Baud Rate, Data Bits, Stop Bits, Parity, and Flow Control.
- ⌨️ **Type-In Port Selection**: Pick from auto-discovered ports or type a path directly — useful for virtual/loopback devices the OS doesn't enumerate as a registered serial port.
- 🔀 **9 Flow Control Modes**: None, Hardware, Software, Combined (RTS/CTS + XOn/XOff), Manual Hardware/Software/Combined, Half-Duplex Modem Handshake, and RS-485 Transceiver Control — all apply live, no reconnect needed when switching modes.
- 🎛️ **Manual Modem Line Control**: Toggle RTS/DTR by hand and watch live CTS/DSR/DCD/RI indicators in the status bar. Levels are re-applied automatically after an auto-reconnect.
- 🔧 **Per-Line Signal Inversion**: Invert RTS/DTR/CTS/DSR/DCD/RI independently to correct the active-low behavior common to FTDI, Silicon Labs, and Prolific USB-serial chips — on by default so the status bar matches your multimeter.
- ⏱️ **RS-485 & Half-Duplex TX Timing**: Configurable pre-TX delay (wait after keying RTS/DE, before data goes out) and post-TX delay (extra hold after the write before releasing the bus) for both modes — on top of an automatic wait for the OS-confirmed TX queue to actually drain, so the bus doesn't release mid-transmission on fast sends.
- 🌐 **Encrypted Network Share**: Share an open serial port with another ORYX over the network, or connect to one as if it were a local port — full duplex, with flow control / RS-485 keying applied on the sharing side. Token-authenticated, end-to-end encrypted (ChaCha20-Poly1305), and discoverable on the LAN via mDNS with one-click scan.
- 📌 **Always on Top**: Pin the window above others with a single click in the status bar.
- 🎨 **ANSI Color Support**: Renders standard ANSI SGR escape codes (foreground/background colors, bold, underline) directly in the terminal view.
- 📟 **Smart View Modes**: Toggle between **Text**, **Char**, **Hex**, **Bin**, **Dec**, and **Oct** views on the fly.
- 📋 **Line Selection & Copy**: Click the timestamp gutter to select lines (Shift/Ctrl+click for range/multi-select) and copy with `Ctrl+C` or a floating "Copy Selected" button — works even for lines scrolled off-screen in the virtualized view.
- 🔍 **Output Search**: `Ctrl+F` searches the terminal in any view mode (text, or byte sequences like `0D 0A` in hex) with live highlighting, match count, older/newer navigation, match-case, regex and a grep-style "only matching lines" filter. `Ctrl+Shift+F` lists every result in a panel with line/match counts, an RX/TX filter, click-to-jump, copy and save-to-file.
- 🔥 **Advanced Macro System**: Save, categorize, and execute commands from a resizable, color-filtered sidebar. Drag to reorder macros, with per-macro line endings.
- 🕒 **Command History**: Persistent, deduplicated history buffer with dropdown access and arrow-key navigation.
- 💾 **Portability**: Seamlessly Import/Export macro sets via JSON for easy configuration sharing.
- 🎯 **Direct Saving**: One-click "Save to Macro" functionality directly from your command history.
- 📋 **Flexible Line Breaking**: Break lines based on **Timeout**, **Byte Count**, **Chunks**, or specific **Sequences** — "before" and "after" sequence triggers are independent and combinable, each with its own enable/disable toggle.
- 📂 **Session Logging**: Robust logging system with automated directory management — a fresh timestamped file is created each time logging starts, and the log folder opens in Finder/Explorer with one click.
- ⚡ **ESC Sequences**: Full support for escaped characters and C-style strings in TX data (`\h(4F)`, `\xFF`, `\r`, `\n` and more), including a custom line-ending option in the sender.
- 📏 **Configurable Display Limit**: Set the terminal's rolling line buffer from 1,000 to 100,000 lines; auto-scroll keeps following once the cap is reached.
- ⌨️ **Keyboard Shortcuts**: Press `?` for a full shortcut reference. Shift+Enter / Shift+Click to send without line ending.
- 🛡️ **Crash Resilient**: Error boundaries prevent a component crash from taking down the whole application.
- 🧩 **Live JavaScript Parser**: Run your own JavaScript `parse()` function on every received line (or `parseBytes()` on the raw byte stream) and see its output in the log as clearly marked `PARSED` lines. Nothing to install. Works with serial and remote connections.

---

## 🧩 Live JavaScript Parser

The **PARSER** button (next to SETTINGS) opens a script editor. You can edit it only while disconnected.

1. Write or paste a script that defines `parse(line, raw)`. The editor starts with a commented example.
2. Tick **Enable parser** and press **Save**.
3. Connect. The parser starts before the port opens, and the status bar shows `PARSER ON`.

The script runs inside ORYX in a sandboxed Web Worker, so there is nothing to install. ORYX passes it every received line, split the same way the terminal splits it (EOL and break settings), and stops it when you disconnect.

### The `parse()` contract

```js
function parse(line, raw) {   // line: string, raw: Uint8Array
  return ...;                 // string | string[] | null
}
```

- `line`: the decoded text line, including its line ending (e.g. `"\r\n"`).
- `raw`: the exact bytes received (`Uint8Array`), for binary or hex protocols.
- Return a string to log one line, an array of strings for several lines, or `null` / `undefined` / `""` to log nothing. Other values (numbers, objects) are logged as text / JSON.
- Optional: define `setup()`, which runs once when you connect. Top-level variables keep their values between lines, which is useful for reassembling frames that span several lines.
- `parse()` and `setup()` may be `async`.
- `console.log()` output appears in the log as amber `[PARSER]` lines, which is handy for debugging.

### Binary protocols: `parseBytes(chunk, ctx)`

Line splitting gets in the way of binary frames: a frame whose payload contains `0D 0A` is cut in two, and a frame without any line ending reaches `parse()` only when the next line arrives. For those, define `parseBytes()` instead of `parse()`:

```js
let buf = [];
function parseBytes(chunk, ctx) {   // chunk: Uint8Array, ctx: { time, byteMs }
  const out = [];
  for (const b of chunk) {
    if (b === 0x02) buf = [];       // STX starts a frame
    buf.push(b);
    if (b === 0x03 && buf[0] === 0x02) {   // ETX ends it
      out.push("Frame, " + buf.length + " bytes");
      buf = [];
    }
  }
  return out;
}
```

- `chunk` holds the bytes exactly as they were read from the port, before any line splitting. A frame can be spread over several chunks, so keep partial data in a top-level variable as above.
- `ctx.time` is when the chunk was read (ms since 1970), and `ctx.byteMs` the wire time of one byte in ms (0 if unknown).
- If a script defines `parseBytes()`, it is used and `parse()` is ignored. The return value, `setup()`, errors and limits work the same way. The output of a chunk appears under the last raw line that ended in that chunk, on screen and in the log file. If no line ends there (a protocol without line endings), it appears after 100 ms.
- The terminal still shows and logs the raw data split into lines as usual.

### Example

```js
function parse(line, raw) {
  line = line.trim();
  if (line.startsWith("TEMP:")) {
    // "TEMP:23.5,HUM:40" -> "Temperature 23.5 °C, humidity 40 %"
    const f = Object.fromEntries(line.split(",").map(p => p.split(":")));
    return "Temperature " + f.TEMP + " °C, humidity " + (f.HUM ?? "?") + " %";
  }
  if (raw[0] === 0x02) {
    return "STX frame: " + Array.from(raw, b => b.toString(16).padStart(2, "0")).join(" ");
  }
  return null;
}
```

### Good to know

- **Sandboxed:** the script runs in a Web Worker: it can't touch your files, the serial port or the ORYX window, and has no `import` / `require`. It has no network access either (`fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `importScripts`, `Worker`, `eval` / `new Function` and `import()` are removed or refused), so received data can't be sent anywhere. Plain JavaScript and the standard built-ins (`JSON`, `Math`, `DataView`, `TextDecoder`, …) are available.
- **Run test** runs the script once on a sample line (text with escapes such as `\r\n`, or hex). It uses the same mechanism as a live session and needs no connection.
- **Show raw lines** off: only parsed output and errors are displayed. A received line for which the parser returns nothing does not appear on screen at all; it is still written to the log file, like every raw line. With `parseBytes()`, no raw lines are shown at all.
- If the script has a syntax error or has no `parse()`, ORYX reports it (with the line number) and connects without parsing.
- An error thrown inside `parse()` shows a red error line; click **ERROR ▾** to see the stack trace. The parser keeps running. At most 10 errors per second are shown, and ORYX reports how many more were hidden. The same goes for `console.log()`, at most 50 lines per second.
- One `parse()` call can log at most 200 lines of up to 4,000 characters each; longer output is cut off with a note.
- If the parser can't keep up, ORYX skips lines instead of slowing the terminal and warns how many were skipped. A `parse()` call that takes more than 1 s logs a warning. After 5 s (e.g. an endless loop) the parser is stopped, and the connection stays open.
- In the log file, parsed lines are tagged `PRS`, errors `ERR` (with the stack trace indented below) and parser messages `WRN`. Copying selected lines marks them as `[PARSED]` or `[PARSER ERROR]`. The search results panel has a **PARSED** filter.

---

## 🏗️ Tech Stack

- **Backend**: Rust (Tauri v2)
- **Frontend**: React + TypeScript + Tailwind CSS
- **Serial I/O**: `serialport` (Rust crate)
- **UI Components**: Lucide-React, React Virtuoso (High-Performance List)

---

## 🛠️ Development

### Prerequisites
- [Rust](https://www.rust-lang.org/tools/install)
- [Node.js](https://nodejs.org/)
- OS-specific Tauri dependencies ([Prerequisites](https://tauri.app/v1/guides/getting-started/prerequisites))

### Setup
```bash
# Install dependencies
npm install

# Run in development mode
npm run tauri dev
```

### Arch Linux Native Build (PKGBUILD)

For a native Arch experience, ORYX provides a `PKGBUILD` to compile directly from source and register the app with `pacman`.

#### 1. Setup the Toolchain
If you haven't used Rust on Arch before, install the version manager and initialize the stable compiler:
```bash
sudo pacman -S rustup nodejs npm
rustup default stable
```

#### 2. Build and Install
Run the standard Arch build command in the project root. This will install dependencies, compile the binary, and create a system-level desktop entry:
```bash
makepkg -si
```

#### 3. Linux Serial Permissions
If the app starts but cannot detect or open COM ports, it is likely a permission issue. On Arch Linux, serial ports are owned by the `uucp` group. Add your user to this group:

```bash
sudo usermod -aG uucp $USER
```
**Important**: You must **log out and log back in** (or reboot) for this change to take effect.

> [!TIP]
> This method is preferred over `npm run tauri build` on Arch as it correctly handles system shared libraries (`webkit2gtk-4.1`, `libsoup3`) and provides a clean uninstallation path via `pacman -Rs`.

### macOS

If you see **"ORYX is damaged and can't be opened"** after installing, run:
```bash
xattr -cr /Applications/ORYX.app
```
This removes the macOS quarantine flag. Required because the app is not yet code-signed.

---

## 📝 License
Distributed under the MIT License. See `LICENSE` for more information.

---
Proudly developed with **ORYX** - The future of serial debugging.

## 👤 Author

Erkan Bekdemir  
Embedded Systems Engineer | IoT | Edge Systems  
🔗 LinkedIn: https://linkedin.com/in/erkanbekdemir