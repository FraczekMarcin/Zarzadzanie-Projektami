import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
  Client,
  Company,
  Contractor,
  TenderParticipation,
  TenderPriceBasis,
  TenderPriceComponentKind,
  TenderScopeQuote,
  TenderStatus,
  TenderSubcontractorOffer,
  User,
} from '../types';
import { useDismissOnOutsideClick } from '../hooks/useDismissOnOutsideClick';
import { useFocusTrap } from '../utils/useFocusTrap';
import { useVariables } from '../hooks/useVariables';
import { parseApiErrorResponse, useFormSubmit } from '../hooks/useFormSubmit';
import { DiscardChangesModal } from './DiscardChangesModal';
import { FormError } from './FormError';
import { ClientCombobox } from './ClientCombobox';
import { ContractorCombobox } from './ContractorCombobox';
import { SearchableSelect } from './SearchableSelect';
import { VatLimitNotice } from './VatLimitNotice';
import { getTenderRevenueEntries } from '../utils/vatLimitTenders';
import { COMPONENT_SUM_TOLERANCE_GROSZE, MAX_TENDER_PLANNED_PAYMENTS } from '../utils/tenders';
import {
  formatMoney,
  formatQuantity,
  MONEY_PRECISION_ERROR,
  parseMoney,
  parseQuantity,
  QUANTITY_PRECISION_ERROR,
  roundMoney,
} from '../utils/money';
import { getTodayIso } from '../utils/today';
import {
  analyzeDraftScopeQuote,
  COMMON_SCOPE_UNITS,
  computeDraftScopeQuotesBalance,
  computeLiveBidderPreview,
  formatScopeOfferDifferenceFromCheapest,
  formatScopeQuotesBalanceStatus,
  formatTenderPercent,
  formatTenderPln,
  formatTenderPricePerUnit,
  isValidTenderHttpUrl,
  MAX_OFFERS_PER_SCOPE_QUOTE,
  MAX_SCOPE_QUOTES,
  resolveComponentFromScopeQuote,
  resolveTenderVatLimitMode,
  SCOPE_QUOTE_NAME_SUGGESTIONS,
  TENDER_MONEY_MAX,
  TENDER_PARTICIPATION_LABELS,
  TENDER_PRICE_BASIS_LABELS,
  TENDER_STATUS_LABELS,
  TENDER_STRING_LIMITS,
  TENDER_WATCHING_COPY_HINT,
  TenderDetail,
} from '../utils/tenderUi';
import { AlertTriangle, CheckCircle2, Link2, Plus, RefreshCw, Trash2, Trophy, X } from 'lucide-react';

interface ComponentFormRow {
  id: string;
  name: string;
  amountText: string;
  subtypeId: string;
  kind: TenderPriceComponentKind;
  contractorId: string;
  contractorName: string;
  sourceScopeQuoteId: string;
  sourceOfferId: string;
  notes: string;
}

interface BidderFormRow {
  id: string;
  name: string;
  priceText: string;
  isOurs: boolean;
  companyId: string;
  isDisqualified: boolean;
  notes: string;
  components: ComponentFormRow[];
}

interface ScopeOfferFormRow {
  id: string;
  contractorId: string;
  contractorName: string;
  amountText: string;
  validUntil: string;
  notes: string;
}

interface ScopeQuoteFormRow {
  id: string;
  name: string;
  subtypeId: string;
  proposedPriceText: string;
  notes: string;
  offers: ScopeOfferFormRow[];
  selectedOfferId: string;
}

interface PlannedPaymentFormRow {
  id: string;
  title: string;
  amountText: string;
  dueDate: string;
}

interface TenderFormState {
  name: string;
  clientId: string;
  contractingAuthority: string;
  referenceNumber: string;
  description: string;
  url: string;
  announcementDate: string;
  submissionDeadline: string;
  resolutionDate: string;
  executionDate: string;
  status: TenderStatus;
  companyId: string;
  participation: TenderParticipation;
  priceBasis: TenderPriceBasis;
  authorityBudgetText: string;
  scopeQuantityText: string;
  scopeUnit: string;
  notes: string;
  winnerBidderId: string;
  bidders: BidderFormRow[];
  scopeQuotes: ScopeQuoteFormRow[];
  plannedPayments: PlannedPaymentFormRow[];
}

interface TenderFormModalProps {
  isOpen: boolean;
  initialTender: TenderDetail | null;
  companies: Company[];
  clients: Client[];
  contractors?: Contractor[];
  currentUser: User | null;
  refreshKey?: number | string;
  onClientCreated?: (client: Client) => void;
  onContractorCreated?: (contractor: Contractor) => void;
  onClose: () => void;
  onSaved: (saved: TenderDetail, isCreate: boolean, revision?: number) => void;
}

