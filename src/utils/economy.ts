import type {
  Company,
  CostItem,
  PaymentTranche,
  Project,
  ProjectMilestone,
  ProjectStatusOption,
  ProjectTypeOption,
  QuotationItem,
  Task,
  User,
} from '../types/index.js';
import { FIELD_LIMITS, canEditFinance, canViewFinance } from './access.js';
import { ProjectFinanceSummary, computeProjectFinance, isPaymentOverdue } from './finance.js';
import { addMoney, calcGrossFromNet, formatMoney, subtractMoney, toGrosze } from './money.js';
import {
  compareProjectDisplayNames,
  getProjectDisplayName,
  matchesProjectSearch,
  resolveProjectStatus,
  resolveProjectTypeAndSubtype,
} from './projectMeta.js';
import { getTodayIso } from './today.js';
import type { VatLimitSummaryRow } from './vatLimit.js';

export type EconomyAmountMode = 'net' | 'gross';
export type EconomyCompanyFilter = 'all' | 'none' | string;
export type EconomySortKey =
  | 'key'
  | 'name'
  | 'type'
  | 'clientName'
  | 'value'
  | 'costs'
  | 'balance'
  | 'margin'
  | 'expectedBalance'
  | 'nextPaymentDate';
export type EconomySortField = EconomySortKey;
export type EconomySortDirection = 'asc' | 'desc';

export const ECONOMY_AMOUNTS_PREF_KEY = 'oph_pref_economy_amounts';

export function loadEconomyAmountsPref(): EconomyAmountMode {
  if (typeof window === 'undefined') return 'net';
  try {
    const val = window.localStorage.getItem(ECONOMY_AMOUNTS_PREF_KEY);
    return val === 'gross' ? 'gross' : 'net';
  } catch {
    return 'net';
  }
}

export function saveEconomyAmountsPref(mode: EconomyAmountMode): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(ECONOMY_AMOUNTS_PREF_KEY, mode);
  } catch {
    // Ignoruj błędy dostępu do localStorage
  }
}

export function extractProjectYear(project: Pick<Project, 'key' | 'startDate'>): number | null {
  const keyMatch = typeof project.key === 'string' ? project.key.trim().match(/^(\d{4})-/) : null;
  if (keyMatch) {
    const yr = Number(keyMatch[1]);
    if (Number.isInteger(yr) && yr >= 1900 && yr <= 2999) return yr;
  }
  const dateMatch =
    typeof project.startDate === 'string' ? project.startDate.trim().match(/^(\d{4})(?:-|$)/) : null;
  if (dateMatch) {
    const yr = Number(dateMatch[1]);
    if (Number.isInteger(yr) && yr >= 1900 && yr <= 2999) return yr;
  }
  return null;
}

export function formatPln(amount: number): string {
  return `${formatMoney(amount)} zł`;
}

export function formatSignedPln(amount: number): string {
  const rounded = Object.is(amount, -0) ? 0 : amount;
  if (rounded > 0) {
    return `+${formatMoney(rounded)} zł`;
  }
  if (rounded < 0) {
    return `${formatMoney(rounded)} zł`;
  }
  return `+${formatMoney(0)} zł`;
}

