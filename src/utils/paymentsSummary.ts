import type { Company, CostItem, PaymentTranche, Project, ProjectMilestone } from '../types/index.js';
import { getTodayIsoInTimezone } from './deadlines.js';
import { addMoney, calcGrossFromNet, roundMoney, subtractMoney, toGrosze } from './money.js';

export type PaymentDirection = 'wplyw' | 'wydatek';
export type PaymentStatus = 'zaplanowana' | 'potwierdzona' | 'zalegla';
export type PaymentSourceKind = 'transza' | 'koszt' | 'zamowienie_kontrahenta';
export type PaymentSourceType = 'tranza' | 'koszt' | 'zamowienie';

export const PAYMENT_DIRECTIONS: readonly PaymentDirection[] = ['wplyw', 'wydatek'];
export const PAYMENT_STATUSES: readonly PaymentStatus[] = [
  'zaplanowana',
  'potwierdzona',
  'zalegla',
];
export const PAYMENTS_DEFAULT_TIMEZONE = 'Europe/Warsaw';

const ISO_DATE_STRICT_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})/;

export interface PaymentEntry {
  projectId: string;
  numer: string;
  firmaId: string | null;
  kierunek: PaymentDirection;
  opis: string;
  data: string; // YYYY-MM-DD
  kwota: number;
  status: PaymentStatus;
  zrodlo: PaymentSourceKind;
  itemId: string;
  paymentId: string;
  sourceType: PaymentSourceType;
}

export interface PaymentsBucketTotals {
  wplywy: number;
  wydatki: number;
  saldo: number;
}

export interface PaymentsGroupedTotals {
  potwierdzone: PaymentsBucketTotals;
  zaplanowane: PaymentsBucketTotals;
  zalegle: PaymentsBucketTotals;
  razem: PaymentsBucketTotals;
}

export interface PaymentsMonthBreakdownRow extends PaymentsGroupedTotals {
  miesiac: string; // YYYY-MM
}

export interface PaymentsCompanyBreakdownRow extends PaymentsGroupedTotals {
  firmaId: string | null;
  firmaNazwa: string;
  firmaLitera: string;
}

export interface PaymentsSummary extends PaymentsGroupedTotals {
  od: string;
  do: string;
  dzis: string;
  liczbaPozycji: number;
  saldoPotwierdzone: number;
  saldoPlanowane: number;
  wgMiesiecy: PaymentsMonthBreakdownRow[];
  wgFirm: PaymentsCompanyBreakdownRow[];
}

export interface BuildPaymentsSummaryParams {
  projects: readonly Project[] | null | undefined;
  companies: readonly Company[] | null | undefined;
  od?: string | null;
  do?: string | null;
  firmaId?: string | null;
  kierunek?: PaymentDirection | null;
  status?: PaymentStatus | null;
  todayIso?: string | null;
  timezone?: string | null;
}

export interface BuildPaymentsSummaryResult {
  payments: PaymentEntry[];
  summary: PaymentsSummary;
  availableYears: number[];
}

function isRealCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

export function isValidPaymentIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  const match = ISO_DATE_STRICT_RE.exec(trimmed);
  if (!match) return false;
  return isRealCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]));
}

function extractIsoDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = ISO_DATE_PREFIX_RE.exec(trimmed);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (!isRealCalendarDate(y, m, d)) return null;
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function resolveDefaultYearRange(todayIso: string): { od: string; do: string } {
  const year = todayIso.slice(0, 4);
  return { od: `${year}-01-01`, do: `${year}-12-31` };
}

function emptyBucket(): PaymentsBucketTotals {
  return { wplywy: 0, wydatki: 0, saldo: 0 };
}

function emptyGrouped(): PaymentsGroupedTotals {
  return {
    potwierdzone: emptyBucket(),
    zaplanowane: emptyBucket(),
    zalegle: emptyBucket(),
    razem: emptyBucket(),
  };
}

function addEntryToBucket(bucket: PaymentsBucketTotals, entry: PaymentEntry): void {
  if (entry.kierunek === 'wplyw') {
    bucket.wplywy = addMoney(bucket.wplywy, entry.kwota);
  } else {
    bucket.wydatki = addMoney(bucket.wydatki, entry.kwota);
  }
  bucket.saldo = subtractMoney(bucket.wplywy, bucket.wydatki);
}

