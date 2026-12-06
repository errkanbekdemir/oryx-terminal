/** Pre-filled script for the Parser window — shows the parse() contract. */
export const DEFAULT_PARSER_SCRIPT = String.raw`// ORYX live parser (JavaScript)
//
// parse(line, raw) is called for every line ORYX receives, after the usual
// line splitting (EOL / break settings):
//   line  string      the decoded text line (including its line ending, e.g. "\r\n")
//   raw   Uint8Array  the exact bytes received, for binary / hex protocols
//
// Return a string to log one line, an array of strings for several lines, or
// null / undefined / "" to log nothing. console.log() output appears in the
// terminal as parser messages, which helps while debugging.
//
// Optional: setup() runs once when you connect. Top-level variables keep
// their values between lines, e.g. to reassemble frames that span several lines.
// The script runs in a sandboxed worker: no file or network access, no
// import / require.
//
// Binary protocols: define parseBytes(chunk, ctx) instead (example at the
// bottom). It gets the bytes exactly as read from the port, before any line
// splitting, so a frame with 0D 0A in its payload or without a line ending
// arrives intact; parse() is then not used.
//   chunk  Uint8Array  the bytes of one read (a frame may span several chunks)
//   ctx    { time, byteMs }  when the chunk was read (ms since 1970) and the
//                            wire time per byte in ms

let count = 0;

function setup() {
  count = 0;
}

function parse(line, raw) {
  line = line.trim();
  if (!line) return null;

  // Example: "TEMP:23.5,HUM:40"  ->  "#1  Temperature 23.5 °C, humidity 40 %"
  if (line.startsWith("TEMP:")) {
    const f = Object.fromEntries(line.split(",").map(part => part.split(":")));
    count++;
    return "#" + count + "  Temperature " + f.TEMP + " °C, humidity " + (f.HUM ?? "?") + " %";
  }

  // Example for binary data: show the first byte as a frame type
  // if (raw[0] === 0x02) {
  //   return "STX frame, " + raw.length + " bytes: " + hex(raw);
  // }

  return null;
}

// Bytes as "02 41 42 03"
function hex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join(" ");
}

// Byte-stream example: STX (02) ... ETX (03) frames, whatever bytes are inside.
// Uncomment to use it; parse() above is then ignored.
//
// let buf = [];
// function parseBytes(chunk, ctx) {
//   const out = [];
//   for (const b of chunk) {
//     if (b === 0x02) buf = [];
//     buf.push(b);
//     if (b === 0x03 && buf[0] === 0x02) {
//       out.push("Frame, " + buf.length + " bytes: " + hex(buf));
//       buf = [];
//     }
//   }
//   return out;
// }
`;
