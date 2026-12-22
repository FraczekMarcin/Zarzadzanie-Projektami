import React, { useEffect, useRef, useState } from 'react';
import { ScrollRegion } from './ScrollRegion';
import {
  formatWheelDebugLog,
  formatWheelDebugTarget,
  type GanttWheelDebugEntry,
  type WheelHandlerTrace,
} from '../utils/ganttWheel';

export interface GanttWheelDebugOverlayProps {
  rootRef: React.RefObject<HTMLDivElement | null>;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  handlerTracesRef: React.RefObject<WeakMap<Event, WheelHandlerTrace>>;
}

const MAX_LOG_ENTRIES = 60;
const TRACKED_KEYS = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'PageUp',
  'PageDown',
]);

function formatTimestamp(): string {
  const now = new Date();
  const h = String(now.getHours()).padStart(2, '0');
  const m = String(now.getMinutes()).padStart(2, '0');
  const s = String(now.getSeconds()).padStart(2, '0');
  const ms = String(now.getMilliseconds()).padStart(3, '0');
  return `${h}:${m}:${s}.${ms}`;
}

export const GanttWheelDebugOverlay: React.FC<GanttWheelDebugOverlayProps> = ({
  rootRef,
  scrollContainerRef,
  handlerTracesRef,
}) => {
  const [entries, setEntries] = useState<GanttWheelDebugEntry[]>([]);
  const [copiedState, setCopiedState] = useState<'idle' | 'ok' | 'error'>('idle');
  const [scrollSnapshot, setScrollSnapshot] = useState<{ left: number; max: number }>({
    left: 0,
    max: 0,
  });
  const nextIdRef = useRef<number>(1);
  const pendingRafsRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    const updateSnapshot = () => {
      const container = scrollContainerRef.current;
      if (!container) return;
      setScrollSnapshot({
        left: Math.round(container.scrollLeft),
        max: Math.max(0, Math.round(container.scrollWidth - container.clientWidth)),
      });
    };

    const appendEntry = (entry: GanttWheelDebugEntry) => {
      setEntries((prev) => [entry, ...prev].slice(0, MAX_LOG_ENTRIES));
      updateSnapshot();
    };

    const isInsideGantt = (target: EventTarget | null): boolean => {
      const root = rootRef.current;
      if (!root || !target || typeof Node === 'undefined' || !(target instanceof Node)) {
        return false;
      }
      return root.contains(target);
    };

    const onWindowWheel = (e: WheelEvent) => {
      const container = scrollContainerRef.current;
      const before = container ? container.scrollLeft : null;
      const targetStr = formatWheelDebugTarget(e.target);
      const inside = isInsideGantt(e.target);
      const legacyEvent = e as WheelEvent & { wheelDeltaX?: number; axis?: number };
      const captured = {
        timestamp: formatTimestamp(),
        deltaX: Math.round(e.deltaX * 100) / 100,
        deltaY: Math.round(e.deltaY * 100) / 100,
        deltaMode: e.deltaMode,
        shiftKey: e.shiftKey,
        wheelDeltaX:
          typeof legacyEvent.wheelDeltaX === 'number' ? legacyEvent.wheelDeltaX : undefined,
        axis: typeof legacyEvent.axis === 'number' ? legacyEvent.axis : undefined,
        detail: typeof e.detail === 'number' ? e.detail : undefined,
      };

      const rafId = window.requestAnimationFrame(() => {
        pendingRafsRef.current.delete(rafId);
        const trace = handlerTracesRef.current.get(e);
        const after = scrollContainerRef.current ? scrollContainerRef.current.scrollLeft : before;
        appendEntry({
          id: nextIdRef.current++,
          timestamp: captured.timestamp,
          kind: 'wheel',
          target: targetStr,
          insideGantt: inside,
          deltaX: captured.deltaX,
          deltaY: captured.deltaY,
          deltaMode: captured.deltaMode,
          shiftKey: captured.shiftKey,
          wheelDeltaX: captured.wheelDeltaX,
          axis: captured.axis,
          detail: captured.detail,
          scrollLeftBefore: trace ? trace.beforeScrollLeft : before,
          scrollLeftAfter: after,
          handlerReacted: Boolean(trace?.handled),
          handlerReason: trace?.reason ?? (inside ? 'brak śladu handlera' : 'poza Ganttem'),
        });
      });
      pendingRafsRef.current.add(rafId);
    };

    const onWindowMouseDown = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return;
      const container = scrollContainerRef.current;
      const before = container ? container.scrollLeft : null;
      const targetStr = formatWheelDebugTarget(e.target);
      const inside = isInsideGantt(e.target);
      const ts = formatTimestamp();
      const button = e.button;

      const rafId = window.requestAnimationFrame(() => {
        pendingRafsRef.current.delete(rafId);
        const after = scrollContainerRef.current ? scrollContainerRef.current.scrollLeft : before;
        appendEntry({
          id: nextIdRef.current++,
          timestamp: ts,
          kind: 'mousedown',
          target: targetStr,
          insideGantt: inside,
          button,
          scrollLeftBefore: before,
          scrollLeftAfter: after,
          handlerReacted: false,
        });
      });
      pendingRafsRef.current.add(rafId);
    };

    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (!TRACKED_KEYS.has(e.key)) return;
      const container = scrollContainerRef.current;
      const before = container ? container.scrollLeft : null;
      const targetStr = formatWheelDebugTarget(e.target);
      const inside = isInsideGantt(e.target);
      const ts = formatTimestamp();
      const key = e.key;
      const shiftKey = e.shiftKey;

      const rafId = window.requestAnimationFrame(() => {
        pendingRafsRef.current.delete(rafId);
        const after = scrollContainerRef.current ? scrollContainerRef.current.scrollLeft : before;
        appendEntry({
          id: nextIdRef.current++,
          timestamp: ts,
          kind: 'keydown',
          target: targetStr,
          insideGantt: inside,
          key,
          shiftKey,
          scrollLeftBefore: before,
          scrollLeftAfter: after,
          handlerReacted: false,
        });
      });
      pendingRafsRef.current.add(rafId);
    };

    updateSnapshot();
    window.addEventListener('wheel', onWindowWheel, { capture: true, passive: true });
    window.addEventListener('mousedown', onWindowMouseDown, { capture: true, passive: true });
    window.addEventListener('keydown', onWindowKeyDown, { capture: true, passive: true });

    const rafs = pendingRafsRef.current;
    return () => {
      window.removeEventListener('wheel', onWindowWheel, { capture: true });
      window.removeEventListener('mousedown', onWindowMouseDown, { capture: true });
      window.removeEventListener('keydown', onWindowKeyDown, { capture: true });
      for (const id of rafs) {
        window.cancelAnimationFrame(id);
      }
      rafs.clear();
    };
  }, [handlerTracesRef, rootRef, scrollContainerRef]);

  const handleCopyLog = async () => {
    const text = formatWheelDebugLog(entries);
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        setCopiedState('ok');
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', 'true');
        ta.className = 'fixed -left-[9999px] top-0';
        document.body.appendChild(ta);
        ta.select();
        const copied = document.execCommand('copy');
        document.body.removeChild(ta);
        setCopiedState(copied ? 'ok' : 'error');
      }
    } catch {
      setCopiedState('error');
    }
    window.setTimeout(() => setCopiedState('idle'), 2000);
  };

  return (
    <aside
      data-testid="gantt-wheel-debug"
      aria-label="Diagnostyka kółka myszy"
      className="fixed bottom-3 right-3 z-50 w-[min(94vw,440px)] max-h-[46vh] flex flex-col rounded-lg border border-slate-300 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 text-slate-900 dark:text-slate-100 shadow-xl backdrop-blur-xs text-[11px]"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 rounded-t-lg shrink-0">
        <div className="min-w-0">
          <div className="font-bold text-xs text-slate-900 dark:text-white truncate">
            Diagnostyka kółka myszy
          </div>
          <div className="font-mono text-[10px] text-slate-700 dark:text-slate-300 tabular-nums">
            scrollLeft: {scrollSnapshot.left} / {scrollSnapshot.max} px
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            data-testid="gantt-wheel-debug-copy"
            onClick={() => void handleCopyLog()}
            className="px-2 py-1 rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-700 hover:bg-slate-50 dark:hover:bg-slate-600 text-slate-900 dark:text-white font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400"
          >
            {copiedState === 'ok'
              ? 'Skopiowano'
              : copiedState === 'error'
                ? 'Błąd kopiowania'
                : 'Kopiuj log'}
          </button>
          <button
            type="button"
            data-testid="gantt-wheel-debug-clear"
            onClick={() => setEntries([])}
            className="px-2 py-1 rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-700 hover:bg-slate-50 dark:hover:bg-slate-600 text-slate-800 dark:text-slate-100 transition-colors focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400"
          >
            Wyczyść
          </button>
        </div>
      </div>

      <ScrollRegion
        label="Lista zdarzeń diagnostycznych kółka myszy"
        data-testid="gantt-wheel-debug-list"
        className="overflow-y-auto p-2 space-y-1.5 font-mono text-[10px] leading-snug"
      >
        {entries.length === 0 ? (
          <div className="py-3 text-center font-sans text-[11px] text-slate-600 dark:text-slate-300">
            Brak zdarzeń. Przesuń kółko myszy, naciśnij przycisk boczny (3/4) lub strzałki.
          </div>
        ) : (
          entries.map((entry) => (
            <div
              key={entry.id}
              data-testid="gantt-wheel-debug-entry"
              className="rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 p-1.5 space-y-0.5 break-all"
            >
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="font-bold text-slate-900 dark:text-white">
                  {entry.kind} ({entry.insideGantt ? 'Gantt' : 'poza Ganttem'})
                </span>
                <span className="text-slate-600 dark:text-slate-400">{entry.timestamp}</span>
              </div>

              {entry.kind === 'wheel' && (
                <div>
                  deltaX: <strong>{entry.deltaX}</strong> · deltaY: <strong>{entry.deltaY}</strong>{' '}
                  · mode: <strong>{entry.deltaMode}</strong> · shift:{' '}
                  <strong>{entry.shiftKey ? 'TAK' : 'NIE'}</strong>
                  {entry.wheelDeltaX ? ` · wheelDeltaX: ${entry.wheelDeltaX}` : ''}
                  {entry.axis ? ` · axis: ${entry.axis}` : ''}
                  {entry.detail ? ` · detail: ${entry.detail}` : ''}
                </div>
              )}

              {entry.kind === 'mousedown' && (
                <div>
                  przycisk: <strong>button {entry.button}</strong>
                </div>
              )}

              {entry.kind === 'keydown' && (
                <div>
                  klawisz: <strong>{entry.key}</strong> · shift:{' '}
                  <strong>{entry.shiftKey ? 'TAK' : 'NIE'}</strong>
                </div>
              )}

              <div className="text-slate-700 dark:text-slate-300">cel: {entry.target}</div>
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span>
                  scrollLeft:{' '}
                  <strong>
                    {entry.scrollLeftBefore === null
                      ? 'brak'
                      : `${Math.round(entry.scrollLeftBefore)} → ${Math.round(entry.scrollLeftAfter ?? entry.scrollLeftBefore)}`}
                  </strong>
                </span>
                {entry.kind === 'wheel' && (
                  <span
                    className={
                      entry.handlerReacted
                        ? 'font-bold text-emerald-800 dark:text-emerald-300'
                        : 'text-slate-700 dark:text-slate-300'
                    }
                  >
                    handler: {entry.handlerReacted ? 'TAK' : 'NIE'}
                    {entry.handlerReason ? ` (${entry.handlerReason})` : ''}
                  </span>
                )}
              </div>
            </div>
          ))
        )}
      </ScrollRegion>
    </aside>
  );
};