function addEntryToGrouped(grouped: PaymentsGroupedTotals, entry: PaymentEntry): void {
  if (entry.status === 'potwierdzona') {
    addEntryToBucket(grouped.potwierdzone, entry);
  } else if (entry.status === 'zaplanowana') {
    addEntryToBucket(grouped.zaplanowane, entry);
  } else {
    addEntryToBucket(grouped.zalegle, entry);
  }
  addEntryToBucket(grouped.razem, entry);
}

function resolveProjectVatRate(project: Project): number {
  if (project.projectVatRate !== undefined && project.projectVatRate !== null) {
    const parsed = Number(project.projectVatRate);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return 23;
}

function resolveCostVatRate(cost: CostItem, projectVatRate: number): number {
  if (cost.vatRate !== undefined && cost.vatRate !== null) {
    const parsed = Number(cost.vatRate);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return projectVatRate;
}

function buildCostDescription(cost: CostItem, isContractorOrder: boolean): string {
  const baseTitle =
    typeof cost.title === 'string' && cost.title.trim()
      ? cost.title.trim()
      : isContractorOrder
        ? 'Zamówienie kontrahenta'
        : 'Koszt projektu';
  const contractorName = typeof cost.contractorName === 'string' ? cost.contractorName.trim() : '';
  if (
    isContractorOrder &&
    contractorName &&
    !baseTitle.toLowerCase().includes(contractorName.toLowerCase())
  ) {
    return `${baseTitle} (${contractorName})`;
  }
  return baseTitle;
}

function extractTrancheEntry(
  project: Project,
  tranche: PaymentTranche,
  milestonesById: Map<string, ProjectMilestone>,
  todayIso: string,
  firmaId: string | null,
  projectNumber: string
): PaymentEntry | null {
  if (!tranche || tranche.isSkipped) return null;

  const isPaid = Boolean(tranche.isPaid);
  const directDue = extractIsoDate(tranche.dueDate);
  const linkedMs = tranche.milestoneId ? milestonesById.get(tranche.milestoneId) : undefined;
  const msDue = linkedMs ? extractIsoDate(linkedMs.plannedAcceptanceDate) : null;
  const dueDate = directDue ?? msDue;
  const paidDate = extractIsoDate(tranche.paidAt);

  let status: PaymentStatus;
  let data: string | null;

  if (isPaid) {
    status = 'potwierdzona';
    data = paidDate ?? dueDate ?? extractIsoDate(project.dueDate);
  } else {
    if (!dueDate) return null;
    data = dueDate;
    status = dueDate < todayIso ? 'zalegla' : 'zaplanowana';
  }

  if (!data) return null;

  // Reguły VAT dla przychodów: płatnik -> netto; zwolniona -> brutto = netto; brak firmy -> płatnik (netto).
  const rawAmount =
    isPaid && tranche.paidAmount !== undefined && tranche.paidAmount !== null
      ? Number(tranche.paidAmount)
      : Number(tranche.amountNet ?? 0);
  const kwota = roundMoney(rawAmount);
  if (!Number.isFinite(kwota) || toGrosze(kwota) <= 0) return null;

  return {
    projectId: project.id,
    numer: projectNumber,
    firmaId,
    kierunek: 'wplyw',
    opis:
      typeof tranche.title === 'string' && tranche.title.trim()
        ? tranche.title.trim()
        : 'Transza przychodowa',
    data,
    kwota,
    status,
    zrodlo: 'transza',
    itemId: tranche.id,
    paymentId: tranche.id,
    sourceType: 'tranza',
  };
}

function extractCostEntry(
  project: Project,
  cost: CostItem,
  isVatExempt: boolean,
  projectVatRate: number,
  todayIso: string,
  firmaId: string | null,
  projectNumber: string
): PaymentEntry | null {
  if (!cost) return null;

  const isPaid = Boolean(cost.isPaid || cost.status === 'paid');
  const dueDate = extractIsoDate(cost.dueDate);
  const paidDate = extractIsoDate(cost.paidAt);
  const fallbackDate = extractIsoDate(cost.date);

  let status: PaymentStatus;
  let data: string | null;

  if (isPaid) {
    status = 'potwierdzona';
    data = paidDate ?? dueDate ?? fallbackDate;
  } else {
    if (!dueDate) return null;
    data = dueDate;
    status = dueDate < todayIso ? 'zalegla' : 'zaplanowana';
  }

  if (!data) return null;

  // Reguły VAT dla wydatków: płatnik (oraz brak firmy) -> netto; zwolniona -> brutto.
  let rawAmount: number;
  if (isVatExempt) {
    if (cost.amountGross !== undefined && cost.amountGross !== null && Number.isFinite(Number(cost.amountGross))) {
      rawAmount = Number(cost.amountGross);
    } else {
      const costVatRate = resolveCostVatRate(cost, projectVatRate);
      rawAmount = calcGrossFromNet(Number(cost.amountNet ?? 0), costVatRate);
    }
  } else {
    rawAmount = Number(cost.amountNet ?? 0);
  }

  const kwota = roundMoney(rawAmount);
  if (!Number.isFinite(kwota) || toGrosze(kwota) <= 0) return null;

  const isContractorOrder = Boolean(
    (typeof cost.contractorId === 'string' && cost.contractorId.trim()) || cost.orderStatus
  );

  return {
    projectId: project.id,
    numer: projectNumber,
    firmaId,
    kierunek: 'wydatek',
    opis: buildCostDescription(cost, isContractorOrder),
    data,
    kwota,
    status,
    zrodlo: isContractorOrder ? 'zamowienie_kontrahenta' : 'koszt',
    itemId: cost.id,
    paymentId: cost.id,
    sourceType: isContractorOrder ? 'zamowienie' : 'koszt',
  };
}

/**
 * Buduje listę płatności (wpływy z transz bez pominiętych oraz wydatki z kosztów
 * i zamówień kontrahentów) wraz z zestawieniem sald, miesięcy i firm.
 * Przetargi są całkowicie wykluczone z obliczeń.
 */
export function buildPaymentsSummary(
  params: BuildPaymentsSummaryParams
): BuildPaymentsSummaryResult {
  const { projects, companies, firmaId, kierunek, status } = params;
  const resolvedToday =
    params.todayIso && isValidPaymentIsoDate(params.todayIso)
      ? params.todayIso.trim()
      : getTodayIsoInTimezone(params.timezone || PAYMENTS_DEFAULT_TIMEZONE);

  const defaultRange = resolveDefaultYearRange(resolvedToday);
  const od = params.od && isValidPaymentIsoDate(params.od) ? params.od.trim() : defaultRange.od;
  const doDate =
    params.do && isValidPaymentIsoDate(params.do) ? params.do.trim() : defaultRange.do;

  const companiesById = new Map<string, Company>();
  if (Array.isArray(companies)) {
    for (const c of companies) {
      if (c && typeof c.id === 'string' && c.id.trim()) {
        companiesById.set(c.id, c);
      }
    }
  }

  const normalizedCompanyFilter =
    typeof firmaId === 'string' && firmaId.trim() ? firmaId.trim() : null;

  const payments: PaymentEntry[] = [];
  const availableYearsSet = new Set<number>();
  const todayYear = Number(resolvedToday.slice(0, 4));
  if (Number.isInteger(todayYear) && todayYear >= 1900 && todayYear <= 2999) {
    availableYearsSet.add(todayYear);
  }

  const recordEntryYear = (isoDate: string) => {
    const yr = Number(isoDate.slice(0, 4));
    if (Number.isInteger(yr) && yr >= 1900 && yr <= 2999) {
      availableYearsSet.add(yr);
    }
  };

  if (Array.isArray(projects)) {
    for (const project of projects) {
      if (!project || typeof project !== 'object') continue;
      if (project.isDemo) continue;
      if ((project as any).inTrash || (project as any).isDeleted || (project as any).deletedAt) {
        continue;
      }

      const rawCompanyId =
        typeof project.companyId === 'string' && project.companyId.trim()
          ? project.companyId.trim()
          : null;

      let matchesCompanyFilter = true;
      if (normalizedCompanyFilter === 'none') {
        matchesCompanyFilter = rawCompanyId === null;
      } else if (normalizedCompanyFilter !== null) {
        matchesCompanyFilter = rawCompanyId === normalizedCompanyFilter;
      }

      const company = rawCompanyId ? companiesById.get(rawCompanyId) : undefined;
      // Brak firmy traktowany jak płatnik VAT.
      const isVatExempt = company?.vatPayer === false;
      const projectVatRate = resolveProjectVatRate(project);
      const projectNumber = typeof project.key === 'string' ? project.key : '';

      const milestonesById = new Map<string, ProjectMilestone>();
      if (Array.isArray(project.milestones)) {
        for (const ms of project.milestones) {
          if (ms && ms.id) milestonesById.set(ms.id, ms);
        }
      }

      if (Array.isArray(project.paymentTranches)) {
        for (const tranche of project.paymentTranches) {
          const entry = extractTrancheEntry(
            project,
            tranche,
            milestonesById,
            resolvedToday,
            rawCompanyId,
            projectNumber
          );
          if (!entry) continue;
          recordEntryYear(entry.data);
          if (!matchesCompanyFilter) continue;
          if (entry.data < od || entry.data > doDate) continue;
          if (kierunek && entry.kierunek !== kierunek) continue;
          if (status && entry.status !== status) continue;
          payments.push(entry);
        }
      }

      if (Array.isArray(project.costs)) {
        for (const cost of project.costs) {
          const entry = extractCostEntry(
            project,
            cost,
            isVatExempt,
            projectVatRate,
            resolvedToday,
            rawCompanyId,
            projectNumber
          );
          if (!entry) continue;
          recordEntryYear(entry.data);
          if (!matchesCompanyFilter) continue;
          if (entry.data < od || entry.data > doDate) continue;
          if (kierunek && entry.kierunek !== kierunek) continue;
          if (status && entry.status !== status) continue;
          payments.push(entry);
        }
      }
    }
  }

  const availableYears = Array.from(availableYearsSet).sort((a, b) => b - a);

  payments.sort((a, b) => {
    const dateCmp = a.data.localeCompare(b.data);
    if (dateCmp !== 0) return dateCmp;
    if (a.kierunek !== b.kierunek) return a.kierunek === 'wplyw' ? -1 : 1;
    const numCmp = a.numer.localeCompare(b.numer, 'pl');
    if (numCmp !== 0) return numCmp;
    const descCmp = a.opis.localeCompare(b.opis, 'pl');
    if (descCmp !== 0) return descCmp;
    return a.itemId.localeCompare(b.itemId);
  });

  const totals = emptyGrouped();
  const monthsMap = new Map<string, PaymentsMonthBreakdownRow>();
  const companiesMap = new Map<string, PaymentsCompanyBreakdownRow>();

  for (const entry of payments) {
    addEntryToGrouped(totals, entry);

    const monthKey = entry.data.slice(0, 7);
    let monthRow = monthsMap.get(monthKey);
    if (!monthRow) {
      monthRow = { miesiac: monthKey, ...emptyGrouped() };
      monthsMap.set(monthKey, monthRow);
    }
    addEntryToGrouped(monthRow, entry);

    const companyKey = entry.firmaId ?? '__none__';
    let companyRow = companiesMap.get(companyKey);
    if (!companyRow) {
      const comp = entry.firmaId ? companiesById.get(entry.firmaId) : undefined;
      companyRow = {
        firmaId: entry.firmaId,
        firmaNazwa: comp?.name || (entry.firmaId ? entry.firmaId : 'Brak firmy'),
        firmaLitera: comp?.letter || (entry.firmaId ? '' : '–'),
        ...emptyGrouped(),
      };
      companiesMap.set(companyKey, companyRow);
    }
    addEntryToGrouped(companyRow, entry);
  }

  const wgMiesiecy = Array.from(monthsMap.values()).sort((a, b) =>
    a.miesiac.localeCompare(b.miesiac)
  );
  const wgFirm = Array.from(companiesMap.values()).sort((a, b) => {
    if (a.firmaId === null && b.firmaId !== null) return 1;
    if (a.firmaId !== null && b.firmaId === null) return -1;
    return a.firmaNazwa.localeCompare(b.firmaNazwa, 'pl');
  });

  const summary: PaymentsSummary = {
    od,
    do: doDate,
    dzis: resolvedToday,
    liczbaPozycji: payments.length,
    potwierdzone: totals.potwierdzone,
    zaplanowane: totals.zaplanowane,
    zalegle: totals.zalegle,
    razem: totals.razem,
    saldoPotwierdzone: totals.potwierdzone.saldo,
    saldoPlanowane: totals.zaplanowane.saldo,
    wgMiesiecy,
    wgFirm,
  };

  return { payments, summary, availableYears };
}
