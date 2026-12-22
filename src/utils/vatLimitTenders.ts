import type { Bidder, Company, Project, Tender, VatExemptionLimit } from '../types/index.js';
import { getTodayIsoInTimezone } from './deadlines.js';
import { addMoney, calcNetFromGross, fromGrosze, parseMoney, roundMoney, subtractMoney, toGrosze } from './money.js';
import {
  COMPONENT_SUM_TOLERANCE_GROSZE,
  isValidIsoDate,
  resolveDefaultVatRate,
  resolveTenderCompanyId,
} from './tenders.js';
import type { VatRateOption } from './variablesSchema.js';
import {
  type VatLimitBreakdownItem,
  type VatLimitTenderStatus,
  computeCompanyRevenueBreakdownByYear,
  computeCompanyRevenueDetailsByYear,
  getEffectiveGlobalLimitForYear,
  sanitizeVatExemptionLimits,
} from './vatLimit.js';

export const MAX_SIMULATE_ENTRIES = 50;
export const MISSING_EXECUTION_DATE_WARNING =
  'Brak terminu wykonania; użyto daty rozstrzygnięcia';

export interface TenderRevenueEntry {
  date: string; // YYYY-MM-DD
  amountNet: number;
}

export interface TenderRevenueResult {
  entries: TenderRevenueEntry[];
  companyId?: string;
  warnings: string[];
}

export interface ActiveTenderMatch {
  active: true;
  company: Company;
  ourOffer: Bidder;
}

export interface SimulateVatLimitEntry {
  date: string; // YYYY-MM-DD
  amountNet: number;
}

export interface SimulateVatLimitYearRow {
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
  warnings: string[];
}

export interface VatLimitBreakdownTotal {
  invoicedPln: number;
  plannedPln: number;
  totalPln: number;
}

export interface VatLimitUsageWithTendersRow {
  companyId: string;
  companyName: string;
  companyLetter: string;
  year: number;
  limitPln: number;
  invoicedPln: number;
  plannedPln: number;
  tendersPln: number;
  usedPln: number;
  remainingPln: number;
  percent: number | null;
  exceeded: boolean;
  items: VatLimitBreakdownItem[];
  itemsTotal: VatLimitBreakdownTotal;
}

function findOurOfferForTender(tender: Tender): Bidder | null {
  const bidders = Array.isArray(tender.bidders) ? tender.bidders : [];
  if (tender.status === 'resolved') {
    if (!tender.winnerBidderId) return null;
    const winner = bidders.find((b) => b && b.id === tender.winnerBidderId);
    if (!winner || !winner.isOurs || winner.isDisqualified) return null;
    return winner;
  }
  const ours = bidders.find(
    (b) => b && b.isOurs && !b.isDisqualified && typeof b.price === 'number' && Number.isFinite(b.price)
  );
  return ours ?? null;
}

/**
 * Sprawdza, czy przetarg jest aktywny dla obliczeń limitu VAT (P123/P137):
 * - brak `linkedProjectId` (nie został jeszcze zamieniony w projekt — bez podwójnego liczenia),
 * - tryb udziału `bidding` (domyślny gdy brak pola; `watching` nie wchodzi do limitu),
 * - status `announced` z naszą niezdyskwalifikowaną ofertą z ceną > 0 i przypisaną firmą zwolnioną z VAT (`tender.companyId`, fallback `ourOffer.companyId`),
 * - LUB status `resolved` z naszą wygraną (niezdyskwalifikowaną) ofertą z ceną > 0 i przypisaną firmą zwolnioną z VAT.
 * Przetargi `cancelled`, przegrane, bez firmy i w trybie `watching` nie są liczone.
 */
