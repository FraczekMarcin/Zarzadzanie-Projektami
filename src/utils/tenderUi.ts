import type {
  Company,
  Tender,
  TenderParticipation,
  TenderPriceBasis,
  TenderPriceComponentKind,
  TenderScopeQuote,
  TenderStatus,
  TenderSubcontractorOffer,
  User,
} from '../types/index.js';
import {
  computeScopeQuotesBalance,
  MAX_OFFERS_PER_SCOPE_QUOTE,
  MAX_SCOPE_QUOTES,
  resolveComponentFromScopeQuote,
  TENDER_MONEY_MAX,
  TENDER_STRING_LIMITS,
  type ComputedBidder,
  type ComputedScopeQuote,
  type ComputedScopeSubcontractorOffer,
  type TenderComponentMedianStats,
  type TenderComponentUnitStats,
  type TenderDetail,
  type TenderListItem,
  type TenderScopeQuotesBalance,
  type TenderSortKey,
  type TenderSortOrder,
  type TenderSummary,
} from './tenders.js';
import {
  formatMoney,
  formatQuantity,
  fromGrosze,
  parseMoney,
  roundMoney,
  toGrosze,
} from './money.js';
import {
  can,
  canUserUseCompanyPermission,
  PermissionUserLike,
} from './permissions.js';

export {
  computeScopeQuotesBalance,
  MAX_OFFERS_PER_SCOPE_QUOTE,
  MAX_SCOPE_QUOTES,
  resolveComponentFromScopeQuote,
  TENDER_MONEY_MAX,
  TENDER_STRING_LIMITS,
};

export type {
  ComputedBidder,
  ComputedScopeQuote,
  ComputedScopeSubcontractorOffer,
  TenderComponentMedianStats,
  TenderComponentUnitStats,
  TenderDetail,
  TenderListItem,
  TenderScopeQuotesBalance,
  TenderSortKey,
  TenderSortOrder,
  TenderSummary,
};

export const SCOPE_QUOTE_NAME_SUGGESTIONS = [
  'Mapa do celów projektowych',
  'Geologia',
  'Elektryka',
  'Sanitarna',
  'Drogowa',
  'Konstrukcja',
] as const;

