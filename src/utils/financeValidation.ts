import type { Contractor, ProjectSubtypeOption, ProjectTypeOption } from '../types/index.js';
import { hasForbiddenKeys } from './access.js';
import { CONTRACTOR_ORDER_STATUSES } from './contractors.js';
import {
  calcGrossFromNet,
  formatMoney,
  MONEY_PRECISION_ERROR,
  parseMoney,
  parseQuantity,
  QUANTITY_PRECISION_ERROR,
  roundMoney,
  toGrosze,
} from './money.js';

export interface FinanceValidationResult {
  ok: boolean;
  error?: string;
  itemType?: 'project' | 'quotation' | 'cost' | 'tranche' | 'milestone';
  itemId?: string;
  field?: string;
}

export interface FinanceValidationOptions {
  company?: { vatPayer?: boolean } | null;
  projectTypes?: ProjectTypeOption[] | null;
  contractors?: Contractor[] | null;
}

export const FINANCE_ARRAY_LIMITS = {
  quotations: 500,
  costs: 500,
  paymentTranches: 100,
  milestones: 100,
} as const;

export const FINANCE_STRING_LIMITS = {
  title: 200,
  name: 200,
  companyName: 200,
  contractorName: 200,
  invoiceNumber: 100,
  notes: 2000,
  unit: 20,
  typeId: 100,
  subtypeId: 100,
  milestoneId: 100,
  scheduledTaskId: 100,
  contractorId: 100,
  skipReason: 200,
} as const;

const GROSS_TOLERANCE_GROSZE = 5; // 0,05 zł
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const QUOTATION_STATUSES = new Set(['draft', 'sent', 'accepted', 'rejected', 'invoiced']);
const QUOTATION_TYPES = new Set(['przychod', 'koszt']);
const QUOTATION_TAX_TYPES = new Set(['netto', 'brutto', 'zwolniony']);
const COST_STATUSES = new Set(['planned', 'incurred', 'paid']);
const CONTRACTOR_ORDER_STATUS_SET = new Set([
  'planned',
  'ordered',
  'in_progress',
  'delivered',
  'accepted',
]);
const COST_CATEGORIES = new Set([
  'mapa',
  'geologia',
  'uzgodnienia',
  'podwykonawca',
  'oplaty_urzedowe',
  'inne',
]);

const QUOTATION_ALLOWED_KEYS = new Set([
  'id',
  'title',
  'companyName',
  'type',
  'isSelected',
  'taxType',
  'quantity',
  'unit',
  'unitPriceNet',
  'unitPriceGross',
  'vatRate',
  'totalNet',
  'totalGross',
  'status',
  'dueDate',
  'isPaid',
  'paidAt',
  'paidAmount',
  'isChosenOffer',
  'linkedCostId',
  'contractorId',
  'scheduledTaskId',
  'notes',
]);

const COST_ALLOWED_KEYS = new Set([
  'id',
  'projectId',
  'taskId',
  'title',
  'category',
  'amountNet',
  'amountGross',
  'vatRate',
  'contractorId',
  'contractorName',
  'orderStatus',
  'previousOrderStatus',
  'orderedAt',
  'deliveryDueDate',
  'deliveredAt',
  'blockingTaskIds',
  'remindersMuted',
  'invoiceNumber',
  'date',
  'dueDate',
  'status',
  'isPaid',
  'paidAt',
  'paidAmount',
  'sourceQuotationId',
  'scheduledTaskId',
  'typeId',
  'subtypeId',
  'notes',
]);

const TRANCHE_ALLOWED_KEYS = new Set([
  'id',
  'title',
  'amountNet',
  'amountGross',
  'dueDate',
  'isPaid',
  'paidAt',
  'paidAmount',
  'milestoneId',
  'scheduledTaskId',
  'notes',
  'isSkipped',
  'skipReason',
]);

const MILESTONE_SOURCES = new Set(['manual', 'tender']);

const MILESTONE_ALLOWED_KEYS = new Set([
  'id',
  'name',
  'typeId',
  'subtypeId',
  'amountNet',
  'amountGross',
  'plannedAcceptanceDate',
  'acceptedAt',
  'isAccepted',
  'notes',
  'source',
  'scheduledTaskId',
]);

function isPlainObject(val: unknown): val is Record<string, any> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function isValidVatRate(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 && val <= 100;
}

