import type {
  Bidder,
  Client,
  Company,
  Contractor,
  CostItem,
  PaymentTranche,
  Project,
  ProjectMilestone,
  ProjectNumberingScope,
  ProjectPriorityOption,
  ProjectStatusOption,
  ProjectTypeOption,
  QuotationItem,
  TemplateDeliverableBlueprint,
  Tender,
  TenderParticipation,
  TenderPlannedPayment,
  TenderPriceBasis,
  TenderPriceComponent,
  TenderPriceComponentKind,
  TenderScopeQuote,
  TenderStatus,
  TenderSubcontractorOffer,
  TrashEntry,
} from '../types/index.js';
import { hasForbiddenKeys } from './access.js';
import {
  applyClientCopyToProject,
  normalizeClientUniqueKey,
} from './clients.js';
import { FINANCE_ARRAY_LIMITS } from './financeValidation.js';
import {
  calcGrossFromNet,
  calcNetFromGross,
  formatMoney,
  fromGrosze,
  MONEY_PRECISION_ERROR,
  parseMoney,
  parseQuantity,
  QUANTITY_PRECISION_ERROR,
  roundMoney,
  subtractMoney,
  toGrosze,
} from './money.js';
import { getNextProjectCode } from './projectCode.js';
import {
  SHORT_NAME_MAX,
  copyTemplateDeliverablesToProject,
  getDefaultProjectPriorityId,
  getDefaultProjectStatusId,
  normalizeProjectTypes,
  resolveTypeAndSubtypeBySubtypeId,
} from './projectMeta.js';
import { addDaysIso, getTodayIso, parseIsoDate } from './today.js';
import type { VatRateOption } from './variablesSchema.js';

export const MAX_TENDERS = 5000;
export const MAX_BIDDERS_PER_TENDER = 50;
export const MAX_TENDER_COMPONENTS = 30;
export const MAX_SCOPE_QUOTES = 30;
export const MAX_OFFERS_PER_SCOPE_QUOTE = 20;
export const MAX_TENDER_PLANNED_PAYMENTS = 20;
export const TENDER_PLANNED_PAYMENT_TITLE_MAX = 120;
export const COMPONENT_SUM_TOLERANCE_GROSZE = 5;
export const TENDER_MONEY_MAX = 999_999_999.99;

export const TENDER_STRING_LIMITS = {
  name: 200,
  contractingAuthority: 200,
  referenceNumber: 100,
  description: 2000,
  url: 500,
  scopeUnit: 20,
  notes: 2000,
  bidderId: 100,
  bidderName: 200,
  bidderNotes: 500,
  componentId: 100,
  componentName: 100,
  componentSubtypeId: 50,
  componentContractorId: 100,
  componentContractorName: 200,
  componentSourceScopeQuoteId: 100,
  componentSourceOfferId: 100,
  componentNotes: 500,
  scopeQuoteId: 100,
  scopeQuoteName: 100,
  scopeQuoteSubtypeId: 50,
  scopeQuoteNotes: 500,
  scopeOfferId: 100,
  scopeOfferContractorId: 100,
  scopeOfferContractorName: 200,
  scopeOfferNotes: 500,
  plannedPaymentId: 100,
  plannedPaymentTitle: TENDER_PLANNED_PAYMENT_TITLE_MAX,
} as const;

export const COMMON_SCOPE_UNITS = ['km', 'm', 'm2', 'm3', 'ha', 'szt.', 'kpl.'] as const;

export const TENDER_STATUSES: readonly TenderStatus[] = ['announced', 'resolved', 'cancelled'];
export const TENDER_PARTICIPATIONS: readonly TenderParticipation[] = ['bidding', 'watching'];
export const TENDER_PRICE_BASES: readonly TenderPriceBasis[] = ['net', 'gross'];
export const TENDER_WATCHING_BLOCK_ERROR =
  'Przetarg w trybie »Obserwujemy« – zmień tryb na »Startujemy«, aby go wygrać.';

export const TENDER_SORT_KEYS = [
  'resolutionDate',
  'name',
  'contractingAuthority',
  'authorityBudget',
  'winnerPrice',
  'ourPrice',
  'winnerPricePerUnit',
  'ourPricePerUnit',
  'winnerToBudgetPct',
  'biddersCount',
  'tenderBalance',
] as const;

export type TenderSortKey = (typeof TENDER_SORT_KEYS)[number];
export type TenderSortOrder = 'asc' | 'desc';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const TENDER_WRITABLE_KEYS = new Set<string>([
  'name',
  'clientId',
  'contractingAuthority',
  'referenceNumber',
  'description',
  'url',
  'announcementDate',
  'submissionDeadline',
  'resolutionDate',
  'executionDate',
  'plannedPayments',
  'status',
  'participation',
  'companyId',
  'priceBasis',
  'authorityBudget',
  'scopeQuantity',
  'scopeUnit',
  'notes',
  'bidders',
  'winnerBidderId',
  'scopeQuotes',
]);

export const TENDER_PATCH_ALLOWED_KEYS = new Set<string>([
  ...TENDER_WRITABLE_KEYS,
  'expectedRevision',
]);

export const BIDDER_ALLOWED_KEYS = new Set<string>([
  'id',
  'name',
  'price',
  'isOurs',
  'companyId',
  'isDisqualified',
  'notes',
  'components',
]);

export const TENDER_COMPONENT_ALLOWED_KEYS = new Set<string>([
  'id',
  'name',
  'amount',
  'subtypeId',
  'kind',
  'contractorId',
  'contractorName',
  'sourceScopeQuoteId',
  'sourceOfferId',
  'notes',
]);

export const SCOPE_QUOTE_ALLOWED_KEYS = new Set<string>([
  'id',
  'name',
  'subtypeId',
  'proposedPrice',
  'notes',
  'offers',
  'selectedOfferId',
]);

export const SCOPE_OFFER_ALLOWED_KEYS = new Set<string>([
  'id',
  'contractorId',
  'contractorName',
  'amount',
  'basis',
  'validUntil',
  'notes',
]);

export const PLANNED_PAYMENT_ALLOWED_KEYS = new Set<string>([
  'id',
  'title',
  'amount',
  'dueDate',
]);

export const TENDER_PRICE_COMPONENT_KINDS: readonly TenderPriceComponentKind[] = ['own', 'subcontract'];

export const CREATE_PROJECT_ALLOWED_KEYS = new Set<string>([
  'startDate',
  'dueDate',
  'vatRate',
  'companyId',
  'force',
  'templateId',
  'templateTaskKeys',
  'shortName',
  'typeId',
  'subtypeId',
]);

export interface ComputedBidder extends Bidder {
  rank: number | null;
  pricePerUnit: number | null;
  pctOfBudget: number | null;
}

export interface ScopeQuoteBalanceOptions {
  vatRate?: number;
  companies?: readonly Company[];
  vatRates?: readonly VatRateOption[];
}

export interface ComputedScopeSubcontractorOffer {
  id: string;
  contractorId?: string;
  contractorName?: string;
  amount: number;
  basis: TenderPriceBasis;
  normalizedAmount: number | null;
  vatMismatchWarning?: string;
  validUntil?: string;
  notes?: string;
}

export interface ComputedScopeQuote {
  id: string;
  name: string;
  subtypeId?: string;
  proposedPrice: number;
  notes?: string;
  offers: ComputedScopeSubcontractorOffer[];
  selectedOfferId?: string;
  isSelected: boolean;
  selectedCost: number | null;
  cheapestOfferId: string | null;
  cheapestCost: number | null;
  margin: number | null;
  marginPercent: number | null;
  differenceSelectedVsCheapest: number | null;
  warnings: string[];
}

export interface TenderScopeQuotesBalance {
  priceBasis: TenderPriceBasis;
  quotesCount: number;
  selectedCount: number;
  unselectedCount: number;
  hasUnselected: boolean;
  totalProposedPrice: number;
  totalSelectedCost: number | null;
  totalCheapestCost: number | null;
  ownComponentsCost: number;
  ourOfferPrice: number | null;
  ourOfferEligible: boolean;
  totalMargin: number | null;
  totalMarginPercent: number | null;
  tenderBalance: number | null;
  tenderBalanceAtCheapest: number | null;
  differenceSelectedVsCheapest: number | null;
  quotes: ComputedScopeQuote[];
  warnings: string[];
}

export interface TenderComputedMetrics {
  biddersCount: number;
  lowestPrice: number | null;
  winnerPrice: number | null;
  ourPrice: number | null;
  ourRank: number | null;
  authorityBudgetPerUnit: number | null;
  winnerPricePerUnit: number | null;
  ourPricePerUnit: number | null;
  winnerToBudgetPct: number | null;
  ourToBudgetPct: number | null;
  differenceOurVsWinner: number | null;
  wonByUs: boolean;
  scopeQuotesCount?: number;
  scopeQuotesSelectedCount?: number;
  scopeQuotesUnselectedCount?: number;
  scopeQuotesProposedTotal?: number;
  scopeQuotesSelectedCostTotal?: number | null;
  scopeQuotesCheapestCostTotal?: number | null;
  scopeQuotesOwnCostTotal?: number;
  scopeQuotesMargin?: number | null;
  scopeQuotesMarginPercent?: number | null;
  tenderBalance?: number | null;
  tenderBalanceAtCheapest?: number | null;
  scopeQuotesHasWarnings?: boolean;
}

export interface TenderListItem extends Omit<Tender, 'scopeQuotes'>, TenderComputedMetrics {
  exceedsVatLimit?: boolean;
}

export interface TenderDetail extends Omit<Tender, 'bidders'>, TenderComputedMetrics {
  bidders: ComputedBidder[];
  scopeQuotesBalance: TenderScopeQuotesBalance;
}

export interface UnitPriceStats {
  unit: string;
  count: number;
  min: number;
  median: number;
  max: number;
}

export interface TenderComponentUnitStats {
  unit: string;
  count: number;
  min: number;
  median: number;
  max: number;
}

export interface TenderComponentMedianStats {
  name: string;
  count: number;
  minAmount: number;
  medianAmount: number;
  maxAmount: number;
  unitStats: Record<string, TenderComponentUnitStats>;
  primaryUnitStats: TenderComponentUnitStats | null;
}

export interface TenderSummary {
  totalCount: number;
  withScopeCount: number;
  wonCount: number;
  wonPercent: number;
  commonScopeUnit: string | null;
  winnerPricePerUnit: UnitPriceStats | null;
  winnerPricePerUnitByUnit: Record<string, UnitPriceStats>;
  componentMedians: TenderComponentMedianStats[];
}

export interface TenderListQuery {
  q?: string;
  authority?: string;
  clientId?: string;
  companyId?: string;
  status?: string;
  from?: string;
  to?: string;
  ourOnly?: boolean;
  won?: boolean;
  minPrice?: number;
  maxPrice?: number;
  sort?: TenderSortKey;
  order?: TenderSortOrder;
  page?: number;
  pageSize?: number;
}

export interface TenderValidationResult {
  ok: boolean;
  error?: string;
  field?: string;
  tender?: Tender;
  changedFields?: string[];
}

function isPlainObject(val: unknown): val is Record<string, any> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

export function normalizeTenderSearchText(input: string): string {
  return String(input || '')
    .toLowerCase()
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

export function normalizeScopeUnitKey(unit?: string | null): string {
  const trimmed = typeof unit === 'string' ? unit.trim() : '';
  if (!trimmed) return 'brak';
  return trimmed.toLowerCase().replace(/m²/g, 'm2').replace(/m³/g, 'm3');
}

export function isValidIsoDate(val: unknown): val is string {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!ISO_DATE_RE.test(trimmed)) return false;
  const [yStr, mStr, dStr] = trimmed.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function isValidHttpUrl(val: string): boolean {
  try {
    const parsed = new URL(val);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isValidTenderMoney(val: unknown): val is number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return false;
  if (val < 0 || val > TENDER_MONEY_MAX) return false;
  return parseMoney(val) !== null;
}

export function isValidTenderQuantity(val: unknown): val is number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return false;
  return parseQuantity(val) !== null;
}

function validateOptionalString(
  raw: unknown,
  field: string,
  maxLen: number
): { ok: true; value: string | undefined; cleared: boolean } | { ok: false; error: string; field: string } {
  if (raw === undefined) {
    return { ok: true, value: undefined, cleared: false };
  }
  if (raw === null) {
    return { ok: true, value: undefined, cleared: true };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: `Pole "${field}" musi być tekstem.`, field };
  }
  const trimmed = raw.trim();
  if (trimmed.length > maxLen) {
    return {
      ok: false,
      error: `Pole "${field}" przekracza maksymalny limit ${maxLen} znaków.`,
      field,
    };
  }
  if (!trimmed) {
    return { ok: true, value: undefined, cleared: true };
  }
  return { ok: true, value: trimmed, cleared: false };
}