function createBidderRowId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `bid-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function toInputDecimal(val: number | undefined | null): string {
  if (val === undefined || val === null || !Number.isFinite(val)) return '';
  return val.toFixed(2).replace('.', ',');
}

function createInitialFormState(tender: TenderDetail | null): TenderFormState {
  if (!tender) {
    return {
      name: '',
      clientId: '',
      contractingAuthority: '',
      referenceNumber: '',
      description: '',
      url: '',
      announcementDate: '',
      submissionDeadline: '',
      resolutionDate: getTodayIso(),
      executionDate: '',
      status: 'announced',
      companyId: '',
      participation: 'bidding',
      priceBasis: 'gross',
      authorityBudgetText: '',
      scopeQuantityText: '',
      scopeUnit: '',
      notes: '',
      winnerBidderId: '',
      bidders: [],
      scopeQuotes: [],
      plannedPayments: [],
    };
  }

  return {
    name: tender.name || '',
    clientId: tender.clientId || '',
    contractingAuthority: tender.contractingAuthority || '',
    referenceNumber: tender.referenceNumber || '',
    description: tender.description || '',
    url: tender.url || '',
    announcementDate: tender.announcementDate || '',
    submissionDeadline: tender.submissionDeadline || '',
    resolutionDate: tender.resolutionDate || getTodayIso(),
    executionDate: tender.executionDate || '',
    status: tender.status,
    companyId: tender.companyId || '',
    participation: tender.participation === 'watching' ? 'watching' : 'bidding',
    priceBasis: tender.priceBasis,
    authorityBudgetText: toInputDecimal(tender.authorityBudget),
    scopeQuantityText:
      tender.scopeQuantity !== undefined && tender.scopeQuantity !== null
        ? formatQuantity(tender.scopeQuantity)
        : '',
    scopeUnit: tender.scopeUnit || '',
    notes: tender.notes || '',
    winnerBidderId: tender.winnerBidderId || '',
    bidders: (tender.bidders || []).map((b) => ({
      id: b.id,
      name: b.name || '',
      priceText: toInputDecimal(b.price),
      isOurs: Boolean(b.isOurs),
      companyId: b.companyId || '',
      isDisqualified: Boolean(b.isDisqualified),
      notes: b.notes || '',
      components: b.isOurs && Array.isArray(b.components)
        ? b.components.map((c) => ({
            id: c.id || createBidderRowId(),
            name: c.name || '',
            amountText: toInputDecimal(c.amount),
            subtypeId: c.subtypeId || '',
            kind: c.kind === 'subcontract' ? 'subcontract' : 'own',
            contractorId: c.kind === 'subcontract' ? c.contractorId || '' : '',
            contractorName: c.kind === 'subcontract' ? c.contractorName || '' : '',
            sourceScopeQuoteId: c.kind === 'subcontract' ? c.sourceScopeQuoteId || '' : '',
            sourceOfferId: c.kind === 'subcontract' ? c.sourceOfferId || '' : '',
            notes: c.notes || '',
          }))
        : [],
    })),
    scopeQuotes: Array.isArray(tender.scopeQuotes)
      ? tender.scopeQuotes.map((sq) => ({
          id: sq.id || createBidderRowId(),
          name: sq.name || '',
          subtypeId: sq.subtypeId || '',
          proposedPriceText: toInputDecimal(sq.proposedPrice),
          notes: sq.notes || '',
          offers: Array.isArray(sq.offers)
            ? sq.offers.map((o) => ({
                id: o.id || createBidderRowId(),
                contractorId: o.contractorId || '',
                contractorName: o.contractorName || '',
                amountText: toInputDecimal(o.amount),
                validUntil: o.validUntil || '',
                notes: o.notes || '',
              }))
            : [],
          selectedOfferId: sq.selectedOfferId || '',
        }))
      : [],
    plannedPayments: Array.isArray(tender.plannedPayments)
      ? tender.plannedPayments.map((pp) => ({
          id: pp.id || createBidderRowId(),
          title: pp.title || '',
          amountText: toInputDecimal(pp.amount),
          dueDate: pp.dueDate || '',
        }))
      : [],
  };
}

export const TenderFormModal: React.FC<TenderFormModalProps> = ({
  isOpen,
  initialTender,
  companies,
  clients,
  contractors = [],
  currentUser,
  refreshKey,
  onClientCreated,
  onContractorCreated,
  onClose,
  onSaved,
}) => {
  const panelRef = useRef<HTMLDivElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const uid = useId();
  const unitListId = `${uid}-units`;
  const scopeQuoteListId = `${uid}-scope-quotes-datalist`;

  const { projectTypes, vatRates } = useVariables();
  const [form, setForm] = useState<TenderFormState>(() => createInitialFormState(initialTender));
  const [baselineSnapshot, setBaselineSnapshot] = useState<string>('');
  const [tenderRevision, setTenderRevision] = useState<number>(initialTender?.revision || 1);
  const saveSubmit = useFormSubmit();
  const errorAlertId = `${uid}-error`;
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [conflictTender, setConflictTender] = useState<TenderDetail | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const init = createInitialFormState(initialTender);
    setForm(init);
    setBaselineSnapshot(JSON.stringify(init));
    setTenderRevision(initialTender?.revision || 1);
    saveSubmit.clearError();
    setFieldErrors({});
    setConflictTender(null);
  }, [isOpen, initialTender, saveSubmit.clearError]);

  const isDirty = useMemo(() => {
    if (!isOpen || !baselineSnapshot) return false;
    return JSON.stringify(form) !== baselineSnapshot;
  }, [isOpen, form, baselineSnapshot]);

  const {
    backdropProps,
    flashClassName,
    requestClose,
    isDiscardModalOpen,
    confirmDiscard,
    cancelDiscard,
  } = useDismissOnOutsideClick({
    isOpen,
    mode: 'form',
    panelRef,
    onDismiss: onClose,
    isDirty,
    disabled: saveSubmit.isSubmitting,
    cancelButtonRef,
  });

  useFocusTrap({
    isOpen: isOpen && !isDiscardModalOpen,
    containerRef: panelRef,
    onClose: requestClose,
    disableEscape: saveSubmit.isSubmitting || isDiscardModalOpen,
  });

  const selectableCompanies = useMemo(() => {
    const active = companies.filter((c) => c.isActive);
    const activeIds = new Set(active.map((c) => c.id));
    const extras = companies.filter(
      (c) =>
        !activeIds.has(c.id) &&
        (form.companyId === c.id || form.bidders.some((b) => b.companyId === c.id))
    );
    return [...active, ...extras].sort((a, b) => a.letter.localeCompare(b.letter, 'pl'));
  }, [companies, form.companyId, form.bidders]);

  const companySelectOptions = useMemo(
    () =>
      selectableCompanies.map((c) => ({
        value: c.id,
        label: `[${c.letter}] ${c.name}`,
        badge: c.letter,
        description: c.vatPayer === false ? 'Zwolniona z VAT' : 'Płatnik VAT',
        searchText: `${c.letter} ${c.name}`,
      })),
    [selectableCompanies]
  );

  const parsedBudgetPreview = useMemo(() => {
    if (!form.authorityBudgetText.trim()) return null;
    return parseMoney(form.authorityBudgetText);
  }, [form.authorityBudgetText]);

  const parsedScopePreview = useMemo(() => {
    if (!form.scopeQuantityText.trim()) return null;
    return parseQuantity(form.scopeQuantityText);
  }, [form.scopeQuantityText]);

  const liveScopeQuotesBalance = useMemo(
    () =>
      computeDraftScopeQuotesBalance({
        priceBasis: form.priceBasis,
        bidders: form.bidders,
        scopeQuotes: form.scopeQuotes,
      }),
    [form.priceBasis, form.bidders, form.scopeQuotes]
  );

  const selectedScopeQuoteOptions = useMemo(() => {
    const contractorsById = new Map(contractors.map((ct) => [ct.id, ct]));
    const out: Array<{
      quote: ScopeQuoteFormRow;
      offer: ScopeOfferFormRow;
      contractorLabel: string;
      optionValue: string;
      optionLabel: string;
    }> = [];

    for (let qIdx = 0; qIdx < form.scopeQuotes.length; qIdx++) {
      const sq = form.scopeQuotes[qIdx];
      if (!sq.selectedOfferId) continue;
      const selOffer = sq.offers.find((o) => o.id === sq.selectedOfferId);
      if (!selOffer) continue;
      const matchedCtr = selOffer.contractorId
        ? contractorsById.get(selOffer.contractorId)
        : undefined;
      const contractorLabel =
        matchedCtr?.name || selOffer.contractorName.trim() || 'Podwykonawca';
      const quoteLabel = sq.name.trim() || `Branża #${qIdx + 1}`;
      out.push({
        quote: sq,
        offer: selOffer,
        contractorLabel,
        optionValue: `${sq.id}::${selOffer.id}`,
        optionLabel: `${quoteLabel} – ${contractorLabel}`,
      });
    }

    return out;
  }, [form.scopeQuotes, contractors]);

  if (!isOpen) return null;

  const isEditing = Boolean(initialTender);

  const handleApplyConflictLatest = () => {
    if (!conflictTender) return;
    const refreshed = createInitialFormState(conflictTender);
    setForm(refreshed);
    setBaselineSnapshot(JSON.stringify(refreshed));
    setTenderRevision(conflictTender.revision || 1);
    setConflictTender(null);
    saveSubmit.clearError();
    setFieldErrors({});
    onSaved(conflictTender, false);
  };

  const handleAddBidder = () => {
    if (form.bidders.length >= 50) {
      saveSubmit.setValidationError('Przetarg może zawierać maksymalnie 50 oferentów.');
      return;
    }
    setForm((prev) => ({
      ...prev,
      bidders: [
        ...prev.bidders,
        {
          id: createBidderRowId(),
          name: '',
          priceText: '',
          isOurs: false,
          companyId: '',
          isDisqualified: false,
          notes: '',
          components: [],
        },
      ],
    }));
  };

  const handleRemoveBidder = (bidderId: string) => {
    setForm((prev) => ({
      ...prev,
      winnerBidderId: prev.winnerBidderId === bidderId ? '' : prev.winnerBidderId,
      bidders: prev.bidders.filter((b) => b.id !== bidderId),
    }));
  };

  const updateBidderRow = (bidderId: string, updater: (row: BidderFormRow) => BidderFormRow) => {
    setForm((prev) => {
      const nextBidders = prev.bidders.map((b) => (b.id === bidderId ? updater(b) : b));
      const changed = nextBidders.find((b) => b.id === bidderId);
      let finalBidders = nextBidders;
      if (changed?.isOurs) {
        finalBidders = nextBidders.map((b) =>
          b.id === bidderId ? b : { ...b, isOurs: false, companyId: '', components: [] }
        );
      }
      const nextWinner =
        changed?.isDisqualified && prev.winnerBidderId === bidderId ? '' : prev.winnerBidderId;
      return {
        ...prev,
        bidders: finalBidders,
        winnerBidderId: nextWinner,
      };
    });
  };

  const handleAddComponent = (bidderId: string) => {
    setForm((prev) => ({
      ...prev,
      bidders: prev.bidders.map((b) => {
        if (b.id !== bidderId || b.components.length >= 30) return b;
        return {
          ...b,
          components: [
            ...b.components,
            {
              id: createBidderRowId(),
              name: '',
              amountText: '',
              subtypeId: '',
              kind: 'own',
              contractorId: '',
              contractorName: '',
              sourceScopeQuoteId: '',
              sourceOfferId: '',
              notes: '',
            },
          ],
        };
      }),
    }));
  };

  const handleFillRemainderComponent = (bidderId: string, diff: number) => {
    if (!Number.isFinite(diff) || diff <= 0) return;
    setForm((prev) => ({
      ...prev,
      bidders: prev.bidders.map((b) => {
        if (b.id !== bidderId || b.components.length >= 30) return b;
        return {
          ...b,
          components: [
            ...b.components,
            {
              id: createBidderRowId(),
              name: 'Pozostała część (własne)',
              amountText: toInputDecimal(roundMoney(diff)),
              subtypeId: '',
              kind: 'own',
              contractorId: '',
              contractorName: '',
              sourceScopeQuoteId: '',
              sourceOfferId: '',
              notes: '',
            },
          ],
        };
      }),
    }));
  };

  const buildResolvedComponentForOffer = (
    quote: ScopeQuoteFormRow,
    offer: ScopeOfferFormRow
  ) => {
    const matchedCtr = offer.contractorId
      ? contractors.find((ct) => ct.id === offer.contractorId)
      : undefined;
    const resolvedCtrName = matchedCtr?.name || offer.contractorName.trim();
    const quotePayload: TenderScopeQuote = {
      id: quote.id,
      name: quote.name.trim(),
      ...(quote.subtypeId ? { subtypeId: quote.subtypeId } : {}),
      proposedPrice: quote.proposedPriceText.trim()
        ? (parseMoney(quote.proposedPriceText) ?? 0)
        : 0,
      ...(quote.notes.trim() ? { notes: quote.notes.trim() } : {}),
      offers: [],
      selectedOfferId: offer.id,
    };
    const offerPayload: TenderSubcontractorOffer = {
      id: offer.id,
      ...(offer.contractorId ? { contractorId: offer.contractorId } : {}),
      ...(resolvedCtrName ? { contractorName: resolvedCtrName } : {}),
      amount: offer.amountText.trim() ? (parseMoney(offer.amountText) ?? 0) : 0,
      ...(offer.validUntil.trim() ? { validUntil: offer.validUntil.trim() } : {}),
      ...(offer.notes.trim() ? { notes: offer.notes.trim() } : {}),
    };
    return resolveComponentFromScopeQuote(quotePayload, offerPayload);
  };

  const handleSelectComponentScopeQuote = (
    bidderId: string,
    compId: string,
    selectedValue: string
  ) => {
    if (!selectedValue) {
      updateComponentRow(bidderId, compId, (c) => ({
        ...c,
        sourceScopeQuoteId: '',
        sourceOfferId: '',
      }));
      setFieldErrors((prev) => {
        if (!prev[`comp_contractor_${compId}`]) return prev;
        const next = { ...prev };
        delete next[`comp_contractor_${compId}`];
        return next;
      });
      return;
    }

    const matched = selectedScopeQuoteOptions.find(
      (opt) => opt.optionValue === selectedValue
    );
    if (!matched) return;
    const resolved = buildResolvedComponentForOffer(matched.quote, matched.offer);
    updateComponentRow(bidderId, compId, (c) => ({
      ...c,
      name: resolved.name,
      amountText: toInputDecimal(resolved.amount),
      subtypeId: resolved.subtypeId || '',
      kind: 'subcontract',
      contractorId: resolved.contractorId || '',
      contractorName: resolved.contractorName || '',
      sourceScopeQuoteId: resolved.sourceScopeQuoteId || '',
      sourceOfferId: resolved.sourceOfferId || '',
    }));
    setFieldErrors((prev) => {
      if (
        !prev[`comp_name_${compId}`] &&
        !prev[`comp_amount_${compId}`] &&
        !prev[`comp_contractor_${compId}`]
      ) {
        return prev;
      }
      const next = { ...prev };
      delete next[`comp_name_${compId}`];
      delete next[`comp_amount_${compId}`];
      delete next[`comp_contractor_${compId}`];
      return next;
    });
  };

  const handleAddComponentsFromSelectedQuotes = (bidderId: string) => {
    if (selectedScopeQuoteOptions.length === 0) return;
    setForm((prev) => ({
      ...prev,
      bidders: prev.bidders.map((b) => {
        if (b.id !== bidderId || b.components.length >= 30) return b;
        const existingIds = new Set(b.components.map((c) => c.id));
        const nextComponents = [...b.components];

        for (const opt of selectedScopeQuoteOptions) {
          if (nextComponents.length >= 30) break;
          const alreadyLinked = nextComponents.some(
            (c) =>
              c.kind === 'subcontract' &&
              c.sourceScopeQuoteId === opt.quote.id &&
              c.sourceOfferId === opt.offer.id
          );
          if (alreadyLinked) continue;
          const resolved = buildResolvedComponentForOffer(opt.quote, opt.offer);
          const candidateId = existingIds.has(resolved.id)
            ? createBidderRowId()
            : resolved.id;
          existingIds.add(candidateId);
          nextComponents.push({
            id: candidateId,
            name: resolved.name,
            amountText: toInputDecimal(resolved.amount),
            subtypeId: resolved.subtypeId || '',
            kind: 'subcontract',
            contractorId: resolved.contractorId || '',
            contractorName: resolved.contractorName || '',
            sourceScopeQuoteId: resolved.sourceScopeQuoteId || '',
            sourceOfferId: resolved.sourceOfferId || '',
            notes: '',
          });
        }

        return {
          ...b,
          components: nextComponents,
        };
      }),
    }));
  };

  const handleRemoveComponent = (bidderId: string, compId: string) => {
    updateBidderRow(bidderId, (b) => ({
      ...b,
      components: b.components.filter((c) => c.id !== compId),
    }));
  };

  const updateComponentRow = (
    bidderId: string,
    compId: string,
    updater: (row: ComponentFormRow) => ComponentFormRow
  ) => {
    updateBidderRow(bidderId, (b) => ({
      ...b,
      components: b.components.map((c) => (c.id === compId ? updater(c) : c)),
    }));
  };

  const handleAddScopeQuote = () => {
    if (form.scopeQuotes.length >= MAX_SCOPE_QUOTES) {
      saveSubmit.setValidationError(
        `Przetarg może zawierać maksymalnie ${MAX_SCOPE_QUOTES} wycen branżowych.`
      );
      return;
    }
    setForm((prev) => ({
      ...prev,
      scopeQuotes: [
        ...prev.scopeQuotes,
        {
          id: createBidderRowId(),
          name: '',
          subtypeId: '',
          proposedPriceText: '',
          notes: '',
          offers: [],
          selectedOfferId: '',
        },
      ],
    }));
  };

  const handleRemoveScopeQuote = (quoteId: string) => {
    setForm((prev) => ({
      ...prev,
      scopeQuotes: prev.scopeQuotes.filter((sq) => sq.id !== quoteId),
    }));
  };

  const updateScopeQuoteRow = (
    quoteId: string,
    updater: (row: ScopeQuoteFormRow) => ScopeQuoteFormRow
  ) => {
    setForm((prev) => ({
      ...prev,
      scopeQuotes: prev.scopeQuotes.map((sq) => (sq.id === quoteId ? updater(sq) : sq)),
    }));
  };

  const handleAddScopeOffer = (quoteId: string) => {
    setForm((prev) => ({
      ...prev,
      scopeQuotes: prev.scopeQuotes.map((sq) => {
        if (sq.id !== quoteId || sq.offers.length >= MAX_OFFERS_PER_SCOPE_QUOTE) return sq;
        return {
          ...sq,
          offers: [
            ...sq.offers,
            {
              id: createBidderRowId(),
              contractorId: '',
              contractorName: '',
              amountText: '',
              validUntil: '',
              notes: '',
            },
          ],
        };
      }),
    }));
  };

  const handleRemoveScopeOffer = (quoteId: string, offerId: string) => {
    updateScopeQuoteRow(quoteId, (sq) => ({
      ...sq,
      offers: sq.offers.filter((o) => o.id !== offerId),
      selectedOfferId: sq.selectedOfferId === offerId ? '' : sq.selectedOfferId,
    }));
  };

  const updateScopeOfferRow = (
    quoteId: string,
    offerId: string,
    updater: (row: ScopeOfferFormRow) => ScopeOfferFormRow
  ) => {
    updateScopeQuoteRow(quoteId, (sq) => ({
      ...sq,
      offers: sq.offers.map((o) => (o.id === offerId ? updater(o) : o)),
    }));
  };

  const handleSelectScopeOffer = (quoteId: string, offerId: string) => {
    updateScopeQuoteRow(quoteId, (sq) => ({
      ...sq,
      selectedOfferId: offerId,
    }));
  };

  const handleAddPlannedPayment = () => {
    setForm((prev) => {
      if (prev.plannedPayments.length >= MAX_TENDER_PLANNED_PAYMENTS) return prev;
      return {
        ...prev,
        plannedPayments: [
          ...prev.plannedPayments,
          {
            id: createBidderRowId(),
            title: '',
            amountText: '',
            dueDate: prev.executionDate || prev.resolutionDate || getTodayIso(),
          },
        ],
      };
    });
  };

  const handleRemovePlannedPayment = (paymentId: string) => {
    setForm((prev) => ({
      ...prev,
      plannedPayments: prev.plannedPayments.filter((pp) => pp.id !== paymentId),
    }));
  };

  const updatePlannedPaymentRow = (
    paymentId: string,
    updater: (row: PlannedPaymentFormRow) => PlannedPaymentFormRow
  ) => {
    setForm((prev) => ({
      ...prev,
      plannedPayments: prev.plannedPayments.map((pp) => (pp.id === paymentId ? updater(pp) : pp)),
    }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    saveSubmit.clearError();
    const errors: Record<string, string> = {};

    const trimmedName = form.name.trim();
    if (!trimmedName) {
      errors.name = 'Podaj nazwę przetargu.';
    } else if (trimmedName.length > 200) {
      errors.name = 'Nazwa przetargu może mieć maksymalnie 200 znaków.';
    }

    const selectedClient = form.clientId
      ? clients.find((c) => c.id === form.clientId) || null
      : null;
    if (!form.clientId || !selectedClient) {
      errors.clientId = 'Wybierz publicznego zamawiającego z bazy.';
    } else if (selectedClient.kind !== 'public') {
      errors.clientId = 'W przetargach mogą uczestniczyć wyłącznie zamawiający publiczni.';
    }
    const trimmedAuth = (selectedClient?.name || form.contractingAuthority).trim();

    if (!form.resolutionDate || !/^\d{4}-\d{2}-\d{2}$/.test(form.resolutionDate)) {
      errors.resolutionDate = 'Podaj prawidłową datę rozstrzygnięcia (RRRR-MM-DD).';
    }

    if (form.url.trim() && !isValidTenderHttpUrl(form.url)) {
      errors.url = 'Adres URL musi zaczynać się od http:// lub https://.';
    }

    let authorityBudget: number | null = null;
    if (form.authorityBudgetText.trim()) {
      const parsed = parseMoney(form.authorityBudgetText);
      if (parsed === null || parsed > 999_999_999.99) {
        errors.authorityBudget = MONEY_PRECISION_ERROR;
      } else {
        authorityBudget = parsed;
      }
    }

    let scopeQuantity: number | null = null;
    if (form.scopeQuantityText.trim()) {
      const parsed = parseQuantity(form.scopeQuantityText);
      if (parsed === null) {
        errors.scopeQuantity = QUANTITY_PRECISION_ERROR;
      } else {
        scopeQuantity = parsed;
      }
    }

    const validatedBidders: Array<{
      id: string;
      name: string;
      price?: number;
      isOurs: boolean;
      companyId?: string;
      isDisqualified?: boolean;
      notes?: string;
      components?: Array<{
        id: string;
        name: string;
        amount: number;
        subtypeId?: string;
        kind: TenderPriceComponentKind;
        contractorId?: string;
        contractorName?: string;
        sourceScopeQuoteId?: string;
        sourceOfferId?: string;
        notes?: string;
      }>;
    }> = [];

    for (let i = 0; i < form.bidders.length; i++) {
      const row = form.bidders[i];
      const bName = row.name.trim();
      if (!bName) {
        errors[`bidder_name_${row.id}`] = `Podaj nazwę oferenta nr ${i + 1}.`;
      } else if (bName.length > 200) {
        errors[`bidder_name_${row.id}`] = 'Nazwa oferenta może mieć maksymalnie 200 znaków.';
      }

      let price: number | undefined;
      if (row.priceText.trim()) {
        const parsed = parseMoney(row.priceText);
        if (parsed === null || parsed > 999_999_999.99) {
          errors[`bidder_price_${row.id}`] = MONEY_PRECISION_ERROR;
        } else {
          price = parsed;
        }
      }

      const validatedComponents: Array<{
        id: string;
        name: string;
        amount: number;
        subtypeId?: string;
        kind: TenderPriceComponentKind;
        contractorId?: string;
        contractorName?: string;
        sourceScopeQuoteId?: string;
        sourceOfferId?: string;
        notes?: string;
      }> = [];

      if (row.isOurs && row.components.length > 0) {
        if (row.components.length > 30) {
          errors[`bidder_components_${row.id}`] =
            'Oferta może zawierać maksymalnie 30 składowych ceny.';
        }

        let compSumGrosze = 0;
        let hasInvalidCompAmount = false;

        for (let j = 0; j < row.components.length; j++) {
          const comp = row.components[j];
          const compName = comp.name.trim();
          if (!compName) {
            errors[`comp_name_${comp.id}`] = `Podaj nazwę składowej nr ${j + 1}.`;
          } else if (compName.length > 100) {
            errors[`comp_name_${comp.id}`] = 'Nazwa składowej może mieć maksymalnie 100 znaków.';
          }

          const parsedCompAmount = comp.amountText.trim()
            ? parseMoney(comp.amountText)
            : null;
          if (parsedCompAmount === null || parsedCompAmount > 999_999_999.99) {
            errors[`comp_amount_${comp.id}`] = MONEY_PRECISION_ERROR;
            hasInvalidCompAmount = true;
          } else {
            compSumGrosze += Math.round(parsedCompAmount * 100);
          }

          const compContractorId = comp.kind === 'subcontract' ? comp.contractorId.trim() : '';
          const compContractorName = comp.kind === 'subcontract' ? comp.contractorName.trim() : '';
          if (comp.kind === 'subcontract') {
            if (compContractorName.length > TENDER_STRING_LIMITS.componentContractorName) {
              errors[`comp_contractor_${comp.id}`] =
                `Nazwa podwykonawcy może mieć maksymalnie ${TENDER_STRING_LIMITS.componentContractorName} znaków.`;
            } else if (comp.sourceScopeQuoteId && !compContractorId && !compContractorName) {
              errors[`comp_contractor_${comp.id}`] =
                'Podaj kontrahenta z bazy lub wpisz nazwę podwykonawcy dla składowej powiązanej z wyceną.';
            }
          }

          const compNotes = comp.notes.trim();
          if (compNotes.length > 500) {
            errors[`comp_notes_${comp.id}`] = 'Notatka składowej może mieć maksymalnie 500 znaków.';
          }

          validatedComponents.push({
            id: comp.id,
            name: compName,
            amount: parsedCompAmount ?? 0,
            ...(comp.subtypeId ? { subtypeId: comp.subtypeId } : {}),
            kind: comp.kind === 'subcontract' ? 'subcontract' : 'own',
            ...(comp.kind === 'subcontract' && compContractorId
              ? { contractorId: compContractorId }
              : {}),
            ...(comp.kind === 'subcontract' && compContractorName
              ? { contractorName: compContractorName }
              : {}),
            ...(comp.kind === 'subcontract' && comp.sourceScopeQuoteId && comp.sourceOfferId
              ? {
                  sourceScopeQuoteId: comp.sourceScopeQuoteId,
                  sourceOfferId: comp.sourceOfferId,
                }
              : {}),
            ...(compNotes ? { notes: compNotes } : {}),
          });
        }

        if (price === undefined) {
          errors[`bidder_components_${row.id}`] =
            'Podaj cenę naszej oferty przed zdefiniowaniem jej składowych.';
        } else if (!hasInvalidCompAmount) {
          const bidderGrosze = Math.round(price * 100);
          if (Math.abs(compSumGrosze - bidderGrosze) > 5) {
            errors[`bidder_components_${row.id}`] =
              'Suma składowych musi równać się cenie oferty (dopuszczalna tolerancja 0,05 zł).';
          }
        }
      }

      validatedBidders.push({
        id: row.id,
        name: bName,
        ...(price !== undefined ? { price } : {}),
        isOurs: row.isOurs,
        ...(row.isOurs && row.companyId ? { companyId: row.companyId } : {}),
        ...(row.isDisqualified ? { isDisqualified: true } : {}),
        ...(row.notes.trim() ? { notes: row.notes.trim() } : {}),
        ...(row.isOurs && validatedComponents.length > 0
          ? { components: validatedComponents }
          : {}),
      });
    }

    const effectiveWinnerId =
      form.status === 'resolved' && form.winnerBidderId ? form.winnerBidderId : null;
    if (effectiveWinnerId) {
      const winnerRow = validatedBidders.find((b) => b.id === effectiveWinnerId);
      if (!winnerRow) {
        errors.winnerBidderId = 'Wskazany zwycięzca nie znajduje się na liście oferentów.';
      } else if (winnerRow.isDisqualified) {
        errors.winnerBidderId = 'Zdyskwalifikowany oferent nie może zostać zwycięzcą.';
      }
    }

    const validatedScopeQuotes: Array<{
      id: string;
      name: string;
      subtypeId?: string;
      proposedPrice: number;
      notes?: string;
      offers: Array<{
        id: string;
        contractorId?: string;
        contractorName?: string;
        amount: number;
        validUntil?: string;
        notes?: string;
      }>;
      selectedOfferId?: string;
    }> = [];

    if (form.scopeQuotes.length > MAX_SCOPE_QUOTES) {
      errors.scopeQuotes = `Przetarg może zawierać maksymalnie ${MAX_SCOPE_QUOTES} wycen branżowych.`;
    }

    for (let qIdx = 0; qIdx < form.scopeQuotes.length; qIdx++) {
      const sq = form.scopeQuotes[qIdx];
      const sqName = sq.name.trim();
      if (!sqName) {
        errors[`scope_quote_name_${sq.id}`] = `Podaj nazwę branży nr ${qIdx + 1}.`;
      } else if (sqName.length > TENDER_STRING_LIMITS.scopeQuoteName) {
        errors[`scope_quote_name_${sq.id}`] = `Nazwa branży może mieć maksymalnie ${TENDER_STRING_LIMITS.scopeQuoteName} znaków.`;
      }

      const parsedProposedPrice = sq.proposedPriceText.trim()
        ? parseMoney(sq.proposedPriceText)
        : null;
      if (parsedProposedPrice === null || parsedProposedPrice > TENDER_MONEY_MAX) {
        errors[`scope_quote_price_${sq.id}`] = `${MONEY_PRECISION_ERROR} (0,00 – ${formatMoney(TENDER_MONEY_MAX)} zł).`;
      }

      const sqNotes = sq.notes.trim();
      if (sqNotes.length > TENDER_STRING_LIMITS.scopeQuoteNotes) {
        errors[`scope_quote_notes_${sq.id}`] = `Uwagi branży mogą mieć maksymalnie ${TENDER_STRING_LIMITS.scopeQuoteNotes} znaków.`;
      }

      if (sq.offers.length > MAX_OFFERS_PER_SCOPE_QUOTE) {
        errors[`scope_quote_offers_${sq.id}`] = `Branża może zawierać maksymalnie ${MAX_OFFERS_PER_SCOPE_QUOTE} ofert podwykonawców.`;
      }

      const validatedOffers: Array<{
        id: string;
        contractorId?: string;
        contractorName?: string;
        amount: number;
        validUntil?: string;
        notes?: string;
      }> = [];

      for (let oIdx = 0; oIdx < sq.offers.length; oIdx++) {
        const offer = sq.offers[oIdx];
        const contractorId = offer.contractorId.trim();
        const contractorName = offer.contractorName.trim();
        if (!contractorId && !contractorName) {
          errors[`scope_offer_contractor_${offer.id}`] =
            'Wybierz kontrahenta z bazy lub wpisz nazwę podwykonawcy.';
        } else if (contractorName.length > TENDER_STRING_LIMITS.scopeOfferContractorName) {
          errors[`scope_offer_contractor_${offer.id}`] =
            `Nazwa podwykonawcy może mieć maksymalnie ${TENDER_STRING_LIMITS.scopeOfferContractorName} znaków.`;
        }

        const parsedAmount = offer.amountText.trim() ? parseMoney(offer.amountText) : null;
        if (parsedAmount === null || parsedAmount > TENDER_MONEY_MAX) {
          errors[`scope_offer_amount_${offer.id}`] = `${MONEY_PRECISION_ERROR} (0,00 – ${formatMoney(TENDER_MONEY_MAX)} zł).`;
        }

        const validUntil = offer.validUntil.trim();
        if (validUntil && !/^\d{4}-\d{2}-\d{2}$/.test(validUntil)) {
          errors[`scope_offer_valid_${offer.id}`] =
            'Podaj datę ważności w formacie RRRR-MM-DD.';
        }

        const offerNotes = offer.notes.trim();
        if (offerNotes.length > TENDER_STRING_LIMITS.scopeOfferNotes) {
          errors[`scope_offer_notes_${offer.id}`] =
            `Uwagi oferty mogą mieć maksymalnie ${TENDER_STRING_LIMITS.scopeOfferNotes} znaków.`;
        }

        validatedOffers.push({
          id: offer.id,
          ...(contractorId ? { contractorId } : {}),
          ...(contractorName ? { contractorName } : {}),
          amount: parsedAmount ?? 0,
          ...(validUntil ? { validUntil } : {}),
          ...(offerNotes ? { notes: offerNotes } : {}),
        });
      }

      const selectedOfferId =
        sq.selectedOfferId && validatedOffers.some((vo) => vo.id === sq.selectedOfferId)
          ? sq.selectedOfferId
          : undefined;

      validatedScopeQuotes.push({
        id: sq.id,
        name: sqName,
        ...(sq.subtypeId ? { subtypeId: sq.subtypeId } : {}),
        proposedPrice: parsedProposedPrice ?? 0,
        ...(sqNotes ? { notes: sqNotes } : {}),
        offers: validatedOffers,
        ...(selectedOfferId ? { selectedOfferId } : {}),
      });
    }

    const trimmedExecutionDate = form.executionDate.trim();
    if (trimmedExecutionDate && !/^\d{4}-\d{2}-\d{2}$/.test(trimmedExecutionDate)) {
      errors.executionDate = 'Podaj prawidłowy termin wykonania (RRRR-MM-DD).';
    }

    const validatedPlannedPayments: Array<{
      id: string;
      title: string;
      amount: number;
      dueDate: string;
    }> = [];
    let plannedSumGrosze = 0;
    let hasInvalidPlannedAmount = false;

    if (form.plannedPayments.length > MAX_TENDER_PLANNED_PAYMENTS) {
      errors.plannedPayments = `Można zdefiniować maksymalnie ${MAX_TENDER_PLANNED_PAYMENTS} planowanych płatności.`;
    }

    for (let pIdx = 0; pIdx < form.plannedPayments.length; pIdx++) {
      const pp = form.plannedPayments[pIdx];
      const ppTitle = pp.title.trim();
      if (!ppTitle) {
        errors[`planned_title_${pp.id}`] = `Podaj tytuł płatności nr ${pIdx + 1}.`;
      } else if (ppTitle.length > TENDER_STRING_LIMITS.plannedPaymentTitle) {
        errors[`planned_title_${pp.id}`] = `Tytuł płatności może mieć maksymalnie ${TENDER_STRING_LIMITS.plannedPaymentTitle} znaków.`;
      }

      const parsedPpAmt = pp.amountText.trim() ? parseMoney(pp.amountText) : null;
      if (parsedPpAmt === null || parsedPpAmt <= 0 || parsedPpAmt > TENDER_MONEY_MAX) {
        errors[`planned_amount_${pp.id}`] = `${MONEY_PRECISION_ERROR} (kwota > 0).`;
        hasInvalidPlannedAmount = true;
      } else {
        plannedSumGrosze += Math.round(parsedPpAmt * 100);
      }

      const ppDue = pp.dueDate.trim();
      if (!ppDue || !/^\d{4}-\d{2}-\d{2}$/.test(ppDue)) {
        errors[`planned_due_${pp.id}`] = 'Podaj termin płatności w formacie RRRR-MM-DD.';
      }

      validatedPlannedPayments.push({
        id: pp.id,
        title: ppTitle,
        amount: parsedPpAmt ?? 0,
        dueDate: ppDue,
      });
    }

    const ourValidatedBidder = validatedBidders.find((b) => b.isOurs && !b.isDisqualified);
    if (
      validatedPlannedPayments.length > 0 &&
      !hasInvalidPlannedAmount &&
      ourValidatedBidder &&
      typeof ourValidatedBidder.price === 'number' &&
      Number.isFinite(ourValidatedBidder.price)
    ) {
      const ourPriceGrosze = Math.round(ourValidatedBidder.price * 100);
      if (plannedSumGrosze > ourPriceGrosze + COMPONENT_SUM_TOLERANCE_GROSZE) {
        errors.plannedPayments =
          'Suma płatności częściowych nie może przekraczać ceny naszej oferty (tolerancja 0,05 zł).';
      }
    }

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      saveSubmit.setValidationError(
        'Popraw zaznaczone błędy w formularzu przed zapisaniem.',
        Object.keys(errors)[0]
      );
      return;
    }

    setFieldErrors({});
    setConflictTender(null);

    await saveSubmit.submit(
      async () => {
        const payload = {
          name: trimmedName,
          clientId: form.clientId,
          contractingAuthority: trimmedAuth,
          referenceNumber: form.referenceNumber.trim() || null,
          description: form.description.trim() || null,
          url: form.url.trim() || null,
          announcementDate: form.announcementDate.trim() || null,
          submissionDeadline: form.submissionDeadline.trim() || null,
          resolutionDate: form.resolutionDate.trim(),
          executionDate: trimmedExecutionDate || null,
          status: form.status,
          companyId: form.companyId || null,
          participation: form.participation,
          priceBasis: form.priceBasis,
          authorityBudget,
          scopeQuantity,
          scopeUnit: form.scopeUnit.trim() || null,
          notes: form.notes.trim() || null,
          bidders: validatedBidders,
          scopeQuotes: validatedScopeQuotes,
          plannedPayments: validatedPlannedPayments.length > 0 ? validatedPlannedPayments : null,
          winnerBidderId: effectiveWinnerId,
        };

        const endpoint = isEditing ? `/api/tenders/${initialTender!.id}` : '/api/tenders';
        const method = isEditing ? 'PATCH' : 'POST';
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
        };
        if (isEditing) {
          headers['If-Match'] = String(tenderRevision);
        }

        const res = await fetch(endpoint, {
          method,
          credentials: 'same-origin',
          headers,
          body: JSON.stringify(payload),
        });

        if (res.status === 409) {
          const clone = res.clone();
          const conflictData = await clone.json().catch(() => null);
          if (conflictData?.currentTender) {
            setConflictTender(conflictData.currentTender as TenderDetail);
            return {
              ok: false,
              status: 409,
              error:
                conflictData.error ||
                'Konflikt wersji przetargu: ktoś inny zapisał zmiany w tym czasie. Pobierz najnowsze dane.',
            };
          }
        }

        if (!res.ok) {
          const parsed = await parseApiErrorResponse(res, 'Nie udało się zapisać przetargu.');
          if (parsed.field) {
            setFieldErrors((prev) => ({ ...prev, [parsed.field!]: parsed.error }));
          }
          return { ok: false, status: res.status, ...parsed };
        }

        const data = await res.json().catch(() => null);
        if (!data?.tender) {
          return { ok: false, error: 'Nie udało się zapisać przetargu.' };
        }

        onSaved(data.tender as TenderDetail, !isEditing, data.revision);
        onClose();
        return { ok: true };
      },
      { fallbackError: 'Nie udało się zapisać przetargu.' }
    );
  };

  const renderScopeQuotesBlock = () => {
    const balanceStatus = formatScopeQuotesBalanceStatus(liveScopeQuotesBalance.tenderBalance);
    const cheapestBalanceStatus = formatScopeQuotesBalanceStatus(
      liveScopeQuotesBalance.tenderBalanceAtCheapest
    );

    return (
      <div
        data-testid="scope-quotes-section"
        className="mt-2 pt-2.5 border-t border-sky-200/80 dark:border-sky-800/60 space-y-2.5"
      >
        <datalist id={scopeQuoteListId}>
          {SCOPE_QUOTE_NAME_SUGGESTIONS.map((suggestion) => (
            <option key={suggestion} value={suggestion} />
          ))}
        </datalist>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="text-[11px] font-bold text-slate-900 dark:text-white">
              Wyceny branżowe ({form.scopeQuotes.length}/{MAX_SCOPE_QUOTES})
            </h4>
            <p className="text-[10px] text-slate-600 dark:text-slate-400">
              Wyceny branż oraz oferty podwykonawców ({TENDER_PRICE_BASIS_LABELS[form.priceBasis].toLowerCase()}). Wybranie ofert pozwala wyliczyć bilans przetargu.
            </p>
          </div>

          <button
            type="button"
            disabled={form.scopeQuotes.length >= MAX_SCOPE_QUOTES}
            onClick={handleAddScopeQuote}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-sky-700 hover:bg-sky-800 disabled:opacity-40 disabled:cursor-not-allowed text-white text-[11px] font-semibold transition-colors"
          >
            <Plus className="w-3 h-3" aria-hidden="true" />
            <span>Dodaj branżę</span>
          </button>
        </div>

        {fieldErrors.scopeQuotes && (
          <p className="text-[11px] text-rose-700 dark:text-rose-300 font-medium">
            {fieldErrors.scopeQuotes}
          </p>
        )}

        {form.scopeQuotes.length === 0 ? (
          <div className="rounded border border-dashed border-slate-300 dark:border-slate-700 bg-white/60 dark:bg-slate-900/50 px-3 py-2.5 text-[11px] text-slate-600 dark:text-slate-400 text-center">
            Brak wycen branżowych. Kliknij „Dodaj branżę”, aby zebrać oferty podwykonawców i policzyć bilans.
          </div>
        ) : (
          <div className="space-y-2.5">
            {form.scopeQuotes.map((quote, qIdx) => {
              const cheapestInfo = analyzeDraftScopeQuote(quote);
              const computedQuote = liveScopeQuotesBalance.quotes.find((cq) => cq.id === quote.id);

              return (
                <div
                  key={quote.id}
                  data-testid={`scope-quote-row-${qIdx}`}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/90 p-2.5 space-y-2"
                >
                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-start">
                    <div className="sm:col-span-4">
                      <label
                        htmlFor={`${uid}-sqname-${quote.id}`}
                        className="block text-[10px] font-semibold text-slate-700 dark:text-slate-300 mb-0.5"
                      >
                        Branża #{qIdx + 1} *
                      </label>
                      <input
                        id={`${uid}-sqname-${quote.id}`}
                        type="text"
                        list={scopeQuoteListId}
                        maxLength={TENDER_STRING_LIMITS.scopeQuoteName}
                        value={quote.name}
                        onChange={(e) =>
                          updateScopeQuoteRow(quote.id, (sq) => ({
                            ...sq,
                            name: e.target.value,
                          }))
                        }
                        placeholder="np. Elektryka, Geologia..."
                        className="w-full rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 px-2 py-1 text-[11px] focus:outline-none focus:ring-2 focus:ring-sky-500"
                      />
                      {fieldErrors[`scope_quote_name_${quote.id}`] && (
                        <p className="mt-0.5 text-[10px] text-rose-700 dark:text-rose-300">
                          {fieldErrors[`scope_quote_name_${quote.id}`]}
                        </p>
                      )}
                    </div>

                    <div className="sm:col-span-3">
                      <label
                        htmlFor={`${uid}-sqprice-${quote.id}`}
                        className="block text-[10px] font-semibold text-slate-700 dark:text-slate-300 mb-0.5"
                      >
                        Proponowana wycena (zł) *
                      </label>
                      <input
                        id={`${uid}-sqprice-${quote.id}`}
                        type="text"
                        inputMode="decimal"
                        value={quote.proposedPriceText}
                        onChange={(e) =>
                          updateScopeQuoteRow(quote.id, (sq) => ({
                            ...sq,
                            proposedPriceText: e.target.value,
                          }))
                        }
                        placeholder="0,00"
                        className="w-full rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 px-2 py-1 text-[11px] font-mono tabular-nums focus:outline-none focus:ring-2 focus:ring-sky-500"
                      />
                      {fieldErrors[`scope_quote_price_${quote.id}`] && (
                        <p className="mt-0.5 text-[10px] text-rose-700 dark:text-rose-300">
                          {fieldErrors[`scope_quote_price_${quote.id}`]}
                        </p>
                      )}
                    </div>

                    <div className="sm:col-span-4">
                      <label
                        htmlFor={`${uid}-sqnotes-${quote.id}`}
                        className="block text-[10px] font-semibold text-slate-700 dark:text-slate-300 mb-0.5"
                      >
                        Uwagi do branży
                      </label>
                      <input
                        id={`${uid}-sqnotes-${quote.id}`}
                        type="text"
                        maxLength={TENDER_STRING_LIMITS.scopeQuoteNotes}
                        value={quote.notes}
                        onChange={(e) =>
                          updateScopeQuoteRow(quote.id, (sq) => ({
                            ...sq,
                            notes: e.target.value,
                          }))
                        }
                        placeholder="Opcjonalne uwagi..."
                        className="w-full rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 px-2 py-1 text-[11px] focus:outline-none focus:ring-2 focus:ring-sky-500"
                      />
                      {fieldErrors[`scope_quote_notes_${quote.id}`] && (
                        <p className="mt-0.5 text-[10px] text-rose-700 dark:text-rose-300">
                          {fieldErrors[`scope_quote_notes_${quote.id}`]}
                        </p>
                      )}
                    </div>

                    <div className="sm:col-span-1 flex items-end justify-end sm:pt-4">
                      <button
                        type="button"
                        onClick={() => handleRemoveScopeQuote(quote.id)}
                        aria-label={`Usuń branżę ${qIdx + 1}`}
                        className="p-1 rounded text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-900/50 transition-colors"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  {/* Lista ofert podwykonawców dla branży */}
                  <div className="pl-2.5 border-l-2 border-slate-200 dark:border-slate-700 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2 text-[10px]">
                        <span className="font-semibold text-slate-700 dark:text-slate-300">
                          Oferty podwykonawców ({quote.offers.length}/{MAX_OFFERS_PER_SCOPE_QUOTE})
                        </span>
                        {computedQuote?.isSelected && computedQuote.margin !== null && (
                          <span
                            className={`font-mono tabular-nums font-semibold ${
                              computedQuote.margin < 0
                                ? 'text-rose-700 dark:text-rose-300'
                                : 'text-emerald-700 dark:text-emerald-300'
                            }`}
                          >
                            Marża: {formatTenderPln(computedQuote.margin)}
                            {computedQuote.marginPercent !== null
                              ? ` (${formatTenderPercent(computedQuote.marginPercent)})`
                              : ''}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5">
                        {quote.selectedOfferId && (
                          <button
                            type="button"
                            onClick={() => handleSelectScopeOffer(quote.id, '')}
                            className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 text-[10px] font-medium"
                          >
                            Wyczyść wybór
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={quote.offers.length >= MAX_OFFERS_PER_SCOPE_QUOTE}
                          onClick={() => handleAddScopeOffer(quote.id)}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-sky-300 dark:border-sky-700 bg-sky-50 dark:bg-sky-950/60 text-sky-900 dark:text-sky-200 hover:bg-sky-100 dark:hover:bg-sky-900/60 disabled:opacity-40 disabled:cursor-not-allowed text-[10px] font-semibold transition-colors"
                        >
                          <Plus className="w-3 h-3" aria-hidden="true" />
                          <span>Dodaj ofertę</span>
                        </button>
                      </div>
                    </div>

                    {fieldErrors[`scope_quote_offers_${quote.id}`] && (
                      <p className="text-[10px] text-rose-700 dark:text-rose-300">
                        {fieldErrors[`scope_quote_offers_${quote.id}`]}
                      </p>
                    )}

                    {quote.offers.length === 0 ? (
                      <p className="text-[10px] text-slate-600 dark:text-slate-400">
                        Brak ofert podwykonawców w tej branży.
                      </p>
                    ) : (
                      <div
                        role="radiogroup"
                        aria-label={`Wybór oferty podwykonawcy dla branży ${quote.name.trim() || `#${qIdx + 1}`}`}
                        className="space-y-1.5"
                      >
                        {quote.offers.map((offer, oIdx) => {
                          const isSelected = quote.selectedOfferId === offer.id;
                          const isCheapest = cheapestInfo.cheapestOfferIds.has(offer.id);
                          const diffText = isSelected
                            ? formatScopeOfferDifferenceFromCheapest(
                                cheapestInfo.differenceSelectedVsCheapest
                              )
                            : null;

                          return (
                            <div
                              key={offer.id}
                              data-testid={`scope-offer-row-${qIdx}-${oIdx}`}
                              className={`rounded border p-2 space-y-1.5 ${
                                isSelected
                                  ? 'border-sky-400 dark:border-sky-700 bg-sky-50/50 dark:bg-sky-950/30'
                                  : 'border-slate-200 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-950/50'
                              }`}
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex flex-wrap items-center gap-2">
                                  <label className="inline-flex items-center gap-1.5 cursor-pointer select-none text-[11px] font-semibold text-slate-900 dark:text-slate-100">
                                    <input
                                      type="radio"
                                      name={`${uid}-sqsel-${quote.id}`}
                                      checked={isSelected}
                                      onChange={() => handleSelectScopeOffer(quote.id, offer.id)}
                                      className="border-slate-300 dark:border-slate-600 text-sky-600 focus:ring-sky-500"
                                    />
                                    <span>Wybierz tę ofertę</span>
                                  </label>

                                  {isCheapest && (
                                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-100 dark:bg-emerald-950/70 text-emerald-900 dark:text-emerald-200 border border-emerald-300 dark:border-emerald-700">
                                      <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                                      <span>Najtańsza</span>
                                    </span>
                                  )}

                                  {diffText && (
                                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-100 dark:bg-amber-950/70 text-amber-900 dark:text-amber-200 border border-amber-300 dark:border-amber-700 font-mono tabular-nums">
                                      <AlertTriangle className="w-3 h-3" aria-hidden="true" />
                                      <span>{diffText}</span>
                                    </span>
                                  )}
                                </div>

                                <button
                                  type="button"
                                  onClick={() => handleRemoveScopeOffer(quote.id, offer.id)}
                                  aria-label={`Usuń ofertę ${oIdx + 1} w branży ${qIdx + 1}`}
                                  className="p-1 rounded text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-900/50 transition-colors"
                                >
                                  <Trash2 className="w-3 h-3" aria-hidden="true" />
                                </button>
                              </div>

                              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-start">
                                <div className="sm:col-span-4">
                                  <ContractorCombobox
                                    id={`${uid}-sqocid-${offer.id}`}
                                    label="Kontrahent z bazy"
                                    contractors={contractors}
                                    value={offer.contractorId}
                                    activeOnly={true}
                                    allowClear={true}
                                    compact={true}
                                    currentUser={currentUser}
                                    onContractorCreated={onContractorCreated}
                                    allLabel="Wpis ręczny (spoza bazy)"
                                    placeholder="Wybierz kontrahenta..."
                                    onChange={(cid, contractor) =>
                                      updateScopeOfferRow(quote.id, offer.id, (o) => ({
                                        ...o,
                                        contractorId: cid,
                                        contractorName: contractor
                                          ? contractor.name
                                          : cid === '' && o.contractorId
                                            ? ''
                                            : o.contractorName,
                                      }))
                                    }
                                  />
                                </div>

                                <div className="sm:col-span-3">
                                  <label
                                    htmlFor={`${uid}-sqocname-${offer.id}`}
                                    className="block text-[10px] font-semibold text-slate-700 dark:text-slate-300 mb-0.5"
                                  >
                                    {offer.contractorId
                                      ? 'Nazwa wyświetlana podwykonawcy'
                                      : 'Nazwa podwykonawcy (ręcznie) *'}
                                  </label>
                                  <input
                                    id={`${uid}-sqocname-${offer.id}`}
                                    type="text"
                                    maxLength={TENDER_STRING_LIMITS.scopeOfferContractorName}
                                    value={offer.contractorName}
                                    onChange={(e) =>
                                      updateScopeOfferRow(quote.id, offer.id, (o) => ({
                                        ...o,
                                        contractorName: e.target.value,
                                      }))
                                    }
                                    placeholder="Wpisz nazwę podwykonawcy"
                                    className="w-full rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 px-2 py-1 text-[11px] focus:outline-none focus:ring-2 focus:ring-sky-500"
                                  />
                                  {fieldErrors[`scope_offer_contractor_${offer.id}`] && (
                                    <p className="mt-0.5 text-[10px] text-rose-700 dark:text-rose-300">
                                      {fieldErrors[`scope_offer_contractor_${offer.id}`]}
                                    </p>
                                  )}
                                </div>

                                <div className="sm:col-span-2">
                                  <label
                                    htmlFor={`${uid}-sqoamt-${offer.id}`}
                                    className="block text-[10px] font-semibold text-slate-700 dark:text-slate-300 mb-0.5"
                                  >
                                    Kwota (zł) *
                                  </label>
                                  <input
                                    id={`${uid}-sqoamt-${offer.id}`}
                                    type="text"
                                    inputMode="decimal"
                                    value={offer.amountText}
                                    onChange={(e) =>
                                      updateScopeOfferRow(quote.id, offer.id, (o) => ({
                                        ...o,
                                        amountText: e.target.value,
                                      }))
                                    }
                                    placeholder="0,00"
                                    className="w-full rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 px-2 py-1 text-[11px] font-mono tabular-nums focus:outline-none focus:ring-2 focus:ring-sky-500"
                                  />
                                  {fieldErrors[`scope_offer_amount_${offer.id}`] && (
                                    <p className="mt-0.5 text-[10px] text-rose-700 dark:text-rose-300">
                                      {fieldErrors[`scope_offer_amount_${offer.id}`]}
                                    </p>
                                  )}
                                </div>

                                <div className="sm:col-span-3">
                                  <label
                                    htmlFor={`${uid}-sqovalid-${offer.id}`}
                                    className="block text-[10px] font-semibold text-slate-700 dark:text-slate-300 mb-0.5"
                                  >
                                    Ważna do
                                  </label>
                                  <input
                                    id={`${uid}-sqovalid-${offer.id}`}
                                    type="date"
                                    value={offer.validUntil}
                                    onChange={(e) =>
                                      updateScopeOfferRow(quote.id, offer.id, (o) => ({
                                        ...o,
                                        validUntil: e.target.value,
                                      }))
                                    }
                                    className="w-full rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 px-2 py-1 text-[11px] font-mono focus:outline-none focus:ring-2 focus:ring-sky-500"
                                  />
                                  {fieldErrors[`scope_offer_valid_${offer.id}`] && (
                                    <p className="mt-0.5 text-[10px] text-rose-700 dark:text-rose-300">
                                      {fieldErrors[`scope_offer_valid_${offer.id}`]}
                                    </p>
                                  )}
                                </div>
                              </div>

                              <div>
                                <input
                                  id={`${uid}-sqonotes-${offer.id}`}
                                  type="text"
                                  maxLength={TENDER_STRING_LIMITS.scopeOfferNotes}
                                  value={offer.notes}
                                  aria-label={`Uwagi do oferty ${oIdx + 1} w branży ${qIdx + 1}`}
                                  onChange={(e) =>
                                    updateScopeOfferRow(quote.id, offer.id, (o) => ({
                                      ...o,
                                      notes: e.target.value,
                                    }))
                                  }
                                  placeholder="Opcjonalne uwagi do oferty podwykonawcy..."
                                  className="w-full rounded border border-slate-200 dark:border-slate-700/80 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200 px-2 py-1 text-[10px]"
                                />
                                {fieldErrors[`scope_offer_notes_${offer.id}`] && (
                                  <p className="mt-0.5 text-[10px] text-rose-700 dark:text-rose-300">
                                    {fieldErrors[`scope_offer_notes_${offer.id}`]}
                                  </p>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Pasek bilansu na żywo */}
        {form.scopeQuotes.length > 0 && (
          <div
            aria-live="polite"
            data-testid="scope-quotes-live-balance"
            className={`rounded-lg border p-3 space-y-2 ${
              balanceStatus.isLoss
                ? 'border-rose-300 dark:border-rose-800 bg-rose-50/70 dark:bg-rose-950/30'
                : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-bold text-slate-900 dark:text-white">
                Bilans przetargu (podgląd na żywo)
              </span>

              <div className="flex flex-wrap items-center gap-1.5">
                {liveScopeQuotesBalance.unselectedCount > 0 && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-amber-100 dark:bg-amber-950/80 text-amber-900 dark:text-amber-200 border border-amber-300 dark:border-amber-700">
                    <AlertTriangle className="w-3 h-3" aria-hidden="true" />
                    <span>Niewybrane branże: {liveScopeQuotesBalance.unselectedCount}</span>
                  </span>
                )}
                {balanceStatus.isLoss && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-rose-100 dark:bg-rose-950/80 text-rose-900 dark:text-rose-200 border border-rose-300 dark:border-rose-700">
                    <AlertTriangle className="w-3 h-3" aria-hidden="true" />
                    <span>Strata</span>
                  </span>
                )}
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 text-[11px]">
              <div className="rounded border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 px-2 py-1.5">
                <div className="text-[10px] text-slate-600 dark:text-slate-400">Cena naszej oferty</div>
                <div className="font-mono tabular-nums font-bold text-slate-900 dark:text-white">
                  {formatTenderPln(liveScopeQuotesBalance.ourOfferPrice)}
                </div>
              </div>

              <div className="rounded border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 px-2 py-1.5">
                <div className="text-[10px] text-slate-600 dark:text-slate-400">Suma wycen</div>
                <div className="font-mono tabular-nums font-bold text-slate-900 dark:text-white">
                  {formatTenderPln(liveScopeQuotesBalance.totalProposedPrice)}
                </div>
              </div>

              <div className="rounded border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 px-2 py-1.5">
                <div className="text-[10px] text-slate-600 dark:text-slate-400">Suma wybranych kosztów</div>
                <div className="font-mono tabular-nums font-bold text-slate-900 dark:text-white">
                  {formatTenderPln(liveScopeQuotesBalance.totalSelectedCost)}
                </div>
              </div>

              <div className="rounded border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 px-2 py-1.5">
                <div className="text-[10px] text-slate-600 dark:text-slate-400">Marża</div>
                <div
                  className={`font-mono tabular-nums font-bold ${
                    liveScopeQuotesBalance.totalMargin !== null &&
                    liveScopeQuotesBalance.totalMargin < 0
                      ? 'text-rose-700 dark:text-rose-300'
                      : 'text-slate-900 dark:text-white'
                  }`}
                >
                  {formatTenderPln(liveScopeQuotesBalance.totalMargin)}
                  {liveScopeQuotesBalance.totalMarginPercent !== null
                    ? ` (${formatTenderPercent(liveScopeQuotesBalance.totalMarginPercent)})`
                    : ''}
                </div>
              </div>

              <div
                className={`rounded border px-2 py-1.5 ${
                  balanceStatus.isLoss
                    ? 'border-rose-300 dark:border-rose-700 bg-rose-100/80 dark:bg-rose-950/60'
                    : 'border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60'
                }`}
              >
                <div className="text-[10px] text-slate-700 dark:text-slate-300">Bilans przetargu</div>
                <div
                  className={`font-mono tabular-nums font-bold ${
                    balanceStatus.isLoss
                      ? 'text-rose-800 dark:text-rose-200'
                      : 'text-emerald-800 dark:text-emerald-300'
                  }`}
                >
                  {balanceStatus.formatted}
                  {balanceStatus.isLoss ? ' (Strata)' : ''}
                </div>
              </div>

              <div className="rounded border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 px-2 py-1.5">
                <div className="text-[10px] text-slate-600 dark:text-slate-400">
                  Bilans przy najtańszych
                </div>
                <div
                  className={`font-mono tabular-nums font-bold ${
                    cheapestBalanceStatus.isLoss
                      ? 'text-rose-800 dark:text-rose-200'
                      : 'text-slate-900 dark:text-white'
                  }`}
                >
                  {cheapestBalanceStatus.formatted}
                  {cheapestBalanceStatus.isLoss ? ' (Strata)' : ''}
                </div>
              </div>
            </div>

            {liveScopeQuotesBalance.ownComponentsCost > 0 && (
              <p className="text-[10px] text-slate-600 dark:text-slate-400">
                Uwzględniono koszty własne ze składowych:{' '}
                <span className="font-mono tabular-nums font-semibold">
                  {formatTenderPln(liveScopeQuotesBalance.ownComponentsCost)}
                </span>
              </p>
            )}

            {liveScopeQuotesBalance.warnings.length > 0 && (
              <div
                role="status"
                className="rounded border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/60 text-amber-950 dark:text-amber-100 px-2.5 py-2 space-y-1 text-[11px]"
              >
                {liveScopeQuotesBalance.warnings.map((warningText, wIdx) => (
                  <div key={wIdx} className="flex items-start gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-700 dark:text-amber-300" aria-hidden="true" />
                    <span>{warningText}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      className="fixed inset-0 z-60 bg-slate-950/65 backdrop-blur-2xs flex items-center justify-center p-3 sm:p-5"
      {...backdropProps}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`w-full max-w-4xl max-h-[92vh] rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-2xl flex flex-col overflow-hidden ${flashClassName}`}
      >
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between bg-slate-50/70 dark:bg-slate-950/50 text-slate-900 dark:text-slate-100">
          <h2 id={titleId} className="text-sm font-bold text-slate-900 dark:text-white">
            {isEditing ? 'Edycja przetargu' : 'Nowy przetarg'}
          </h2>
          <button
            type="button"
            onClick={requestClose}
            aria-label="Zamknij formularz przetargu"
            className="p-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto p-5 space-y-5 text-xs">
          {saveSubmit.submitError && (
            <div className="space-y-2">
              <FormError
                id={errorAlertId}
                error={saveSubmit.submitError}
                alertRef={saveSubmit.alertRef}
                onDismiss={saveSubmit.clearError}
              />
              {conflictTender && (
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={handleApplyConflictLatest}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-700 hover:bg-amber-800 text-white font-semibold"
                  >
                    <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Odśwież najnowsze dane</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Podstawowe dane */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            <div className="md:col-span-2">
              <label htmlFor={`${uid}-name`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Nazwa przetargu <span className="text-rose-600 dark:text-rose-400">*</span>
              </label>
              <input
                id={`${uid}-name`}
                type="text"
                maxLength={200}
                value={form.name}
                onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
                aria-invalid={Boolean(fieldErrors.name) || saveSubmit.errorField === 'name' || undefined}
                aria-describedby={fieldErrors.name || saveSubmit.errorField === 'name' ? errorAlertId : undefined}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-sky-500"
                placeholder="np. Przebudowa drogi powiatowej nr 1245..."
              />
              {fieldErrors.name && (
                <p className="mt-1 text-[11px] text-rose-700 dark:text-rose-300">{fieldErrors.name}</p>
              )}
            </div>

            <div>
              <ClientCombobox
                id={`${uid}-authority`}
                label="Zamawiający (publiczny)"
                required
                clients={clients}
                value={form.clientId}
                kindFilter="public"
                activeOnly={true}
                currentUser={currentUser}
                onClientCreated={onClientCreated}
                placeholder="Wyszukaj zamawiającego publicznego..."
                ariaInvalid={
                  Boolean(fieldErrors.clientId || fieldErrors.contractingAuthority) ||
                  saveSubmit.errorField === 'clientId' ||
                  saveSubmit.errorField === 'contractingAuthority' ||
                  undefined
                }
                ariaDescribedBy={
                  fieldErrors.clientId ||
                  fieldErrors.contractingAuthority ||
                  saveSubmit.errorField === 'clientId' ||
                  saveSubmit.errorField === 'contractingAuthority'
                    ? errorAlertId
                    : undefined
                }
                error={fieldErrors.clientId || fieldErrors.contractingAuthority}
                onChange={(cid, client) => {
                  setForm((p) => ({
                    ...p,
                    clientId: cid,
                    contractingAuthority: client ? client.name : '',
                  }));
                  if (cid) {
                    setFieldErrors((prev) => {
                      if (!prev.clientId && !prev.contractingAuthority) return prev;
                      const next = { ...prev };
                      delete next.clientId;
                      delete next.contractingAuthority;
                      return next;
                    });
                  }
                }}
              />
            </div>

            <div>
              <label htmlFor={`${uid}-ref`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Numer referencyjny
              </label>
              <input
                id={`${uid}-ref`}
                type="text"
                maxLength={100}
                value={form.referenceNumber}
                onChange={(e) => setForm((p) => ({ ...p, referenceNumber: e.target.value }))}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-3 py-1.5 font-mono focus:outline-none focus:ring-2 focus:ring-sky-500"
                placeholder="np. ZP.271.14.2026"
              />
            </div>
          </div>

          {/* Firma i tryb udziału */}
          <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/35 p-3.5 space-y-3">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5 items-start">
              <SearchableSelect
                id={`${uid}-company`}
                label="Firma"
                testId="tender-company"
                options={companySelectOptions}
                value={form.companyId}
                emptyLabel="— bez przypisania —"
                placeholder="— bez przypisania —"
                error={fieldErrors.companyId}
                errorId={`${uid}-company-err`}
                ariaInvalid={
                  Boolean(fieldErrors.companyId) || saveSubmit.errorField === 'companyId' || undefined
                }
                ariaDescribedBy={
                  fieldErrors.companyId || saveSubmit.errorField === 'companyId'
                    ? errorAlertId
                    : undefined
                }
                onChange={(nextCompanyId) => {
                  setForm((p) => ({ ...p, companyId: nextCompanyId }));
                  setFieldErrors((prev) => {
                    if (!prev.companyId) return prev;
                    const next = { ...prev };
                    delete next.companyId;
                    return next;
                  });
                }}
              />

              <fieldset className="space-y-1">
                <legend className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                  Udział
                </legend>
                <div
                  role="radiogroup"
                  aria-label="Udział w przetargu"
                  className="flex flex-wrap items-center gap-4 py-1"
                >
                  {(['bidding', 'watching'] as const).map((mode) => {
                    const checked = form.participation === mode;
                    const modeTestId =
                      mode === 'bidding'
                        ? 'tender-participation-bidding'
                        : 'tender-participation-watching';
                    return (
                      <label
                        key={mode}
                        className="inline-flex items-center gap-2 cursor-pointer select-none text-slate-900 dark:text-slate-100"
                      >
                        <input
                          type="radio"
                          name={`${uid}-participation`}
                          value={mode}
                          data-testid={modeTestId}
                          checked={checked}
                          onChange={() => {
                            setForm((p) => ({ ...p, participation: mode }));
                            setFieldErrors((prev) => {
                              if (!prev.participation && !prev.winnerBidderId) return prev;
                              const next = { ...prev };
                              delete next.participation;
                              return next;
                            });
                          }}
                          className="border-slate-400 dark:border-slate-500 text-sky-700 focus:ring-sky-500"
                        />
                        <span className="font-medium">
                          {TENDER_PARTICIPATION_LABELS[mode]}
                        </span>
                      </label>
                    );
                  })}
                </div>
                {fieldErrors.participation && (
                  <p className="text-[11px] text-rose-700 dark:text-rose-300">
                    {fieldErrors.participation}
                  </p>
                )}
              </fieldset>
            </div>

            {(() => {
              const ourBidder = form.bidders.find((b) => b.isOurs && !b.isDisqualified);
              const effectiveCompanyId = form.companyId || ourBidder?.companyId || '';
              const effectiveCompany = effectiveCompanyId
                ? companies.find((c) => c.id === effectiveCompanyId)
                : undefined;
              const limitMode = resolveTenderVatLimitMode(effectiveCompany, form.participation);
              const ourParsedPrice =
                ourBidder && ourBidder.priceText.trim() ? parseMoney(ourBidder.priceText) : null;
              const fallbackDateStr =
                form.executionDate.trim() || form.resolutionDate.trim();
              const fallbackYearNum = /^\d{4}/.test(fallbackDateStr)
                ? Number(fallbackDateStr.slice(0, 4))
                : new Date().getFullYear();

              const draftTenderForVat =
                ourBidder && effectiveCompany
                  ? {
                      id: initialTender?.id || 'draft-tender',
                      name: form.name,
                      contractingAuthority: form.contractingAuthority,
                      resolutionDate: form.resolutionDate,
                      ...(form.executionDate.trim()
                        ? { executionDate: form.executionDate.trim() }
                        : {}),
                      status: (form.status === 'cancelled'
                        ? 'cancelled'
                        : form.status === 'resolved'
                          ? 'resolved'
                          : 'announced') as TenderStatus,
                      companyId: effectiveCompany.id,
                      participation: form.participation,
                      priceBasis: form.priceBasis,
                      winnerBidderId: form.winnerBidderId || undefined,
                      bidders: [
                        {
                          id: ourBidder.id,
                          name: ourBidder.name,
                          price: ourParsedPrice ?? undefined,
                          isOurs: true,
                          companyId: ourBidder.companyId || undefined,
                          isDisqualified: ourBidder.isDisqualified,
                        },
                      ],
                      plannedPayments: form.plannedPayments
                        .map((pp) => ({
                          id: pp.id,
                          title: pp.title,
                          amount: pp.amountText.trim() ? (parseMoney(pp.amountText) ?? 0) : 0,
                          dueDate: pp.dueDate.trim(),
                        }))
                        .filter(
                          (pp) =>
                            pp.amount > 0 && /^\d{4}-\d{2}-\d{2}$/.test(pp.dueDate)
                        ),
                      createdAt: '',
                      createdBy: '',
                      updatedAt: '',
                      revision: initialTender?.revision || 1,
                    }
                  : null;

              const isCancelled = form.status === 'cancelled';
              const isLost =
                form.status === 'resolved' &&
                Boolean(form.winnerBidderId) &&
                (!ourBidder || form.winnerBidderId !== ourBidder.id);
              const isExcludedByStatus = isCancelled || isLost;
              const statusNotCountedReason = isCancelled
                ? 'Nie wlicza się do limitu (przetarg unieważniony).'
                : isLost
                  ? 'Nie wlicza się do limitu (przetarg przegrany).'
                  : null;

              const vatRev =
                limitMode.countsTowardLimit &&
                draftTenderForVat &&
                ourBidder &&
                !isExcludedByStatus
                  ? getTenderRevenueEntries(draftTenderForVat, companies, vatRates)
                  : { entries: [], warnings: [] };

              return (
                <VatLimitNotice
                  companyId={effectiveCompany?.id || ''}
                  isVatExempt={effectiveCompany?.vatPayer === false}
                  participation={form.participation}
                  isExcluded={isExcludedByStatus}
                  showNotCountedNote={true}
                  notCountedMessage={
                    statusNotCountedReason || limitMode.notCountedReason || undefined
                  }
                  entries={vatRev.entries}
                  fallbackYears={[fallbackYearNum]}
                  excludeTenderId={initialTender?.id}
                  refreshKey={refreshKey}
                  subjectLabel="po uwzględnieniu przetargu"
                  extraWarnings={vatRev.warnings}
                  testId="tender-vat-limit-notice"
                />
              );
            })()}
          </div>

          {/* Status, podstawa cen i daty */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3.5">
            <div>
              <label htmlFor={`${uid}-status`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Status postępowania
              </label>
              <select
                id={`${uid}-status`}
                value={form.status}
                onChange={(e) => {
                  const nextStatus = e.target.value as TenderStatus;
                  setForm((p) => ({
                    ...p,
                    status: nextStatus,
                    winnerBidderId: nextStatus === 'resolved' ? p.winnerBidderId : '',
                  }));
                }}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-sky-500"
              >
                <option value="announced">{TENDER_STATUS_LABELS.announced}</option>
                <option value="resolved">{TENDER_STATUS_LABELS.resolved}</option>
                <option value="cancelled">{TENDER_STATUS_LABELS.cancelled}</option>
              </select>
            </div>

            <div>
              <span className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Podstawa cen
              </span>
              <div
                role="group"
                aria-label="Podstawa cen budżetu i ofert"
                className="grid grid-cols-2 rounded-lg border border-slate-300 dark:border-slate-700 overflow-hidden"
              >
                {(['gross', 'net'] as const).map((basis) => {
                  const active = form.priceBasis === basis;
                  return (
                    <button
                      key={basis}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setForm((p) => ({ ...p, priceBasis: basis }))}
                      className={`py-1.5 text-center font-semibold transition-colors ${
                        active
                          ? 'bg-sky-700 dark:bg-sky-700 text-white'
                          : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700'
                      }`}
                    >
                      {TENDER_PRICE_BASIS_LABELS[basis]}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <label htmlFor={`${uid}-annDate`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Data ogłoszenia
              </label>
              <input
                id={`${uid}-annDate`}
                type="date"
                value={form.announcementDate}
                onChange={(e) => setForm((p) => ({ ...p, announcementDate: e.target.value }))}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-2.5 py-1.5 font-mono focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
            </div>

            <div>
              <label htmlFor={`${uid}-subDate`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Termin składania ofert
              </label>
              <input
                id={`${uid}-subDate`}
                type="date"
                value={form.submissionDeadline}
                onChange={(e) => setForm((p) => ({ ...p, submissionDeadline: e.target.value }))}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-2.5 py-1.5 font-mono focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
            </div>

            <div>
              <label htmlFor={`${uid}-resDate`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Data rozstrzygnięcia <span className="text-rose-600 dark:text-rose-400">*</span>
              </label>
              <input
                id={`${uid}-resDate`}
                type="date"
                value={form.resolutionDate}
                onChange={(e) => setForm((p) => ({ ...p, resolutionDate: e.target.value }))}
                aria-invalid={Boolean(fieldErrors.resolutionDate) || saveSubmit.errorField === 'resolutionDate' || undefined}
                aria-describedby={fieldErrors.resolutionDate || saveSubmit.errorField === 'resolutionDate' ? errorAlertId : undefined}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-2.5 py-1.5 font-mono focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
              {fieldErrors.resolutionDate && (
                <p className="mt-1 text-[11px] text-rose-700 dark:text-rose-300">
                  {fieldErrors.resolutionDate}
                </p>
              )}
            </div>
          </div>

          {/* Budżet, zakres i link */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
            <div>
              <label htmlFor={`${uid}-budget`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Cena zamawiającego ({TENDER_PRICE_BASIS_LABELS[form.priceBasis].toLowerCase()}, zł)
              </label>
              <input
                id={`${uid}-budget`}
                type="text"
                inputMode="decimal"
                value={form.authorityBudgetText}
                onChange={(e) => setForm((p) => ({ ...p, authorityBudgetText: e.target.value }))}
                aria-invalid={Boolean(fieldErrors.authorityBudget) || saveSubmit.errorField === 'authorityBudget' || undefined}
                aria-describedby={fieldErrors.authorityBudget || saveSubmit.errorField === 'authorityBudget' ? errorAlertId : undefined}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-3 py-1.5 font-mono tabular-nums focus:outline-none focus:ring-2 focus:ring-sky-500"
                placeholder="np. 250 000,00"
              />
              {fieldErrors.authorityBudget && (
                <p className="mt-1 text-[11px] text-rose-700 dark:text-rose-300">
                  {fieldErrors.authorityBudget}
                </p>
              )}
            </div>

            <div>
              <label htmlFor={`${uid}-scopeQty`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Zakres (ilość)
              </label>
              <input
                id={`${uid}-scopeQty`}
                type="text"
                inputMode="decimal"
                value={form.scopeQuantityText}
                onChange={(e) => setForm((p) => ({ ...p, scopeQuantityText: e.target.value }))}
                aria-invalid={Boolean(fieldErrors.scopeQuantity) || saveSubmit.errorField === 'scopeQuantity' || undefined}
                aria-describedby={fieldErrors.scopeQuantity || saveSubmit.errorField === 'scopeQuantity' ? errorAlertId : undefined}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-3 py-1.5 font-mono tabular-nums focus:outline-none focus:ring-2 focus:ring-sky-500"
                placeholder="np. 12,5"
              />
              {fieldErrors.scopeQuantity && (
                <p className="mt-1 text-[11px] text-rose-700 dark:text-rose-300">
                  {fieldErrors.scopeQuantity}
                </p>
              )}
            </div>

            <div>
              <label htmlFor={`${uid}-scopeUnit`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Jednostka zakresu
              </label>
              <input
                id={`${uid}-scopeUnit`}
                type="text"
                list={unitListId}
                maxLength={20}
                value={form.scopeUnit}
                onChange={(e) => setForm((p) => ({ ...p, scopeUnit: e.target.value }))}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-sky-500"
                placeholder="np. km, m2, ha"
              />
              <datalist id={unitListId}>
                {COMMON_SCOPE_UNITS.map((u) => (
                  <option key={u} value={u} />
                ))}
              </datalist>
            </div>

            <div>
              <label htmlFor={`${uid}-url`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Link do ogłoszenia (http/https)
              </label>
              <input
                id={`${uid}-url`}
                type="url"
                maxLength={500}
                value={form.url}
                onChange={(e) => setForm((p) => ({ ...p, url: e.target.value }))}
                aria-invalid={Boolean(fieldErrors.url) || saveSubmit.errorField === 'url' || undefined}
                aria-describedby={fieldErrors.url || saveSubmit.errorField === 'url' ? errorAlertId : undefined}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-sky-500"
                placeholder="https://ezamowienia.gov.pl/..."
              />
              {fieldErrors.url && (
                <p className="mt-1 text-[11px] text-rose-700 dark:text-rose-300">{fieldErrors.url}</p>
              )}
            </div>
          </div>

          {/* Oferenci dynamiczna lista */}
          <div className="space-y-2.5 pt-2 border-t border-slate-200 dark:border-slate-800">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-bold text-slate-900 dark:text-white">
                  Oferenci w przetargu ({form.bidders.length})
                </h3>
                <p className="text-[11px] text-slate-600 dark:text-slate-400">
                  Ceny oferentów wprowadzane są jako {TENDER_PRICE_BASIS_LABELS[form.priceBasis].toLowerCase()}.
                  {form.status !== 'resolved' &&
                    ' Wskazanie zwycięzcy jest dostępne po ustawieniu statusu „Rozstrzygnięty”.'}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {form.winnerBidderId && (
                  <button
                    type="button"
                    onClick={() => setForm((p) => ({ ...p, winnerBidderId: '' }))}
                    className="px-2.5 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 text-[11px] font-medium"
                  >
                    Wyczyść zwycięzcę
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleAddBidder}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 dark:bg-sky-700 hover:bg-slate-800 dark:hover:bg-sky-600 text-white font-semibold transition-colors"
                >
                  <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Dodaj oferenta</span>
                </button>
              </div>
            </div>

            {fieldErrors.winnerBidderId && (
              <p className="text-[11px] text-rose-700 dark:text-rose-300">{fieldErrors.winnerBidderId}</p>
            )}

            {form.bidders.length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-300 dark:border-slate-700 p-4 text-center text-slate-600 dark:text-slate-400">
                Brak dodanych oferentów. Kliknij „Dodaj oferenta”, aby zarejestrować złożone oferty.
              </div>
            ) : (
              <div className="space-y-2">
                {form.bidders.map((row, idx) => {
                  const parsedPrice = row.priceText.trim() ? parseMoney(row.priceText) : null;
                  const live = computeLiveBidderPreview(
                    parsedPrice,
                    parsedScopePreview,
                    parsedBudgetPreview
                  );
                  const isWinner = form.status === 'resolved' && form.winnerBidderId === row.id;

                  return (
                    <div
                      key={row.id}
                      className={`rounded-lg border p-3 space-y-2 ${
                        isWinner
                          ? 'border-emerald-300 dark:border-emerald-700 bg-emerald-50/50 dark:bg-emerald-950/30 text-slate-900 dark:text-slate-100'
                          : row.isOurs
                            ? 'border-sky-300 dark:border-sky-800 bg-sky-50/40 dark:bg-sky-950/25 text-slate-900 dark:text-slate-100'
                            : 'border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/40 text-slate-900 dark:text-slate-100'
                      }`}
                    >
                      <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-start">
                        <div className="md:col-span-5">
                          <label
                            htmlFor={`${uid}-bname-${row.id}`}
                            className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1"
                          >
                            Oferent #{idx + 1} <span className="text-rose-600 dark:text-rose-400">*</span>
                          </label>
                          <input
                            id={`${uid}-bname-${row.id}`}
                            type="text"
                            maxLength={200}
                            value={row.name}
                            onChange={(e) =>
                              updateBidderRow(row.id, (r) => ({ ...r, name: e.target.value }))
                            }
                            className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-sky-500"
                            placeholder="Nazwa wykonawcy"
                          />
                          {fieldErrors[`bidder_name_${row.id}`] && (
                            <p className="mt-0.5 text-[11px] text-rose-700 dark:text-rose-300">
                              {fieldErrors[`bidder_name_${row.id}`]}
                            </p>
                          )}
                        </div>

                        <div className="md:col-span-3">
                          <label
                            htmlFor={`${uid}-bprice-${row.id}`}
                            className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1"
                          >
                            Cena oferty ({TENDER_PRICE_BASIS_LABELS[form.priceBasis].toLowerCase()}, zł)
                          </label>
                          <input
                            id={`${uid}-bprice-${row.id}`}
                            type="text"
                            inputMode="decimal"
                            value={row.priceText}
                            onChange={(e) =>
                              updateBidderRow(row.id, (r) => ({ ...r, priceText: e.target.value }))
                            }
                            className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 px-2.5 py-1.5 font-mono tabular-nums focus:outline-none focus:ring-2 focus:ring-sky-500"
                            placeholder="np. 215 000,00"
                          />
                          {fieldErrors[`bidder_price_${row.id}`] && (
                            <p className="mt-0.5 text-[11px] text-rose-700 dark:text-rose-300">
                              {fieldErrors[`bidder_price_${row.id}`]}
                            </p>
                          )}
                        </div>

                        <div className="md:col-span-4 flex flex-wrap items-center gap-3 md:pt-6">
                          <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                            <input
                              type="checkbox"
                              checked={row.isOurs}
                              onChange={(e) => {
                                const checked = e.target.checked;
                                updateBidderRow(row.id, (r) => ({
                                  ...r,
                                  isOurs: checked,
                                  companyId: checked ? r.companyId : '',
                                  components: checked ? r.components : [],
                                }));
                              }}
                              className="rounded border-slate-300 dark:border-slate-600 text-sky-600 focus:ring-sky-500"
                            />
                            <span className="text-[11px] font-medium">To nasza oferta</span>
                          </label>

                          <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                            <input
                              type="checkbox"
                              checked={row.isDisqualified}
                              onChange={(e) => {
                                const checked = e.target.checked;
                                updateBidderRow(row.id, (r) => ({ ...r, isDisqualified: checked }));
                              }}
                              className="rounded border-slate-300 dark:border-slate-600 text-rose-600 focus:ring-rose-500"
                            />
                            <span className="text-[11px] font-medium">Odrzucona</span>
                          </label>

                          <label
                            title={
                              row.isOurs && form.participation === 'watching'
                                ? TENDER_WATCHING_COPY_HINT
                                : undefined
                            }
                            className={`inline-flex items-center gap-1 select-none ${
                              form.status === 'resolved' &&
                              !row.isDisqualified &&
                              !(row.isOurs && form.participation === 'watching')
                                ? 'cursor-pointer'
                                : 'opacity-50 cursor-not-allowed'
                            }`}
                          >
                            <input
                              type="radio"
                              name={`${uid}-winner`}
                              checked={isWinner}
                              disabled={
                                form.status !== 'resolved' ||
                                row.isDisqualified ||
                                (row.isOurs && form.participation === 'watching')
                              }
                              onChange={() =>
                                setForm((p) => ({ ...p, winnerBidderId: row.id }))
                              }
                              className="border-slate-300 dark:border-slate-600 text-emerald-600 focus:ring-emerald-500"
                            />
                            <Trophy className="w-3 h-3 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
                            <span className="text-[11px] font-semibold">Zwycięzca</span>
                          </label>

                          <button
                            type="button"
                            onClick={() => handleRemoveBidder(row.id)}
                            aria-label={`Usuń oferenta ${idx + 1}`}
                            className="ml-auto p-1 rounded text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-900/50 transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      </div>

                      {row.isOurs && form.participation === 'watching' && (
                        <p
                          data-testid="tender-watching-winner-hint"
                          className="text-[11px] text-amber-900 dark:text-amber-200 font-medium"
                        >
                          {TENDER_WATCHING_COPY_HINT}
                        </p>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                        {row.isOurs ? (
                          <div className="flex items-center gap-2">
                            <label htmlFor={`${uid}-bcomp-${row.id}`} className="text-slate-700 dark:text-slate-300 font-medium">
                              Nasza firma:
                            </label>
                            <select
                              id={`${uid}-bcomp-${row.id}`}
                              value={row.companyId}
                              onChange={(e) => {
                                const nextCompId = e.target.value;
                                const selectedComp = selectableCompanies.find(
                                  (c) => c.id === nextCompId
                                );
                                updateBidderRow(row.id, (r) => ({
                                  ...r,
                                  companyId: nextCompId,
                                  name: !r.name.trim() && selectedComp ? selectedComp.name : r.name,
                                }));
                              }}
                              className="rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 px-2 py-1 text-[11px] focus:outline-none focus:ring-1 focus:ring-sky-500"
                            >
                              <option value="">— Wybierz firmę (opcjonalnie) —</option>
                              {selectableCompanies.map((c) => (
                                <option key={c.id} value={c.id}>
                                  [{c.letter}] {c.name}
                                </option>
                              ))}
                            </select>
                          </div>
                        ) : (
                          <span />
                        )}

                        <div className="flex flex-wrap items-center gap-3 text-slate-600 dark:text-slate-400 font-mono tabular-nums">
                          <span>
                            Cena/jedn.:{' '}
                            <strong className="text-slate-800 dark:text-slate-200">
                              {formatTenderPricePerUnit(live.pricePerUnit, form.scopeUnit)}
                            </strong>
                          </span>
                          <span>
                            % budżetu:{' '}
                            <strong className="text-slate-800 dark:text-slate-200">
                              {formatTenderPercent(live.pctOfBudget)}
                            </strong>
                          </span>
                        </div>
                      </div>

                      {row.isOurs && (() => {
                        const componentsSum = roundMoney(
                          row.components.reduce((acc, c) => {
                            const val = c.amountText.trim() ? parseMoney(c.amountText) : null;
                            return acc + (val !== null ? val : 0);
                          }, 0)
                        );
                        const diff =
                          parsedPrice !== null ? roundMoney(parsedPrice - componentsSum) : null;
                        const diffMatches =
                          diff !== null &&
                          Math.abs(Math.round(componentsSum * 100) - Math.round(parsedPrice! * 100)) <= 5;
                        const canFillRemainder =
                          diff !== null && diff > 0.004 && row.components.length < 30;
                        const missingSelectedQuotesCount = selectedScopeQuoteOptions.filter(
                          (opt) =>
                            !row.components.some(
                              (c) =>
                                c.kind === 'subcontract' &&
                                c.sourceScopeQuoteId === opt.quote.id &&
                                c.sourceOfferId === opt.offer.id
                            )
                        ).length;
                        const canAddFromSelectedQuotes =
                          missingSelectedQuotesCount > 0 && row.components.length < 30;

                        return (
                          <div className="mt-2 pt-2.5 border-t border-sky-200/80 dark:border-sky-800/60 space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div>
                                <h4 className="text-[11px] font-bold text-slate-900 dark:text-white">
                                  Składowe ceny naszej oferty ({row.components.length}/30)
                                </h4>
                                <p className="text-[10px] text-slate-600 dark:text-slate-400">
                                  Podział na branże / pozycje w podstawie {TENDER_PRICE_BASIS_LABELS[form.priceBasis].toLowerCase()}. Suma musi być równa cenie oferty (±0,05 zł).
                                </p>
                              </div>

                              <div className="flex flex-wrap items-center gap-1.5">
                                <button
                                  type="button"
                                  data-testid="add-components-from-quotes-btn"
                                  disabled={!canAddFromSelectedQuotes}
                                  title={
                                    selectedScopeQuoteOptions.length === 0
                                      ? 'Wybierz oferty podwykonawców w wycenach branżowych, aby dodać składowe'
                                      : missingSelectedQuotesCount === 0
                                        ? 'Wszystkie wybrane wyceny branżowe mają już powiązane składowe'
                                        : undefined
                                  }
                                  onClick={() => handleAddComponentsFromSelectedQuotes(row.id)}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-sky-300 dark:border-sky-700 bg-white dark:bg-slate-900 text-sky-800 dark:text-sky-200 hover:bg-sky-50 dark:hover:bg-sky-950/60 disabled:opacity-40 disabled:cursor-not-allowed text-[11px] font-semibold transition-colors"
                                >
                                  <Link2 className="w-3 h-3" aria-hidden="true" />
                                  <span>Dodaj składowe z wybranych wycen</span>
                                </button>
                                <button
                                  type="button"
                                  disabled={!canFillRemainder}
                                  onClick={() => {
                                    if (diff !== null) {
                                      handleFillRemainderComponent(row.id, diff);
                                    }
                                  }}
                                  className="px-2.5 py-1 rounded border border-sky-300 dark:border-sky-700 bg-white dark:bg-slate-900 text-sky-800 dark:text-sky-200 hover:bg-sky-50 dark:hover:bg-sky-950/60 disabled:opacity-40 disabled:cursor-not-allowed text-[11px] font-semibold transition-colors"
                                >
                                  Uzupełnij resztę
                                </button>
                                <button
                                  type="button"
                                  disabled={row.components.length >= 30}
                                  onClick={() => handleAddComponent(row.id)}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-sky-700 hover:bg-sky-800 disabled:opacity-40 disabled:cursor-not-allowed text-white text-[11px] font-semibold transition-colors"
                                >
                                  <Plus className="w-3 h-3" aria-hidden="true" />
                                  <span>Dodaj składową</span>
                                </button>
                              </div>
                            </div>

                            {row.components.length > 0 && (
                              <>
                                <div className="space-y-1.5">
                                  {row.components.map((comp, cIdx) => {
                                    const currentSourceKey =
                                      comp.sourceScopeQuoteId && comp.sourceOfferId
                                        ? `${comp.sourceScopeQuoteId}::${comp.sourceOfferId}`
                                        : '';
                                    const matchedQuoteOption = currentSourceKey
                                      ? selectedScopeQuoteOptions.find(
                                          (opt) => opt.optionValue === currentSourceKey
                                        )
                                      : undefined;
                                    const linkedQuoteRow = comp.sourceScopeQuoteId
                                      ? form.scopeQuotes.find((sq) => sq.id === comp.sourceScopeQuoteId)
                                      : undefined;
                                    const isLinkedComp =
                                      comp.kind === 'subcontract' && Boolean(comp.sourceScopeQuoteId);
                                    const isActiveLink = Boolean(isLinkedComp && matchedQuoteOption);
                                    const isExpiredLink = Boolean(isLinkedComp && !matchedQuoteOption);
                                    const contractorErrId = `${uid}-ccontractor-err-${comp.id}`;
                                    const contractorError = fieldErrors[`comp_contractor_${comp.id}`];

                                    return (
                                      <div
                                        key={comp.id}
                                        data-testid={`bidder-component-row-${cIdx}`}
                                        className="rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/80 p-2 space-y-1.5"
                                      >
                                        <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-start">
                                          <div className="sm:col-span-3">
                                            <label
                                              htmlFor={`${uid}-cname-${comp.id}`}
                                              className="block text-[10px] font-semibold text-slate-600 dark:text-slate-400 mb-0.5"
                                            >
                                              Składowa #{cIdx + 1} *
                                            </label>
                                            <input
                                              id={`${uid}-cname-${comp.id}`}
                                              type="text"
                                              maxLength={100}
                                              value={comp.name}
                                              aria-invalid={Boolean(fieldErrors[`comp_name_${comp.id}`]) || undefined}
                                              aria-describedby={
                                                fieldErrors[`comp_name_${comp.id}`]
                                                  ? `${uid}-cname-err-${comp.id}`
                                                  : undefined
                                              }
                                              onChange={(e) =>
                                                updateComponentRow(row.id, comp.id, (c) => ({
                                                  ...c,
                                                  name: e.target.value,
                                                }))
                                              }
                                              placeholder="np. Mapa, Geologia, Projekt"
                                              className="w-full rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 px-2 py-1 text-[11px]"
                                            />
                                            {fieldErrors[`comp_name_${comp.id}`] && (
                                              <p
                                                id={`${uid}-cname-err-${comp.id}`}
                                                className="mt-0.5 text-[10px] text-rose-700 dark:text-rose-300"
                                              >
                                                {fieldErrors[`comp_name_${comp.id}`]}
                                              </p>
                                            )}
                                          </div>

                                          <div className="sm:col-span-2">
                                            <label
                                              htmlFor={`${uid}-camount-${comp.id}`}
                                              className="block text-[10px] font-semibold text-slate-600 dark:text-slate-400 mb-0.5"
                                            >
                                              Kwota (zł) *
                                            </label>
                                            <input
                                              id={`${uid}-camount-${comp.id}`}
                                              type="text"
                                              inputMode="decimal"
                                              value={comp.amountText}
                                              aria-invalid={Boolean(fieldErrors[`comp_amount_${comp.id}`]) || undefined}
                                              aria-describedby={
                                                fieldErrors[`comp_amount_${comp.id}`]
                                                  ? `${uid}-camount-err-${comp.id}`
                                                  : undefined
                                              }
                                              onChange={(e) =>
                                                updateComponentRow(row.id, comp.id, (c) => ({
                                                  ...c,
                                                  amountText: e.target.value,
                                                }))
                                              }
                                              placeholder="0,00"
                                              className="w-full rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 px-2 py-1 text-[11px] font-mono tabular-nums"
                                            />
                                            {fieldErrors[`comp_amount_${comp.id}`] && (
                                              <p
                                                id={`${uid}-camount-err-${comp.id}`}
                                                className="mt-0.5 text-[10px] text-rose-700 dark:text-rose-300"
                                              >
                                                {fieldErrors[`comp_amount_${comp.id}`]}
                                              </p>
                                            )}
                                          </div>

                                          <div className="sm:col-span-2">
                                            <label
                                              htmlFor={`${uid}-ckind-${comp.id}`}
                                              className="block text-[10px] font-semibold text-slate-600 dark:text-slate-400 mb-0.5"
                                            >
                                              Wykonanie
                                            </label>
                                            <select
                                              id={`${uid}-ckind-${comp.id}`}
                                              value={comp.kind}
                                              onChange={(e) => {
                                                const nextKind =
                                                  e.target.value === 'subcontract' ? 'subcontract' : 'own';
                                                updateComponentRow(row.id, comp.id, (c) => ({
                                                  ...c,
                                                  kind: nextKind,
                                                  contractorId: nextKind === 'subcontract' ? c.contractorId : '',
                                                  contractorName: nextKind === 'subcontract' ? c.contractorName : '',
                                                  sourceScopeQuoteId: nextKind === 'subcontract' ? c.sourceScopeQuoteId : '',
                                                  sourceOfferId: nextKind === 'subcontract' ? c.sourceOfferId : '',
                                                }));
                                              }}
                                              className="w-full rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 px-2 py-1 text-[11px]"
                                            >
                                              <option value="own">Własne</option>
                                              <option value="subcontract">Podwykonawstwo</option>
                                            </select>
                                          </div>

                                          <div className="sm:col-span-3">
                                            <label
                                              htmlFor={`${uid}-csubtype-${comp.id}`}
                                              className="block text-[10px] font-semibold text-slate-600 dark:text-slate-400 mb-0.5"
                                            >
                                              Podrodzaj projektu
                                            </label>
                                            <select
                                              id={`${uid}-csubtype-${comp.id}`}
                                              value={comp.subtypeId}
                                              onChange={(e) =>
                                                updateComponentRow(row.id, comp.id, (c) => ({
                                                  ...c,
                                                  subtypeId: e.target.value,
                                                }))
                                              }
                                              className="w-full rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 px-2 py-1 text-[11px]"
                                            >
                                              <option value="">— Brak / ogólny —</option>
                                              {(projectTypes || []).map((pt) => {
                                                const matchingSubs = (pt.subtypes || []).filter(
                                                  (st) => st.isActive || st.id === comp.subtypeId
                                                );
                                                if (matchingSubs.length === 0) return null;
                                                return (
                                                  <optgroup key={pt.id} label={pt.label}>
                                                    {matchingSubs.map((st) => (
                                                      <option key={st.id} value={st.id}>
                                                        {st.label}
                                                        {!st.isActive ? ' (nieaktywny)' : ''}
                                                      </option>
                                                    ))}
                                                  </optgroup>
                                                );
                                              })}
                                            </select>
                                          </div>

                                          <div className="sm:col-span-2 flex items-end justify-end sm:pt-4">
                                            <button
                                              type="button"
                                              onClick={() => handleRemoveComponent(row.id, comp.id)}
                                              aria-label={`Usuń składową ${cIdx + 1}`}
                                              className="p-1 rounded text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-900/50 transition-colors"
                                            >
                                              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                                            </button>
                                          </div>
                                        </div>

                                        {comp.kind === 'subcontract' && (
                                          <div className="space-y-2 pt-1 border-t border-slate-100 dark:border-slate-800">
                                            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-start">
                                              <div className="sm:col-span-4">
                                                <label
                                                  htmlFor={`${uid}-csq-${comp.id}`}
                                                  className="block text-[10px] font-semibold text-slate-700 dark:text-slate-300 mb-1"
                                                >
                                                  Z wyceny branżowej
                                                </label>
                                                <select
                                                  id={`${uid}-csq-${comp.id}`}
                                                  data-testid={`component-scope-quote-select-${cIdx}`}
                                                  value={currentSourceKey}
                                                  onChange={(e) =>
                                                    handleSelectComponentScopeQuote(
                                                      row.id,
                                                      comp.id,
                                                      e.target.value
                                                    )
                                                  }
                                                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-sky-500"
                                                >
                                                  <option value="">— ręcznie —</option>
                                                  {isExpiredLink && currentSourceKey && (
                                                    <option value={currentSourceKey} disabled>
                                                      (Wygasłe powiązanie) {linkedQuoteRow?.name.trim() || comp.name || 'Wycena'}
                                                    </option>
                                                  )}
                                                  {selectedScopeQuoteOptions.map((opt) => (
                                                    <option key={opt.optionValue} value={opt.optionValue}>
                                                      {opt.optionLabel}
                                                    </option>
                                                  ))}
                                                </select>
                                              </div>

                                              <div className="sm:col-span-4">
                                                <ContractorCombobox
                                                  id={`${uid}-ccontractor-${comp.id}`}
                                                  label="Podwykonawca / kontrahent"
                                                  contractors={contractors}
                                                  value={comp.contractorId}
                                                  activeOnly={true}
                                                  allowClear={true}
                                                  compact={true}
                                                  currentUser={currentUser}
                                                  onContractorCreated={onContractorCreated}
                                                  allLabel="Brak przypisanego kontrahenta"
                                                  placeholder="Wybierz podwykonawcę dla tej składowej..."
                                                  ariaInvalid={Boolean(contractorError) || undefined}
                                                  ariaDescribedBy={contractorError ? contractorErrId : undefined}
                                                  onChange={(cid, contractor) => {
                                                    updateComponentRow(row.id, comp.id, (c) => ({
                                                      ...c,
                                                      contractorId: cid,
                                                      contractorName: contractor
                                                        ? contractor.name
                                                        : cid === '' && c.contractorId
                                                          ? ''
                                                          : c.contractorName,
                                                    }));
                                                    if (cid) {
                                                      setFieldErrors((prev) => {
                                                        if (!prev[`comp_contractor_${comp.id}`]) return prev;
                                                        const next = { ...prev };
                                                        delete next[`comp_contractor_${comp.id}`];
                                                        return next;
                                                      });
                                                    }
                                                  }}
                                                />
                                              </div>

                                              <div className="sm:col-span-4">
                                                <label
                                                  htmlFor={`${uid}-ccontractorName-${comp.id}`}
                                                  className="block text-[11px] font-semibold text-slate-700 dark:text-slate-200 mb-1"
                                                >
                                                  Nazwa podwykonawcy (ręcznie)
                                                  {isLinkedComp && !comp.contractorId && (
                                                    <span className="text-rose-600 dark:text-rose-400"> *</span>
                                                  )}
                                                </label>
                                                <input
                                                  id={`${uid}-ccontractorName-${comp.id}`}
                                                  type="text"
                                                  maxLength={TENDER_STRING_LIMITS.componentContractorName}
                                                  value={comp.contractorName}
                                                  aria-invalid={Boolean(contractorError) || undefined}
                                                  aria-describedby={contractorError ? contractorErrId : undefined}
                                                  onChange={(e) => {
                                                    const val = e.target.value;
                                                    updateComponentRow(row.id, comp.id, (c) => ({
                                                      ...c,
                                                      contractorName: val,
                                                    }));
                                                    if (val.trim()) {
                                                      setFieldErrors((prev) => {
                                                        if (!prev[`comp_contractor_${comp.id}`]) return prev;
                                                        const next = { ...prev };
                                                        delete next[`comp_contractor_${comp.id}`];
                                                        return next;
                                                      });
                                                    }
                                                  }}
                                                  placeholder="Opcjonalnie wpisz nazwę podwykonawcy..."
                                                  className={`w-full rounded-lg border bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-2.5 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-sky-500 ${
                                                    contractorError
                                                      ? 'border-rose-500 dark:border-rose-500'
                                                      : 'border-slate-300 dark:border-slate-700'
                                                  }`}
                                                />
                                              </div>
                                            </div>

                                            {contractorError && (
                                              <p
                                                id={contractorErrId}
                                                role="alert"
                                                className="text-[11px] text-rose-700 dark:text-rose-300 font-medium"
                                              >
                                                {contractorError}
                                              </p>
                                            )}

                                            {isActiveLink && matchedQuoteOption && (
                                              <div
                                                data-testid={`component-link-badge-${cIdx}`}
                                                className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-sky-50 dark:bg-sky-950/60 text-sky-900 dark:text-sky-200 border border-sky-200 dark:border-sky-800 text-[11px] font-medium"
                                              >
                                                <Link2 className="w-3 h-3 shrink-0" aria-hidden="true" />
                                                <span>
                                                  Z wyceny: {matchedQuoteOption.quote.name.trim() || 'Branża'} /{' '}
                                                  {matchedQuoteOption.contractorLabel}
                                                </span>
                                              </div>
                                            )}

                                            {isExpiredLink && (
                                              <div
                                                role="status"
                                                data-testid={`component-expired-warning-${cIdx}`}
                                                className="flex flex-wrap items-center justify-between gap-2 rounded border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/60 text-amber-950 dark:text-amber-100 px-2.5 py-1.5 text-[11px]"
                                              >
                                                <div className="flex items-start gap-1.5">
                                                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-700 dark:text-amber-300" aria-hidden="true" />
                                                  <span>
                                                    Ostrzeżenie: powiązanie z wyceną wygasło — w wycenie „
                                                    {linkedQuoteRow?.name.trim() || comp.name || 'branżowej'}”
                                                    zmieniono lub wyczyszczono wybraną ofertę.
                                                  </span>
                                                </div>
                                                <button
                                                  type="button"
                                                  onClick={() => handleSelectComponentScopeQuote(row.id, comp.id, '')}
                                                  className="px-2 py-0.5 rounded border border-amber-400 dark:border-amber-600 bg-white dark:bg-slate-900 text-amber-900 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/50 text-[10px] font-semibold"
                                                >
                                                  Odłącz powiązanie
                                                </button>
                                              </div>
                                            )}
                                          </div>
                                        )}

                                        <div>
                                          <input
                                            id={`${uid}-cnotes-${comp.id}`}
                                            type="text"
                                            maxLength={500}
                                            value={comp.notes}
                                            aria-label={`Notatki do składowej ${cIdx + 1}`}
                                            onChange={(e) =>
                                              updateComponentRow(row.id, comp.id, (c) => ({
                                                ...c,
                                                notes: e.target.value,
                                              }))
                                            }
                                            placeholder="Opcjonalne uwagi do składowej..."
                                            className="w-full rounded border border-slate-200 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-950/60 text-slate-800 dark:text-slate-200 px-2 py-1 text-[10px]"
                                          />
                                          {fieldErrors[`comp_notes_${comp.id}`] && (
                                            <p className="mt-0.5 text-[10px] text-rose-700 dark:text-rose-300">
                                              {fieldErrors[`comp_notes_${comp.id}`]}
                                            </p>
                                          )}
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>

                                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums px-2 py-1.5 rounded bg-white/80 dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800">
                                  <span>
                                    Suma składowych:{' '}
                                    <strong className="text-slate-900 dark:text-white">
                                      {formatMoney(componentsSum)} zł
                                    </strong>
                                  </span>
                                  <span>
                                    {diff === null ? (
                                      <span className="text-amber-700 dark:text-amber-300">
                                        Podaj cenę oferty, aby zweryfikować sumę
                                      </span>
                                    ) : diffMatches ? (
                                      <span className="text-emerald-700 dark:text-emerald-400 font-semibold">
                                        Zgodne z ceną oferty (różnica: {formatMoney(diff)} zł)
                                      </span>
                                    ) : (
                                      <span className="text-rose-700 dark:text-rose-400 font-semibold">
                                        Różnica względem ceny oferty: {diff > 0 ? '+' : ''}
                                        {formatMoney(diff)} zł
                                      </span>
                                    )}
                                  </span>
                                </div>
                              </>
                            )}

                            {fieldErrors[`bidder_components_${row.id}`] && (
                              <p className="text-[11px] text-rose-700 dark:text-rose-300 font-medium">
                                {fieldErrors[`bidder_components_${row.id}`]}
                              </p>
                            )}

                            {renderScopeQuotesBlock()}

                            {/* Termin wykonania i płatności częściowe (P124) */}
                            {(() => {
                              const plannedSum = roundMoney(
                                form.plannedPayments.reduce((acc, pp) => {
                                  const v = pp.amountText.trim() ? parseMoney(pp.amountText) : null;
                                  return acc + (v !== null ? v : 0);
                                }, 0)
                              );
                              const plannedExceeds =
                                parsedPrice !== null &&
                                form.plannedPayments.length > 0 &&
                                Math.round(plannedSum * 100) >
                                  Math.round(parsedPrice * 100) + COMPONENT_SUM_TOLERANCE_GROSZE;

                              return (
                                <div className="mt-2 pt-2.5 border-t border-sky-200/80 dark:border-sky-800/60 space-y-2.5">
                                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 items-start">
                                    <div>
                                      <label
                                        htmlFor={`${uid}-execution-date`}
                                        className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1"
                                      >
                                        Termin wykonania
                                      </label>
                                      <input
                                        id={`${uid}-execution-date`}
                                        data-testid="tender-execution-date-input"
                                        type="date"
                                        value={form.executionDate}
                                        onChange={(e) =>
                                          setForm((p) => ({ ...p, executionDate: e.target.value }))
                                        }
                                        aria-invalid={Boolean(fieldErrors.executionDate) || undefined}
                                        aria-describedby={
                                          fieldErrors.executionDate
                                            ? `${uid}-execution-date-err`
                                            : undefined
                                        }
                                        className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 px-2.5 py-1.5 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-sky-500"
                                      />
                                      {fieldErrors.executionDate && (
                                        <p
                                          id={`${uid}-execution-date-err`}
                                          className="mt-0.5 text-[11px] text-rose-700 dark:text-rose-300"
                                        >
                                          {fieldErrors.executionDate}
                                        </p>
                                      )}
                                    </div>
                                    <p className="text-[10px] text-slate-600 dark:text-slate-400 sm:pt-5">
                                      Używany do przypisania kwoty przetargu (lub pozostałej części po płatnościach częściowych) do roku limitu przychodu VAT.
                                    </p>
                                  </div>

                                  <div className="space-y-2" data-testid="tender-planned-payments-section">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                      <h4 className="text-[11px] font-bold text-slate-900 dark:text-white">
                                        Płatności częściowe ({form.plannedPayments.length}/{MAX_TENDER_PLANNED_PAYMENTS})
                                      </h4>
                                      <button
                                        type="button"
                                        data-testid="tender-add-planned-payment-btn"
                                        disabled={form.plannedPayments.length >= MAX_TENDER_PLANNED_PAYMENTS}
                                        onClick={handleAddPlannedPayment}
                                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-sky-300 dark:border-sky-700 bg-white dark:bg-slate-900 text-sky-800 dark:text-sky-200 hover:bg-sky-50 dark:hover:bg-sky-950/60 disabled:opacity-40 text-[11px] font-semibold transition-colors"
                                      >
                                        <Plus className="w-3 h-3" aria-hidden="true" />
                                        <span>Dodaj płatność</span>
                                      </button>
                                    </div>

                                    {form.plannedPayments.length > 0 && (
                                      <div className="space-y-2">
                                        {form.plannedPayments.map((pp, pIdx) => (
                                          <div
                                            key={pp.id}
                                            data-testid={`tender-planned-payment-row-${pIdx}`}
                                            className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white/80 dark:bg-slate-900/70 grid grid-cols-1 sm:grid-cols-12 gap-2 items-start"
                                          >
                                            <div className="sm:col-span-5">
                                              <label
                                                htmlFor={`${uid}-pp-title-${pp.id}`}
                                                className="block text-[10px] font-semibold text-slate-700 dark:text-slate-300 mb-0.5"
                                              >
                                                Tytuł płatności #{pIdx + 1} *
                                              </label>
                                              <input
                                                id={`${uid}-pp-title-${pp.id}`}
                                                type="text"
                                                maxLength={TENDER_STRING_LIMITS.plannedPaymentTitle}
                                                value={pp.title}
                                                onChange={(e) =>
                                                  updatePlannedPaymentRow(pp.id, (r) => ({
                                                    ...r,
                                                    title: e.target.value,
                                                  }))
                                                }
                                                placeholder="np. Zaliczka / Etap I"
                                                aria-invalid={Boolean(fieldErrors[`planned_title_${pp.id}`]) || undefined}
                                                className="w-full rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 px-2 py-1 text-[11px]"
                                              />
                                              {fieldErrors[`planned_title_${pp.id}`] && (
                                                <p className="mt-0.5 text-[10px] text-rose-700 dark:text-rose-300">
                                                  {fieldErrors[`planned_title_${pp.id}`]}
                                                </p>
                                              )}
                                            </div>
                                            <div className="sm:col-span-3">
                                              <label
                                                htmlFor={`${uid}-pp-amount-${pp.id}`}
                                                className="block text-[10px] font-semibold text-slate-700 dark:text-slate-300 mb-0.5"
                                              >
                                                Kwota ({TENDER_PRICE_BASIS_LABELS[form.priceBasis].toLowerCase()}, zł) *
                                              </label>
                                              <input
                                                id={`${uid}-pp-amount-${pp.id}`}
                                                type="text"
                                                inputMode="decimal"
                                                value={pp.amountText}
                                                onChange={(e) =>
                                                  updatePlannedPaymentRow(pp.id, (r) => ({
                                                    ...r,
                                                    amountText: e.target.value,
                                                  }))
                                                }
                                                placeholder="np. 50000"
                                                aria-invalid={Boolean(fieldErrors[`planned_amount_${pp.id}`]) || undefined}
                                                className="w-full rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 px-2 py-1 font-mono tabular-nums text-[11px]"
                                              />
                                              {fieldErrors[`planned_amount_${pp.id}`] && (
                                                <p className="mt-0.5 text-[10px] text-rose-700 dark:text-rose-300">
                                                  {fieldErrors[`planned_amount_${pp.id}`]}
                                                </p>
                                              )}
                                            </div>
                                            <div className="sm:col-span-3">
                                              <label
                                                htmlFor={`${uid}-pp-due-${pp.id}`}
                                                className="block text-[10px] font-semibold text-slate-700 dark:text-slate-300 mb-0.5"
                                              >
                                                Termin płatności *
                                              </label>
                                              <input
                                                id={`${uid}-pp-due-${pp.id}`}
                                                type="date"
                                                value={pp.dueDate}
                                                onChange={(e) =>
                                                  updatePlannedPaymentRow(pp.id, (r) => ({
                                                    ...r,
                                                    dueDate: e.target.value,
                                                  }))
                                                }
                                                aria-invalid={Boolean(fieldErrors[`planned_due_${pp.id}`]) || undefined}
                                                className="w-full rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 px-2 py-1 font-mono text-[11px]"
                                              />
                                              {fieldErrors[`planned_due_${pp.id}`] && (
                                                <p className="mt-0.5 text-[10px] text-rose-700 dark:text-rose-300">
                                                  {fieldErrors[`planned_due_${pp.id}`]}
                                                </p>
                                              )}
                                            </div>
                                            <div className="sm:col-span-1 flex justify-end sm:pt-4">
                                              <button
                                                type="button"
                                                aria-label={`Usuń płatność częściową ${pIdx + 1}`}
                                                onClick={() => handleRemovePlannedPayment(pp.id)}
                                                className="p-1 rounded text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-900/50 transition-colors"
                                              >
                                                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                                              </button>
                                            </div>
                                          </div>
                                        ))}

                                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums px-2 py-1.5 rounded bg-white/80 dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800">
                                          <span>
                                            Suma płatności częściowych:{' '}
                                            <strong className="text-slate-900 dark:text-white">
                                              {formatMoney(plannedSum)} zł
                                            </strong>
                                          </span>
                                          {parsedPrice !== null && (
                                            <span
                                              className={
                                                plannedExceeds
                                                  ? 'text-rose-700 dark:text-rose-400 font-semibold'
                                                  : 'text-emerald-700 dark:text-emerald-400 font-semibold'
                                              }
                                            >
                                              {plannedExceeds
                                                ? `Przekracza cenę oferty o ${formatMoney(roundMoney(plannedSum - parsedPrice))} zł`
                                                : `Pozostało do rozpisania: ${formatMoney(Math.max(0, roundMoney(parsedPrice - plannedSum)))} zł`}
                                            </span>
                                          )}
                                        </div>
                                      </div>
                                    )}

                                    {fieldErrors.plannedPayments && (
                                      <p className="text-[11px] text-rose-700 dark:text-rose-300 font-medium">
                                        {fieldErrors.plannedPayments}
                                      </p>
                                    )}
                                  </div>
                                </div>
                              );
                            })()}
                          </div>
                        );
                      })()}
                    </div>
                  );
                })}
              </div>
            )}

            {!form.bidders.some((b) => b.isOurs) && form.scopeQuotes.length > 0 && (
              <div className="rounded-lg border border-sky-300 dark:border-sky-800 bg-sky-50/40 dark:bg-sky-950/25 p-3">
                {renderScopeQuotesBlock()}
              </div>
            )}
          </div>

          {/* Opis i notatki */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5 pt-2 border-t border-slate-200 dark:border-slate-800">
            <div>
              <label htmlFor={`${uid}-desc`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Opis przedmiotu zamówienia
              </label>
              <textarea
                id={`${uid}-desc`}
                rows={3}
                maxLength={2000}
                value={form.description}
                onChange={(e) => setForm((p) => ({ ...p, description: e.target.value }))}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
            </div>

            <div>
              <label htmlFor={`${uid}-notes`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Notatki wewnętrzne
              </label>
              <textarea
                id={`${uid}-notes`}
                rows={3}
                maxLength={2000}
                value={form.notes}
                onChange={(e) => setForm((p) => ({ ...p, notes: e.target.value }))}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
            </div>
          </div>

          <div className="pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2">
            <button
              ref={cancelButtonRef}
              type="button"
              disabled={saveSubmit.isSubmitting}
              onClick={requestClose}
              className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 font-semibold transition-colors"
            >
              Anuluj
            </button>
            <button
              type="submit"
              disabled={saveSubmit.isSubmitting}
              className="px-4 py-2 rounded-lg bg-sky-700 hover:bg-sky-800 disabled:opacity-60 text-white font-semibold transition-colors"
            >
              {saveSubmit.isSubmitting ? 'Zapisywanie...' : 'Zapisz'}
            </button>
          </div>
        </form>
      </div>

      <DiscardChangesModal
        isOpen={isDiscardModalOpen}
        onCancel={cancelDiscard}
        onConfirm={confirmDiscard}
      />
    </div>
  );
};