export function computeMarginPercent(balance: number, value: number): number | null {
  if (!Number.isFinite(balance) || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  const balanceGrosze = toGrosze(balance);
  const valueGrosze = toGrosze(value);
  if (valueGrosze <= 0) {
    return null;
  }
  if (balanceGrosze === 0) {
    return 0;
  }
  const sign = balanceGrosze < 0 ? -1 : 1;
  const absBalanceGrosze = BigInt(Math.abs(balanceGrosze));
  const absValueGrosze = BigInt(valueGrosze);
  const scaled = absBalanceGrosze * 1000n;
  let tenths = scaled / absValueGrosze;
  const remainder = scaled % absValueGrosze;
  if (remainder * 2n >= absValueGrosze) {
    tenths += 1n;
  }
  if (tenths === 0n) {
    return 0;
  }
  return (sign * Number(tenths)) / 10;
}

export function formatMarginPercent(margin: number | null): string {
  if (margin === null || !Number.isFinite(margin)) {
    return '—';
  }
  const normalized = Object.is(margin, -0) ? 0 : margin;
  if (normalized < 0) {
    return `−${Math.abs(normalized).toFixed(1).replace('.', ',')} %`;
  }
  return `${normalized.toFixed(1).replace('.', ',')} %`;
}

export function getRowMargin(
  row: Pick<EconomyProjectRow, 'valueNet' | 'valueGross' | 'balanceNet' | 'balanceGross'>,
  mode: EconomyAmountMode
): number | null {
  return mode === 'gross'
    ? computeMarginPercent(row.balanceGross, row.valueGross)
    : computeMarginPercent(row.balanceNet, row.valueNet);
}

export function getTotalsMargin(
  totals: Pick<EconomyTotals, 'valueNet' | 'valueGross' | 'balanceNet' | 'balanceGross'>,
  mode: EconomyAmountMode
): number | null {
  return mode === 'gross'
    ? computeMarginPercent(totals.balanceGross, totals.valueGross)
    : computeMarginPercent(totals.balanceNet, totals.valueNet);
}

export function getCompanyMargin(
  row: Pick<EconomyCompanySummaryRow, 'valueNet' | 'valueGross' | 'balanceNet' | 'balanceGross'>,
  mode: EconomyAmountMode
): number | null {
  return mode === 'gross'
    ? computeMarginPercent(row.balanceGross, row.valueGross)
    : computeMarginPercent(row.balanceNet, row.valueNet);
}

export interface EconomyProjectRow {
  project: Project;
  company: Company | null;
  typeId?: string;
  subtypeId?: string;
  typeLabel: string;
  subtypeLabel?: string;
  isVatExempt: boolean;
  year: number | null;
  summary: ProjectFinanceSummary;
  clientNameDisplay: string;
  hasProjectValue: boolean;
  valueNet: number;
  valueGross: number;
  costsNet: number;
  costsGross: number;
  nominalCostsNet: number;
  nominalCostsGross: number;
  balanceNet: number;
  balanceGross: number;
  expectedInflowNet: number;
  expectedInflowGross: number;
  expectedOutflowNet: number;
  expectedOutflowGross: number;
  expectedBalanceNet: number;
  expectedBalanceGross: number;
  nextPaymentDate: string | null;
  isNextPaymentOverdue: boolean;
}

export interface EconomyFilterOptions {
  companyFilter: EconomyCompanyFilter;
  projectId?: string | null;
  clientId?: string;
  typeId?: string | 'all';
  year: number | 'all';
  status: Project['status'] | 'all';
  showArchived: boolean;
  search: string;
}

export interface EconomyTotals {
  count: number;
  valueNet: number;
  valueGross: number;
  costsNet: number;
  costsGross: number;
  balanceNet: number;
  balanceGross: number;
  expectedInflowNet: number;
  expectedInflowGross: number;
  expectedOutflowNet: number;
  expectedOutflowGross: number;
  expectedBalanceNet: number;
  expectedBalanceGross: number;
}

export interface EconomyTypeAggregationRow {
  typeKey: string;
  typeId?: string;
  typeLabel: string;
  count: number;
  valueNet: number;
  valueGross: number;
  costsNet: number;
  costsGross: number;
  balanceNet: number;
  balanceGross: number;
  expectedBalanceNet: number;
  expectedBalanceGross: number;
}

export interface EconomyCompanySummaryRow {
  companyId: string | null;
  filterValue: EconomyCompanyFilter;
  company: Company | null;
  companyLetter: string | null;
  companyName: string;
  displayLabel: string;
  vatPayer: boolean;
  isVatExempt: boolean;
  vatStatusLabel: string;
  vatExemptionBasis?: string;
  calculationBasis: string;
  count: number;
  valueNet: number;
  valueGross: number;
  costsNet: number;
  costsGross: number;
  nominalCostsNet: number;
  nominalCostsGross: number;
  balanceNet: number;
  balanceGross: number;
  expectedInflowNet: number;
  expectedInflowGross: number;
  expectedOutflowNet: number;
  expectedOutflowGross: number;
  expectedBalanceNet: number;
  expectedBalanceGross: number;
  nextPaymentDate: string | null;
  isNextPaymentOverdue: boolean;
}

export interface EconomyCompanyGrandTotal extends EconomyTotals {
  nominalCostsNet: number;
  nominalCostsGross: number;
  nextPaymentDate: string | null;
  isNextPaymentOverdue: boolean;
  hasVatExemptCompanies: boolean;
  hasVatPayerCompanies: boolean;
  calculationBasis: string;
}

export interface EconomyTotalsByCompanyResult {
  groups: EconomyCompanySummaryRow[];
  total: EconomyCompanyGrandTotal;
}

export interface EconomyTypeByCompanyCell {
  count: number;
  valueNet: number;
  valueGross: number;
  costsNet: number;
  costsGross: number;
  balanceNet: number;
  balanceGross: number;
  expectedBalanceNet: number;
  expectedBalanceGross: number;
}

export interface EconomyTypeByCompanyColumn {
  companyKey: string;
  companyId: string | null;
  filterValue: EconomyCompanyFilter;
  company: Company | null;
  letter: string | null;
  name: string;
  displayLabel: string;
  isVatExempt: boolean;
}

export interface EconomyTypeByCompanyRow {
  typeKey: string;
  typeId?: string;
  typeLabel: string;
  cells: Record<string, EconomyTypeByCompanyCell>;
  total: EconomyTypeByCompanyCell;
}

export interface EconomyTypeByCompanyMatrixResult {
  columns: EconomyTypeByCompanyColumn[];
  rows: EconomyTypeByCompanyRow[];
  columnTotals: Record<string, EconomyTypeByCompanyCell>;
  grandTotal: EconomyTypeByCompanyCell;
}

export function buildEconomyRows(
  projects: Project[],
  companies: Company[],
  currentUser: Pick<User, 'id' | 'role'> | null | undefined,
  todayIso: string = getTodayIso(),
  projectStatuses?: ProjectStatusOption[] | null,
  projectTypes?: ProjectTypeOption[] | null
): EconomyProjectRow[] {
  const companyMap = new Map<string, Company>();
  for (const comp of companies) {
    if (comp && comp.id) {
      companyMap.set(comp.id, comp);
    }
  }

  const rows: EconomyProjectRow[] = [];
  for (const project of projects) {
    if (!project || !canViewFinance(currentUser, project)) continue;
    const company = project.companyId ? companyMap.get(project.companyId) || null : null;
    const summary = computeProjectFinance(project, company, { todayIso, projectStatuses });
    const expectedBalanceNet = subtractMoney(summary.expectedInflowNet, summary.economicExpectedOutflow);
    const expectedBalanceGross = subtractMoney(
      summary.expectedInflowGross,
      summary.expectedOutflowGross
    );
    const hasBaseValue = project.projectValue !== undefined && project.projectValue !== null;
    const quotations = Array.isArray(project.quotations) ? project.quotations : [];
    const hasRevenueQuotes = quotations.some(
      (q) => q && q.isSelected !== false && q.type !== 'koszt'
    );
    const hasProjectValue = hasBaseValue || hasRevenueQuotes;
    const typeMeta = resolveProjectTypeAndSubtype(project.typeId, project.subtypeId, projectTypes);

    rows.push({
      project,
      company,
      ...(typeMeta.type?.id ? { typeId: typeMeta.type.id } : project.typeId ? { typeId: project.typeId } : {}),
      ...(typeMeta.subtype?.id
        ? { subtypeId: typeMeta.subtype.id }
        : project.subtypeId
          ? { subtypeId: project.subtypeId }
          : {}),
      typeLabel: typeMeta.type?.label || 'Bez rodzaju',
      ...(typeMeta.subtype?.label ? { subtypeLabel: typeMeta.subtype.label } : {}),
      isVatExempt: summary.isVatExempt,
      year: extractProjectYear(project),
      summary,
      clientNameDisplay: project.clientName?.trim() || '—',
      hasProjectValue,
      valueNet: summary.effectiveRevenueNet,
      valueGross: summary.effectiveRevenueGross,
      costsNet: summary.economicTotalCosts,
      costsGross: summary.totalCostsGross,
      nominalCostsNet: summary.totalCostsNet,
      nominalCostsGross: summary.totalCostsGross,
      balanceNet: summary.profitNet,
      balanceGross: summary.profitGross,
      expectedInflowNet: summary.expectedInflowNet,
      expectedInflowGross: summary.expectedInflowGross,
      expectedOutflowNet: summary.economicExpectedOutflow,
      expectedOutflowGross: summary.expectedOutflowGross,
      expectedBalanceNet,
      expectedBalanceGross,
      nextPaymentDate: summary.nextPaymentDate,
      isNextPaymentOverdue: summary.nextPaymentDate
        ? isPaymentOverdue(summary.nextPaymentDate, false, todayIso)
        : false,
    });
  }

  return rows;
}

export function getAvailableEconomyYears(rows: EconomyProjectRow[]): number[] {
  const years = new Set<number>();
  for (const row of rows) {
    if (row.year !== null) years.add(row.year);
  }
  return Array.from(years).sort((a, b) => b - a);
}

export function filterEconomyRows(
  rows: EconomyProjectRow[],
  filters: EconomyFilterOptions
): EconomyProjectRow[] {
  const searchLower = filters.search.trim().toLowerCase();

  return rows.filter((row) => {
    if (filters.projectId && row.project.id !== filters.projectId) {
      return false;
    }
    if (!filters.showArchived && row.project.isArchived) {
      return false;
    }
    if (filters.companyFilter === 'none') {
      if (row.project.companyId) return false;
    } else if (filters.companyFilter !== 'all') {
      if (row.project.companyId !== filters.companyFilter) return false;
    }
    if (filters.clientId && row.project.clientId !== filters.clientId) {
      return false;
    }
    if (filters.typeId && filters.typeId !== 'all') {
      if (filters.typeId === '__unassigned') {
        if (row.project.typeId) return false;
      } else if (row.project.typeId !== filters.typeId) {
        return false;
      }
    }
    if (filters.year !== 'all' && row.year !== filters.year) {
      return false;
    }
    if (filters.status !== 'all' && row.project.status !== filters.status) {
      return false;
    }
    if (searchLower && !matchesProjectSearch(row.project, filters.search)) {
      return false;
    }
    return true;
  });
}

export function sortEconomyRows(
  rows: EconomyProjectRow[],
  sortKey: EconomySortKey,
  sortDir: EconomySortDirection,
  amountMode: EconomyAmountMode
): EconomyProjectRow[] {
  const dir = sortDir === 'asc' ? 1 : -1;
  const copy = [...rows];
  copy.sort((a, b) => {
    let cmp = 0;
    switch (sortKey) {
      case 'key':
        cmp = (a.project.key || '').localeCompare(b.project.key || '', 'pl', { numeric: true });
        break;
      case 'name':
        cmp = compareProjectDisplayNames(a.project, b.project);
        break;
      case 'type':
        cmp = a.typeLabel.localeCompare(b.typeLabel, 'pl');
        break;
      case 'clientName':
        cmp = a.clientNameDisplay.localeCompare(b.clientNameDisplay, 'pl');
        break;
      case 'value':
        cmp =
          amountMode === 'gross'
            ? a.valueGross - b.valueGross
            : a.valueNet - b.valueNet;
        break;
      case 'costs':
        cmp =
          amountMode === 'gross'
            ? a.costsGross - b.costsGross
            : a.costsNet - b.costsNet;
        break;
      case 'balance':
        cmp =
          amountMode === 'gross'
            ? a.balanceGross - b.balanceGross
            : a.balanceNet - b.balanceNet;
        break;
      case 'margin': {
        const aMargin = getRowMargin(a, amountMode);
        const bMargin = getRowMargin(b, amountMode);
        if (aMargin === null && bMargin === null) {
          cmp = 0;
        } else if (aMargin === null) {
          return 1;
        } else if (bMargin === null) {
          return -1;
        } else {
          cmp = aMargin - bMargin;
        }
        break;
      }
      case 'expectedBalance':
        cmp =
          amountMode === 'gross'
            ? a.expectedBalanceGross - b.expectedBalanceGross
            : a.expectedBalanceNet - b.expectedBalanceNet;
        break;
      case 'nextPaymentDate': {
        if (!a.nextPaymentDate && !b.nextPaymentDate) cmp = 0;
        else if (!a.nextPaymentDate) return 1;
        else if (!b.nextPaymentDate) return -1;
        else cmp = a.nextPaymentDate.localeCompare(b.nextPaymentDate);
        break;
      }
    }
    if (cmp === 0) {
      return (a.project.key || '').localeCompare(b.project.key || '', 'pl', { numeric: true });
    }
    return cmp * dir;
  });
  return copy;
}

export function computeEconomyTotals(rows: EconomyProjectRow[]): EconomyTotals {
  const valueNet = addMoney(...rows.map((r) => r.valueNet));
  const valueGross = addMoney(...rows.map((r) => r.valueGross));
  const costsNet = addMoney(...rows.map((r) => r.costsNet));
  const costsGross = addMoney(...rows.map((r) => r.costsGross));
  const balanceNet = subtractMoney(valueNet, costsNet);
  const balanceGross = subtractMoney(valueGross, costsGross);
  const expectedInflowNet = addMoney(...rows.map((r) => r.expectedInflowNet));
  const expectedInflowGross = addMoney(...rows.map((r) => r.expectedInflowGross));
  const expectedOutflowNet = addMoney(...rows.map((r) => r.expectedOutflowNet));
  const expectedOutflowGross = addMoney(...rows.map((r) => r.expectedOutflowGross));
  const expectedBalanceNet = subtractMoney(expectedInflowNet, expectedOutflowNet);
  const expectedBalanceGross = subtractMoney(expectedInflowGross, expectedOutflowGross);

  return {
    count: rows.length,
    valueNet,
    valueGross,
    costsNet,
    costsGross,
    balanceNet,
    balanceGross,
    expectedInflowNet,
    expectedInflowGross,
    expectedOutflowNet,
    expectedOutflowGross,
    expectedBalanceNet,
    expectedBalanceGross,
  };
}

export function computeEconomyTypeAggregations(
  rows: EconomyProjectRow[],
  projectTypes?: readonly ProjectTypeOption[] | null
): EconomyTypeAggregationRow[] {
  const typeMap = new Map<string, ProjectTypeOption>();
  for (const t of projectTypes || []) {
    if (t && t.id) typeMap.set(t.id, t);
  }

  const buckets = new Map<string, EconomyTypeAggregationRow>();
  for (const row of rows) {
    const rawTypeId = row.project.typeId?.trim() || undefined;
    const typeKey = rawTypeId || '__unassigned';
    const typeOpt = rawTypeId ? typeMap.get(rawTypeId) : undefined;
    const typeLabel = typeOpt?.label || row.typeLabel || 'Bez rodzaju';

    let bucket = buckets.get(typeKey);
    if (!bucket) {
      bucket = {
        typeKey,
        ...(rawTypeId ? { typeId: rawTypeId } : {}),
        typeLabel,
        count: 0,
        valueNet: 0,
        valueGross: 0,
        costsNet: 0,
        costsGross: 0,
        balanceNet: 0,
        balanceGross: 0,
        expectedBalanceNet: 0,
        expectedBalanceGross: 0,
      };
      buckets.set(typeKey, bucket);
    }

    bucket.count += 1;
    bucket.valueNet = addMoney(bucket.valueNet, row.valueNet);
    bucket.valueGross = addMoney(bucket.valueGross, row.valueGross);
    bucket.costsNet = addMoney(bucket.costsNet, row.costsNet);
    bucket.costsGross = addMoney(bucket.costsGross, row.costsGross);
    bucket.balanceNet = subtractMoney(bucket.valueNet, bucket.costsNet);
    bucket.balanceGross = subtractMoney(bucket.valueGross, bucket.costsGross);
    bucket.expectedBalanceNet = addMoney(bucket.expectedBalanceNet, row.expectedBalanceNet);
    bucket.expectedBalanceGross = addMoney(bucket.expectedBalanceGross, row.expectedBalanceGross);
  }

  return Array.from(buckets.values()).sort((a, b) => {
    if (a.typeKey === '__unassigned' && b.typeKey !== '__unassigned') return 1;
    if (b.typeKey === '__unassigned' && a.typeKey !== '__unassigned') return -1;
    return a.typeLabel.localeCompare(b.typeLabel, 'pl');
  });
}

function pickNearestPaymentDate(dates: Array<string | null | undefined>, todayIso: string): {
  nextPaymentDate: string | null;
  isNextPaymentOverdue: boolean;
} {
  const validDates = dates.filter((d): d is string => typeof d === 'string' && d.trim().length > 0);
  if (validDates.length === 0) {
    return { nextPaymentDate: null, isNextPaymentOverdue: false };
  }
  const upcoming = validDates.filter((d) => d >= todayIso).sort();
  const nextPaymentDate = upcoming.length > 0 ? upcoming[0] : [...validDates].sort()[0];
  return {
    nextPaymentDate,
    isNextPaymentOverdue: isPaymentOverdue(nextPaymentDate, false, todayIso),
  };
}

function resolveRowCompany(
  row: EconomyProjectRow,
  companyMap: Map<string, Company>
): Company | null {
  const cid = row.project.companyId?.trim();
  if (cid && companyMap.has(cid)) {
    return companyMap.get(cid) || null;
  }
  return row.company || null;
}

function buildCompanyCalculationBasis(
  company: Company | null,
  amountMode?: EconomyAmountMode
): string {
  const isVatExempt = company ? company.vatPayer === false : false;
  if (isVatExempt) {
    const basis = company?.vatExemptionBasis?.trim();
    return basis
      ? `Przychód ZW, koszt brutto (VAT nieodliczalny) — ${basis}`
      : 'Przychód ZW, koszt brutto (VAT nieodliczalny)';
  }
  if (amountMode === 'gross') return 'Przychód i koszt brutto';
  if (amountMode === 'net') return 'Przychód i koszt netto';
  return 'Przychód i koszt netto/brutto (płatnik VAT)';
}

function compareCompanyGroupMeta(
  a: { company: Company | null; companyLetter: string | null; companyName: string },
  b: { company: Company | null; companyLetter: string | null; companyName: string }
): number {
  if (!a.company && b.company) return 1;
  if (a.company && !b.company) return -1;
  if (!a.company && !b.company) return 0;
  const letterCmp = (a.companyLetter || '').localeCompare(b.companyLetter || '', 'pl');
  if (letterCmp !== 0) return letterCmp;
  return a.companyName.localeCompare(b.companyName, 'pl');
}

export function computeEconomyTotalsByCompany(
  rows: EconomyProjectRow[],
  companies: readonly Company[] = [],
  todayIso: string = getTodayIso()
): EconomyTotalsByCompanyResult {
  const companyMap = new Map<string, Company>();
  for (const comp of companies) {
    if (comp && comp.id) companyMap.set(comp.id, comp);
  }

  const buckets = new Map<
    string,
    {
      company: Company | null;
      filterValue: EconomyCompanyFilter;
      rows: EconomyProjectRow[];
    }
  >();

  for (const row of rows) {
    const company = resolveRowCompany(row, companyMap);
    const key = company ? company.id : '__none';
    const filterValue: EconomyCompanyFilter = company ? company.id : 'none';
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { company, filterValue, rows: [] };
      buckets.set(key, bucket);
    }
    bucket.rows.push(row);
  }

  const groups: EconomyCompanySummaryRow[] = [];
  for (const bucket of buckets.values()) {
    const comp = bucket.company;
    const isVatExempt = comp ? comp.vatPayer === false : false;
    const vatPayer = !isVatExempt;
    const vatExemptionBasis = comp?.vatExemptionBasis?.trim() || undefined;

    const valueNet = addMoney(...bucket.rows.map((r) => r.valueNet));
    const valueGross = addMoney(...bucket.rows.map((r) => r.valueGross));
    const costsNet = addMoney(...bucket.rows.map((r) => r.costsNet));
    const costsGross = addMoney(...bucket.rows.map((r) => r.costsGross));
    const nominalCostsNet = addMoney(...bucket.rows.map((r) => r.nominalCostsNet));
    const nominalCostsGross = addMoney(...bucket.rows.map((r) => r.nominalCostsGross));
    const balanceNet = subtractMoney(valueNet, costsNet);
    const balanceGross = subtractMoney(valueGross, costsGross);
    const expectedInflowNet = addMoney(...bucket.rows.map((r) => r.expectedInflowNet));
    const expectedInflowGross = addMoney(...bucket.rows.map((r) => r.expectedInflowGross));
    const expectedOutflowNet = addMoney(...bucket.rows.map((r) => r.expectedOutflowNet));
    const expectedOutflowGross = addMoney(...bucket.rows.map((r) => r.expectedOutflowGross));
    const expectedBalanceNet = subtractMoney(expectedInflowNet, expectedOutflowNet);
    const expectedBalanceGross = subtractMoney(expectedInflowGross, expectedOutflowGross);
    const { nextPaymentDate, isNextPaymentOverdue } = pickNearestPaymentDate(
      bucket.rows.map((r) => r.nextPaymentDate),
      todayIso
    );

    groups.push({
      companyId: comp ? comp.id : null,
      filterValue: bucket.filterValue,
      company: comp,
      companyLetter: comp ? comp.letter : null,
      companyName: comp ? comp.name : 'Bez firmy',
      displayLabel: comp ? `${comp.letter} - ${comp.name}` : 'Bez firmy',
      vatPayer,
      isVatExempt,
      vatStatusLabel: isVatExempt ? 'Zwolniona z VAT' : 'Płatnik VAT',
      ...(vatExemptionBasis ? { vatExemptionBasis } : {}),
      calculationBasis: buildCompanyCalculationBasis(comp),
      count: bucket.rows.length,
      valueNet,
      valueGross,
      costsNet,
      costsGross,
      nominalCostsNet,
      nominalCostsGross,
      balanceNet,
      balanceGross,
      expectedInflowNet,
      expectedInflowGross,
      expectedOutflowNet,
      expectedOutflowGross,
      expectedBalanceNet,
      expectedBalanceGross,
      nextPaymentDate,
      isNextPaymentOverdue,
    });
  }

  groups.sort(compareCompanyGroupMeta);

  // Suma całkowita liczona wyłącznie z sum per firma (bez podwójnego liczenia)
  const totalCount = groups.reduce((acc, g) => acc + g.count, 0);
  const totalValueNet = addMoney(...groups.map((g) => g.valueNet));
  const totalValueGross = addMoney(...groups.map((g) => g.valueGross));
  const totalCostsNet = addMoney(...groups.map((g) => g.costsNet));
  const totalCostsGross = addMoney(...groups.map((g) => g.costsGross));
  const totalNominalCostsNet = addMoney(...groups.map((g) => g.nominalCostsNet));
  const totalNominalCostsGross = addMoney(...groups.map((g) => g.nominalCostsGross));
  const totalBalanceNet = subtractMoney(totalValueNet, totalCostsNet);
  const totalBalanceGross = subtractMoney(totalValueGross, totalCostsGross);
  const totalExpectedInflowNet = addMoney(...groups.map((g) => g.expectedInflowNet));
  const totalExpectedInflowGross = addMoney(...groups.map((g) => g.expectedInflowGross));
  const totalExpectedOutflowNet = addMoney(...groups.map((g) => g.expectedOutflowNet));
  const totalExpectedOutflowGross = addMoney(...groups.map((g) => g.expectedOutflowGross));
  const totalExpectedBalanceNet = subtractMoney(totalExpectedInflowNet, totalExpectedOutflowNet);
  const totalExpectedBalanceGross = subtractMoney(totalExpectedInflowGross, totalExpectedOutflowGross);
  const totalNearest = pickNearestPaymentDate(
    groups.map((g) => g.nextPaymentDate),
    todayIso
  );
  const hasVatExemptCompanies = groups.some((g) => g.isVatExempt);
  const hasVatPayerCompanies = groups.some((g) => !g.isVatExempt);

  const calculationBasis =
    hasVatExemptCompanies && hasVatPayerCompanies
      ? 'Suma ekonomiczna per firma (płatnicy VAT + firmy zwolnione z VAT)'
      : hasVatExemptCompanies
        ? 'Suma ekonomiczna per firma (przychód ZW, koszt brutto)'
        : 'Suma ekonomiczna per firma (płatnicy VAT)';

  return {
    groups,
    total: {
      count: totalCount,
      valueNet: totalValueNet,
      valueGross: totalValueGross,
      costsNet: totalCostsNet,
      costsGross: totalCostsGross,
      nominalCostsNet: totalNominalCostsNet,
      nominalCostsGross: totalNominalCostsGross,
      balanceNet: totalBalanceNet,
      balanceGross: totalBalanceGross,
      expectedInflowNet: totalExpectedInflowNet,
      expectedInflowGross: totalExpectedInflowGross,
      expectedOutflowNet: totalExpectedOutflowNet,
      expectedOutflowGross: totalExpectedOutflowGross,
      expectedBalanceNet: totalExpectedBalanceNet,
      expectedBalanceGross: totalExpectedBalanceGross,
      nextPaymentDate: totalNearest.nextPaymentDate,
      isNextPaymentOverdue: totalNearest.isNextPaymentOverdue,
      hasVatExemptCompanies,
      hasVatPayerCompanies,
      calculationBasis,
    },
  };
}