export interface TenderListResponse {
  items: TenderListItem[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  summary: TenderSummary;
}

export interface TenderFilterState {
  q: string;
  authority: string;
  clientId: string;
  companyId?: string;
  status: '' | TenderStatus;
  from: string;
  to: string;
  ourOnly: boolean;
  won: boolean;
  minPrice: string;
  maxPrice: string;
}

export const INITIAL_TENDER_FILTERS: TenderFilterState = {
  q: '',
  authority: '',
  clientId: '',
  status: '',
  from: '',
  to: '',
  ourOnly: false,
  won: false,
  minPrice: '',
  maxPrice: '',
};

export const TENDER_STATUS_LABELS: Record<TenderStatus, string> = {
  announced: 'Ogłoszony',
  resolved: 'Rozstrzygnięty',
  cancelled: 'Unieważniony',
};

export const TENDER_PRICE_BASIS_LABELS: Record<TenderPriceBasis, string> = {
  net: 'Netto',
  gross: 'Brutto',
};

export const TENDER_PARTICIPATION_LABELS: Record<TenderParticipation, string> = {
  bidding: 'Startujemy',
  watching: 'Obserwujemy',
};

export const TENDER_WATCHING_COPY_HINT =
  'Zmień udział na »Startujemy«, aby go wygrać';

export const TENDER_VAT_LIMIT_NOT_COUNTED_TEXT = 'Nie wlicza się do limitu';

export interface TenderVatLimitMode {
  countsTowardLimit: boolean;
  notCountedReason: string | null;
}

export function resolveTenderCompanyDisplay(
  tender: Pick<Tender, 'companyId' | 'bidders'> | null | undefined,
  companies: readonly Company[] | ReadonlyMap<string, Company>
): Company | undefined {
  if (!tender) return undefined;
  const ourBidder = Array.isArray(tender.bidders)
    ? tender.bidders.find((b) => b && b.isOurs && !b.isDisqualified) ||
      tender.bidders.find((b) => b && b.isOurs)
    : undefined;
  const targetId =
    (typeof tender.companyId === 'string' && tender.companyId.trim()) ||
    (typeof ourBidder?.companyId === 'string' && ourBidder.companyId.trim()) ||
    '';
  if (!targetId) return undefined;
  if (companies instanceof Map) {
    return companies.get(targetId);
  }
  return (companies as readonly Company[]).find((c) => c && c.id === targetId);
}

export function resolveTenderVatLimitMode(
  company: Pick<Company, 'vatPayer'> | null | undefined,
  participation: TenderParticipation | null | undefined
): TenderVatLimitMode {
  if (participation === 'watching') {
    return {
      countsTowardLimit: false,
      notCountedReason: `${TENDER_VAT_LIMIT_NOT_COUNTED_TEXT} (tryb »Obserwujemy«).`,
    };
  }
  if (!company) {
    return {
      countsTowardLimit: false,
      notCountedReason: `${TENDER_VAT_LIMIT_NOT_COUNTED_TEXT} (brak przypisanej firmy).`,
    };
  }
  if (company.vatPayer !== false) {
    return {
      countsTowardLimit: false,
      notCountedReason: `${TENDER_VAT_LIMIT_NOT_COUNTED_TEXT} (firma jest płatnikiem VAT).`,
    };
  }
  return {
    countsTowardLimit: true,
    notCountedReason: null,
  };
}

export const COMMON_SCOPE_UNITS = ['km', 'm', 'm2', 'm3', 'ha', 'szt.', 'kpl.'] as const;

export function canAccessTenders(
  user: PermissionUserLike | null | undefined
): boolean {
  return Boolean(
    user &&
      (can(user, 'tenders.view') || canUserUseCompanyPermission(user, 'tenders.view'))
  );
}

export function canEditTender(
  user: PermissionUserLike | null | undefined,
  tender?: { createdBy?: string; companyId?: string } | null
): boolean {
  if (!user) return false;
  if (!tender) {
    return Boolean(
      can(user, 'tenders.edit') || canUserUseCompanyPermission(user, 'tenders.edit')
    );
  }
  return can(user, 'tenders.edit', { type: 'tender', tender });
}

export function canDeleteTender(
  user: (PermissionUserLike & { id?: string }) | null | undefined,
  tender: { createdBy?: string; companyId?: string } | null | undefined
): boolean {
  if (!user || !tender) return false;
  if (!can(user, 'tenders.edit', { type: 'tender', tender })) return false;
  if (user.role === 'admin') return true;
  return Boolean(tender.createdBy && user.id && tender.createdBy === user.id);
}

export function formatTenderPln(
  value: number | null | undefined,
  emptyAs: string = '—'
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return emptyAs;
  }
  return `${formatMoney(value)} zł`;
}

export function formatTenderPercent(
  value: number | null | undefined,
  emptyAs: string = '—'
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return emptyAs;
  }
  const rounded = roundMoney(value);
  return `${rounded.toFixed(2).replace('.', ',')}%`;
}

export function formatTenderScope(
  quantity: number | null | undefined,
  unit: string | null | undefined,
  emptyAs: string = '—'
): string {
  if (quantity === null || quantity === undefined || !Number.isFinite(quantity) || quantity <= 0) {
    return emptyAs;
  }
  const qtyStr = formatQuantity(quantity);
  const trimmedUnit = typeof unit === 'string' ? unit.trim() : '';
  return trimmedUnit ? `${qtyStr} ${trimmedUnit}` : qtyStr;
}

export function formatTenderPricePerUnit(
  value: number | null | undefined,
  unit: string | null | undefined,
  emptyAs: string = '—'
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return emptyAs;
  }
  const trimmedUnit = typeof unit === 'string' ? unit.trim() : '';
  return `${formatMoney(value)} zł/${trimmedUnit || 'jedn.'}`;
}

export function isValidTenderHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function computeLiveBidderPreview(
  price: number | null,
  scopeQuantity: number | null,
  authorityBudget: number | null
): { pricePerUnit: number | null; pctOfBudget: number | null } {
  if (price === null || !Number.isFinite(price)) {
    return { pricePerUnit: null, pctOfBudget: null };
  }
  const pricePerUnit =
    scopeQuantity !== null && Number.isFinite(scopeQuantity) && scopeQuantity > 0
      ? roundMoney(price / scopeQuantity)
      : null;
  const pctOfBudget =
    authorityBudget !== null && Number.isFinite(authorityBudget) && authorityBudget > 0
      ? roundMoney((price / authorityBudget) * 100)
      : null;
  return { pricePerUnit, pctOfBudget };
}

