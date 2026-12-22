export interface HorizontalWheelInput {
  deltaX: number;
  deltaY: number;
  /** WheelEvent.deltaMode: 0 = pixel, 1 = line, 2 = page */
  deltaMode?: number;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  /** Legacy Blink/WebKit horizontal wheel delta (inverted sign vs deltaX, px units). */
  wheelDeltaX?: number;
  /** Legacy Firefox wheel axis (1 = HORIZONTAL_AXIS, 2 = VERTICAL_AXIS). */
  axis?: number;
  /** Legacy Firefox horizontal wheel ticks (lines when axis === 1). */
  detail?: number;
  lineHeightPx?: number;
  pageSizePx?: number;
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
}

export interface HorizontalWheelResult {
  deltaLeft: number;
  nextScrollLeft: number;
  verticalDeltaPx: number;
  shouldPreventDefault: boolean;
}

const DEFAULT_LINE_HEIGHT_PX = 16;
const FIREFOX_HORIZONTAL_AXIS = 1;

function getDeltaModeMultiplier(
  deltaMode: number | undefined,
  lineHeightPx: number,
  pageSizePx: number
): number {
  if (deltaMode === 1) return lineHeightPx;
  if (deltaMode === 2) return pageSizePx;
  return 1;
}

/**
 * Computes horizontal timeline scroll delta for Gantt chart wheel events:
 * - Horizontal wheel / touchpad (`deltaX`) scrolls horizontally in both directions
 *   regardless of `Shift` or `|deltaX| <= |deltaY|`.
 * - Falls back to legacy `wheelDeltaX` (inverted sign, px) and Firefox
 *   `axis === 1` + `detail` (lines) when `deltaX` is 0.
 * - `Shift + wheel` maps vertical `deltaY` to horizontal scrolling without double-applying
 *   on platforms that already translate `Shift + wheel` into `deltaX`.
 * - Plain vertical wheel (`deltaX === 0 && !shiftKey` and no legacy horizontal signal)
 *   is left completely untouched.
 * - `shouldPreventDefault` is true only when `scrollLeft` actually changes.
 */
export function computeHorizontalWheelDelta(
  input: HorizontalWheelInput
): HorizontalWheelResult {
  const safeScrollLeft = Number.isFinite(input.scrollLeft) ? Math.max(0, input.scrollLeft) : 0;
  const maxScrollLeft =
    Number.isFinite(input.scrollWidth) && Number.isFinite(input.clientWidth)
      ? Math.max(0, input.scrollWidth - input.clientWidth)
      : 0;

  if (input.ctrlKey || input.metaKey || maxScrollLeft <= 0) {
    return {
      deltaLeft: 0,
      nextScrollLeft: safeScrollLeft,
      verticalDeltaPx: 0,
      shouldPreventDefault: false,
    };
  }

  const lineHeightPx =
    Number.isFinite(input.lineHeightPx) && (input.lineHeightPx as number) > 0
      ? (input.lineHeightPx as number)
      : DEFAULT_LINE_HEIGHT_PX;
  const pageSizePx =
    Number.isFinite(input.pageSizePx) && (input.pageSizePx as number) > 0
      ? (input.pageSizePx as number)
      : Number.isFinite(input.clientWidth) && input.clientWidth > 0
        ? input.clientWidth
        : 800;

  const multiplier = getDeltaModeMultiplier(input.deltaMode, lineHeightPx, pageSizePx);
  let dx = Number.isFinite(input.deltaX) ? input.deltaX * multiplier : 0;
  let dy = Number.isFinite(input.deltaY) ? input.deltaY * multiplier : 0;

  if (dx === 0) {
    if (Number.isFinite(input.wheelDeltaX) && (input.wheelDeltaX as number) !== 0) {
      dx = -(input.wheelDeltaX as number);
    } else if (
      input.axis === FIREFOX_HORIZONTAL_AXIS &&
      Number.isFinite(input.detail) &&
      (input.detail as number) !== 0
    ) {
      dx = (input.detail as number) * lineHeightPx;
      dy = 0;
    }
  }

  let rawHorizontal = 0;
  let verticalDeltaPx = 0;

  if (input.shiftKey) {
    if (dx !== 0 && dy !== 0) {
      rawHorizontal = Math.abs(dx) >= Math.abs(dy) ? dx : dy;
    } else {
      rawHorizontal = dx !== 0 ? dx : dy;
    }
  } else if (dx !== 0) {
    rawHorizontal = dx;
    verticalDeltaPx = dy;
  } else {
    return {
      deltaLeft: 0,
      nextScrollLeft: safeScrollLeft,
      verticalDeltaPx: 0,
      shouldPreventDefault: false,
    };
  }

  if (rawHorizontal === 0) {
    return {
      deltaLeft: 0,
      nextScrollLeft: safeScrollLeft,
      verticalDeltaPx: 0,
      shouldPreventDefault: false,
    };
  }

  const nextScrollLeft = Math.max(0, Math.min(maxScrollLeft, safeScrollLeft + rawHorizontal));
  const deltaLeft = nextScrollLeft - safeScrollLeft;

  if (deltaLeft === 0) {
    return {
      deltaLeft: 0,
      nextScrollLeft: safeScrollLeft,
      verticalDeltaPx: 0,
      shouldPreventDefault: false,
    };
  }

  return {
    deltaLeft,
    nextScrollLeft,
    verticalDeltaPx,
    shouldPreventDefault: true,
  };
}

