import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { save } from '@tauri-apps/plugin-dialog';
import { X, Braces, FileUp, FileDown, RotateCcw, Play, Search, Loader2 } from 'lucide-react';
import clsx from 'clsx';
import { useSettings } from '../contexts/SettingsContext';
import { parseInput } from '../utils/parser';
import { DEFAULT_PARSER_SCRIPT } from '../utils/parserTemplate';
import { PythonInfo, ParserTestResult, toParserError } from '../utils/parserTypes';

interface ParserPanelProps {
    isOpen: boolean;
    onClose: () => void;
}

const INDENT = '    ';

/** Inserts text at the caret, keeping the textarea's undo history where supported */
function insertText(el: HTMLTextAreaElement, text: string) {
    el.focus();
    if (!document.execCommand?.('insertText', false, text)) el.setRangeText(text, el.selectionStart, el.selectionEnd, 'end');
}

/** Monospace editor: line numbers, Tab / Shift+Tab indent, Enter keeps indentation */
function CodeEditor({ value, onChange }: { value: string; onChange: (v: string) => void }) {
    const taRef = useRef<HTMLTextAreaElement>(null);
    const gutterRef = useRef<HTMLDivElement>(null);
    const lineCount = value.split('\n').length;

    const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        const el = e.currentTarget;
        const { selectionStart: start, selectionEnd: end, value: v } = el;
        if (e.key === 'Tab') {
            e.preventDefault();
            const lineStart = v.lastIndexOf('\n', start - 1) + 1;
            const multiLine = v.slice(start, end).includes('\n');
            if (!e.shiftKey && !multiLine) {
                insertText(el, INDENT);
                return;
            }
            // Indent / dedent every selected line
            const block = v.slice(lineStart, end);
            const lines = block.split('\n');
            const changed = e.shiftKey
                ? lines.map(l => l.replace(/^( {1,4}|\t)/, ''))
                : lines.map(l => INDENT + l);
            el.setSelectionRange(lineStart, end);
            insertText(el, changed.join('\n'));
            el.setSelectionRange(lineStart, lineStart + changed.join('\n').length);
        } else if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault();
            const lineStart = v.lastIndexOf('\n', start - 1) + 1;
            const line = v.slice(lineStart, start);
            let indent = line.match(/^[ \t]*/)?.[0] ?? '';
            if (/:\s*(#.*)?$/.test(line)) indent += INDENT; // after "def …:", "if …:"
            insertText(el, '\n' + indent);
        }
    };

    return (
        <div className="flex h-72 rounded-lg border border-gray-200 dark:border-[#303339] bg-gray-50 dark:bg-[#1a1c20] overflow-hidden focus-within:ring-1 focus-within:ring-blue-500 shadow-inner">
            <div
                ref={gutterRef}
                aria-hidden="true"
                className="flex-shrink-0 overflow-hidden select-none py-2 pl-2 pr-2 text-right font-mono text-[12px] leading-5 text-gray-400 dark:text-gray-600 bg-gray-100/70 dark:bg-white/[0.02] border-r border-gray-200 dark:border-[#303339]"
            >
                {Array.from({ length: lineCount }, (_, i) => <div key={i}>{i + 1}</div>)}
            </div>
            <textarea
                ref={taRef}
                value={value}
                onChange={(e) => onChange(e.target.value)}
                onKeyDown={onKeyDown}
                onScroll={(e) => { if (gutterRef.current) gutterRef.current.scrollTop = e.currentTarget.scrollTop; }}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                wrap="off"
                className="flex-grow min-w-0 resize-none bg-transparent outline-none py-2 px-3 font-mono text-[12px] leading-5 text-gray-900 dark:text-gray-100 custom-scrollbar whitespace-pre"
                style={{ tabSize: 4 }}
            />
        </div>
    );
}

function Toggle({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint: string }) {
    return (
        <label className="flex items-center gap-3 group cursor-pointer">
            <input
                type="checkbox"
                checked={checked}
                onChange={(e) => onChange(e.target.checked)}
                className="w-4 h-4 rounded-md border-gray-300 text-blue-500 focus:ring-blue-500 dark:bg-[#1a1c20] dark:border-[#40444b] transition-all"
            />
            <div className="flex flex-col">
                <span className="text-xs font-bold text-gray-700 dark:text-gray-200 group-hover:text-blue-500 transition-colors">{label}</span>
                <span className="text-[10px] text-gray-400 dark:text-gray-500 italic">{hint}</span>
            </div>
        </label>
    );
}