function validateComponentsArray(
  rawComponents: unknown,
  bidderIndex: number,
  bidderIsOurs: boolean,
  bidderPrice: number | undefined,
  idFactory: () => string,
  validSubtypeIds: Set<string> | null,
  validContractorIds: Set<string> | null,
  contractorsById: Map<string, Contractor>
):
  | { ok: true; components: TenderPriceComponent[] | undefined }
  | { ok: false; error: string; field: string } {
  const fieldBase = `bidders[${bidderIndex}].components`;
  if (rawComponents === undefined || rawComponents === null) {
    return { ok: true, components: undefined };
  }
  if (!Array.isArray(rawComponents)) {
    return {
      ok: false,
      error: 'Lista składowych ceny (components) musi być tablicą.',
      field: fieldBase,
    };
  }
  if (rawComponents.length === 0) {
    return { ok: true, components: undefined };
  }
  if (!bidderIsOurs) {
    return {
      ok: false,
      error: 'Składowe ceny mogą być dodawane wyłącznie do naszej oferty (isOurs: true).',
      field: fieldBase,
    };
  }
  if (rawComponents.length > MAX_TENDER_COMPONENTS) {
    return {
      ok: false,
      error: `Oferta może zawierać maksymalnie ${MAX_TENDER_COMPONENTS} składowych ceny.`,
      field: fieldBase,
    };
  }

  const seenIds = new Set<string>();
  const normalized: TenderPriceComponent[] = [];
  let sumGrosze = 0;

  for (let j = 0; j < rawComponents.length; j++) {
    const rawComp = rawComponents[j];
    const compField = `${fieldBase}[${j}]`;
    if (!isPlainObject(rawComp) || hasForbiddenKeys(rawComp)) {
      return {
        ok: false,
        error: `Nieprawidłowa struktura składowej ceny na pozycji ${j + 1}.`,
        field: compField,
      };
    }

    for (const key of Object.keys(rawComp)) {
      if (!TENDER_COMPONENT_ALLOWED_KEYS.has(key)) {
        return {
          ok: false,
          error: `Nieznane pole "${key}" w składowej ceny.`,
          field: `${compField}.${key}`,
        };
      }
    }

    let compId: string;
    if (rawComp.id === undefined || rawComp.id === null) {
      compId = idFactory();
    } else if (typeof rawComp.id !== 'string' || !rawComp.id.trim()) {
      return {
        ok: false,
        error: `Nieprawidłowy identyfikator składowej ceny na pozycji ${j + 1}.`,
        field: `${compField}.id`,
      };
    } else {
      compId = rawComp.id.trim();
      if (compId.length > TENDER_STRING_LIMITS.componentId) {
        return {
          ok: false,
          error: `Identyfikator składowej ceny przekracza limit ${TENDER_STRING_LIMITS.componentId} znaków.`,
          field: `${compField}.id`,
        };
      }
    }
    if (seenIds.has(compId)) {
      return {
        ok: false,
        error: `Duplikat identyfikatora składowej ceny "${compId}".`,
        field: `${compField}.id`,
      };
    }
    seenIds.add(compId);

    if (typeof rawComp.name !== 'string' || !rawComp.name.trim()) {
      return {
        ok: false,
        error: `Składowa ceny na pozycji ${j + 1} musi posiadać nazwę.`,
        field: `${compField}.name`,
      };
    }
    const compName = rawComp.name.trim();
    if (compName.length > TENDER_STRING_LIMITS.componentName) {
      return {
        ok: false,
        error: `Nazwa składowej ceny może mieć maksymalnie ${TENDER_STRING_LIMITS.componentName} znaków.`,
        field: `${compField}.name`,
      };
    }

    if (!isValidTenderMoney(rawComp.amount)) {
      return {
        ok: false,
        error: `${MONEY_PRECISION_ERROR} (maks. ${TENDER_MONEY_MAX}).`,
        field: `${compField}.amount`,
      };
    }
    const amount = roundMoney(rawComp.amount);
    sumGrosze += Math.round(amount * 100);

    let kind: TenderPriceComponentKind = 'own';
    if (rawComp.kind !== undefined && rawComp.kind !== null) {
      if (
        typeof rawComp.kind !== 'string' ||
        !TENDER_PRICE_COMPONENT_KINDS.includes(rawComp.kind as TenderPriceComponentKind)
      ) {
        return {
          ok: false,
          error: 'Typ składowej ceny (kind) musi mieć wartość "own" lub "subcontract".',
          field: `${compField}.kind`,
        };
      }
      kind = rawComp.kind as TenderPriceComponentKind;
    }

    let subtypeId: string | undefined;
    if (rawComp.subtypeId !== undefined && rawComp.subtypeId !== null && rawComp.subtypeId !== '') {
      if (typeof rawComp.subtypeId !== 'string') {
        return {
          ok: false,
          error: 'Pole "subtypeId" składowej musi być tekstem.',
          field: `${compField}.subtypeId`,
        };
      }
      const trimmedSub = rawComp.subtypeId.trim();
      if (trimmedSub.length > TENDER_STRING_LIMITS.componentSubtypeId) {
        return {
          ok: false,
          error: `Identyfikator podrodzaju przekracza limit ${TENDER_STRING_LIMITS.componentSubtypeId} znaków.`,
          field: `${compField}.subtypeId`,
        };
      }
      if (trimmedSub) {
        if (validSubtypeIds && !validSubtypeIds.has(trimmedSub)) {
          return {
            ok: false,
            error: `Wybrany podrodzaj projektu "${trimmedSub}" nie istnieje w ustawieniach.`,
            field: `${compField}.subtypeId`,
          };
        }
        subtypeId = trimmedSub;
      }
    }

    let contractorId: string | undefined;
    if (rawComp.contractorId !== undefined && rawComp.contractorId !== null && rawComp.contractorId !== '') {
      if (typeof rawComp.contractorId !== 'string') {
        return {
          ok: false,
          error: 'Pole "contractorId" składowej musi być tekstem.',
          field: `${compField}.contractorId`,
        };
      }
      const trimmedContractorId = rawComp.contractorId.trim();
      if (trimmedContractorId.length > TENDER_STRING_LIMITS.componentContractorId) {
        return {
          ok: false,
          error: `Identyfikator kontrahenta przekracza limit ${TENDER_STRING_LIMITS.componentContractorId} znaków.`,
          field: `${compField}.contractorId`,
        };
      }
      if (trimmedContractorId) {
        if (validContractorIds && !validContractorIds.has(trimmedContractorId)) {
          return {
            ok: false,
            error: `Wybrany kontrahent "${trimmedContractorId}" nie istnieje w bazie.`,
            field: `${compField}.contractorId`,
          };
        }
        contractorId = trimmedContractorId;
      }
    }

    const compContractorNameRes = validateOptionalString(
      rawComp.contractorName,
      `${compField}.contractorName`,
      TENDER_STRING_LIMITS.componentContractorName
    );
    if (!compContractorNameRes.ok) {
      return compContractorNameRes;
    }

    const sourceScopeQuoteIdRes = validateOptionalString(
      rawComp.sourceScopeQuoteId,
      `${compField}.sourceScopeQuoteId`,
      TENDER_STRING_LIMITS.componentSourceScopeQuoteId
    );
    if (!sourceScopeQuoteIdRes.ok) {
      return sourceScopeQuoteIdRes;
    }

    const sourceOfferIdRes = validateOptionalString(
      rawComp.sourceOfferId,
      `${compField}.sourceOfferId`,
      TENDER_STRING_LIMITS.componentSourceOfferId
    );
    if (!sourceOfferIdRes.ok) {
      return sourceOfferIdRes;
    }

    const compNotesRes = validateOptionalString(
      rawComp.notes,
      `${compField}.notes`,
      TENDER_STRING_LIMITS.componentNotes
    );
    if (!compNotesRes.ok) {
      return compNotesRes;
    }

    const rawSourceScopeQuoteId = sourceScopeQuoteIdRes.value;
    const rawSourceOfferId = sourceOfferIdRes.value;
    if (kind !== 'subcontract' && (rawSourceScopeQuoteId || rawSourceOfferId)) {
      return {
        ok: false,
        error:
          'Powiązanie składowej z wyceną branżową (sourceScopeQuoteId/sourceOfferId) jest dozwolone wyłącznie dla składowej podwykonawstwa (kind: "subcontract").',
        field: compField,
      };
    }
    if ((rawSourceScopeQuoteId && !rawSourceOfferId) || (!rawSourceScopeQuoteId && rawSourceOfferId)) {
      return {
        ok: false,
        error:
          'Powiązanie składowej z ofertą branżową wymaga podania obu pól: sourceScopeQuoteId oraz sourceOfferId.',
        field: compField,
      };
    }

    const effectiveContractorId = kind === 'subcontract' ? contractorId : undefined;
    let effectiveContractorName =
      kind === 'subcontract' ? compContractorNameRes.value : undefined;
    if (kind === 'subcontract' && effectiveContractorId && !effectiveContractorName) {
      const dbContractorName = contractorsById.get(effectiveContractorId)?.name?.trim();
      if (dbContractorName) {
        effectiveContractorName = dbContractorName.slice(
          0,
          TENDER_STRING_LIMITS.componentContractorName
        );
      }
    }

    normalized.push({
      id: compId,
      name: compName,
      amount,
      ...(subtypeId ? { subtypeId } : {}),
      kind,
      ...(effectiveContractorId ? { contractorId: effectiveContractorId } : {}),
      ...(effectiveContractorName ? { contractorName: effectiveContractorName } : {}),
      ...(kind === 'subcontract' && rawSourceScopeQuoteId
        ? { sourceScopeQuoteId: rawSourceScopeQuoteId }
        : {}),
      ...(kind === 'subcontract' && rawSourceOfferId ? { sourceOfferId: rawSourceOfferId } : {}),
      ...(compNotesRes.value ? { notes: compNotesRes.value } : {}),
    });
  }

  if (bidderPrice === undefined || !Number.isFinite(bidderPrice)) {
    return {
      ok: false,
      error: 'Nasza oferta posiadająca składowe ceny musi mieć podaną łączną cenę.',
      field: `bidders[${bidderIndex}].price`,
    };
  }

  const bidderPriceGrosze = Math.round(bidderPrice * 100);
  if (Math.abs(sumGrosze - bidderPriceGrosze) > COMPONENT_SUM_TOLERANCE_GROSZE) {
    return {
      ok: false,
      error: 'Suma składowych ceny naszej oferty musi równać się cenie oferty (tolerancja 0,05 zł).',
      field: fieldBase,
    };
  }

  return { ok: true, components: normalized };
}

function validateBiddersArray(
  rawBidders: unknown,
  companies: Company[],
  idFactory: () => string,
  validSubtypeIds: Set<string> | null,
  validContractorIds: Set<string> | null,
  contractorsById: Map<string, Contractor>
): { ok: true; bidders: Bidder[] } | { ok: false; error: string; field: string } {
  if (!Array.isArray(rawBidders)) {
    return { ok: false, error: 'Lista oferentów (bidders) musi być tablicą.', field: 'bidders' };
  }
  if (rawBidders.length > MAX_BIDDERS_PER_TENDER) {
    return {
      ok: false,
      error: `Przetarg może zawierać maksymalnie ${MAX_BIDDERS_PER_TENDER} oferentów.`,
      field: 'bidders',
    };
  }

  const companyIds = new Set(
    (Array.isArray(companies) ? companies : []).filter((c) => c && c.id).map((c) => c.id)
  );
  const seenIds = new Set<string>();
  const normalized: Bidder[] = [];
  let ourCount = 0;

  for (let i = 0; i < rawBidders.length; i++) {
    const item = rawBidders[i];
    if (!isPlainObject(item) || hasForbiddenKeys(item)) {
      return {
        ok: false,
        error: `Nieprawidłowa struktura oferenta na pozycji ${i + 1}.`,
        field: 'bidders',
      };
    }

    for (const key of Object.keys(item)) {
      if (!BIDDER_ALLOWED_KEYS.has(key)) {
        return {
          ok: false,
          error: `Nieznane pole "${key}" w danych oferenta.`,
          field: `bidders[${i}].${key}`,
        };
      }
    }

    let bidderId: string;
    if (item.id === undefined || item.id === null) {
      bidderId = idFactory();
    } else if (typeof item.id !== 'string' || !item.id.trim()) {
      return {
        ok: false,
        error: `Nieprawidłowy identyfikator oferenta na pozycji ${i + 1}.`,
        field: `bidders[${i}].id`,
      };
    } else {
      bidderId = item.id.trim();
      if (bidderId.length > TENDER_STRING_LIMITS.bidderId) {
        return {
          ok: false,
          error: `Identyfikator oferenta przekracza limit ${TENDER_STRING_LIMITS.bidderId} znaków.`,
          field: `bidders[${i}].id`,
        };
      }
    }

    if (seenIds.has(bidderId)) {
      return {
        ok: false,
        error: `Duplikat identyfikatora oferenta "${bidderId}".`,
        field: `bidders[${i}].id`,
      };
    }
    seenIds.add(bidderId);

    if (typeof item.name !== 'string' || !item.name.trim()) {
      return {
        ok: false,
        error: `Oferent na pozycji ${i + 1} musi posiadać nazwę.`,
        field: `bidders[${i}].name`,
      };
    }
    const bidderName = item.name.trim();
    if (bidderName.length > TENDER_STRING_LIMITS.bidderName) {
      return {
        ok: false,
        error: `Nazwa oferenta przekracza limit ${TENDER_STRING_LIMITS.bidderName} znaków.`,
        field: `bidders[${i}].name`,
      };
    }

    let price: number | undefined;
    if (item.price !== undefined && item.price !== null) {
      if (!isValidTenderMoney(item.price)) {
        return {
          ok: false,
          error: `${MONEY_PRECISION_ERROR} (maks. ${TENDER_MONEY_MAX}).`,
          field: `bidders[${i}].price`,
        };
      }
      price = roundMoney(item.price);
    }

    let isOurs = false;
    if (item.isOurs !== undefined) {
      if (typeof item.isOurs !== 'boolean') {
        return {
          ok: false,
          error: 'Pole "isOurs" oferenta musi być wartością logiczną.',
          field: `bidders[${i}].isOurs`,
        };
      }
      isOurs = item.isOurs;
    }

    if (isOurs) {
      ourCount += 1;
      if (ourCount > 1) {
        return {
          ok: false,
          error: 'Przetarg może zawierać maksymalnie jednego naszego oferenta (isOurs: true).',
          field: 'bidders',
        };
      }
    }

    let companyId: string | undefined;
    if (item.companyId !== undefined && item.companyId !== null && item.companyId !== '') {
      if (typeof item.companyId !== 'string') {
        return {
          ok: false,
          error: 'Pole "companyId" oferenta musi być identyfikatorem tekstowym.',
          field: `bidders[${i}].companyId`,
        };
      }
      const trimmedCompanyId = item.companyId.trim();
      if (trimmedCompanyId) {
        if (!isOurs) {
          return {
            ok: false,
            error: 'Pole "companyId" oferenta jest dozwolone wyłącznie dla naszej oferty (isOurs: true).',
            field: `bidders[${i}].companyId`,
          };
        }
        if (!companyIds.has(trimmedCompanyId)) {
          return {
            ok: false,
            error: `Wybrana firma oferenta "${trimmedCompanyId}" nie istnieje.`,
            field: `bidders[${i}].companyId`,
          };
        }
        companyId = trimmedCompanyId;
      }
    }

    let isDisqualified: boolean | undefined;
    if (item.isDisqualified !== undefined) {
      if (typeof item.isDisqualified !== 'boolean') {
        return {
          ok: false,
          error: 'Pole "isDisqualified" oferenta musi być wartością logiczną.',
          field: `bidders[${i}].isDisqualified`,
        };
      }
      if (item.isDisqualified) {
        isDisqualified = true;
      }
    }

    const notesRes = validateOptionalString(
      item.notes,
      `bidders[${i}].notes`,
      TENDER_STRING_LIMITS.bidderNotes
    );
    if (!notesRes.ok) {
      return notesRes;
    }

    const componentsRes = validateComponentsArray(
      item.components,
      i,
      isOurs,
      price,
      idFactory,
      validSubtypeIds,
      validContractorIds,
      contractorsById
    );
    if (!componentsRes.ok) {
      return componentsRes;
    }

    const bidder: Bidder = {
      id: bidderId,
      name: bidderName,
      isOurs,
      ...(price !== undefined ? { price } : {}),
      ...(companyId ? { companyId } : {}),
      ...(isDisqualified ? { isDisqualified: true } : {}),
      ...(notesRes.value ? { notes: notesRes.value } : {}),
      ...(componentsRes.components ? { components: componentsRes.components } : {}),
    };
    normalized.push(bidder);
  }

  return { ok: true, bidders: normalized };
}