export function sortComputedBiddersForDetail(bidders: ComputedBidder[]): ComputedBidder[] {
  return [...bidders].sort((a, b) => {
    const aDisq = Boolean(a.isDisqualified);
    const bDisq = Boolean(b.isDisqualified);
    if (aDisq !== bDisq) return aDisq ? 1 : -1;

    const aHasPrice = typeof a.price === 'number' && Number.isFinite(a.price);
    const bHasPrice = typeof b.price === 'number' && Number.isFinite(b.price);
    if (aHasPrice !== bHasPrice) return aHasPrice ? -1 : 1;

    if (aHasPrice && bHasPrice && a.price !== b.price) {
      return (a.price as number) - (b.price as number);
    }

    return a.name.localeCompare(b.name, 'pl', { sensitivity: 'base' });
  });
}

export function buildTenderQueryParams(
  filters: TenderFilterState,
  sort: TenderSortKey,
  order: TenderSortOrder,
  page: number,
  pageSize: number
): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.q.trim()) params.set('q', filters.q.trim());
  if (filters.clientId?.trim()) params.set('clientId', filters.clientId.trim());
  if (filters.companyId?.trim() && filters.companyId.trim() !== 'all') {
    params.set('companyId', filters.companyId.trim());
  }
  if (filters.authority.trim()) params.set('authority', filters.authority.trim());
  if (filters.status) params.set('status', filters.status);
  if (filters.from.trim()) params.set('from', filters.from.trim());
  if (filters.to.trim()) params.set('to', filters.to.trim());
  if (filters.ourOnly) params.set('ourOnly', 'true');
  if (filters.won) params.set('won', 'true');
  if (filters.minPrice.trim()) {
    params.set('minPrice', filters.minPrice.trim().replace(',', '.').replace(/\s+/g, ''));
  }
  if (filters.maxPrice.trim()) {
    params.set('maxPrice', filters.maxPrice.trim().replace(',', '.').replace(/\s+/g, ''));
  }
  params.set('sort', sort);
  params.set('order', order);
  params.set('page', String(page));
  params.set('pageSize', String(pageSize));
  return params;
}

/**
 * Zabezpieczenie przed wstrzyknięciem formuł w Excelu / Calc (CWE-1236):
 * komórki zaczynające się od =, +, -, @ (lub wiodących białych znaków przed nimi) poprzedzamy apostrofem '.
 */
export function sanitizeTenderCsvFormula(value: string): string {
  if (!value) return '';
  const firstChar = value.charAt(0);
  if (
    firstChar === '=' ||
    firstChar === '+' ||
    firstChar === '-' ||
    firstChar === '@'
  ) {
    return `'${value}`;
  }
  const trimmedStart = value.replace(/^[\s\t\r\n]+/, '');
  if (
    trimmedStart &&
    (trimmedStart.startsWith('=') ||
      trimmedStart.startsWith('+') ||
      trimmedStart.startsWith('-') ||
      trimmedStart.startsWith('@'))
  ) {
    return `'${value}`;
  }
  return value;
}

export function formatTenderCsvCell(value: string): string {
  const safe = sanitizeTenderCsvFormula(String(value ?? ''));
  if (
    safe.includes(';') ||
    safe.includes('"') ||
    safe.includes('\n') ||
    safe.includes('\r')
  ) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function formatCsvDecimal(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return '';
  }
  const rounded = Object.is(value, -0) ? 0 : roundMoney(value);
  return rounded.toFixed(2).replace('.', ',');
}

function formatCsvQty(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return '';
  }
  return formatQuantity(value);
}