function emptyTypeByCompanyCell(): EconomyTypeByCompanyCell {
  return {
    count: 0,
    valueNet: 0,
    valueGross: 0,
    costsNet: 0,
    costsGross: 0,
    balanceNet: 0,
    balanceGross: 0,
    expectedBalanceNet: 0,
    expectedBalanceGross: 0,
  };
}

function sumTypeByCompanyCells(cells: readonly EconomyTypeByCompanyCell[]): EconomyTypeByCompanyCell {
  const count = cells.reduce((acc, c) => acc + c.count, 0);
  const valueNet = addMoney(...cells.map((c) => c.valueNet));
  const valueGross = addMoney(...cells.map((c) => c.valueGross));
  const costsNet = addMoney(...cells.map((c) => c.costsNet));
  const costsGross = addMoney(...cells.map((c) => c.costsGross));
  const balanceNet = subtractMoney(valueNet, costsNet);
  const balanceGross = subtractMoney(valueGross, costsGross);
  const expectedBalanceNet = addMoney(...cells.map((c) => c.expectedBalanceNet));
  const expectedBalanceGross = addMoney(...cells.map((c) => c.expectedBalanceGross));
  return {
    count,
    valueNet,
    valueGross,
    costsNet,
    costsGross,
    balanceNet,
    balanceGross,
    expectedBalanceNet,
    expectedBalanceGross,
  };
}