function isValidOptionalDate(val: unknown): boolean {
  if (val === undefined || val === null || val === '') return true;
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

function validateOptionalStringField(
  obj: Record<string, any>,
  field: keyof typeof FINANCE_STRING_LIMITS,
  itemType: 'quotation' | 'cost' | 'tranche' | 'milestone',
  itemId: string
): FinanceValidationResult | null {
  const val = obj[field];
  if (val === undefined || val === null) return null;
  if (typeof val !== 'string') {
    return {
      ok: false,
      error: `Pole "${field}" musi być tekstem.`,
      itemType,
      itemId,
      field,
    };
  }
  const limit = FINANCE_STRING_LIMITS[field];
  if (val.length > limit) {
    return {
      ok: false,
      error: `Pole "${field}" przekracza maksymalny limit ${limit} znaków.`,
      itemType,
      itemId,
      field,
    };
  }
  return null;
}

function validateTypeAndSubtypeFields(
  obj: Record<string, any>,
  itemType: 'cost' | 'milestone',
  itemId: string,
  configuredTypes?: readonly ProjectTypeOption[] | null
): FinanceValidationResult | null {
  const rawTypeId = obj.typeId;
  const rawSubtypeId = obj.subtypeId;
  let resolvedTypeId: string | undefined;

  if (rawTypeId !== undefined && rawTypeId !== null && rawTypeId !== '') {
    if (typeof rawTypeId !== 'string' || !rawTypeId.trim()) {
      return {
        ok: false,
        error: 'Nieprawidłowy identyfikator rodzaju.',
        itemType,
        itemId,
        field: 'typeId',
      };
    }
    if (rawTypeId.trim().length > FINANCE_STRING_LIMITS.typeId) {
      return {
        ok: false,
        error: `Identyfikator rodzaju przekracza limit ${FINANCE_STRING_LIMITS.typeId} znaków.`,
        itemType,
        itemId,
        field: 'typeId',
      };
    }
    resolvedTypeId = rawTypeId.trim();
    if (Array.isArray(configuredTypes) && !configuredTypes.some((t) => t && t.id === resolvedTypeId)) {
      return {
        ok: false,
        error: 'Wybrany rodzaj projektu nie istnieje w konfiguracji.',
        itemType,
        itemId,
        field: 'typeId',
      };
    }
  } else if (rawTypeId !== undefined && rawTypeId !== null && typeof rawTypeId !== 'string') {
    return {
      ok: false,
      error: 'Nieprawidłowy identyfikator rodzaju.',
      itemType,
      itemId,
      field: 'typeId',
    };
  }

  if (rawSubtypeId !== undefined && rawSubtypeId !== null && rawSubtypeId !== '') {
    if (typeof rawSubtypeId !== 'string' || !rawSubtypeId.trim()) {
      return {
        ok: false,
        error: 'Nieprawidłowy identyfikator podrodzaju.',
        itemType,
        itemId,
        field: 'subtypeId',
      };
    }
    if (rawSubtypeId.trim().length > FINANCE_STRING_LIMITS.subtypeId) {
      return {
        ok: false,
        error: `Identyfikator podrodzaju przekracza limit ${FINANCE_STRING_LIMITS.subtypeId} znaków.`,
        itemType,
        itemId,
        field: 'subtypeId',
      };
    }
    const trimmedSubId = rawSubtypeId.trim();
    if (!resolvedTypeId) {
      return {
        ok: false,
        error: 'Podrodzaj wymaga wybrania rodzaju.',
        itemType,
        itemId,
        field: 'subtypeId',
      };
    }
    if (Array.isArray(configuredTypes)) {
      const parentType = configuredTypes.find((t: ProjectTypeOption) => t && t.id === resolvedTypeId);
      if (!parentType || !(parentType.subtypes || []).some((s: ProjectSubtypeOption) => s && s.id === trimmedSubId)) {
        return {
          ok: false,
          error: 'Wybrany podrodzaj nie należy do wskazanego rodzaju.',
          itemType,
          itemId,
          field: 'subtypeId',
        };
      }
    }
  } else if (rawSubtypeId !== undefined && rawSubtypeId !== null && typeof rawSubtypeId !== 'string') {
    return {
      ok: false,
      error: 'Nieprawidłowy identyfikator podrodzaju.',
      itemType,
      itemId,
      field: 'subtypeId',
    };
  }

  return null;
}

function findUnknownKey(obj: Record<string, any>, allowedKeys: Set<string>): string | null {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      return key;
    }
  }
  return null;
}

function validateExpectedGross(
  net: number,
  gross: number,
  vatRate: number
): { valid: boolean; expectedGross: number } {
  const expectedGross = vatRate === 0 ? roundMoney(net) : calcGrossFromNet(net, vatRate);
  const diffGrosze = Math.abs(toGrosze(gross) - toGrosze(expectedGross));
  return { valid: diffGrosze <= GROSS_TOLERANCE_GROSZE, expectedGross };
}

