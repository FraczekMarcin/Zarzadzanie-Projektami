import type { Company, PaymentTranche, Project, VatExemptionLimit } from '../types/index.js';
import { getTodayIsoInTimezone } from './deadlines.js';
import { extractProjectYear } from './economy.js';
import { computeProjectFinance } from './finance.js';
import { addMoney, parseMoney, roundMoney, subtractMoney, toGrosze } from './money.js';

export const VAT_LIMIT_YEAR_MIN = 2000;
export const VAT_LIMIT_YEAR_MAX = 2100;
export const VAT_LIMIT_MAX_PLN = 999_999_999.99;
export const VAT_LIMIT_MAX_YEARS = 30;

const ALLOWED_VAT_LIMIT_KEYS = new Set<string>(['year', 'limitPln']);
const FORBIDDEN_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);
const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})/;

export interface VatExemptionLimitsValidationResult {
  valid: boolean;
  limits?: VatExemptionLimit[];
  error?: string;
  field?: string;
}

export type VatLimitItemKind = 'projekt' | 'przetarg';
export type VatLimitTenderStatus = 'trwajacy' | 'wygrany';

export interface VatLimitBreakdownItem {
  type: VatLimitItemKind;
  id: string;
  number: string;
  name: string;
  status?: VatLimitTenderStatus;
  invoicedPln: number;
  plannedPln: number;
  totalPln: number;
}

export interface VatRevenueBreakdown {
  invoicedPln: number;
  plannedPln: number;
  totalPln: number;
}

export interface VatRevenueYearWithItems extends VatRevenueBreakdown {
  items: VatLimitBreakdownItem[];
}

export interface VatLimitUsage {
  year: number;
  limitPln: number | null;
  invoicedPln: number;
  plannedPln: number;
  usedPln: number;
  remainingPln: number | null;
  percent: number | null;
  exceeded: boolean;
}

export interface ProjectedVatLimitUsage extends VatLimitUsage {
  baseUsedPln: number;
  addedRevenuePln: number;
  willExceed: boolean;
  shortfallPln: number;
}

export interface VatLimitSummaryRow extends VatLimitUsage {
  company: Company;
  companyId: string;
  companyName: string;
  companyLetter: string;
  tendersPln?: number;
}