export function computeEconomyTypeByCompanyMatrix(
  rows: EconomyProjectRow[],
  companies: readonly Company[] = [],
  projectTypes?: readonly ProjectTypeOption[] | null
): EconomyTypeByCompanyMatrixResult {
  const companyMap = new Map<string, Company>();
  for (const comp of companies) {
    if (comp && comp.id) companyMap.set(comp.id, comp);
  }
  const typeMap = new Map<string, ProjectTypeOption>();
  for (const t of projectTypes || []) {
    if (t && t.id) typeMap.set(t.id, t);
  }

  const colMap = new Map<string, EconomyTypeByCompanyColumn>();
  const rowMap = new Map<
    string,
    {
      typeKey: string;
      typeId?: string;
      typeLabel: string;
      buckets: Map<string, EconomyProjectRow[]>;
    }
  >();

  for (const row of rows) {
    const company = resolveRowCompany(row, companyMap);
    const companyKey = company ? company.id : '__none';
    if (!colMap.has(companyKey)) {
      colMap.set(companyKey, {
        companyKey,
        companyId: company ? company.id : null,
        filterValue: company ? company.id : 'none',
        company,
        letter: company ? company.letter : null,
        name: company ? company.name : 'Bez firmy',
        displayLabel: company ? `${company.letter} - ${company.name}` : 'Bez firmy',
        isVatExempt: company ? company.vatPayer === false : false,
      });
    }

    const rawTypeId = row.project.typeId?.trim() || undefined;
    const typeKey = rawTypeId || '__unassigned';
    const typeOpt = rawTypeId ? typeMap.get(rawTypeId) : undefined;
    const typeLabel = typeOpt?.label || row.typeLabel || 'Bez rodzaju';

    let typeEntry = rowMap.get(typeKey);
    if (!typeEntry) {
      typeEntry = {
        typeKey,
        ...(rawTypeId ? { typeId: rawTypeId } : {}),
        typeLabel,
        buckets: new Map(),
      };
      rowMap.set(typeKey, typeEntry);
    }
    const cellRows = typeEntry.buckets.get(companyKey) || [];
    cellRows.push(row);
    typeEntry.buckets.set(companyKey, cellRows);
  }

  const columns = Array.from(colMap.values()).sort((a, b) =>
    compareCompanyGroupMeta(
      { company: a.company, companyLetter: a.letter, companyName: a.name },
      { company: b.company, companyLetter: b.letter, companyName: b.name }
    )
  );

  const matrixRows: EconomyTypeByCompanyRow[] = Array.from(rowMap.values())
    .sort((a, b) => {
      if (a.typeKey === '__unassigned' && b.typeKey !== '__unassigned') return 1;
      if (b.typeKey === '__unassigned' && a.typeKey !== '__unassigned') return -1;
      return a.typeLabel.localeCompare(b.typeLabel, 'pl');
    })
    .map((entry) => {
      const cells: Record<string, EconomyTypeByCompanyCell> = {};
      const rowCells: EconomyTypeByCompanyCell[] = [];
      for (const col of columns) {
        const cellRows = entry.buckets.get(col.companyKey) || [];
        if (cellRows.length === 0) {
          const empty = emptyTypeByCompanyCell();
          cells[col.companyKey] = empty;
          continue;
        }
        const valueNet = addMoney(...cellRows.map((r) => r.valueNet));
        const valueGross = addMoney(...cellRows.map((r) => r.valueGross));
        const costsNet = addMoney(...cellRows.map((r) => r.costsNet));
        const costsGross = addMoney(...cellRows.map((r) => r.costsGross));
        const cell: EconomyTypeByCompanyCell = {
          count: cellRows.length,
          valueNet,
          valueGross,
          costsNet,
          costsGross,
          balanceNet: subtractMoney(valueNet, costsNet),
          balanceGross: subtractMoney(valueGross, costsGross),
          expectedBalanceNet: addMoney(...cellRows.map((r) => r.expectedBalanceNet)),
          expectedBalanceGross: addMoney(...cellRows.map((r) => r.expectedBalanceGross)),
        };
        cells[col.companyKey] = cell;
        rowCells.push(cell);
      }
      return {
        typeKey: entry.typeKey,
        ...(entry.typeId ? { typeId: entry.typeId } : {}),
        typeLabel: entry.typeLabel,
        cells,
        total: sumTypeByCompanyCells(rowCells),
      };
    });

  const columnTotals: Record<string, EconomyTypeByCompanyCell> = {};
  for (const col of columns) {
    columnTotals[col.companyKey] = sumTypeByCompanyCells(
      matrixRows.map((r) => r.cells[col.companyKey]).filter(Boolean)
    );
  }

  const grandTotal = sumTypeByCompanyCells(columns.map((col) => columnTotals[col.companyKey]));

  return {
    columns,
    rows: matrixRows,
    columnTotals,
    grandTotal,
  };
}

export type PaymentItemKind = 'cost' | 'tranche' | 'quotation' | 'milestone';

export interface PaymentScheduleCandidate {
  projectId: string;
  projectKey: string;
  projectName: string;
  kind: PaymentItemKind;
  itemId: string;
  title: string;
  amountNet: number;
  amountGross: number;
  dueDate: string;
  direction: 'wydatek' | 'wpływ';
  isPaid: boolean;
  scheduledTaskId?: string;
}

