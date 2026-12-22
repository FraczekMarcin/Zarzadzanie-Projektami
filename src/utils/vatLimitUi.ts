import type { Company, Project, User, VatExemptionLimit } from '../types/index.js';
import { addMoney, formatMoney, parseMoney, toGrosze } from './money.js';
import { can } from './permissions.js';
import {
  VAT_LIMIT_MAX_PLN,
  VAT_LIMIT_MAX_YEARS,
  VAT_LIMIT_YEAR_MAX,
  VAT_LIMIT_YEAR_MIN,
  VatLimitSummaryRow,
  VatLimitTenderStatus,
  computeProjectedLimitUsage,
  computeVatLimitUsage,
} from './vatLimit.js';

export interface VatLimitRowDraft {
  uid: string;
  yearInput: string;
  limitInput: string;
}

export interface VatLimitRowError {
  yearError?: string;
  limitError?: string;
}

export interface VatLimitDraftValidationResult {
  valid: boolean;
  limits: VatExemptionLimit[];
  rowErrors: Record<string, VatLimitRowError>;
  formError?: string;
}

export type VatLimitStatusBadgeKind = 'exceeded' | 'warning' | 'ok' | 'no_limit';

const YEAR_PREFIX_RE = /^(\d{4})(?:-|$)/;

/**
 * Konwertuje zapisane limity firmy na listę wierszy formularza posortowaną malejąco po roku.
 */
export function buildVatLimitDrafts(
  limits: readonly VatExemptionLimit[] | null | undefined,
  uidPrefix = 'vat-lim'
): VatLimitRowDraft[] {
  if (!Array.isArray(limits) || limits.length === 0) return [];
  return [...limits]
    .sort((a, b) => b.year - a.year)
    .map((item, idx) => ({
      uid: `${uidPrefix}-${item.year}-${idx}`,
      yearInput: String(item.year),
      limitInput: formatMoneyInputValue(item.limitPln),
    }));
}

