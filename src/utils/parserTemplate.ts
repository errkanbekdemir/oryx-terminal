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
// The script runs in a sandboxed worker: no file access, no import / require.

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
`;
