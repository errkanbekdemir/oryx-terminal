# ORYX parser harness — embedded in the app (parser_runner.rs) and run as
# `python -u -c <this file>`. Protocol, one JSON object per line:
#
#   stdin, first line : {"code": "<user script>"}
#   stdout, reply     : {"ready": true, "version": "3.x.y"}
#                       or {"fatal": "<short message>", "traceback": "<text>"}
#   stdin, then       : {"id": "<id>", "text": "<decoded line>", "hex": "<raw bytes>"}
#   stdout, per line  : {"id": "<id>", "out": ["<line>", ...]}
#                       or {"id": "<id>", "error": "<short>", "traceback": "<text>"}
#
# Nothing the user's script does may reach the protocol streams: the
# protocol uses private copies of fds 0/1, and fd 0 / fd 1 themselves are
# pointed at devnull / stderr — so print(), sys.__stdout__, os.write(1, …),
# C extensions and child processes all end up on stderr (shown as messages).
import sys

# -c puts the current directory first on sys.path; a json.py or io.py there
# would replace the modules below. sys is built in, so this runs first.
sys.path[:] = [p for p in sys.path if p not in ("", ".")]

import inspect  # noqa: E402
import io  # noqa: E402
import json  # noqa: E402
import linecache  # noqa: E402
import os  # noqa: E402
import traceback  # noqa: E402

FILENAME = "<parser>"
MAX_LINES = 200       # output lines per parse() call
MAX_CHARS = 4000      # characters per output line

_in = os.fdopen(os.dup(0), "rb")    # os.dup → not inherited by child processes
_out = os.fdopen(os.dup(1), "wb")
os.dup2(os.open(os.devnull, os.O_RDONLY), 0)
os.dup2(2, 1)
sys.stdout = sys.stderr
sys.stdin = io.StringIO("")


def clean(s):
    """Text that is valid UTF-8 (no lone surrogates) — the other end rejects anything else."""
    return s.encode("utf-8", "replace").decode("utf-8")


def send(obj):
    _out.write(json.dumps(obj).encode("ascii") + b"\n")
    _out.flush()


def user_line(tb):
    """Line number of the innermost frame in the user's script, if any."""
    line = None
    for frame in traceback.extract_tb(tb):
        if frame.filename == FILENAME:
            line = frame.lineno
    return line


def describe(exc, tb):
    """(short message, traceback) with the harness's own frames left out."""
    while tb is not None and tb.tb_frame.f_code.co_filename != FILENAME:
        tb = tb.tb_next
    text = "".join(traceback.format_exception(type(exc), exc, tb))
    short = "".join(traceback.format_exception_only(type(exc), exc)).strip().splitlines()[-1]
    if isinstance(exc, SyntaxError) and exc.lineno:
        short = "line %d: %s" % (exc.lineno, short)
    else:
        line = user_line(tb)
        if line is not None:
            short = "line %d: %s" % (line, short)
    return clean(short), clean(text)


def normalize(result):
    """parse() result → list of output lines (None/"" → nothing), size-capped."""
    if result is None:
        return []
    if isinstance(result, (str, bytes, bytearray)) or isinstance(result, dict) or not hasattr(result, "__iter__"):
        items = [result]
    else:
        items = result  # list, tuple, generator, …
    out = []
    for item in items:
        if item is None:
            continue
        if isinstance(item, (bytes, bytearray)):
            item = bytes(item).decode("utf-8", "replace")
        for piece in str(item).splitlines():
            if piece == "":
                continue
            if len(out) == MAX_LINES:
                out.append("… more lines not shown (parse() may return at most %d lines per call)" % MAX_LINES)
                return out
            if len(piece) > MAX_CHARS:
                piece = piece[:MAX_CHARS] + " … (truncated, %d characters)" % len(piece)
            out.append(clean(piece))
    return out


def check_signature(parse):
    if inspect.iscoroutinefunction(parse) or inspect.isasyncgenfunction(parse):
        return "parse() must be a regular function, not async"
    try:
        inspect.signature(parse).bind("", b"")
    except TypeError:
        return "parse() must accept two arguments: parse(line, raw)"
    except ValueError:
        pass  # no signature available (e.g. a builtin) — just try it
    return None


def main():
    first = _in.readline()
    if not first:
        return
    try:
        code = json.loads(first.decode("utf-8"))["code"]
    except Exception as e:  # malformed init — should never happen
        send({"fatal": "bad init message: %s" % e, "traceback": ""})
        return

    linecache.cache[FILENAME] = (len(code), None, code.splitlines(True), FILENAME)
    namespace = {"__name__": "__oryx_parser__"}
    try:
        exec(compile(code, FILENAME, "exec"), namespace)
    except BaseException as e:
        short, text = describe(e, e.__traceback__)
        send({"fatal": short, "traceback": text})
        return

    parse = namespace.get("parse")
    if not callable(parse):
        send({"fatal": "The script must define a function parse(line, raw)", "traceback": ""})
        return
    problem = check_signature(parse)
    if problem:
        send({"fatal": problem, "traceback": ""})
        return

    setup = namespace.get("setup")
    if callable(setup):
        try:
            setup()
        except BaseException as e:
            short, text = describe(e, e.__traceback__)
            send({"fatal": "setup() failed — " + short, "traceback": text})
            return

    send({"ready": True, "version": "%d.%d.%d" % sys.version_info[:3]})

    for raw_line in _in:
        try:
            msg = json.loads(raw_line.decode("utf-8"))
        except Exception:
            continue
        mid = msg.get("id", "")
        try:
            raw = bytes.fromhex(msg.get("hex", ""))
            out = normalize(parse(msg.get("text", ""), raw))
            send({"id": mid, "out": out})
        except SystemExit as e:
            send({"id": mid, "error": "parse() called exit(%s) — ignored" % (e.code,), "traceback": ""})
        except BaseException as e:
            short, text = describe(e, e.__traceback__)
            send({"id": mid, "error": short, "traceback": text})


try:
    main()
finally:
    # Input closed (ORYX disconnected or exited): end now, even if the
    # script started threads that would otherwise keep Python alive
    sys.stderr.flush()
    os._exit(0)
