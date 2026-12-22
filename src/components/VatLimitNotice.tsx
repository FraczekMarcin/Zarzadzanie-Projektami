import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Info } from 'lucide-react';
import type { TenderParticipation } from '../types';
import { formatMoney } from '../utils/money';
import {
  formatVatLimitSimulateRow,
  selectAffectedSimulateRows,
  type VatLimitSimulateRowLike,
} from '../utils/vatLimitUi';

export interface VatLimitNoticeEntry {
  date: string;
  amountNet: number;
}

export interface VatLimitNoticeProps {
  companyId?: string | null;
  isVatExempt: boolean;
  participation?: TenderParticipation;
  isExcluded?: boolean;
  showNotCountedNote?: boolean;
  notCountedMessage?: string;
  entries: VatLimitNoticeEntry[];
  fallbackYears?: number[];
  excludeProjectId?: string;
  excludeTenderId?: string;
  refreshKey?: number | string;
  subjectLabel?: string;
  extraWarnings?: string[];
  testId?: string;
  className?: string;
}

const DEBOUNCE_MS = 180;

export const VatLimitNotice: React.FC<VatLimitNoticeProps> = ({
  companyId,
  isVatExempt,
  participation,
  isExcluded = false,
  showNotCountedNote = false,
  notCountedMessage,
  entries,
  fallbackYears = [],
  excludeProjectId,
  excludeTenderId,
  refreshKey,
  subjectLabel = 'po dodaniu projektu',
  extraWarnings = [],
  testId = 'vat-limit-notice',
  className = '',
}) => {
  const [simRows, setSimRows] = useState<VatLimitSimulateRowLike[] | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  const normalizedCompanyId = typeof companyId === 'string' ? companyId.trim() : '';

  const sanitizedEntries = useMemo(
    () =>
      entries
        .filter(
          (e) =>
            e &&
            typeof e.date === 'string' &&
            /^\d{4}-\d{2}-\d{2}$/.test(e.date.trim()) &&
            typeof e.amountNet === 'number' &&
            Number.isFinite(e.amountNet) &&
            e.amountNet >= 0
        )
        .map((e) => ({
          date: e.date.trim(),
          amountNet: Math.round(e.amountNet * 100) / 100,
        })),
    [entries]
  );

  const entriesKey = useMemo(() => JSON.stringify(sanitizedEntries), [sanitizedEntries]);

  const affectedYears = useMemo(() => {
    const yrs = new Set<number>();
    for (const e of sanitizedEntries) {
      const y = Number(e.date.slice(0, 4));
      if (Number.isInteger(y) && y >= 1900 && y <= 2999) {
        yrs.add(y);
      }
    }
    if (yrs.size === 0) {
      for (const fy of fallbackYears) {
        if (Number.isInteger(fy) && fy >= 1900 && fy <= 2999) {
          yrs.add(fy);
        }
      }
    }
    return Array.from(yrs).sort((a, b) => a - b);
  }, [sanitizedEntries, fallbackYears]);

  const affectedYearsKey = useMemo(() => affectedYears.join(','), [affectedYears]);

  useEffect(() => {
    if (isExcluded || !isVatExempt || !normalizedCompanyId || !affectedYearsKey) {
      setSimRows(null);
      setErrorMessage(null);
      setIsLoading(false);
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setIsLoading(true);
      setErrorMessage(null);
      try {
        const body: Record<string, unknown> = {
          companyId: normalizedCompanyId,
          entries: JSON.parse(entriesKey),
        };
        if (participation) {
          body.participation = participation;
        }
        if (excludeProjectId) {
          body.excludeProjectId = excludeProjectId;
        }
        if (excludeTenderId) {
          body.excludeTenderId = excludeTenderId;
        }

        const res = await fetch('/api/vat-limits/simulate', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        if (controller.signal.aborted) return;

        if (res.status === 403) {
          setSimRows(null);
          setErrorMessage('Brak uprawnień do sprawdzenia limitu przychodu VAT.');
          return;
        }
        if (!res.ok) {
          setSimRows(null);
          setErrorMessage('Nie udało się sprawdzić limitu przychodu VAT.');
          return;
        }

        const data = await res.json().catch(() => null);
        if (controller.signal.aborted) return;

        if (data && Array.isArray(data.rows)) {
          setSimRows(data.rows as VatLimitSimulateRowLike[]);
        } else {
          setSimRows(null);
          setErrorMessage('Nie udało się odczytać symulacji limitu przychodu VAT.');
        }
      } catch (err: any) {
        if (controller.signal.aborted || err?.name === 'AbortError') return;
        setSimRows(null);
        setErrorMessage('Nie udało się sprawdzić limitu przychodu VAT (błąd połączenia).');
      } finally {
        if (!controller.signal.aborted) {
          setIsLoading(false);
        }
      }
    }, DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    isExcluded,
    isVatExempt,
    normalizedCompanyId,
    participation,
    entriesKey,
    affectedYearsKey,
    excludeProjectId,
    excludeTenderId,
    refreshKey,
  ]);

  const formattedRows = useMemo(() => {
    if (!simRows) return [];
    return selectAffectedSimulateRows(simRows, affectedYears).map((row) =>
      formatVatLimitSimulateRow(row, subjectLabel)
    );
  }, [simRows, affectedYears, subjectLabel]);

  const mergedWarnings = useMemo(() => {
    const out: string[] = [];
    for (const w of extraWarnings) {
      if (typeof w === 'string' && w.trim() && !out.includes(w.trim())) {
        out.push(w.trim());
      }
    }
    for (const r of formattedRows) {
      for (const w of r.warnings) {
        if (!out.includes(w)) {
          out.push(w);
        }
      }
    }
    return out;
  }, [extraWarnings, formattedRows]);

  const isNotCounted =
    Boolean(isExcluded) || participation === 'watching' || !isVatExempt || !normalizedCompanyId;

  if (isNotCounted) {
    if (!showNotCountedNote) {
      if (!isVatExempt || !normalizedCompanyId || affectedYears.length === 0) {
        return null;
      }
    } else {
      const resolvedMessage =
        notCountedMessage ||
        (participation === 'watching'
          ? 'Nie wlicza się do limitu (tryb »Obserwujemy«).'
          : !normalizedCompanyId
            ? 'Nie wlicza się do limitu (brak przypisanej firmy).'
            : 'Nie wlicza się do limitu (firma jest płatnikiem VAT).');

      return (
        <div
          data-testid={testId}
          data-limit-state="not-counted"
          role="status"
          aria-live="polite"
          className={`rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 text-[11px] text-slate-800 dark:text-slate-200 flex items-center gap-1.5 ${className}`}
        >
          <Info
            className="w-3.5 h-3.5 shrink-0 text-slate-600 dark:text-slate-400"
            aria-hidden="true"
          />
          <span className="font-medium">{resolvedMessage}</span>
        </div>
      );
    }
  }

  if (!isVatExempt || !normalizedCompanyId || affectedYears.length === 0) {
    return null;
  }

  if (errorMessage) {
    return (
      <div
        data-testid={testId}
        role="status"
        aria-live="polite"
        className={`rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 px-2.5 py-2 text-[11px] text-slate-700 dark:text-slate-300 flex items-center gap-1.5 ${className}`}
      >
        <Info className="w-3.5 h-3.5 shrink-0 text-slate-600 dark:text-slate-400" aria-hidden="true" />
        <span>{errorMessage}</span>
      </div>
    );
  }

  if (isLoading && formattedRows.length === 0) {
    return (
      <div
        data-testid={testId}
        role="status"
        aria-live="polite"
        className={`rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/40 px-2.5 py-2 text-[11px] text-slate-600 dark:text-slate-300 ${className}`}
      >
        Sprawdzanie limitu przychodu VAT...
      </div>
    );
  }

  if (formattedRows.length === 0) {
    return null;
  }

  const anyDepletedOrExceeded = formattedRows.some((r) => r.isDepletedOrExceeded);

  return (
    <div
      data-testid={testId}
      data-limit-state={anyDepletedOrExceeded ? 'exceeded' : formattedRows.some((r) => r.hasLimit) ? 'ok' : 'no-limit'}
      role="status"
      aria-live="polite"
      className={`rounded-md border px-2.5 py-2 text-[11px] space-y-1.5 ${
        anyDepletedOrExceeded
          ? 'animate-limit-blink border-red-600 dark:border-red-400 text-red-950 dark:text-red-50'
          : 'bg-slate-50 dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100'
      } ${className}`}
    >
      {formattedRows.map((row) => (
        <div key={row.year} data-testid={`${testId}-year-${row.year}`} className="space-y-0.5 leading-snug">
          {row.hasLimit ? (
            <p className="font-medium">
              <span>{row.prefixText}</span>
              <strong
                data-testid={`${testId}-remaining-${row.year}`}
                className={
                  row.isDepletedOrExceeded
                    ? 'font-bold text-red-900 dark:text-red-100'
                    : 'font-bold text-emerald-700 dark:text-emerald-400'
                }
              >
                {row.remainingText}
              </strong>
              <span>{row.suffixText}</span>
            </p>
          ) : (
            <p className="font-medium text-slate-800 dark:text-slate-200 flex items-start gap-1.5">
              <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-slate-600 dark:text-slate-400" aria-hidden="true" />
              <span>{row.prefixText}</span>
            </p>
          )}
          {row.hasLimit && row.extraPln > 0 && (
            <p
              data-testid={`${testId}-included-${row.year}`}
              className={`font-semibold ${
                row.isDepletedOrExceeded
                  ? 'text-red-900 dark:text-red-100'
                  : 'text-sky-800 dark:text-sky-300'
              }`}
            >
              Wartość wchodzi do wykorzystanego limitu (+{formatMoney(row.extraPln)} zł).
            </p>
          )}
          {row.exceededText && (
            <p className="font-bold flex items-center gap-1.5 text-red-900 dark:text-red-100">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>{row.exceededText}</span>
            </p>
          )}
        </div>
      ))}
      {mergedWarnings.length > 0 && (
        <div className="pt-1 border-t border-slate-300/70 dark:border-slate-700/70 space-y-0.5 text-[10px] text-amber-950 dark:text-amber-200">
          {mergedWarnings.map((w, idx) => (
            <p key={idx} className="flex items-start gap-1">
              <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5 text-amber-700 dark:text-amber-400" aria-hidden="true" />
              <span>{w}</span>
            </p>
          ))}
        </div>
      )}
    </div>
  );
};