const btn = 'flex items-center gap-1.5 px-3 py-1.5 bg-gray-100 dark:bg-gray-800 hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-300 rounded-lg text-xs font-bold border border-gray-200 dark:border-[#303339] transition-colors disabled:opacity-40 disabled:cursor-not-allowed';
const input = 'bg-gray-50 dark:bg-[#1a1c20] border border-gray-200 dark:border-[#303339] rounded-lg px-3 py-1.5 text-xs text-gray-900 dark:text-gray-100 outline-none focus:ring-1 focus:ring-blue-500 shadow-inner font-mono';

export function ParserPanel({ isOpen, onClose }: ParserPanelProps) {
    const {
        parserScript, setParserScript, parserEnabled, setParserEnabled,
        parserShowRaw, setParserShowRaw, parserPython, setParserPython,
    } = useSettings();

    // Edits stay in a draft until Save
    const [script, setScript] = useState(parserScript);
    const [enabled, setEnabled] = useState(parserEnabled);
    const [showRaw, setShowRaw] = useState(parserShowRaw);
    const [python, setPython] = useState(parserPython);

    const [detecting, setDetecting] = useState(false);
    const [detected, setDetected] = useState<{ info?: PythonInfo; error?: string } | null>(null);

    const [sampleMode, setSampleMode] = useState<'text' | 'hex'>('text');
    const [sample, setSample] = useState('TEMP:23.5,HUM:40\\r\\n');
    const [testing, setTesting] = useState(false);
    const [testResult, setTestResult] = useState<ParserTestResult | null>(null);
    const [sampleError, setSampleError] = useState<string | null>(null);

    const fileInputRef = useRef<HTMLInputElement>(null);

    const detect = async (path: string) => {
        setDetecting(true);
        try {
            setDetected({ info: await invoke<PythonInfo>('parser_detect', { custom: path.trim() || null }) });
        } catch (e) {
            setDetected({ error: toParserError(e).message });
        } finally {
            setDetecting(false);
        }
    };

    // Fresh draft (and interpreter check) each time the window opens
    useEffect(() => {
        if (!isOpen) return;
        setScript(parserScript);
        setEnabled(parserEnabled);
        setShowRaw(parserShowRaw);
        setPython(parserPython);
        setTestResult(null);
        setSampleError(null);
        detect(parserPython);
    }, [isOpen]); // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
        if (!isOpen) return;
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [isOpen, onClose]);

    if (!isOpen) return null;

    const sampleBytes = (): number[] => {
        if (sampleMode === 'hex') {
            const clean = sample.replace(/0x/gi, '').replace(/[\s,]/g, '');
            if (!/^([0-9a-fA-F]{2})*$/.test(clean)) throw new Error('Hex input must be pairs of hex digits, e.g. 02 41 42 03');
            return clean.match(/../g)?.map(h => parseInt(h, 16)) ?? [];
        }
        return parseInput(sample);
    };

    const runTest = async () => {
        let data: number[];
        try {
            data = sampleBytes();
            setSampleError(null);
        } catch (e) {
            setSampleError((e as Error).message);
            return;
        }
        setTesting(true);
        try {
            const text = new TextDecoder().decode(Uint8Array.from(data));
            const result = await invoke<ParserTestResult>('parser_test', { script, python: python.trim() || null, text, data });
            setTestResult(result);
            if (result.python) setDetected({ info: result.python });
        } catch (e) {
            setTestResult({ python: null, out: [], error: toParserError(e).message, traceback: null, stderr: [] });
        } finally {
            setTesting(false);
        }
    };

    const loadFile = (file: File) => {
        const reader = new FileReader();
        reader.onload = () => { if (typeof reader.result === 'string') setScript(reader.result.replace(/\r\n/g, '\n')); };
        reader.readAsText(file);
    };

    const saveFile = async () => {
        try {
            const path = await save({ defaultPath: 'oryx_parser.py', filters: [{ name: 'Python', extensions: ['py'] }] });
            if (!path) return;
            await invoke('write_to_file', { path, data: Array.from(new TextEncoder().encode(script)) });
        } catch (e) {
            console.error('Failed to save parser script:', e);
        }
    };

    const handleSave = () => {
        setParserScript(script);
        setParserEnabled(enabled);
        setParserShowRaw(showRaw);
        setParserPython(python.trim());
        onClose();
    };

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <div className="absolute inset-0 bg-black/40 backdrop-blur-sm transition-opacity" onClick={onClose} />

            <div className="relative bg-white dark:bg-[#25282e] w-full max-w-3xl rounded-xl shadow-2xl border border-gray-200 dark:border-[#303339] flex flex-col max-h-[92vh] overflow-hidden animate-in fade-in zoom-in duration-200">
                {/* Header */}
                <div className="px-6 py-4 border-b border-gray-100 dark:border-[#303339] flex items-center justify-between bg-gray-50/50 dark:bg-[#2a2d33]">
                    <div className="flex items-center gap-2">
                        <Braces size={20} className="text-blue-500" />
                        <h2 className="text-lg font-bold text-gray-800 dark:text-gray-100 italic tracking-tight">Parser</h2>
                        <span className="text-[10px] text-gray-400 dark:text-gray-500 ml-2">Python runs on every received line while connected</span>
                    </div>
                    <button onClick={onClose} className="p-1.5 hover:bg-gray-200 dark:hover:bg-gray-700 rounded-lg transition-colors text-gray-500 dark:text-gray-400">
                        <X size={20} />
                    </button>
                </div>

                <div className="p-6 overflow-y-auto custom-scrollbar space-y-6">
                    {/* Script */}
                    <section>
                        <div className="flex items-center justify-between mb-2 gap-2 flex-wrap">
                            <h3 className="text-sm font-bold uppercase text-gray-500 dark:text-gray-400 tracking-wider">Script</h3>
                            <div className="flex items-center gap-2">
                                <button onClick={() => fileInputRef.current?.click()} className={btn} title="Load a .py file into the editor">
                                    <FileUp size={13} /> Load .py
                                </button>
                                <button onClick={saveFile} className={btn} title="Save the editor contents to a .py file">
                                    <FileDown size={13} /> Save .py
                                </button>
                                <button
                                    onClick={() => { if (script === DEFAULT_PARSER_SCRIPT || window.confirm('Replace the script with the example template?')) setScript(DEFAULT_PARSER_SCRIPT); }}
                                    className={btn}
                                    title="Replace the script with the example template"
                                >
                                    <RotateCcw size={13} /> Reset to template
                                </button>
                                <input
                                    ref={fileInputRef}
                                    type="file"
                                    accept=".py,text/x-python,text/plain"
                                    className="hidden"
                                    onChange={(e) => { const f = e.target.files?.[0]; if (f) loadFile(f); e.target.value = ''; }}
                                />
                            </div>
                        </div>
                        <CodeEditor value={script} onChange={setScript} />
                        <p className="text-[10px] text-gray-400 dark:text-gray-500 italic mt-1.5">
                            Define <code className="font-mono not-italic">parse(line, raw)</code> returning a string, a list of strings, or None. Optional <code className="font-mono not-italic">setup()</code> runs once on connect.
                        </p>
                    </section>

                    {/* Options */}
                    <section className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                        <Toggle checked={enabled} onChange={setEnabled} label="Enable parser" hint="Start the script when you connect" />
                        <Toggle checked={showRaw} onChange={setShowRaw} label="Show raw lines" hint="Off: show only parsed output and errors" />
                    </section>

                    {/* Interpreter */}
                    <section>
                        <h3 className="text-sm font-bold uppercase text-gray-500 dark:text-gray-400 mb-2 tracking-wider">Python interpreter</h3>
                        <div className="flex gap-2">
                            <input
                                type="text"
                                value={python}
                                onChange={(e) => setPython(e.target.value)}
                                placeholder="Auto-detect (py -3, python3, python)"
                                className={clsx(input, 'flex-grow')}
                            />
                            <button onClick={() => detect(python)} disabled={detecting} className={btn} title="Find Python and show its version">
                                {detecting ? <Loader2 size={13} className="animate-spin" /> : <Search size={13} />} Detect
                            </button>
                        </div>
                        <p className={clsx('text-[11px] mt-1.5 font-mono break-all', detected?.error ? 'text-red-600 dark:text-red-400' : 'text-gray-500 dark:text-gray-400')}>
                            {detecting ? 'Looking for Python…'
                                : detected?.info ? `Python ${detected.info.version} — ${detected.info.path}`
                                : detected?.error ?? ''}
                        </p>
                    </section>

                    {/* Test */}
                    <section>
                        <h3 className="text-sm font-bold uppercase text-gray-500 dark:text-gray-400 mb-2 tracking-wider">Test</h3>
                        <div className="flex gap-2">
                            <div className="flex items-center rounded-lg bg-gray-100 dark:bg-white/5 p-0.5 border border-gray-200 dark:border-[#303339]">
                                {(['text', 'hex'] as const).map(m => (
                                    <button
                                        key={m}
                                        onClick={() => { setSampleMode(m); setSampleError(null); }}
                                        className={clsx(
                                            'px-2 py-1 rounded-md text-[10px] font-bold uppercase tracking-wide transition-all',
                                            sampleMode === m
                                                ? 'bg-white dark:bg-[#2b2d31] text-blue-600 dark:text-blue-400 shadow-sm'
                                                : 'text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200',
                                        )}
                                    >
                                        {m}
                                    </button>
                                ))}
                            </div>
                            <input
                                type="text"
                                value={sample}
                                onChange={(e) => setSample(e.target.value)}
                                onKeyDown={(e) => { if (e.key === 'Enter') runTest(); }}
                                placeholder={sampleMode === 'hex' ? '02 41 42 43 03' : 'TEMP:23.5,HUM:40\\r\\n'}
                                className={clsx(input, 'flex-grow')}
                            />
                            <button
                                onClick={runTest}
                                disabled={testing}
                                className="flex items-center gap-1.5 px-4 py-1.5 bg-blue-500 hover:bg-blue-600 text-white rounded-lg text-xs font-bold transition-all shadow-sm disabled:opacity-60"
                            >
                                {testing ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} fill="white" strokeWidth={0} />} Run test
                            </button>
                        </div>
                        <p className="text-[10px] text-gray-400 dark:text-gray-500 italic mt-1">
                            {sampleMode === 'text' ? 'Escapes like \\r\\n and \\xFF are allowed. ' : ''}Runs the script once through the same harness used while connected — no connection needed.
                        </p>
                        {sampleError && <p className="text-[11px] text-red-600 dark:text-red-400 mt-1">{sampleError}</p>}

                        {testResult && (
                            <div className="mt-3 rounded-lg border border-gray-200 dark:border-[#303339] bg-gray-50 dark:bg-[#1a1c20] p-3 font-mono text-[11px] leading-snug space-y-1 max-h-60 overflow-auto custom-scrollbar select-text">
                                {testResult.out.map((l, i) => (
                                    <div key={`o${i}`} className="text-cyan-700 dark:text-cyan-300 whitespace-pre-wrap break-all">» {l}</div>
                                ))}
                                {testResult.stderr.map((l, i) => (
                                    <div key={`s${i}`} className="text-amber-700 dark:text-amber-400 whitespace-pre-wrap break-all">[print] {l}</div>
                                ))}
                                {testResult.error && (
                                    <div className="text-red-600 dark:text-red-400 whitespace-pre-wrap break-all font-bold">✕ {testResult.error}</div>
                                )}
                                {testResult.traceback && (
                                    <pre className="text-red-700 dark:text-red-300 whitespace-pre-wrap break-all">{testResult.traceback.replace(/\n+$/, '')}</pre>
                                )}
                                {!testResult.error && testResult.out.length === 0 && (
                                    <div className="text-gray-500 dark:text-gray-400 italic">parse() returned nothing — this line would not be logged.</div>
                                )}
                            </div>
                        )}
                    </section>
                </div>

                {/* Footer */}
                <div className="px-6 py-4 border-t border-gray-100 dark:border-[#303339] bg-gray-50/50 dark:bg-[#2a2d33] flex justify-end gap-2">
                    <button
                        onClick={onClose}
                        className="px-5 py-2 bg-gray-100 dark:bg-gray-800 hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-300 rounded-lg text-sm font-bold border border-gray-200 dark:border-[#303339] transition-colors"
                    >
                        Cancel
                    </button>
                    <button
                        onClick={handleSave}
                        className="px-6 py-2 bg-blue-500 hover:bg-blue-600 text-white rounded-lg text-sm font-bold transition-all shadow-lg shadow-blue-500/20 active:scale-95"
                    >
                        Save
                    </button>
                </div>
            </div>
        </div>
    );
}
