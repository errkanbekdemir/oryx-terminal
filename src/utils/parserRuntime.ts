// Live JavaScript parser: the user's script runs in a Web Worker, one per
// connection, and its parse(line, raw) is called on every completed RX line.
//
// The worker is created from a blob holding HARNESS followed by the user's
// script, so the script's top-level functions and variables live in the
// worker's global scope and error line numbers map 1:1 onto the editor
// (HARNESS_LINES is subtracted). A worker has no DOM and no access to Tauri,
// and terminate() stops it even inside an endless loop.
//
// feed() never blocks: lines go to the worker until QUEUE_CAPACITY are
// unanswered, after that they are skipped and counted, so the raw terminal
// display never waits on the script.

import { ParserError, ParserFeedLine, ParserOutputItem, ParserTestResult, toParserError } from './parserTypes';

/** Lines handed to the worker and not answered yet; beyond this new lines are skipped */
const QUEUE_CAPACITY = 1000;
/** One parse() call taking longer than this logs a warning… */
const SLOW_WARN_MS = 1000;
/** …and longer than this stops the parser (it is presumed hung) */
const HANG_LIMIT_MS = 5000;
/** Loading the script plus setup() */
const STARTUP_LIMIT_MS = 10000;
/** On disconnect, lines already handed over still get parsed for this long */
const DRAIN_LIMIT_MS = 1000;
const DROP_REPORT_MS = 10000;
/** "parse() is slow" warnings at most this often */
const SLOW_WARN_EVERY_MS = 10000;
const WATCHDOG_MS = 200;

/** Name the script has in error messages and stack traces */
const SCRIPT_NAME = 'parser.js';