function validateScopeQuotesArray(
  rawScopeQuotes: unknown,
  idFactory: () => string,
  validSubtypeIds: Set<string> | null,
  validContractorIds: Set<string> | null,
  contractorsById: Map<string, Contractor>
):
  | { ok: true; scopeQuotes: TenderScopeQuote[] | undefined }
  | { ok: false; error: string; field: string } {
  if (rawScopeQuotes === undefined || rawScopeQuotes === null) {
    return { ok: true, scopeQuotes: undefined };
  }
  if (!Array.isArray(rawScopeQuotes)) {
    return {
      ok: false,
      error: 'Lista wycen branżowych (scopeQuotes) musi być tablicą.',
      field: 'scopeQuotes',
    };
  }
  if (rawScopeQuotes.length === 0) {
    return { ok: true, scopeQuotes: undefined };
  }
  if (rawScopeQuotes.length > MAX_SCOPE_QUOTES) {
    return {
      ok: false,
      error: `Przetarg może zawierać maksymalnie ${MAX_SCOPE_QUOTES} wycen branżowych.`,
      field: 'scopeQuotes',
    };
  }

  const seenQuoteIds = new Set<string>();
  const normalizedQuotes: TenderScopeQuote[] = [];

  for (let i = 0; i < rawScopeQuotes.length; i++) {
    const rawQuote = rawScopeQuotes[i];
    const quoteField = `scopeQuotes[${i}]`;
    if (!isPlainObject(rawQuote) || hasForbiddenKeys(rawQuote)) {
      return {
        ok: false,
        error: `Nieprawidłowa struktura wyceny branżowej na pozycji ${i + 1}.`,
        field: quoteField,
      };
    }

    for (const key of Object.keys(rawQuote)) {
      if (!SCOPE_QUOTE_ALLOWED_KEYS.has(key)) {
        return {
          ok: false,
          error: `Nieznane pole "${key}" w wycenie branżowej.`,
          field: `${quoteField}.${key}`,
        };
      }
    }

    let quoteId: string;
    if (rawQuote.id === undefined || rawQuote.id === null) {
      quoteId = idFactory();
    } else if (typeof rawQuote.id !== 'string' || !rawQuote.id.trim()) {
      return {
        ok: false,
        error: `Nieprawidłowy identyfikator wyceny branżowej na pozycji ${i + 1}.`,
        field: `${quoteField}.id`,
      };
    } else {
      quoteId = rawQuote.id.trim();
      if (quoteId.length > TENDER_STRING_LIMITS.scopeQuoteId) {
        return {
          ok: false,
          error: `Identyfikator wyceny branżowej przekracza limit ${TENDER_STRING_LIMITS.scopeQuoteId} znaków.`,
          field: `${quoteField}.id`,
        };
      }
    }
    if (seenQuoteIds.has(quoteId)) {
      return {
        ok: false,
        error: `Duplikat identyfikatora wyceny branżowej "${quoteId}".`,
        field: `${quoteField}.id`,
      };
    }
    seenQuoteIds.add(quoteId);

    if (typeof rawQuote.name !== 'string' || !rawQuote.name.trim()) {
      return {
        ok: false,
        error: `Wycena branżowa na pozycji ${i + 1} musi posiadać nazwę.`,
        field: `${quoteField}.name`,
      };
    }
    const quoteName = rawQuote.name.trim();
    if (quoteName.length > TENDER_STRING_LIMITS.scopeQuoteName) {
      return {
        ok: false,
        error: `Nazwa wyceny branżowej może mieć maksymalnie ${TENDER_STRING_LIMITS.scopeQuoteName} znaków.`,
        field: `${quoteField}.name`,
      };
    }

    let subtypeId: string | undefined;
    if (rawQuote.subtypeId !== undefined && rawQuote.subtypeId !== null && rawQuote.subtypeId !== '') {
      if (typeof rawQuote.subtypeId !== 'string') {
        return {
          ok: false,
          error: 'Pole "subtypeId" wyceny branżowej musi być tekstem.',
          field: `${quoteField}.subtypeId`,
        };
      }
      const trimmedSub = rawQuote.subtypeId.trim();
      if (trimmedSub.length > TENDER_STRING_LIMITS.scopeQuoteSubtypeId) {
        return {
          ok: false,
          error: `Identyfikator podrodzaju przekracza limit ${TENDER_STRING_LIMITS.scopeQuoteSubtypeId} znaków.`,
          field: `${quoteField}.subtypeId`,
        };
      }
      if (trimmedSub) {
        if (validSubtypeIds && !validSubtypeIds.has(trimmedSub)) {
          return {
            ok: false,
            error: `Wybrany podrodzaj projektu "${trimmedSub}" nie istnieje w ustawieniach.`,
            field: `${quoteField}.subtypeId`,
          };
        }
        subtypeId = trimmedSub;
      }
    }

    if (!isValidTenderMoney(rawQuote.proposedPrice)) {
      return {
        ok: false,
        error: `${MONEY_PRECISION_ERROR} (maks. ${TENDER_MONEY_MAX}).`,
        field: `${quoteField}.proposedPrice`,
      };
    }
    const proposedPrice = roundMoney(rawQuote.proposedPrice);

    const quoteNotesRes = validateOptionalString(
      rawQuote.notes,
      `${quoteField}.notes`,
      TENDER_STRING_LIMITS.scopeQuoteNotes
    );
    if (!quoteNotesRes.ok) {
      return quoteNotesRes;
    }

    const rawOffers = rawQuote.offers ?? [];
    if (!Array.isArray(rawOffers)) {
      return {
        ok: false,
        error: 'Lista ofert podwykonawców (offers) musi być tablicą.',
        field: `${quoteField}.offers`,
      };
    }
    if (rawOffers.length > MAX_OFFERS_PER_SCOPE_QUOTE) {
      return {
        ok: false,
        error: `Wycena branżowa może zawierać maksymalnie ${MAX_OFFERS_PER_SCOPE_QUOTE} ofert podwykonawców.`,
        field: `${quoteField}.offers`,
      };
    }

    const seenOfferIds = new Set<string>();
    const normalizedOffers: TenderSubcontractorOffer[] = [];

    for (let j = 0; j < rawOffers.length; j++) {
      const rawOffer = rawOffers[j];
      const offerField = `${quoteField}.offers[${j}]`;
      if (!isPlainObject(rawOffer) || hasForbiddenKeys(rawOffer)) {
        return {
          ok: false,
          error: `Nieprawidłowa struktura oferty podwykonawcy na pozycji ${j + 1}.`,
          field: offerField,
        };
      }

      for (const key of Object.keys(rawOffer)) {
        if (!SCOPE_OFFER_ALLOWED_KEYS.has(key)) {
          return {
            ok: false,
            error: `Nieznane pole "${key}" w ofercie podwykonawcy.`,
            field: `${offerField}.${key}`,
          };
        }
      }

      let offerId: string;
      if (rawOffer.id === undefined || rawOffer.id === null) {
        offerId = idFactory();
      } else if (typeof rawOffer.id !== 'string' || !rawOffer.id.trim()) {
        return {
          ok: false,
          error: `Nieprawidłowy identyfikator oferty podwykonawcy na pozycji ${j + 1}.`,
          field: `${offerField}.id`,
        };
      } else {
        offerId = rawOffer.id.trim();
        if (offerId.length > TENDER_STRING_LIMITS.scopeOfferId) {
          return {
            ok: false,
            error: `Identyfikator oferty podwykonawcy przekracza limit ${TENDER_STRING_LIMITS.scopeOfferId} znaków.`,
            field: `${offerField}.id`,
          };
        }
      }
      if (seenOfferIds.has(offerId)) {
        return {
          ok: false,
          error: `Duplikat identyfikatora oferty podwykonawcy "${offerId}".`,
          field: `${offerField}.id`,
        };
      }
      seenOfferIds.add(offerId);

      let contractorId: string | undefined;
      if (rawOffer.contractorId !== undefined && rawOffer.contractorId !== null && rawOffer.contractorId !== '') {
        if (typeof rawOffer.contractorId !== 'string') {
          return {
            ok: false,
            error: 'Pole "contractorId" oferty musi być tekstem.',
            field: `${offerField}.contractorId`,
          };
        }
        const trimmedContractorId = rawOffer.contractorId.trim();
        if (trimmedContractorId.length > TENDER_STRING_LIMITS.scopeOfferContractorId) {
          return {
            ok: false,
            error: `Identyfikator kontrahenta przekracza limit ${TENDER_STRING_LIMITS.scopeOfferContractorId} znaków.`,
            field: `${offerField}.contractorId`,
          };
        }
        if (trimmedContractorId) {
          if (validContractorIds && !validContractorIds.has(trimmedContractorId)) {
            return {
              ok: false,
              error: `Wybrany kontrahent "${trimmedContractorId}" nie istnieje w bazie.`,
              field: `${offerField}.contractorId`,
            };
          }
          contractorId = trimmedContractorId;
        }
      }

      const contractorNameRes = validateOptionalString(
        rawOffer.contractorName,
        `${offerField}.contractorName`,
        TENDER_STRING_LIMITS.scopeOfferContractorName
      );
      if (!contractorNameRes.ok) {
        return contractorNameRes;
      }
      let contractorName = contractorNameRes.value;
      if (!contractorName && contractorId) {
        const dbContractorName = contractorsById.get(contractorId)?.name?.trim();
        if (dbContractorName) {
          contractorName = dbContractorName.slice(0, TENDER_STRING_LIMITS.scopeOfferContractorName);
        }
      }
      if (!contractorId && !contractorName) {
        return {
          ok: false,
          error: 'Oferta podwykonawcy wymaga wskazania kontrahenta (contractorId) lub jego nazwy (contractorName).',
          field: `${offerField}.contractorName`,
        };
      }

      if (!isValidTenderMoney(rawOffer.amount)) {
        return {
          ok: false,
          error: `${MONEY_PRECISION_ERROR} (maks. ${TENDER_MONEY_MAX}).`,
          field: `${offerField}.amount`,
        };
      }
      const amount = roundMoney(rawOffer.amount);

      let basis: TenderPriceBasis | undefined;
      if (rawOffer.basis !== undefined && rawOffer.basis !== null && rawOffer.basis !== '') {
        if (
          typeof rawOffer.basis !== 'string' ||
          !TENDER_PRICE_BASES.includes(rawOffer.basis as TenderPriceBasis)
        ) {
          return {
            ok: false,
            error: 'Nieprawidłowa podstawa ceny oferty podwykonawcy (basis: net lub gross).',
            field: `${offerField}.basis`,
          };
        }
        basis = rawOffer.basis as TenderPriceBasis;
      }

      let validUntil: string | undefined;
      if (rawOffer.validUntil !== undefined && rawOffer.validUntil !== null && rawOffer.validUntil !== '') {
        if (!isValidIsoDate(rawOffer.validUntil)) {
          return {
            ok: false,
            error: 'Nieprawidłowy format daty ważności oferty (oczekiwano RRRR-MM-DD).',
            field: `${offerField}.validUntil`,
          };
        }
        validUntil = rawOffer.validUntil.trim();
      }

      const offerNotesRes = validateOptionalString(
        rawOffer.notes,
        `${offerField}.notes`,
        TENDER_STRING_LIMITS.scopeOfferNotes
      );
      if (!offerNotesRes.ok) {
        return offerNotesRes;
      }

      normalizedOffers.push({
        id: offerId,
        ...(contractorId ? { contractorId } : {}),
        ...(contractorName ? { contractorName } : {}),
        amount,
        ...(basis ? { basis } : {}),
        ...(validUntil ? { validUntil } : {}),
        ...(offerNotesRes.value ? { notes: offerNotesRes.value } : {}),
      });
    }

    let selectedOfferId: string | undefined;
    if (
      rawQuote.selectedOfferId !== undefined &&
      rawQuote.selectedOfferId !== null &&
      rawQuote.selectedOfferId !== ''
    ) {
      if (typeof rawQuote.selectedOfferId !== 'string') {
        return {
          ok: false,
          error: 'Pole "selectedOfferId" musi być identyfikatorem tekstowym.',
          field: `${quoteField}.selectedOfferId`,
        };
      }
      const trimmedSelected = rawQuote.selectedOfferId.trim();
      if (trimmedSelected) {
        if (!seenOfferIds.has(trimmedSelected)) {
          return {
            ok: false,
            error: `Wybrana oferta "${trimmedSelected}" nie należy do wyceny branżowej "${quoteName}".`,
            field: `${quoteField}.selectedOfferId`,
          };
        }
        selectedOfferId = trimmedSelected;
      }
    }

    normalizedQuotes.push({
      id: quoteId,
      name: quoteName,
      ...(subtypeId ? { subtypeId } : {}),
      proposedPrice,
      ...(quoteNotesRes.value ? { notes: quoteNotesRes.value } : {}),
      offers: normalizedOffers,
      ...(selectedOfferId ? { selectedOfferId } : {}),
    });
  }

  return { ok: true, scopeQuotes: normalizedQuotes };
}

export interface ValidateTenderWriteOptions {
  mode: 'create' | 'update';
  existingTender?: Tender;
  companies?: Company[];
  clients?: Client[];
  contractors?: Contractor[];
  projectTypes?: ProjectTypeOption[];
  callerId: string;
  nowIso?: string;
  idFactory?: () => string;
}

