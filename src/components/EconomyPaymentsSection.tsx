import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpDown,
  ArrowUpRight,
  Building2,
  CalendarClock,
  CheckCircle2,
  Download,
  PieChart,
} from 'lucide-react';
import type { Company, Project } from '../types';
import { getCompanyBadgeColors } from '../utils/colorContrast';
import { useIsDarkTheme } from '../hooks/useIsDarkTheme';
import type { PaymentEntry, PaymentsSummary } from '../utils/paymentsSummary';
import {
  buildPaymentsExportFilename,
  exportPaymentsCsv,
  formatPaymentAmount,
  formatPaymentDirectionLabel,
  formatPaymentMonthLabel,
  formatPaymentSignedAmount,
  getConfirmedPayments,
  getYearDateRange,
  normalizePaymentYears,
  PAYMENTS_CUSTOM_YEAR_LABEL,
  PAYMENTS_CUSTOM_YEAR_VALUE,
  PAYMENTS_EMPTY_TEXT,
  resolvePaymentCompanyLabel,
  resolveSelectedYearValue,
  sortPaymentsByDate,
  splitUpcomingPayments,
  type PaymentsCompanyFilter,
  type PaymentsDateSortDirection,
  type PaymentsDirectionFilter,
  type PaymentsViewTab,
} from '../utils/paymentsUi';
import { ScrollRegion } from './ScrollRegion';
import { SearchableSelect, type SearchableSelectOption } from './SearchableSelect';
import { buildWorkspaceFilterEmptyMessage } from '../utils/projectFilters';
import { WorkspaceFilterEmptyState } from './projects/WorkspaceFilterEmptyState';

export interface EconomyPaymentsSectionProps {
  companies: readonly Company[];
  projects: readonly Project[];
  todayIso: string;
  selectedProjectId?: string | null;
  companyFilter?: PaymentsCompanyFilter;
  onCompanyFilterChange?: (next: PaymentsCompanyFilter) => void;
  onResetWorkspaceFilters?: () => void;
  canViewUnassignedCompany: boolean;
  stateRevision?: number;
  onNotify?: (message: string, type?: 'success' | 'info' | 'error') => void;
  onSelectPayment?: (payment: PaymentEntry) => void;
}

const TAB_ORDER: readonly PaymentsViewTab[] = ['upcoming', 'confirmed', 'summary'];

interface PaymentsTableProps {
  items: readonly PaymentEntry[];
  companiesById: ReadonlyMap<string, Company>;
  projectsById: ReadonlyMap<string, Project>;
  isDark: boolean;
  scrollLabel: string;
  testId: string;
  sortDirection?: PaymentsDateSortDirection;
  onToggleSort?: () => void;
  onSelectPayment?: (payment: PaymentEntry) => void;
}