export function exportTendersCsv(
  items: TenderListItem[],
  companies: Company[] = []
): string {
  const companyMap = new Map(companies.map((c) => [c.id, c]));
  const headers = [
    'Nazwa',
    'Zamawiający',
    'Numer referencyjny',
    'Status',
    'Podstawa cen',
    'Data ogłoszenia',
    'Termin składania',
    'Data rozstrzygnięcia',
    'Cena zamawiającego',
    'Zakres (ilość)',
    'Jednostka',
    'Cena zwycięzcy',
    'Nasza oferta',
    'Nasze miejsce',
    'Firma naszej oferty',
    'Cena/jednostkę (zwycięzca)',
    'Nasza cena/jednostkę',
    '% ceny zamawiającego',
    'Liczba ofert',
    'Wygrany przez nas',
    'Link',
    'Składowe naszej oferty',
  ];

  const lines: string[] = [headers.map(formatTenderCsvCell).join(';')];

  for (const item of items) {
    const ourBidder = Array.isArray(item.bidders)
      ? item.bidders.find((b) => b.isOurs)
      : undefined;
    const ourCompany = ourBidder?.companyId
      ? companyMap.get(ourBidder.companyId)
      : undefined;
    const ourCompanyLabel = ourCompany
      ? `${ourCompany.letter} - ${ourCompany.name}`
      : '';
    const ourComponentsLabel = Array.isArray(ourBidder?.components) && ourBidder.components.length > 0
      ? ourBidder.components
          .map(
            (c) =>
              `${c.name}: ${formatCsvDecimal(c.amount)} zł (${c.kind === 'subcontract' ? 'Podwykonawstwo' : 'Własne'})`
          )
          .join(' | ')
      : '';

    const cells = [
      item.name || '',
      item.contractingAuthority || '',
      item.referenceNumber || '',
      TENDER_STATUS_LABELS[item.status] || item.status,
      TENDER_PRICE_BASIS_LABELS[item.priceBasis] || item.priceBasis,
      item.announcementDate || '',
      item.submissionDeadline || '',
      item.resolutionDate || '',
      formatCsvDecimal(item.authorityBudget),
      formatCsvQty(item.scopeQuantity),
      item.scopeUnit || '',
      formatCsvDecimal(item.winnerPrice),
      formatCsvDecimal(item.ourPrice),
      item.ourRank !== null && item.ourRank !== undefined ? String(item.ourRank) : '',
      ourCompanyLabel,
      formatCsvDecimal(item.winnerPricePerUnit),
      formatCsvDecimal(item.ourPricePerUnit),
      formatCsvDecimal(item.winnerToBudgetPct),
      String(item.biddersCount ?? 0),
      item.wonByUs ? 'Tak' : 'Nie',
      item.url || '',
      ourComponentsLabel,
    ];

    lines.push(cells.map(formatTenderCsvCell).join(';'));
  }

  return `\uFEFF${lines.join('\r\n')}`;
}

export interface DraftScopeOfferInput {
  id: string;
  contractorId?: string;
  contractorName?: string;
  amountText: string;
  validUntil?: string;
  notes?: string;
}

export interface DraftScopeQuoteInput {
  id: string;
  name: string;
  subtypeId?: string;
  proposedPriceText: string;
  notes?: string;
  offers: DraftScopeOfferInput[];
  selectedOfferId?: string;
}

export interface DraftBidderInput {
  id: string;
  isOurs: boolean;
  isDisqualified?: boolean;
  priceText: string;
  components?: Array<{
    name?: string;
    kind: TenderPriceComponentKind;
    amountText: string;
    sourceScopeQuoteId?: string;
    sourceOfferId?: string;
  }>;
}

export interface DraftScopeQuoteCheapestInfo {
  cheapestOfferIds: Set<string>;
  cheapestAmount: number | null;
  selectedAmount: number | null;
  differenceSelectedVsCheapest: number | null;
}

export function analyzeDraftScopeQuote(
  quote: DraftScopeQuoteInput
): DraftScopeQuoteCheapestInfo {
  const validOffers: Array<{ id: string; amount: number; grosze: number }> = [];
  for (const offer of quote.offers || []) {
    if (!offer || !offer.amountText.trim()) continue;
    const parsed = parseMoney(offer.amountText);
    if (parsed !== null && Number.isFinite(parsed) && parsed >= 0) {
      validOffers.push({
        id: offer.id,
        amount: parsed,
        grosze: toGrosze(parsed),
      });
    }
  }

  let cheapestGrosze: number | null = null;
  for (const vo of validOffers) {
    if (cheapestGrosze === null || vo.grosze < cheapestGrosze) {
      cheapestGrosze = vo.grosze;
    }
  }

  const cheapestOfferIds = new Set<string>();
  if (cheapestGrosze !== null) {
    for (const vo of validOffers) {
      if (vo.grosze === cheapestGrosze) {
        cheapestOfferIds.add(vo.id);
      }
    }
  }

  const cheapestAmount = cheapestGrosze !== null ? fromGrosze(cheapestGrosze) : null;
  const selectedValid = quote.selectedOfferId
    ? validOffers.find((vo) => vo.id === quote.selectedOfferId)
    : undefined;
  const selectedAmount = selectedValid ? selectedValid.amount : null;
  const differenceSelectedVsCheapest =
    selectedValid && cheapestGrosze !== null
      ? fromGrosze(selectedValid.grosze - cheapestGrosze)
      : null;

  return {
    cheapestOfferIds,
    cheapestAmount,
    selectedAmount,
    differenceSelectedVsCheapest,
  };
}