export function validateTenderWritePayload(
  rawInput: unknown,
  options: ValidateTenderWriteOptions
): TenderValidationResult {
  if (!isPlainObject(rawInput) || hasForbiddenKeys(rawInput)) {
    return {
      ok: false,
      error: 'Nieprawidłowy format danych przetargu.',
    };
  }

  const allowedKeys = options.mode === 'create' ? TENDER_WRITABLE_KEYS : TENDER_PATCH_ALLOWED_KEYS;
  for (const key of Object.keys(rawInput)) {
    if (!allowedKeys.has(key)) {
      return {
        ok: false,
        error: `Nieznane pole "${key}" w danych przetargu.`,
        field: key,
      };
    }
  }

  const idFactory = options.idFactory ?? (() => globalThis.crypto.randomUUID());
  const nowIso = options.nowIso ?? new Date().toISOString();
  const companies = Array.isArray(options.companies) ? options.companies : [];
  const clients = Array.isArray(options.clients) ? options.clients : [];
  const existing = options.existingTender;

  if (options.mode === 'update' && !existing) {
    return { ok: false, error: 'Brak istniejącego przetargu do aktualizacji.' };
  }

  // name
  let name: string;
  if (rawInput.name !== undefined || options.mode === 'create') {
    if (typeof rawInput.name !== 'string' || !rawInput.name.trim()) {
      return { ok: false, error: 'Wymagana nazwa przetargu.', field: 'name' };
    }
    const trimmed = rawInput.name.trim();
    if (trimmed.length > TENDER_STRING_LIMITS.name) {
      return {
        ok: false,
        error: `Nazwa przetargu może mieć maksymalnie ${TENDER_STRING_LIMITS.name} znaków.`,
        field: 'name',
      };
    }
    name = trimmed;
  } else {
    name = existing!.name;
  }

  // clientId + contractingAuthority
  let clientId: string | undefined;
  let contractingAuthority: string;
  const hasExplicitClientId = Object.prototype.hasOwnProperty.call(rawInput, 'clientId');
  const hasExplicitAuthority = Object.prototype.hasOwnProperty.call(rawInput, 'contractingAuthority');

  if (hasExplicitClientId) {
    if (typeof rawInput.clientId !== 'string' || !rawInput.clientId.trim()) {
      return {
        ok: false,
        error: 'Wymagany zamawiający przetargu (clientId).',
        field: 'clientId',
      };
    }
    const trimmedCid = rawInput.clientId.trim();
    const matchedClient = clients.find((c) => c && c.id === trimmedCid);
    if (!matchedClient) {
      return {
        ok: false,
        error: 'Wybrany zamawiający nie istnieje w bazie.',
        field: 'clientId',
      };
    }
    if (matchedClient.kind !== 'public') {
      return {
        ok: false,
        error: 'Przetarg może wskazywać wyłącznie zamawiającego publicznego.',
        field: 'clientId',
      };
    }
    clientId = matchedClient.id;
    contractingAuthority = matchedClient.name;
  } else if (hasExplicitAuthority || options.mode === 'create') {
    if (typeof rawInput.contractingAuthority !== 'string' || !rawInput.contractingAuthority.trim()) {
      return {
        ok: false,
        error: 'Wymagana nazwa zamawiającego (contractingAuthority).',
        field: 'contractingAuthority',
      };
    }
    const trimmed = rawInput.contractingAuthority.trim();
    if (trimmed.length > TENDER_STRING_LIMITS.contractingAuthority) {
      return {
        ok: false,
        error: `Nazwa zamawiającego może mieć maksymalnie ${TENDER_STRING_LIMITS.contractingAuthority} znaków.`,
        field: 'contractingAuthority',
      };
    }
    const key = normalizeClientUniqueKey(trimmed);
    const matchedClient = clients.find((c) => c && normalizeClientUniqueKey(c.name) === key);
    if (matchedClient) {
      if (matchedClient.kind !== 'public') {
        return {
          ok: false,
          error: 'Przetarg może wskazywać wyłącznie zamawiającego publicznego.',
          field: 'clientId',
        };
      }
      clientId = matchedClient.id;
      contractingAuthority = matchedClient.name;
    } else {
      contractingAuthority = trimmed;
    }
  } else {
    clientId = existing?.clientId;
    contractingAuthority = existing!.contractingAuthority;
  }

  // optional string fields
  const refRes = validateOptionalString(
    rawInput.referenceNumber,
    'referenceNumber',
    TENDER_STRING_LIMITS.referenceNumber
  );
  if (!refRes.ok) return refRes;
  const referenceNumber =
    rawInput.referenceNumber !== undefined ? refRes.value : existing?.referenceNumber;

  const descRes = validateOptionalString(
    rawInput.description,
    'description',
    TENDER_STRING_LIMITS.description
  );
  if (!descRes.ok) return descRes;
  const description = rawInput.description !== undefined ? descRes.value : existing?.description;

  const urlRes = validateOptionalString(rawInput.url, 'url', TENDER_STRING_LIMITS.url);
  if (!urlRes.ok) return urlRes;
  let url: string | undefined;
  if (rawInput.url !== undefined) {
    if (urlRes.value !== undefined && !isValidHttpUrl(urlRes.value)) {
      return {
        ok: false,
        error: 'Adres URL przetargu musi zaczynać się od http:// lub https://.',
        field: 'url',
      };
    }
    url = urlRes.value;
  } else {
    url = existing?.url;
  }

  const notesRes = validateOptionalString(rawInput.notes, 'notes', TENDER_STRING_LIMITS.notes);
  if (!notesRes.ok) return notesRes;
  const notes = rawInput.notes !== undefined ? notesRes.value : existing?.notes;

  const unitRes = validateOptionalString(
    rawInput.scopeUnit,
    'scopeUnit',
    TENDER_STRING_LIMITS.scopeUnit
  );
  if (!unitRes.ok) return unitRes;
  const scopeUnit = rawInput.scopeUnit !== undefined ? unitRes.value : existing?.scopeUnit;

  // dates
  let announcementDate: string | undefined;
  if (rawInput.announcementDate !== undefined) {
    if (rawInput.announcementDate === null || rawInput.announcementDate === '') {
      announcementDate = undefined;
    } else if (!isValidIsoDate(rawInput.announcementDate)) {
      return {
        ok: false,
        error: 'Nieprawidłowy format daty ogłoszenia (oczekiwano RRRR-MM-DD).',
        field: 'announcementDate',
      };
    } else {
      announcementDate = rawInput.announcementDate.trim();
    }
  } else {
    announcementDate = existing?.announcementDate;
  }

  let submissionDeadline: string | undefined;
  if (rawInput.submissionDeadline !== undefined) {
    if (rawInput.submissionDeadline === null || rawInput.submissionDeadline === '') {
      submissionDeadline = undefined;
    } else if (!isValidIsoDate(rawInput.submissionDeadline)) {
      return {
        ok: false,
        error: 'Nieprawidłowy format terminu składania ofert (oczekiwano RRRR-MM-DD).',
        field: 'submissionDeadline',
      };
    } else {
      submissionDeadline = rawInput.submissionDeadline.trim();
    }
  } else {
    submissionDeadline = existing?.submissionDeadline;
  }

  let resolutionDate: string;
  if (rawInput.resolutionDate !== undefined || options.mode === 'create') {
    if (!isValidIsoDate(rawInput.resolutionDate)) {
      return {
        ok: false,
        error: 'Wymagana prawidłowa data rozstrzygnięcia (resolutionDate w formacie RRRR-MM-DD).',
        field: 'resolutionDate',
      };
    }
    resolutionDate = rawInput.resolutionDate.trim();
  } else {
    resolutionDate = existing!.resolutionDate;
  }

  let executionDate: string | undefined;
  if (rawInput.executionDate !== undefined) {
    if (rawInput.executionDate === null || rawInput.executionDate === '') {
      executionDate = undefined;
    } else if (!isValidIsoDate(rawInput.executionDate)) {
      return {
        ok: false,
        error: 'Nieprawidłowy format planowanego terminu wykonania (executionDate w formacie RRRR-MM-DD).',
        field: 'executionDate',
      };
    } else {
      executionDate = rawInput.executionDate.trim();
    }
  } else {
    executionDate = existing?.executionDate;
  }

  // status, participation, companyId & priceBasis
  let status: TenderStatus;
  if (rawInput.status !== undefined) {
    if (typeof rawInput.status !== 'string' || !TENDER_STATUSES.includes(rawInput.status as TenderStatus)) {
      return {
        ok: false,
        error: 'Nieprawidłowy status przetargu (dozwolone: announced, resolved, cancelled).',
        field: 'status',
      };
    }
    status = rawInput.status as TenderStatus;
  } else {
    status = options.mode === 'create' ? 'announced' : existing!.status;
  }

  let participation: TenderParticipation;
  if (Object.prototype.hasOwnProperty.call(rawInput, 'participation') && rawInput.participation !== undefined) {
    if (
      typeof rawInput.participation !== 'string' ||
      !TENDER_PARTICIPATIONS.includes(rawInput.participation as TenderParticipation)
    ) {
      return {
        ok: false,
        error: 'Nieprawidłowy tryb udziału w przetargu (dozwolone: bidding, watching).',
        field: 'participation',
      };
    }
    participation = rawInput.participation as TenderParticipation;
  } else {
    participation =
      options.mode === 'create'
        ? 'bidding'
        : existing!.participation === 'watching'
          ? 'watching'
          : 'bidding';
  }

  let companyId: string | undefined;
  let companyIdExplicitlyCleared = false;
  if (Object.prototype.hasOwnProperty.call(rawInput, 'companyId') && rawInput.companyId !== undefined) {
    if (rawInput.companyId === null || rawInput.companyId === '') {
      companyId = undefined;
      companyIdExplicitlyCleared = true;
    } else if (typeof rawInput.companyId !== 'string') {
      return {
        ok: false,
        error: 'Pole "companyId" przetargu musi być identyfikatorem tekstowym.',
        field: 'companyId',
      };
    } else {
      const trimmedCompanyId = rawInput.companyId.trim();
      if (!trimmedCompanyId) {
        companyId = undefined;
        companyIdExplicitlyCleared = true;
      } else {
        const companyExists = companies.some((c) => c && c.id === trimmedCompanyId);
        if (!companyExists) {
          return {
            ok: false,
            error: `Wybrana firma "${trimmedCompanyId}" nie istnieje.`,
            field: 'companyId',
          };
        }
        companyId = trimmedCompanyId;
      }
    }
  } else if (options.mode === 'update') {
    companyId = existing?.companyId;
  }

  let priceBasis: TenderPriceBasis;
  if (rawInput.priceBasis !== undefined) {
    if (
      typeof rawInput.priceBasis !== 'string' ||
      !TENDER_PRICE_BASES.includes(rawInput.priceBasis as TenderPriceBasis)
    ) {
      return {
        ok: false,
        error: 'Nieprawidłowa podstawa cen (priceBasis: net lub gross).',
        field: 'priceBasis',
      };
    }
    priceBasis = rawInput.priceBasis as TenderPriceBasis;
  } else {
    priceBasis = options.mode === 'create' ? 'gross' : existing!.priceBasis;
  }

  // numeric fields
  let authorityBudget: number | undefined;
  if (rawInput.authorityBudget !== undefined) {
    if (rawInput.authorityBudget === null) {
      authorityBudget = undefined;
    } else if (!isValidTenderMoney(rawInput.authorityBudget)) {
      return {
        ok: false,
        error: `${MONEY_PRECISION_ERROR} (maks. ${TENDER_MONEY_MAX}).`,
        field: 'authorityBudget',
      };
    } else {
      authorityBudget = roundMoney(rawInput.authorityBudget);
    }
  } else {
    authorityBudget = existing?.authorityBudget;
  }

  let scopeQuantity: number | undefined;
  if (rawInput.scopeQuantity !== undefined) {
    if (rawInput.scopeQuantity === null) {
      scopeQuantity = undefined;
    } else if (!isValidTenderQuantity(rawInput.scopeQuantity)) {
      return {
        ok: false,
        error: QUANTITY_PRECISION_ERROR,
        field: 'scopeQuantity',
      };
    } else {
      scopeQuantity = parseQuantity(rawInput.scopeQuantity)!;
    }
  } else {
    scopeQuantity = existing?.scopeQuantity;
  }

  // bidders
  let validSubtypeIds: Set<string> | null = null;
  if (Array.isArray(options.projectTypes)) {
    validSubtypeIds = new Set<string>();
    for (const pt of normalizeProjectTypes(options.projectTypes)) {
      for (const st of pt.subtypes || []) {
        if (st && st.id) validSubtypeIds.add(st.id);
      }
    }
  }

  const contractorsById = new Map<string, Contractor>();
  for (const ctr of Array.isArray(options.contractors) ? options.contractors : []) {
    if (ctr && typeof ctr.id === 'string' && ctr.id.trim()) {
      contractorsById.set(ctr.id.trim(), ctr);
    }
  }
  const validContractorIds = Array.isArray(options.contractors)
    ? new Set(contractorsById.keys())
    : null;

  let bidders: Bidder[];
  if (rawInput.bidders !== undefined) {
    const biddersRes = validateBiddersArray(
      rawInput.bidders,
      companies,
      idFactory,
      validSubtypeIds,
      validContractorIds,
      contractorsById
    );
    if (!biddersRes.ok) {
      return biddersRes;
    }
    bidders = biddersRes.bidders;
  } else {
    bidders =
      options.mode === 'create'
        ? []
        : existing!.bidders.map((b) => ({
            ...b,
            ...(Array.isArray(b.components)
              ? { components: b.components.map((c) => ({ ...c })) }
              : {}),
          }));
  }

  if (companyIdExplicitlyCleared && rawInput.bidders === undefined) {
    for (const bidder of bidders) {
      if (bidder.isOurs && 'companyId' in bidder) {
        delete bidder.companyId;
      }
    }
  }

  let scopeQuotes: TenderScopeQuote[] | undefined;
  if (rawInput.scopeQuotes !== undefined) {
    const scopeQuotesRes = validateScopeQuotesArray(
      rawInput.scopeQuotes,
      idFactory,
      validSubtypeIds,
      validContractorIds,
      contractorsById
    );
    if (!scopeQuotesRes.ok) {
      return scopeQuotesRes;
    }
    scopeQuotes = scopeQuotesRes.scopeQuotes;
  } else if (options.mode === 'update' && Array.isArray(existing?.scopeQuotes)) {
    scopeQuotes = existing!.scopeQuotes.map((sq) => ({
      ...sq,
      offers: Array.isArray(sq.offers) ? sq.offers.map((o) => ({ ...o })) : [],
    }));
  }

  // Walidacja krzyżowa oraz automatyczne czyszczenie wygasłych powiązań components <-> scopeQuotes
  const existingLinkedByCompId = new Map<string, { quoteId: string; offerId: string }>();
  if (options.mode === 'update' && existing && Array.isArray(existing.bidders)) {
    for (const eb of existing.bidders) {
      if (!eb || !eb.isOurs || !Array.isArray(eb.components)) continue;
      for (const ec of eb.components) {
        if (ec && ec.id && ec.sourceScopeQuoteId && ec.sourceOfferId) {
          existingLinkedByCompId.set(ec.id, {
            quoteId: ec.sourceScopeQuoteId,
            offerId: ec.sourceOfferId,
          });
        }
      }
    }
  }

  const scopeQuoteById = new Map<string, TenderScopeQuote>();
  for (const sq of scopeQuotes || []) {
    scopeQuoteById.set(sq.id, sq);
  }
  const seenLinkedOfferPairs = new Set<string>();

  for (let bIdx = 0; bIdx < bidders.length; bIdx++) {
    const bidder = bidders[bIdx];
    if (!bidder.isOurs || !Array.isArray(bidder.components)) continue;

    for (let cIdx = 0; cIdx < bidder.components.length; cIdx++) {
      const comp = bidder.components[cIdx];
      if (!comp.sourceScopeQuoteId && !comp.sourceOfferId) continue;

      const compField = `bidders[${bIdx}].components[${cIdx}]`;
      if (comp.kind !== 'subcontract') {
        return {
          ok: false,
          error:
            'Powiązanie składowej z wyceną branżową (sourceScopeQuoteId/sourceOfferId) jest dozwolone wyłącznie dla składowej podwykonawstwa (kind: "subcontract").',
          field: compField,
        };
      }
      if (!comp.sourceScopeQuoteId || !comp.sourceOfferId) {
        return {
          ok: false,
          error:
            'Powiązanie składowej z ofertą branżową wymaga podania obu pól: sourceScopeQuoteId oraz sourceOfferId.',
          field: compField,
        };
      }

      const matchedQuote = scopeQuoteById.get(comp.sourceScopeQuoteId);
      const matchedOffer = matchedQuote
        ? matchedQuote.offers.find((o) => o.id === comp.sourceOfferId)
        : undefined;
      const isSelectedMatch = Boolean(
        matchedQuote && matchedOffer && matchedQuote.selectedOfferId === matchedOffer.id
      );

      const prevLink = existingLinkedByCompId.get(comp.id);
      const wasPreviouslyLinked = Boolean(
        prevLink &&
          prevLink.quoteId === comp.sourceScopeQuoteId &&
          prevLink.offerId === comp.sourceOfferId
      );

      if (!isSelectedMatch) {
        if (wasPreviouslyLinked) {
          // Powiązana oferta przestała być wybraną lub została usunięta -> wyczyść powiązanie i zostaw składową
          delete comp.sourceScopeQuoteId;
          delete comp.sourceOfferId;
          continue;
        }
        if (!matchedQuote) {
          return {
            ok: false,
            error: `Wskazana wycena branżowa "${comp.sourceScopeQuoteId}" nie istnieje w tym przetargu.`,
            field: `${compField}.sourceScopeQuoteId`,
          };
        }
        if (!matchedOffer) {
          return {
            ok: false,
            error: `Wskazana oferta "${comp.sourceOfferId}" nie należy do wyceny "${matchedQuote.name}".`,
            field: `${compField}.sourceOfferId`,
          };
        }
        return {
          ok: false,
          error: `Składowa może być powiązana wyłącznie z wybraną ofertą wyceny branżowej "${matchedQuote.name}".`,
          field: `${compField}.sourceOfferId`,
        };
      }

      const pairKey = `${matchedQuote!.id}::${matchedOffer!.id}`;
      if (seenLinkedOfferPairs.has(pairKey)) {
        return {
          ok: false,
          error: `Wybrana oferta "${matchedOffer!.id}" w wycenie "${matchedQuote!.name}" może być powiązana z co najwyżej jedną składową oferty.`,
          field: `${compField}.sourceOfferId`,
        };
      }
      seenLinkedOfferPairs.add(pairKey);

      const hasContractorName =
        Boolean(comp.contractorName && comp.contractorName.trim()) ||
        Boolean(comp.contractorId && !validContractorIds);
      if (!hasContractorName) {
        return {
          ok: false,
          error:
            'Składowa ceny powiązana z wyceną branżową musi posiadać niepustą nazwę kontrahenta (contractorId z bazy lub contractorName).',
          field: `${compField}.contractorName`,
        };
      }
    }
  }

  // winnerBidderId
  let winnerBidderId: string | undefined;
  const hasExplicitWinner = Object.prototype.hasOwnProperty.call(rawInput, 'winnerBidderId');
  if (hasExplicitWinner) {
    if (rawInput.winnerBidderId === null || rawInput.winnerBidderId === '') {
      winnerBidderId = undefined;
    } else if (typeof rawInput.winnerBidderId !== 'string') {
      return {
        ok: false,
        error: 'Pole "winnerBidderId" musi być identyfikatorem tekstowym.',
        field: 'winnerBidderId',
      };
    } else {
      const trimmedWinner = rawInput.winnerBidderId.trim();
      winnerBidderId = trimmedWinner || undefined;
    }
  } else if (options.mode === 'update') {
    winnerBidderId = status === 'resolved' ? existing?.winnerBidderId : undefined;
  }

  if (winnerBidderId !== undefined) {
    if (status !== 'resolved') {
      return {
        ok: false,
        error: 'Pole "winnerBidderId" jest dozwolone wyłącznie przy statusie "resolved".',
        field: 'winnerBidderId',
      };
    }
    const matchedWinner = bidders.find((b) => b.id === winnerBidderId);
    if (!matchedWinner) {
      return {
        ok: false,
        error: `Wskazany zwycięzca "${winnerBidderId}" nie istnieje na liście oferentów.`,
        field: 'winnerBidderId',
      };
    }
    if (matchedWinner.isDisqualified) {
      return {
        ok: false,
        error: 'Zdyskwalifikowany oferent nie może zostać wskazany jako zwycięzca.',
        field: 'winnerBidderId',
      };
    }
    if (participation === 'watching' && matchedWinner.isOurs === true) {
      return {
        ok: false,
        error: TENDER_WATCHING_BLOCK_ERROR,
        field: 'winnerBidderId',
      };
    }
  }

  // plannedPayments
  let plannedPayments: TenderPlannedPayment[] | undefined;
  const hasExplicitPlannedPayments = Object.prototype.hasOwnProperty.call(rawInput, 'plannedPayments');
  if (hasExplicitPlannedPayments) {
    if (rawInput.plannedPayments === null) {
      plannedPayments = undefined;
    } else if (!Array.isArray(rawInput.plannedPayments)) {
      return {
        ok: false,
        error: 'Pole "plannedPayments" musi być tablicą planowanych płatności.',
        field: 'plannedPayments',
      };
    } else if (rawInput.plannedPayments.length > MAX_TENDER_PLANNED_PAYMENTS) {
      return {
        ok: false,
        error: `Można zdefiniować maksymalnie ${MAX_TENDER_PLANNED_PAYMENTS} planowanych płatności.`,
        field: 'plannedPayments',
      };
    } else if (rawInput.plannedPayments.length === 0) {
      plannedPayments = undefined;
    } else {
      const normalizedPayments: TenderPlannedPayment[] = [];
      const seenPaymentIds = new Set<string>();
      for (let i = 0; i < rawInput.plannedPayments.length; i++) {
        const rawItem = rawInput.plannedPayments[i];
        const fieldPrefix = `plannedPayments[${i}]`;
        if (!isPlainObject(rawItem) || hasForbiddenKeys(rawItem)) {
          return {
            ok: false,
            error: `Pozycja nr ${i + 1} w planowanych płatnościach musi być poprawnym obiektem.`,
            field: fieldPrefix,
          };
        }
        for (const key of Object.keys(rawItem)) {
          if (!PLANNED_PAYMENT_ALLOWED_KEYS.has(key)) {
            return {
              ok: false,
              error: `Nieznane pole "${key}" w planowanej płatności nr ${i + 1}.`,
              field: `${fieldPrefix}.${key}`,
            };
          }
        }
        let paymentId: string;
        if (rawItem.id === undefined || rawItem.id === null || rawItem.id === '') {
          paymentId = idFactory();
        } else if (typeof rawItem.id !== 'string' || !rawItem.id.trim()) {
          return {
            ok: false,
            error: `Identyfikator planowanej płatności nr ${i + 1} musi być niepustym tekstem.`,
            field: `${fieldPrefix}.id`,
          };
        } else {
          paymentId = rawItem.id.trim();
          if (paymentId.length > TENDER_STRING_LIMITS.plannedPaymentId) {
            return {
              ok: false,
              error: `Identyfikator planowanej płatności nr ${i + 1} może mieć maksymalnie ${TENDER_STRING_LIMITS.plannedPaymentId} znaków.`,
              field: `${fieldPrefix}.id`,
            };
          }
        }
        if (seenPaymentIds.has(paymentId)) {
          return {
            ok: false,
            error: `Zduplikowany identyfikator "${paymentId}" w planowanych płatnościach.`,
            field: `${fieldPrefix}.id`,
          };
        }
        seenPaymentIds.add(paymentId);

        if (typeof rawItem.title !== 'string' || !rawItem.title.trim()) {
          return {
            ok: false,
            error: `Tytuł planowanej płatności nr ${i + 1} jest wymagany.`,
            field: `${fieldPrefix}.title`,
          };
        }
        const paymentTitle = rawItem.title.trim();
        if (paymentTitle.length > TENDER_STRING_LIMITS.plannedPaymentTitle) {
          return {
            ok: false,
            error: `Tytuł planowanej płatności nr ${i + 1} może mieć maksymalnie ${TENDER_STRING_LIMITS.plannedPaymentTitle} znaków.`,
            field: `${fieldPrefix}.title`,
          };
        }

        if (!isValidIsoDate(rawItem.dueDate)) {
          return {
            ok: false,
            error: `Nieprawidłowy termin płatności w planowanej płatności nr ${i + 1} (oczekiwano RRRR-MM-DD).`,
            field: `${fieldPrefix}.dueDate`,
          };
        }
        const paymentDueDate = rawItem.dueDate.trim();

        if (typeof rawItem.amount !== 'number' || !Number.isFinite(rawItem.amount)) {
          return {
            ok: false,
            error: `Kwota planowanej płatności nr ${i + 1} musi być liczbą.`,
            field: `${fieldPrefix}.amount`,
          };
        }
        const parsedAmount = parseMoney(rawItem.amount);
        if (parsedAmount === null) {
          return {
            ok: false,
            error: MONEY_PRECISION_ERROR,
            field: `${fieldPrefix}.amount`,
          };
        }
        if (parsedAmount <= 0 || parsedAmount > TENDER_MONEY_MAX) {
          return {
            ok: false,
            error: `Kwota planowanej płatności nr ${i + 1} musi być większa od 0 i nie przekraczać ${formatMoney(TENDER_MONEY_MAX)} zł.`,
            field: `${fieldPrefix}.amount`,
          };
        }

        normalizedPayments.push({
          id: paymentId,
          title: paymentTitle,
          amount: parsedAmount,
          dueDate: paymentDueDate,
        });
      }
      plannedPayments = normalizedPayments;
    }
  } else {
    plannedPayments = existing?.plannedPayments;
  }

  // Walidacja sumy planowanych płatności względem ceny naszej oferty (+ 0,05 zł tolerancji)
  if (plannedPayments && plannedPayments.length > 0) {
    const winningOurOffer =
      winnerBidderId !== undefined
        ? bidders.find((b) => b.id === winnerBidderId && b.isOurs && !b.isDisqualified)
        : undefined;
    const ourOffer =
      winningOurOffer ??
      bidders.find(
        (b) => b.isOurs && !b.isDisqualified && typeof b.price === 'number' && Number.isFinite(b.price)
      );
    if (ourOffer && typeof ourOffer.price === 'number' && Number.isFinite(ourOffer.price)) {
      const plannedSumGrosze = plannedPayments.reduce((sum, p) => sum + toGrosze(p.amount), 0);
      const ourOfferPriceGrosze = toGrosze(roundMoney(ourOffer.price));
      if (plannedSumGrosze > ourOfferPriceGrosze + COMPONENT_SUM_TOLERANCE_GROSZE) {
        return {
          ok: false,
          error: `Suma planowanych płatności (${formatMoney(fromGrosze(plannedSumGrosze))} zł) przekracza cenę naszej oferty (${formatMoney(roundMoney(ourOffer.price))} zł).`,
          field: 'plannedPayments',
        };
      }
    }
  }

  const tender: Tender = {
    id: options.mode === 'create' ? idFactory() : existing!.id,
    name,
    ...(clientId ? { clientId } : {}),
    contractingAuthority,
    ...(referenceNumber !== undefined ? { referenceNumber } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(announcementDate !== undefined ? { announcementDate } : {}),
    ...(submissionDeadline !== undefined ? { submissionDeadline } : {}),
    resolutionDate,
    ...(executionDate !== undefined ? { executionDate } : {}),
    ...(plannedPayments && plannedPayments.length > 0 ? { plannedPayments } : {}),
    status,
    participation,
    ...(companyId ? { companyId } : {}),
    priceBasis,
    ...(authorityBudget !== undefined ? { authorityBudget } : {}),
    ...(scopeQuantity !== undefined ? { scopeQuantity } : {}),
    ...(scopeUnit !== undefined ? { scopeUnit } : {}),
    ...(notes !== undefined ? { notes } : {}),
    bidders,
    ...(winnerBidderId !== undefined ? { winnerBidderId } : {}),
    ...(scopeQuotes !== undefined ? { scopeQuotes } : {}),
    ...(existing?.linkedProjectId ? { linkedProjectId: existing.linkedProjectId } : {}),
    createdAt: options.mode === 'create' ? nowIso : existing!.createdAt,
    createdBy: options.mode === 'create' ? options.callerId : existing!.createdBy,
    updatedAt: nowIso,
    revision: options.mode === 'create' ? 1 : (existing!.revision || 1) + 1,
  };

  let changedFields: string[] | undefined;
  if (options.mode === 'update' && existing) {
    changedFields = [];
    const checkFields: Array<keyof Tender> = [
      'name',
      'clientId',
      'contractingAuthority',
      'referenceNumber',
      'description',
      'url',
      'announcementDate',
      'submissionDeadline',
      'resolutionDate',
      'executionDate',
      'plannedPayments',
      'status',
      'participation',
      'companyId',
      'priceBasis',
      'authorityBudget',
      'scopeQuantity',
      'scopeUnit',
      'notes',
      'bidders',
      'winnerBidderId',
      'scopeQuotes',
    ];
    for (const f of checkFields) {
      if (JSON.stringify(existing[f] ?? null) !== JSON.stringify(tender[f] ?? null)) {
        changedFields.push(f);
      }
    }
  }

  return {
    ok: true,
    tender,
    ...(changedFields ? { changedFields } : {}),
  };
}

function calcPct(part: number, total: number): number {
  return roundMoney((part / total) * 100);
}

export function computeBidderDetails(tender: Tender): ComputedBidder[] {
  const bidders = Array.isArray(tender.bidders) ? tender.bidders : [];
  const scopeQuantity =
    typeof tender.scopeQuantity === 'number' && tender.scopeQuantity > 0
      ? tender.scopeQuantity
      : null;
  const authorityBudget =
    typeof tender.authorityBudget === 'number' && tender.authorityBudget > 0
      ? tender.authorityBudget
      : null;

  const eligiblePrices = bidders
    .filter((b) => !b.isDisqualified && typeof b.price === 'number' && Number.isFinite(b.price))
    .map((b) => b.price as number);

  return bidders.map((b) => {
    const hasValidPrice = typeof b.price === 'number' && Number.isFinite(b.price);
    const rank =
      !b.isDisqualified && hasValidPrice
        ? 1 + eligiblePrices.filter((p) => p < (b.price as number)).length
        : null;
    const pricePerUnit =
      hasValidPrice && scopeQuantity !== null ? roundMoney((b.price as number) / scopeQuantity) : null;
    const pctOfBudget =
      hasValidPrice && authorityBudget !== null ? calcPct(b.price as number, authorityBudget) : null;

    return {
      ...b,
      rank,
      pricePerUnit,
      pctOfBudget,
    };
  });
}

export function resolveComponentFromScopeQuote(
  quote: TenderScopeQuote,
  offer: TenderSubcontractorOffer,
  _tender?: Tender
): TenderPriceComponent {
  const id = `comp-${quote.id}-${offer.id}`.slice(0, TENDER_STRING_LIMITS.componentId);
  const contractorId =
    typeof offer.contractorId === 'string' && offer.contractorId.trim()
      ? offer.contractorId.trim()
      : undefined;
  const contractorName =
    typeof offer.contractorName === 'string' && offer.contractorName.trim()
      ? offer.contractorName.trim().slice(0, TENDER_STRING_LIMITS.componentContractorName)
      : undefined;
  return {
    id,
    name: String(quote.name || '').trim(),
    amount: roundMoney(
      typeof quote.proposedPrice === 'number' && Number.isFinite(quote.proposedPrice)
        ? quote.proposedPrice
        : 0
    ),
    ...(quote.subtypeId ? { subtypeId: quote.subtypeId } : {}),
    kind: 'subcontract',
    ...(contractorId ? { contractorId } : {}),
    ...(contractorName ? { contractorName } : {}),
    sourceScopeQuoteId: quote.id,
    sourceOfferId: offer.id,
  };
}

export function resolveTenderCompanyId(
  tender: Pick<Tender, 'companyId' | 'status' | 'winnerBidderId' | 'bidders'> | null | undefined,
  ourOffer?: Pick<Bidder, 'companyId'> | null
): string | undefined {
  if (!tender || typeof tender !== 'object') return undefined;
  if (typeof tender.companyId === 'string' && tender.companyId.trim()) {
    return tender.companyId.trim();
  }
  if (ourOffer && typeof ourOffer.companyId === 'string' && ourOffer.companyId.trim()) {
    return ourOffer.companyId.trim();
  }
  return undefined;
}

export interface TenderMigrationResult {
  changed: boolean;
  participationUpdated: number;
  companyIdMigrated: number;
}

/**
 * Idempotentna migracja przetargów na starcie serwera (P137):
 * - ustawia domyślne `participation: 'bidding'`, gdy brak pola,
 * - przenosi `companyId` z naszej oferty (`isOurs: true`) do `tender.companyId`, gdy brak pola na poziomie przetargu,
 *   zachowując dotychczasowe przypisanie do firm i nie zmieniając wyników limitu VAT.
 * Nie usuwa historycznego `bidder.companyId`.
 */
export function migrateTendersOnStartup(appState: { tenders?: Tender[] } | null | undefined): TenderMigrationResult {
  const result: TenderMigrationResult = {
    changed: false,
    participationUpdated: 0,
    companyIdMigrated: 0,
  };
  if (!appState || !Array.isArray(appState.tenders)) return result;

  for (const tender of appState.tenders) {
    if (!tender || typeof tender !== 'object') continue;

    if (tender.participation === undefined) {
      tender.participation = 'bidding';
      result.participationUpdated += 1;
      result.changed = true;
    }

    if (tender.companyId === undefined) {
      const bidders = Array.isArray(tender.bidders) ? tender.bidders : [];
      let derivedCompanyId: string | undefined;

      if (tender.status === 'resolved' && tender.winnerBidderId) {
        const winner = bidders.find((b) => b && b.id === tender.winnerBidderId);
        if (
          winner &&
          winner.isOurs === true &&
          !winner.isDisqualified &&
          typeof winner.companyId === 'string' &&
          winner.companyId.trim()
        ) {
          derivedCompanyId = winner.companyId.trim();
        }
      }

      if (!derivedCompanyId) {
        const activeOursWithCompany = bidders.filter(
          (b) =>
            b &&
            b.isOurs === true &&
            !b.isDisqualified &&
            typeof b.companyId === 'string' &&
            b.companyId.trim()
        );
        if (activeOursWithCompany.length === 1) {
          derivedCompanyId = activeOursWithCompany[0].companyId!.trim();
        }
      }

      if (derivedCompanyId) {
        tender.companyId = derivedCompanyId;
        result.companyIdMigrated += 1;
        result.changed = true;
      }
    }
  }

  return result;
}

export function computeScopeQuotesBalance(
  tender: Tender,
  options?: ScopeQuoteBalanceOptions
): TenderScopeQuotesBalance {
  const tenderPriceBasis: TenderPriceBasis = tender.priceBasis === 'net' ? 'net' : 'gross';
  const rawVatRate = options?.vatRate;
  const hasExplicitVatRate =
    typeof rawVatRate === 'number' && Number.isFinite(rawVatRate) && rawVatRate >= 0;
  const hasCompanyContext = Array.isArray(options?.companies);

  const bidders = Array.isArray(tender.bidders) ? tender.bidders : [];
  const ourBidder = bidders.find((b) => b && b.isOurs === true);
  const resolvedCompanyId = resolveTenderCompanyId(tender, ourBidder);
  const matchedCompany =
    hasCompanyContext && resolvedCompanyId
      ? options!.companies!.find((c) => c && c.id === resolvedCompanyId)
      : undefined;
  const isVatExempt = hasCompanyContext && matchedCompany?.vatPayer === false;

  // Gdy przekazano kontekst firm, stosujemy reguły VAT firmy (płatnik/brak firmy = netto, zwolniona = brutto).
  // Gdy brak kontekstu firm (zgodność ze starszymi wywołaniami), liczymy w podstawie przetargu (tender.priceBasis).
  const priceBasis: TenderPriceBasis = hasCompanyContext
    ? isVatExempt
      ? 'gross'
      : 'net'
    : tenderPriceBasis;

  const effectiveVatRate: number | null = hasExplicitVatRate
    ? rawVatRate!
    : hasCompanyContext && Array.isArray(options?.vatRates)
      ? resolveDefaultVatRate(options!.vatRates as VatRateOption[])
      : null;

  const warnings: string[] = [];

  const convertFromTenderBasis = (rawAmount: number, label: string): number | null => {
    const rounded = roundMoney(rawAmount);
    if (!hasCompanyContext || isVatExempt || tenderPriceBasis === priceBasis) {
      return rounded;
    }
    if (effectiveVatRate !== null) {
      return priceBasis === 'net'
        ? calcNetFromGross(rounded, effectiveVatRate)
        : calcGrossFromNet(rounded, effectiveVatRate);
    }
    warnings.push(
      `Kwota "${label}" ma podstawę "${tenderPriceBasis}", inną niż rozliczeniowa "${priceBasis}" firmy — brak jawnej stawki VAT do przeliczenia.`
    );
    return null;
  };

  const ourOfferEligible = Boolean(
    ourBidder &&
      !ourBidder.isDisqualified &&
      typeof ourBidder.price === 'number' &&
      Number.isFinite(ourBidder.price)
  );
  const ourOfferPrice = ourOfferEligible
    ? convertFromTenderBasis(ourBidder!.price as number, 'nasza oferta')
    : null;

  let ownComponentsCostGrosze: number | null = 0;
  if (ourBidder && !ourBidder.isDisqualified && Array.isArray(ourBidder.components)) {
    for (const comp of ourBidder.components) {
      if (comp && comp.kind === 'own' && typeof comp.amount === 'number' && Number.isFinite(comp.amount)) {
        const converted = convertFromTenderBasis(comp.amount, comp.name || 'koszt własny');
        if (converted === null) {
          ownComponentsCostGrosze = null;
        } else if (ownComponentsCostGrosze !== null) {
          ownComponentsCostGrosze += toGrosze(converted);
        }
      }
    }
  }
  const ownComponentsCost = ownComponentsCostGrosze !== null ? fromGrosze(ownComponentsCostGrosze) : 0;

  const rawQuotes = Array.isArray(tender.scopeQuotes) ? tender.scopeQuotes : [];

  let totalProposedGrosze = 0;
  let totalSelectedCostGrosze: number | null = 0;
  let totalCheapestCostGrosze: number | null = 0;
  let selectedCount = 0;
  let unselectedCount = 0;

  const computedQuotes: ComputedScopeQuote[] = rawQuotes.map((quote) => {
    const rawProposed =
      typeof quote.proposedPrice === 'number' && Number.isFinite(quote.proposedPrice)
        ? quote.proposedPrice
        : 0;
    const convertedProposed = convertFromTenderBasis(rawProposed, quote.name);
    const proposedGrosze = toGrosze(convertedProposed ?? roundMoney(rawProposed));
    const proposedPrice = fromGrosze(proposedGrosze);
    totalProposedGrosze += proposedGrosze;

    const quoteWarnings: string[] = [];
    const rawOffers = Array.isArray(quote.offers) ? quote.offers : [];

    const computedOffers: ComputedScopeSubcontractorOffer[] = rawOffers.map((offer) => {
      const offerBasis: TenderPriceBasis =
        offer.basis === 'net' || offer.basis === 'gross' ? offer.basis : tenderPriceBasis;
      const baseAmount =
        typeof offer.amount === 'number' && Number.isFinite(offer.amount) ? roundMoney(offer.amount) : 0;

      let normalizedAmount: number | null;
      let vatMismatchWarning: string | undefined;

      if (offerBasis === priceBasis) {
        normalizedAmount = baseAmount;
      } else if (effectiveVatRate !== null) {
        normalizedAmount =
          priceBasis === 'net'
            ? calcNetFromGross(baseAmount, effectiveVatRate)
            : calcGrossFromNet(baseAmount, effectiveVatRate);
      } else {
        normalizedAmount = null;
        const contractorLabel = offer.contractorName || offer.contractorId || offer.id;
        vatMismatchWarning = `Oferta "${contractorLabel}" w branży "${quote.name}" ma podstawę "${offerBasis}", inną niż podstawa przetargu "${priceBasis}" — brak jawnej stawki VAT do przeliczenia.`;
        quoteWarnings.push(vatMismatchWarning);
        warnings.push(vatMismatchWarning);
      }

      return {
        id: offer.id,
        ...(offer.contractorId ? { contractorId: offer.contractorId } : {}),
        ...(offer.contractorName ? { contractorName: offer.contractorName } : {}),
        amount: baseAmount,
        basis: offerBasis,
        normalizedAmount,
        ...(vatMismatchWarning ? { vatMismatchWarning } : {}),
        ...(offer.validUntil ? { validUntil: offer.validUntil } : {}),
        ...(offer.notes ? { notes: offer.notes } : {}),
      };
    });

    const selectedOffer = quote.selectedOfferId
      ? computedOffers.find((o) => o.id === quote.selectedOfferId)
      : undefined;
    const isSelected = Boolean(selectedOffer);

    if (isSelected) {
      selectedCount += 1;
    } else {
      unselectedCount += 1;
    }

    let selectedCostGrosze: number | null = 0;
    if (selectedOffer) {
      if (selectedOffer.normalizedAmount === null) {
        selectedCostGrosze = null;
      } else {
        selectedCostGrosze = toGrosze(selectedOffer.normalizedAmount);
      }
    }
    const selectedCost = selectedCostGrosze !== null ? fromGrosze(selectedCostGrosze) : null;

    if (selectedCostGrosze === null) {
      totalSelectedCostGrosze = null;
    } else if (totalSelectedCostGrosze !== null) {
      totalSelectedCostGrosze += selectedCostGrosze;
    }

    let cheapestOfferId: string | null = null;
    let cheapestCostGrosze: number | null = null;
    if (computedOffers.length === 0) {
      cheapestCostGrosze = 0;
    } else if (computedOffers.some((o) => o.normalizedAmount === null)) {
      cheapestCostGrosze = null;
    } else {
      for (const o of computedOffers) {
        const g = toGrosze(o.normalizedAmount as number);
        if (cheapestCostGrosze === null || g < cheapestCostGrosze) {
          cheapestCostGrosze = g;
          cheapestOfferId = o.id;
        }
      }
    }
    const cheapestCost = cheapestCostGrosze !== null ? fromGrosze(cheapestCostGrosze) : null;

    if (cheapestCostGrosze === null) {
      totalCheapestCostGrosze = null;
    } else if (totalCheapestCostGrosze !== null) {
      totalCheapestCostGrosze += cheapestCostGrosze;
    }

    const marginGrosze =
      selectedCostGrosze !== null ? proposedGrosze - selectedCostGrosze : null;
    const margin = marginGrosze !== null ? fromGrosze(marginGrosze) : null;
    const marginPercent =
      marginGrosze !== null && proposedGrosze > 0
        ? roundMoney((marginGrosze / proposedGrosze) * 100)
        : null;

    const differenceSelectedVsCheapest =
      isSelected && selectedCostGrosze !== null && cheapestCostGrosze !== null
        ? fromGrosze(selectedCostGrosze - cheapestCostGrosze)
        : null;

    return {
      id: quote.id,
      name: quote.name,
      ...(quote.subtypeId ? { subtypeId: quote.subtypeId } : {}),
      proposedPrice,
      ...(quote.notes ? { notes: quote.notes } : {}),
      offers: computedOffers,
      ...(quote.selectedOfferId ? { selectedOfferId: quote.selectedOfferId } : {}),
      isSelected,
      selectedCost,
      cheapestOfferId,
      cheapestCost,
      margin,
      marginPercent,
      differenceSelectedVsCheapest,
      warnings: quoteWarnings,
    };
  });

  if (ourBidder && !ourBidder.isDisqualified && Array.isArray(ourBidder.components)) {
    const computedQuoteById = new Map(computedQuotes.map((cq) => [cq.id, cq]));
    for (const comp of ourBidder.components) {
      if (!comp || comp.kind !== 'subcontract') continue;
      if (comp.sourceScopeQuoteId || comp.sourceOfferId) {
        const matchedQuote = comp.sourceScopeQuoteId
          ? computedQuoteById.get(comp.sourceScopeQuoteId)
          : undefined;
        const hasSelectedMatch = Boolean(
          matchedQuote &&
            matchedQuote.isSelected &&
            matchedQuote.selectedOfferId &&
            (!comp.sourceOfferId || matchedQuote.selectedOfferId === comp.sourceOfferId)
        );
        if (!hasSelectedMatch) {
          warnings.push(`Składowa "${comp.name}" nie ma już wybranej oferty.`);
        }
      }
    }
  }

  const totalProposedPrice = fromGrosze(totalProposedGrosze);
  const totalSelectedCost =
    totalSelectedCostGrosze !== null ? fromGrosze(totalSelectedCostGrosze) : null;
  const totalCheapestCost =
    totalCheapestCostGrosze !== null ? fromGrosze(totalCheapestCostGrosze) : null;

  const totalMarginGrosze =
    totalSelectedCostGrosze !== null ? totalProposedGrosze - totalSelectedCostGrosze : null;
  const totalMargin = totalMarginGrosze !== null ? fromGrosze(totalMarginGrosze) : null;
  const totalMarginPercent =
    totalMarginGrosze !== null && totalProposedGrosze > 0
      ? roundMoney((totalMarginGrosze / totalProposedGrosze) * 100)
      : null;

  const ourOfferGrosze = ourOfferPrice !== null ? toGrosze(ourOfferPrice) : null;

  const tenderBalance =
    ourOfferGrosze !== null && totalSelectedCostGrosze !== null && ownComponentsCostGrosze !== null
      ? fromGrosze(ourOfferGrosze - totalSelectedCostGrosze - ownComponentsCostGrosze)
      : null;

  const tenderBalanceAtCheapest =
    ourOfferGrosze !== null && totalCheapestCostGrosze !== null && ownComponentsCostGrosze !== null
      ? fromGrosze(ourOfferGrosze - totalCheapestCostGrosze - ownComponentsCostGrosze)
      : null;

  const differenceSelectedVsCheapest =
    totalSelectedCostGrosze !== null && totalCheapestCostGrosze !== null
      ? fromGrosze(totalSelectedCostGrosze - totalCheapestCostGrosze)
      : null;

  return {
    priceBasis,
    quotesCount: computedQuotes.length,
    selectedCount,
    unselectedCount,
    hasUnselected: unselectedCount > 0,
    totalProposedPrice,
    totalSelectedCost,
    totalCheapestCost,
    ownComponentsCost,
    ourOfferPrice,
    ourOfferEligible,
    totalMargin,
    totalMarginPercent,
    tenderBalance,
    tenderBalanceAtCheapest,
    differenceSelectedVsCheapest,
    quotes: computedQuotes,
    warnings,
  };
}

export function computeTenderMetrics(
  tender: Tender,
  precomputedBalance?: TenderScopeQuotesBalance
): TenderComputedMetrics {
  const bidders = Array.isArray(tender.bidders) ? tender.bidders : [];
  const scopeQuantity =
    typeof tender.scopeQuantity === 'number' && tender.scopeQuantity > 0
      ? tender.scopeQuantity
      : null;
  const authorityBudget =
    typeof tender.authorityBudget === 'number' && tender.authorityBudget > 0
      ? tender.authorityBudget
      : null;

  const eligiblePriced = bidders.filter(
    (b) => !b.isDisqualified && typeof b.price === 'number' && Number.isFinite(b.price)
  );
  const lowestPrice =
    eligiblePriced.length > 0 ? Math.min(...eligiblePriced.map((b) => b.price as number)) : null;

  const winnerBidder = tender.winnerBidderId
    ? bidders.find((b) => b.id === tender.winnerBidderId)
    : undefined;

  const winnerPrice = tender.winnerBidderId
    ? winnerBidder && typeof winnerBidder.price === 'number' && Number.isFinite(winnerBidder.price)
      ? winnerBidder.price
      : null
    : lowestPrice;

  const ourBidder = bidders.find((b) => b.isOurs);
  const ourPrice =
    ourBidder && typeof ourBidder.price === 'number' && Number.isFinite(ourBidder.price)
      ? ourBidder.price
      : null;
  const ourRank =
    ourBidder && !ourBidder.isDisqualified && ourPrice !== null
      ? 1 + eligiblePriced.filter((b) => (b.price as number) < ourPrice).length
      : null;

  const authorityBudgetPerUnit =
    authorityBudget !== null && scopeQuantity !== null
      ? roundMoney(authorityBudget / scopeQuantity)
      : null;
  const winnerPricePerUnit =
    winnerPrice !== null && scopeQuantity !== null ? roundMoney(winnerPrice / scopeQuantity) : null;
  const ourPricePerUnit =
    ourPrice !== null && scopeQuantity !== null ? roundMoney(ourPrice / scopeQuantity) : null;

  const winnerToBudgetPct =
    winnerPrice !== null && authorityBudget !== null ? calcPct(winnerPrice, authorityBudget) : null;
  const ourToBudgetPct =
    ourPrice !== null && authorityBudget !== null ? calcPct(ourPrice, authorityBudget) : null;

  const differenceOurVsWinner =
    ourPrice !== null && winnerPrice !== null ? subtractMoney(ourPrice, winnerPrice) : null;

  const wonByUs = Boolean(
    tender.status === 'resolved' &&
      winnerBidder &&
      winnerBidder.isOurs === true &&
      !winnerBidder.isDisqualified
  );

  const balance = precomputedBalance ?? computeScopeQuotesBalance(tender);

  return {
    biddersCount: bidders.length,
    lowestPrice,
    winnerPrice,
    ourPrice,
    ourRank,
    authorityBudgetPerUnit,
    winnerPricePerUnit,
    ourPricePerUnit,
    winnerToBudgetPct,
    ourToBudgetPct,
    differenceOurVsWinner,
    wonByUs,
    scopeQuotesCount: balance.quotesCount,
    scopeQuotesSelectedCount: balance.selectedCount,
    scopeQuotesUnselectedCount: balance.unselectedCount,
    scopeQuotesProposedTotal: balance.totalProposedPrice,
    scopeQuotesSelectedCostTotal: balance.totalSelectedCost,
    scopeQuotesCheapestCostTotal: balance.totalCheapestCost,
    scopeQuotesOwnCostTotal: balance.ownComponentsCost,
    scopeQuotesMargin: balance.totalMargin,
    scopeQuotesMarginPercent: balance.totalMarginPercent,
    tenderBalance: balance.tenderBalance,
    tenderBalanceAtCheapest: balance.tenderBalanceAtCheapest,
    scopeQuotesHasWarnings: balance.warnings.length > 0,
  };
}

export function toTenderListItemWithBalance(
  tender: Tender,
  balanceOptions?: ScopeQuoteBalanceOptions
): TenderListItem {
  const { scopeQuotes: _omittedScopeQuotes, ...rest } = tender;
  const balance = balanceOptions ? computeScopeQuotesBalance(tender, balanceOptions) : undefined;
  return {
    ...rest,
    ...computeTenderMetrics(tender, balance),
  };
}

export function toTenderListItem(tender: Tender): TenderListItem {
  return toTenderListItemWithBalance(tender);
}

export function toTenderDetail(
  tender: Tender,
  balanceOptions?: ScopeQuoteBalanceOptions
): TenderDetail {
  const balance = computeScopeQuotesBalance(tender, balanceOptions);
  return {
    ...tender,
    bidders: computeBidderDetails(tender),
    ...computeTenderMetrics(tender, balance),
    scopeQuotesBalance: balance,
  };
}

export function filterTenders(
  tenders: Tender[],
  query: TenderListQuery,
  balanceOptions?: ScopeQuoteBalanceOptions
): TenderListItem[] {
  const qNorm = query.q ? normalizeTenderSearchText(query.q) : '';
  const authorityNorm = query.authority ? normalizeTenderSearchText(query.authority) : '';
  const clientIdFilter = query.clientId ? query.clientId.trim() : '';
  const companyIdFilter = query.companyId ? query.companyId.trim() : '';
  const statusFilter = query.status ? query.status.trim() : '';
  const fromDate = query.from ? query.from.trim() : '';
  const toDate = query.to ? query.to.trim() : '';

  const results: TenderListItem[] = [];

  for (const tender of tenders) {
    if (!tender) continue;

    if (qNorm) {
      const haystacks = [
        tender.name,
        tender.contractingAuthority,
        tender.referenceNumber || '',
        ...(Array.isArray(tender.bidders)
          ? tender.bidders.flatMap((b) => [
              b.name,
              ...(b.isOurs && Array.isArray(b.components)
                ? b.components.flatMap((c) => [c.name, c.contractorName || '', c.notes || ''])
                : []),
            ])
          : []),
        ...(Array.isArray(tender.scopeQuotes)
          ? tender.scopeQuotes.flatMap((sq) => [
              sq?.name || '',
              ...(Array.isArray(sq?.offers)
                ? sq.offers.map((o) => o?.contractorName || '')
                : []),
            ])
          : []),
      ];
      const matchesQ = haystacks.some((text) => normalizeTenderSearchText(text).includes(qNorm));
      if (!matchesQ) continue;
    }

    if (clientIdFilter && tender.clientId !== clientIdFilter) {
      continue;
    }

    if (companyIdFilter === 'none') {
      if (tender.companyId) continue;
    } else if (companyIdFilter && companyIdFilter !== 'all') {
      if (tender.companyId !== companyIdFilter) continue;
    }

    if (authorityNorm) {
      if (!normalizeTenderSearchText(tender.contractingAuthority).includes(authorityNorm)) {
        continue;
      }
    }

    if (statusFilter && tender.status !== statusFilter) {
      continue;
    }

    if (fromDate && tender.resolutionDate < fromDate) {
      continue;
    }
    if (toDate && tender.resolutionDate > toDate) {
      continue;
    }

    if (query.ourOnly) {
      const hasOurOffer =
        Array.isArray(tender.bidders) && tender.bidders.some((b) => b && b.isOurs === true);
      if (!hasOurOffer) continue;
    }

    const item = toTenderListItemWithBalance(tender, balanceOptions);

    if (query.won && !item.wonByUs) {
      continue;
    }

    if (query.minPrice !== undefined) {
      if (item.winnerPrice === null || item.winnerPrice < query.minPrice) continue;
    }
    if (query.maxPrice !== undefined) {
      if (item.winnerPrice === null || item.winnerPrice > query.maxPrice) continue;
    }

    results.push(item);
  }

  return results;
}

export function sortTenders(
  items: TenderListItem[],
  sort: TenderSortKey = 'resolutionDate',
  order: TenderSortOrder = 'desc'
): TenderListItem[] {
  const dir = order === 'asc' ? 1 : -1;
  return [...items].sort((a, b) => {
    let cmp = 0;

    if (sort === 'name' || sort === 'contractingAuthority') {
      cmp = a[sort].localeCompare(b[sort], 'pl', { sensitivity: 'base' }) * dir;
    } else if (sort === 'resolutionDate') {
      cmp = a.resolutionDate.localeCompare(b.resolutionDate) * dir;
    } else {
      const aVal = a[sort];
      const bVal = b[sort];
      const aMissing = aVal === null || aVal === undefined;
      const bMissing = bVal === null || bVal === undefined;
      if (aMissing && bMissing) {
        cmp = 0;
      } else if (aMissing) {
        return 1;
      } else if (bMissing) {
        return -1;
      } else {
        cmp = ((aVal as number) - (bVal as number)) * dir;
      }
    }

    if (cmp !== 0) return cmp;
    const dateTie = b.resolutionDate.localeCompare(a.resolutionDate);
    if (dateTie !== 0) return dateTie;
    return a.id.localeCompare(b.id);
  });
}

function calcMedian(sortedNumbers: number[]): number {
  const n = sortedNumbers.length;
  if (n === 0) return 0;
  const mid = Math.floor(n / 2);
  if (n % 2 === 1) {
    return sortedNumbers[mid];
  }
  return roundMoney((sortedNumbers[mid - 1] + sortedNumbers[mid]) / 2);
}

export function computeTenderSummary(items: TenderListItem[]): TenderSummary {
  const activeItems = items.filter((item) => item && item.participation !== 'watching');
  const totalCount = activeItems.length;
  let withScopeCount = 0;
  let wonCount = 0;

  const groupedByUnitKey = new Map<string, { displayUnit: string; values: number[] }>();
  const componentGroups = new Map<
    string,
    {
      displayName: string;
      amounts: number[];
      byUnit: Map<string, { displayUnit: string; values: number[] }>;
    }
  >();

  for (const item of activeItems) {
    if (typeof item.scopeQuantity === 'number' && item.scopeQuantity > 0) {
      withScopeCount += 1;
    }
    if (item.wonByUs) {
      wonCount += 1;
    }
    if (item.winnerPricePerUnit !== null) {
      const unitKey = normalizeScopeUnitKey(item.scopeUnit);
      const displayUnit =
        typeof item.scopeUnit === 'string' && item.scopeUnit.trim()
          ? item.scopeUnit.trim()
          : 'brak';
      const existingGroup = groupedByUnitKey.get(unitKey);
      if (existingGroup) {
        existingGroup.values.push(item.winnerPricePerUnit);
      } else {
        groupedByUnitKey.set(unitKey, {
          displayUnit,
          values: [item.winnerPricePerUnit],
        });
      }
    }

    const ourBidder = Array.isArray(item.bidders) ? item.bidders.find((b) => b && b.isOurs) : undefined;
    if (ourBidder && Array.isArray(ourBidder.components) && ourBidder.components.length > 0) {
      const hasScope = typeof item.scopeQuantity === 'number' && item.scopeQuantity > 0;
      const unitKey = normalizeScopeUnitKey(item.scopeUnit);
      const displayUnit =
        typeof item.scopeUnit === 'string' && item.scopeUnit.trim()
          ? item.scopeUnit.trim()
          : 'brak';

      for (const comp of ourBidder.components) {
        if (!comp || typeof comp.name !== 'string' || typeof comp.amount !== 'number' || !Number.isFinite(comp.amount)) {
          continue;
        }
        const nameKey = normalizeTenderSearchText(comp.name).replace(/\s+/g, ' ');
        if (!nameKey) continue;

        let compGroup = componentGroups.get(nameKey);
        if (!compGroup) {
          compGroup = {
            displayName: comp.name.trim(),
            amounts: [],
            byUnit: new Map(),
          };
          componentGroups.set(nameKey, compGroup);
        }
        compGroup.amounts.push(roundMoney(comp.amount));

        if (hasScope) {
          const perUnitVal = roundMoney(comp.amount / (item.scopeQuantity as number));
          const uGroup = compGroup.byUnit.get(unitKey);
          if (uGroup) {
            uGroup.values.push(perUnitVal);
          } else {
            compGroup.byUnit.set(unitKey, {
              displayUnit,
              values: [perUnitVal],
            });
          }
        }
      }
    }
  }

  const winnerPricePerUnitByUnit: Record<string, UnitPriceStats> = {};
  for (const [, group] of groupedByUnitKey.entries()) {
    const sorted = [...group.values].sort((x, y) => x - y);
    const stats: UnitPriceStats = {
      unit: group.displayUnit,
      count: sorted.length,
      min: sorted[0],
      median: calcMedian(sorted),
      max: sorted[sorted.length - 1],
    };
    winnerPricePerUnitByUnit[group.displayUnit] = stats;
  }

  const unitKeys = Array.from(groupedByUnitKey.keys());
  let commonScopeUnit: string | null = null;
  let winnerPricePerUnit: UnitPriceStats | null = null;

  if (unitKeys.length === 1) {
    const onlyGroup = groupedByUnitKey.get(unitKeys[0])!;
    commonScopeUnit = onlyGroup.displayUnit;
    winnerPricePerUnit = winnerPricePerUnitByUnit[onlyGroup.displayUnit];
  }

  const componentMedians: TenderComponentMedianStats[] = [];
  for (const [, group] of componentGroups.entries()) {
    const sortedAmounts = [...group.amounts].sort((a, b) => a - b);
    const unitStats: Record<string, TenderComponentUnitStats> = {};
    for (const [, uGroup] of group.byUnit.entries()) {
      const sortedVals = [...uGroup.values].sort((a, b) => a - b);
      unitStats[uGroup.displayUnit] = {
        unit: uGroup.displayUnit,
        count: sortedVals.length,
        min: sortedVals[0],
        median: calcMedian(sortedVals),
        max: sortedVals[sortedVals.length - 1],
      };
    }
    const unitStatKeys = Object.keys(unitStats);
    const primaryUnitStats = unitStatKeys.length === 1 ? unitStats[unitStatKeys[0]] : null;

    componentMedians.push({
      name: group.displayName,
      count: sortedAmounts.length,
      minAmount: sortedAmounts[0],
      medianAmount: calcMedian(sortedAmounts),
      maxAmount: sortedAmounts[sortedAmounts.length - 1],
      unitStats,
      primaryUnitStats,
    });
  }
  componentMedians.sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return a.name.localeCompare(b.name, 'pl', { sensitivity: 'base' });
  });

  const wonPercent = totalCount > 0 ? roundMoney((wonCount / totalCount) * 100) : 0;

  return {
    totalCount,
    withScopeCount,
    wonCount,
    wonPercent,
    commonScopeUnit,
    winnerPricePerUnit,
    winnerPricePerUnitByUnit,
    componentMedians,
  };
}

