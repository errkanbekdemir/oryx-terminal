// Types for the live JavaScript parser (src/utils/parserRuntime.ts)

/** Error from loading or running the script; `traceback` may be empty */
export interface ParserError {
    message: string;
    traceback: string;
}

export interface ParserTestResult {
    out: string[];
    error: string | null;
    traceback: string | null;
    /** console output of the script */
    stderr: string[];
}

/** One finished RX line (or, for parseBytes, one raw chunk) handed to the parser */
export interface ParserFeedLine {
    id: string;
    ts: string;
    text: string;
    data: number[];
    /** parseBytes ctx: when the port read the chunk (ms since epoch) and the wire time per byte */
    time?: number;
    byteMs?: number;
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

/** Shown in the status bar: 'running' while parsing, 'failed' if it could not start or stopped */
export type ParserStatus =
    | { state: 'off' }
    | { state: 'running'; lastError?: ParserError }
    | { state: 'failed'; error: ParserError };

/** Errors arrive as ParserError objects, Error objects, or plain strings */
export function toParserError(e: unknown): ParserError {
    if (e && typeof e === 'object' && 'message' in e) {
        const o = e as { message: unknown; traceback?: unknown };
        return { message: String(o.message), traceback: typeof o.traceback === 'string' ? o.traceback : '' };
    }
    return { message: String(e), traceback: '' };
}