export function getProjectPaymentCandidates(
  project: Project,
  tasksById: Map<string, Task>,
  company?: Pick<Company, 'vatPayer'> | null
): PaymentScheduleCandidate[] {
  const isVatExempt = company?.vatPayer === false;
  const vatRate = project.projectVatRate !== undefined ? Number(project.projectVatRate) : 23;
  const result: PaymentScheduleCandidate[] = [];

  const milestonesById = new Map<string, ProjectMilestone>();
  for (const ms of project.milestones || []) {
    if (ms && ms.id) milestonesById.set(ms.id, ms);
  }

  for (const tranche of project.paymentTranches || []) {
    if (tranche.isSkipped) continue;
    const linkedMs = tranche.milestoneId ? milestonesById.get(tranche.milestoneId) : undefined;
    const dueDate =
      tranche.dueDate?.trim() || linkedMs?.plannedAcceptanceDate?.trim() || '';
    if (!dueDate) continue;
    const validScheduledTaskId =
      tranche.scheduledTaskId && tasksById.has(tranche.scheduledTaskId)
        ? tranche.scheduledTaskId
        : undefined;
    const netAmount = tranche.amountNet || 0;
    result.push({
      projectId: project.id,
      projectKey: project.key,
      projectName: getProjectDisplayName(project),
      kind: 'tranche',
      itemId: tranche.id,
      title: tranche.title,
      amountNet: netAmount,
      amountGross: isVatExempt
        ? netAmount
        : tranche.amountGross !== undefined
          ? tranche.amountGross
          : calcGrossFromNet(netAmount, vatRate),
      dueDate,
      direction: 'wpływ',
      isPaid: Boolean(tranche.isPaid),
      scheduledTaskId: validScheduledTaskId,
    });
  }

  for (const milestone of project.milestones || []) {
    const dueDate = milestone.plannedAcceptanceDate?.trim() || '';
    if (!dueDate) continue;
    const validScheduledTaskId =
      milestone.scheduledTaskId && tasksById.has(milestone.scheduledTaskId)
        ? milestone.scheduledTaskId
        : undefined;
    const netAmount = milestone.amountNet || 0;
    result.push({
      projectId: project.id,
      projectKey: project.key,
      projectName: getProjectDisplayName(project),
      kind: 'milestone',
      itemId: milestone.id,
      title: milestone.name,
      amountNet: netAmount,
      amountGross: isVatExempt
        ? netAmount
        : milestone.amountGross !== undefined
          ? milestone.amountGross
          : calcGrossFromNet(netAmount, vatRate),
      dueDate,
      direction: 'wpływ',
      isPaid: Boolean(milestone.isAccepted),
      scheduledTaskId: validScheduledTaskId,
    });
  }

  for (const quote of project.quotations || []) {
    if (quote.isSelected === false || quote.linkedCostId) continue;
    const dueDate = quote.dueDate?.trim() || '';
    if (!dueDate) continue;
    const validScheduledTaskId =
      quote.scheduledTaskId && tasksById.has(quote.scheduledTaskId)
        ? quote.scheduledTaskId
        : undefined;
    const netAmount = quote.totalNet || 0;
    const grossAmount =
      quote.type === 'koszt'
        ? quote.totalGross !== undefined
          ? quote.totalGross
          : calcGrossFromNet(netAmount, quote.vatRate ?? vatRate)
        : isVatExempt
          ? netAmount
          : quote.totalGross !== undefined
            ? quote.totalGross
            : calcGrossFromNet(netAmount, quote.vatRate ?? vatRate);
    result.push({
      projectId: project.id,
      projectKey: project.key,
      projectName: getProjectDisplayName(project),
      kind: 'quotation',
      itemId: quote.id,
      title: quote.title,
      amountNet: isVatExempt && quote.type === 'koszt' ? grossAmount : netAmount,
      amountGross: grossAmount,
      dueDate,
      direction: quote.type === 'koszt' ? 'wydatek' : 'wpływ',
      isPaid: Boolean(quote.isPaid),
      scheduledTaskId: validScheduledTaskId,
    });
  }

  for (const cost of project.costs || []) {
    const dueDate = cost.dueDate?.trim() || '';
    if (!dueDate) continue;
    const validScheduledTaskId =
      cost.scheduledTaskId && tasksById.has(cost.scheduledTaskId)
        ? cost.scheduledTaskId
        : undefined;
    const grossAmount =
      cost.amountGross !== undefined
        ? cost.amountGross
        : calcGrossFromNet(cost.amountNet || 0, cost.vatRate ?? vatRate);
    result.push({
      projectId: project.id,
      projectKey: project.key,
      projectName: getProjectDisplayName(project),
      kind: 'cost',
      itemId: cost.id,
      title: cost.title,
      amountNet: isVatExempt ? grossAmount : cost.amountNet || 0,
      amountGross: grossAmount,
      dueDate,
      direction: 'wydatek',
      isPaid: Boolean(cost.isPaid || cost.status === 'paid'),
      scheduledTaskId: validScheduledTaskId,
    });
  }

  return result;
}

export function getUpcomingUnscheduledPayments(
  projects: Project[],
  tasksById: Map<string, Task>,
  currentUser: Pick<User, 'id' | 'role'> | null | undefined,
  todayIso: string = getTodayIso(),
  companies?: Company[]
): PaymentScheduleCandidate[] {
  const companyMap = new Map<string, Company>();
  for (const comp of companies || []) {
    if (comp && comp.id) companyMap.set(comp.id, comp);
  }
  const candidates: PaymentScheduleCandidate[] = [];
  for (const project of projects) {
    if (!canEditFinance(currentUser, project)) continue;
    const company = project.companyId ? companyMap.get(project.companyId) || null : null;
    for (const item of getProjectPaymentCandidates(project, tasksById, company)) {
      if (!item.isPaid && !item.scheduledTaskId && item.dueDate >= todayIso) {
        candidates.push(item);
      }
    }
  }
  candidates.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  return candidates;
}

export function buildPaymentTaskTitle(
  itemTitle: string,
  amountPln: number,
  direction: 'wydatek' | 'wpływ',
  kind: PaymentItemKind = 'tranche'
): string {
  const prefix = kind === 'milestone' ? 'Odbiór: ' : 'Płatność: ';
  const suffix =
    kind === 'milestone'
      ? ` (${formatPln(amountPln)})`
      : ` (${formatPln(amountPln)}, ${direction})`;
  const maxNameLen = Math.max(10, FIELD_LIMITS.title - prefix.length - suffix.length);
  const cleanName = itemTitle.trim();
  const safeName =
    cleanName.length > maxNameLen ? `${cleanName.slice(0, maxNameLen - 1)}…` : cleanName;
  return `${prefix}${safeName}${suffix}`.slice(0, FIELD_LIMITS.title);
}

export function buildPaymentTaskPayload(
  project: Pick<Project, 'id' | 'key' | 'name' | 'shortName' | 'ownerId'>,
  candidate: PaymentScheduleCandidate,
  defaultTaskType: string,
  amountMode: EconomyAmountMode
): Record<string, any> {
  const amount = amountMode === 'gross' ? candidate.amountGross : candidate.amountNet;
  const isMilestone = candidate.kind === 'milestone';
  return {
    projectId: project.id,
    title: buildPaymentTaskTitle(candidate.title, amount, candidate.direction, candidate.kind),
    description: isMilestone
      ? `Odbiór częściowy w projekcie [${project.key}] ${getProjectDisplayName(project)}: ${candidate.title} (${formatPln(amount)}). Planowana data odbioru: ${candidate.dueDate}.`
      : `Płatność w projekcie [${project.key}] ${getProjectDisplayName(project)}: ${candidate.title} (${formatPln(amount)}, ${candidate.direction}). Termin płatności: ${candidate.dueDate}.`,
    startDate: candidate.dueDate,
    dueDate: candidate.dueDate,
    durationDays: 1,
    type: defaultTaskType || 'rysunek',
    priority: 'normal',
    status: 'to_do',
    progress: 0,
    ...(project.ownerId ? { assigneeId: project.ownerId } : {}),
    tags: isMilestone ? ['odbiór'] : ['płatność'],
    ...(candidate.kind === 'cost' ? { costIds: [candidate.itemId] } : {}),
  };
}

export function buildProjectPatchWithScheduledTask(
  project: Project,
  updates: Array<{ kind: PaymentItemKind; itemId: string; taskId: string }>
): Partial<Project> {
  const patch: Partial<Project> = {};
  const costUpdates = new Map<string, string>();
  const trancheUpdates = new Map<string, string>();
  const quoteUpdates = new Map<string, string>();
  const milestoneUpdates = new Map<string, string>();

  for (const u of updates) {
    if (u.kind === 'cost') costUpdates.set(u.itemId, u.taskId);
    else if (u.kind === 'tranche') trancheUpdates.set(u.itemId, u.taskId);
    else if (u.kind === 'quotation') quoteUpdates.set(u.itemId, u.taskId);
    else if (u.kind === 'milestone') milestoneUpdates.set(u.itemId, u.taskId);
  }

  if (costUpdates.size > 0) {
    patch.costs = (project.costs || []).map((c: CostItem) =>
      costUpdates.has(c.id) ? { ...c, scheduledTaskId: costUpdates.get(c.id) } : c
    );
  }
  if (trancheUpdates.size > 0) {
    patch.paymentTranches = (project.paymentTranches || []).map((t: PaymentTranche) =>
      trancheUpdates.has(t.id) ? { ...t, scheduledTaskId: trancheUpdates.get(t.id) } : t
    );
  }
  if (quoteUpdates.size > 0) {
    patch.quotations = (project.quotations || []).map((q: QuotationItem) =>
      quoteUpdates.has(q.id) ? { ...q, scheduledTaskId: quoteUpdates.get(q.id) } : q
    );
  }
  if (milestoneUpdates.size > 0) {
    patch.milestones = (project.milestones || []).map((m: ProjectMilestone) =>
      milestoneUpdates.has(m.id) ? { ...m, scheduledTaskId: milestoneUpdates.get(m.id) } : m
    );
  }

  return patch;
}