export function resolveDefaultVatRate(vatRates?: VatRateOption[] | null): number {
  if (!Array.isArray(vatRates) || vatRates.length === 0) return 23;
  const defaultNonExempt = vatRates.find((v) => v && v.isDefault && !v.isExempt);
  if (defaultNonExempt) {
    const rate =
      typeof defaultNonExempt.value === 'number'
        ? defaultNonExempt.value
        : defaultNonExempt.rate;
    if (typeof rate === 'number' && Number.isFinite(rate) && rate >= 0) {
      return rate;
    }
  }
  const anyDefault = vatRates.find((v) => v && v.isDefault);
  if (anyDefault && !anyDefault.isExempt) {
    const rate = typeof anyDefault.value === 'number' ? anyDefault.value : anyDefault.rate;
    if (typeof rate === 'number' && Number.isFinite(rate) && rate >= 0) {
      return rate;
    }
  }
  return 23;
}

export interface BuildProjectFromTenderOptions {
  tender: Tender;
  callerId: string;
  projects: Project[];
  trashedProjects?: TrashEntry[];
  companies?: Company[];
  clients?: Client[];
  contractors?: Contractor[];
  projectNumberingScope?: ProjectNumberingScope;
  defaultCompanyId?: string;
  vatRates?: VatRateOption[];
  projectStatuses?: ProjectStatusOption[];
  projectPriorities?: ProjectPriorityOption[];
  projectTypes?: ProjectTypeOption[];
  body?: Record<string, any>;
  templateDurationDays?: number;
  templateTypeId?: string;
  templateDeliverables?: TemplateDeliverableBlueprint[];
  todayIso?: string;
  idFactory?: () => string;
}

