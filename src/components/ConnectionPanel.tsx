import { useState, useEffect, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getVersion } from '@tauri-apps/api/app';
import { RefreshCw, Play, Square, Settings as SettingsIcon, ChevronDown, Radar, Eye, EyeOff, Braces } from 'lucide-react';
import { useSettings } from '../contexts/SettingsContext';

interface SerialPortInfo {
    port_name: string;
    description: string;
}

interface DiscoveredShare {
    name: string;
    host: string;
    address: string;
    serial_port: string;
    baud: string;
}

type ConnMode = 'serial' | 'remote';

const readLocal = <T,>(key: string, fallback: T): T => {
    try {
        const v = localStorage.getItem(key);
        return v ? JSON.parse(v) : fallback;
    } catch {
        return fallback;
    }
};

interface ConnectionPanelProps {
    isConnected: boolean;
    isReconnecting: boolean;
    onConnect: (port: string, baud: number) => void;
    onConnectRemote: (address: string, token: string) => Promise<void>;
    onCancelConnect: () => void;
    onDisconnect: () => void;
    onOpenSettings: () => void;
    onOpenParser: () => void;
    /** Shows a marker on the PARSER button when the parser will run on connect */
    parserEnabled: boolean;
}

export function ConnectionPanel({
    isConnected, isReconnecting, onConnect, onConnectRemote, onCancelConnect, onDisconnect, onOpenSettings,
    onOpenParser, parserEnabled,
}: ConnectionPanelProps) {
    const [mode, setMode] = useState<ConnMode>(() => readLocal('oryx_connMode', 'serial'));
    const [remoteAddress, setRemoteAddress] = useState<string>(() => readLocal('oryx_remoteAddress', ''));
    const [remoteToken, setRemoteToken] = useState<string>(() => readLocal('oryx_remoteToken', ''));
    const [shares, setShares] = useState<DiscoveredShare[]>([]);
    const [scanning, setScanning] = useState(false);
    const [isShareListOpen, setIsShareListOpen] = useState(false);
    // Remote handshake can take several seconds (unreachable host → timeout)
    const [connecting, setConnecting] = useState(false);
    const parserLocked = isConnected || isReconnecting || connecting;
    const [showToken, setShowToken] = useState(false);
    // Re-hide once connected so the token isn't left on screen (screen sharing etc.)
    useEffect(() => {
        if (isConnected) setShowToken(false);
    }, [isConnected]);

    const connectRemote = async () => {
        setConnecting(true);
        try {
            await onConnectRemote(remoteAddress, remoteToken);
        } finally {
            setConnecting(false);
        }
    };

    useEffect(() => {
        try {
            localStorage.setItem('oryx_connMode', JSON.stringify(mode));
            localStorage.setItem('oryx_remoteAddress', JSON.stringify(remoteAddress));
            localStorage.setItem('oryx_remoteToken', JSON.stringify(remoteToken));
        } catch { /* ignore */ }
    }, [mode, remoteAddress, remoteToken]);

    const scanShares = async () => {
        setScanning(true);
        try {
            setShares(await invoke<DiscoveredShare[]>('discover_shares'));
        } catch (e) {
            console.error('Discovery failed:', e);
        } finally {
            setScanning(false);
        }
    };
    const { selectedPort, setSelectedPort } = useSettings();
    const selectedPortRef = useRef(selectedPort);

    // Update ref when selectedPort changes
    useEffect(() => {
        selectedPortRef.current = selectedPort;
    }, [selectedPort]);

    const [ports, setPorts] = useState<SerialPortInfo[]>([]);
    const [appVersion, setAppVersion] = useState('');
    useEffect(() => {
        getVersion().then(setAppVersion).catch(e => console.error('Failed to get app version:', e));
    }, []);
    const [baudRate, setBaudRate] = useState<number>(() => {
        const saved = localStorage.getItem('oryx_baudRate');
        return saved ? Number(JSON.parse(saved)) : 115200;
    });
    const [baudInput, setBaudInput] = useState<string>('');
    const [loading, setLoading] = useState(false);
    const [isBaudOpen, setIsBaudOpen] = useState(false);
    const [isPortOpen, setIsPortOpen] = useState(false);

    useEffect(() => {
        localStorage.setItem('oryx_baudRate', JSON.stringify(baudRate));
        setBaudInput(String(baudRate));
    }, [baudRate]);

    const refreshPorts = async () => {
        setLoading(true);
        try {
            const availablePorts = await invoke<SerialPortInfo[]>('list_ports');
            setPorts(availablePorts);
            if (!selectedPort && availablePorts.length > 0) {
                // No selection yet — auto-select first available
                setSelectedPort(availablePorts[0].port_name);
            }
            // A selection not present in the discovered list is left alone —
            // it may be a manually-typed path (e.g. a virtual/loopback port)
            // that the OS doesn't enumerate as a registered serial device.
        } catch (error) {
            console.error('Failed to list ports:', error);
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        refreshPorts();
    }, []); // eslint-disable-line react-hooks/exhaustive-deps

    // Auto port refresh when not connected or reconnecting
    useEffect(() => {
        if (isConnected || isReconnecting || mode === 'remote') return;

        const interval = setInterval(async () => {
            try {
                const availablePorts = await invoke<SerialPortInfo[]>('list_ports');
                const portNames = availablePorts.map(p => p.port_name);

                setPorts(prevPorts => {
                    const prevNames = prevPorts.map(p => p.port_name).sort().join(',');
                    const newNames = portNames.slice().sort().join(',');
                    // Only update if port list has changed
                    if (prevNames !== newNames) {
                        // Auto-select only when nothing is selected yet — a
                        // selection missing from the list may be a manually
                        // typed path (e.g. a loopback port) and is left alone.
                        const currentSelection = selectedPortRef.current;
                        if (!currentSelection && availablePorts.length > 0) {
                            setSelectedPort(availablePorts[0].port_name);
                        }
                        return availablePorts;
                    }
                    return prevPorts;
                });
            } catch {
                // Silently fail on error
            }
        }, 2000); // Check every 2 seconds

        return () => clearInterval(interval);
    }, [isConnected, mode, setSelectedPort]); // eslint-disable-line react-hooks/exhaustive-deps

    const locked = isConnected || isReconnecting || connecting;
    const inputClass = 'bg-white dark:bg-[#1a1c20] border border-gray-300 dark:border-gray-700 rounded-lg pl-4 py-2.5 text-sm font-bold text-gray-900 dark:text-white shadow-sm hover:border-gray-400 dark:hover:border-gray-600 transition-all h-[42px] focus:outline-none focus:ring-2 focus:ring-blue-500/50 disabled:opacity-60 disabled:cursor-not-allowed';

    const modeToggle = (
        <div className="flex items-center rounded-md bg-gray-100 dark:bg-white/5 p-0.5">
            {(['serial', 'remote'] as const).map(m => (
                <button
                    key={m}
                    onClick={() => setMode(m)}
                    disabled={locked}
                    className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wide transition-all disabled:cursor-not-allowed ${mode === m
                        ? 'bg-white dark:bg-[#1a1c20] text-blue-600 dark:text-blue-400 shadow-sm'
                        : 'text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200'}`}
                >
                    {m}
                </button>
            ))}
        </div>
    );

    const remoteFields = (
        <>
            <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-3 ml-1">
                    <label className="text-xs font-bold text-gray-600 dark:text-gray-400 uppercase tracking-wide">Remote Share</label>
                    {modeToggle}
                </div>
                <div className="relative">
                    <input
                        type="text"
                        value={remoteAddress}
                        onChange={(e) => setRemoteAddress(e.target.value)}
                        disabled={locked}
                        placeholder="host or ip:port"
                        className={`${inputClass} w-full pr-20 min-w-[280px]`}
                    />
                    <button
                        onClick={() => { if (!locked) { setIsShareListOpen(!isShareListOpen); if (!isShareListOpen) scanShares(); } }}
                        disabled={locked}
                        className="absolute right-9 top-1/2 -translate-y-1/2 p-1.5 text-gray-500 dark:text-gray-400 hover:text-blue-500 hover:bg-gray-100 dark:hover:bg-white/10 rounded-md transition-all disabled:opacity-30"
                        title="Shares found on the network"
                    >
                        <ChevronDown size={14} />
                    </button>
                    <button
                        onClick={() => { setIsShareListOpen(true); scanShares(); }}
                        disabled={locked || scanning}
                        className="absolute right-3 top-1/2 -translate-y-1/2 p-1.5 hover:bg-gray-100 dark:hover:bg-white/10 rounded-md transition-all text-gray-500 hover:text-blue-600 dark:text-gray-400 disabled:opacity-30"
                        title="Scan network for ORYX shares"
                    >
                        <Radar size={14} className={scanning ? 'animate-pulse text-blue-500' : ''} />
                    </button>

                    {isShareListOpen && !locked && (
                        <>
                            <div className="fixed inset-0 z-40" onClick={() => setIsShareListOpen(false)} />
                            <ul className="absolute top-full left-0 mt-1 w-full bg-white dark:bg-[#1a1c20] border border-gray-200 dark:border-gray-700 rounded-lg shadow-xl max-h-[240px] overflow-y-auto z-50 py-1">
                                {shares.length === 0 ? (
                                    <li className="px-4 py-2 text-sm text-gray-400 italic">
                                        {scanning ? 'Scanning the network...' : 'No shares found — type an address above'}
                                    </li>
                                ) : shares.map(s => (
                                    <li
                                        key={s.address}
                                        onClick={() => { setRemoteAddress(s.address); setIsShareListOpen(false); }}
                                        className={`px-4 py-2 text-sm cursor-pointer hover:bg-blue-50 dark:hover:bg-blue-900/20 text-gray-700 dark:text-gray-200 ${remoteAddress === s.address ? 'bg-blue-50 dark:bg-blue-900/30' : ''}`}
                                    >
                                        <div className="flex flex-col">
                                            <span className="font-medium">{s.host || s.name} — {s.serial_port}</span>
                                            <span className="text-xs text-gray-500 dark:text-gray-400">{s.address}{s.baud ? ` · ${s.baud} baud` : ''}</span>
                                        </div>
                                    </li>
                                ))}
                            </ul>
                        </>
                    )}
                </div>
            </div>

            <div className="flex flex-col gap-1.5">
                <label className="text-xs font-bold text-gray-600 dark:text-gray-400 uppercase tracking-wide ml-1">Token</label>
                <div className="relative">
                    <input
                        type={showToken ? 'text' : 'password'}
                        value={remoteToken}
                        onChange={(e) => setRemoteToken(e.target.value)}
                        disabled={locked}
                        placeholder="XXXX-XXXX-XXXX-XXXX"
                        autoComplete="off"
                        spellCheck={false}
                        className={`${inputClass} w-[240px] pr-10 font-mono`}
                    />
                    <button
                        type="button"
                        onClick={() => setShowToken(!showToken)}
                        className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 rounded-md text-gray-500 dark:text-gray-400 hover:text-blue-500 hover:bg-gray-100 dark:hover:bg-white/10 transition-all"
                        title={showToken ? 'Hide token' : 'Show token'}
                    >
                        {showToken ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                </div>
            </div>
        </>
    );

    return (
        <div className="sticky top-0 z-30 flex flex-wrap items-center justify-between gap-6 px-6 py-4 bg-white/70 dark:bg-[#2b2d31]/70 backdrop-blur-xl border-b border-gray-200/50 dark:border-white/5 shadow-[0_4px_20px_-5px_rgba(0,0,0,0.1)] animate-toolbar transition-all duration-300 select-none">
            {appVersion && (
                <span className="absolute top-1.5 right-2 text-[9px] text-gray-400/70 dark:text-gray-500/60 font-medium tracking-wide select-text" title="ORYX version">
                    v{appVersion}
                </span>
            )}

            {/* SETTINGS GROUP (LEFT) */}
            <div className="flex items-center gap-6">
                {mode === 'remote' ? remoteFields : (<>
                {/* Port Selection - Custom Dropdown */}
                <div className="flex flex-col gap-1.5">
                    <div className="flex items-center justify-between gap-3 ml-1">
                        <label className="text-xs font-bold text-gray-600 dark:text-gray-400 uppercase tracking-wide">Serial Port</label>
                        {modeToggle}
                    </div>
                    <div className="relative">
                        {/* Editable so a device the OS doesn't enumerate as a
                            registered serial port (e.g. a socat/virtual pty
                            pair) can still be typed in directly. */}
                        <input
                            type="text"
                            value={selectedPort}
                            onChange={(e) => setSelectedPort(e.target.value)}
                            onFocus={() => !(isConnected || isReconnecting) && setIsPortOpen(true)}
                            disabled={isConnected || isReconnecting}
                            placeholder="Select or type a port..."
                            className={`w-full bg-white dark:bg-[#1a1c20] border border-gray-300 dark:border-gray-700 rounded-lg pl-4 pr-20 py-2.5 text-sm font-bold text-gray-900 dark:text-white min-w-[280px] shadow-sm hover:border-gray-400 dark:hover:border-gray-600 transition-all h-[42px] focus:outline-none focus:ring-2 focus:ring-blue-500/50 disabled:opacity-60 disabled:cursor-not-allowed`}
                        />
                        {/* Dropdown Toggle */}
                        <button
                            onClick={() => !(isConnected || isReconnecting) && setIsPortOpen(!isPortOpen)}
                            disabled={isConnected || isReconnecting}
                            className="absolute right-9 top-1/2 -translate-y-1/2 p-1.5 text-gray-500 dark:text-gray-400 hover:text-blue-500 hover:bg-gray-100 dark:hover:bg-white/10 rounded-md transition-all cursor-pointer disabled:opacity-30"
                        >
                            <ChevronDown size={14} />
                        </button>

                        {/* Refresh Button */}
                        <button
                            onClick={(e) => {
                                e.stopPropagation();
                                refreshPorts();
                            }}
                            disabled={isConnected || isReconnecting || loading}
                            className="group absolute right-3 top-1/2 -translate-y-1/2 p-1.5 hover:bg-gray-100 dark:hover:bg-white/10 rounded-md transition-all text-gray-500 hover:text-blue-600 dark:text-gray-400 disabled:opacity-30 z-10"
                            title="Refresh Ports"
                        >
                            <RefreshCw size={14} className={loading ? 'animate-spin' : 'transition-transform group-hover:rotate-180 duration-500'} />
                        </button>

                        {/* Dropdown Menu */}
                        {isPortOpen && !(isConnected || isReconnecting) && (
                            <>
                                <div
                                    className="fixed inset-0 z-40"
                                    onClick={() => setIsPortOpen(false)}
                                />
                                <ul className="absolute top-full left-0 mt-1 w-full bg-white dark:bg-[#1a1c20] border border-gray-200 dark:border-gray-700 rounded-lg shadow-xl max-h-[240px] overflow-y-auto z-50 py-1">
                                    {ports.length === 0 ? (
                                        <li className="px-4 py-2 text-sm text-gray-400 italic">No ports found — type a path above</li>
                                    ) : (
                                        ports.map((port) => (
                                            <li
                                                key={port.port_name}
                                                onClick={() => {
                                                    setSelectedPort(port.port_name);
                                                    setIsPortOpen(false);
                                                }}
                                                className={`px-4 py-2 text-sm font-medium cursor-pointer hover:bg-blue-50 dark:hover:bg-blue-900/20 text-gray-700 dark:text-gray-200 ${selectedPort === port.port_name ? 'bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400' : ''}`}
                                            >
                                                <div className="flex flex-col">
                                                    <span className="font-medium">{port.port_name}</span>
                                                    <span className="text-xs text-gray-500 dark:text-gray-400 font-normal">{port.description}</span>
                                                </div>
                                            </li>
                                        ))
                                    )}
                                </ul>
                            </>
                        )}
                    </div>
                    {selectedPort && ports.find(p => p.port_name === selectedPort) && (
                        <span className="text-[10px] text-gray-500 dark:text-gray-400 ml-1 truncate max-w-[280px]">
                            {ports.find(p => p.port_name === selectedPort)?.description}
                        </span>
                    )}
                </div>

                {/* Baud Rate Selection - Editable Combobox */}
                <div className="flex flex-col gap-1.5">
                    <label className="text-xs font-bold text-gray-600 dark:text-gray-400 uppercase tracking-wide ml-1">Baud Rate</label>
                    <div className="relative">
                        <input
                            type="number"
                            value={baudInput}
                            onChange={(e) => {
                                const val = e.target.value;
                                setBaudInput(val);
                                if (val && !isNaN(Number(val))) {
                                    setBaudRate(Number(val));
                                }
                            }}
                            onBlur={() => {
                                if (!baudInput || isNaN(Number(baudInput))) {
                                    setBaudInput(String(baudRate));
                                }
                            }}
                            disabled={isConnected || isReconnecting}
                            className="w-[140px] bg-white dark:bg-[#1a1c20] border border-gray-300 dark:border-gray-700 rounded-lg pl-4 pr-8 py-2.5 text-sm font-bold text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500/50 transition-all shadow-sm hover:border-gray-400 dark:hover:border-gray-600 appearance-none [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:hidden [&::-webkit-inner-spin-button]:hidden [-moz-appearance:textfield]"
                        />

                        {/* Dropdown Toggle */}
                        <button
                            onClick={() => !(isConnected || isReconnecting) && setIsBaudOpen(!isBaudOpen)}
                            disabled={isConnected || isReconnecting}
                            className="absolute right-3 top-1/2 -translate-y-1/2 p-1.5 text-gray-500 dark:text-gray-400 hover:text-blue-500 hover:bg-gray-100 dark:hover:bg-white/10 rounded-md transition-all cursor-pointer disabled:opacity-50"
                        >
                            <ChevronDown size={14} />
                        </button>

                        {/* Dropdown List */}
                        {isBaudOpen && (
                            <>
                                <div
                                    className="fixed inset-0 z-40"
                                    onClick={() => setIsBaudOpen(false)}
                                />
                                <ul className="absolute top-full left-0 mt-1 w-full bg-white dark:bg-[#1a1c20] border border-gray-200 dark:border-gray-700 rounded-lg shadow-xl max-h-[200px] overflow-y-auto z-50 py-1">
                                    {[9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600].map((rate) => (
                                        <li
                                            key={rate}
                                            onClick={() => {
                                                setBaudRate(rate);
                                                setIsBaudOpen(false);
                                            }}
                                            className={`px-4 py-2 text-sm font-medium cursor-pointer hover:bg-blue-50 dark:hover:bg-blue-900/20 text-gray-700 dark:text-gray-200 ${baudRate === rate ? 'bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400' : ''}`}
                                        >
                                            {rate}
                                        </li>
                                    ))}
                                </ul>
                            </>
                        )}
                    </div>
                </div>
                </>)}
            </div>

            {/* ACTIONS GROUP (RIGHT) */}
            <div className="flex items-center gap-4">
                <button
                    onClick={onOpenSettings}
                    className="group flex flex-col items-center gap-1 p-2 text-gray-400 hover:text-blue-500 dark:hover:text-blue-400 transition-all rounded-xl hover:bg-blue-500/10"
                    title="Advanced Settings"
                >
                    <SettingsIcon size={20} className="transition-transform group-hover:rotate-45" />
                    <span className="text-[9px] uppercase font-bold tracking-tighter">Settings</span>
                </button>

                {/* Editable only while disconnected. The wrapper carries the
                    tooltip: a disabled button gets no mouse events. */}
                <span title={parserLocked ? 'Disconnect to edit the parser' : parserEnabled ? 'Live JavaScript parser (enabled)' : 'Live JavaScript parser'}>
                    <button
                        onClick={onOpenParser}
                        disabled={parserLocked}
                        className="group relative flex flex-col items-center gap-1 p-2 text-gray-400 hover:text-blue-500 dark:hover:text-blue-400 transition-all rounded-xl hover:bg-blue-500/10 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-gray-400"
                    >
                        <Braces size={20} className={parserEnabled ? 'text-cyan-500 dark:text-cyan-400' : undefined} />
                        <span className="text-[9px] uppercase font-bold tracking-tighter">Parser</span>
                        {parserEnabled && <span className="absolute top-1.5 right-2 w-1.5 h-1.5 rounded-full bg-cyan-500" />}
                    </button>
                </span>

                <button
                    onClick={() => connecting
                        ? onCancelConnect()
                        : (isConnected || isReconnecting)
                            ? onDisconnect()
                            : mode === 'remote' ? connectRemote() : onConnect(selectedPort, baudRate)}
                    disabled={!connecting && !isConnected && !isReconnecting && (mode === 'remote' ? !remoteAddress.trim() || !remoteToken.trim() : !selectedPort)}
                    title={connecting ? 'Cancel the connection attempt' : undefined}
                    className={`relative flex items-center gap-3 px-6 py-2.5 rounded-xl font-bold text-sm shadow-lg transition-all transform active:scale-95 overflow-hidden group/btn ${isReconnecting || connecting
                            ? 'bg-amber-500 hover:bg-amber-600 text-white shadow-amber-500/20'
                            : isConnected
                                ? 'bg-red-500 hover:bg-red-600 text-white shadow-red-500/20'
                                : 'bg-blue-600 hover:bg-blue-700 text-white shadow-blue-600/20 disabled:opacity-50 disabled:grayscale disabled:cursor-not-allowed'
                        }`}
                >
                    <div className="absolute inset-0 bg-white/10 translate-y-full group-hover/btn:translate-y-0 transition-transform duration-300" />
                    {isReconnecting || connecting
                        ? <RefreshCw size={16} className="animate-spin" />
                        : isConnected
                            ? <Square size={16} fill="white" strokeWidth={0} />
                            : <Play size={16} fill="white" strokeWidth={0} />
                    }
                    <span className="relative">
                        {connecting ? 'Connecting... Cancel' : isReconnecting ? 'Stop Reconnecting' : isConnected ? 'Disconnect' : 'Connect'}
                    </span>
                </button>
            </div>
        </div>
    );
}
