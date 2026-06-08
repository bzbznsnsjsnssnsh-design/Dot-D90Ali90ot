import { useEffect, useRef, useState, useCallback } from "react";
import { Link } from "wouter";
import { ArrowRight, Trash2, RefreshCw, Wifi, WifiOff } from "lucide-react";

interface TranslationLogEntry {
  id:             number;
  timestamp:      string;
  engine:         string;
  videoLanguage:  string;
  originalText:   string;
  prevSentence:   string;
  nextSentence:   string;
  finalPrompt:    string;
  translation:    string;
  responseTimeMs: number;
  status:         "success" | "error";
  errorMessage?:  string;
}

const POLL_INTERVAL = 2500;

function formatTime(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString("ar-SA", { hour12: false });
  } catch {
    return iso;
  }
}

function EntryCard({ entry }: { entry: TranslationLogEntry }) {
  const isError = entry.status === "error";
  return (
    <div className={`rounded-xl border mb-3 overflow-hidden text-sm ${isError ? "border-red-800/50" : "border-slate-700/60"}`}>
      {/* Header */}
      <div className="flex items-center gap-3 px-4 py-2.5 bg-slate-800/80 border-b border-slate-700/40">
        <span className={`px-2 py-0.5 rounded text-[11px] font-bold tracking-wide ${isError ? "bg-red-900/60 text-red-300" : "bg-blue-900/60 text-blue-300"}`}>
          {entry.engine}
        </span>
        <span className="text-slate-400 text-[11px]">{formatTime(entry.timestamp)}</span>
        <span className="text-slate-500 text-[11px]">لغة: {entry.videoLanguage || "auto"}</span>
        <span className={`ml-auto text-[11px] ${entry.responseTimeMs > 5000 ? "text-yellow-400" : "text-slate-500"}`}>
          {(entry.responseTimeMs / 1000).toFixed(2)}ث
        </span>
        <span className={`w-2 h-2 rounded-full flex-shrink-0 ${isError ? "bg-red-500" : "bg-green-500"}`} />
      </div>

      <div className="p-4 space-y-3 bg-slate-900/50">
        {/* Context block */}
        <div className="rounded-lg bg-slate-800/60 border border-slate-700/40 p-3 space-y-2 font-mono text-[12px] leading-relaxed">
          <div>
            <span className="text-slate-500 select-none">PREV › </span>
            <span className="text-slate-400">{entry.prevSentence || <em className="text-slate-600 not-italic">(none)</em>}</span>
          </div>
          <div>
            <span className="text-yellow-500 select-none">NOW  › </span>
            <span className="text-white font-semibold">{entry.originalText}</span>
          </div>
          <div>
            <span className="text-slate-500 select-none">NEXT › </span>
            <span className="text-slate-400">{entry.nextSentence || <em className="text-slate-600 not-italic">(none)</em>}</span>
          </div>
        </div>

        {/* AI response */}
        {isError ? (
          <div className="rounded-lg bg-red-950/40 border border-red-800/40 p-3">
            <span className="text-red-400 text-[11px] font-bold block mb-1">AI ERROR</span>
            <span className="text-red-300 font-mono text-[12px]">{entry.errorMessage}</span>
          </div>
        ) : (
          <div className="rounded-lg bg-emerald-950/30 border border-emerald-800/30 p-3">
            <span className="text-emerald-400 text-[11px] font-bold block mb-1">AI RESPONSE</span>
            <span className="text-emerald-100 text-base leading-relaxed" dir="rtl">{entry.translation}</span>
          </div>
        )}
      </div>
    </div>
  );
}