export type BuildProjectFromTenderResult =
  | { ok: true; project: Project; notice?: string; warnings?: string[] }
  | { ok: false; status: number; error: string; extra?: Record<string, any> };

export function buildProjectFromTender(
  opts: BuildProjectFromTenderOptions
): BuildProjectFromTenderResult {
  const { tender, callerId, projects, trashedProjects = [], companies = [] } = opts;
  const body = opts.body ?? {};

  if (!isPlainObject(body) || hasForbiddenKeys(body)) {
    return { ok: false, status: 400, error: 'Nieprawidłowy format danych żądania.' };
  }

  for (const key of Object.keys(body)) {
    if (!CREATE_PROJECT_ALLOWED_KEYS.has(key)) {
      return {
        ok: false,
        status: 400,
        error: `Nieznane pole "${key}" w żądaniu utworzenia projektu.`,
      };
    }
  }

  // Blokada dla trybu "Obserwujemy"
  if (tender.participation === 'watching') {
    return {
      ok: false,
      status: 400,
      error: TENDER_WATCHING_BLOCK_ERROR,
    };
  }

  // Warunek wygranej przez nas
  if (tender.status !== 'resolved' || !tender.winnerBidderId) {
    return {
      ok: false,
      status: 409,
      error: 'Projekt można utworzyć wyłącznie z rozstrzygniętego przetargu wygranego przez naszą ofertę.',
    };
  }
  const winner = (tender.bidders || []).find((b) => b.id === tender.winnerBidderId);
  if (!winner || winner.isDisqualified || winner.isOurs !== true) {
    return {
      ok: false,
      status: 409,
      error: 'Projekt można utworzyć wyłącznie z przetargu wygranego przez naszą niezdyskwalifikowaną ofertę.',
    };
  }

  // Sprawdzenie ponownego kopiowania
  const force = body.force === true;
  if (tender.linkedProjectId && !force) {
    const existingProject = (projects || []).find((p) => p && p.id === tender.linkedProjectId);
    if (existingProject) {
      return {
        ok: false,
        status: 409,
        error: `Z tego przetargu utworzono już projekt "${existingProject.key}". Przekaż force: true, aby utworzyć kolejny projekt.`,
        extra: {
          existingProjectId: existingProject.id,
          existingProjectKey: existingProject.key,
        },
      };
    }
  }

  // Rozstrzygnięcie firmy
  let selectedCompany: Company | undefined;
  if (body.companyId !== undefined && body.companyId !== null && body.companyId !== '') {
    if (typeof body.companyId !== 'string') {
      return { ok: false, status: 400, error: 'Nieprawidłowy identyfikator firmy (companyId).' };
    }
    const requestedCompanyId = body.companyId.trim();
    selectedCompany = companies.find((c) => c && c.id === requestedCompanyId);
    if (!selectedCompany) {
      return { ok: false, status: 400, error: 'Wybrana firma nie istnieje.' };
    }
  } else if (tender.companyId) {
    selectedCompany = companies.find((c) => c && c.id === tender.companyId);
    if (!selectedCompany) {
      return { ok: false, status: 400, error: 'Firma przypisana do przetargu nie istnieje.' };
    }
  } else if (winner.companyId) {
    selectedCompany = companies.find((c) => c && c.id === winner.companyId);
    if (!selectedCompany) {
      return { ok: false, status: 400, error: 'Firma przypisana do zwycięskiej oferty nie istnieje.' };
    }
  } else if (opts.defaultCompanyId) {
    const defComp = companies.find((c) => c && c.id === opts.defaultCompanyId && c.isActive);
    if (defComp) selectedCompany = defComp;
  }

  // Daty projektu
  const todayIso = opts.todayIso ?? getTodayIso();
  let startDate = todayIso;
  if (body.startDate !== undefined && body.startDate !== null && body.startDate !== '') {
    if (!isValidIsoDate(body.startDate)) {
      return {
        ok: false,
        status: 400,
        error: 'Nieprawidłowy format daty rozpoczęcia (startDate w formacie RRRR-MM-DD).',
      };
    }
    startDate = body.startDate.trim();
  }

  const earlyWarnings: string[] = [];
  let dueDate: string;
  if (body.dueDate !== undefined && body.dueDate !== null && body.dueDate !== '') {
    if (!isValidIsoDate(body.dueDate)) {
      return {
        ok: false,
        status: 400,
        error: 'Nieprawidłowy format terminu zakończenia (dueDate w formacie RRRR-MM-DD).',
      };
    }
    dueDate = body.dueDate.trim();
    if (dueDate < startDate) {
      return {
        ok: false,
        status: 400,
        error: 'Termin zakończenia (dueDate) nie może być wcześniejszy niż data rozpoczęcia (startDate).',
      };
    }
  } else if (tender.executionDate && isValidIsoDate(tender.executionDate)) {
    const trimmedExec = tender.executionDate.trim();
    if (trimmedExec >= startDate) {
      dueDate = trimmedExec;
    } else if (typeof opts.templateDurationDays === 'number' && opts.templateDurationDays >= 1) {
      dueDate = addDaysIso(startDate, Math.max(0, Math.round(opts.templateDurationDays) - 1));
      earlyWarnings.push(
        `Termin wykonania z przetargu (${trimmedExec}) jest wcześniejszy niż data rozpoczęcia (${startDate}); użyto czasu trwania szablonu.`
      );
    } else {
      dueDate = addDaysIso(startDate, 30);
      earlyWarnings.push(
        `Termin wykonania z przetargu (${trimmedExec}) jest wcześniejszy niż data rozpoczęcia (${startDate}); ustawiono domyślne 30 dni.`
      );
    }
  } else if (typeof opts.templateDurationDays === 'number' && opts.templateDurationDays >= 1) {
    dueDate = addDaysIso(startDate, Math.max(0, Math.round(opts.templateDurationDays) - 1));
  } else {
    dueDate = addDaysIso(startDate, 30);
  }

  const diffDays = Math.round(
    (parseIsoDate(dueDate).getTime() - parseIsoDate(startDate).getTime()) / (24 * 60 * 60 * 1000)
  );
  const durationDays = Math.max(1, diffDays);

  // Stawka VAT
  let requestedVatRate: number | undefined;
  if (body.vatRate !== undefined && body.vatRate !== null) {
    if (
      typeof body.vatRate !== 'number' ||
      !Number.isFinite(body.vatRate) ||
      body.vatRate < 0 ||
      body.vatRate > 100 ||
      Number(body.vatRate.toFixed(2)) !== body.vatRate
    ) {
      return {
        ok: false,
        status: 400,
        error: 'Nieprawidłowa stawka VAT (dozwolone 0–100%, maks. 2 miejsca po przecinku).',
      };
    }
    requestedVatRate = body.vatRate;
  }

  const isVatExempt = selectedCompany?.vatPayer === false;
  const defaultVatRate = resolveDefaultVatRate(opts.vatRates);
  const effectiveVatRate = isVatExempt ? 0 : (requestedVatRate ?? defaultVatRate);
  const configuredTypes = normalizeProjectTypes(opts.projectTypes);

  const copiedMilestones: ProjectMilestone[] | undefined =
    Array.isArray(winner.components) && winner.components.length > 0
      ? winner.components.map((c) => {
          const rawAmount = roundMoney(c.amount);
          const amountNet = isVatExempt
            ? rawAmount
            : tender.priceBasis === 'net'
              ? rawAmount
              : calcNetFromGross(rawAmount, effectiveVatRate);
          const amountGross = isVatExempt
            ? rawAmount
            : tender.priceBasis === 'net'
              ? calcGrossFromNet(rawAmount, effectiveVatRate)
              : rawAmount;
          const { typeId, subtypeId } = resolveTypeAndSubtypeBySubtypeId(
            c.subtypeId,
            configuredTypes
          );
          return {
            id: c.id,
            name: c.name,
            ...(typeId ? { typeId } : {}),
            ...(subtypeId ? { subtypeId } : {}),
            amountNet,
            amountGross,
            isAccepted: false,
            ...(c.notes ? { notes: c.notes } : {}),
            source: 'tender',
          };
        })
      : undefined;

  let projectValue: number | undefined;
  let projectValueGross: number | undefined;
  if (copiedMilestones && copiedMilestones.length > 0) {
    projectValue = roundMoney(copiedMilestones.reduce((sum, m) => sum + m.amountNet, 0));
    projectValueGross = isVatExempt
      ? projectValue
      : roundMoney(copiedMilestones.reduce((sum, m) => sum + m.amountGross, 0));
  } else if (typeof winner.price === 'number' && Number.isFinite(winner.price)) {
    const sourceBaseAmount = roundMoney(winner.price);
    if (isVatExempt) {
      projectValue = sourceBaseAmount;
      projectValueGross = sourceBaseAmount;
    } else if (tender.priceBasis === 'net') {
      projectValue = sourceBaseAmount;
      projectValueGross = calcGrossFromNet(sourceBaseAmount, effectiveVatRate);
    } else {
      projectValueGross = sourceBaseAmount;
      projectValue = calcNetFromGross(sourceBaseAmount, effectiveVatRate);
    }
  }

  // Numer projektu RRRR-X_L (lub RRRR-NN gdy brak firmy)
  const scope: ProjectNumberingScope =
    opts.projectNumberingScope === 'company' ? 'company' : 'year';
  const parsedYear = Number(todayIso.slice(0, 4));
  const targetYear = Number.isInteger(parsedYear) && parsedYear >= 1900 ? parsedYear : new Date().getFullYear();
  let key: string;
  try {
    key = getNextProjectCode(
      projects,
      trashedProjects,
      companies,
      selectedCompany?.id,
      targetYear,
      scope
    );
  } catch (err: any) {
    return {
      ok: false,
      status: 400,
      error: err?.message || 'Nie udało się wygenerować numeru projektu.',
    };
  }

  // Opis projektu łączący description + url
  const descParts: string[] = [];
  if (tender.description && tender.description.trim()) {
    descParts.push(tender.description.trim());
  }
  if (tender.url && tender.url.trim()) {
    descParts.push(`Link do postępowania: ${tender.url.trim()}`);
  }
  const description = descParts.join('\n\n');

  let resolvedTypeId: string | undefined;
  if (body.typeId !== undefined && body.typeId !== null && body.typeId !== '') {
    if (typeof body.typeId !== 'string' || !body.typeId.trim()) {
      return { ok: false, status: 400, error: 'Nieprawidłowy identyfikator rodzaju projektu.' };
    }
    const rawTypeId = body.typeId.trim();
    if (!configuredTypes.some((t) => t.id === rawTypeId)) {
      return { ok: false, status: 400, error: 'Wybrany rodzaj projektu nie istnieje w konfiguracji.' };
    }
    resolvedTypeId = rawTypeId;
  } else if (
    body.typeId === undefined &&
    typeof opts.templateTypeId === 'string' &&
    opts.templateTypeId.trim() &&
    configuredTypes.some((t) => t.id === opts.templateTypeId!.trim())
  ) {
    resolvedTypeId = opts.templateTypeId.trim();
  }

  let resolvedSubtypeId: string | undefined;
  if (body.subtypeId !== undefined && body.subtypeId !== null && body.subtypeId !== '') {
    if (typeof body.subtypeId !== 'string' || !body.subtypeId.trim()) {
      return { ok: false, status: 400, error: 'Nieprawidłowy identyfikator podrodzaju projektu.' };
    }
    const rawSubId = body.subtypeId.trim();
    if (!resolvedTypeId) {
      return { ok: false, status: 400, error: 'Podrodzaj projektu wymaga wybrania rodzaju projektu.' };
    }
    const parentType = configuredTypes.find((t) => t.id === resolvedTypeId);
    if (!parentType || !(parentType.subtypes || []).some((s) => s.id === rawSubId)) {
      return { ok: false, status: 400, error: 'Wybrany podrodzaj nie należy do wskazanego rodzaju projektu.' };
    }
    resolvedSubtypeId = rawSubId;
  }

  let resolvedShortName: string | undefined;
  if (body.shortName !== undefined && body.shortName !== null && body.shortName !== '') {
    if (typeof body.shortName !== 'string') {
      return { ok: false, status: 400, error: 'Nazwa skrócona projektu musi być tekstem.' };
    }
    const trimmedShort = body.shortName.trim();
    if (trimmedShort.length > SHORT_NAME_MAX) {
      return {
        ok: false,
        status: 400,
        error: `Nazwa skrócona projektu nie może przekraczać ${SHORT_NAME_MAX} znaków.`,
      };
    }
    if (trimmedShort) {
      resolvedShortName = trimmedShort;
    }
  }

  const copiedDeliverables = copyTemplateDeliverablesToProject(opts.templateDeliverables);

  const idFactory = opts.idFactory ?? (() => globalThis.crypto.randomUUID());

  const linkedClient =
    tender.clientId && Array.isArray(opts.clients)
      ? opts.clients.find((c) => c && c.id === tender.clientId)
      : undefined;

  const contractorsById = new Map<string, Contractor>();
  for (const ctr of Array.isArray(opts.contractors) ? opts.contractors : []) {
    if (ctr && ctr.id) contractorsById.set(ctr.id, ctr);
  }

  const selectedQuoteEntries: Array<{
    quote: TenderScopeQuote;
    offer: TenderSubcontractorOffer;
  }> = [];
  if (Array.isArray(tender.scopeQuotes)) {
    for (const quote of tender.scopeQuotes) {
      if (!quote || !quote.selectedOfferId || !Array.isArray(quote.offers)) continue;
      const selectedOffer = quote.offers.find((o) => o && o.id === quote.selectedOfferId);
      if (selectedOffer) {
        selectedQuoteEntries.push({ quote, offer: selectedOffer });
      }
    }
  }

  // 1. Jawne powiązania składowych podwykonawstwa z wybranymi wycenami branżowymi
  const consumedQuoteIndices = new Set<number>();
  const matchedQuoteIdxByCompId = new Map<string, number>();

  if (Array.isArray(winner.components)) {
    for (const comp of winner.components) {
      if (
        comp &&
        comp.kind === 'subcontract' &&
        comp.sourceScopeQuoteId &&
        comp.sourceOfferId
      ) {
        const idx = selectedQuoteEntries.findIndex(
          (entry, entryIdx) =>
            !consumedQuoteIndices.has(entryIdx) &&
            entry.quote.id === comp.sourceScopeQuoteId &&
            entry.offer.id === comp.sourceOfferId
        );
        if (idx !== -1) {
          consumedQuoteIndices.add(idx);
          matchedQuoteIdxByCompId.set(comp.id, idx);
        }
      }
    }
  }

  // 2. Koszty oraz wyceny kosztowe (type: 'koszt', isChosenOffer: true, linkedCostId) dla wybranych ofert podwykonawców
  const scopeQuoteCosts: CostItem[] = [];
  const costQuotations: QuotationItem[] = [];

  for (const { quote, offer } of selectedQuoteEntries) {
    const { typeId, subtypeId } = resolveTypeAndSubtypeBySubtypeId(quote.subtypeId, configuredTypes);
    const matchedContractor = offer.contractorId
      ? contractorsById.get(offer.contractorId)
      : undefined;
    const contractorId = matchedContractor?.id ?? offer.contractorId;
    const contractorName = matchedContractor?.name ?? offer.contractorName;
    const rawAmount = roundMoney(offer.amount);
    const offerBasis: TenderPriceBasis =
      offer.basis === 'net' || offer.basis === 'gross' ? offer.basis : tender.priceBasis;
    const amountNet = isVatExempt
      ? rawAmount
      : offerBasis === 'net'
        ? rawAmount
        : calcNetFromGross(rawAmount, effectiveVatRate);
    const amountGross = isVatExempt
      ? rawAmount
      : offerBasis === 'net'
        ? calcGrossFromNet(rawAmount, effectiveVatRate)
        : rawAmount;
    const combinedNotes = [quote.notes, offer.notes].filter(Boolean).join(' — ');
    const costId = `cost-${idFactory().slice(0, 12)}`;
    const quotId = `quot-${idFactory().slice(0, 12)}`;

    scopeQuoteCosts.push({
      id: costId,
      projectId: '',
      title: quote.name,
      category: 'podwykonawca',
      amountNet,
      amountGross,
      vatRate: effectiveVatRate,
      ...(contractorId ? { contractorId } : {}),
      ...(contractorName ? { contractorName } : {}),
      orderStatus: 'planned',
      date: startDate,
      status: 'planned',
      sourceQuotationId: quotId,
      ...(typeId ? { typeId } : {}),
      ...(subtypeId ? { subtypeId } : {}),
      ...(combinedNotes ? { notes: combinedNotes } : {}),
    } satisfies CostItem);

    costQuotations.push({
      id: quotId,
      title: quote.name,
      ...(contractorName ? { companyName: contractorName } : {}),
      type: 'koszt',
      isSelected: true,
      taxType: isVatExempt ? 'zwolniony' : offerBasis === 'gross' ? 'brutto' : 'netto',
      quantity: 1,
      unit: 'kpl',
      unitPriceNet: amountNet,
      unitPriceGross: amountGross,
      vatRate: effectiveVatRate,
      totalNet: amountNet,
      totalGross: amountGross,
      status: 'accepted',
      isChosenOffer: true,
      linkedCostId: costId,
      ...(contractorId ? { contractorId } : {}),
      ...(combinedNotes ? { notes: combinedNotes } : {}),
    } satisfies QuotationItem);
  }

  // 3. Fallback heurystyczny dla niepowiązanych składowych kind='subcontract' (zgodność ze starszymi przetargami)
  const findHeuristicMatchedQuoteIdx = (comp: TenderPriceComponent): number => {
    const compNameKey = normalizeTenderSearchText(comp.name).replace(/\s+/g, ' ');
    for (let idx = 0; idx < selectedQuoteEntries.length; idx++) {
      if (consumedQuoteIndices.has(idx)) continue;
      const { quote, offer } = selectedQuoteEntries[idx];
      const contractorsCompatible =
        !comp.contractorId || !offer.contractorId || comp.contractorId === offer.contractorId;
      if (!contractorsCompatible) continue;

      const quoteNameKey = normalizeTenderSearchText(quote.name).replace(/\s+/g, ' ');
      const sameName = Boolean(compNameKey && compNameKey === quoteNameKey);
      const sameSubtype = Boolean(comp.subtypeId && quote.subtypeId && comp.subtypeId === quote.subtypeId);
      if (sameName || sameSubtype) {
        consumedQuoteIndices.add(idx);
        return idx;
      }
    }
    return -1;
  };

  const componentSubcontractCosts: CostItem[] = [];
  if (Array.isArray(winner.components) && winner.components.length > 0) {
    for (const c of winner.components) {
      if (!c || c.kind !== 'subcontract') continue;
      if (matchedQuoteIdxByCompId.has(c.id)) continue;

      if (!c.sourceScopeQuoteId) {
        const heuristicIdx = findHeuristicMatchedQuoteIdx(c);
        if (heuristicIdx !== -1) {
          matchedQuoteIdxByCompId.set(c.id, heuristicIdx);
          continue;
        }
      }

      const { typeId, subtypeId } = resolveTypeAndSubtypeBySubtypeId(c.subtypeId, configuredTypes);
      const matchedContractor = c.contractorId ? contractorsById.get(c.contractorId) : undefined;
      const resolvedContractorName =
        matchedContractor?.name ?? (!c.contractorId ? c.contractorName : undefined);
      const costId = `cost-${idFactory().slice(0, 12)}`;
      componentSubcontractCosts.push({
        id: costId,
        projectId: '',
        title: c.name,
        category: 'podwykonawca',
        amountNet: 0,
        amountGross: 0,
        vatRate: effectiveVatRate,
        ...(matchedContractor
          ? { contractorId: matchedContractor.id, contractorName: matchedContractor.name }
          : c.contractorId
            ? {
                contractorId: c.contractorId,
                ...(c.contractorName ? { contractorName: c.contractorName } : {}),
              }
            : resolvedContractorName
              ? { contractorName: resolvedContractorName }
              : {}),
        orderStatus: 'planned',
        date: startDate,
        status: 'planned',
        ...(typeId ? { typeId } : {}),
        ...(subtypeId ? { subtypeId } : {}),
        ...(c.notes ? { notes: c.notes } : {}),
      } satisfies CostItem);
    }
  }

  // 4. Częściowe wyceny dla klienta (type: 'przychod') ze składowych naszej oferty
  const revenueQuotations: QuotationItem[] = [];
  if (Array.isArray(winner.components) && winner.components.length > 0) {
    for (const c of winner.components) {
      if (!c) continue;
      const rawAmount = roundMoney(c.amount);
      const amountNet = isVatExempt
        ? rawAmount
        : tender.priceBasis === 'net'
          ? rawAmount
          : calcNetFromGross(rawAmount, effectiveVatRate);
      const amountGross = isVatExempt
        ? rawAmount
        : tender.priceBasis === 'net'
          ? calcGrossFromNet(rawAmount, effectiveVatRate)
          : rawAmount;

      const matchedIdx = matchedQuoteIdxByCompId.get(c.id);
      const matchedOffer = matchedIdx !== undefined ? selectedQuoteEntries[matchedIdx]?.offer : undefined;
      const resolvedContractorId =
        c.kind === 'subcontract' ? matchedOffer?.contractorId ?? c.contractorId : undefined;
      const validRevContractorId =
        resolvedContractorId && (contractorsById.size === 0 || contractorsById.has(resolvedContractorId))
          ? resolvedContractorId
          : undefined;

      revenueQuotations.push({
        id: `quot-${idFactory().slice(0, 12)}`,
        title: c.name,
        type: 'przychod',
        isSelected: true,
        taxType: isVatExempt ? 'zwolniony' : tender.priceBasis === 'gross' ? 'brutto' : 'netto',
        quantity: 1,
        unit: 'kpl',
        unitPriceNet: amountNet,
        unitPriceGross: amountGross,
        vatRate: effectiveVatRate,
        totalNet: amountNet,
        totalGross: amountGross,
        status: 'draft',
        ...(validRevContractorId ? { contractorId: validRevContractorId } : {}),
        ...(c.notes ? { notes: c.notes } : {}),
      } satisfies QuotationItem);
    }
  }

  const subcontractCosts: CostItem[] = [...scopeQuoteCosts, ...componentSubcontractCosts];
  const copiedQuotations: QuotationItem[] = [...costQuotations, ...revenueQuotations];

  if (subcontractCosts.length > FINANCE_ARRAY_LIMITS.costs) {
    return {
      ok: false,
      status: 400,
      error: `Przekroczono limit ${FINANCE_ARRAY_LIMITS.costs} pozycji kosztów w projekcie.`,
    };
  }
  if (copiedQuotations.length > FINANCE_ARRAY_LIMITS.quotations) {
    return {
      ok: false,
      status: 400,
      error: `Przekroczono limit ${FINANCE_ARRAY_LIMITS.quotations} pozycji wycen w projekcie.`,
    };
  }

  const warnings: string[] = [...earlyWarnings];
  if (
    revenueQuotations.length > 0 &&
    typeof winner.price === 'number' &&
    Number.isFinite(winner.price)
  ) {
    const winnerPriceRounded = roundMoney(winner.price);
    const winnerPriceGrosze = toGrosze(winnerPriceRounded);
    const revenueSumGrosze = revenueQuotations.reduce((acc, q) => {
      if (isVatExempt) return acc + toGrosze(q.totalNet);
      return acc + toGrosze(tender.priceBasis === 'net' ? q.totalNet : q.totalGross);
    }, 0);
    if (Math.abs(revenueSumGrosze - winnerPriceGrosze) > COMPONENT_SUM_TOLERANCE_GROSZE) {
      warnings.push(
        `Suma wycen przychodowych (${formatMoney(fromGrosze(revenueSumGrosze))} zł) różni się od ceny zwycięskiej oferty (${formatMoney(winnerPriceRounded)} zł).`
      );
    }
  }

  let copiedPaymentTranches: PaymentTranche[] | undefined;
  if (Array.isArray(tender.plannedPayments) && tender.plannedPayments.length > 0) {
    const convertAmount = (rawAmt: number): { amountNet: number; amountGross: number } => {
      const rounded = roundMoney(rawAmt);
      if (isVatExempt) {
        return { amountNet: rounded, amountGross: rounded };
      }
      if (tender.priceBasis === 'net') {
        return {
          amountNet: rounded,
          amountGross: calcGrossFromNet(rounded, effectiveVatRate),
        };
      }
      return {
        amountNet: calcNetFromGross(rounded, effectiveVatRate),
        amountGross: rounded,
      };
    };

    copiedPaymentTranches = tender.plannedPayments.map((pp) => {
      const { amountNet, amountGross } = convertAmount(pp.amount);
      return {
        id: `tranche-${idFactory().slice(0, 12)}`,
        title: pp.title,
        amountNet,
        amountGross,
        ...(pp.dueDate && isValidIsoDate(pp.dueDate) ? { dueDate: pp.dueDate.trim() } : {}),
        isPaid: false,
      };
    });

    if (typeof winner.price === 'number' && Number.isFinite(winner.price)) {
      const plannedSumGrosze = tender.plannedPayments.reduce(
        (sum, pp) => sum + toGrosze(roundMoney(pp.amount)),
        0
      );
      const winnerPriceGrosze = toGrosze(roundMoney(winner.price));
      const remainderGrosze = winnerPriceGrosze - plannedSumGrosze;
      if (remainderGrosze > COMPONENT_SUM_TOLERANCE_GROSZE) {
        const { amountNet, amountGross } = convertAmount(fromGrosze(remainderGrosze));
        copiedPaymentTranches.push({
          id: `tranche-${idFactory().slice(0, 12)}`,
          title: 'Pozostała kwota',
          amountNet,
          amountGross,
          ...(tender.executionDate && isValidIsoDate(tender.executionDate)
            ? { dueDate: tender.executionDate.trim() }
            : {}),
          isPaid: false,
        });
      }
    }
  }

  const projectId = idFactory();
  for (const sc of subcontractCosts) {
    sc.projectId = projectId;
  }

  const project: Project = {
    id: projectId,
    key,
    ...(selectedCompany ? { companyId: selectedCompany.id } : {}),
    name: tender.name,
    ...(resolvedShortName ? { shortName: resolvedShortName } : {}),
    ...(resolvedTypeId ? { typeId: resolvedTypeId } : {}),
    ...(resolvedSubtypeId ? { subtypeId: resolvedSubtypeId } : {}),
    description,
    priority: getDefaultProjectPriorityId(opts.projectPriorities),
    status: getDefaultProjectStatusId(opts.projectStatuses),
    startDate,
    dueDate,
    durationDays,
    progress: 0,
    ...(projectValue !== undefined ? { projectValue } : {}),
    ...(projectValueGross !== undefined ? { projectValueGross } : {}),
    projectVatRate: effectiveVatRate,
    ownerId: callerId,
    memberIds: [callerId],
    color: '#3b82f6',
    ...(tender.clientId ? { clientId: tender.clientId } : {}),
    clientName: linkedClient ? linkedClient.name : tender.contractingAuthority,
    sourceTenderId: tender.id,
    ...(copiedDeliverables.length > 0 ? { deliverables: copiedDeliverables } : {}),
    ...(copiedMilestones && copiedMilestones.length > 0
      ? { milestones: copiedMilestones, valueFromMilestones: true }
      : {}),
    ...(copiedQuotations.length > 0 ? { quotations: copiedQuotations } : {}),
    ...(subcontractCosts.length > 0 ? { costs: subcontractCosts } : {}),
    ...(copiedPaymentTranches && copiedPaymentTranches.length > 0
      ? { paymentTranches: copiedPaymentTranches }
      : {}),
    revision: 1,
  };

  if (linkedClient) {
    applyClientCopyToProject(project, linkedClient);
  }

  return {
    ok: true,
    project,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export type TenderScheduleDateKind = 'submission' | 'resolution' | 'execution';

export interface TenderScheduleMilestone {
  kind: TenderScheduleDateKind;
  label: string;
  date: string;
}

export interface TenderScheduleItem {
  id: string;
  name: string;
  referenceNumber?: string;
  companyId?: string;
  participation: TenderParticipation;
  participationLabel: 'Startujemy' | 'Obserwujemy';
  submissionDeadline?: string;
  resolutionDate?: string;
  executionDate?: string;
  dates: TenderScheduleMilestone[];
}

export function buildTenderScheduleItems(
  tenders: readonly Tender[] | null | undefined
): TenderScheduleItem[] {
  if (!Array.isArray(tenders)) return [];

  const items: TenderScheduleItem[] = [];
  for (const tender of tenders) {
    if (!tender || tender.status !== 'announced') continue;
    if (typeof tender.id !== 'string' || !tender.id.trim()) continue;
    if (typeof tender.name !== 'string' || !tender.name.trim()) continue;

    const participation: TenderParticipation =
      tender.participation === 'watching' ? 'watching' : 'bidding';
    const participationLabel = participation === 'watching' ? 'Obserwujemy' : 'Startujemy';

    const submissionDeadline =
      typeof tender.submissionDeadline === 'string' && isValidIsoDate(tender.submissionDeadline)
        ? tender.submissionDeadline.trim()
        : undefined;
    const resolutionDate =
      typeof tender.resolutionDate === 'string' && isValidIsoDate(tender.resolutionDate)
        ? tender.resolutionDate.trim()
        : undefined;
    const executionDate =
      typeof tender.executionDate === 'string' && isValidIsoDate(tender.executionDate)
        ? tender.executionDate.trim()
        : undefined;

    const dates: TenderScheduleMilestone[] = [];
    if (submissionDeadline) {
      dates.push({ kind: 'submission', label: 'Składanie ofert', date: submissionDeadline });
    }
    if (resolutionDate) {
      dates.push({ kind: 'resolution', label: 'Rozstrzygnięcie', date: resolutionDate });
    }
    if (executionDate) {
      dates.push({ kind: 'execution', label: 'Planowane wykonanie', date: executionDate });
    }

    items.push({
      id: tender.id.trim(),
      name: tender.name.trim(),
      ...(typeof tender.referenceNumber === 'string' && tender.referenceNumber.trim()
        ? { referenceNumber: tender.referenceNumber.trim() }
        : {}),
      ...(typeof tender.companyId === 'string' && tender.companyId.trim()
        ? { companyId: tender.companyId.trim() }
        : {}),
      participation,
      participationLabel,
      ...(submissionDeadline ? { submissionDeadline } : {}),
      ...(resolutionDate ? { resolutionDate } : {}),
      ...(executionDate ? { executionDate } : {}),
      dates,
    });
  }

  items.sort((a, b) => {
    const aKey = a.submissionDeadline || a.resolutionDate || a.executionDate || '9999-12-31';
    const bKey = b.submissionDeadline || b.resolutionDate || b.executionDate || '9999-12-31';
    const cmp = aKey.localeCompare(bKey);
    if (cmp !== 0) return cmp;
    return a.name.localeCompare(b.name, 'pl', { sensitivity: 'base' });
  });

  return items;
}