export function matchActiveTenderForVatLimit(
  tender: Tender | null | undefined,
  companies: readonly Company[] | null | undefined
): ActiveTenderMatch | { active: false } {
  if (!tender || typeof tender !== 'object') return { active: false };
  if (tender.linkedProjectId) return { active: false };
  if (tender.participation === 'watching') return { active: false };
  if (tender.status !== 'announced' && tender.status !== 'resolved') return { active: false };

  const ourOffer = findOurOfferForTender(tender);
  if (!ourOffer) return { active: false };
  if (typeof ourOffer.price !== 'number' || !Number.isFinite(ourOffer.price)) return { active: false };
  if (toGrosze(roundMoney(ourOffer.price)) <= 0) return { active: false };
  const companyId = resolveTenderCompanyId(tender, ourOffer);
  if (!companyId || !Array.isArray(companies)) return { active: false };

  const company = companies.find((c) => c && c.id === companyId);
  if (!company || company.vatPayer !== false) return { active: false };

  return { active: true, company, ourOffer };
}

/**
 * Wyznacza strumień przychodów netto wynikający z przetargu (P123):
 * - bierze naszą niezdyskwalifikowaną ofertę (`isOurs && !isDisqualified`),
 * - przelicza kwoty z `tender.priceBasis` na netto wg reguły VAT firmy z `ourOffer.companyId` (bez `|| 23`),
 * - `plannedPayments` przypisuje do ich `dueDate`,
 * - pozostałą kwotę (> 0,05 zł) lub całą ofertę (gdy brak `plannedPayments`) przypisuje do `executionDate`,
 *   a w razie braku `executionDate` — do `resolutionDate` z ostrzeżeniem.
 */
export function getTenderRevenueEntries(
  tender: Tender | null | undefined,
  companies?: readonly Company[] | null,
  vatRates?: VatRateOption[] | null,
  _todayIso?: string | null
): TenderRevenueResult {
  if (!tender || typeof tender !== 'object') {
    return { entries: [], warnings: [] };
  }
  if (tender.participation === 'watching') {
    return { entries: [], warnings: [] };
  }
  if (tender.status === 'cancelled') {
    return { entries: [], warnings: [] };
  }

  const ourOffer = findOurOfferForTender(tender);
  if (!ourOffer || typeof ourOffer.price !== 'number' || !Number.isFinite(ourOffer.price)) {
    return { entries: [], warnings: [] };
  }

  const offerPriceRounded = roundMoney(ourOffer.price);
  const offerPriceGrosze = toGrosze(offerPriceRounded);
  if (offerPriceGrosze <= 0) {
    return { entries: [], warnings: [] };
  }

  const companyId = resolveTenderCompanyId(tender, ourOffer);
  const company =
    companyId && Array.isArray(companies)
      ? companies.find((c) => c && c.id === companyId)
      : undefined;
  const isVatExempt = company?.vatPayer === false;
  const defaultVatRate = resolveDefaultVatRate(vatRates);
  const effectiveVatRate = isVatExempt ? 0 : defaultVatRate;

  const toNetAmount = (rawAmount: number): number => {
    const rounded = roundMoney(rawAmount);
    if (isVatExempt || tender.priceBasis === 'net') return rounded;
    return calcNetFromGross(rounded, effectiveVatRate);
  };

  const entries: TenderRevenueEntry[] = [];
  const warnings: string[] = [];

  const plannedPayments = Array.isArray(tender.plannedPayments) ? tender.plannedPayments : [];
  let plannedSumGrosze = 0;

  if (plannedPayments.length > 0) {
    for (const pp of plannedPayments) {
      if (!pp || !isValidIsoDate(pp.dueDate)) continue;
      if (typeof pp.amount !== 'number' || !Number.isFinite(pp.amount)) continue;
      const roundedAmount = roundMoney(pp.amount);
      const amountGrosze = toGrosze(roundedAmount);
      if (amountGrosze <= 0) continue;
      plannedSumGrosze += amountGrosze;
      entries.push({
        date: pp.dueDate.trim(),
        amountNet: toNetAmount(roundedAmount),
      });
    }
  }

  const remainderGrosze = offerPriceGrosze - plannedSumGrosze;
  const needsFallbackEntry =
    plannedPayments.length === 0 || remainderGrosze > COMPONENT_SUM_TOLERANCE_GROSZE;

  if (needsFallbackEntry && remainderGrosze > 0) {
    let targetDate: string | null = null;
    if (tender.executionDate && isValidIsoDate(tender.executionDate)) {
      targetDate = tender.executionDate.trim();
    } else if (tender.resolutionDate && isValidIsoDate(tender.resolutionDate)) {
      targetDate = tender.resolutionDate.trim();
      warnings.push(MISSING_EXECUTION_DATE_WARNING);
    }

    if (targetDate) {
      entries.push({
        date: targetDate,
        amountNet: toNetAmount(fromGrosze(remainderGrosze)),
      });
    }
  }

  return {
    entries,
    ...(companyId ? { companyId } : {}),
    warnings,
  };
}