// Runs inside the worker, before the user's script. Everything is wrapped in
// one function so the script can't see or clobber the harness's names; the
// browser functions it needs are captured before the script runs.
// Protocol (postMessage):
//   in : {type:'start'}                → out: {type:'ready'} | {type:'fatal', message, traceback}
//   in : {type:'feed', lines:[{id, ts, text, data: Uint8Array}]}
//   out: {type:'batch', items:[{id, ts, out, error, traceback}], logs:[string]}
// Every fed line gets an item (out may be empty): the UI holds the source
// line's log-file entry until its answer arrives, to keep the file in order.
const HARNESS = String.raw`(function () {
  "use strict";
  var post = self.postMessage.bind(self);
  var setT = self.setTimeout.bind(self);
  var clearT = self.clearTimeout.bind(self);
  var nowMs = Date.now;
  var decoder = new TextDecoder();
  var MAX_LINES = 200, MAX_CHARS = 4000, BATCH_MS = 30, BATCH_MAX = 256;
  var LOGS_PER_SEC = 50, ERRORS_PER_SEC = 10;
  var HARNESS_LINES = __HARNESS_LINES__;
  var scriptUrl = String(self.location.href);
  var items = [], logs = [], flushTimer = 0, lastFlush = nowMs();
  var loadError = null, userParse = null, ready = false;
  var queue = [], qHead = 0, running = false;

  // ─── No network: the script must not be able to send received data anywhere.
  // Removed from the global object and its prototypes before the script runs.
  function unavailable(what) {
    return function () { throw new Error(what + " is not available in the parser"); };
  }
  function replace(obj, name, value) {
    for (var p = obj; p; p = Object.getPrototypeOf(p)) {
      try { if (Object.prototype.hasOwnProperty.call(p, name)) delete p[name]; } catch (e) {}
    }
    try { Object.defineProperty(obj, name, { value: value, writable: false, configurable: false }); } catch (e) {}
  }
  ["fetch", "XMLHttpRequest", "WebSocket", "WebSocketStream", "EventSource", "WebTransport", "importScripts",
   "Worker", "SharedWorker", "BroadcastChannel", "caches", "FontFace", "fonts"].forEach(function (n) { replace(self, n, undefined); });
  if (self.navigator) ["serviceWorker", "sendBeacon"].forEach(function (n) { replace(self.navigator, n, undefined); });
  // Code from strings could reach them again some other way (e.g. import())
  var noEval = unavailable("Running code from a string (eval, new Function)");
  noEval.prototype = Function.prototype; // "f instanceof Function" keeps working
  [function () {}, async function () {}, function* () {}, async function* () {}].forEach(function (f) {
    try { Object.defineProperty(Object.getPrototypeOf(f), "constructor", { value: noEval, writable: false, configurable: false }); } catch (e) {}
  });
  replace(self, "eval", noEval);
  replace(self, "Function", noEval);
  ["setTimeout", "setInterval"].forEach(function (k) {
    var orig = self[k];
    replace(self, k, function (fn) {
      if (typeof fn !== "function") throw new TypeError(k + "() needs a function, code in a string is not run");
      return orig.apply(self, arguments);
    });
  });

  function flush() {
    if (flushTimer) { clearT(flushTimer); flushTimer = 0; }
    lastFlush = nowMs();
    if (items.length || logs.length) {
      post({ type: "batch", items: items, logs: logs });
      items = []; logs = [];
    }
  }
  function scheduleFlush() { if (!flushTimer) flushTimer = setT(flush, BATCH_MS); }

  // At most perSec per one-second window; how many were held back is reported
  function throttle(perSec, hiddenText) {
    var start = 0, shown = 0, hidden = 0, timer = 0;
    function report() {
      timer = 0;
      if (hidden > 0) { logs.push(hidden + hiddenText); scheduleFlush(); }
      start = nowMs(); shown = 0; hidden = 0;
    }
    return function allow() {
      if (nowMs() - start >= 1000) { if (timer) { clearT(timer); timer = 0; } report(); }
      if (shown < perSec) { shown++; return true; }
      hidden++;
      if (!timer) timer = setT(report, Math.max(0, 1000 - (nowMs() - start)));
      return false;
    };
  }
  var allowLog = throttle(LOGS_PER_SEC, " more lines of parser output were not shown");
  var allowError = throttle(ERRORS_PER_SEC, " more parser errors were not shown (at most " + ERRORS_PER_SEC + " per second)");

  function clip(s) {
    return s.length > MAX_CHARS ? s.slice(0, MAX_CHARS) + " … (truncated, " + s.length + " characters)" : s;
  }

  function addLog(text) {
    var lines = String(text).split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      if (lines[i] === "" && lines.length > 1) continue;
      if (allowLog()) logs.push(clip(lines[i]));
    }
    scheduleFlush();
  }

  // ─── Errors: locations and stack traces in terms of the user's script ─────
  function escapeRe(s) { return s.replace(/[.*+?^$|()[\]{}\\]/g, "\\$&"); }
  var locRe = new RegExp(escapeRe(scriptUrl) + ":(\\d+):(\\d+)");

  /** User-script line of a stack frame, or 0 (harness / native / elsewhere) */
  function frameLine(frame) {
    var m = locRe.exec(frame);
    if (!m) return 0;
    var line = Number(m[1]) - HARNESS_LINES;
    return line > 0 ? line : 0;
  }
  function mapFrame(frame) {
    return frame.replace(new RegExp(locRe.source, "g"), function (_, l, c) {
      return "__NAME__:" + (Number(l) - HARNESS_LINES) + ":" + c;
    });
  }

  /** {message: "line N: TypeError: …", traceback} with harness frames left out */
  function describe(e) {
    var head, stack = "";
    if (e instanceof Error || (e && typeof e === "object" && "message" in e && "stack" in e)) {
      head = (e.name || "Error") + ": " + e.message;
      stack = typeof e.stack === "string" ? e.stack : "";
    } else {
      head = "Uncaught " + inspect(e);
    }
    var lines = stack.split("\n");
    // V8: "Name: msg" then "    at f (url:l:c)"; WebKit: only "f@url:l:c" lines
    var v8 = lines.some(function (l) { return /^\s+at\s/.test(l); });
    var frames = lines.filter(function (l) { return v8 ? /^\s+at\s/.test(l) : l.trim() !== ""; });
    var last = -1;
    for (var i = 0; i < frames.length; i++) if (frameLine(frames[i])) last = i;
    var kept = [];
    for (var j = 0; j <= last; j++) {
      // Harness frames (inside the script's range but at line ≤ 0) are dropped
      if (locRe.test(frames[j]) && !frameLine(frames[j])) continue;
      var f = mapFrame(frames[j]);
      kept.push(v8 ? f : "    at " + f);
    }
    // Innermost frame in the user's script
    var where = 0;
    for (var k = 0; k <= last && !where; k++) where = frameLine(frames[k]);
    return {
      message: clip((where ? "line " + where + ": " : "") + head),
      traceback: kept.length ? head + "\n" + kept.join("\n") : "",
    };
  }

  function inspect(v) {
    if (typeof v === "string") return v;
    if (v instanceof Error) return describe(v).traceback || describe(v).message;
    if (v instanceof Uint8Array) return "Uint8Array [" + Array.from(v, function (b) { return (b < 16 ? "0" : "") + b.toString(16); }).join(" ") + "]";
    if (v === undefined || typeof v === "function" || typeof v === "symbol") return String(v);
    try {
      var s = JSON.stringify(v, function (_, x) { return typeof x === "bigint" ? x.toString() : x; });
      return s === undefined ? String(v) : s;
    } catch (err) { return String(v); }
  }

  // console.* → parser messages
  var con = {};
  ["log", "info", "warn", "error", "debug", "trace"].forEach(function (k) {
    con[k] = function () { addLog(Array.prototype.map.call(arguments, inspect).join(" ")); };
  });
  Object.defineProperty(self, "console", { value: con, writable: true, configurable: true });

  // Errors outside parse() (timers, top level while loading)
  self.addEventListener("error", function (ev) {
    ev.preventDefault();
    var err = ev.error !== undefined && ev.error !== null ? ev.error
      : { name: "Error", message: String(ev.message || "error").replace(/^Uncaught\s+/, ""), stack: "" };
    if (!ready && !loadError) {
      loadError = describe(err);
      if (!loadError.message.startsWith("line ") && ev.lineno > HARNESS_LINES) loadError.message = "line " + (ev.lineno - HARNESS_LINES) + ": " + loadError.message;
    } else if (ready) {
      addLog("Uncaught error — " + describe(err).message);
    }
  });
  self.addEventListener("unhandledrejection", function (ev) {
    ev.preventDefault();
    addLog("Unhandled promise rejection — " + describe(ev.reason).message);
  });

  // ─── parse() result → output lines ─────────────────────────────────────────
  function toText(v) {
    if (typeof v === "string") return v;
    if (v instanceof Uint8Array || v instanceof ArrayBuffer) return decoder.decode(v);
    return inspect(v);
  }
  function normalize(r) {
    var out = [];
    if (r === null || r === undefined) return out;
    var list = (typeof r === "string" || r instanceof Uint8Array || typeof r !== "object" || typeof r[Symbol.iterator] !== "function") ? [r] : r;
    for (var item of list) {
      if (item === null || item === undefined) continue;
      var pieces = toText(item).split(/\r\n|\r|\n/);
      for (var i = 0; i < pieces.length; i++) {
        if (pieces[i] === "") continue;
        if (out.length === MAX_LINES) {
          out.push("… more lines not shown (parse() may return at most " + MAX_LINES + " lines per call)");
          return out;
        }
        out.push(clip(pieces[i]));
      }
    }
    return out;
  }

  function isThenable(v) { return v !== null && (typeof v === "object" || typeof v === "function") && typeof v.then === "function"; }

  async function pump() {
    if (running) return;
    running = true;
    while (qHead < queue.length) {
      var line = queue[qHead];
      queue[qHead++] = undefined;
      var item = { id: line.id, ts: line.ts, out: [], error: null, traceback: null };
      try {
        var r = userParse(line);
        if (isThenable(r)) r = await r;
        item.out = normalize(r);
      } catch (e) {
        if (allowError()) {
          var d = describe(e);
          item.error = d.message;
          item.traceback = d.traceback || null;
        }
      }
      items.push(item);
      if (items.length >= BATCH_MAX || nowMs() - lastFlush >= BATCH_MS) flush();
    }
    queue = []; qHead = 0;
    running = false;
    flush();
  }

  async function start(lookup) {
    if (loadError) { post({ type: "fatal", message: loadError.message, traceback: loadError.traceback }); return; }
    var user;
    try { user = lookup(); } catch (e) { var d0 = describe(e); post({ type: "fatal", message: d0.message, traceback: d0.traceback }); return; }
    // parseBytes (raw chunks, before line splitting) wins over parse (lines)
    var pb = user.parseBytes, pl = user.parse, mode;
    if (typeof pb === "function") {
      mode = "bytes";
      userParse = function (l) { return pb(l.data, { time: l.time, byteMs: l.byteMs }); };
    } else if (typeof pl === "function") {
      mode = "lines";
      userParse = function (l) { return pl(l.text, l.data); };
    } else {
      post({ type: "fatal", message: "The script must define a function parse(line, raw) or parseBytes(chunk, ctx)", traceback: "" });
      return;
    }
    if (typeof user.setup === "function") {
      try {
        var s = user.setup();
        if (isThenable(s)) await s;
      } catch (e) {
        var d = describe(e);
        flush();
        post({ type: "fatal", message: "setup() failed — " + d.message, traceback: d.traceback });
        return;
      }
    }
    ready = true;
    flush();
    post({ type: "ready", mode: mode });
  }

  self.__oryxInit = function (lookup) {
    delete self.__oryxInit;
    self.addEventListener("message", function (ev) {
      var m = ev.data;
      if (m.type === "start") start(lookup);
      else if (m.type === "feed" && ready) {
        for (var i = 0; i < m.lines.length; i++) queue.push(m.lines[i]);
        pump();
      }
    });
  };
})();
// parse / parseBytes / setup are looked up by name when the session starts,
// after the script below has run: they may be functions, or let/const bindings
self.__oryxInit(function () { return { parse: typeof parse === "undefined" ? undefined : parse, parseBytes: typeof parseBytes === "undefined" ? undefined : parseBytes, setup: typeof setup === "undefined" ? undefined : setup }; });
`;