export default function Monitor() {
  const [logs,         setLogs]         = useState<TranslationLogEntry[]>([]);
  const [loading,      setLoading]      = useState(true);
  const [liveMode,     setLiveMode]     = useState(true);
  const [lastCount,    setLastCount]    = useState(0);
  const [connected,    setConnected]    = useState(true);
  const [clearing,     setClearing]     = useState(false);
  const bottomRef      = useRef<HTMLDivElement>(null);
  const pollRef        = useRef<ReturnType<typeof setInterval> | null>(null);
  const userScrolledUp = useRef(false);

  const fetchLogs = useCallback(async () => {
    try {
      const res = await fetch("/api/monitor/logs");
      if (!res.ok) { setConnected(false); return; }
      const data = await res.json() as { logs: TranslationLogEntry[] };
      setConnected(true);
      setLogs(data.logs);
      setLastCount(data.logs.length);
    } catch {
      setConnected(false);
    } finally {
      setLoading(false);
    }
  }, []);

  // initial load
  useEffect(() => { fetchLogs(); }, [fetchLogs]);

  // live polling
  useEffect(() => {
    if (!liveMode) {
      if (pollRef.current) clearInterval(pollRef.current);
      return;
    }
    pollRef.current = setInterval(fetchLogs, POLL_INTERVAL);
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, [liveMode, fetchLogs]);

  // auto-scroll to bottom when new entries arrive (unless user scrolled up)
  useEffect(() => {
    if (!userScrolledUp.current && bottomRef.current) {
      bottomRef.current.scrollIntoView({ behavior: "smooth" });
    }
  }, [logs.length]);

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    userScrolledUp.current = !atBottom;
  }, []);

  const handleClear = async () => {
    setClearing(true);
    try {
      await fetch("/api/monitor/logs", { method: "DELETE" });
      setLogs([]);
      setLastCount(0);
    } finally {
      setClearing(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col" dir="rtl">
      {/* ── Top bar ─────────────────────────────────────────────────────── */}
      <div className="sticky top-0 z-10 bg-slate-900/95 backdrop-blur border-b border-slate-700/50 px-4 py-3 flex items-center gap-3">
        <Link href="/">
          <button className="p-2 rounded-lg hover:bg-slate-800 transition-colors">
            <ArrowRight className="w-4 h-4 text-slate-400" />
          </button>
        </Link>
        <div>
          <h1 className="font-bold text-base tracking-tight">مراقب الترجمة الذكية</h1>
          <p className="text-[11px] text-slate-500">AI Translation Monitor</p>
        </div>

        <div className="flex items-center gap-2 mr-auto">
          {/* Live indicator */}
          <div className="flex items-center gap-1.5">
            {connected
              ? <Wifi className="w-3.5 h-3.5 text-green-400" />
              : <WifiOff className="w-3.5 h-3.5 text-red-400" />
            }
            <span className="text-[11px] text-slate-400">
              {connected ? "متصل" : "انقطع الاتصال"}
            </span>
          </div>

          {/* Live toggle */}
          <button
            onClick={() => setLiveMode(v => !v)}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition-colors ${
              liveMode
                ? "bg-green-900/60 text-green-300 hover:bg-green-900/80"
                : "bg-slate-800 text-slate-400 hover:bg-slate-700"
            }`}
          >
            {liveMode ? "● بث مباشر" : "○ متوقف"}
          </button>

          {/* Manual refresh */}
          <button
            onClick={fetchLogs}
            className="p-1.5 rounded-lg hover:bg-slate-800 transition-colors"
            title="تحديث يدوي"
          >
            <RefreshCw className="w-3.5 h-3.5 text-slate-400" />
          </button>

          {/* Clear */}
          <button
            onClick={handleClear}
            disabled={clearing || logs.length === 0}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] bg-red-950/50 text-red-400 hover:bg-red-900/60 disabled:opacity-40 transition-colors"
          >
            <Trash2 className="w-3 h-3" />
            مسح
          </button>

          <span className="text-[11px] text-slate-500 px-2 py-1 bg-slate-800/60 rounded-lg">
            {lastCount} / 500
          </span>
        </div>
      </div>

      {/* ── Log feed ────────────────────────────────────────────────────── */}
      <div
        className="flex-1 overflow-y-auto px-4 py-4"
        onScroll={handleScroll}
      >
        {loading && (
          <div className="text-center text-slate-500 py-20 text-sm">جاري التحميل...</div>
        )}

        {!loading && logs.length === 0 && (
          <div className="text-center py-24 space-y-2">
            <div className="text-4xl">🔬</div>
            <p className="text-slate-400 text-sm">لا توجد سجلات بعد.</p>
            <p className="text-slate-600 text-xs">ابدأ ترجمة فيديو لترى العمليات هنا.</p>
          </div>
        )}

        {!loading && logs.length > 0 && (
          <>
            <div className="mb-3 text-[11px] text-slate-600 text-center">
              — {logs.length} عملية ترجمة — أقدم ↑ أحدث ↓
            </div>
            {logs.map(entry => (
              <EntryCard key={entry.id} entry={entry} />
            ))}
          </>
        )}

        <div ref={bottomRef} />
      </div>
    </div>
  );
}
