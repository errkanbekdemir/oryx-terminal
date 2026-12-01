// Types for the live Python parser (src-tauri/src/parser_runner.rs)

export interface PythonInfo {
    path: string;
    version: string;
}

/** Error returned by the parser commands; `traceback` may be empty */
export interface ParserError {
    message: string;
    traceback: string;
}

export interface ParserStartInfo {
    session: number;
    python: PythonInfo;
}

export interface ParserTestResult {
    python: PythonInfo | null;
    out: string[];
    error: string | null;
    traceback: string | null;
    stderr: string[];
}

/** One finished RX line handed to the parser */
export interface ParserFeedLine {
    id: string;
    ts: string;
    text: string;
    data: number[];
}

/** Result of parse() for one line */
export interface ParserOutputItem {
    /** The ParserFeedLine id this answers */
    id: string;
    ts: string;
    out: string[];
    error: string | null;
    traceback: string | null;
}

/** Output is batched by the backend so a fast stream can't flood the UI */
export interface ParserOutputEvent {
    session: number;
    items: ParserOutputItem[];
}

export interface ParserLogEvent {
    session: number;
    kind: 'stderr' | 'warning';
    text: string;
}

export interface ParserExitEvent {
    session: number;
    error: string;
}

/** Shown in the status bar: 'running' while parsing, 'failed' if it could not start or crashed */
export type ParserStatus =
    | { state: 'off' }
    | { state: 'running'; version: string; lastError?: ParserError }
    | { state: 'failed'; error: ParserError };

/** Command errors arrive as ParserError objects, or as plain strings */
export function toParserError(e: unknown): ParserError {
    if (e && typeof e === 'object' && 'message' in e) {
        const o = e as { message: unknown; traceback?: unknown };
        return { message: String(o.message), traceback: typeof o.traceback === 'string' ? o.traceback : '' };
    }
    return { message: String(e), traceback: '' };
}