const HARNESS_LINES = HARNESS.split('\n').length - 1;
const HARNESS_SOURCE = HARNESS
    .replace('__HARNESS_LINES__', String(HARNESS_LINES))
    .replace('__NAME__', SCRIPT_NAME);

/** A syntax error (the script never ran) as reported on the Worker object */
function loadErrorFromEvent(e: ErrorEvent, script: string): ParserError {
    const message = String(e.message || 'The script could not be loaded').replace(/^Uncaught\s+/, '');
    const line = e.lineno - HARNESS_LINES;
    if (!(line > 0)) return { message, traceback: '' };
    const src = script.split('\n')[line - 1] ?? '';
    let traceback = `${SCRIPT_NAME}, line ${line}\n    ${src.replace(/\t/g, ' ')}`;
    if (e.colno > 0) traceback += `\n    ${' '.repeat(Math.max(0, e.colno - 1))}^`;
    traceback += `\n${message}`;
    return { message: `line ${line}: ${message}`, traceback };
}

// Browser globals the harness needs. A top-level function / var with one of
// these names replaces the global for the whole worker (declarations are
// hoisted above the harness), so the parser could not even report back.
const RESERVED_NAMES = new Set([
    'self', 'globalThis', 'postMessage', 'addEventListener', 'setTimeout', 'clearTimeout',
    'location', 'Date', 'TextDecoder', 'Uint8Array', 'ArrayBuffer', 'Array', 'Object', 'String',
    'Number', 'Symbol', 'Error', 'TypeError', 'RegExp', 'JSON', 'Math', '__oryxInit',
    // Removed or replaced by the harness (no network, no code from strings)
    'setInterval', 'eval', 'Function', 'fetch', 'XMLHttpRequest', 'WebSocket', 'WebSocketStream',
    'EventSource', 'WebTransport', 'importScripts', 'Worker', 'SharedWorker', 'BroadcastChannel', 'caches', 'FontFace', 'fonts',
]);