export function validateProjectFinanceFields(
  patch: Record<string, any>,
  existingProject?: {
    projectValue?: number;
    projectVatRate?: number;
    milestones?: Array<{ id: string }> | null;
  } | null,
  options?: FinanceValidationOptions
): FinanceValidationResult {
  if (!patch || typeof patch !== 'object') {
    return { ok: true };
  }

  const isCompanyVatExempt = options?.company?.vatPayer === false;
  const configuredTypes = options?.projectTypes ?? null;
  const validContractorIds = Array.isArray(options?.contractors)
    ? new Set(
        options!.contractors!
          .filter((c) => c && typeof c.id === 'string' && c.id.trim())
          .map((c) => c.id.trim())
      )
    : null;

  if (patch.valueFromMilestones !== undefined && patch.valueFromMilestones !== null) {
    if (typeof patch.valueFromMilestones !== 'boolean') {
      return {
        ok: false,
        error: 'Flaga "Wartość z elementów" musi być wartością logiczną.',
        itemType: 'project',
        field: 'valueFromMilestones',
      };
    }
  }

  if (patch.projectValue !== undefined && patch.projectValue !== null) {
    if (typeof patch.projectValue !== 'number' || parseMoney(patch.projectValue) === null) {
      return {
        ok: false,
        error: MONEY_PRECISION_ERROR,
        itemType: 'project',
        field: 'projectValue',
      };
    }
  }

  if (patch.projectValueGross !== undefined && patch.projectValueGross !== null) {
    if (typeof patch.projectValueGross !== 'number' || parseMoney(patch.projectValueGross) === null) {
      return {
        ok: false,
        error: MONEY_PRECISION_ERROR,
        itemType: 'project',
        field: 'projectValueGross',
      };
    }
  }

  if (patch.projectVatRate !== undefined && patch.projectVatRate !== null) {
    if (!isValidVatRate(patch.projectVatRate)) {
      return {
        ok: false,
        error: 'Nieprawidłowa stawka VAT projektu (dozwolone 0–100%).',
        itemType: 'project',
        field: 'projectVatRate',
      };
    }
  }

  const effectiveProjectVatRate =
    patch.projectVatRate !== undefined && patch.projectVatRate !== null
      ? patch.projectVatRate
      : existingProject?.projectVatRate !== undefined && isValidVatRate(existingProject.projectVatRate)
        ? existingProject.projectVatRate
        : 23;

  if (patch.projectValueGross !== undefined && patch.projectValueGross !== null) {
    const netValue =
      patch.projectValue === null
        ? 0
        : patch.projectValue !== undefined
          ? patch.projectValue
          : typeof existingProject?.projectValue === 'number'
            ? existingProject.projectValue
            : 0;
    const grossCheck = validateExpectedGross(netValue, patch.projectValueGross, effectiveProjectVatRate);
    const exemptGrossCheck = isCompanyVatExempt
      ? validateExpectedGross(netValue, patch.projectValueGross, 0)
      : null;
    if (!grossCheck.valid && !(exemptGrossCheck && exemptGrossCheck.valid)) {
      const expectedText = isCompanyVatExempt
        ? `${formatMoney(exemptGrossCheck!.expectedGross)} zł przy VAT 0% (ZW)`
        : `${formatMoney(grossCheck.expectedGross)} zł przy VAT ${effectiveProjectVatRate}%`;
      return {
        ok: false,
        error: `Niespójna kwota brutto wartości projektu (oczekiwano ok. ${expectedText}).`,
        itemType: 'project',
        field: 'projectValueGross',
      };
    }
  }

  if (patch.quotations !== undefined) {
    if (!Array.isArray(patch.quotations)) {
      return {
        ok: false,
        error: 'Lista wycen musi być tablicą.',
        itemType: 'quotation',
      };
    }
    if (patch.quotations.length > FINANCE_ARRAY_LIMITS.quotations) {
      return {
        ok: false,
        error: `Zbyt wiele pozycji (maks. ${FINANCE_ARRAY_LIMITS.quotations})`,
        itemType: 'quotation',
      };
    }

    const seenIds = new Set<string>();
    for (const q of patch.quotations) {
      if (!isPlainObject(q) || hasForbiddenKeys(q)) {
        return {
          ok: false,
          error: 'Nieprawidłowa struktura pozycji wyceny.',
          itemType: 'quotation',
        };
      }
      if (typeof q.id !== 'string' || !q.id.trim()) {
        return {
          ok: false,
          error: 'Każda wycena musi posiadać unikalny identyfikator (id).',
          itemType: 'quotation',
          field: 'id',
        };
      }
      const id = q.id;
      if (seenIds.has(id)) {
        return {
          ok: false,
          error: `Duplikat identyfikatora wyceny "${id}".`,
          itemType: 'quotation',
          itemId: id,
          field: 'id',
        };
      }
      seenIds.add(id);

      const unknownKey = findUnknownKey(q, QUOTATION_ALLOWED_KEYS);
      if (unknownKey) {
        return {
          ok: false,
          error: `Nieznane pole "${unknownKey}" w wycenie "${typeof q.title === 'string' && q.title.trim() ? q.title.trim() : id}".`,
          itemType: 'quotation',
          itemId: id,
          field: unknownKey,
        };
      }

      if (typeof q.title !== 'string' || !q.title.trim()) {
        return {
          ok: false,
          error: 'Każda wycena musi posiadać nazwę.',
          itemType: 'quotation',
          itemId: id,
          field: 'title',
        };
      }
      if (q.title.length > FINANCE_STRING_LIMITS.title) {
        return {
          ok: false,
          error: `Nazwa wyceny przekracza limit ${FINANCE_STRING_LIMITS.title} znaków.`,
          itemType: 'quotation',
          itemId: id,
          field: 'title',
        };
      }

      for (const strField of ['companyName', 'notes', 'unit', 'contractorId'] as const) {
        const strErr = validateOptionalStringField(q, strField, 'quotation', id);
        if (strErr) return strErr;
      }
      if (
        typeof q.contractorId === 'string' &&
        q.contractorId.trim() &&
        validContractorIds &&
        !validContractorIds.has(q.contractorId.trim())
      ) {
        return {
          ok: false,
          error: `Wybrany kontrahent "${q.contractorId.trim()}" nie istnieje w bazie.`,
          itemType: 'quotation',
          itemId: id,
          field: 'contractorId',
        };
      }

      if (typeof q.status !== 'string' || !QUOTATION_STATUSES.has(q.status)) {
        return {
          ok: false,
          error: `Nieprawidłowy status wyceny "${q.title.trim()}".`,
          itemType: 'quotation',
          itemId: id,
          field: 'status',
        };
      }
      if (q.type !== undefined && (typeof q.type !== 'string' || !QUOTATION_TYPES.has(q.type))) {
        return {
          ok: false,
          error: `Nieprawidłowy typ wyceny "${q.title.trim()}".`,
          itemType: 'quotation',
          itemId: id,
          field: 'type',
        };
      }
      if (
        q.taxType !== undefined &&
        (typeof q.taxType !== 'string' || !QUOTATION_TAX_TYPES.has(q.taxType))
      ) {
        return {
          ok: false,
          error: `Nieprawidłowy typ opodatkowania wyceny "${q.title.trim()}".`,
          itemType: 'quotation',
          itemId: id,
          field: 'taxType',
        };
      }

      if (typeof q.quantity !== 'number' || parseQuantity(q.quantity) === null) {
        return {
          ok: false,
          error: QUANTITY_PRECISION_ERROR,
          itemType: 'quotation',
          itemId: id,
          field: 'quantity',
        };
      }
      if (typeof q.unitPriceNet !== 'number' || parseMoney(q.unitPriceNet) === null) {
        return {
          ok: false,
          error: MONEY_PRECISION_ERROR,
          itemType: 'quotation',
          itemId: id,
          field: 'unitPriceNet',
        };
      }
      if (
        q.unitPriceGross !== undefined &&
        (typeof q.unitPriceGross !== 'number' || parseMoney(q.unitPriceGross) === null)
      ) {
        return {
          ok: false,
          error: MONEY_PRECISION_ERROR,
          itemType: 'quotation',
          itemId: id,
          field: 'unitPriceGross',
        };
      }
      if (typeof q.totalNet !== 'number' || parseMoney(q.totalNet) === null) {
        return {
          ok: false,
          error: MONEY_PRECISION_ERROR,
          itemType: 'quotation',
          itemId: id,
          field: 'totalNet',
        };
      }
      if (typeof q.totalGross !== 'number' || parseMoney(q.totalGross) === null) {
        return {
          ok: false,
          error: MONEY_PRECISION_ERROR,
          itemType: 'quotation',
          itemId: id,
          field: 'totalGross',
        };
      }
      if (
        q.paidAmount !== undefined &&
        (typeof q.paidAmount !== 'number' || parseMoney(q.paidAmount) === null)
      ) {
        return {
          ok: false,
          error: MONEY_PRECISION_ERROR,
          itemType: 'quotation',
          itemId: id,
          field: 'paidAmount',
        };
      }
      if (!isValidVatRate(q.vatRate)) {
        return {
          ok: false,
          error: 'Nieprawidłowa stawka VAT wyceny (dozwolone 0–100%).',
          itemType: 'quotation',
          itemId: id,
          field: 'vatRate',
        };
      }

      const effectiveQuoteVat = q.taxType === 'zwolniony' || q.vatRate === 0 ? 0 : q.vatRate;
      const totalGrossCheck = validateExpectedGross(q.totalNet, q.totalGross, effectiveQuoteVat);
      if (!totalGrossCheck.valid) {
        return {
          ok: false,
          error: `Niespójna kwota brutto wyceny "${q.title.trim()}" (oczekiwano ok. ${formatMoney(totalGrossCheck.expectedGross)} zł przy VAT ${effectiveQuoteVat}%).`,
          itemType: 'quotation',
          itemId: id,
          field: 'totalGross',
        };
      }

      if (q.unitPriceGross !== undefined) {
        const unitGrossCheck = validateExpectedGross(
          q.unitPriceNet,
          q.unitPriceGross,
          effectiveQuoteVat
        );
        if (!unitGrossCheck.valid) {
          return {
            ok: false,
            error: `Niespójna cena jednostkowa brutto wyceny "${q.title.trim()}" (oczekiwano ok. ${formatMoney(unitGrossCheck.expectedGross)} zł przy VAT ${effectiveQuoteVat}%).`,
            itemType: 'quotation',
            itemId: id,
            field: 'unitPriceGross',
          };
        }
      }

      if (!isValidOptionalDate(q.dueDate)) {
        return {
          ok: false,
          error: 'Nieprawidłowy format terminu płatności (oczekiwano RRRR-MM-DD).',
          itemType: 'quotation',
          itemId: id,
          field: 'dueDate',
        };
      }
      if (!isValidOptionalDate(q.paidAt)) {
        return {
          ok: false,
          error: 'Nieprawidłowy format daty zapłaty wyceny (oczekiwano RRRR-MM-DD).',
          itemType: 'quotation',
          itemId: id,
          field: 'paidAt',
        };
      }
    }
  }

  if (patch.costs !== undefined) {
    if (!Array.isArray(patch.costs)) {
      return {
        ok: false,
        error: 'Lista kosztów musi być tablicą.',
        itemType: 'cost',
      };
    }
    if (patch.costs.length > FINANCE_ARRAY_LIMITS.costs) {
      return {
        ok: false,
        error: `Zbyt wiele pozycji (maks. ${FINANCE_ARRAY_LIMITS.costs})`,
        itemType: 'cost',
      };
    }

    const seenIds = new Set<string>();
    for (const c of patch.costs) {
      if (!isPlainObject(c) || hasForbiddenKeys(c)) {
        return {
          ok: false,
          error: 'Nieprawidłowa struktura pozycji kosztu.',
          itemType: 'cost',
        };
      }
      if (typeof c.id !== 'string' || !c.id.trim()) {
        return {
          ok: false,
          error: 'Każdy koszt musi posiadać unikalny identyfikator (id).',
          itemType: 'cost',
          field: 'id',
        };
      }
      const id = c.id;
      if (seenIds.has(id)) {
        return {
          ok: false,
          error: `Duplikat identyfikatora kosztu "${id}".`,
          itemType: 'cost',
          itemId: id,
          field: 'id',
        };
      }
      seenIds.add(id);

      const unknownKey = findUnknownKey(c, COST_ALLOWED_KEYS);
      if (unknownKey) {
        return {
          ok: false,
          error: `Nieznane pole "${unknownKey}" w koszcie "${typeof c.title === 'string' && c.title.trim() ? c.title.trim() : id}".`,
          itemType: 'cost',
          itemId: id,
          field: unknownKey,
        };
      }

      if (typeof c.title !== 'string' || !c.title.trim()) {
        return {
          ok: false,
          error: 'Każdy koszt musi posiadać tytuł.',
          itemType: 'cost',
          itemId: id,
          field: 'title',
        };
      }
      if (c.title.length > FINANCE_STRING_LIMITS.title) {
        return {
          ok: false,
          error: `Tytuł kosztu przekracza limit ${FINANCE_STRING_LIMITS.title} znaków.`,
          itemType: 'cost',
          itemId: id,
          field: 'title',
        };
      }

      for (const strField of ['contractorName', 'contractorId', 'invoiceNumber', 'notes'] as const) {
        const strErr = validateOptionalStringField(c, strField, 'cost', id);
        if (strErr) return strErr;
      }
      if (
        typeof c.contractorId === 'string' &&
        c.contractorId.trim() &&
        validContractorIds &&
        !validContractorIds.has(c.contractorId.trim())
      ) {
        return {
          ok: false,
          error: `Wybrany kontrahent "${c.contractorId.trim()}" nie istnieje w bazie.`,
          itemType: 'cost',
          itemId: id,
          field: 'contractorId',
        };
      }
      if (c.orderStatus !== undefined && c.orderStatus !== null && c.orderStatus !== '') {
        if (
          typeof c.orderStatus !== 'string' ||
          !CONTRACTOR_ORDER_STATUSES.includes(c.orderStatus as any)
        ) {
          return {
            ok: false,
            error: `Nieprawidłowy status zamówienia kontrahenta "${c.title.trim()}".`,
            itemType: 'cost',
            itemId: id,
            field: 'orderStatus',
          };
        }
      }
      if (c.remindersMuted !== undefined && c.remindersMuted !== null) {
        if (typeof c.remindersMuted !== 'boolean') {
          return {
            ok: false,
            error: 'Pole "remindersMuted" kosztu musi być wartością logiczną.',
            itemType: 'cost',
            itemId: id,
            field: 'remindersMuted',
          };
        }
      }
      if (c.blockingTaskIds !== undefined && c.blockingTaskIds !== null) {
        if (!Array.isArray(c.blockingTaskIds)) {
          return {
            ok: false,
            error: 'Pole "blockingTaskIds" kosztu musi być tablicą identyfikatorów zadań.',
            itemType: 'cost',
            itemId: id,
            field: 'blockingTaskIds',
          };
        }
        if (c.blockingTaskIds.length > 50) {
          return {
            ok: false,
            error: 'Zamówienie może mieć maksymalnie 50 zadań blokujących.',
            itemType: 'cost',
            itemId: id,
            field: 'blockingTaskIds',
          };
        }
        for (const rawBid of c.blockingTaskIds) {
          if (typeof rawBid !== 'string' || !rawBid.trim() || rawBid.trim().length > 100) {
            return {
              ok: false,
              error: 'Każdy element pola "blockingTaskIds" musi być niepustym tekstem (maks. 100 znaków).',
              itemType: 'cost',
              itemId: id,
              field: 'blockingTaskIds',
            };
          }
        }
      }

      const typeErr = validateTypeAndSubtypeFields(c, 'cost', id, configuredTypes);
      if (typeErr) return typeErr;

      if (typeof c.status !== 'string' || !COST_STATUSES.has(c.status)) {
        return {
          ok: false,
          error: `Nieprawidłowy status kosztu "${c.title.trim()}".`,
          itemType: 'cost',
          itemId: id,
          field: 'status',
        };
      }
      if (typeof c.category !== 'string' || !COST_CATEGORIES.has(c.category)) {
        return {
          ok: false,
          error: `Nieprawidłowa kategoria kosztu "${c.title.trim()}".`,
          itemType: 'cost',
          itemId: id,
          field: 'category',
        };
      }

      if (typeof c.amountNet !== 'number' || parseMoney(c.amountNet) === null) {
        return {
          ok: false,
          error: MONEY_PRECISION_ERROR,
          itemType: 'cost',
          itemId: id,
          field: 'amountNet',
        };
      }
      if (typeof c.amountGross !== 'number' || parseMoney(c.amountGross) === null) {
        return {
          ok: false,
          error: MONEY_PRECISION_ERROR,
          itemType: 'cost',
          itemId: id,
          field: 'amountGross',
        };
      }
      if (
        c.paidAmount !== undefined &&
        (typeof c.paidAmount !== 'number' || parseMoney(c.paidAmount) === null)
      ) {
        return {
          ok: false,
          error: MONEY_PRECISION_ERROR,
          itemType: 'cost',
          itemId: id,
          field: 'paidAmount',
        };
      }
      if (
        c.previousOrderStatus !== undefined &&
        c.previousOrderStatus !== null &&
        c.previousOrderStatus !== '' &&
        (typeof c.previousOrderStatus !== 'string' ||
          !CONTRACTOR_ORDER_STATUS_SET.has(c.previousOrderStatus))
      ) {
        return {
          ok: false,
          error: `Nieprawidłowy poprzedni status zamówienia kosztu "${c.title.trim()}".`,
          itemType: 'cost',
          itemId: id,
          field: 'previousOrderStatus',
        };
      }
      if (c.vatRate !== undefined && !isValidVatRate(c.vatRate)) {
        return {
          ok: false,
          error: 'Nieprawidłowa stawka VAT kosztu (dozwolone 0–100%).',
          itemType: 'cost',
          itemId: id,
          field: 'vatRate',
        };
      }

      const effectiveCostVat = c.vatRate !== undefined ? c.vatRate : effectiveProjectVatRate;
      const costGrossCheck = validateExpectedGross(c.amountNet, c.amountGross, effectiveCostVat);
      if (!costGrossCheck.valid) {
        return {
          ok: false,
          error: `Niespójna kwota brutto kosztu "${c.title.trim()}" (oczekiwano ok. ${formatMoney(costGrossCheck.expectedGross)} zł przy VAT ${effectiveCostVat}%).`,
          itemType: 'cost',
          itemId: id,
          field: 'amountGross',
        };
      }

      if (!isValidOptionalDate(c.date)) {
        return {
          ok: false,
          error: 'Nieprawidłowy format daty kosztu (oczekiwano RRRR-MM-DD).',
          itemType: 'cost',
          itemId: id,
          field: 'date',
        };
      }
      if (!isValidOptionalDate(c.dueDate)) {
        return {
          ok: false,
          error: 'Nieprawidłowy format terminu płatności kosztu (oczekiwano RRRR-MM-DD).',
          itemType: 'cost',
          itemId: id,
          field: 'dueDate',
        };
      }
      if (!isValidOptionalDate(c.paidAt)) {
        return {
          ok: false,
          error: 'Nieprawidłowy format daty zapłaty kosztu (oczekiwano RRRR-MM-DD).',
          itemType: 'cost',
          itemId: id,
          field: 'paidAt',
        };
      }
      if (!isValidOptionalDate(c.orderedAt)) {
        return {
          ok: false,
          error: 'Nieprawidłowy format daty złożenia zamówienia (oczekiwano RRRR-MM-DD).',
          itemType: 'cost',
          itemId: id,
          field: 'orderedAt',
        };
      }
      if (!isValidOptionalDate(c.deliveryDueDate)) {
        return {
          ok: false,
          error: 'Nieprawidłowy format terminu wykonania zamówienia (oczekiwano RRRR-MM-DD).',
          itemType: 'cost',
          itemId: id,
          field: 'deliveryDueDate',
        };
      }
      if (!isValidOptionalDate(c.deliveredAt)) {
        return {
          ok: false,
          error: 'Nieprawidłowy format daty dostarczenia zamówienia (oczekiwano RRRR-MM-DD).',
          itemType: 'cost',
          itemId: id,
          field: 'deliveredAt',
        };
      }
    }
  }

  if (patch.milestones !== undefined && patch.milestones !== null) {
    if (!Array.isArray(patch.milestones)) {
      return {
        ok: false,
        error: 'Lista odbiorów częściowych musi być tablicą.',
        itemType: 'milestone',
      };
    }
    if (patch.milestones.length > FINANCE_ARRAY_LIMITS.milestones) {
      return {
        ok: false,
        error: `Zbyt wiele pozycji (maks. ${FINANCE_ARRAY_LIMITS.milestones})`,
        itemType: 'milestone',
      };
    }

    const seenIds = new Set<string>();
    for (const m of patch.milestones) {
      if (!isPlainObject(m) || hasForbiddenKeys(m)) {
        return {
          ok: false,
          error: 'Nieprawidłowa struktura odbioru częściowego.',
          itemType: 'milestone',
        };
      }
      if (typeof m.id !== 'string' || !m.id.trim()) {
        return {
          ok: false,
          error: 'Każdy odbiór częściowy musi posiadać unikalny identyfikator (id).',
          itemType: 'milestone',
          field: 'id',
        };
      }
      const id = m.id;
      if (seenIds.has(id)) {
        return {
          ok: false,
          error: `Duplikat identyfikatora odbioru częściowego "${id}".`,
          itemType: 'milestone',
          itemId: id,
          field: 'id',
        };
      }
      seenIds.add(id);

      const unknownKey = findUnknownKey(m, MILESTONE_ALLOWED_KEYS);
      if (unknownKey) {
        return {
          ok: false,
          error: `Nieznane pole "${unknownKey}" w odbiorze "${typeof m.name === 'string' && m.name.trim() ? m.name.trim() : id}".`,
          itemType: 'milestone',
          itemId: id,
          field: unknownKey,
        };
      }

      if (typeof m.name !== 'string' || !m.name.trim()) {
        return {
          ok: false,
          error: 'Każdy odbiór częściowy musi posiadać nazwę.',
          itemType: 'milestone',
          itemId: id,
          field: 'name',
        };
      }
      if (m.name.length > FINANCE_STRING_LIMITS.name) {
        return {
          ok: false,
          error: `Nazwa odbioru częściowego przekracza limit ${FINANCE_STRING_LIMITS.name} znaków.`,
          itemType: 'milestone',
          itemId: id,
          field: 'name',
        };
      }

      for (const strField of ['notes', 'scheduledTaskId'] as const) {
        const strErr = validateOptionalStringField(m, strField, 'milestone', id);
        if (strErr) return strErr;
      }

      const typeErr = validateTypeAndSubtypeFields(m, 'milestone', id, configuredTypes);
      if (typeErr) return typeErr;

      if (typeof m.isAccepted !== 'boolean') {
        return {
          ok: false,
          error: `Pole "isAccepted" odbioru "${m.name.trim()}" musi być wartością logiczną.`,
          itemType: 'milestone',
          itemId: id,
          field: 'isAccepted',
        };
      }

      if (typeof m.source !== 'string' || !MILESTONE_SOURCES.has(m.source)) {
        return {
          ok: false,
          error: `Nieprawidłowe źródło odbioru częściowego "${m.name.trim()}" (dozwolone: manual, tender).`,
          itemType: 'milestone',
          itemId: id,
          field: 'source',
        };
      }

      if (typeof m.amountNet !== 'number' || parseMoney(m.amountNet) === null) {
        return {
          ok: false,
          error: MONEY_PRECISION_ERROR,
          itemType: 'milestone',
          itemId: id,
          field: 'amountNet',
        };
      }
      if (typeof m.amountGross !== 'number' || parseMoney(m.amountGross) === null) {
        return {
          ok: false,
          error: MONEY_PRECISION_ERROR,
          itemType: 'milestone',
          itemId: id,
          field: 'amountGross',
        };
      }

      const milestoneGrossCheck = validateExpectedGross(
        m.amountNet,
        m.amountGross,
        effectiveProjectVatRate
      );
      const exemptMilestoneCheck = isCompanyVatExempt
        ? validateExpectedGross(m.amountNet, m.amountGross, 0)
        : null;
      if (!milestoneGrossCheck.valid && !(exemptMilestoneCheck && exemptMilestoneCheck.valid)) {
        const expectedText = isCompanyVatExempt
          ? `${formatMoney(exemptMilestoneCheck!.expectedGross)} zł przy VAT 0% (ZW)`
          : `${formatMoney(milestoneGrossCheck.expectedGross)} zł przy VAT ${effectiveProjectVatRate}%`;
        return {
          ok: false,
          error: `Niespójna kwota brutto odbioru "${m.name.trim()}" (oczekiwano ok. ${expectedText}).`,
          itemType: 'milestone',
          itemId: id,
          field: 'amountGross',
        };
      }

      if (!isValidOptionalDate(m.plannedAcceptanceDate)) {
        return {
          ok: false,
          error: 'Nieprawidłowy format planowanej daty odbioru (oczekiwano RRRR-MM-DD).',
          itemType: 'milestone',
          itemId: id,
          field: 'plannedAcceptanceDate',
        };
      }
      if (!isValidOptionalDate(m.acceptedAt)) {
        return {
          ok: false,
          error: 'Nieprawidłowy format daty odbioru (oczekiwano RRRR-MM-DD).',
          itemType: 'milestone',
          itemId: id,
          field: 'acceptedAt',
        };
      }
    }
  }

  const effectiveMilestones =
    patch.milestones !== undefined
      ? Array.isArray(patch.milestones)
        ? patch.milestones
        : []
      : Array.isArray(existingProject?.milestones)
        ? existingProject.milestones
        : null;
  const knownMilestoneIds = effectiveMilestones
    ? new Set(
        effectiveMilestones
          .filter((m: any) => m && typeof m.id === 'string' && m.id.trim())
          .map((m: any) => m.id.trim())
      )
    : null;

  if (patch.paymentTranches !== undefined) {
    if (!Array.isArray(patch.paymentTranches)) {
      return {
        ok: false,
        error: 'Lista transz płatności musi być tablicą.',
        itemType: 'tranche',
      };
    }
    if (patch.paymentTranches.length > FINANCE_ARRAY_LIMITS.paymentTranches) {
      return {
        ok: false,
        error: `Zbyt wiele pozycji (maks. ${FINANCE_ARRAY_LIMITS.paymentTranches})`,
        itemType: 'tranche',
      };
    }

    const seenIds = new Set<string>();
    for (const t of patch.paymentTranches) {
      if (!isPlainObject(t) || hasForbiddenKeys(t)) {
        return {
          ok: false,
          error: 'Nieprawidłowa struktura transzy płatności.',
          itemType: 'tranche',
        };
      }
      if (typeof t.id !== 'string' || !t.id.trim()) {
        return {
          ok: false,
          error: 'Każda transza płatności musi posiadać unikalny identyfikator (id).',
          itemType: 'tranche',
          field: 'id',
        };
      }
      const id = t.id;
      if (seenIds.has(id)) {
        return {
          ok: false,
          error: `Duplikat identyfikatora transzy "${id}".`,
          itemType: 'tranche',
          itemId: id,
          field: 'id',
        };
      }
      seenIds.add(id);

      const unknownKey = findUnknownKey(t, TRANCHE_ALLOWED_KEYS);
      if (unknownKey) {
        return {
          ok: false,
          error: `Nieznane pole "${unknownKey}" w transzy "${typeof t.title === 'string' && t.title.trim() ? t.title.trim() : id}".`,
          itemType: 'tranche',
          itemId: id,
          field: unknownKey,
        };
      }

      if (typeof t.title !== 'string' || !t.title.trim()) {
        return {
          ok: false,
          error: 'Każda transza płatności musi posiadać nazwę.',
          itemType: 'tranche',
          itemId: id,
          field: 'title',
        };
      }
      if (t.title.length > FINANCE_STRING_LIMITS.title) {
        return {
          ok: false,
          error: `Nazwa transzy przekracza limit ${FINANCE_STRING_LIMITS.title} znaków.`,
          itemType: 'tranche',
          itemId: id,
          field: 'title',
        };
      }

      for (const strField of ['notes', 'milestoneId', 'scheduledTaskId', 'skipReason'] as const) {
        const strErr = validateOptionalStringField(t, strField, 'tranche', id);
        if (strErr) return strErr;
      }

      if (t.isSkipped !== undefined && t.isSkipped !== null && typeof t.isSkipped !== 'boolean') {
        return {
          ok: false,
          error: `Pole "isSkipped" transzy "${t.title.trim()}" musi być wartością logiczną.`,
          itemType: 'tranche',
          itemId: id,
          field: 'isSkipped',
        };
      }

      if (t.isSkipped === true && t.isPaid === true) {
        return {
          ok: false,
          error: `Nie można pominąć opłaconej transzy "${t.title.trim()}".`,
          itemType: 'tranche',
          itemId: id,
          field: 'isSkipped',
        };
      }

      if (typeof t.milestoneId === 'string' && t.milestoneId.trim() && knownMilestoneIds) {
        if (!knownMilestoneIds.has(t.milestoneId.trim())) {
          return {
            ok: false,
            error: `Transza "${t.title.trim()}" odwołuje się do nieistniejącego odbioru częściowego.`,
            itemType: 'tranche',
            itemId: id,
            field: 'milestoneId',
          };
        }
      }

      if (typeof t.amountNet !== 'number' || parseMoney(t.amountNet) === null) {
        return {
          ok: false,
          error: MONEY_PRECISION_ERROR,
          itemType: 'tranche',
          itemId: id,
          field: 'amountNet',
        };
      }
      if (typeof t.amountGross !== 'number' || parseMoney(t.amountGross) === null) {
        return {
          ok: false,
          error: MONEY_PRECISION_ERROR,
          itemType: 'tranche',
          itemId: id,
          field: 'amountGross',
        };
      }
      if (
        t.paidAmount !== undefined &&
        (typeof t.paidAmount !== 'number' || parseMoney(t.paidAmount) === null)
      ) {
        return {
          ok: false,
          error: MONEY_PRECISION_ERROR,
          itemType: 'tranche',
          itemId: id,
          field: 'paidAmount',
        };
      }

      const trancheGrossCheck = validateExpectedGross(
        t.amountNet,
        t.amountGross,
        effectiveProjectVatRate
      );
      const exemptTrancheCheck = isCompanyVatExempt
        ? validateExpectedGross(t.amountNet, t.amountGross, 0)
        : null;
      if (!trancheGrossCheck.valid && !(exemptTrancheCheck && exemptTrancheCheck.valid)) {
        const expectedText = isCompanyVatExempt
          ? `${formatMoney(exemptTrancheCheck!.expectedGross)} zł przy VAT 0% (ZW)`
          : `${formatMoney(trancheGrossCheck.expectedGross)} zł przy VAT ${effectiveProjectVatRate}%`;
        return {
          ok: false,
          error: `Niespójna kwota brutto transzy "${t.title.trim()}" (oczekiwano ok. ${expectedText}).`,
          itemType: 'tranche',
          itemId: id,
          field: 'amountGross',
        };
      }

      if (!isValidOptionalDate(t.dueDate)) {
        return {
          ok: false,
          error: 'Nieprawidłowy format terminu płatności transzy (oczekiwano RRRR-MM-DD).',
          itemType: 'tranche',
          itemId: id,
          field: 'dueDate',
        };
      }
      if (!isValidOptionalDate(t.paidAt)) {
        return {
          ok: false,
          error: 'Nieprawidłowy format daty zapłaty transzy (oczekiwano RRRR-MM-DD).',
          itemType: 'tranche',
          itemId: id,
          field: 'paidAt',
        };
      }
    }
  }

  return { ok: true };
}