export function computeDraftScopeQuotesBalance(input: {
  priceBasis: TenderPriceBasis;
  bidders: DraftBidderInput[];
  scopeQuotes: DraftScopeQuoteInput[];
}): TenderScopeQuotesBalance {
  const mappedBidders = (input.bidders || []).map((b) => {
    const parsedPrice = b.priceText.trim() ? parseMoney(b.priceText) : null;
    const mappedComponents =
      b.isOurs && Array.isArray(b.components)
        ? b.components.map((c, idx) => ({
            id: `draft-comp-${idx}`,
            name: c.name?.trim() || `Pozycja ${idx + 1}`,
            kind: c.kind,
            amount: (c.amountText.trim() ? parseMoney(c.amountText) : null) ?? 0,
            ...(c.kind === 'subcontract' && c.sourceScopeQuoteId
              ? { sourceScopeQuoteId: c.sourceScopeQuoteId }
              : {}),
            ...(c.kind === 'subcontract' && c.sourceOfferId
              ? { sourceOfferId: c.sourceOfferId }
              : {}),
          }))
        : undefined;
    return {
      id: b.id,
      name: b.isOurs ? 'Nasza oferta' : 'Oferent',
      isOurs: b.isOurs,
      isDisqualified: Boolean(b.isDisqualified),
      ...(parsedPrice !== null ? { price: parsedPrice } : {}),
      ...(mappedComponents && mappedComponents.length > 0 ? { components: mappedComponents } : {}),
    };
  });

  const mappedScopeQuotes: TenderScopeQuote[] = (input.scopeQuotes || []).map((q) => {
    const parsedProposed = q.proposedPriceText.trim() ? parseMoney(q.proposedPriceText) : null;
    const mappedOffers: TenderSubcontractorOffer[] = (q.offers || []).map((o) => {
      const parsedAmount = o.amountText.trim() ? parseMoney(o.amountText) : null;
      return {
        id: o.id,
        ...(o.contractorId?.trim() ? { contractorId: o.contractorId.trim() } : {}),
        ...(o.contractorName?.trim() ? { contractorName: o.contractorName.trim() } : {}),
        amount: parsedAmount ?? 0,
        ...(o.validUntil?.trim() ? { validUntil: o.validUntil.trim() } : {}),
        ...(o.notes?.trim() ? { notes: o.notes.trim() } : {}),
      };
    });
    const hasSelectedInOffers =
      Boolean(q.selectedOfferId) && mappedOffers.some((o) => o.id === q.selectedOfferId);
    return {
      id: q.id,
      name: q.name.trim() || 'Branża',
      ...(q.subtypeId?.trim() ? { subtypeId: q.subtypeId.trim() } : {}),
      proposedPrice: parsedProposed ?? 0,
      ...(q.notes?.trim() ? { notes: q.notes.trim() } : {}),
      offers: mappedOffers,
      ...(hasSelectedInOffers ? { selectedOfferId: q.selectedOfferId } : {}),
    };
  });

  const draftTender: Tender = {
    id: 'draft-tender',
    name: 'Wersja robocza',
    contractingAuthority: 'Zamawiający',
    resolutionDate: '2026-01-01',
    status: 'announced',
    priceBasis: input.priceBasis,
    bidders: mappedBidders,
    scopeQuotes: mappedScopeQuotes,
    createdAt: '2026-01-01T00:00:00.000Z',
    createdBy: 'draft',
    updatedAt: '2026-01-01T00:00:00.000Z',
    revision: 1,
  };

  return computeScopeQuotesBalance(draftTender);
}

export function formatScopeOfferDifferenceFromCheapest(
  diff: number | null | undefined
): string | null {
  if (diff === null || diff === undefined || !Number.isFinite(diff) || diff <= 0.004) {
    return null;
  }
  return `+${formatMoney(diff)} zł drożej od najtańszej`;
}

export function formatScopeQuotesBalanceStatus(
  tenderBalance: number | null | undefined
): {
  isLoss: boolean;
  formatted: string;
  badgeText: string | null;
} {
  if (tenderBalance === null || tenderBalance === undefined || !Number.isFinite(tenderBalance)) {
    return { isLoss: false, formatted: '—', badgeText: null };
  }
  const isLoss = tenderBalance < 0;
  return {
    isLoss,
    formatted: `${formatMoney(tenderBalance)} zł`,
    badgeText: isLoss ? 'Strata' : null,
  };
}

