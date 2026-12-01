/** Pre-filled script for the Parser window — shows the parse() contract. */
export const DEFAULT_PARSER_SCRIPT = `# ORYX live parser
#
# parse(line, raw) is called for every line ORYX receives, after the usual
# line splitting (EOL / break settings):
#   line  str    the decoded text line (including its line ending, e.g. "\\r\\n")
#   raw   bytes  the exact bytes received, for binary / hex protocols
#
# Return a string to log one line, a list of strings for several lines, or
# None / "" to log nothing. print() output appears in the terminal as parser
# messages, which helps while debugging.
#
# Optional: setup() runs once when you connect. Globals keep their values
# between lines, e.g. to reassemble frames that span several lines.

count = 0


def setup():
    global count
    count = 0


def parse(line: str, raw: bytes):
    global count
    line = line.strip()
    if not line:
        return None

    # Example: "TEMP:23.5,HUM:40"  ->  "Temperature 23.5 °C, humidity 40 %"
    if line.startswith("TEMP:"):
        fields = dict(part.split(":", 1) for part in line.split(","))
        count += 1
        return f"#{count}  Temperature {fields['TEMP']} °C, humidity {fields.get('HUM', '?')} %"

    # Example for binary data: show the first byte as a frame type
    # if raw and raw[0] == 0x02:
    #     return f"STX frame, {len(raw)} bytes: {raw.hex(' ')}"

    return None
`;