export function formatMoneyInputValue(amount: number): string {
  if (!Number.isFinite(amount)) return '';
  const rounded = Math.round((amount + Number.EPSILON) * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
}

/**
 * Sortuje wiersze robocze limitów malejąco po roku (niepoprawne lata trafiają na górę/koniec deterministycznie).
 */
export function sortVatLimitDraftsDesc(drafts: readonly VatLimitRowDraft[]): VatLimitRowDraft[] {
  return [...drafts].sort((a, b) => {
    const ya = Number(a.yearInput.trim());
    const yb = Number(b.yearInput.trim());
    const validA = Number.isInteger(ya);
    const validB = Number.isInteger(yb);
    if (validA && validB) return yb - ya;
    if (validA && !validB) return -1;
    if (!validA && validB) return 1;
    return 0;
  });
}

/**
 * Proponuje kolejny wiersz limitu: domyślnie kolejny rok po najwyższym z listy (lub bieżący rok)
 * oraz kwotę limitu z najnowszego/poprzedniego wpisu.
 */
export function createSuggestedVatLimitDraft(
  existingDrafts: readonly VatLimitRowDraft[],
  currentYear: number,
  uid: string
): VatLimitRowDraft {
  const parsedYears: Array<{ year: number; limitInput: string }> = [];
  const usedYears = new Set<number>();

  for (const row of existingDrafts) {
    const yr = Number(row.yearInput.trim());
    if (Number.isInteger(yr) && yr >= VAT_LIMIT_YEAR_MIN && yr <= VAT_LIMIT_YEAR_MAX) {
      usedYears.add(yr);
      parsedYears.push({ year: yr, limitInput: row.limitInput.trim() });
    }
  }

  let suggestedYear = Math.min(VAT_LIMIT_YEAR_MAX, Math.max(VAT_LIMIT_YEAR_MIN, currentYear));
  let suggestedLimit = '';

  if (parsedYears.length > 0) {
    parsedYears.sort((a, b) => b.year - a.year);
    const highest = parsedYears[0];
    suggestedLimit = highest.limitInput;

    let candidate = highest.year + 1;
    while (candidate <= VAT_LIMIT_YEAR_MAX && usedYears.has(candidate)) {
      candidate += 1;
    }
    if (candidate <= VAT_LIMIT_YEAR_MAX) {
      suggestedYear = candidate;
    } else {
      let fallback = highest.year - 1;
      while (fallback >= VAT_LIMIT_YEAR_MIN && usedYears.has(fallback)) {
        fallback -= 1;
      }
      if (fallback >= VAT_LIMIT_YEAR_MIN) {
        suggestedYear = fallback;
      }
    }
  } else {
    const firstValidLimit = existingDrafts.find((d) => d.limitInput.trim().length > 0);
    if (firstValidLimit) {
      suggestedLimit = firstValidLimit.limitInput.trim();
    }
  }

  return {
    uid,
    yearInput: String(suggestedYear),
    limitInput: suggestedLimit,
  };
}

/**
 * Waliduje wiersze formularza limitów zwolnienia z VAT, zwracając błędy per pole/wiersz
 * oraz znormalizowaną tablicę posortowaną rosnąco po roku do wysłania na serwer.
 */
export function validateVatLimitDrafts(
  drafts: readonly VatLimitRowDraft[]
): VatLimitDraftValidationResult {
  const rowErrors: Record<string, VatLimitRowError> = {};
  const limits: VatExemptionLimit[] = [];
  const maxGrosze = toGrosze(VAT_LIMIT_MAX_PLN);

  if (drafts.length > VAT_LIMIT_MAX_YEARS) {
    return {
      valid: false,
      limits: [],
      rowErrors,
      formError: `Można zdefiniować maksymalnie ${VAT_LIMIT_MAX_YEARS} limitów rocznych dla jednej firmy.`,
    };
  }

  const yearOwners = new Map<number, string[]>();

  for (const row of drafts) {
    const err: VatLimitRowError = {};
    const rawYear = row.yearInput.trim();
    const parsedYear = rawYear ? Number(rawYear) : Number.NaN;

    if (!rawYear || !/^\d{4}$/.test(rawYear) || !Number.isInteger(parsedYear)) {
      err.yearError = `Podaj poprawny rok (${VAT_LIMIT_YEAR_MIN}–${VAT_LIMIT_YEAR_MAX}).`;
    } else if (parsedYear < VAT_LIMIT_YEAR_MIN || parsedYear > VAT_LIMIT_YEAR_MAX) {
      err.yearError = `Rok musi mieścić się w zakresie ${VAT_LIMIT_YEAR_MIN}–${VAT_LIMIT_YEAR_MAX}.`;
    } else {
      const list = yearOwners.get(parsedYear) || [];
      list.push(row.uid);
      yearOwners.set(parsedYear, list);
    }

    const rawLimit = row.limitInput.trim();
    if (!rawLimit) {
      err.limitError = 'Podaj kwotę limitu w zł.';
    } else {
      const parsedLimit = parseMoney(rawLimit);
      if (parsedLimit === null) {
        err.limitError = 'Podaj poprawną kwotę (maks. 2 miejsca po przecinku).';
      } else if (parsedLimit <= 0 || toGrosze(parsedLimit) > maxGrosze) {
        err.limitError = 'Kwota limitu musi być większa od 0 i ≤ 999 999 999,99 zł.';
      } else if (!err.yearError) {
        limits.push({ year: parsedYear, limitPln: parsedLimit });
      }
    }

    if (err.yearError || err.limitError) {
      rowErrors[row.uid] = err;
    }
  }

  for (const [year, uids] of yearOwners.entries()) {
    if (uids.length > 1) {
      for (const uid of uids) {
        rowErrors[uid] = {
          ...(rowErrors[uid] || {}),
          yearError: `Rok ${year} jest zduplikowany.`,
        };
      }
    }
  }

  const firstRowWithError = drafts.find((row) => Boolean(rowErrors[row.uid]));
  if (firstRowWithError) {
    const e = rowErrors[firstRowWithError.uid];
    return {
      valid: false,
      limits: [],
      rowErrors,
      formError: e?.yearError || e?.limitError || 'Popraw błędy w sekcji limitów przychodu.',
    };
  }

  limits.sort((a, b) => a.year - b.year);
  return {
    valid: true,
    limits,
    rowErrors: {},
  };
}

export function formatVatLimitPercent(percent: number | null): string {
  if (percent === null || !Number.isFinite(percent)) return '—';
  const rounded = Math.round(percent * 10) / 10;
  return `${String(rounded).replace('.', ',')}%`;
}

/**
 * Zwraca krótki opis rocznego limitu i bieżącego wykorzystania do wiersza listy firm w Ustawieniach.
 */
export function formatCompanyListVatLimitSummary(
  projects: readonly Project[] | null | undefined,
  company: Pick<Company, 'id' | 'vatPayer' | 'vatExemptionBasis'>,
  currentYear: number,
  globalLimits?: readonly { year: number; limitPln: number }[] | null
): string | null {
  if (!company || company.vatPayer !== false) return null;
  const usage = computeVatLimitUsage(projects, company, currentYear, globalLimits);
  if (usage.limitPln === null) {
    return `Limit ${currentYear}: Brak limitu`;
  }
  const pctText = formatVatLimitPercent(usage.percent);
  return `Limit ${currentYear}: ${formatMoney(usage.limitPln)} zł, wykorzystano ${pctText}${usage.exceeded ? ' (przekroczony)' : ''}`;
}

export function extractProjectFormYear(startDate?: string | null, fallbackYear = new Date().getFullYear()): number {
  if (typeof startDate === 'string') {
    const match = startDate.trim().match(YEAR_PREFIX_RE);
    if (match) {
      const yr = Number(match[1]);
      if (Number.isInteger(yr) && yr >= 1900 && yr <= 2999) {
        return yr;
      }
    }
  }
  return fallbackYear;
}

export function shouldShowVisibleProjectsScopeNote(
  user: Pick<User, 'id' | 'role' | 'groupIds' | 'companyIds' | 'permissionGrants' | 'permissionDenials' | 'effectivePermissions'> | null | undefined
): boolean {
  if (!user) return false;
  return !can(user, 'projects.view') || !can(user, 'finance.view');
}

export interface ProjectVatLimitInfo {
  year: number;
  hasLimit: boolean;
  limitPln: number | null;
  usedPln: number;
  remainingPln: number | null;
  percent: number | null;
  exceeded: boolean;
  projectedRemainingPln: number | null;
  projectedPercent: number | null;
  willExceed: boolean;
  shortfallPln: number;
  mainMessage: string;
  projectedMessage: string | null;
  warningMessage: string | null;
}

export function buildProjectVatLimitInfo(params: {
  projects: readonly Project[] | null | undefined;
  company: Pick<Company, 'id' | 'vatPayer' | 'vatExemptionBasis'> | null | undefined;
  startDate?: string | null;
  fallbackYear: number;
  projectValueNet?: number | null;
  excludeProjectId?: string;
  globalLimits?: readonly { year: number; limitPln: number }[] | null;
}): ProjectVatLimitInfo | null {
  const { projects, company, startDate, fallbackYear, projectValueNet, excludeProjectId, globalLimits } = params;
  if (!company || company.vatPayer !== false) return null;

  const year = extractProjectFormYear(startDate, fallbackYear);
  const usage = computeVatLimitUsage(projects, company, year, globalLimits);

  if (usage.limitPln === null) {
    return {
      year,
      hasLimit: false,
      limitPln: null,
      usedPln: usage.usedPln,
      remainingPln: null,
      percent: null,
      exceeded: false,
      projectedRemainingPln: null,
      projectedPercent: null,
      willExceed: false,
      shortfallPln: 0,
      mainMessage: `Brak zdefiniowanego limitu na ${year} – ustaw w Ustawienia → Firmy`,
      projectedMessage: null,
      warningMessage: null,
    };
  }

  const mainMessage = `Limit przychodu ${year}: ${formatMoney(usage.limitPln)} zł, wykorzystano ${formatMoney(usage.usedPln)} zł, pozostało ${formatMoney(usage.remainingPln ?? 0)} zł`;

  const hasAddedValue =
    typeof projectValueNet === 'number' && Number.isFinite(projectValueNet) && projectValueNet > 0;

  if (!hasAddedValue) {
    return {
      year,
      hasLimit: true,
      limitPln: usage.limitPln,
      usedPln: usage.usedPln,
      remainingPln: usage.remainingPln,
      percent: usage.percent,
      exceeded: usage.exceeded,
      projectedRemainingPln: null,
      projectedPercent: null,
      willExceed: false,
      shortfallPln: 0,
      mainMessage,
      projectedMessage: null,
      warningMessage: null,
    };
  }

  const projected = computeProjectedLimitUsage(
    projects,
    company,
    year,
    projectValueNet,
    excludeProjectId,
    globalLimits
  );

  const projectedMessage = `Po doliczeniu projektu: pozostało ${formatMoney(projected.remainingPln ?? 0)} zł (${formatVatLimitPercent(projected.percent)} limitu)`;
  const warningMessage = projected.willExceed
    ? `Przekroczenie limitu o ${formatMoney(projected.shortfallPln)} zł`
    : null;

  return {
    year,
    hasLimit: true,
    limitPln: usage.limitPln,
    usedPln: usage.usedPln,
    remainingPln: usage.remainingPln,
    percent: usage.percent,
    exceeded: usage.exceeded,
    projectedRemainingPln: projected.remainingPln,
    projectedPercent: projected.percent,
    willExceed: projected.willExceed,
    shortfallPln: projected.shortfallPln,
    mainMessage,
    projectedMessage,
    warningMessage,
  };
}

export function getVatLimitStatusBadgeKind(
  row: Pick<VatLimitSummaryRow, 'limitPln' | 'percent' | 'exceeded'>
): VatLimitStatusBadgeKind {
  if (row.limitPln === null) return 'no_limit';
  if (row.exceeded) return 'exceeded';
  if (row.percent !== null && row.percent > 80) return 'warning';
  return 'ok';
}

export function getVatLimitStatusLabel(
  row: Pick<VatLimitSummaryRow, 'limitPln' | 'percent' | 'exceeded'>
): string {
  const kind = getVatLimitStatusBadgeKind(row);
  if (kind === 'exceeded') return 'Przekroczony';
  if (kind === 'warning') return 'Powyżej 80%';
  if (kind === 'no_limit') return 'Brak limitu';
  return 'W normie';
}

export function filterVatLimitSummaryRows(
  rows: readonly VatLimitSummaryRow[],
  companyFilter: string,
  yearFilter: number | 'all'
): VatLimitSummaryRow[] {
  if (companyFilter === 'none') return [];
  return rows.filter((row) => {
    if (companyFilter !== 'all' && row.companyId !== companyFilter) {
      return false;
    }
    if (yearFilter !== 'all' && row.year !== yearFilter) {
      return false;
    }
    return true;
  });
}

export function hasMatchingExemptCompanyWithLimits(
  companies: readonly Company[] | null | undefined,
  companyFilter: string,
  globalLimits?: readonly { year: number; limitPln: number }[] | null
): boolean {
  if (!Array.isArray(companies) || companyFilter === 'none') return false;
  if (!Array.isArray(globalLimits) || globalLimits.length === 0) return false;
  return companies.some((c) => {
    if (!c || c.vatPayer !== false) return false;
    if (companyFilter !== 'all' && c.id !== companyFilter) return false;
    return true;
  });
}

export interface VatLimitSimulateRowLike {
  year: number;
  limitPln: number | null;
  invoicedPln: number;
  plannedPln: number;
  tendersPln: number;
  extraPln: number;
  remainingBefore: number | null;
  remainingAfter: number | null;
  willExceed: boolean;
  shortfallPln: number;
  warnings?: string[];
}

export interface FormattedVatLimitNoticeRow {
  year: number;
  hasLimit: boolean;
  isExceeded: boolean;
  isDepletedOrExceeded: boolean;
  extraPln: number;
  prefixText: string;
  remainingText: string | null;
  suffixText: string | null;
  exceededText: string | null;
  warnings: string[];
  fullText: string;
}

export function getVatLimitTenderBadgeLabel(status?: VatLimitTenderStatus): string {
  return status === 'wygrany' ? 'Przetarg · Wygrany' : 'Przetarg · Trwający';
}

export function formatVatLimitNoLimitMessage(year: number): string {
  return `Brak zdefiniowanego limitu na ${year} – administrator ustawia go w Ustawieniach`;
}

export function formatVatLimitExceededMessage(shortfallPln: number): string {
  return `Przekroczenie limitu o ${formatMoney(Math.max(0, shortfallPln))} zł`;
}

export function isVatLimitSimulateRowExceededOrZero(
  row: Pick<VatLimitSimulateRowLike, 'limitPln' | 'remainingAfter' | 'willExceed'>
): boolean {
  if (row.limitPln === null) return false;
  if (row.willExceed) return true;
  return row.remainingAfter !== null && row.remainingAfter <= 0;
}

export function formatVatLimitSimulateRow(
  row: VatLimitSimulateRowLike,
  subjectLabel = 'po dodaniu projektu'
): FormattedVatLimitNoticeRow {
  const warnings = Array.isArray(row.warnings)
    ? row.warnings.filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
    : [];

  const extraPln =
    typeof row.extraPln === 'number' && Number.isFinite(row.extraPln) && row.extraPln > 0
      ? row.extraPln
      : 0;

  if (row.limitPln === null) {
    const msg = formatVatLimitNoLimitMessage(row.year);
    return {
      year: row.year,
      hasLimit: false,
      isExceeded: false,
      isDepletedOrExceeded: false,
      extraPln,
      prefixText: msg,
      remainingText: null,
      suffixText: null,
      exceededText: null,
      warnings,
      fullText: msg,
    };
  }

  const usedTotal = addMoney(addMoney(row.invoicedPln, row.plannedPln), row.tendersPln);
  const remainingAfter = row.remainingAfter ?? 0;
  const isExceeded = Boolean(row.willExceed || remainingAfter < 0);
  const isDepletedOrExceeded = isVatLimitSimulateRowExceededOrZero(row);
  const shortfall =
    row.shortfallPln > 0 ? row.shortfallPln : remainingAfter < 0 ? Math.abs(remainingAfter) : 0;

  const prefixText = `Limit ${row.year}: ${formatMoney(row.limitPln)} zł, wykorzystano ${formatMoney(usedTotal)} zł (zafakturowane ${formatMoney(row.invoicedPln)} zł, przewidywane ${formatMoney(row.plannedPln)} zł, przetargi ${formatMoney(row.tendersPln)} zł), `;
  const remainingText = `pozostało ${formatMoney(remainingAfter)} zł`;
  const suffixText = ` ${subjectLabel}`;
  const exceededText = isExceeded
    ? formatVatLimitExceededMessage(shortfall)
    : remainingAfter === 0
      ? 'Limit został w pełni wykorzystany (pozostało 0,00 zł)'
      : null;

  return {
    year: row.year,
    hasLimit: true,
    isExceeded,
    isDepletedOrExceeded,
    extraPln,
    prefixText,
    remainingText,
    suffixText,
    exceededText,
    warnings,
    fullText: `${prefixText}${remainingText}${suffixText}${exceededText ? `. ${exceededText}` : ''}`,
  };
}

/**
 * Wybiera wiersze symulacji wyłącznie dla dotkniętych lat (z pozycji `entries` lub `fallbackYears`).
 * Jeśli dla danego roku serwer nie zwrócił wiersza (np. brak limitu i przychodów),
 * wstawiany jest wiersz zastępczy z `limitPln: null`.
 */
export function selectAffectedSimulateRows(
  rows: readonly VatLimitSimulateRowLike[],
  affectedYears: readonly number[]
): VatLimitSimulateRowLike[] {
  const uniqueYears = Array.from(
    new Set(affectedYears.filter((y) => Number.isInteger(y) && y >= 1900 && y <= 2999))
  ).sort((a, b) => a - b);

  if (uniqueYears.length === 0) return [];

  const byYear = new Map<number, VatLimitSimulateRowLike>();
  for (const r of rows) {
    if (r && Number.isInteger(r.year)) {
      byYear.set(r.year, r);
    }
  }

  return uniqueYears.map((yr) => {
    const existing = byYear.get(yr);
    if (existing) return existing;
    return {
      year: yr,
      limitPln: null,
      invoicedPln: 0,
      plannedPln: 0,
      tendersPln: 0,
      extraPln: 0,
      remainingBefore: null,
      remainingAfter: null,
      willExceed: false,
      shortfallPln: 0,
      warnings: [],
    };
  });
}