function aggregateActiveTendersByYearForCompany(
  tenders: readonly Tender[] | null | undefined,
  company: Company,
  companies: readonly Company[] | null | undefined,
  vatRates?: VatRateOption[] | null,
  excludeTenderId?: string,
  todayIso?: string | null
): {
  totalsByYear: Record<number, number>;
  warningsByYear: Record<number, string[]>;
  itemsByYear: Record<number, VatLimitBreakdownItem[]>;
} {
  const totalsByYear: Record<number, number> = {};
  const warningsByYear: Record<number, string[]> = {};
  const itemsByYear: Record<number, VatLimitBreakdownItem[]> = {};

  if (!Array.isArray(tenders) || company.vatPayer !== false) {
    return { totalsByYear, warningsByYear, itemsByYear };
  }

  for (const tender of tenders) {
    if (!tender || typeof tender !== 'object') continue;
    if (excludeTenderId && tender.id === excludeTenderId) continue;

    const matched = matchActiveTenderForVatLimit(tender, companies);
    if (!matched.active || matched.company.id !== company.id) continue;

    const rev = getTenderRevenueEntries(tender, companies, vatRates, todayIso);
    if (rev.entries.length === 0) continue;

    const tenderYearTotals = new Map<number, number>();
    for (const entry of rev.entries) {
      if (!isValidIsoDate(entry.date)) continue;
      const year = Number(entry.date.slice(0, 4));
      const amt = roundMoney(entry.amountNet);
      if (toGrosze(amt) <= 0) continue;
      totalsByYear[year] = addMoney(totalsByYear[year] || 0, amt);
      tenderYearTotals.set(year, addMoney(tenderYearTotals.get(year) || 0, amt));
    }

    const tenderStatus: VatLimitTenderStatus =
      tender.status === 'resolved' ? 'wygrany' : 'trwajacy';

    for (const [year, amt] of tenderYearTotals.entries()) {
      if (toGrosze(amt) <= 0) continue;
      const list = itemsByYear[year] || [];
      list.push({
        type: 'przetarg',
        id: tender.id,
        number: typeof tender.referenceNumber === 'string' ? tender.referenceNumber : '',
        name: typeof tender.name === 'string' ? tender.name : '',
        status: tenderStatus,
        invoicedPln: 0,
        plannedPln: amt,
        totalPln: amt,
      });
      itemsByYear[year] = list;
    }

    if (rev.warnings.length > 0) {
      for (const year of tenderYearTotals.keys()) {
        const list = warningsByYear[year] || [];
        for (const w of rev.warnings) {
          if (!list.includes(w)) {
            list.push(w);
          }
        }
        warningsByYear[year] = list;
      }
    }
  }

  return { totalsByYear, warningsByYear, itemsByYear };
}

export interface SimulateVatLimitParams {
  companyId: string;
  extraEntries: readonly SimulateVatLimitEntry[];
  excludeProjectId?: string;
  excludeTenderId?: string;
  todayIso?: string | null;
  projects: readonly Project[] | null | undefined;
  tenders: readonly Tender[] | null | undefined;
  companies: readonly Company[] | null | undefined;
  limits: readonly VatExemptionLimit[] | null | undefined;
  vatRates?: VatRateOption[] | null;
}