export interface SchedulePaymentResult {
  ok: boolean;
  alreadyScheduled?: boolean;
  rolledBack?: boolean;
  task?: Task;
  project?: Project;
  revision?: number;
  error?: string;
}

export async function schedulePaymentItemOnServer(params: {
  project: Project;
  candidate: PaymentScheduleCandidate;
  existingTasks: Task[];
  defaultTaskType: string;
  amountMode: EconomyAmountMode;
  baseUrl?: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}): Promise<SchedulePaymentResult> {
  const {
    project,
    candidate,
    existingTasks,
    defaultTaskType,
    amountMode,
    baseUrl = '',
    headers = {},
    fetchImpl = fetch,
  } = params;

  const existingTask = candidate.scheduledTaskId
    ? existingTasks.find((t) => t.id === candidate.scheduledTaskId)
    : undefined;
  if (existingTask) {
    return { ok: true, alreadyScheduled: true, task: existingTask, project };
  }

  // Sprawdź również bieżącą tablicę projektu na wypadek gdy scheduledTaskId istnieje w projekcie
  const rawList =
    candidate.kind === 'cost'
      ? project.costs || []
      : candidate.kind === 'tranche'
        ? project.paymentTranches || []
        : candidate.kind === 'milestone'
          ? project.milestones || []
          : project.quotations || [];
  const rawItem = rawList.find((it) => it.id === candidate.itemId);
  if (!rawItem) {
    return { ok: false, error: 'Nie znaleziono wskazanej pozycji finansowej w projekcie.' };
  }
  if (rawItem.scheduledTaskId) {
    const linked = existingTasks.find((t) => t.id === rawItem.scheduledTaskId);
    if (linked) {
      return { ok: true, alreadyScheduled: true, task: linked, project };
    }
  }

  // 1. POST zadania w harmonogramie
  const taskPayload = buildPaymentTaskPayload(project, candidate, defaultTaskType, amountMode);
  let postRes: Response;
  try {
    postRes = await fetchImpl(`${baseUrl}/api/tasks`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(taskPayload),
    });
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Błąd połączenia przy tworzeniu zadania.' };
  }

  const postData = await postRes.json().catch(() => ({}));
  if (!postRes.ok || !postData?.task?.id) {
    return {
      ok: false,
      error: postData?.error || 'Nie udało się utworzyć zadania w harmonogramie.',
    };
  }

  const createdTask = postData.task as Task;

  // 2. PATCH projektu zapisujący scheduledTaskId w pozycji
  const patch = buildProjectPatchWithScheduledTask(project, [
    { kind: candidate.kind, itemId: candidate.itemId, taskId: createdTask.id },
  ]);

  let patchRes: Response | null = null;
  let patchData: any = {};
  let patchError: string | undefined;

  try {
    patchRes = await fetchImpl(`${baseUrl}/api/projects/${encodeURIComponent(project.id)}`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'If-Match': String(project.revision || 1),
        ...headers,
      },
      body: JSON.stringify(patch),
    });
    patchData = await patchRes.json().catch(() => ({}));
    if (!patchRes.ok) {
      patchError = patchData?.error || 'Nie udało się zapisać powiązania w projekcie.';
    }
  } catch (err: any) {
    patchError = err?.message || 'Błąd połączenia przy aktualizacji projektu.';
  }

  if (!patchRes || !patchRes.ok || !patchData?.project) {
    // Cofnij krok 1 (usuń nowo utworzone zadanie, aby nie zostawić niespójności)
    let rolledBack = false;
    try {
      const rollbackRes = await fetchImpl(
        `${baseUrl}/api/tasks/${encodeURIComponent(createdTask.id)}`,
        {
          method: 'DELETE',
          credentials: 'same-origin',
          headers: { ...headers },
        }
      );
      rolledBack = rollbackRes.ok;
    } catch {
      rolledBack = false;
    }
    return {
      ok: false,
      rolledBack,
      error: patchError || 'Nie udało się zapisać powiązania płatności z zadaniem.',
    };
  }

  return {
    ok: true,
    task: createdTask,
    project: patchData.project as Project,
    revision: typeof patchData.revision === 'number' ? patchData.revision : postData.revision,
  };
}

export function sanitizeCsvFormula(value: string): string {
  if (!value) return '';
  const firstChar = value.charAt(0);
  if (firstChar === '=' || firstChar === '+' || firstChar === '-' || firstChar === '@') {
    return `'${value}`;
  }
  return value;
}