// import(...), also with comments in between: /* */, // and the HTML-like
// <!-- / --> that classic scripts accept, ended by any JS line terminator
const IMPORT_CALL = /(?<![\w$.])import(?:\s|\/\*[\s\S]*?\*\/|(?:\/\/|<!--|-->)[^\n\r\u2028\u2029]*)*\(/;

function scriptError(lines: string[], i: number, text: string): ParserError {
    const message = `line ${i + 1}: ${text}`;
    return { message, traceback: `${SCRIPT_NAME}, line ${i + 1}\n    ${lines[i].replace(/\t/g, ' ').trimEnd()}\n${message}` };
}

/** Problems found before running: top-level (unindented) declarations that
 *  would break the worker, and import(), which could load code from the network */
function checkScript(script: string): ParserError | null {
    const lines = script.split('\n');
    const decl = /^(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)|^(?:var|let|const|class)\s+([A-Za-z_$][\w$]*)/;
    for (let i = 0; i < lines.length; i++) {
        const m = decl.exec(lines[i]);
        const name = m && (m[1] ?? m[2]);
        if (name && RESERVED_NAMES.has(name)) {
            return scriptError(lines, i, `"${name}" is a built-in name the parser reserves, please rename it`);
        }
    }
    const imp = IMPORT_CALL.exec(script);
    if (imp) {
        const i = script.slice(0, imp.index).split('\n').length - 1;
        return scriptError(lines, i, 'import() is not available in the parser (no network or file access)');
    }
    return null;
}

export interface ParserHandlers {
    /** parse() results, in feed order */
    onOutput: (items: ParserOutputItem[]) => void;
    /** console output of the script and messages from ORYX */
    onLog: (text: string) => void;
    /** The parser stopped by itself (hung); not called after stop() */
    onExit: (error: string) => void;
}

interface BatchMessage { type: 'batch'; items: ParserOutputItem[]; logs: string[] }
type WorkerMessage = BatchMessage | { type: 'ready'; mode: ParserMode } | { type: 'fatal'; message: string; traceback: string };

/** 'lines': parse(line, raw) per finished line; 'bytes': parseBytes(chunk, ctx)
 *  per chunk as read from the port, before any line splitting */
export type ParserMode = 'lines' | 'bytes';

export class ParserSession {
    /** Known once start() resolved */
    mode: ParserMode = 'lines';
    private readonly worker: Worker;
    private readonly url: string;
    private readonly handlers: ParserHandlers;
    /** Unanswered lines, id → display timestamp, oldest first */
    private readonly pending = new Map<string, string>();
    private lastHeard = 0;
    private slowWarned = false;
    private lastSlowWarn = -Infinity;
    private dropped = 0;
    private reported = 0;
    private lastDropReport = Date.now();
    private watchdog = 0;
    private stopped = false;
    private dead = false;

    private constructor(script: string, handlers: ParserHandlers) {
        this.handlers = handlers;
        this.url = URL.createObjectURL(new Blob([HARNESS_SOURCE + script], { type: 'text/javascript' }));
        this.worker = new Worker(this.url, { name: 'oryx-parser' });
    }

    /** Loads the script and runs setup(); rejects with a ParserError */
    static start(script: string, handlers: ParserHandlers): Promise<ParserSession> {
        return new Promise((resolve, reject) => {
            const problem = checkScript(script);
            if (problem) { reject(problem); return; }
            let s: ParserSession;
            try {
                s = new ParserSession(script, handlers);
            } catch (e) {
                reject({ message: `Could not start the parser: ${toParserError(e).message}`, traceback: '' });
                return;
            }
            let ready = false;
            const fail = (err: ParserError) => {
                clearTimeout(timer);
                s.kill();
                reject(err);
            };
            const timer = setTimeout(() => fail({
                message: `The script did not finish loading within ${STARTUP_LIMIT_MS / 1000} s — is setup() blocking?`,
                traceback: '',
            }), STARTUP_LIMIT_MS);

            s.worker.onerror = (e) => {
                e.preventDefault();
                if (ready) handlers.onLog(`Uncaught error — ${String(e.message).replace(/^Uncaught\s+/, '')}`);
                else fail(loadErrorFromEvent(e, script));
            };
            s.worker.onmessage = (m: MessageEvent<WorkerMessage>) => {
                const d = m.data;
                if (d.type === 'batch') s.handleBatch(d);
                else if (d.type === 'fatal' && !ready) fail({ message: d.message, traceback: d.traceback });
                else if (d.type === 'ready' && !ready) {
                    ready = true;
                    s.mode = d.mode;
                    clearTimeout(timer);
                    s.watchdog = window.setInterval(() => s.check(), WATCHDOG_MS);
                    resolve(s);
                }
            };
            s.worker.postMessage({ type: 'start' });
        });
    }

    private get fnName() { return this.mode === 'bytes' ? 'parseBytes()' : 'parse()'; }

    private handleBatch(d: BatchMessage) {
        if (this.dead) return;
        this.lastHeard = Date.now();
        this.slowWarned = false;
        for (const item of d.items) this.pending.delete(item.id);
        if (d.items.length > 0) this.handlers.onOutput(d.items);
        for (const text of d.logs) this.handlers.onLog(text);
        if (this.stopped && this.pending.size === 0) this.kill();
    }

    /** Hands finished RX lines to the script. Never waits. */
    feed(lines: ParserFeedLine[]) {
        if (this.dead || this.stopped) return;
        const send: { id: string; ts: string; text: string; data: Uint8Array; time: number; byteMs: number }[] = [];
        const transfer: ArrayBuffer[] = [];
        for (const line of lines) {
            if (this.pending.size >= QUEUE_CAPACITY) {
                if (++this.dropped === 1) this.handlers.onLog('Parser is falling behind, skipping messages so the terminal keeps up');
                continue;
            }
            if (this.pending.size === 0) this.lastHeard = Date.now();
            this.pending.set(line.id, line.ts);
            const data = Uint8Array.from(line.data);
            send.push({ id: line.id, ts: line.ts, text: line.text, data, time: line.time ?? Date.now(), byteMs: line.byteMs ?? 0 });
            transfer.push(data.buffer);
        }
        if (send.length > 0) this.worker.postMessage({ type: 'feed', lines: send }, transfer);
    }

    private check() {
        if (this.dead) return;
        const now = Date.now();
        if (!this.stopped && now - this.lastDropReport >= DROP_REPORT_MS) {
            this.lastDropReport = now;
            if (this.dropped > this.reported) {
                this.handlers.onLog(`Parser is falling behind, ${this.dropped - this.reported} messages skipped`);
                this.reported = this.dropped;
            }
        }
        if (this.pending.size === 0) return;
        const waited = now - this.lastHeard;
        if (waited >= HANG_LIMIT_MS) {
            if (this.stopped) { this.kill(); return; }
            this.kill();
            this.handlers.onExit(`${this.fnName} did not return within ${HANG_LIMIT_MS / 1000} s, so the parser was stopped. Reconnect to restart it.`);
        } else if (waited >= SLOW_WARN_MS && !this.slowWarned) {
            this.slowWarned = true;
            if (now - this.lastSlowWarn >= SLOW_WARN_EVERY_MS) {
                this.lastSlowWarn = now;
                const ts = this.pending.values().next().value;
                this.handlers.onLog(`${this.fnName} is taking more than ${SLOW_WARN_MS / 1000} s on the ${this.mode === 'bytes' ? 'data' : 'line'} from ${ts}`);
            }
        }
    }

    /** Ends the session; lines already handed over still get parsed for up
     *  to DRAIN_LIMIT_MS. Returns how many lines were skipped this session. */
    stop(): number {
        if (!this.stopped && !this.dead) {
            this.stopped = true;
            if (this.pending.size === 0) this.kill();
            else setTimeout(() => this.kill(), DRAIN_LIMIT_MS);
        }
        return this.dropped;
    }

    /** Ends the worker right away */
    kill() {
        if (this.dead) return;
        this.dead = true;
        this.stopped = true;
        clearInterval(this.watchdog);
        this.worker.terminate();
        URL.revokeObjectURL(this.url);
    }
}

/** Runs the script once on one sample, the same way as while connected */
export async function testParser(script: string, text: string, data: number[]): Promise<ParserTestResult> {
    const logs: string[] = [];
    let settle: (r: Omit<ParserTestResult, 'stderr'>) => void = () => {};
    const done = new Promise<Omit<ParserTestResult, 'stderr'>>(res => { settle = res; });
    let session: ParserSession;
    try {
        session = await ParserSession.start(script, {
            onOutput: (items) => {
                const it = items[0];
                // Let console output from the same call arrive too
                setTimeout(() => settle({ out: it.out, error: it.error, traceback: it.traceback }), 50);
            },
            onLog: (t) => logs.push(t),
            onExit: (error) => settle({ out: [], error, traceback: null }),
        });
    } catch (e) {
        const err = toParserError(e);
        return { out: [], error: err.message, traceback: err.traceback || null, stderr: logs };
    }
    session.feed([{ id: 'test', ts: '', text, data }]);
    const result = await done;
    session.kill();
    return { ...result, stderr: logs };
}