/**
 * Symulacja wpływu dodatkowych przychodów (np. planowanego projektu lub przetargu)
 * na globalny limit zwolnienia z VAT dla wskazanej firmy, z uwzględnieniem aktywnych przetargów.
 */
export function simulateVatLimit(params: SimulateVatLimitParams): SimulateVatLimitYearRow[] {
  const {
    companyId,
    extraEntries,
    excludeProjectId,
    excludeTenderId,
    projects,
    tenders,
    companies,
    limits,
    vatRates,
  } = params;
  const resolvedToday = params.todayIso ?? getTodayIsoInTimezone('Europe/Warsaw');

  if (!companyId || !Array.isArray(companies)) return [];
  const company = companies.find((c) => c && c.id === companyId);
  if (!company) return [];

  const filteredProjects =
    Array.isArray(projects) && excludeProjectId
      ? projects.filter((p) => p && p.id !== excludeProjectId)
      : projects;

  const projectBreakdown = computeCompanyRevenueBreakdownByYear(
    filteredProjects,
    company,
    resolvedToday
  );
  const { totalsByYear: tendersByYear, warningsByYear } = aggregateActiveTendersByYearForCompany(
    tenders,
    company,
    companies,
    vatRates,
    excludeTenderId,
    resolvedToday
  );

  const extraByYear: Record<number, number> = {};
  if (Array.isArray(extraEntries)) {
    for (const entry of extraEntries) {
      if (!entry || !isValidIsoDate(entry.date)) continue;
      const parsed = parseMoney(entry.amountNet);
      if (parsed === null || toGrosze(parsed) <= 0) continue;
      const year = Number(entry.date.slice(0, 4));
      extraByYear[year] = addMoney(extraByYear[year] || 0, parsed);
    }
  }

  const yearsSet = new Set<number>();
  if (company.vatPayer === false) {
    const sanitizedLimits = sanitizeVatExemptionLimits(limits) ?? [];
    for (const lim of sanitizedLimits) {
      yearsSet.add(lim.year);
    }
  }
  for (const yr of Object.keys(projectBreakdown)) yearsSet.add(Number(yr));
  for (const yr of Object.keys(tendersByYear)) yearsSet.add(Number(yr));
  for (const yr of Object.keys(extraByYear)) yearsSet.add(Number(yr));

  const sortedYears = Array.from(yearsSet).sort((a, b) => a - b);

  return sortedYears.map((year) => {
    const projYear = projectBreakdown[year] || { invoicedPln: 0, plannedPln: 0, totalPln: 0 };
    const invoicedPln = projYear.invoicedPln;
    const plannedPln = projYear.plannedPln;
    const tendersPln = tendersByYear[year] || 0;
    const extraPln = extraByYear[year] || 0;

    const usedBefore = addMoney(addMoney(invoicedPln, plannedPln), tendersPln);
    const usedAfter = addMoney(usedBefore, extraPln);
    const limitPln = getEffectiveGlobalLimitForYear(company, limits, year);
    const remainingBefore = limitPln !== null ? subtractMoney(limitPln, usedBefore) : null;
    const remainingAfter = limitPln !== null ? subtractMoney(limitPln, usedAfter) : null;
    const willExceed = limitPln !== null && toGrosze(usedAfter) > toGrosze(limitPln);
    const shortfallPln =
      willExceed && limitPln !== null ? Math.max(0, subtractMoney(usedAfter, limitPln)) : 0;

    return {
      year,
      limitPln,
      invoicedPln,
      plannedPln,
      tendersPln,
      extraPln,
      remainingBefore,
      remainingAfter,
      willExceed,
      shortfallPln,
      warnings: warningsByYear[year] ? [...warningsByYear[year]] : [],
    };
  });
}

export interface ComputeVatLimitUsageWithTendersParams {
  projects: readonly Project[] | null | undefined;
  tenders: readonly Tender[] | null | undefined;
  companies: readonly Company[] | null | undefined;
  limits: readonly VatExemptionLimit[] | null | undefined;
  vatRates?: VatRateOption[] | null;
  todayIso?: string | null;
  companyId?: string;
}