export interface WheelHandlerTrace {
  handled: boolean;
  reason: string;
  beforeScrollLeft: number;
  afterScrollLeft: number;
  deltaLeft: number;
}

export type GanttDebugEventKind = 'wheel' | 'mousedown' | 'keydown';

export interface GanttWheelDebugEntry {
  id: number;
  timestamp: string;
  kind: GanttDebugEventKind;
  target: string;
  insideGantt: boolean;
  deltaX?: number;
  deltaY?: number;
  deltaMode?: number;
  shiftKey?: boolean;
  wheelDeltaX?: number;
  axis?: number;
  detail?: number;
  button?: number;
  key?: string;
  scrollLeftBefore: number | null;
  scrollLeftAfter: number | null;
  handlerReacted: boolean;
  handlerReason?: string;
}

export function isWheelDebugEnabled(search?: string | null): boolean {
  if (typeof search !== 'string' || !search) return false;
  try {
    return new URLSearchParams(search).get('debugWheel') === '1';
  } catch {
    return false;
  }
}

export function formatWheelDebugTarget(target: EventTarget | null): string {
  if (!target || typeof target !== 'object') return '(brak)';
  const el = target as {
    tagName?: unknown;
    id?: unknown;
    className?: unknown;
    getAttribute?: (name: string) => string | null;
  };
  const tag = typeof el.tagName === 'string' ? el.tagName.toLowerCase() : 'node';
  const testId = typeof el.getAttribute === 'function' ? el.getAttribute('data-testid') : null;
  const id = typeof el.id === 'string' && el.id.trim() ? `#${el.id.trim()}` : '';
  const rawClass =
    typeof el.className === 'string'
      ? el.className
      : el.className && typeof (el.className as { baseVal?: unknown }).baseVal === 'string'
        ? ((el.className as { baseVal: string }).baseVal)
        : '';
  const classes = rawClass
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 3)
    .join('.');
  const classSuffix = classes ? `.${classes}` : '';
  const testIdSuffix = testId ? `[${testId}]` : '';
  return `${tag}${id}${testIdSuffix}${classSuffix}`;
}

export function formatWheelDebugEntryLine(entry: GanttWheelDebugEntry): string {
  const scrollText =
    entry.scrollLeftBefore === null
      ? 'scrollLeft: brak'
      : `scrollLeft: ${Math.round(entry.scrollLeftBefore)} -> ${Math.round(entry.scrollLeftAfter ?? entry.scrollLeftBefore)}`;
  const scope = entry.insideGantt ? 'Gantt' : 'poza Ganttem';

  if (entry.kind === 'wheel') {
    const legacyParts: string[] = [];
    if (entry.wheelDeltaX !== undefined && entry.wheelDeltaX !== 0) {
      legacyParts.push(`wheelDeltaX=${entry.wheelDeltaX}`);
    }
    if (entry.axis !== undefined && entry.axis !== 0) {
      legacyParts.push(`axis=${entry.axis}`);
    }
    if (entry.detail !== undefined && entry.detail !== 0) {
      legacyParts.push(`detail=${entry.detail}`);
    }
    const legacyText = legacyParts.length > 0 ? ` ${legacyParts.join(' ')}` : '';
    const handlerText = entry.handlerReacted ? 'TAK' : 'NIE';
    const reasonText = entry.handlerReason ? ` (${entry.handlerReason})` : '';
    return `[${entry.timestamp}] wheel (${scope}) dx=${entry.deltaX} dy=${entry.deltaY} mode=${entry.deltaMode} shift=${entry.shiftKey ? 'TAK' : 'NIE'}${legacyText} | cel=${entry.target} | ${scrollText} | handler=${handlerText}${reasonText}`;
  }

  if (entry.kind === 'mousedown') {
    return `[${entry.timestamp}] mousedown (${scope}) button=${entry.button} | cel=${entry.target} | ${scrollText}`;
  }

  return `[${entry.timestamp}] keydown (${scope}) key=${entry.key} shift=${entry.shiftKey ? 'TAK' : 'NIE'} | cel=${entry.target} | ${scrollText}`;
}

export function formatWheelDebugLog(entries: readonly GanttWheelDebugEntry[]): string {
  if (entries.length === 0) return 'Brak zarejestrowanych zdarzeń.';
  return entries.map(formatWheelDebugEntryLine).join('\n');
}