export const PaymentsTable: React.FC<PaymentsTableProps> = ({
  items,
  companiesById,
  projectsById,
  isDark,
  scrollLabel,
  testId,
  sortDirection,
  onToggleSort,
  onSelectPayment,
}) => {
  const effectiveSort: PaymentsDateSortDirection = sortDirection ?? 'desc';
  const sortAriaLabel =
    effectiveSort === 'desc'
      ? 'Sortowanie według daty: od najnowszych. Przełącz na od najstarszych.'
      : 'Sortowanie według daty: od najstarszych. Przełącz na od najnowszych.';
  const sortShortLabel =
    effectiveSort === 'desc' ? 'Data: od najnowszych' : 'Data: od najstarszych';

  return (
    <ScrollRegion
      label={scrollLabel}
      className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-slate-900"
    >
      <div data-testid={testId} className="w-full min-w-0">
        {onToggleSort && (
          <div className="md:hidden flex items-center justify-between px-3 py-2 bg-slate-50 dark:bg-slate-800/80 border-b border-slate-200 dark:border-slate-700">
            <button
              type="button"
              data-testid={`${testId}-sort-date-mobile`}
              data-sort-direction={effectiveSort}
              aria-label={sortAriaLabel}
              onClick={onToggleSort}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100 rounded px-1.5 py-0.5 -mx-1.5 hover:bg-slate-200/70 dark:hover:bg-slate-700/70 focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400"
            >
              <span>{sortShortLabel}</span>
              <ArrowUpDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            </button>
          </div>
        )}
        <div
          className="hidden md:grid md:grid-cols-[6.75rem_minmax(0,1.25fr)_minmax(0,1fr)_6.5rem_minmax(0,1.35fr)_7.5rem] md:items-center md:gap-3 px-3 py-2 bg-slate-50 dark:bg-slate-800/80 text-slate-700 dark:text-slate-200 border-b border-slate-200 dark:border-slate-700 text-xs font-semibold"
        >
          {onToggleSort ? (
            <button
              type="button"
              data-testid={`${testId}-sort-date`}
              data-sort-direction={effectiveSort}
              aria-label={sortAriaLabel}
              onClick={onToggleSort}
              className="inline-flex items-center gap-1 whitespace-nowrap rounded px-1 -mx-1 py-0.5 hover:bg-slate-200/70 dark:hover:bg-slate-700/70 text-left font-semibold text-slate-800 dark:text-slate-100 focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400 w-fit"
            >
              <span>Data</span>
              <ArrowUpDown className="w-3 h-3 shrink-0" aria-hidden="true" />
            </button>
          ) : (
            <span className="whitespace-nowrap">Data</span>
          )}
          <span>Projekt</span>
          <span>Firma</span>
          <span className="whitespace-nowrap">Kierunek</span>
          <span>Opis</span>
          <span className="text-right whitespace-nowrap">Kwota</span>
        </div>
        <ul className="divide-y divide-slate-200 dark:divide-slate-800 text-xs">
          {items.map((item) => {
            const companyObj = item.firmaId ? companiesById.get(item.firmaId) : undefined;
            const projectObj = projectsById.get(item.projectId);
            const isInflow = item.kierunek === 'wplyw';
            const directionLabel = formatPaymentDirectionLabel(item.kierunek);

            return (
              <li key={`${item.zrodlo}-${item.projectId}-${item.itemId}`}>
                <button
                  type="button"
                  data-testid={`economy-payment-row-${item.itemId}`}
                  data-payment-id={item.paymentId}
                  data-source-type={item.sourceType}
                  onClick={() => onSelectPayment?.(item)}
                  className="w-full text-left px-3 py-2.5 flex flex-col gap-1.5 md:grid md:grid-cols-[6.75rem_minmax(0,1.25fr)_minmax(0,1fr)_6.5rem_minmax(0,1.35fr)_7.5rem] md:items-center md:gap-3 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50 active:bg-slate-100 dark:active:bg-slate-800 focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400 focus-visible:-outline-offset-2 motion-safe:transition-colors motion-reduce:transition-none"
                >
                <span className="flex items-center justify-between gap-2 md:contents">
                  <span className="font-mono tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                    {item.data}
                  </span>
                  <span
                    className={`md:order-6 text-right font-semibold tabular-nums whitespace-nowrap ${
                      isInflow
                        ? 'text-emerald-800 dark:text-emerald-300'
                        : 'text-rose-800 dark:text-rose-300'
                    }`}
                  >
                    {formatPaymentAmount(item.kwota)}
                  </span>
                </span>
                <span className="md:order-2 text-slate-900 dark:text-slate-100 min-w-0">
                  <span className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                    {item.numer && (
                      <span className="font-mono text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                        {item.numer}
                      </span>
                    )}
                    <span className="font-medium break-words">
                      {projectObj?.name || (item.numer ? '' : item.projectId)}
                    </span>
                  </span>
                </span>
                <span className="md:order-3 min-w-0">
                  {companyObj ? (
                    <span className="inline-flex items-center gap-1.5 max-w-full">
                      <span
                        style={getCompanyBadgeColors(companyObj, isDark ? 'dark' : 'light')}
                        className="text-[11px] font-bold px-1.5 py-0.5 rounded border shrink-0"
                      >
                        {companyObj.letter}
                      </span>
                      <span className="text-slate-900 dark:text-slate-100 font-medium truncate">
                        {companyObj.name}
                      </span>
                    </span>
                  ) : (
                    <span className="text-slate-600 dark:text-slate-300">
                      {resolvePaymentCompanyLabel(item.firmaId, companiesById)}
                    </span>
                  )}
                </span>
                <span className="md:order-4 whitespace-nowrap">
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] font-semibold ${
                      isInflow
                        ? 'bg-emerald-100 text-emerald-800 border-emerald-300 dark:bg-emerald-950/70 dark:text-emerald-200 dark:border-emerald-700'
                        : 'bg-rose-100 text-rose-800 border-rose-300 dark:bg-rose-950/70 dark:text-rose-200 dark:border-rose-700'
                    }`}
                  >
                    {isInflow ? (
                      <ArrowDownLeft className="w-3 h-3" aria-hidden="true" />
                    ) : (
                      <ArrowUpRight className="w-3 h-3" aria-hidden="true" />
                    )}
                    <span>{directionLabel}</span>
                  </span>
                </span>
                <span className="md:order-5 text-slate-800 dark:text-slate-200 break-words min-w-0">
                  {item.opis}
                </span>
                <span className="sr-only"> — otwórz w ekonomii projektu</span>
              </button>
            </li>
          );
        })}
      </ul>
      </div>
    </ScrollRegion>
  );
};

export const EconomyPaymentsSection: React.FC<EconomyPaymentsSectionProps> = ({
  companies,
  projects,
  todayIso,
  selectedProjectId = null,
  companyFilter: controlledCompanyFilter,
  onCompanyFilterChange,
  onResetWorkspaceFilters,
  canViewUnassignedCompany,
  stateRevision = 0,
  onNotify,
  onSelectPayment,
}) => {
  const uidPrefix = useId();
  const isDark = useIsDarkTheme();
  const tabRefs = useRef<Partial<Record<PaymentsViewTab, HTMLButtonElement | null>>>({});

  const currentYear = useMemo(() => {
    const yr = Number((todayIso || '').slice(0, 4));
    return Number.isInteger(yr) && yr >= 1900 && yr <= 2999 ? yr : new Date().getFullYear();
  }, [todayIso]);

  const [activeTab, setActiveTab] = useState<PaymentsViewTab>('upcoming');
  const [dateFrom, setDateFrom] = useState<string>(() => `${currentYear}-01-01`);
  const [dateTo, setDateTo] = useState<string>(() => `${currentYear}-12-31`);
  const [dateSortDirection, setDateSortDirection] = useState<PaymentsDateSortDirection>('desc');
  const [localCompanyFilter, setLocalCompanyFilter] = useState<PaymentsCompanyFilter>('all');
  const companyFilter: PaymentsCompanyFilter = controlledCompanyFilter ?? localCompanyFilter;
  const setCompanyFilter = (next: PaymentsCompanyFilter) => {
    if (onCompanyFilterChange) onCompanyFilterChange(next);
    else setLocalCompanyFilter(next);
  };
  const [directionFilter, setDirectionFilter] = useState<PaymentsDirectionFilter>('all');

  const [payments, setPayments] = useState<PaymentEntry[]>([]);
  const [summary, setSummary] = useState<PaymentsSummary | null>(null);
  const [availableYears, setAvailableYears] = useState<number[]>(() => [currentYear]);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isForbidden, setIsForbidden] = useState<boolean>(false);

  const activeCompanies = useMemo(
    () =>
      companies
        .filter((c) => c && c.isActive !== false)
        .sort((a, b) => a.name.localeCompare(b.name, 'pl')),
    [companies]
  );

  const companiesById = useMemo(() => {
    const map = new Map<string, Company>();
    for (const c of companies) {
      if (c && c.id) map.set(c.id, c);
    }
    return map;
  }, [companies]);

  const projectsById = useMemo(() => {
    const map = new Map<string, Project>();
    for (const p of projects) {
      if (p && p.id) map.set(p.id, p);
    }
    return map;
  }, [projects]);

  const projectRevisionDigest = useMemo(
    () =>
      projects
        .map((p) => `${p.id}:${p.revision ?? 0}`)
        .sort()
        .join(','),
    [projects]
  );

  const refreshSignature = useMemo(
    () => `${projects.length}:${companies.length}:${todayIso}:${stateRevision}:${projectRevisionDigest}`,
    [projects.length, companies.length, todayIso, stateRevision, projectRevisionDigest]
  );

  const isInvalidRange = Boolean(dateFrom && dateTo && dateFrom > dateTo);

  useEffect(() => {
    if (isInvalidRange) {
      setErrorMessage('Data początkowa „Od” nie może być późniejsza niż data końcowa „Do”.');
      return;
    }

    if (companyFilter === 'none' && !canViewUnassignedCompany) {
      setPayments([]);
      setSummary(null);
      setErrorMessage(null);
      setIsLoading(false);
      return;
    }

    const controller = new AbortController();
    const qs = new URLSearchParams();
    if (dateFrom) qs.set('od', dateFrom);
    if (dateTo) qs.set('do', dateTo);
    if (companyFilter !== 'all') qs.set('firmaId', companyFilter);
    if (selectedProjectId) qs.set('projektId', selectedProjectId);
    if (directionFilter !== 'all') qs.set('kierunek', directionFilter);

    setIsLoading(true);
    setErrorMessage(null);

    fetch(`/api/economy/payments?${qs.toString()}`, {
      credentials: 'same-origin',
      signal: controller.signal,
    })
      .then(async (res) => {
        if (controller.signal.aborted) return;
        if (res.status === 403) {
          setIsForbidden(true);
          setPayments([]);
          setSummary(null);
          setAvailableYears([currentYear]);
          return;
        }
        const data = await res.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (!res.ok) {
          setErrorMessage(data?.error || 'Nie udało się pobrać zestawienia płatności.');
          setPayments([]);
          setSummary(null);
          return;
        }
        setIsForbidden(false);
        setPayments(Array.isArray(data?.payments) ? (data.payments as PaymentEntry[]) : []);
        setSummary((data?.summary as PaymentsSummary) || null);
        setAvailableYears(normalizePaymentYears(data?.availableYears, currentYear));
      })
      .catch((err: any) => {
        if (controller.signal.aborted || err?.name === 'AbortError') return;
        setErrorMessage('Błąd połączenia podczas pobierania płatności.');
        setPayments([]);
        setSummary(null);
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoading(false);
        }
      });

    return () => controller.abort();
  }, [dateFrom, dateTo, companyFilter, selectedProjectId, canViewUnassignedCompany, directionFilter, refreshSignature, isInvalidRange, currentYear]);

  const yearNumbers = useMemo(
    () => normalizePaymentYears(availableYears, currentYear),
    [availableYears, currentYear]
  );

  const selectedYearValue = useMemo(
    () => resolveSelectedYearValue(dateFrom, dateTo, yearNumbers),
    [dateFrom, dateTo, yearNumbers]
  );

  const yearOptions = useMemo<SearchableSelectOption[]>(() => {
    const opts: SearchableSelectOption[] = yearNumbers.map((y) => ({
      value: String(y),
      label: String(y),
    }));
    if (selectedYearValue === PAYMENTS_CUSTOM_YEAR_VALUE) {
      opts.push({
        value: PAYMENTS_CUSTOM_YEAR_VALUE,
        label: PAYMENTS_CUSTOM_YEAR_LABEL,
      });
    }
    return opts;
  }, [yearNumbers, selectedYearValue]);

  const handleYearChange = (nextVal: string) => {
    if (!nextVal || nextVal === PAYMENTS_CUSTOM_YEAR_VALUE) return;
    const yr = Number(nextVal);
    if (!Number.isInteger(yr) || yr < 1900 || yr > 2999) return;
    const range = getYearDateRange(yr);
    setDateFrom(range.od);
    setDateTo(range.do);
  };

  const handleToggleDateSort = () => {
    setDateSortDirection((prev) => (prev === 'desc' ? 'asc' : 'desc'));
  };

  const { overdue: overdueItems, planned: plannedItems } = useMemo(() => {
    const split = splitUpcomingPayments(payments);
    return {
      overdue: sortPaymentsByDate(split.overdue, dateSortDirection),
      planned: sortPaymentsByDate(split.planned, dateSortDirection),
    };
  }, [payments, dateSortDirection]);
  const confirmedItems = useMemo(
    () => sortPaymentsByDate(getConfirmedPayments(payments), dateSortDirection),
    [payments, dateSortDirection]
  );

  if (isForbidden) {
    return null;
  }

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, current: PaymentsViewTab) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const idx = TAB_ORDER.indexOf(current);
    const delta = e.key === 'ArrowRight' ? 1 : -1;
    const next = TAB_ORDER[(idx + delta + TAB_ORDER.length) % TAB_ORDER.length];
    setActiveTab(next);
    tabRefs.current[next]?.focus();
  };

  const handleExportPaymentsCsv = () => {
    if (!summary) return;
    const csvContent = exportPaymentsCsv({
      tab: activeTab,
      payments,
      summary,
      companiesById,
      projectsById,
      sortDirection: dateSortDirection,
    });
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = buildPaymentsExportFilename(activeTab, summary.od, summary.do);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    onNotify?.('Wyeksportowano widok płatności do pliku CSV.', 'success');
  };

  const upcomingEmpty = overdueItems.length === 0 && plannedItems.length === 0;
  const confirmedEmpty = confirmedItems.length === 0;
  const summaryEmpty = !summary || summary.liczbaPozycji === 0;

  return (
    <section
      aria-labelledby={`${uidPrefix}-heading`}
      data-testid="economy-payments-section"
      className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-xs space-y-4"
    >
      {/* Nagłówek i eksport */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h3
            id={`${uidPrefix}-heading`}
            className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200 flex items-center gap-1.5"
          >
            <CalendarClock className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400" aria-hidden="true" />
            <span>Płatności</span>
          </h3>
          <p className="text-[11px] text-slate-600 dark:text-slate-300">
            Wpływy z transz (bez pominiętych) oraz wydatki z kosztów i zamówień kontrahentów (bez przetargów).
          </p>
        </div>

        <button
          type="button"
          onClick={handleExportPaymentsCsv}
          disabled={!summary || isLoading || isInvalidRange}
          data-testid="economy-payments-export-csv"
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 disabled:cursor-not-allowed text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-600 transition-colors focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400"
        >
          <Download className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Eksportuj CSV</span>
        </button>
      </div>

      {/* Zakładki widoków (role="tablist") */}
      <div
        role="tablist"
        aria-label="Widoki sekcji Płatności"
        className="flex flex-wrap items-center gap-1.5 border-b border-slate-200 dark:border-slate-800 pb-2.5"
      >
        <button
          ref={(el) => {
            tabRefs.current.upcoming = el;
          }}
          type="button"
          role="tab"
          id={`${uidPrefix}-tab-upcoming`}
          aria-selected={activeTab === 'upcoming'}
          aria-controls={`${uidPrefix}-panel-upcoming`}
          tabIndex={activeTab === 'upcoming' ? 0 : -1}
          data-testid="economy-payments-tab-upcoming"
          onClick={() => setActiveTab('upcoming')}
          onKeyDown={(e) => handleTabKeyDown(e, 'upcoming')}
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400 ${
            activeTab === 'upcoming'
              ? 'bg-sky-700 text-white shadow-2xs'
              : 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700'
          }`}
        >
          <CalendarClock className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Nadchodzące (planowane)</span>
        </button>

        <button
          ref={(el) => {
            tabRefs.current.confirmed = el;
          }}
          type="button"
          role="tab"
          id={`${uidPrefix}-tab-confirmed`}
          aria-selected={activeTab === 'confirmed'}
          aria-controls={`${uidPrefix}-panel-confirmed`}
          tabIndex={activeTab === 'confirmed' ? 0 : -1}
          data-testid="economy-payments-tab-confirmed"
          onClick={() => setActiveTab('confirmed')}
          onKeyDown={(e) => handleTabKeyDown(e, 'confirmed')}
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400 ${
            activeTab === 'confirmed'
              ? 'bg-sky-700 text-white shadow-2xs'
              : 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700'
          }`}
        >
          <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Wykonane (potwierdzone)</span>
        </button>

        <button
          ref={(el) => {
            tabRefs.current.summary = el;
          }}
          type="button"
          role="tab"
          id={`${uidPrefix}-tab-summary`}
          aria-selected={activeTab === 'summary'}
          aria-controls={`${uidPrefix}-panel-summary`}
          tabIndex={activeTab === 'summary' ? 0 : -1}
          data-testid="economy-payments-tab-summary"
          onClick={() => setActiveTab('summary')}
          onKeyDown={(e) => handleTabKeyDown(e, 'summary')}
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400 ${
            activeTab === 'summary'
              ? 'bg-sky-700 text-white shadow-2xs'
              : 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700'
          }`}
        >
          <PieChart className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Zestawienie</span>
        </button>
      </div>

      {/* Filtry: firma (przyciski w stylu Ekonomii), zakres dat, kierunek */}
      <div className="space-y-3">
        <div
          role="group"
          aria-label="Filtr firmy dla płatności"
          className="flex flex-wrap items-center gap-1.5"
        >
          <button
            type="button"
            aria-pressed={companyFilter === 'all'}
            data-testid="economy-payments-company-btn-all"
            onClick={() => setCompanyFilter('all')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400 ${
              companyFilter === 'all'
                ? 'bg-sky-700 text-white shadow-2xs'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700'
            }`}
          >
            <Building2 className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Wszystkie</span>
          </button>

          {activeCompanies.map((comp) => (
            <button
              key={comp.id}
              type="button"
              aria-pressed={companyFilter === comp.id}
              data-testid={`economy-payments-company-btn-${comp.id}`}
              onClick={() => setCompanyFilter(comp.id)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400 ${
                companyFilter === comp.id
                  ? 'bg-sky-700 text-white shadow-2xs'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700'
              }`}
            >
              <span>
                {comp.letter} - {comp.name}
              </span>
              {comp.vatPayer === false && (
                <span
                  className={`px-1.5 py-0.5 rounded text-[10px] font-semibold border ${
                    companyFilter === comp.id
                      ? 'bg-amber-900/50 text-amber-100 border-amber-200/50'
                      : 'bg-amber-100 dark:bg-amber-950/70 text-amber-900 dark:text-amber-200 border-amber-300 dark:border-amber-700'
                  }`}
                >
                  Zwolniona z VAT
                </span>
              )}
            </button>
          ))}

          {canViewUnassignedCompany && (
            <button
              type="button"
              aria-pressed={companyFilter === 'none'}
              data-testid="economy-payments-company-btn-none"
              onClick={() => setCompanyFilter('none')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400 ${
                companyFilter === 'none'
                  ? 'bg-sky-700 text-white shadow-2xs'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700'
              }`}
            >
              <span>Bez firmy</span>
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-end gap-3 text-xs">
          <div className="flex flex-col gap-1">
            <label
              htmlFor={`${uidPrefix}-filter-from`}
              className="text-[11px] font-semibold text-slate-700 dark:text-slate-200"
            >
              Od
            </label>
            <input
              id={`${uidPrefix}-filter-from`}
              type="date"
              value={dateFrom}
              data-testid="economy-payments-filter-from"
              onChange={(e) => setDateFrom(e.target.value)}
              className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 text-xs focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400"
            />
          </div>

          <div className="flex flex-col gap-1">
            <label
              htmlFor={`${uidPrefix}-filter-to`}
              className="text-[11px] font-semibold text-slate-700 dark:text-slate-200"
            >
              Do
            </label>
            <input
              id={`${uidPrefix}-filter-to`}
              type="date"
              value={dateTo}
              data-testid="economy-payments-filter-to"
              onChange={(e) => setDateTo(e.target.value)}
              className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 text-xs focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400"
            />
          </div>

          <div className="flex flex-col gap-1 w-36">
            <label
              htmlFor={`${uidPrefix}-filter-year`}
              className="text-[11px] font-semibold text-slate-700 dark:text-slate-200"
            >
              Rok
            </label>
            <SearchableSelect
              id={`${uidPrefix}-filter-year`}
              options={yearOptions}
              value={selectedYearValue}
              onChange={handleYearChange}
              allowEmptyOption={false}
              showClearButton={false}
              placeholder="Wybierz rok…"
              noResultsText="Brak pasującego roku."
              testId="economy-payments-filter-year"
            />
          </div>

          <div className="flex flex-col gap-1">
            <label
              htmlFor={`${uidPrefix}-filter-direction`}
              className="text-[11px] font-semibold text-slate-700 dark:text-slate-200"
            >
              Kierunek
            </label>
            <select
              id={`${uidPrefix}-filter-direction`}
              value={directionFilter}
              data-testid="economy-payments-filter-direction"
              onChange={(e) => setDirectionFilter(e.target.value as PaymentsDirectionFilter)}
              className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 text-xs focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400"
            >
              <option value="all">Wszystkie</option>
              <option value="wplyw">Wpływ</option>
              <option value="wydatek">Wydatek</option>
            </select>
          </div>
        </div>
      </div>

      {/* Komunikaty błędu / ładowania */}
      {errorMessage && (
        <div
          role="alert"
          className="px-3 py-2 rounded-lg border border-rose-300 dark:border-rose-700 bg-rose-50 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 text-xs font-medium"
        >
          {errorMessage}
        </div>
      )}

      {isLoading && (
        <div
          role="status"
          className="py-6 text-center text-xs text-slate-600 dark:text-slate-300"
        >
          Ładowanie płatności…
        </div>
      )}

      {/* Panel 1: Nadchodzące (planowane) + wyraźna sekcja Zaległe */}
      {!isLoading && !errorMessage && activeTab === 'upcoming' && (
        <div
          role="tabpanel"
          id={`${uidPrefix}-panel-upcoming`}
          aria-labelledby={`${uidPrefix}-tab-upcoming`}
          data-testid="economy-payments-panel-upcoming"
          className="space-y-4"
        >
          {upcomingEmpty ? (
            <div
              data-testid="economy-payments-empty"
              className="py-8 text-center text-sm text-slate-600 dark:text-slate-300 border border-dashed border-slate-300 dark:border-slate-700 rounded-lg"
            >
              {(() => {
                const selectedProj = selectedProjectId ? projectsById.get(selectedProjectId) ?? null : null;
                const msg = buildWorkspaceFilterEmptyMessage({
                  subject: 'płatności',
                  selectedProject: selectedProj,
                  companyFilter,
                  companies,
                });
                if (msg) {
                  return (
                    <WorkspaceFilterEmptyState
                      message={msg}
                      onResetFilters={() => {
                        if (onResetWorkspaceFilters) onResetWorkspaceFilters();
                        else setCompanyFilter('all');
                      }}
                      compact
                    />
                  );
                }
                return PAYMENTS_EMPTY_TEXT;
              })()}
            </div>
          ) : (
            <>
              {overdueItems.length > 0 && (
                <section
                  aria-labelledby={`${uidPrefix}-overdue-heading`}
                  data-testid="economy-payments-overdue-section"
                  className="rounded-lg border border-rose-300 dark:border-rose-800 bg-rose-50/70 dark:bg-rose-950/30 p-3 space-y-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <h4
                      id={`${uidPrefix}-overdue-heading`}
                      className="text-xs font-bold text-rose-800 dark:text-rose-200 flex items-center gap-1.5"
                    >
                      <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Zaległe ({overdueItems.length})</span>
                    </h4>
                    <span className="px-2 py-0.5 rounded border border-rose-300 dark:border-rose-700 bg-rose-100 dark:bg-rose-950/80 text-rose-800 dark:text-rose-200 text-[11px] font-semibold">
                      Zaległe
                    </span>
                  </div>
                  <div className="bg-white dark:bg-slate-900 rounded-lg">
                    <PaymentsTable
                      items={overdueItems}
                      companiesById={companiesById}
                      projectsById={projectsById}
                      isDark={isDark}
                      scrollLabel="Lista zaległych płatności"
                      testId="economy-payments-overdue-table"
                      sortDirection={dateSortDirection}
                      onToggleSort={handleToggleDateSort}
                      onSelectPayment={onSelectPayment}
                    />
                  </div>
                </section>
              )}

              <section
                aria-labelledby={`${uidPrefix}-planned-heading`}
                data-testid="economy-payments-planned-section"
                className="space-y-2"
              >
                <h4
                  id={`${uidPrefix}-planned-heading`}
                  className="text-xs font-bold text-slate-800 dark:text-slate-100"
                >
                  Zaplanowane ({plannedItems.length})
                </h4>
                {plannedItems.length === 0 ? (
                  <div className="py-5 text-center text-xs text-slate-600 dark:text-slate-300 border border-dashed border-slate-300 dark:border-slate-700 rounded-lg">
                    {PAYMENTS_EMPTY_TEXT}
                  </div>
                ) : (
                  <PaymentsTable
                    items={plannedItems}
                    companiesById={companiesById}
                    projectsById={projectsById}
                    isDark={isDark}
                    scrollLabel="Lista zaplanowanych płatności"
                    testId="economy-payments-planned-table"
                    sortDirection={dateSortDirection}
                    onToggleSort={handleToggleDateSort}
                    onSelectPayment={onSelectPayment}
                  />
                )}
              </section>
            </>
          )}
        </div>
      )}

      {/* Panel 2: Wykonane (potwierdzone) */}
      {!isLoading && !errorMessage && activeTab === 'confirmed' && (
        <div
          role="tabpanel"
          id={`${uidPrefix}-panel-confirmed`}
          aria-labelledby={`${uidPrefix}-tab-confirmed`}
          data-testid="economy-payments-panel-confirmed"
        >
          {confirmedEmpty ? (
            <div
              data-testid="economy-payments-empty"
              className="py-8 text-center text-sm text-slate-600 dark:text-slate-300 border border-dashed border-slate-300 dark:border-slate-700 rounded-lg"
            >
              {(() => {
                const selectedProj = selectedProjectId ? projectsById.get(selectedProjectId) ?? null : null;
                const msg = buildWorkspaceFilterEmptyMessage({
                  subject: 'wykonanych płatności',
                  selectedProject: selectedProj,
                  companyFilter,
                  companies,
                });
                if (msg) {
                  return (
                    <WorkspaceFilterEmptyState
                      message={msg}
                      onResetFilters={() => {
                        if (onResetWorkspaceFilters) onResetWorkspaceFilters();
                        else setCompanyFilter('all');
                      }}
                      compact
                    />
                  );
                }
                return PAYMENTS_EMPTY_TEXT;
              })()}
            </div>
          ) : (
            <PaymentsTable
              items={confirmedItems}
              companiesById={companiesById}
              projectsById={projectsById}
              isDark={isDark}
              scrollLabel="Lista wykonanych (potwierdzonych) płatności"
              testId="economy-payments-confirmed-table"
              sortDirection={dateSortDirection}
              onToggleSort={handleToggleDateSort}
              onSelectPayment={onSelectPayment}
            />
          )}
        </div>
      )}

      {/* Panel 3: Zestawienie (wyłącznie dane z serwera — bez ponownego sumowania po stronie klienta) */}
      {!isLoading && !errorMessage && activeTab === 'summary' && (
        <div
          role="tabpanel"
          id={`${uidPrefix}-panel-summary`}
          aria-labelledby={`${uidPrefix}-tab-summary`}
          data-testid="economy-payments-panel-summary"
          className="space-y-4"
        >
          {summaryEmpty ? (
            <div
              data-testid="economy-payments-empty"
              className="py-8 text-center text-sm text-slate-600 dark:text-slate-300 border border-dashed border-slate-300 dark:border-slate-700 rounded-lg"
            >
              {(() => {
                const selectedProj = selectedProjectId ? projectsById.get(selectedProjectId) ?? null : null;
                const msg = buildWorkspaceFilterEmptyMessage({
                  subject: 'płatności do zestawienia',
                  selectedProject: selectedProj,
                  companyFilter,
                  companies,
                });
                if (msg) {
                  return (
                    <WorkspaceFilterEmptyState
                      message={msg}
                      onResetFilters={() => {
                        if (onResetWorkspaceFilters) onResetWorkspaceFilters();
                        else setCompanyFilter('all');
                      }}
                      compact
                    />
                  );
                }
                return PAYMENTS_EMPTY_TEXT;
              })()}
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                {[
                  {
                    key: 'potwierdzone',
                    label: 'Potwierdzone',
                    bucket: summary.potwierdzone,
                    saldo: summary.saldoPotwierdzone,
                    cardClass:
                      'border-emerald-300 dark:border-emerald-800 bg-emerald-50/60 dark:bg-emerald-950/30',
                    headingClass: 'text-emerald-900 dark:text-emerald-200',
                  },
                  {
                    key: 'zaplanowane',
                    label: 'Zaplanowane',
                    bucket: summary.zaplanowane,
                    saldo: summary.saldoPlanowane,
                    cardClass:
                      'border-sky-300 dark:border-sky-800 bg-sky-50/60 dark:bg-sky-950/30',
                    headingClass: 'text-sky-900 dark:text-sky-200',
                  },
                  {
                    key: 'zalegle',
                    label: 'Zaległe',
                    bucket: summary.zalegle,
                    saldo: summary.zalegle.saldo,
                    cardClass:
                      'border-rose-300 dark:border-rose-800 bg-rose-50/60 dark:bg-rose-950/30',
                    headingClass: 'text-rose-900 dark:text-rose-200',
                  },
                  {
                    key: 'razem',
                    label: 'Razem',
                    bucket: summary.razem,
                    saldo: summary.razem.saldo,
                    cardClass:
                      'border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60',
                    headingClass: 'text-slate-900 dark:text-white',
                  },
                ].map((card) => (
                  <div
                    key={card.key}
                    data-testid={`economy-payments-summary-card-${card.key}`}
                    className={`rounded-lg border p-3 space-y-1.5 ${card.cardClass}`}
                  >
                    <h4 className={`text-xs font-bold ${card.headingClass}`}>{card.label}</h4>
                    <dl className="space-y-1 text-xs">
                      <div className="flex justify-between gap-2">
                        <dt className="text-slate-700 dark:text-slate-300">Wpływy</dt>
                        <dd className="font-semibold tabular-nums text-emerald-800 dark:text-emerald-300">
                          {formatPaymentAmount(card.bucket.wplywy)}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-slate-700 dark:text-slate-300">Wydatki</dt>
                        <dd className="font-semibold tabular-nums text-rose-800 dark:text-rose-300">
                          {formatPaymentAmount(card.bucket.wydatki)}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2 pt-1 border-t border-slate-300/70 dark:border-slate-600/70">
                        <dt className="font-semibold text-slate-900 dark:text-slate-100">Saldo</dt>
                        <dd
                          className={`font-bold tabular-nums ${
                            card.saldo >= 0
                              ? 'text-emerald-800 dark:text-emerald-300'
                              : 'text-rose-800 dark:text-rose-300'
                          }`}
                        >
                          {formatPaymentSignedAmount(card.saldo)}
                        </dd>
                      </div>
                    </dl>
                  </div>
                ))}
              </div>

              {/* Rozbicie wg miesięcy */}
              <div className="space-y-2">
                <h4 className="text-xs font-bold text-slate-800 dark:text-slate-100">
                  Rozbicie według miesięcy
                </h4>
                <ScrollRegion
                  label="Tabela rozbicia płatności według miesięcy"
                  className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg"
                >
                  <table
                    className="w-full text-left border-collapse text-xs"
                    data-testid="economy-payments-months-table"
                  >
                    <thead className="bg-slate-50 dark:bg-slate-800/80 text-slate-700 dark:text-slate-200 border-b border-slate-200 dark:border-slate-700">
                      <tr>
                        <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap">
                          Miesiąc
                        </th>
                        <th scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">
                          Potwierdzone (wpł. / wyd.)
                        </th>
                        <th scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">
                          Zaplanowane (wpł. / wyd.)
                        </th>
                        <th scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">
                          Zaległe (wpł. / wyd.)
                        </th>
                        <th scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">
                          Saldo razem
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                      {summary.wgMiesiecy.map((m) => (
                        <tr key={m.miesiac} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                          <td className="px-3 py-2 font-semibold text-slate-900 dark:text-white whitespace-nowrap">
                            {formatPaymentMonthLabel(m.miesiac)}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                            {formatPaymentAmount(m.potwierdzone.wplywy)} /{' '}
                            {formatPaymentAmount(m.potwierdzone.wydatki)}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                            {formatPaymentAmount(m.zaplanowane.wplywy)} /{' '}
                            {formatPaymentAmount(m.zaplanowane.wydatki)}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                            {formatPaymentAmount(m.zalegle.wplywy)} /{' '}
                            {formatPaymentAmount(m.zalegle.wydatki)}
                          </td>
                          <td
                            className={`px-3 py-2 text-right font-bold tabular-nums whitespace-nowrap ${
                              m.razem.saldo >= 0
                                ? 'text-emerald-800 dark:text-emerald-300'
                                : 'text-rose-800 dark:text-rose-300'
                            }`}
                          >
                            {formatPaymentSignedAmount(m.razem.saldo)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </ScrollRegion>
              </div>

              {/* Rozbicie wg firm */}
              <div className="space-y-2">
                <h4 className="text-xs font-bold text-slate-800 dark:text-slate-100">
                  Rozbicie według firm
                </h4>
                <ScrollRegion
                  label="Tabela rozbicia płatności według firm"
                  className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg"
                >
                  <table
                    className="w-full text-left border-collapse text-xs"
                    data-testid="economy-payments-companies-table"
                  >
                    <thead className="bg-slate-50 dark:bg-slate-800/80 text-slate-700 dark:text-slate-200 border-b border-slate-200 dark:border-slate-700">
                      <tr>
                        <th scope="col" className="px-3 py-2 font-semibold min-w-[160px]">
                          Firma
                        </th>
                        <th scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">
                          Potwierdzone (wpł. / wyd.)
                        </th>
                        <th scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">
                          Zaplanowane (wpł. / wyd.)
                        </th>
                        <th scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">
                          Zaległe (wpł. / wyd.)
                        </th>
                        <th scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">
                          Saldo razem
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                      {summary.wgFirm.map((f) => {
                        const companyObj = f.firmaId ? companiesById.get(f.firmaId) : undefined;
                        return (
                          <tr
                            key={f.firmaId ?? '__none__'}
                            className="hover:bg-slate-50 dark:hover:bg-slate-800/40"
                          >
                            <td className="px-3 py-2 font-semibold text-slate-900 dark:text-white whitespace-nowrap">
                              {companyObj ? (
                                <div className="inline-flex items-center gap-1.5">
                                  <span
                                    style={getCompanyBadgeColors(
                                      companyObj,
                                      isDark ? 'dark' : 'light'
                                    )}
                                    className="text-[11px] font-bold px-1.5 py-0.5 rounded border shrink-0"
                                  >
                                    {companyObj.letter}
                                  </span>
                                  <span>{companyObj.name}</span>
                                </div>
                              ) : (
                                f.firmaNazwa
                              )}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                              {formatPaymentAmount(f.potwierdzone.wplywy)} /{' '}
                              {formatPaymentAmount(f.potwierdzone.wydatki)}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                              {formatPaymentAmount(f.zaplanowane.wplywy)} /{' '}
                              {formatPaymentAmount(f.zaplanowane.wydatki)}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                              {formatPaymentAmount(f.zalegle.wplywy)} /{' '}
                              {formatPaymentAmount(f.zalegle.wydatki)}
                            </td>
                            <td
                              className={`px-3 py-2 text-right font-bold tabular-nums whitespace-nowrap ${
                                f.razem.saldo >= 0
                                  ? 'text-emerald-800 dark:text-emerald-300'
                                  : 'text-rose-800 dark:text-rose-300'
                              }`}
                            >
                              {formatPaymentSignedAmount(f.razem.saldo)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </ScrollRegion>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
};
