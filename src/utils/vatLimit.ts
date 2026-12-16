import type { Company, PaymentTranche, Project, VatExemptionLimit } from '../types/index.js';
import { extractProjectYear } from './economy.js';
import { computeProjectFinance } from './finance.js';
import { addMoney, parseMoney, roundMoney, subtractMoney, toGrosze } from './money.js';

export const VAT_LIMIT_YEAR_MIN = 2000;
export const VAT_LIMIT_YEAR_MAX = 2100;
export const VAT_LIMIT_MAX_PLN = 999_999_999.99;
export const VAT_LIMIT_MAX_YEARS = 30;

const ALLOWED_VAT_LIMIT_KEYS = new Set<string>(['year', 'limitPln']);
const FORBIDDEN_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);
const ISO_DATE_YEAR_RE = /^(\d{4})-\d{2}-\d{2}/;

export interface VatExemptionLimitsValidationResult {
  valid: boolean;
  limits?: VatExemptionLimit[];
  error?: string;
  field?: string;
}

export interface VatLimitUsage {
  year: number;
  limitPln: number | null;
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
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Ścisła walidacja tablicy rocznych limitów zwolnienia z VAT (używana w API POST/PUT/PATCH).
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
      error: `Można zdefiniować maksymalnie ${VAT_LIMIT_MAX_YEARS} limitów rocznych dla jednej firmy.`,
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

function extractYearFromDateString(dateStr?: string | null): number | null {
  if (typeof dateStr !== 'string') return null;
  const trimmed = dateStr.trim();
  const match = trimmed.match(ISO_DATE_YEAR_RE);
  if (!match) return null;
  const yr = Number(match[1]);
  if (!Number.isInteger(yr) || yr < 1900 || yr > 2999) return null;
  return yr;
}

/**
 * Wyznacza rok podatkowy przychodu dla pojedynczej transzy płatności:
 * 1) transze pominięte (`isSkipped`) nie liczą się (zwraca null),
 * 2) rok z daty faktycznej zapłaty (`paidAt`),
 * 3) w razie braku — rok z terminu płatności (`dueDate`),
 * 4) w razie braku — rok projektu z klucza/daty rozpoczęcia (`extractProjectYear`).
 * Parsowanie prefiksu YYYY-MM-DD unika przesunięć stref czasowych na granicy 31.12 / 01.01.
 */
export function getRevenueYearForTranche(
  tranche: PaymentTranche | null | undefined,
  project: Pick<Project, 'key' | 'startDate'> | null | undefined
): number | null {
  if (!tranche || tranche.isSkipped) return null;

  const paidYear = extractYearFromDateString(tranche.paidAt);
  if (paidYear !== null) return paidYear;

  const dueYear = extractYearFromDateString(tranche.dueDate);
  if (dueYear !== null) return dueYear;

  return project ? extractProjectYear(project) : null;
}

/**
 * Reguła naliczania przychodu firmy zwolnionej z VAT w podziale na lata podatkowe.
 *
 * UWAGA KSIĘGOWA (pojedynczy punkt prawdy — łatwy do korekty po konsultacji z księgową):
 * - Liczymy wyłącznie projekty przypisane do wskazanej firmy (`project.companyId === company.id`).
 * - Wykluczamy projekty demo (`isDemo === true`) oraz ewentualne obiekty z kosza (`inTrash` / `isDeleted` / `deletedAt`;
 *   w `appState` projekty w koszu są już w osobnej tablicy `trash` poza `projects`).
 * - Projekty zarchiwizowane (`isArchived === true`) SĄ wliczane do przychodu firmy.
 * - Kwota to przychód netto z projektu (dla firmy zwolnionej z VAT `vatPayer === false` brutto = netto).
 * - Brak podwójnego liczenia:
 *   • Jeśli projekt ma zdefiniowane transze płatności (`paymentTranches.length > 0`), przychód pochodzi wyłącznie
 *     z niepominiętych transz (`!t.isSkipped`), przypisanych do roku przez `getRevenueYearForTranche(t, project)`;
 *     wartość bazowa umowy ani wyceny nie są wtedy dodawane osobno.
 *   • Jeśli projekt nie ma transz (`!paymentTranches || paymentTranches.length === 0`), cały efektywny przychód
 *     z wartości projektu (`computeProjectFinance(project, company).effectiveRevenueNet`) przypisywany jest do roku
 *     projektu (`extractProjectYear(project)`).
 */
export function computeCompanyRevenueByYear(
  projects: readonly Project[] | null | undefined,
  company: Pick<Company, 'id' | 'vatPayer' | 'vatExemptionBasis'> | null | undefined
): Record<number, number> {
  const byYear: Record<number, number> = {};
  if (!company || !company.id || !Array.isArray(projects)) {
    return byYear;
  }

  for (const project of projects) {
    if (!project || typeof project !== 'object') continue;
    if (project.companyId !== company.id) continue;
    if (project.isDemo) continue;
    if ((project as any).inTrash || (project as any).isDeleted || (project as any).deletedAt) {
      continue;
    }

    const tranches = Array.isArray(project.paymentTranches) ? project.paymentTranches : [];
    if (tranches.length > 0) {
      for (const tranche of tranches) {
        if (!tranche || tranche.isSkipped) continue;
        const year = getRevenueYearForTranche(tranche, project);
        if (year === null) continue;
        const amountNet = roundMoney(Number(tranche.amountNet || 0));
        if (toGrosze(amountNet) <= 0) continue;
        byYear[year] = addMoney(byYear[year] || 0, amountNet);
      }
      continue;
    }

    const projectYear = extractProjectYear(project);
    if (projectYear === null) continue;
    const summary = computeProjectFinance(project, company);
    const revenueNet = roundMoney(summary.effectiveRevenueNet);
    if (toGrosze(revenueNet) <= 0) continue;
    byYear[projectYear] = addMoney(byYear[projectYear] || 0, revenueNet);
  }

  return byYear;
}

function getEffectiveLimitForYear(
  company: Pick<Company, 'vatPayer' | 'vatExemptionLimits'> | null | undefined,
  year: number
): number | null {
  // Limity zwolnienia z VAT dotyczą wyłącznie firm ze statusem vatPayer === false.
  // Dla płatników VAT zachowane w danych limity są ignorowane w obliczeniach.
  if (!company || company.vatPayer !== false) return null;
  const limits = Array.isArray(company.vatExemptionLimits) ? company.vatExemptionLimits : [];
  const found = limits.find((entry) => entry && entry.year === year);
  if (!found || typeof found.limitPln !== 'number' || !Number.isFinite(found.limitPln)) {
    return null;
  }
  const rounded = roundMoney(found.limitPln);
  return toGrosze(rounded) > 0 ? rounded : null;
}

function buildUsageFromUsedAndLimit(
  year: number,
  usedPln: number,
  limitPln: number | null
): VatLimitUsage {
  const safeUsed = roundMoney(Math.max(0, Number.isFinite(usedPln) ? usedPln : 0));

  if (limitPln === null) {
    return {
      year,
      limitPln: null,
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
    usedPln: safeUsed,
    remainingPln,
    percent,
    exceeded,
  };
}

/**
 * Oblicza wykorzystanie rocznego limitu zwolnienia z VAT dla wskazanej firmy i roku.
 */
export function computeVatLimitUsage(
  projects: readonly Project[] | null | undefined,
  company: Pick<Company, 'id' | 'vatPayer' | 'vatExemptionBasis' | 'vatExemptionLimits'> | null | undefined,
  year: number
): VatLimitUsage {
  const revenueByYear = computeCompanyRevenueByYear(projects, company);
  const usedPln = revenueByYear[year] ?? 0;
  const limitPln = getEffectiveLimitForYear(company, year);
  return buildUsageFromUsedAndLimit(year, usedPln, limitPln);
}

/**
 * Oblicza prognozowane wykorzystanie limitu zwolnienia z VAT po doliczeniu planowanego przychodu
 * nowego lub edytowanego projektu (z opcjonalnym wykluczeniem dotychczasowego przychodu `excludeProjectId`).
 */
export function computeProjectedLimitUsage(
  projects: readonly Project[] | null | undefined,
  company: Pick<Company, 'id' | 'vatPayer' | 'vatExemptionBasis' | 'vatExemptionLimits'> | null | undefined,
  year: number,
  newProjectRevenueNet: number,
  excludeProjectId?: string
): ProjectedVatLimitUsage {
  const filteredProjects =
    Array.isArray(projects) && excludeProjectId
      ? projects.filter((p) => p && p.id !== excludeProjectId)
      : projects;

  const baseUsage = computeVatLimitUsage(filteredProjects, company, year);
  const addedRevenuePln =
    typeof newProjectRevenueNet === 'number' &&
    Number.isFinite(newProjectRevenueNet) &&
    newProjectRevenueNet > 0
      ? roundMoney(newProjectRevenueNet)
      : 0;

  const projectedUsedPln = addMoney(baseUsage.usedPln, addedRevenuePln);
  const projectedUsage = buildUsageFromUsedAndLimit(year, projectedUsedPln, baseUsage.limitPln);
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
 * dla każdego roku posiadającego zdefiniowany limit lub niezerowy przychód.
 */
export function computeVatLimitSummary(
  projects: readonly Project[] | null | undefined,
  companies: readonly Company[] | null | undefined
): VatLimitSummaryRow[] {
  if (!Array.isArray(companies) || companies.length === 0) return [];

  const rows: VatLimitSummaryRow[] = [];

  for (const company of companies) {
    if (!company || company.vatPayer !== false) continue;

    const revenueByYear = computeCompanyRevenueByYear(projects, company);
    const yearsSet = new Set<number>();

    const limits = Array.isArray(company.vatExemptionLimits) ? company.vatExemptionLimits : [];
    for (const lim of limits) {
      if (lim && Number.isInteger(lim.year)) {
        yearsSet.add(lim.year);
      }
    }
    for (const rawYear of Object.keys(revenueByYear)) {
      const yr = Number(rawYear);
      if (Number.isInteger(yr) && toGrosze(revenueByYear[yr] || 0) > 0) {
        yearsSet.add(yr);
      }
    }

    const sortedYears = Array.from(yearsSet).sort((a, b) => a - b);
    for (const year of sortedYears) {
      const usedPln = revenueByYear[year] ?? 0;
      const limitPln = getEffectiveLimitForYear(company, year);
      const usage = buildUsageFromUsedAndLimit(year, usedPln, limitPln);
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