/**
 * Zestawienie wykorzystania globalnych limitów zwolnienia z VAT (projekty + aktywne przetargi).
 * Zwraca wiersze WYŁĄCZNIE dla firm zwolnionych z VAT (`vatPayer === false`)
 * i WYŁĄCZNIE dla lat posiadających globalny limit w `limits`.
 */
export function computeVatLimitUsageWithTenders(
  params: ComputeVatLimitUsageWithTendersParams
): VatLimitUsageWithTendersRow[] {
  const { projects, tenders, companies, limits, vatRates, companyId } = params;
  const resolvedToday = params.todayIso ?? getTodayIsoInTimezone('Europe/Warsaw');

  if (!Array.isArray(companies) || companies.length === 0) return [];
  const normalizedLimits = sanitizeVatExemptionLimits(limits);
  if (!normalizedLimits || normalizedLimits.length === 0) return [];

  const rows: VatLimitUsageWithTendersRow[] = [];

  for (const company of companies) {
    if (!company || company.vatPayer !== false) continue;
    if (companyId && company.id !== companyId) continue;

    const projectDetails = computeCompanyRevenueDetailsByYear(projects, company, resolvedToday);
    const { totalsByYear: tendersByYear, itemsByYear: tenderItemsByYear } =
      aggregateActiveTendersByYearForCompany(
        tenders,
        company,
        companies,
        vatRates,
        undefined,
        resolvedToday
      );

    for (const lim of normalizedLimits) {
      const year = lim.year;
      const projYear = projectDetails[year] || {
        invoicedPln: 0,
        plannedPln: 0,
        totalPln: 0,
        items: [],
      };
      const invoicedPln = projYear.invoicedPln;
      const plannedPln = projYear.plannedPln;
      const tendersPln = tendersByYear[year] || 0;
      const usedPln = addMoney(addMoney(invoicedPln, plannedPln), tendersPln);
      const remainingPln = subtractMoney(lim.limitPln, usedPln);
      const usedGrosze = toGrosze(usedPln);
      const limitGrosze = toGrosze(lim.limitPln);
      const percent =
        limitGrosze > 0 ? Math.round(((usedGrosze / limitGrosze) * 100) * 10) / 10 : null;
      const exceeded = usedGrosze > limitGrosze;

      const items: VatLimitBreakdownItem[] = [
        ...projYear.items,
        ...(tenderItemsByYear[year] || []),
      ].sort((a, b) => {
        if (a.type !== b.type) {
          return a.type === 'projekt' ? -1 : 1;
        }
        const diff = toGrosze(b.totalPln) - toGrosze(a.totalPln);
        if (diff !== 0) return diff;
        const nameCmp = a.name.localeCompare(b.name, 'pl');
        if (nameCmp !== 0) return nameCmp;
        return a.id.localeCompare(b.id);
      });

      let totalInvoiced = 0;
      let totalPlanned = 0;
      for (const item of items) {
        totalInvoiced = addMoney(totalInvoiced, item.invoicedPln);
        totalPlanned = addMoney(totalPlanned, item.plannedPln);
      }
      const itemsTotal: VatLimitBreakdownTotal = {
        invoicedPln: totalInvoiced,
        plannedPln: totalPlanned,
        totalPln: addMoney(totalInvoiced, totalPlanned),
      };

      rows.push({
        companyId: company.id,
        companyName: company.name,
        companyLetter: company.letter,
        year,
        limitPln: lim.limitPln,
        invoicedPln,
        plannedPln,
        tendersPln,
        usedPln,
        remainingPln,
        percent,
        exceeded,
        items,
        itemsTotal,
      });
    }
  }

  return rows;
}

export interface VatLimitTenderCheckContext {
  companies: readonly Company[];
  limits: readonly VatExemptionLimit[];
  vatRates?: VatRateOption[] | null;
  todayIso: string;
  usedByCompanyYear: Map<string, Record<number, number>>;
}