export function formatCsvCell(value: string): string {
  const safe = sanitizeCsvFormula(String(value ?? ''));
  if (safe.includes(';') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function formatCsvNumber(amount: number): string {
  const rounded = Object.is(amount, -0) ? 0 : Math.round((amount + Number.EPSILON) * 100) / 100;
  return rounded.toFixed(2).replace('.', ',');
}

function formatMarginCsv(margin: number | null): string {
  if (margin === null || !Number.isFinite(margin)) {
    return '';
  }
  const normalized = Object.is(margin, -0) ? 0 : margin;
  return normalized.toFixed(1).replace('.', ',');
}

export function exportEconomyCsv(
  rows: EconomyProjectRow[],
  amountMode: EconomyAmountMode,
  projectStatuses?: ProjectStatusOption[] | null,
  projectTypes?: ProjectTypeOption[] | null,
  companies?: readonly Company[] | null,
  vatLimitRows?: readonly {
    companyName: string;
    companyLetter?: string;
    year: number;
    limitPln: number | null;
    invoicedPln?: number;
    plannedPln?: number;
    tendersPln?: number;
    usedPln: number;
    remainingPln: number | null;
    percent: number | null;
    exceeded: boolean;
  }[] | null
): string {
  const modeLabel = amountMode === 'gross' ? 'brutto' : 'netto';
  const headers = [
    'Numer',
    'Nazwa',
    'Firma',
    'Zamawiający',
    `Wartość projektu (${modeLabel})`,
    `Koszty (${modeLabel})`,
    `Bilans (${modeLabel})`,
    'Marża (%)',
    `Oczekiwane wpływy (${modeLabel})`,
    `Oczekiwane wydatki (${modeLabel})`,
    `Przewidywane płatności (${modeLabel})`,
    'Najbliższy termin płatności',
    'Status',
    'Rodzaj',
    'Podrodzaj',
    'Status VAT firmy',
    'Podstawa wyliczeń',
    'Pominięte transze netto',
  ];

  const lines: string[] = [headers.map(formatCsvCell).join(';')];

  for (const row of rows) {
    const val = amountMode === 'gross' ? row.valueGross : row.valueNet;
    const cost = amountMode === 'gross' ? row.costsGross : row.costsNet;
    const bal = amountMode === 'gross' ? row.balanceGross : row.balanceNet;
    const margin = getRowMargin(row, amountMode);
    const inflow = amountMode === 'gross' ? row.expectedInflowGross : row.expectedInflowNet;
    const outflow = amountMode === 'gross' ? row.expectedOutflowGross : row.expectedOutflowNet;
    const expBal = amountMode === 'gross' ? row.expectedBalanceGross : row.expectedBalanceNet;
    const companyLabel = row.company ? `${row.company.letter} - ${row.company.name}` : 'Bez firmy';
    const resolvedStatusLabel = resolveProjectStatus(row.project.status, projectStatuses).label;
    const statusText = row.project.isArchived
      ? `${resolvedStatusLabel} (Archiwalny)`
      : resolvedStatusLabel;
    const resolvedMeta = projectTypes
      ? resolveProjectTypeAndSubtype(row.project.typeId, row.project.subtypeId, projectTypes)
      : null;
    const typeLabel = resolvedMeta?.type?.label || row.typeLabel || 'Bez rodzaju';
    const subtypeLabel = resolvedMeta?.subtype?.label || row.subtypeLabel || '';
    const vatStatusLabel = row.isVatExempt ? 'Zwolniona z VAT' : 'Płatnik VAT';
    const calcBasis = buildCompanyCalculationBasis(row.company, amountMode);

    const cells = [
      row.project.key || '',
      getProjectDisplayName(row.project) || '',
      companyLabel,
      row.project.clientName?.trim() || '',
      formatCsvNumber(val),
      formatCsvNumber(cost),
      formatCsvNumber(bal),
      formatMarginCsv(margin),
      formatCsvNumber(inflow),
      formatCsvNumber(outflow),
      formatCsvNumber(expBal),
      row.nextPaymentDate || '',
      statusText,
      typeLabel,
      subtypeLabel,
      vatStatusLabel,
      calcBasis,
      formatCsvNumber(row.summary.skippedTranchesNet),
    ];
    lines.push(cells.map(formatCsvCell).join(';'));
  }

  // Sekcja podsumowania wg firm
  const resolvedCompanies =
    companies && companies.length > 0
      ? companies
      : rows.map((r) => r.company).filter((c): c is Company => Boolean(c && c.id));
  const companyTotals = computeEconomyTotalsByCompany(rows, resolvedCompanies);

  lines.push('');
  lines.push([formatCsvCell('Podsumowanie wg firm')].join(';'));
  const summaryHeaders = [
    'Firma',
    'Liczba projektów',
    `Wartość projektów (${modeLabel})`,
    `Koszty (${modeLabel})`,
    `Bilans (${modeLabel})`,
    'Marża (%)',
    `Oczekiwane wpływy (${modeLabel})`,
    `Oczekiwane wydatki (${modeLabel})`,
    `Przewidywane płatności (${modeLabel})`,
    'Najbliższy termin płatności',
    'Status VAT firmy',
    'Podstawa liczenia',
  ];
  lines.push(summaryHeaders.map(formatCsvCell).join(';'));

  for (const group of companyTotals.groups) {
    const val = amountMode === 'gross' ? group.valueGross : group.valueNet;
    const cost = amountMode === 'gross' ? group.costsGross : group.costsNet;
    const bal = amountMode === 'gross' ? group.balanceGross : group.balanceNet;
    const margin = getCompanyMargin(group, amountMode);
    const inflow = amountMode === 'gross' ? group.expectedInflowGross : group.expectedInflowNet;
    const outflow = amountMode === 'gross' ? group.expectedOutflowGross : group.expectedOutflowNet;
    const expBal = amountMode === 'gross' ? group.expectedBalanceGross : group.expectedBalanceNet;
    const calcBasis = buildCompanyCalculationBasis(group.company, amountMode);

    const summaryCells = [
      group.displayLabel,
      String(group.count),
      formatCsvNumber(val),
      formatCsvNumber(cost),
      formatCsvNumber(bal),
      formatMarginCsv(margin),
      formatCsvNumber(inflow),
      formatCsvNumber(outflow),
      formatCsvNumber(expBal),
      group.nextPaymentDate || '',
      group.vatStatusLabel,
      calcBasis,
    ];
    lines.push(summaryCells.map(formatCsvCell).join(';'));
  }

  const grandVal =
    amountMode === 'gross' ? companyTotals.total.valueGross : companyTotals.total.valueNet;
  const grandCost =
    amountMode === 'gross' ? companyTotals.total.costsGross : companyTotals.total.costsNet;
  const grandBal =
    amountMode === 'gross' ? companyTotals.total.balanceGross : companyTotals.total.balanceNet;
  const grandMargin = getCompanyMargin(companyTotals.total, amountMode);
  const grandInflow =
    amountMode === 'gross'
      ? companyTotals.total.expectedInflowGross
      : companyTotals.total.expectedInflowNet;
  const grandOutflow =
    amountMode === 'gross'
      ? companyTotals.total.expectedOutflowGross
      : companyTotals.total.expectedOutflowNet;
  const grandExpBal =
    amountMode === 'gross'
      ? companyTotals.total.expectedBalanceGross
      : companyTotals.total.expectedBalanceNet;
  const grandVatStatus =
    companyTotals.total.hasVatExemptCompanies && companyTotals.total.hasVatPayerCompanies
      ? 'Mieszany (Płatnik VAT + Zwolniona z VAT)'
      : companyTotals.total.hasVatExemptCompanies
        ? 'Zwolniona z VAT'
        : 'Płatnik VAT';

  const totalCells = [
    'Razem',
    String(companyTotals.total.count),
    formatCsvNumber(grandVal),
    formatCsvNumber(grandCost),
    formatCsvNumber(grandBal),
    formatMarginCsv(grandMargin),
    formatCsvNumber(grandInflow),
    formatCsvNumber(grandOutflow),
    formatCsvNumber(grandExpBal),
    companyTotals.total.nextPaymentDate || '',
    grandVatStatus,
    companyTotals.total.calculationBasis,
  ];
  lines.push(totalCells.map(formatCsvCell).join(';'));

  if (Array.isArray(vatLimitRows) && vatLimitRows.length > 0) {
    lines.push('');
    lines.push([formatCsvCell('Wykorzystanie limitu przychodu')].join(';'));
    const vatHeaders = [
      'Firma',
      'Rok',
      'Limit (PLN)',
      'Zafakturowane (PLN)',
      'Przewidywane (PLN)',
      'Przetargi (PLN)',
      'Wykorzystano razem (PLN)',
      'Pozostało (PLN)',
      'Wykorzystanie (%)',
      'Status',
    ];
    lines.push(vatHeaders.map(formatCsvCell).join(';'));

    for (const vRow of vatLimitRows) {
      const statusLabel =
        vRow.limitPln === null
          ? 'Brak limitu'
          : vRow.exceeded
            ? 'Przekroczony'
            : vRow.percent !== null && vRow.percent > 80
              ? 'Powyżej 80%'
              : 'W normie';
      const percentCell =
        vRow.percent !== null && Number.isFinite(vRow.percent)
          ? `${String(Math.round(vRow.percent * 10) / 10).replace('.', ',')}%`
          : '';
      const companyDisplay = vRow.companyLetter
        ? `${vRow.companyLetter} - ${vRow.companyName}`
        : vRow.companyName;

      const vatCells = [
        companyDisplay,
        String(vRow.year),
        vRow.limitPln !== null ? formatCsvNumber(vRow.limitPln) : 'Brak limitu',
        formatCsvNumber(vRow.invoicedPln ?? 0),
        formatCsvNumber(vRow.plannedPln ?? 0),
        formatCsvNumber(vRow.tendersPln ?? 0),
        formatCsvNumber(vRow.usedPln),
        vRow.remainingPln !== null ? formatCsvNumber(vRow.remainingPln) : 'Brak limitu',
        percentCell,
        statusLabel,
      ];
      lines.push(vatCells.map(formatCsvCell).join(';'));
    }
  }

  return `\uFEFF${lines.join('\r\n')}`;
}

export type ExpectedPaymentsTileKind = 'inflow' | 'outflow' | 'both';
export type ExpectedPaymentSourceType = 'tranza' | 'koszt' | 'wycena';

export interface ExpectedPaymentBreakdownItem {
  key: string;
  projectId: string;
  projectKey: string;
  projectName: string;
  company: Company | null;
  companyId: string | null;
  companyLabel: string;
  direction: 'wplyw' | 'wydatek';
  sourceType: ExpectedPaymentSourceType;
  itemId: string;
  description: string;
  dueDate: string | null;
  hasDueDate: boolean;
  amountNet: number;
  amountGross: number;
  displayAmount: number;
  isVatExempt: boolean;
}

export interface ExpectedPaymentsBreakdownResult {
  kind: ExpectedPaymentsTileKind;
  amountMode: EconomyAmountMode;
  items: ExpectedPaymentBreakdownItem[];
  datedItems: ExpectedPaymentBreakdownItem[];
  undatedItems: ExpectedPaymentBreakdownItem[];
  datedTotalInflow: number;
  datedTotalOutflow: number;
  datedTotalBalance: number;
  datedTotalAmount: number;
  undatedTotalInflow: number;
  undatedTotalOutflow: number;
  undatedTotalBalance: number;
  undatedTotalAmount: number;
  totalCount: number;
}

function compareExpectedBreakdownItems(
  a: ExpectedPaymentBreakdownItem,
  b: ExpectedPaymentBreakdownItem
): number {
  if (a.hasDueDate && !b.hasDueDate) return -1;
  if (!a.hasDueDate && b.hasDueDate) return 1;
  if (a.hasDueDate && b.hasDueDate && a.dueDate && b.dueDate) {
    const dateCmp = b.dueDate.localeCompare(a.dueDate);
    if (dateCmp !== 0) return dateCmp;
  }
  if (a.direction !== b.direction) {
    return a.direction === 'wplyw' ? -1 : 1;
  }
  const keyCmp = a.projectKey.localeCompare(b.projectKey, 'pl', { numeric: true });
  if (keyCmp !== 0) return keyCmp;
  const descCmp = a.description.localeCompare(b.description, 'pl');
  if (descCmp !== 0) return descCmp;
  return a.itemId.localeCompare(b.itemId);
}

/**
 * Buduje listę pozycji składających się na kafle:
 * „Oczekiwane wpływy”, „Oczekiwane wydatki” oraz „Przewidywane płatności”.
 *
 * Matematyka pozycji z terminem jest 1:1 zgodna z computeProjectFinance (src/utils/finance.ts),
 * dzięki czemu suma pozycji z terminem dokładnie równa się kwocie na kaflu (netto/brutto, ZW).
 * Nieopłacone pozycje bez terminu nie są pomijane — zwracane są na końcu listy w osobnej grupie
 * `undatedItems`, aby zachować pełną przejrzystość bez rozbieżności względem sumy na kaflu.
 */
export function buildExpectedPaymentsBreakdown(
  rows: readonly EconomyProjectRow[],
  kind: ExpectedPaymentsTileKind,
  amountMode: EconomyAmountMode
): ExpectedPaymentsBreakdownResult {
  const includeInflows = kind === 'inflow' || kind === 'both';
  const includeOutflows = kind === 'outflow' || kind === 'both';
  const datedItems: ExpectedPaymentBreakdownItem[] = [];
  const undatedItems: ExpectedPaymentBreakdownItem[] = [];

  const pushItem = (item: ExpectedPaymentBreakdownItem) => {
    if (item.hasDueDate) {
      datedItems.push(item);
    } else {
      undatedItems.push(item);
    }
  };

  for (const row of rows) {
    const project = row.project;
    if (!project) continue;
    const company = row.company || null;
    const companyId = company ? company.id : project.companyId?.trim() || null;
    const companyLabel = company ? `${company.letter} - ${company.name}` : 'Brak firmy';
    const isVatExempt = row.isVatExempt;
    const rawProjectVatRate =
      project.projectVatRate !== undefined ? Number(project.projectVatRate) : 23;
    const projectKey = typeof project.key === 'string' ? project.key : '';
    const projectName = getProjectDisplayName(project);

    const quotations: QuotationItem[] = Array.isArray(project.quotations) ? project.quotations : [];
    const costs: CostItem[] = Array.isArray(project.costs) ? project.costs : [];
    const tranches: PaymentTranche[] = Array.isArray(project.paymentTranches)
      ? project.paymentTranches
      : [];
    const milestones: ProjectMilestone[] = Array.isArray(project.milestones)
      ? project.milestones
      : [];

    const selectedQuotations = quotations.filter((q) => q && q.isSelected !== false);

    if (includeInflows) {
      const milestoneById = new Map<string, ProjectMilestone>();
      for (const m of milestones) {
        if (m && m.id) milestoneById.set(m.id, m);
      }

      const resolveTrancheDueDate = (t: PaymentTranche): string | null => {
        const direct = typeof t.dueDate === 'string' ? t.dueDate.trim() : '';
        if (direct) return direct;
        if (t.milestoneId) {
          const ms = milestoneById.get(t.milestoneId);
          const msDate =
            typeof ms?.plannedAcceptanceDate === 'string'
              ? ms.plannedAcceptanceDate.trim()
              : '';
          if (msDate) return msDate;
        }
        return null;
      };

      for (const t of tranches) {
        if (!t || t.isSkipped || t.isPaid) continue;
        const dueDate = resolveTrancheDueDate(t);
        const amountNet = Math.max(0, subtractMoney(t.amountNet || 0, t.paidAmount || 0));
        const gross =
          t.amountGross !== undefined
            ? t.amountGross
            : calcGrossFromNet(t.amountNet || 0, rawProjectVatRate);
        const paidGross = t.paidAmount ? calcGrossFromNet(t.paidAmount, rawProjectVatRate) : 0;
        const amountGross = isVatExempt
          ? amountNet
          : Math.max(0, subtractMoney(gross, paidGross));
        const displayAmount = amountMode === 'gross' ? amountGross : amountNet;

        pushItem({
          key: `${project.id}:tranza:${t.id}`,
          projectId: project.id,
          projectKey,
          projectName,
          company,
          companyId,
          companyLabel,
          direction: 'wplyw',
          sourceType: 'tranza',
          itemId: t.id,
          description: t.title?.trim() || 'Transza płatności',
          dueDate,
          hasDueDate: Boolean(dueDate),
          amountNet,
          amountGross,
          displayAmount,
          isVatExempt,
        });
      }

      const revenueQuotes = selectedQuotations.filter((q) => q.type !== 'koszt' && !q.isPaid);
      for (const q of revenueQuotes) {
        const rawDue = typeof q.dueDate === 'string' ? q.dueDate.trim() : '';
        const dueDate = rawDue || null;
        const amountNet = Math.max(0, subtractMoney(q.totalNet || 0, q.paidAmount || 0));
        const gross =
          q.totalGross !== undefined
            ? q.totalGross
            : calcGrossFromNet(q.totalNet || 0, q.vatRate ?? rawProjectVatRate);
        const paidGross = q.paidAmount
          ? calcGrossFromNet(q.paidAmount, q.vatRate ?? rawProjectVatRate)
          : 0;
        const amountGross = isVatExempt
          ? amountNet
          : Math.max(0, subtractMoney(gross, paidGross));
        const displayAmount = amountMode === 'gross' ? amountGross : amountNet;

        pushItem({
          key: `${project.id}:wycena:${q.id}`,
          projectId: project.id,
          projectKey,
          projectName,
          company,
          companyId,
          companyLabel,
          direction: 'wplyw',
          sourceType: 'wycena',
          itemId: q.id,
          description: q.title?.trim() || 'Wycena przychodowa',
          dueDate,
          hasDueDate: Boolean(dueDate),
          amountNet,
          amountGross,
          displayAmount,
          isVatExempt,
        });
      }
    }

    if (includeOutflows) {
      for (const c of costs) {
        if (!c || c.isPaid || c.status === 'paid') continue;
        const rawDue = typeof c.dueDate === 'string' ? c.dueDate.trim() : '';
        const dueDate = rawDue || null;
        const nominalNet = c.amountNet || 0;
        const gross =
          c.amountGross !== undefined
            ? c.amountGross
            : calcGrossFromNet(c.amountNet || 0, c.vatRate ?? rawProjectVatRate);
        const economicNet = isVatExempt ? gross : nominalNet;
        const displayAmount = amountMode === 'gross' ? gross : economicNet;

        pushItem({
          key: `${project.id}:koszt:${c.id}`,
          projectId: project.id,
          projectKey,
          projectName,
          company,
          companyId,
          companyLabel,
          direction: 'wydatek',
          sourceType: 'koszt',
          itemId: c.id,
          description: c.title?.trim() || 'Koszt',
          dueDate,
          hasDueDate: Boolean(dueDate),
          amountNet: economicNet,
          amountGross: gross,
          displayAmount,
          isVatExempt,
        });
      }

      const costQuotesUnlinked = selectedQuotations.filter(
        (q) => q.type === 'koszt' && !q.linkedCostId && !q.isPaid
      );
      for (const q of costQuotesUnlinked) {
        const rawDue = typeof q.dueDate === 'string' ? q.dueDate.trim() : '';
        const dueDate = rawDue || null;
        const nominalNet = q.totalNet || 0;
        const gross =
          q.totalGross !== undefined
            ? q.totalGross
            : calcGrossFromNet(q.totalNet || 0, q.vatRate ?? rawProjectVatRate);
        const economicNet = isVatExempt ? gross : nominalNet;
        const displayAmount = amountMode === 'gross' ? gross : economicNet;

        pushItem({
          key: `${project.id}:wycena:${q.id}`,
          projectId: project.id,
          projectKey,
          projectName,
          company,
          companyId,
          companyLabel,
          direction: 'wydatek',
          sourceType: 'wycena',
          itemId: q.id,
          description: q.title?.trim() || 'Wycena kosztowa',
          dueDate,
          hasDueDate: Boolean(dueDate),
          amountNet: economicNet,
          amountGross: gross,
          displayAmount,
          isVatExempt,
        });
      }
    }
  }

  datedItems.sort(compareExpectedBreakdownItems);
  undatedItems.sort(compareExpectedBreakdownItems);

  const datedTotalInflow = addMoney(
    ...datedItems.filter((i) => i.direction === 'wplyw').map((i) => i.displayAmount)
  );
  const datedTotalOutflow = addMoney(
    ...datedItems.filter((i) => i.direction === 'wydatek').map((i) => i.displayAmount)
  );
  const datedTotalBalance = subtractMoney(datedTotalInflow, datedTotalOutflow);
  const datedTotalAmount =
    kind === 'inflow'
      ? datedTotalInflow
      : kind === 'outflow'
        ? datedTotalOutflow
        : datedTotalBalance;

  const undatedTotalInflow = addMoney(
    ...undatedItems.filter((i) => i.direction === 'wplyw').map((i) => i.displayAmount)
  );
  const undatedTotalOutflow = addMoney(
    ...undatedItems.filter((i) => i.direction === 'wydatek').map((i) => i.displayAmount)
  );
  const undatedTotalBalance = subtractMoney(undatedTotalInflow, undatedTotalOutflow);
  const undatedTotalAmount =
    kind === 'inflow'
      ? undatedTotalInflow
      : kind === 'outflow'
        ? undatedTotalOutflow
        : undatedTotalBalance;

  const items = [...datedItems, ...undatedItems];

  return {
    kind,
    amountMode,
    items,
    datedItems,
    undatedItems,
    datedTotalInflow,
    datedTotalOutflow,
    datedTotalBalance,
    datedTotalAmount,
    undatedTotalInflow,
    undatedTotalOutflow,
    undatedTotalBalance,
    undatedTotalAmount,
    totalCount: items.length,
  };
}
