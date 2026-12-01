# Parser script for scripts/parser_test.py — load it in ORYX with
# PARSER → Load .py, tick Enable parser, Save.
seen = 0


def setup():
    global seen
    seen = 0


def parse(line, raw):
    global seen
    text = line.strip()
    if not text:
        return None                                   # empty lines: nothing logged
    if text.startswith("BOOM"):
        raise ValueError("test exception " + text)    # must not stop the parser
    if text.startswith("TEMP:"):
        f = dict(part.split(":", 1) for part in text.split(","))
        seen += 1                                     # state survives between lines
        return f"T={f['TEMP']} H={f['HUM']} n={seen}"
    if text.startswith("BIN "):
        return "BIN " + raw.hex(" ")                  # raw bytes, even when not UTF-8
    if text.startswith("MULTI"):
        return ["first of two", "second of two"]
    if text.startswith("BURST "):
        return "B" + text.split()[1]
    if text.startswith("PRINT"):
        print("debug print from parse()")             # shown as a [PARSER] line
        return None
    return None