/**
 * Buduje jednorazowy kontekst wykorzystania limitu VAT dla firm zwolnionych z VAT,
 * aby lista przetargów mogła sprawdzić flagę `exceedsVatLimit` bez N-krotnego przechodzenia po całym stanie.
 */
export function buildVatLimitTenderCheckContext(params: {
  projects: readonly Project[] | null | undefined;
  tenders: readonly Tender[] | null | undefined;
  companies: readonly Company[] | null | undefined;
  limits: readonly VatExemptionLimit[] | null | undefined;
  vatRates?: VatRateOption[] | null;
  todayIso?: string | null;
}): VatLimitTenderCheckContext | null {
  const { projects, tenders, companies, limits, vatRates } = params;
  if (!Array.isArray(companies) || companies.length === 0) return null;
  const normalizedLimits = sanitizeVatExemptionLimits(limits);
  if (!normalizedLimits || normalizedLimits.length === 0) return null;

  const exemptCompanies = companies.filter((c) => c && c.vatPayer === false);
  if (exemptCompanies.length === 0) return null;

  const resolvedToday = params.todayIso ?? getTodayIsoInTimezone('Europe/Warsaw');
  const usedByCompanyYear = new Map<string, Record<number, number>>();
  const exemptIds = new Set(exemptCompanies.map((c) => c.id));

  for (const company of exemptCompanies) {
    const breakdown = computeCompanyRevenueBreakdownByYear(projects, company, resolvedToday);
    const byYear: Record<number, number> = {};
    for (const [yrKey, val] of Object.entries(breakdown)) {
      byYear[Number(yrKey)] = val.totalPln;
    }
    usedByCompanyYear.set(company.id, byYear);
  }

  if (Array.isArray(tenders)) {
    for (const tender of tenders) {
      if (!tender || typeof tender !== 'object') continue;
      const matched = matchActiveTenderForVatLimit(tender, companies);
      if (!matched.active || !exemptIds.has(matched.company.id)) continue;

      const rev = getTenderRevenueEntries(tender, companies, vatRates, resolvedToday);
      if (rev.entries.length === 0) continue;

      const byYear = usedByCompanyYear.get(matched.company.id) ?? {};
      for (const entry of rev.entries) {
        if (!isValidIsoDate(entry.date)) continue;
        const year = Number(entry.date.slice(0, 4));
        const amt = roundMoney(entry.amountNet);
        if (toGrosze(amt) <= 0) continue;
        byYear[year] = addMoney(byYear[year] || 0, amt);
      }
      usedByCompanyYear.set(matched.company.id, byYear);
    }
  }

  return {
    companies,
    limits: normalizedLimits,
    vatRates,
    todayIso: resolvedToday,
    usedByCompanyYear,
  };
}

/**
 * Sprawdza w O(liczba pozycji przetargu), czy aktywny przetarg dotyka roku,
 * w którym firma zwolniona z VAT przekracza globalny limit przychodu.
 */
export function doesTenderExceedVatLimit(
  tender: Tender | null | undefined,
  ctx: VatLimitTenderCheckContext | null | undefined
): boolean {
  if (!tender || !ctx) return false;
  const matched = matchActiveTenderForVatLimit(tender, ctx.companies);
  if (!matched.active) return false;

  const rev = getTenderRevenueEntries(tender, ctx.companies, ctx.vatRates, ctx.todayIso);
  if (rev.entries.length === 0) return false;

  const byYear = ctx.usedByCompanyYear.get(matched.company.id);
  if (!byYear) return false;

  const checkedYears = new Set<number>();
  for (const entry of rev.entries) {
    if (!isValidIsoDate(entry.date)) continue;
    const year = Number(entry.date.slice(0, 4));
    if (checkedYears.has(year)) continue;
    checkedYears.add(year);

    const limitPln = getEffectiveGlobalLimitForYear(matched.company, ctx.limits, year);
    if (limitPln === null) continue;
    const totalForYear = byYear[year] || 0;
    if (toGrosze(totalForYear) > toGrosze(limitPln)) {
      return true;
    }
  }

  return false;
}