export interface LegacyVatLimitsMigrationResult {
  changed: boolean;
  limits: VatExemptionLimit[];
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Ścisła walidacja tablicy rocznych limitów zwolnienia z VAT (używana w API PUT /api/vat-limits).
 * Wymaga tablicy obiektów `{ year, limitPln }` (bez nieznanych kluczy, duplikatów lat i spoza zakresów).
 */
export function validateVatExemptionLimits(rawLimits: unknown): VatExemptionLimitsValidationResult {
  if (!Array.isArray(rawLimits)) {
    return {
      valid: false,
      error: 'Limity zwolnienia z VAT (vatExemptionLimits) muszą być tablicą.',
      field: 'vatExemptionLimits',
    };
  }

  if (rawLimits.length > VAT_LIMIT_MAX_YEARS) {
    return {
      valid: false,
      error: `Można zdefiniować maksymalnie ${VAT_LIMIT_MAX_YEARS} limitów rocznych.`,
      field: 'vatExemptionLimits',
    };
  }

  const seenYears = new Set<number>();
  const normalized: VatExemptionLimit[] = [];
  const maxGrosze = toGrosze(VAT_LIMIT_MAX_PLN);

  for (let i = 0; i < rawLimits.length; i++) {
    const item = rawLimits[i];
    if (!isPlainObject(item)) {
      return {
        valid: false,
        error: `Pozycja nr ${i + 1} w limitach zwolnienia z VAT musi być obiektem.`,
        field: 'vatExemptionLimits',
      };
    }

    for (const key of Object.keys(item)) {
      if (FORBIDDEN_KEYS.has(key)) {
        return {
          valid: false,
          error: 'Niedozwolony klucz w pozycji limitu zwolnienia z VAT.',
          field: 'vatExemptionLimits',
        };
      }
      if (!ALLOWED_VAT_LIMIT_KEYS.has(key)) {
        return {
          valid: false,
          error: `Nieznane pole "${key}" w pozycji limitu zwolnienia z VAT.`,
          field: 'vatExemptionLimits',
        };
      }
    }

    const rawYear = item.year;
    if (typeof rawYear !== 'number' || !Number.isInteger(rawYear)) {
      return {
        valid: false,
        error: `Rok w pozycji nr ${i + 1} limitu VAT musi być liczbą całkowitą.`,
        field: 'vatExemptionLimits',
      };
    }
    if (rawYear < VAT_LIMIT_YEAR_MIN || rawYear > VAT_LIMIT_YEAR_MAX) {
      return {
        valid: false,
        error: `Rok limitu VAT musi mieścić się w zakresie ${VAT_LIMIT_YEAR_MIN}–${VAT_LIMIT_YEAR_MAX}.`,
        field: 'vatExemptionLimits',
      };
    }
    if (seenYears.has(rawYear)) {
      return {
        valid: false,
        error: `Rok ${rawYear} występuje więcej niż raz w limitach zwolnienia z VAT.`,
        field: 'vatExemptionLimits',
      };
    }

    const rawLimit = item.limitPln;
    if (typeof rawLimit !== 'number' || !Number.isFinite(rawLimit)) {
      return {
        valid: false,
        error: `Kwota limitu VAT dla roku ${rawYear} musi być liczbą.`,
        field: 'vatExemptionLimits',
      };
    }

    const parsedLimit = parseMoney(rawLimit);
    if (parsedLimit === null) {
      return {
        valid: false,
        error: `Kwota limitu VAT dla roku ${rawYear} może mieć maksymalnie dwa miejsca po przecinku i nie może być ujemna.`,
        field: 'vatExemptionLimits',
      };
    }

    if (parsedLimit <= 0 || toGrosze(parsedLimit) > maxGrosze) {
      return {
        valid: false,
        error: `Kwota limitu VAT dla roku ${rawYear} musi być większa od 0 i nie przekraczać 999 999 999,99 zł.`,
        field: 'vatExemptionLimits',
      };
    }

    seenYears.add(rawYear);
    normalized.push({ year: rawYear, limitPln: parsedLimit });
  }

  normalized.sort((a, b) => a.year - b.year);
  return { valid: true, limits: normalized };
}

/**
 * Odporna sanitizacja limitów przy imporcie stanu i ładowaniu z dysku.
 * Zwraca posortowaną tablicę poprawnych wpisów lub undefined, gdy brak poprawnych pozycji.
 */
export function sanitizeVatExemptionLimits(rawLimits: unknown): VatExemptionLimit[] | undefined {
  if (!Array.isArray(rawLimits)) return undefined;

  const seenYears = new Set<number>();
  const normalized: VatExemptionLimit[] = [];
  const maxGrosze = toGrosze(VAT_LIMIT_MAX_PLN);

  for (const item of rawLimits) {
    if (normalized.length >= VAT_LIMIT_MAX_YEARS) break;
    if (!isPlainObject(item)) continue;

    const year = item.year;
    if (
      typeof year !== 'number' ||
      !Number.isInteger(year) ||
      year < VAT_LIMIT_YEAR_MIN ||
      year > VAT_LIMIT_YEAR_MAX ||
      seenYears.has(year)
    ) {
      continue;
    }

    const rawLimit = item.limitPln;
    if (typeof rawLimit !== 'number' || !Number.isFinite(rawLimit)) continue;
    const parsed = parseMoney(rawLimit);
    if (parsed === null || parsed <= 0 || toGrosze(parsed) > maxGrosze) continue;

    seenYears.add(year);
    normalized.push({ year, limitPln: parsed });
  }

  if (normalized.length === 0) return undefined;
  normalized.sort((a, b) => a.year - b.year);
  return normalized;
}

/**
 * Zwraca znormalizowaną tablicę globalnych limitów z `appState.serverSettings.vatExemptionLimits`
 * (zawsze posortowaną rosnąco po roku).
 */
export function getGlobalVatLimitsForState(appState: any): VatExemptionLimit[] {
  const raw = appState?.serverSettings?.vatExemptionLimits;
  if (!Array.isArray(raw)) return [];
  return sanitizeVatExemptionLimits(raw) ?? [];
}

/**
 * Jednorazowa migracja historycznych limitów per-firma (`company.vatExemptionLimits`)
 * do jednego globalnego ustawienia `appState.serverSettings.vatExemptionLimits`.
 *
 * Reguła scalania (P123):
 * - Migracja uruchamia się WYŁĄCZNIE gdy `serverSettings.vatExemptionLimits === undefined`.
 *   (Jeśli admin świadomie zapisał pustą tablicę `[]`, migracja nie nadpisuje jego decyzji.)
 * - Jeśli dla danego roku kilka firm ma ustawione limity, wybierana jest NAJWIĘKSZA wartość `limitPln`.
 * - Historyczne pola `company.vatExemptionLimits` NIE są usuwane (zachowana zgodność wsteczna).
 */
export function migrateLegacyCompanyVatLimits(appState: any): LegacyVatLimitsMigrationResult {
  if (!appState || typeof appState !== 'object') {
    return { changed: false, limits: [] };
  }

  if (
    appState.serverSettings &&
    typeof appState.serverSettings === 'object' &&
    appState.serverSettings.vatExemptionLimits !== undefined
  ) {
    return {
      changed: false,
      limits: sanitizeVatExemptionLimits(appState.serverSettings.vatExemptionLimits) ?? [],
    };
  }

  const companies = Array.isArray(appState.companies) ? appState.companies : [];
  const maxByYear = new Map<number, number>();

  for (const company of companies) {
    if (!company || typeof company !== 'object') continue;
    const sanitized = sanitizeVatExemptionLimits(company.vatExemptionLimits);
    if (!sanitized) continue;
    for (const entry of sanitized) {
      const prev = maxByYear.get(entry.year);
      if (prev === undefined || toGrosze(entry.limitPln) > toGrosze(prev)) {
        maxByYear.set(entry.year, entry.limitPln);
      }
    }
  }

  if (maxByYear.size === 0) {
    return { changed: false, limits: [] };
  }

  const sorted = Array.from(maxByYear.entries())
    .map(([year, limitPln]) => ({ year, limitPln }))
    .sort((a, b) => a.year - b.year);
  const limits = sorted.length > VAT_LIMIT_MAX_YEARS ? sorted.slice(-VAT_LIMIT_MAX_YEARS) : sorted;

  if (!appState.serverSettings || typeof appState.serverSettings !== 'object') {
    appState.serverSettings = {};
  }
  appState.serverSettings.vatExemptionLimits = limits;

  return { changed: true, limits };
}

function extractIsoDatePrefix(dateStr?: string | null): string | null {
  if (typeof dateStr !== 'string') return null;
  const trimmed = dateStr.trim();
  const match = trimmed.match(ISO_DATE_PREFIX_RE);
  if (!match) return null;
  const yr = Number(match[1]);
  const mo = Number(match[2]);
  const da = Number(match[3]);
  if (!Number.isInteger(yr) || yr < 1900 || yr > 2999) return null;
  if (!Number.isInteger(mo) || mo < 1 || mo > 12) return null;
  if (!Number.isInteger(da) || da < 1 || da > 31) return null;
  const dt = new Date(Date.UTC(yr, mo - 1, da));
  if (dt.getUTCFullYear() !== yr || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== da) {
    return null;
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function extractYearFromDateString(dateStr?: string | null): number | null {
  const prefix = extractIsoDatePrefix(dateStr);
  if (!prefix) return null;
  return Number(prefix.slice(0, 4));
}

function resolveTodayIso(todayIso?: string | null): string {
  const normalized = extractIsoDatePrefix(todayIso);
  return normalized ?? getTodayIsoInTimezone('Europe/Warsaw');
}

/**
 * Wyznacza rok podatkowy przychodu dla pojedynczej transzy płatności (P123):
 * 1) transze pominięte (`isSkipped`) nie liczą się (zwraca null),
 * 2) rok z terminu płatności transzy (`tranche.dueDate`),
 * 3) w razie braku — rok z terminu zakończenia projektu (`project.dueDate`),
 * 4) w razie braku — rok projektu z klucza/daty rozpoczęcia (`extractProjectYear`).
 * Data faktycznej zapłaty (`paidAt`) NIE decyduje o roku podatkowym.
 * Parsowanie prefiksu YYYY-MM-DD unika przesunięć stref czasowych na granicy 31.12 / 01.01.
 */
export function getRevenueYearForTranche(
  tranche: PaymentTranche | null | undefined,
  project: Pick<Project, 'key' | 'startDate' | 'dueDate'> | null | undefined
): number | null {
  if (!tranche || tranche.isSkipped) return null;

  const trancheDueYear = extractYearFromDateString(tranche.dueDate);
  if (trancheDueYear !== null) return trancheDueYear;

  if (project) {
    const projectDueYear = extractYearFromDateString(project.dueDate);
    if (projectDueYear !== null) return projectDueYear;
    return extractProjectYear(project);
  }

  return null;
}

/**
 * Reguła naliczania przychodu firmy zwolnionej z VAT w podziale na lata podatkowe (P123).
 *
 * UWAGA KSIĘGOWA (pojedynczy punkt prawdy — łatwy do korekty po konsultacji z księgową):
 * - Liczymy wyłącznie projekty przypisane do wskazanej firmy (`project.companyId === company.id`).
 * - Wykluczamy projekty demo (`isDemo === true`) oraz obiekty z kosza (`inTrash` / `isDeleted` / `deletedAt`).
 * - Projekty zarchiwizowane (`isArchived === true`) SĄ wliczane do przychodu firmy.
 * - Kwota to przychód netto (dla firmy zwolnionej z VAT `vatPayer === false` brutto = netto).
 * - Brak podwójnego liczenia:
 *   (a) Projekt z transzami (`paymentTranches.length > 0`): liczymy wyłącznie niepominięte transze (`!t.isSkipped`).
 *       Rok = `dueDate` transzy → `project.dueDate` → `extractProjectYear(project)`. NIE używamy `paidAt`.
 *       Kwota: dla opłaconej transzy (`isPaid`) `paidAmount ?? amountNet`, w przeciwnym razie `amountNet`.
 *   (b) Projekt bez transz (`paymentTranches.length === 0`): cały `effectiveRevenueNet`
 *       (`computeProjectFinance(project, company).effectiveRevenueNet`) przypisywany jest do roku z `project.dueDate`,
 *       a przy braku — `extractProjectYear(project)`.
 *   (c) Podział `invoicedPln` / `plannedPln`:
 *       - `invoicedPln`: transza opłacona (`isPaid`) LUB `effectiveDueDate <= todayIso`
 *         (dla projektu bez transz: `project.dueDate <= todayIso`).
 *       - `plannedPln`: pozostałe pozycje.
 */
export function computeCompanyRevenueDetailsByYear(
  projects: readonly Project[] | null | undefined,
  company: Pick<Company, 'id' | 'vatPayer' | 'vatExemptionBasis'> | null | undefined,
  todayIso?: string | null
): Record<number, VatRevenueYearWithItems> {
  const byYear: Record<number, VatRevenueYearWithItems> = {};
  const projectItemsByYear = new Map<number, Map<string, VatLimitBreakdownItem>>();

  if (!company || !company.id || !Array.isArray(projects)) {
    return byYear;
  }

  const resolvedToday = resolveTodayIso(todayIso);

  const addEntry = (
    year: number,
    project: Project,
    amountNet: number,
    isInvoiced: boolean
  ): void => {
    const safeAmount = roundMoney(amountNet);
    if (toGrosze(safeAmount) <= 0) return;

    const prev = byYear[year] || { invoicedPln: 0, plannedPln: 0, totalPln: 0, items: [] };
    const invoicedPln = isInvoiced ? addMoney(prev.invoicedPln, safeAmount) : prev.invoicedPln;
    const plannedPln = !isInvoiced ? addMoney(prev.plannedPln, safeAmount) : prev.plannedPln;
    byYear[year] = {
      invoicedPln,
      plannedPln,
      totalPln: addMoney(invoicedPln, plannedPln),
      items: prev.items,
    };

    let yearMap = projectItemsByYear.get(year);
    if (!yearMap) {
      yearMap = new Map<string, VatLimitBreakdownItem>();
      projectItemsByYear.set(year, yearMap);
    }

    const existing = yearMap.get(project.id);
    if (existing) {
      const nextInvoiced = isInvoiced
        ? addMoney(existing.invoicedPln, safeAmount)
        : existing.invoicedPln;
      const nextPlanned = !isInvoiced
        ? addMoney(existing.plannedPln, safeAmount)
        : existing.plannedPln;
      existing.invoicedPln = nextInvoiced;
      existing.plannedPln = nextPlanned;
      existing.totalPln = addMoney(nextInvoiced, nextPlanned);
    } else {
      yearMap.set(project.id, {
        type: 'projekt',
        id: project.id,
        number: typeof project.key === 'string' ? project.key : '',
        name: typeof project.name === 'string' ? project.name : '',
        invoicedPln: isInvoiced ? safeAmount : 0,
        plannedPln: !isInvoiced ? safeAmount : 0,
        totalPln: safeAmount,
      });
    }
  };

  for (const project of projects) {
    if (!project || typeof project !== 'object') continue;
    if (project.companyId !== company.id) continue;
    if (project.isDemo) continue;
    if ((project as any).inTrash || (project as any).isDeleted || (project as any).deletedAt) {
      continue;
    }

    const projectDueDate = extractIsoDatePrefix(project.dueDate);
    const tranches = Array.isArray(project.paymentTranches) ? project.paymentTranches : [];

    if (tranches.length > 0) {
      for (const tranche of tranches) {
        if (!tranche || tranche.isSkipped) continue;
        const year = getRevenueYearForTranche(tranche, project);
        if (year === null) continue;

        const rawAmount = tranche.isPaid
          ? tranche.paidAmount ?? tranche.amountNet ?? 0
          : tranche.amountNet ?? 0;
        const amountNet = roundMoney(Number(rawAmount));
        if (!Number.isFinite(amountNet) || toGrosze(amountNet) <= 0) continue;

        const trancheDueDate = extractIsoDatePrefix(tranche.dueDate);
        const effectiveDueDate = trancheDueDate ?? projectDueDate;
        const isInvoiced =
          Boolean(tranche.isPaid) || (effectiveDueDate !== null && effectiveDueDate <= resolvedToday);

        addEntry(year, project, amountNet, isInvoiced);
      }
      continue;
    }

    const projectYear =
      projectDueDate !== null ? Number(projectDueDate.slice(0, 4)) : extractProjectYear(project);
    if (projectYear === null) continue;

    const summary = computeProjectFinance(project, company);
    const revenueNet = roundMoney(summary.effectiveRevenueNet);
    if (!Number.isFinite(revenueNet) || toGrosze(revenueNet) <= 0) continue;

    const isInvoiced = projectDueDate !== null && projectDueDate <= resolvedToday;
    addEntry(projectYear, project, revenueNet, isInvoiced);
  }

  for (const [year, yearMap] of projectItemsByYear.entries()) {
    if (byYear[year]) {
      byYear[year].items = Array.from(yearMap.values());
    }
  }

  return byYear;
}

export function computeCompanyRevenueBreakdownByYear(
  projects: readonly Project[] | null | undefined,
  company: Pick<Company, 'id' | 'vatPayer' | 'vatExemptionBasis'> | null | undefined,
  todayIso?: string | null
): Record<number, VatRevenueBreakdown> {
  const details = computeCompanyRevenueDetailsByYear(projects, company, todayIso);
  const byYear: Record<number, VatRevenueBreakdown> = {};
  for (const [rawYear, val] of Object.entries(details)) {
    byYear[Number(rawYear)] = {
      invoicedPln: val.invoicedPln,
      plannedPln: val.plannedPln,
      totalPln: val.totalPln,
    };
  }
  return byYear;
}

/**
 * Zwraca łączny przychód (`totalPln`) firmy w podziale na lata podatkowe.
 */
export function computeCompanyRevenueByYear(
  projects: readonly Project[] | null | undefined,
  company: Pick<Company, 'id' | 'vatPayer' | 'vatExemptionBasis'> | null | undefined,
  todayIso?: string | null
): Record<number, number> {
  const breakdown = computeCompanyRevenueBreakdownByYear(projects, company, todayIso);
  const result: Record<number, number> = {};
  for (const [rawYear, val] of Object.entries(breakdown)) {
    result[Number(rawYear)] = val.totalPln;
  }
  return result;
}

export function getEffectiveGlobalLimitForYear(
  company: Pick<Company, 'vatPayer'> | null | undefined,
  globalLimits: readonly VatExemptionLimit[] | null | undefined,
  year: number
): number | null {
  // Limity zwolnienia z VAT dotyczą wyłącznie firm ze statusem vatPayer === false.
  // Źródłem limitów są WYŁĄCZNIE globalne limity (serverSettings.vatExemptionLimits).
  if (!company || company.vatPayer !== false) return null;
  if (!Array.isArray(globalLimits) || globalLimits.length === 0) return null;
  const found = globalLimits.find((entry) => entry && entry.year === year);
  if (!found || typeof found.limitPln !== 'number' || !Number.isFinite(found.limitPln)) {
    return null;
  }
  const rounded = roundMoney(found.limitPln);
  return toGrosze(rounded) > 0 ? rounded : null;
}

export function buildUsageFromBreakdownAndLimit(
  year: number,
  invoicedPln: number,
  plannedPln: number,
  limitPln: number | null,
  extraPln = 0
): VatLimitUsage {
  const safeInvoiced = roundMoney(Math.max(0, Number.isFinite(invoicedPln) ? invoicedPln : 0));
  const safePlanned = roundMoney(Math.max(0, Number.isFinite(plannedPln) ? plannedPln : 0));
  const safeExtra = roundMoney(Math.max(0, Number.isFinite(extraPln) ? extraPln : 0));
  const safeUsed = addMoney(addMoney(safeInvoiced, safePlanned), safeExtra);

  if (limitPln === null) {
    return {
      year,
      limitPln: null,
      invoicedPln: safeInvoiced,
      plannedPln: safePlanned,
      usedPln: safeUsed,
      remainingPln: null,
      percent: null,
      exceeded: false,
    };
  }

  const remainingPln = subtractMoney(limitPln, safeUsed);
  const usedGrosze = toGrosze(safeUsed);
  const limitGrosze = toGrosze(limitPln);
  const percent =
    limitGrosze > 0 ? Math.round(((usedGrosze / limitGrosze) * 100) * 10) / 10 : null;
  const exceeded = usedGrosze > limitGrosze;

  return {
    year,
    limitPln,
    invoicedPln: safeInvoiced,
    plannedPln: safePlanned,
    usedPln: safeUsed,
    remainingPln,
    percent,
    exceeded,
  };
}

/**
 * Oblicza wykorzystanie globalnego rocznego limitu zwolnienia z VAT dla wskazanej firmy i roku.
 * Nie odczytuje przestarzałego pola `company.vatExemptionLimits`.
 */
export function computeVatLimitUsage(
  projects: readonly Project[] | null | undefined,
  company: Pick<Company, 'id' | 'vatPayer' | 'vatExemptionBasis'> | null | undefined,
  year: number,
  globalLimits?: readonly VatExemptionLimit[] | null,
  todayIso?: string | null
): VatLimitUsage {
  const breakdownByYear = computeCompanyRevenueBreakdownByYear(projects, company, todayIso);
  const yearBreakdown = breakdownByYear[year] || { invoicedPln: 0, plannedPln: 0, totalPln: 0 };
  const limitPln = getEffectiveGlobalLimitForYear(company, globalLimits, year);
  return buildUsageFromBreakdownAndLimit(
    year,
    yearBreakdown.invoicedPln,
    yearBreakdown.plannedPln,
    limitPln
  );
}

/**
 * Oblicza prognozowane wykorzystanie globalnego limitu zwolnienia z VAT po doliczeniu planowanego przychodu
 * nowego lub edytowanego projektu (z opcjonalnym wykluczeniem dotychczasowego przychodu `excludeProjectId`).
 */
export function computeProjectedLimitUsage(
  projects: readonly Project[] | null | undefined,
  company: Pick<Company, 'id' | 'vatPayer' | 'vatExemptionBasis'> | null | undefined,
  year: number,
  newProjectRevenueNet: number,
  excludeProjectId?: string,
  globalLimits?: readonly VatExemptionLimit[] | null,
  todayIso?: string | null
): ProjectedVatLimitUsage {
  const filteredProjects =
    Array.isArray(projects) && excludeProjectId
      ? projects.filter((p) => p && p.id !== excludeProjectId)
      : projects;

  const baseUsage = computeVatLimitUsage(filteredProjects, company, year, globalLimits, todayIso);
  const addedRevenuePln =
    typeof newProjectRevenueNet === 'number' &&
    Number.isFinite(newProjectRevenueNet) &&
    newProjectRevenueNet > 0
      ? roundMoney(newProjectRevenueNet)
      : 0;

  const projectedPlannedPln = addMoney(baseUsage.plannedPln, addedRevenuePln);
  const projectedUsage = buildUsageFromBreakdownAndLimit(
    year,
    baseUsage.invoicedPln,
    projectedPlannedPln,
    baseUsage.limitPln
  );
  const willExceed = projectedUsage.limitPln !== null && projectedUsage.exceeded;
  const shortfallPln =
    willExceed && projectedUsage.limitPln !== null
      ? Math.max(0, subtractMoney(projectedUsage.usedPln, projectedUsage.limitPln))
      : 0;

  return {
    ...projectedUsage,
    baseUsedPln: baseUsage.usedPln,
    addedRevenuePln,
    willExceed,
    shortfallPln,
  };
}

/**
 * Zwraca zestawienie limitów VAT dla wszystkich firm zwolnionych z VAT (`vatPayer === false`),
 * WYŁĄCZNIE dla lat posiadających globalny limit w `globalLimits`.
 * Brak globalnego limitu na dany rok = brak wiersza dla tego roku.
 */
export function computeVatLimitSummary(
  projects: readonly Project[] | null | undefined,
  companies: readonly Company[] | null | undefined,
  globalLimits?: readonly VatExemptionLimit[] | null,
  todayIso?: string | null
): VatLimitSummaryRow[] {
  if (!Array.isArray(companies) || companies.length === 0) return [];
  const normalizedLimits = sanitizeVatExemptionLimits(globalLimits);
  if (!normalizedLimits || normalizedLimits.length === 0) return [];

  const rows: VatLimitSummaryRow[] = [];

  for (const company of companies) {
    if (!company || company.vatPayer !== false) continue;

    const breakdownByYear = computeCompanyRevenueBreakdownByYear(projects, company, todayIso);
    for (const lim of normalizedLimits) {
      const year = lim.year;
      const yearBreakdown = breakdownByYear[year] || { invoicedPln: 0, plannedPln: 0, totalPln: 0 };
      const usage = buildUsageFromBreakdownAndLimit(
        year,
        yearBreakdown.invoicedPln,
        yearBreakdown.plannedPln,
        lim.limitPln
      );
      rows.push({
        company,
        companyId: company.id,
        companyName: company.name,
        companyLetter: company.letter,
        ...usage,
      });
    }
  }

  return rows;
}

/**
 * Wybiera lata do wyświetlenia w podsumowaniu limitów VAT (P123):
 * - zachowuje `currentYear - 1` i `currentYear`, jeśli mają zdefiniowany globalny limit (`limitPln !== null`),
 * - zachowuje lata przyszłe (`> currentYear`) wyłącznie gdy `plannedPln + tendersPln > 0`,
 * - odrzuca lata starsze niż `currentYear - 1`.
 */
export function selectVatLimitYearsToShow<
  T extends { year: number; limitPln: number | null; plannedPln?: number; tendersPln?: number }
>(rows: readonly T[], currentYear: number): T[] {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  return rows.filter((row) => {
    if (!row || !Number.isInteger(row.year)) return false;
    if (row.year < currentYear - 1) return false;
    if (row.year === currentYear - 1 || row.year === currentYear) {
      return row.limitPln !== null;
    }
    const futurePlanned = addMoney(row.plannedPln ?? 0, row.tendersPln ?? 0);
    return toGrosze(futurePlanned) > 0;
  });
}
