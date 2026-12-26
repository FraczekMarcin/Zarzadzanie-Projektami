import type {
  Company,
  Contractor,
  ContractorCategoryOption,
  ContractorOrderStatus,
  ContractorReminderConfig,
  CostCategory,
  CostItem,
  Project,
  ProjectTypeOption,
  Tender,
} from '../types/index.js';
import { normalizeClientDisplayName, normalizeClientSearchText } from './clients.js';
import { addMoney } from './money.js';
import {
  can,
  canUserUseCompanyPermission,
  type PermissionCheckContext,
} from './permissions.js';
import { getProjectDisplayName, resolveProjectTypeAndSubtype } from './projectMeta.js';
import { isCancelledTask } from './progress.js';
import { isValidEmail } from './settingsSchema.js';
import {
  isContractorOrderLocked,
  type ContractorOrderLockReason,
  type ContractorOrderScheduleNode,
} from './taskReschedule.js';
import { getTodayIso } from './today.js';
import {
  normalizeContractorCategories,
  SYSTEM_CONTRACTOR_CATEGORY_ID,
} from './variablesSchema.js';

export const CONTRACTOR_LIMITS = {
  maxContractors: 1000,
  idMax: 100,
  nameMax: 200,
  nipMax: 20,
  fieldMax: 200,
  notesMax: 1000,
  categoryMaxCount: 20,
} as const;

export const CONTRACTOR_ORDER_STATUSES: readonly ContractorOrderStatus[] = [
  'planned',
  'ordered',
  'in_progress',
  'delivered',
  'accepted',
] as const;

export const CONTRACTOR_ORDER_STATUS_LABELS: Record<ContractorOrderStatus, string> = {
  planned: 'Planowane',
  ordered: 'Zamówione',
  in_progress: 'W trakcie',
  delivered: 'Dostarczone',
  accepted: 'Zakończone',
};

export const ALLOWED_CONTRACTOR_REMINDER_DAYS: readonly number[] = [14, 7, 3, 1, 0] as const;
export const DEFAULT_CONTRACTOR_REMINDER_DAYS: readonly number[] = [3, 1, 0] as const;

const CONTRACTOR_ALLOWED_KEYS = new Set<string>([
  'name',
  'categoryIds',
  'nip',
  'address',
  'contactPerson',
  'email',
  'phone',
  'notes',
  'isActive',
  'reminders',
]);

const CONTRACTOR_REMINDER_ALLOWED_KEYS = new Set<string>([
  'enabled',
  'daysBefore',
  'includeOverdue',
]);

const ORDER_PATCH_ALLOWED_KEYS = new Set<string>([
  'contractorId',
  'orderStatus',
  'orderedAt',
  'deliveryDueDate',
  'deliveredAt',
  'blockingTaskIds',
  'remindersMuted',
]);

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasForbiddenKeys(obj: unknown): boolean {
  if (!obj || typeof obj !== 'object') return false;
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null && !Array.isArray(obj)) {
    return true;
  }
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) return true;
  }
  for (const key of Object.keys(obj as Record<string, any>)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) return true;
  }
  return false;
}

function canUserAccessProject(
  user: ContractorAccessUser,
  project: { id: string; memberIds?: string[]; ownerId?: string; companyId?: string } | null | undefined,
  context?: PermissionCheckContext
): boolean {
  if (!user || !project) return false;
  if (!user.role) {
    return Array.isArray(project.memberIds) && project.memberIds.includes(user.id);
  }
  return can(user, 'projects.view', project, context);
}

function canUserViewProjectFinance(
  user: ContractorAccessUser,
  project: { id?: string; ownerId?: string; memberIds?: string[]; companyId?: string } | null | undefined,
  context?: PermissionCheckContext
): boolean {
  if (!user || !user.role || !project) return false;
  return can(user, 'finance.view', project, context);
}

export function normalizeContractorUniqueKey(input: string): string {
  return normalizeClientDisplayName(input).toLowerCase();
}

export function isValidIsoCalendarDate(val: unknown): val is string {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!ISO_DATE_RE.test(trimmed)) return false;
  const [yStr, mStr, dStr] = trimmed.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function normalizeContractorReminderDaysBefore(rawDays: unknown): number[] {
  if (!Array.isArray(rawDays)) return [...DEFAULT_CONTRACTOR_REMINDER_DAYS];
  const validSet = new Set<number>();
  for (const item of rawDays) {
    const n = typeof item === 'number' ? item : Number(item);
    if (Number.isInteger(n) && ALLOWED_CONTRACTOR_REMINDER_DAYS.includes(n)) {
      validSet.add(n);
    }
  }
  return Array.from(validSet).sort((a, b) => b - a);
}

export function createDefaultContractorReminders(): ContractorReminderConfig {
  return {
    enabled: true,
    daysBefore: [...DEFAULT_CONTRACTOR_REMINDER_DAYS],
    includeOverdue: true,
  };
}

export function normalizeContractorReminders(raw: unknown): ContractorReminderConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createDefaultContractorReminders();
  }
  const obj = raw as Record<string, unknown>;
  const daysBefore = Array.isArray(obj.daysBefore)
    ? Array.from(
        new Set(
          obj.daysBefore
            .map((v) => (typeof v === 'number' ? v : Number(v)))
            .filter((n) => Number.isInteger(n) && ALLOWED_CONTRACTOR_REMINDER_DAYS.includes(n))
        )
      ).sort((a, b) => b - a)
    : [...DEFAULT_CONTRACTOR_REMINDER_DAYS];

  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : true,
    daysBefore,
    includeOverdue: typeof obj.includeOverdue === 'boolean' ? obj.includeOverdue : true,
  };
}

/**
 * Wspólna funkcja sumująca pozycje kosztowe (CostItem[]) z zachowaniem dokładności co do grosza,
 * współdzielona między modułem Ekonomia (finance.ts) i Kontrahenci (contractors.ts).
 */
export function sumProjectCostItems(
  costs: readonly Pick<CostItem, 'amountNet' | 'amountGross'>[] | null | undefined
): {
  count: number;
  totalNet: number;
  totalGross: number;
} {
  const list = Array.isArray(costs) ? costs : [];
  return {
    count: list.length,
    totalNet: addMoney(...list.map((c) => Number(c?.amountNet || 0))),
    totalGross: addMoney(...list.map((c) => Number(c?.amountGross ?? c?.amountNet ?? 0))),
  };
}

export interface ValidateContractorPayloadOptions {
  mode: 'create' | 'patch';
  existingContractors: Contractor[];
  contractorCategories?: ContractorCategoryOption[] | null;
  targetId?: string;
}

export type ValidateContractorPayloadResult =
  | {
      ok: true;
      data: Partial<Omit<Contractor, 'id' | 'createdAt' | 'updatedAt'>> & {
        name?: string;
        categoryIds?: string[];
        isActive?: boolean;
        reminders?: ContractorReminderConfig;
      };
    }
  | {
      ok: false;
      status: number;
      error: string;
      field?: string;
    };

export function validateContractorPayload(
  raw: unknown,
  options: ValidateContractorPayloadOptions
): ValidateContractorPayloadResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || hasForbiddenKeys(raw)) {
    return {
      ok: false,
      status: 400,
      error: 'Nieprawidłowy format danych kontrahenta.',
    };
  }

  const input = raw as Record<string, any>;
  for (const key of Object.keys(input)) {
    if (!CONTRACTOR_ALLOWED_KEYS.has(key)) {
      return {
        ok: false,
        status: 400,
        error: `Nieznane pole "${key}" w danych kontrahenta.`,
        field: key,
      };
    }
  }

  if (
    options.mode === 'create' &&
    options.existingContractors.length >= CONTRACTOR_LIMITS.maxContractors
  ) {
    return {
      ok: false,
      status: 400,
      error: `Osiągnięto maksymalny limit ${CONTRACTOR_LIMITS.maxContractors} kontrahentów w bazie.`,
    };
  }

  const categories = normalizeContractorCategories(options.contractorCategories);
  const validCategoryIds = new Set(categories.map((c) => c.id));
  const result: Record<string, any> = {};

  const hasName = Object.prototype.hasOwnProperty.call(input, 'name');
  if (
    options.mode === 'create' &&
    (!hasName || typeof input.name !== 'string' || !input.name.trim())
  ) {
    return {
      ok: false,
      status: 400,
      error: 'Nazwa kontrahenta jest wymagana.',
      field: 'name',
    };
  }
  if (hasName) {
    if (typeof input.name !== 'string' || !input.name.trim()) {
      return {
        ok: false,
        status: 400,
        error: 'Nazwa kontrahenta nie może być pusta.',
        field: 'name',
      };
    }
    const cleanName = normalizeClientDisplayName(input.name);
    if (cleanName.length > CONTRACTOR_LIMITS.nameMax) {
      return {
        ok: false,
        status: 400,
        error: `Nazwa kontrahenta nie może przekraczać ${CONTRACTOR_LIMITS.nameMax} znaków.`,
        field: 'name',
      };
    }
    const uniqueKey = normalizeContractorUniqueKey(cleanName);
    const duplicate = options.existingContractors.find(
      (c) => c && c.id !== options.targetId && normalizeContractorUniqueKey(c.name) === uniqueKey
    );
    if (duplicate) {
      return {
        ok: false,
        status: 409,
        error: `Kontrahent o nazwie „${duplicate.name}” już istnieje w bazie.`,
        field: 'name',
      };
    }
    result.name = cleanName;
  }

  const hasCategoryIds = Object.prototype.hasOwnProperty.call(input, 'categoryIds');
  if (hasCategoryIds) {
    if (!Array.isArray(input.categoryIds)) {
      return {
        ok: false,
        status: 400,
        error: 'Lista kategorii usług (categoryIds) musi być tablicą.',
        field: 'categoryIds',
      };
    }
    if (input.categoryIds.length > CONTRACTOR_LIMITS.categoryMaxCount) {
      return {
        ok: false,
        status: 400,
        error: `Kontrahent może mieć maksymalnie ${CONTRACTOR_LIMITS.categoryMaxCount} kategorii usług.`,
        field: 'categoryIds',
      };
    }
    const cleanIds: string[] = [];
    const seen = new Set<string>();
    for (const rawId of input.categoryIds) {
      if (typeof rawId !== 'string' || !rawId.trim()) {
        return {
          ok: false,
          status: 400,
          error: 'Identyfikator kategorii kontrahenta musi być niepustym tekstem.',
          field: 'categoryIds',
        };
      }
      const trimmedId = rawId.trim();
      if (!validCategoryIds.has(trimmedId)) {
        return {
          ok: false,
          status: 400,
          error: `Nieznana kategoria usług kontrahenta "${trimmedId}".`,
          field: 'categoryIds',
        };
      }
      if (!seen.has(trimmedId)) {
        seen.add(trimmedId);
        cleanIds.push(trimmedId);
      }
    }
    result.categoryIds =
      cleanIds.length > 0 ? cleanIds : [SYSTEM_CONTRACTOR_CATEGORY_ID];
  } else if (options.mode === 'create') {
    result.categoryIds = [SYSTEM_CONTRACTOR_CATEGORY_ID];
  }

  const hasIsActive = Object.prototype.hasOwnProperty.call(input, 'isActive');
  if (hasIsActive) {
    if (typeof input.isActive !== 'boolean') {
      return {
        ok: false,
        status: 400,
        error: 'Pole isActive musi być wartością logiczną.',
        field: 'isActive',
      };
    }
    result.isActive = input.isActive;
  } else if (options.mode === 'create') {
    result.isActive = true;
  }

  if (Object.prototype.hasOwnProperty.call(input, 'nip')) {
    if (input.nip === null || input.nip === '') {
      result.nip = undefined;
    } else if (typeof input.nip !== 'string') {
      return {
        ok: false,
        status: 400,
        error: 'Numer NIP musi być tekstem.',
        field: 'nip',
      };
    } else {
      const trimmed = input.nip.trim();
      if (trimmed.length > CONTRACTOR_LIMITS.nipMax) {
        return {
          ok: false,
          status: 400,
          error: `Numer NIP nie może przekraczać ${CONTRACTOR_LIMITS.nipMax} znaków.`,
          field: 'nip',
        };
      }
      result.nip = trimmed || undefined;
    }
  }

  const textFields: Array<{
    key: 'address' | 'contactPerson' | 'email' | 'phone';
    label: string;
  }> = [
    { key: 'address', label: 'Adres' },
    { key: 'contactPerson', label: 'Osoba kontaktowa' },
    { key: 'email', label: 'E-mail' },
    { key: 'phone', label: 'Telefon' },
  ];
  for (const { key, label } of textFields) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    const rawVal = input[key];
    if (rawVal === null || rawVal === '') {
      result[key] = undefined;
    } else if (typeof rawVal !== 'string') {
      return {
        ok: false,
        status: 400,
        error: `Pole „${label}” musi być tekstem.`,
        field: key,
      };
    } else {
      const trimmed = rawVal.trim();
      if (trimmed.length > CONTRACTOR_LIMITS.fieldMax) {
        return {
          ok: false,
          status: 400,
          error: `Pole „${label}” nie może przekraczać ${CONTRACTOR_LIMITS.fieldMax} znaków.`,
          field: key,
        };
      }
      if (key === 'email' && trimmed && !isValidEmail(trimmed)) {
        return {
          ok: false,
          status: 400,
          error: 'Podaj prawidłowy adres e-mail kontrahenta.',
          field: 'email',
        };
      }
      result[key] = trimmed || undefined;
    }
  }

  if (Object.prototype.hasOwnProperty.call(input, 'notes')) {
    const rawNotes = input.notes;
    if (rawNotes === null || rawNotes === '') {
      result.notes = undefined;
    } else if (typeof rawNotes !== 'string') {
      return {
        ok: false,
        status: 400,
        error: 'Uwagi kontrahenta muszą być tekstem.',
        field: 'notes',
      };
    } else {
      const trimmed = rawNotes.trim();
      if (trimmed.length > CONTRACTOR_LIMITS.notesMax) {
        return {
          ok: false,
          status: 400,
          error: `Uwagi kontrahenta nie mogą przekraczać ${CONTRACTOR_LIMITS.notesMax} znaków.`,
          field: 'notes',
        };
      }
      result.notes = trimmed || undefined;
    }
  }

  if (Object.prototype.hasOwnProperty.call(input, 'reminders')) {
    const rawRem = input.reminders;
    if (!rawRem || typeof rawRem !== 'object' || Array.isArray(rawRem) || hasForbiddenKeys(rawRem)) {
      return {
        ok: false,
        status: 400,
        error: 'Nieprawidłowa struktura konfiguracji przypomnień kontrahenta.',
        field: 'reminders',
      };
    }
    const remObj = rawRem as Record<string, any>;
    for (const rKey of Object.keys(remObj)) {
      if (!CONTRACTOR_REMINDER_ALLOWED_KEYS.has(rKey)) {
        return {
          ok: false,
          status: 400,
          error: `Nieznane pole "${rKey}" w ustawieniach przypomnień kontrahenta.`,
          field: `reminders.${rKey}`,
        };
      }
    }

    const baseReminders = createDefaultContractorReminders();
    if (Object.prototype.hasOwnProperty.call(remObj, 'enabled')) {
      if (typeof remObj.enabled !== 'boolean') {
        return {
          ok: false,
          status: 400,
          error: 'Pole reminders.enabled musi być wartością logiczną.',
          field: 'reminders.enabled',
        };
      }
      baseReminders.enabled = remObj.enabled;
    }
    if (Object.prototype.hasOwnProperty.call(remObj, 'includeOverdue')) {
      if (typeof remObj.includeOverdue !== 'boolean') {
        return {
          ok: false,
          status: 400,
          error: 'Pole reminders.includeOverdue musi być wartością logiczną.',
          field: 'reminders.includeOverdue',
        };
      }
      baseReminders.includeOverdue = remObj.includeOverdue;
    }
    if (Object.prototype.hasOwnProperty.call(remObj, 'daysBefore')) {
      if (!Array.isArray(remObj.daysBefore)) {
        return {
          ok: false,
          status: 400,
          error: 'Pole reminders.daysBefore musi być tablicą dni przed terminem.',
          field: 'reminders.daysBefore',
        };
      }
      const cleanDays = new Set<number>();
      for (const item of remObj.daysBefore) {
        if (
          typeof item !== 'number' ||
          !Number.isInteger(item) ||
          !ALLOWED_CONTRACTOR_REMINDER_DAYS.includes(item)
        ) {
          return {
            ok: false,
            status: 400,
            error: `Dozwolone progi przypomnień (daysBefore) to: ${ALLOWED_CONTRACTOR_REMINDER_DAYS.join(', ')}.`,
            field: 'reminders.daysBefore',
          };
        }
        cleanDays.add(item);
      }
      baseReminders.daysBefore = Array.from(cleanDays).sort((a, b) => b - a);
    }
    result.reminders = baseReminders;
  } else if (options.mode === 'create') {
    result.reminders = createDefaultContractorReminders();
  }

  return { ok: true, data: result };
}

export interface ValidateContractorOrderPatchOptions {
  existingCost: CostItem;
  contractors: Contractor[];
  projectTasks?: readonly { id: string; projectId?: string; status?: string; cancelledAt?: string }[];
  todayIso?: string;
}

export type ValidateContractorOrderPatchResult =
  | {
      ok: true;
      updatedCost: CostItem;
      changed: boolean;
    }
  | {
      ok: false;
      status: number;
      error: string;
      field?: string;
    };

export function applyCostOrderTransitions(
  prevCost: CostItem | undefined,
  nextCost: CostItem,
  contractorsById: Map<string, Contractor>,
  todayIso: string = getTodayIso()
): CostItem {
  const result: CostItem = { ...nextCost };

  if (typeof result.contractorId === 'string' && result.contractorId.trim()) {
    const cid = result.contractorId.trim();
    result.contractorId = cid;
    const matched = contractorsById.get(cid);
    if (matched) {
      result.contractorName = matched.name;
    }
  } else {
    delete result.contractorId;
  }

  const enteringDelivered =
    result.orderStatus === 'delivered' && prevCost?.orderStatus !== 'delivered';
  if (
    (enteringDelivered || result.orderStatus === 'delivered') &&
    (!result.deliveredAt || !String(result.deliveredAt).trim())
  ) {
    result.deliveredAt = todayIso;
  }

  return result;
}

export function validateContractorOrderPatch(
  rawInput: unknown,
  options: ValidateContractorOrderPatchOptions
): ValidateContractorOrderPatchResult {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput) || hasForbiddenKeys(rawInput)) {
    return {
      ok: false,
      status: 400,
      error: 'Nieprawidłowy format danych zamówienia kontrahenta.',
    };
  }

  const input = rawInput as Record<string, any>;
  for (const key of Object.keys(input)) {
    if (!ORDER_PATCH_ALLOWED_KEYS.has(key)) {
      return {
        ok: false,
        status: 400,
        error: `Pole "${key}" nie może być modyfikowane w module zamówień kontrahentów.`,
        field: key,
      };
    }
  }

  const nextCost: CostItem = { ...options.existingCost };
  const contractorsById = new Map<string, Contractor>();
  for (const c of options.contractors || []) {
    if (c && c.id) contractorsById.set(c.id, c);
  }

  if (Object.prototype.hasOwnProperty.call(input, 'contractorId')) {
    const rawCid = input.contractorId;
    if (rawCid === null || rawCid === '') {
      delete nextCost.contractorId;
    } else if (typeof rawCid !== 'string' || !rawCid.trim()) {
      return {
        ok: false,
        status: 400,
        error: 'Identyfikator kontrahenta (contractorId) musi być niepustym tekstem.',
        field: 'contractorId',
      };
    } else {
      const trimmedCid = rawCid.trim();
      if (trimmedCid.length > CONTRACTOR_LIMITS.idMax) {
        return {
          ok: false,
          status: 400,
          error: `Identyfikator kontrahenta przekracza limit ${CONTRACTOR_LIMITS.idMax} znaków.`,
          field: 'contractorId',
        };
      }
      const matched = contractorsById.get(trimmedCid);
      if (!matched) {
        return {
          ok: false,
          status: 400,
          error: `Wybrany kontrahent "${trimmedCid}" nie istnieje w bazie.`,
          field: 'contractorId',
        };
      }
      nextCost.contractorId = matched.id;
      nextCost.contractorName = matched.name;
    }
  }

  if (Object.prototype.hasOwnProperty.call(input, 'orderStatus')) {
    const rawStatus = input.orderStatus;
    if (rawStatus === null || rawStatus === '') {
      delete nextCost.orderStatus;
      delete nextCost.previousOrderStatus;
    } else if (
      typeof rawStatus !== 'string' ||
      !CONTRACTOR_ORDER_STATUSES.includes(rawStatus as ContractorOrderStatus)
    ) {
      return {
        ok: false,
        status: 400,
        error: `Nieprawidłowy status zamówienia (dozwolone: ${CONTRACTOR_ORDER_STATUSES.join(', ')}).`,
        field: 'orderStatus',
      };
    } else {
      nextCost.orderStatus = rawStatus as ContractorOrderStatus;
      delete nextCost.previousOrderStatus;
    }
  }

  for (const dateField of ['orderedAt', 'deliveryDueDate', 'deliveredAt'] as const) {
    if (!Object.prototype.hasOwnProperty.call(input, dateField)) continue;
    const rawVal = input[dateField];
    if (rawVal === null || rawVal === '') {
      delete nextCost[dateField];
    } else if (!isValidIsoCalendarDate(rawVal)) {
      return {
        ok: false,
        status: 400,
        error: `Nieprawidłowy format daty w polu "${dateField}" (oczekiwano RRRR-MM-DD).`,
        field: dateField,
      };
    } else {
      nextCost[dateField] = rawVal.trim();
    }
  }

  if (Object.prototype.hasOwnProperty.call(input, 'blockingTaskIds')) {
    const blockingRes = validateBlockingTaskIdsForOrder(
      input.blockingTaskIds,
      options.existingCost.projectId,
      options.projectTasks
    );
    if (!blockingRes.ok) {
      return {
        ok: false,
        status: blockingRes.status,
        error: blockingRes.error,
        field: 'blockingTaskIds',
      };
    }
    if (blockingRes.ids.length > 0) {
      nextCost.blockingTaskIds = blockingRes.ids;
    } else {
      delete nextCost.blockingTaskIds;
    }
  }

  if (Object.prototype.hasOwnProperty.call(input, 'remindersMuted')) {
    const rawMuted = input.remindersMuted;
    if (rawMuted === null) {
      delete nextCost.remindersMuted;
    } else if (typeof rawMuted !== 'boolean') {
      return {
        ok: false,
        status: 400,
        error: 'Pole remindersMuted musi być wartością logiczną.',
        field: 'remindersMuted',
      };
    } else if (rawMuted) {
      nextCost.remindersMuted = true;
    } else {
      delete nextCost.remindersMuted;
    }
  }

  const todayIso = options.todayIso ?? getTodayIso();
  const finalized = applyCostOrderTransitions(
    options.existingCost,
    nextCost,
    contractorsById,
    todayIso
  );

  // Jeśli użytkownik celowo podał deliveredAt podczas zmiany na 'delivered' lub nie podał go,
  // applyCostOrderTransitions uzupełnia dzisiejszą datę przy braku deliveredAt.
  const changed = JSON.stringify(options.existingCost) !== JSON.stringify(finalized);
  return {
    ok: true,
    updatedCost: finalized,
    changed,
  };
}

type ContractorAccessUser =
  | {
      id: string;
      role?: string;
      groupIds?: string[];
      companyIds?: string[];
      permissionGrants?: any[];
      permissionDenials?: any[];
      effectivePermissions?: any[];
    }
  | null
  | undefined;

export function getContractorProjectCompanyIds(
  appState: { projects?: any[]; trash?: any[]; tenders?: any[] },
  contractorId: string
): string[] {
  const companyIds = new Set<string>();
  const scanProject = (proj: Record<string, any> | null | undefined) => {
    if (!proj || typeof proj !== 'object') return;
    const compId = typeof proj.companyId === 'string' && proj.companyId.trim() ? proj.companyId.trim() : '';
    if (!compId) return;
    const hasCost =
      Array.isArray(proj.costs) && proj.costs.some((c: any) => c && c.contractorId === contractorId);
    const hasQuote =
      Array.isArray(proj.quotations) &&
      proj.quotations.some((q: any) => q && q.contractorId === contractorId);
    if (hasCost || hasQuote) {
      companyIds.add(compId);
    }
  };

  for (const p of Array.isArray(appState.projects) ? appState.projects : []) {
    scanProject(p);
  }
  for (const entry of Array.isArray(appState.trash) ? appState.trash : []) {
    if (entry?.type === 'project') {
      scanProject(entry?.payload?.project);
    }
  }
  for (const t of Array.isArray(appState.tenders) ? appState.tenders : []) {
    if (!t || typeof t !== 'object') continue;
    const bidders = Array.isArray(t.bidders) ? t.bidders : [];
    const ourBidderWithCompany = bidders.find(
      (b: any) => b && b.isOurs === true && typeof b.companyId === 'string' && b.companyId.trim()
    );
    if (!ourBidderWithCompany) continue;
    const compId = ourBidderWithCompany.companyId.trim();

    let matched = bidders.some(
      (b: any) =>
        b &&
        b.isOurs === true &&
        b.companyId === compId &&
        Array.isArray(b.components) &&
        b.components.some((c: any) => c && c.contractorId === contractorId)
    );

    if (!matched && Array.isArray(t.scopeQuotes)) {
      for (const sq of t.scopeQuotes) {
        if (!sq || typeof sq.selectedOfferId !== 'string' || !sq.selectedOfferId || !Array.isArray(sq.offers)) {
          continue;
        }
        const selectedOffer = sq.offers.find((o: any) => o && o.id === sq.selectedOfferId);
        if (selectedOffer && selectedOffer.contractorId === contractorId) {
          matched = true;
          break;
        }
      }
    }

    if (matched) {
      companyIds.add(compId);
    }
  }

  return Array.from(companyIds);
}

export function canViewContractorsModule(
  user: ContractorAccessUser,
  context?: PermissionCheckContext
): boolean {
  if (!user || !user.role) return false;
  return (
    can(user, 'contractors.view', undefined, context) ||
    canUserUseCompanyPermission(user, 'contractors.view', context)
  );
}

export function canEditContractorsModule(
  user: ContractorAccessUser,
  context?: PermissionCheckContext
): boolean {
  if (!user || !user.role) return false;
  return (
    can(user, 'contractors.edit', undefined, context) ||
    canUserUseCompanyPermission(user, 'contractors.edit', context)
  );
}

export function canViewContractor(
  user: ContractorAccessUser,
  appState: { projects?: any[]; trash?: any[]; tenders?: any[] },
  contractorId: string,
  context?: PermissionCheckContext
): boolean {
  if (!user || !user.role) return false;
  if (can(user, 'contractors.view', undefined, context)) return true;
  if (!canUserUseCompanyPermission(user, 'contractors.view', context)) return false;
  const projectCompanyIds = getContractorProjectCompanyIds(appState, contractorId);
  if (projectCompanyIds.length === 0) {
    return true;
  }
  return can(
    user,
    'contractors.view',
    { type: 'contractor', contractor: { projectCompanyIds } },
    context
  );
}

export function canEditContractor(
  user: ContractorAccessUser,
  appState: { projects?: any[]; trash?: any[]; tenders?: any[] },
  contractorId: string,
  context?: PermissionCheckContext
): boolean {
  if (!user || !user.role) return false;
  if (can(user, 'contractors.edit', undefined, context)) return true;
  if (!canUserUseCompanyPermission(user, 'contractors.edit', context)) return false;
  const projectCompanyIds = getContractorProjectCompanyIds(appState, contractorId);
  if (projectCompanyIds.length === 0) {
    return true;
  }
  return can(
    user,
    'contractors.edit',
    { type: 'contractor', contractor: { projectCompanyIds } },
    context
  );
}

export function filterContractorsForUser(
  contractors: Contractor[] | null | undefined,
  user: ContractorAccessUser,
  appState: { projects?: any[]; trash?: any[]; tenders?: any[] },
  context?: PermissionCheckContext
): Contractor[] {
  if (!user || !user.role || !Array.isArray(contractors)) return [];
  if (!canViewContractorsModule(user, context)) return [];
  return contractors
    .filter((c): c is Contractor => Boolean(c && typeof c.id === 'string' && typeof c.name === 'string'))
    .filter((c) => canViewContractor(user, appState, c.id, context));
}

export interface ContractorUsageSummary {
  costsCount: number;
  quotationsCount: number;
  trashCount: number;
  tendersCount: number;
  totalCount: number;
  projects: Array<{ id: string; key: string; name: string }>;
  tenders: Array<{ id: string; name: string }>;
}

export function findContractorUsage(
  appState: { projects?: any[]; trash?: any[]; tenders?: any[] },
  contractorId: string
): ContractorUsageSummary {
  let costsCount = 0;
  let quotationsCount = 0;
  let trashCount = 0;
  let tendersCount = 0;
  const projectsMap = new Map<string, { id: string; key: string; name: string }>();
  const tendersMap = new Map<string, { id: string; name: string }>();

  for (const p of Array.isArray(appState.projects) ? appState.projects : []) {
    if (!p || typeof p !== 'object') continue;
    let projectUsed = false;
    for (const c of Array.isArray(p.costs) ? p.costs : []) {
      if (c && c.contractorId === contractorId) {
        costsCount += 1;
        projectUsed = true;
      }
    }
    for (const q of Array.isArray(p.quotations) ? p.quotations : []) {
      if (q && q.contractorId === contractorId) {
        quotationsCount += 1;
        projectUsed = true;
      }
    }
    if (projectUsed && p.id && !projectsMap.has(p.id)) {
      projectsMap.set(p.id, { id: p.id, key: p.key || '', name: p.name || '' });
    }
  }

  for (const entry of Array.isArray(appState.trash) ? appState.trash : []) {
    if (entry?.type !== 'project' || !entry?.payload?.project) continue;
    const p = entry.payload.project;
    for (const c of Array.isArray(p.costs) ? p.costs : []) {
      if (c && c.contractorId === contractorId) trashCount += 1;
    }
    for (const q of Array.isArray(p.quotations) ? p.quotations : []) {
      if (q && q.contractorId === contractorId) trashCount += 1;
    }
  }

  for (const t of Array.isArray(appState.tenders) ? appState.tenders : []) {
    if (!t || typeof t !== 'object') continue;
    let tenderUsed = false;
    if (Array.isArray(t.bidders)) {
      for (const b of t.bidders) {
        if (!b || !Array.isArray(b.components)) continue;
        for (const comp of b.components) {
          if (comp && comp.contractorId === contractorId) {
            tenderUsed = true;
            break;
          }
        }
        if (tenderUsed) break;
      }
    }
    if (!tenderUsed && Array.isArray(t.scopeQuotes)) {
      for (const sq of t.scopeQuotes) {
        if (
          !sq ||
          typeof sq.selectedOfferId !== 'string' ||
          !sq.selectedOfferId ||
          !Array.isArray(sq.offers)
        ) {
          continue;
        }
        const selectedOffer = sq.offers.find((o: any) => o && o.id === sq.selectedOfferId);
        if (selectedOffer && selectedOffer.contractorId === contractorId) {
          tenderUsed = true;
          break;
        }
      }
    }
    if (tenderUsed) {
      tendersCount += 1;
      if (t.id && !tendersMap.has(t.id)) {
        tendersMap.set(t.id, { id: t.id, name: t.name || '' });
      }
    }
  }

  return {
    costsCount,
    quotationsCount,
    trashCount,
    tendersCount,
    totalCount: costsCount + quotationsCount + trashCount + tendersCount,
    projects: Array.from(projectsMap.values()),
    tenders: Array.from(tendersMap.values()),
  };
}

export function findContractorCategoryUsage(
  appState: { contractors?: Contractor[] },
  categoryId: string
): Array<{ id: string; name: string }> {
  const matches: Array<{ id: string; name: string }> = [];
  for (const c of Array.isArray(appState.contractors) ? appState.contractors : []) {
    if (c && Array.isArray(c.categoryIds) && c.categoryIds.includes(categoryId)) {
      matches.push({ id: c.id, name: c.name });
    }
  }
  return matches;
}

export function syncContractorCopiesInState(
  appState: { projects?: any[]; trash?: any[]; tenders?: any[] },
  contractor: Contractor
): { costsUpdated: number; quotationsUpdated: number; trashUpdated: number; tendersUpdated: number } {
  let costsUpdated = 0;
  let quotationsUpdated = 0;
  let trashUpdated = 0;
  let tendersUpdated = 0;

  const syncProject = (proj: Record<string, any>, isTrash: boolean) => {
    if (!proj || typeof proj !== 'object') return;
    for (const c of Array.isArray(proj.costs) ? proj.costs : []) {
      if (c && c.contractorId === contractor.id && c.contractorName !== contractor.name) {
        c.contractorName = contractor.name;
        if (isTrash) trashUpdated += 1;
        else costsUpdated += 1;
      }
    }
    for (const q of Array.isArray(proj.quotations) ? proj.quotations : []) {
      if (q && q.contractorId === contractor.id && q.companyName !== contractor.name) {
        q.companyName = contractor.name;
        if (isTrash) trashUpdated += 1;
        else quotationsUpdated += 1;
      }
    }
  };

  for (const p of Array.isArray(appState.projects) ? appState.projects : []) {
    syncProject(p, false);
  }
  for (const entry of Array.isArray(appState.trash) ? appState.trash : []) {
    if (entry?.type === 'project') {
      syncProject(entry?.payload?.project, true);
    }
  }
  for (const t of Array.isArray(appState.tenders) ? appState.tenders : []) {
    if (!t || typeof t !== 'object') continue;
    let tenderChanged = false;
    for (const b of Array.isArray(t.bidders) ? t.bidders : []) {
      if (!b || !Array.isArray(b.components)) continue;
      for (const comp of b.components) {
        if (comp && comp.contractorId === contractor.id && comp.contractorName !== contractor.name) {
          comp.contractorName = contractor.name;
          tenderChanged = true;
        }
      }
    }
    for (const sq of Array.isArray(t.scopeQuotes) ? t.scopeQuotes : []) {
      if (!sq || !Array.isArray(sq.offers)) continue;
      for (const off of sq.offers) {
        if (off && off.contractorId === contractor.id && off.contractorName !== contractor.name) {
          off.contractorName = contractor.name;
          tenderChanged = true;
        }
      }
    }
    if (tenderChanged) {
      tendersUpdated += 1;
    }
  }

  return { costsUpdated, quotationsUpdated, trashUpdated, tendersUpdated };
}

export type MergeContractorsResult =
  | {
      ok: true;
      source: Contractor;
      target: Contractor;
      costsMoved: number;
      quotationsMoved: number;
      trashMoved: number;
      tendersMoved: number;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

export function mergeContractorsInState(
  appState: { contractors?: Contractor[]; projects?: any[]; trash?: any[]; tenders?: any[] },
  sourceId: string,
  targetId: string
): MergeContractorsResult {
  if (!sourceId || !targetId) {
    return { ok: false, status: 400, error: 'Wskaż obu kontrahentów do scalenia.' };
  }
  if (sourceId === targetId) {
    return {
      ok: false,
      status: 400,
      error: 'Nie można scalić tego samego kontrahenta ze samym sobą.',
    };
  }

  const contractors = Array.isArray(appState.contractors) ? appState.contractors : [];
  const sourceIdx = contractors.findIndex((c) => c && c.id === sourceId);
  const target = contractors.find((c) => c && c.id === targetId);
  if (sourceIdx === -1 || !target) {
    return {
      ok: false,
      status: 404,
      error: 'Jeden ze wskazanych kontrahentów nie istnieje w bazie.',
    };
  }

  const source = contractors[sourceIdx];
  let costsMoved = 0;
  let quotationsMoved = 0;
  let trashMoved = 0;
  let tendersMoved = 0;

  // Połącz kategorie i uzupełnij puste dane kontaktowe na celu
  const mergedCatIds = Array.from(
    new Set([
      ...(Array.isArray(target.categoryIds) ? target.categoryIds : []),
      ...(Array.isArray(source.categoryIds) ? source.categoryIds : []),
    ])
  );
  target.categoryIds =
    mergedCatIds.length > 0 ? mergedCatIds : [SYSTEM_CONTRACTOR_CATEGORY_ID];

  if (!target.nip && source.nip) target.nip = source.nip;
  if (!target.address && source.address) target.address = source.address;
  if (!target.contactPerson && source.contactPerson) target.contactPerson = source.contactPerson;
  if (!target.email && source.email) target.email = source.email;
  if (!target.phone && source.phone) target.phone = source.phone;
  if (!target.notes && source.notes) target.notes = source.notes;
  target.updatedAt = new Date().toISOString();

  const reassignProject = (proj: Record<string, any>, isTrash: boolean) => {
    if (!proj || typeof proj !== 'object') return;
    for (const c of Array.isArray(proj.costs) ? proj.costs : []) {
      if (c && c.contractorId === source.id) {
        c.contractorId = target.id;
        c.contractorName = target.name;
        if (isTrash) trashMoved += 1;
        else costsMoved += 1;
      }
    }
    for (const q of Array.isArray(proj.quotations) ? proj.quotations : []) {
      if (q && q.contractorId === source.id) {
        q.contractorId = target.id;
        q.companyName = target.name;
        if (isTrash) trashMoved += 1;
        else quotationsMoved += 1;
      }
    }
  };

  for (const p of Array.isArray(appState.projects) ? appState.projects : []) {
    reassignProject(p, false);
  }
  for (const entry of Array.isArray(appState.trash) ? appState.trash : []) {
    if (entry?.type === 'project') {
      reassignProject(entry?.payload?.project, true);
    }
  }

  for (const t of Array.isArray(appState.tenders) ? appState.tenders : []) {
    if (!t || typeof t !== 'object') continue;
    let tenderMoved = false;
    for (const b of Array.isArray(t.bidders) ? t.bidders : []) {
      if (!b || !Array.isArray(b.components)) continue;
      for (const comp of b.components) {
        if (comp && comp.contractorId === source.id) {
          comp.contractorId = target.id;
          comp.contractorName = target.name;
          tenderMoved = true;
        }
      }
    }
    for (const sq of Array.isArray(t.scopeQuotes) ? t.scopeQuotes : []) {
      if (!sq || !Array.isArray(sq.offers)) continue;
      for (const off of sq.offers) {
        if (off && off.contractorId === source.id) {
          off.contractorId = target.id;
          off.contractorName = target.name;
          tenderMoved = true;
        }
      }
    }
    if (tenderMoved) {
      tendersMoved += 1;
    }
  }

  contractors.splice(sourceIdx, 1);
  appState.contractors = contractors;
  syncContractorCopiesInState(appState, target);

  return {
    ok: true,
    source,
    target,
    costsMoved,
    quotationsMoved,
    trashMoved,
    tendersMoved,
  };
}

export interface ContractorStartupMigrationReport {
  changed: boolean;
  createdFromCosts: number;
  createdFromQuotations: number;
  linkedCosts: number;
  linkedQuotations: number;
  linkedTrash: number;
  totalContractors: number;
}

/**
 * Idempotentna migracja kontrahentów przy starcie serwera:
 * 1) Zapewnia kategorię systemową 'inne' oraz normalizuje istniejącą listę kontrahentów.
 * 2) Tworzy rekordy Contractor dla historycznych pozycji kosztów (contractorName)
 *    oraz ofert kosztowych w wycenach (type === 'koszt', companyName) i ustawia contractorId.
 */
export function migrateContractorsOnStartup(appState: {
  contractors?: Contractor[];
  variables?: { contractorCategories?: ContractorCategoryOption[] };
  projects?: any[];
  trash?: any[];
}): ContractorStartupMigrationReport {
  let changed = false;
  let createdFromCosts = 0;
  let createdFromQuotations = 0;
  let linkedCosts = 0;
  let linkedQuotations = 0;
  let linkedTrash = 0;

  if (!appState.variables) {
    appState.variables = {};
    changed = true;
  }
  const normalizedCategories = normalizeContractorCategories(
    appState.variables.contractorCategories
  );
  if (
    JSON.stringify(appState.variables.contractorCategories) !==
    JSON.stringify(normalizedCategories)
  ) {
    appState.variables.contractorCategories = normalizedCategories;
    changed = true;
  }
  const validCatSet = new Set(normalizedCategories.map((c) => c.id));

  if (!Array.isArray(appState.contractors)) {
    appState.contractors = [];
    changed = true;
  }

  const byKey = new Map<string, Contractor>();
  const byId = new Map<string, Contractor>();
  const normalizedList: Contractor[] = [];

  const registerContractor = (raw: any): Contractor | null => {
    if (!raw || typeof raw !== 'object') return null;
    const rawName = typeof raw.name === 'string' ? normalizeClientDisplayName(raw.name) : '';
    if (!rawName) return null;
    const key = normalizeContractorUniqueKey(rawName);
    if (!key) return null;

    let id =
      typeof raw.id === 'string' && raw.id.trim()
        ? raw.id.trim().slice(0, CONTRACTOR_LIMITS.idMax)
        : `ctr-${normalizedList.length + 1}`;
    while (byId.has(id)) {
      id = `${id}-${Math.random().toString(36).slice(2, 6)}`;
    }

    const rawCats: string[] = Array.isArray(raw.categoryIds)
      ? raw.categoryIds
          .filter((cid: unknown): cid is string => typeof cid === 'string' && validCatSet.has(cid.trim()))
          .map((cid: string) => cid.trim())
      : [];
    const categoryIds: string[] =
      rawCats.length > 0 ? Array.from(new Set(rawCats)) : [SYSTEM_CONTRACTOR_CATEGORY_ID];

    const contractor: Contractor = {
      id,
      name: rawName.slice(0, CONTRACTOR_LIMITS.nameMax),
      categoryIds,
      ...(typeof raw.nip === 'string' && raw.nip.trim()
        ? { nip: raw.nip.trim().slice(0, CONTRACTOR_LIMITS.nipMax) }
        : {}),
      ...(typeof raw.address === 'string' && raw.address.trim()
        ? { address: raw.address.trim().slice(0, CONTRACTOR_LIMITS.fieldMax) }
        : {}),
      ...(typeof raw.contactPerson === 'string' && raw.contactPerson.trim()
        ? { contactPerson: raw.contactPerson.trim().slice(0, CONTRACTOR_LIMITS.fieldMax) }
        : {}),
      ...(typeof raw.email === 'string' && raw.email.trim()
        ? { email: raw.email.trim().slice(0, CONTRACTOR_LIMITS.fieldMax) }
        : {}),
      ...(typeof raw.phone === 'string' && raw.phone.trim()
        ? { phone: raw.phone.trim().slice(0, CONTRACTOR_LIMITS.fieldMax) }
        : {}),
      ...(typeof raw.notes === 'string' && raw.notes.trim()
        ? { notes: raw.notes.trim().slice(0, CONTRACTOR_LIMITS.notesMax) }
        : {}),
      isActive: raw.isActive !== false,
      reminders: normalizeContractorReminders(raw.reminders),
      ...(typeof raw.createdAt === 'string' && raw.createdAt ? { createdAt: raw.createdAt } : {}),
      ...(typeof raw.updatedAt === 'string' && raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
    };

    byKey.set(key, contractor);
    byId.set(contractor.id, contractor);
    normalizedList.push(contractor);
    return contractor;
  };

  for (const existing of appState.contractors) {
    if (!existing || typeof existing !== 'object' || typeof existing.name !== 'string') {
      changed = true;
      continue;
    }
    const key = normalizeContractorUniqueKey(existing.name);
    if (!key || byKey.has(key)) {
      changed = true;
      continue;
    }
    const clean = registerContractor(existing);
    if (
      clean &&
      (clean.name !== existing.name ||
        clean.isActive !== existing.isActive ||
        JSON.stringify(clean.categoryIds) !== JSON.stringify(existing.categoryIds) ||
        JSON.stringify(clean.reminders) !== JSON.stringify(existing.reminders))
    ) {
      changed = true;
    }
  }

  appState.contractors = normalizedList;

  const ensureContractorByName = (
    rawName: string
  ): { contractor: Contractor; created: boolean } | null => {
    const cleanName = normalizeClientDisplayName(rawName).slice(0, CONTRACTOR_LIMITS.nameMax);
    if (!cleanName) return null;
    const key = normalizeContractorUniqueKey(cleanName);
    const existing = byKey.get(key);
    if (existing) {
      return { contractor: existing, created: false };
    }
    if (appState.contractors!.length >= CONTRACTOR_LIMITS.maxContractors) {
      return null;
    }
    const nowIso = new Date().toISOString();
    const randomUuid =
      typeof globalThis !== 'undefined' &&
      globalThis.crypto &&
      typeof globalThis.crypto.randomUUID === 'function'
        ? globalThis.crypto.randomUUID().slice(0, 12)
        : Math.random().toString(36).slice(2, 14);
    const created = registerContractor({
      id: `ctr-${randomUuid}`,
      name: cleanName,
      categoryIds: [SYSTEM_CONTRACTOR_CATEGORY_ID],
      isActive: true,
      reminders: createDefaultContractorReminders(),
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    if (!created) return null;
    return { contractor: created, created: true };
  };

  const migrateProjectRecords = (proj: Record<string, any>, isTrash: boolean) => {
    if (!proj || typeof proj !== 'object') return;

    for (const c of Array.isArray(proj.costs) ? proj.costs : []) {
      if (!c || typeof c !== 'object') continue;
      if (typeof c.contractorId === 'string' && c.contractorId.trim()) {
        const found = byId.get(c.contractorId.trim());
        if (found) {
          if (c.contractorName !== found.name) {
            c.contractorName = found.name;
            changed = true;
          }
          continue;
        }
      }
      const rawName = typeof c.contractorName === 'string' ? c.contractorName.trim() : '';
      if (!rawName) continue;
      const ensured = ensureContractorByName(rawName);
      if (!ensured) continue;
      if (ensured.created) createdFromCosts += 1;
      c.contractorId = ensured.contractor.id;
      c.contractorName = ensured.contractor.name;
      if (isTrash) linkedTrash += 1;
      else linkedCosts += 1;
      changed = true;
    }

    for (const q of Array.isArray(proj.quotations) ? proj.quotations : []) {
      if (!q || typeof q !== 'object' || q.type !== 'koszt') continue;
      if (typeof q.contractorId === 'string' && q.contractorId.trim()) {
        const found = byId.get(q.contractorId.trim());
        if (found) {
          if (q.companyName !== found.name) {
            q.companyName = found.name;
            changed = true;
          }
          continue;
        }
      }
      const rawName = typeof q.companyName === 'string' ? q.companyName.trim() : '';
      if (!rawName) continue;
      const ensured = ensureContractorByName(rawName);
      if (!ensured) continue;
      if (ensured.created) createdFromQuotations += 1;
      q.contractorId = ensured.contractor.id;
      q.companyName = ensured.contractor.name;
      if (isTrash) linkedTrash += 1;
      else linkedQuotations += 1;
      changed = true;
    }
  };

  for (const p of Array.isArray(appState.projects) ? appState.projects : []) {
    migrateProjectRecords(p, false);
  }
  for (const entry of Array.isArray(appState.trash) ? appState.trash : []) {
    if (entry?.type === 'project') {
      migrateProjectRecords(entry?.payload?.project, true);
    }
  }

  return {
    changed,
    createdFromCosts,
    createdFromQuotations,
    linkedCosts,
    linkedQuotations,
    linkedTrash,
    totalContractors: appState.contractors.length,
  };
}

export interface ContractorListSummaryItem extends Contractor {
  ordersCount: number;
  openOrdersCount: number;
  overdueOrdersCount: number;
  dueThisWeekOrdersCount: number;
  nearestDeliveryDueDate: string | null;
  hasOverdueOrders: boolean;
  totalNet: number | null;
  totalGross: number | null;
  hasFinancialAccess: boolean;
  projectIds?: string[];
  companyIds?: string[];
  hasUnassignedCompanyOrder?: boolean;
}

export interface ContractorSentReminderItem {
  key: string;
  contractorId: string;
  projectId: string;
  projectKey: string;
  projectName: string;
  costId: string;
  orderTitle: string;
  kind: 'upcoming' | 'overdue' | 'manual';
  daysOffset: number;
  targetDate: string;
  recipientEmail: string;
  sentAt: string;
}

export interface ContractorOrderView {
  costId: string;
  projectId: string;
  projectKey: string;
  projectName: string;
  projectShortName?: string;
  companyId?: string;
  companyName?: string;
  title: string;
  category: CostCategory;
  typeId?: string;
  subtypeId?: string;
  typeLabel?: string;
  subtypeLabel?: string;
  orderStatus?: ContractorOrderStatus;
  orderedAt?: string;
  deliveryDueDate?: string;
  deliveredAt?: string;
  paidAt?: string;
  remindersMuted?: boolean;
  daysToDeadline: number | null;
  date: string;
  dueDate?: string;
  status: CostItem['status'];
  isPaid?: boolean;
  amountNet?: number;
  amountGross?: number;
  vatRate?: number;
  invoiceNumber?: string;
  notes?: string;
  hasFinanceView: boolean;
  canEditOrder: boolean;
  projectRevision: number;
}

export function hasContractorOrderScheduleDate(
  order: Pick<
    ContractorOrderView,
    'orderedAt' | 'deliveryDueDate' | 'deliveredAt' | 'paidAt' | 'dueDate'
  >
): boolean {
  return (
    isValidIsoCalendarDate(order.orderedAt) ||
    isValidIsoCalendarDate(order.deliveryDueDate) ||
    isValidIsoCalendarDate(order.deliveredAt) ||
    isValidIsoCalendarDate(order.paidAt) ||
    isValidIsoCalendarDate(order.dueDate)
  );
}

export interface ContractorOrdersFeedItem extends ContractorOrderView {
  contractorId: string;
  contractorName: string;
  contractorCategoryIds: string[];
  contractorIsActive: boolean;
  contractorEmail?: string;
}

export interface ContractorTenderOfferView {
  tenderId: string;
  tenderName: string;
  status: string;
  resolutionDate?: string;
  priceBasis?: string;
  scopeName: string;
  amount: number;
  basis?: string;
  source: 'scopeQuote' | 'component';
  wonByUs: boolean;
  scopeQuoteId?: string;
  offerId?: string;
  componentId?: string;
}

export interface CsvContractorPreviewRow {
  rowNumber: number;
  name: string;
  categoryIds: string[];
  categoryLabels: string[];
  nip?: string;
  address?: string;
  contactPerson?: string;
  email?: string;
  phone?: string;
  notes?: string;
  error?: string;
}

export interface ParseContractorsCsvResult {
  delimiter: ';' | ',';
  rows: CsvContractorPreviewRow[];
  validPayloads: Array<{
    name: string;
    categoryIds: string[];
    nip?: string;
    address?: string;
    contactPerson?: string;
    email?: string;
    phone?: string;
    notes?: string;
    isActive: true;
  }>;
  errors: Array<{ rowNumber: number; message: string }>;
}

function parseDateUtcMs(iso: unknown): number | null {
  if (!isValidIsoCalendarDate(iso)) return null;
  const [y, m, d] = iso.trim().split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function addDaysIsoUtc(baseIso: string, deltaDays: number): string {
  const baseMs = parseDateUtcMs(baseIso);
  if (baseMs === null) return baseIso;
  const dt = new Date(baseMs + deltaDays * MS_PER_DAY);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function isContractorOrderOpen(orderStatus?: ContractorOrderStatus): boolean {
  return orderStatus !== 'delivered' && orderStatus !== 'accepted';
}

export type ContractorOrderDeadlineBucket =
  | 'closed'
  | 'overdue'
  | 'due_this_week'
  | 'later'
  | 'no_date';

export type ContractorOrderFilterValue = 'all' | 'open' | 'overdue' | 'due_this_week';

/**
 * Wspólna klasyfikacja terminu zamówienia kontrahenta (używana zarówno do liczników
 * na kaflach po stronie serwera, jak i do filtrowania w interfejsie).
 * Zakres „w tym tygodniu”: otwarte zamówienia z terminem od dziś do dziś + 7 dni włącznie.
 */
export function getContractorOrderDeadlineBucket(
  orderStatus: ContractorOrderStatus | undefined,
  deliveryDueDate: unknown,
  todayIso: string = getTodayIso()
): ContractorOrderDeadlineBucket {
  if (!isContractorOrderOpen(orderStatus)) return 'closed';
  if (!isValidIsoCalendarDate(deliveryDueDate)) return 'no_date';
  const due = deliveryDueDate.trim();
  if (due < todayIso) return 'overdue';
  const weekEndIso = addDaysIsoUtc(todayIso, 7);
  if (due <= weekEndIso) return 'due_this_week';
  return 'later';
}

export function isContractorOrderOverdue(
  orderStatus: ContractorOrderStatus | undefined,
  deliveryDueDate: unknown,
  todayIso: string = getTodayIso()
): boolean {
  return getContractorOrderDeadlineBucket(orderStatus, deliveryDueDate, todayIso) === 'overdue';
}

export function isContractorOrderDueThisWeek(
  orderStatus: ContractorOrderStatus | undefined,
  deliveryDueDate: unknown,
  todayIso: string = getTodayIso()
): boolean {
  return (
    getContractorOrderDeadlineBucket(orderStatus, deliveryDueDate, todayIso) === 'due_this_week'
  );
}

export function matchesContractorOrderFilter(
  orderStatus: ContractorOrderStatus | undefined,
  deliveryDueDate: unknown,
  filter: ContractorOrderFilterValue,
  todayIso: string = getTodayIso()
): boolean {
  if (filter === 'all') return true;
  if (filter === 'open') return isContractorOrderOpen(orderStatus);
  return getContractorOrderDeadlineBucket(orderStatus, deliveryDueDate, todayIso) === filter;
}

export function matchesContractorSummaryFilter(
  contractor: Pick<
    ContractorListSummaryItem,
    'openOrdersCount' | 'overdueOrdersCount' | 'hasOverdueOrders' | 'dueThisWeekOrdersCount'
  >,
  filter: ContractorOrderFilterValue
): boolean {
  if (filter === 'all') return true;
  if (filter === 'open') return (contractor.openOrdersCount || 0) > 0;
  if (filter === 'overdue') {
    return Boolean(contractor.hasOverdueOrders) || (contractor.overdueOrdersCount || 0) > 0;
  }
  return (contractor.dueThisWeekOrdersCount || 0) > 0;
}

export function buildContractorSummaryList(
  appState: {
    contractors?: Contractor[];
    projects?: Project[];
    trash?: any[];
    tenders?: Tender[];
  },
  user: ContractorAccessUser,
  permConfig?: PermissionCheckContext,
  todayIso: string = getTodayIso()
): ContractorListSummaryItem[] {
  const accessibleContractors = filterContractorsForUser(
    appState.contractors,
    user,
    appState,
    permConfig
  );
  if (accessibleContractors.length === 0) return [];

  const accessibleProjects = (Array.isArray(appState.projects) ? appState.projects : []).filter(
    (p) => p && canUserAccessProject(user, p, permConfig)
  );
  const hasGlobalFinance = Boolean(user && can(user, 'finance.view', undefined, permConfig));

  return accessibleContractors.map((contractor) => {
    let ordersCount = 0;
    let openOrdersCount = 0;
    let overdueOrdersCount = 0;
    let dueThisWeekOrdersCount = 0;
    let nearestDeliveryDueDate: string | null = null;
    const visibleFinanceCosts: CostItem[] = [];
    let sawFinanceViewOnOrderProject = false;
    const projectIdsSet = new Set<string>();
    const companyIdsSet = new Set<string>();
    let hasUnassignedCompanyOrder = false;

    for (const proj of accessibleProjects) {
      const matchingCosts = (Array.isArray(proj.costs) ? proj.costs : []).filter(
        (c) => c && c.contractorId === contractor.id
      );
      if (matchingCosts.length === 0) continue;
      projectIdsSet.add(proj.id);
      if (proj.companyId) {
        companyIdsSet.add(proj.companyId);
      } else {
        hasUnassignedCompanyOrder = true;
      }
      ordersCount += matchingCosts.length;
      for (const c of matchingCosts) {
        const bucket = getContractorOrderDeadlineBucket(c.orderStatus, c.deliveryDueDate, todayIso);
        if (bucket !== 'closed') {
          openOrdersCount += 1;
          if (bucket !== 'no_date') {
            const due = c.deliveryDueDate!.trim();
            if (nearestDeliveryDueDate === null || due < nearestDeliveryDueDate) {
              nearestDeliveryDueDate = due;
            }
            if (bucket === 'overdue') {
              overdueOrdersCount += 1;
            } else if (bucket === 'due_this_week') {
              dueThisWeekOrdersCount += 1;
            }
          }
        }
      }
      if (canUserViewProjectFinance(user, proj, permConfig)) {
        sawFinanceViewOnOrderProject = true;
        visibleFinanceCosts.push(...matchingCosts);
      }
    }

    const hasFinancialAccess = hasGlobalFinance || sawFinanceViewOnOrderProject;
    const sums = sumProjectCostItems(visibleFinanceCosts);

    return {
      ...contractor,
      ordersCount,
      openOrdersCount,
      overdueOrdersCount,
      dueThisWeekOrdersCount,
      nearestDeliveryDueDate,
      hasOverdueOrders: overdueOrdersCount > 0,
      totalNet: hasFinancialAccess ? sums.totalNet : null,
      totalGross: hasFinancialAccess ? sums.totalGross : null,
      hasFinancialAccess,
      projectIds: Array.from(projectIdsSet),
      companyIds: Array.from(companyIdsSet),
      hasUnassignedCompanyOrder,
    };
  });
}

export function buildContractorDetailWithOrders(
  appState: {
    projects?: Project[];
    tenders?: Tender[];
    companies?: Company[];
    variables?: { projectTypes?: ProjectTypeOption[] };
    contractorReminderState?: { sentRecords?: Array<Record<string, any>> };
  },
  contractor: Contractor,
  user: ContractorAccessUser,
  permConfig?: PermissionCheckContext,
  todayIso: string = getTodayIso()
): {
  contractor: Contractor;
  orders: ContractorOrderView[];
  sentReminders: ContractorSentReminderItem[];
  tenderOffers: ContractorTenderOfferView[];
  tenderOffersCount: number;
  summary: {
    ordersCount: number;
    openOrdersCount: number;
    overdueOrdersCount: number;
    dueThisWeekOrdersCount: number;
    totalNet: number | null;
    totalGross: number | null;
    hasFinancialAccess: boolean;
    tenderOffersCount: number;
  };
} {
  const accessibleProjects = (Array.isArray(appState.projects) ? appState.projects : []).filter(
    (p) => p && canUserAccessProject(user, p, permConfig)
  );
  const projectById = new Map<string, Project>();
  for (const p of accessibleProjects) {
    if (p && p.id) projectById.set(p.id, p);
  }
  const companyMap = new Map<string, Company>();
  for (const comp of Array.isArray(appState.companies) ? appState.companies : []) {
    if (comp && comp.id) companyMap.set(comp.id, comp);
  }
  const projectTypes = appState.variables?.projectTypes;
  const todayUtcMs = parseDateUtcMs(todayIso);
  const hasGlobalFinance = Boolean(user && can(user, 'finance.view', undefined, permConfig));

  const orders: ContractorOrderView[] = [];
  const visibleFinanceCosts: CostItem[] = [];
  let sawFinanceView = false;
  let openOrdersCount = 0;
  let overdueOrdersCount = 0;
  let dueThisWeekOrdersCount = 0;

  for (const proj of accessibleProjects) {
    const matchingCosts = (Array.isArray(proj.costs) ? proj.costs : []).filter(
      (c) => c && c.contractorId === contractor.id
    );
    if (matchingCosts.length === 0) continue;

    const projectFinanceView = canUserViewProjectFinance(user, proj, permConfig);
    const projectCanEditOrder = Boolean(
      user &&
        (can(user, 'finance.edit', proj, permConfig) ||
          can(user, 'contractors.edit', { type: 'contractor', companyId: proj.companyId }, permConfig) ||
          can(user, 'contractors.edit', undefined, permConfig))
    );
    if (projectFinanceView) {
      sawFinanceView = true;
    }
    const comp = proj.companyId ? companyMap.get(proj.companyId) : undefined;

    for (const c of matchingCosts) {
      if (projectFinanceView) {
        visibleFinanceCosts.push(c);
      }
      const bucket = getContractorOrderDeadlineBucket(c.orderStatus, c.deliveryDueDate, todayIso);
      if (bucket !== 'closed') {
        openOrdersCount += 1;
        if (bucket === 'overdue') {
          overdueOrdersCount += 1;
        } else if (bucket === 'due_this_week') {
          dueThisWeekOrdersCount += 1;
        }
      }
      const meta = resolveProjectTypeAndSubtype(c.typeId, c.subtypeId, projectTypes);
      const dueMs = parseDateUtcMs(c.deliveryDueDate);
      const daysToDeadline =
        dueMs !== null && todayUtcMs !== null ? Math.round((dueMs - todayUtcMs) / MS_PER_DAY) : null;

      orders.push({
        costId: c.id,
        projectId: proj.id,
        projectKey: proj.key || '',
        projectName: getProjectDisplayName(proj) || proj.name || '',
        ...(proj.shortName ? { projectShortName: proj.shortName } : {}),
        ...(proj.companyId ? { companyId: proj.companyId } : {}),
        ...(comp?.name ? { companyName: comp.name } : {}),
        title: c.title,
        category: c.category,
        ...(c.typeId ? { typeId: c.typeId } : {}),
        ...(c.subtypeId ? { subtypeId: c.subtypeId } : {}),
        ...(meta.type?.label ? { typeLabel: meta.type.label } : {}),
        ...(meta.subtype?.label ? { subtypeLabel: meta.subtype.label } : {}),
        ...(c.orderStatus ? { orderStatus: c.orderStatus } : {}),
        ...(c.orderedAt ? { orderedAt: c.orderedAt } : {}),
        ...(c.deliveryDueDate ? { deliveryDueDate: c.deliveryDueDate } : {}),
        ...(c.deliveredAt ? { deliveredAt: c.deliveredAt } : {}),
        ...(isValidIsoCalendarDate(c.paidAt) ? { paidAt: c.paidAt.trim() } : {}),
        ...(c.remindersMuted ? { remindersMuted: true } : {}),
        daysToDeadline,
        date: c.date,
        ...(c.dueDate ? { dueDate: c.dueDate } : {}),
        status: c.status,
        ...(c.isPaid !== undefined ? { isPaid: c.isPaid } : {}),
        ...(c.notes ? { notes: c.notes } : {}),
        ...(projectFinanceView
          ? {
              amountNet: c.amountNet,
              amountGross: c.amountGross,
              ...(c.vatRate !== undefined ? { vatRate: c.vatRate } : {}),
              ...(c.invoiceNumber ? { invoiceNumber: c.invoiceNumber } : {}),
            }
          : {}),
        hasFinanceView: projectFinanceView,
        canEditOrder: projectCanEditOrder,
        projectRevision: proj.revision !== undefined ? proj.revision : 1,
      });
    }
  }

  orders.sort((a, b) => {
    const aDue = a.deliveryDueDate || '9999-12-31';
    const bDue = b.deliveryDueDate || '9999-12-31';
    if (aDue !== bDue) return aDue.localeCompare(bDue);
    return a.title.localeCompare(b.title, 'pl', { sensitivity: 'base' });
  });

  const rawSentRecords = Array.isArray(appState.contractorReminderState?.sentRecords)
    ? appState.contractorReminderState!.sentRecords!
    : [];
  const sentReminders: ContractorSentReminderItem[] = rawSentRecords
    .filter(
      (r) =>
        r &&
        typeof r === 'object' &&
        r.contractorId === contractor.id &&
        typeof r.sentAt === 'string' &&
        projectById.has(String(r.projectId || ''))
    )
    .map((r) => {
      const proj = projectById.get(String(r.projectId))!;
      const matchedCost = (Array.isArray(proj.costs) ? proj.costs : []).find(
        (c) => c && c.id === r.costId
      );
      return {
        key: String(r.key || `${r.contractorId}-${r.costId}-${r.sentAt}`),
        contractorId: contractor.id,
        projectId: proj.id,
        projectKey: proj.key || '',
        projectName: proj.shortName || getProjectDisplayName(proj) || proj.name || '',
        costId: String(r.costId || ''),
        orderTitle: matchedCost?.title || '(Zlecenie)',
        kind:
          r.kind === 'overdue'
            ? ('overdue' as const)
            : r.kind === 'manual'
              ? ('manual' as const)
              : ('upcoming' as const),
        daysOffset: typeof r.daysOffset === 'number' ? r.daysOffset : 0,
        targetDate: typeof r.targetDate === 'string' ? r.targetDate : '',
        recipientEmail: typeof r.recipientEmail === 'string' ? r.recipientEmail : '',
        sentAt: String(r.sentAt),
      };
    })
    .sort((a, b) => b.sentAt.localeCompare(a.sentAt));

  const tenderOffers: ContractorTenderOfferView[] = [];
  let tenderOffersCount = 0;

  const hasGlobalContractorsView = Boolean(
    user && can(user, 'contractors.view', undefined, permConfig)
  );
  for (const t of Array.isArray(appState.tenders) ? appState.tenders : []) {
    if (!t || typeof t !== 'object') continue;
    const bidders = Array.isArray(t.bidders) ? t.bidders : [];
    const wonByUs = Boolean(
      t.status === 'resolved' &&
        t.winnerBidderId &&
        bidders.some((b) => b && b.id === t.winnerBidderId && b.isOurs === true)
    );
    const canViewTender = Boolean(user && can(user, 'tenders.view', { type: 'tender', tender: t }, permConfig));
    const shouldCountOffer = canViewTender || hasGlobalContractorsView;
    const matchedOfferKeys = new Set<string>();

    for (const sq of Array.isArray(t.scopeQuotes) ? t.scopeQuotes : []) {
      if (!sq || typeof sq.selectedOfferId !== 'string' || !sq.selectedOfferId || !Array.isArray(sq.offers)) {
        continue;
      }
      const selectedOffer = sq.offers.find((o) => o && o.id === sq.selectedOfferId);
      if (!selectedOffer || selectedOffer.contractorId !== contractor.id) {
        continue;
      }
      matchedOfferKeys.add(`${sq.id}::${selectedOffer.id}`);
      if (shouldCountOffer) {
        tenderOffersCount += 1;
      }
      if (canViewTender) {
        tenderOffers.push({
          tenderId: t.id,
          tenderName: t.name || '',
          status: t.status,
          ...(t.resolutionDate ? { resolutionDate: t.resolutionDate } : {}),
          ...(t.priceBasis ? { priceBasis: t.priceBasis } : {}),
          scopeName: sq.name || '',
          amount: typeof selectedOffer.amount === 'number' ? selectedOffer.amount : 0,
          ...(selectedOffer.basis ? { basis: selectedOffer.basis } : {}),
          source: 'scopeQuote',
          wonByUs,
          scopeQuoteId: sq.id,
          offerId: selectedOffer.id,
        });
      }
    }

    for (const b of bidders) {
      if (!b || !Array.isArray(b.components)) continue;
      for (const comp of b.components) {
        if (!comp || comp.contractorId !== contractor.id) continue;
        if (
          comp.sourceScopeQuoteId &&
          comp.sourceOfferId &&
          matchedOfferKeys.has(`${comp.sourceScopeQuoteId}::${comp.sourceOfferId}`)
        ) {
          continue;
        }
        if (shouldCountOffer) {
          tenderOffersCount += 1;
        }
        if (canViewTender) {
          tenderOffers.push({
            tenderId: t.id,
            tenderName: t.name || '',
            status: t.status,
            ...(t.resolutionDate ? { resolutionDate: t.resolutionDate } : {}),
            ...(t.priceBasis ? { priceBasis: t.priceBasis } : {}),
            scopeName: comp.name || '',
            amount: typeof comp.amount === 'number' ? comp.amount : 0,
            ...(t.priceBasis ? { basis: t.priceBasis } : {}),
            source: 'component',
            wonByUs,
            ...(comp.sourceScopeQuoteId ? { scopeQuoteId: comp.sourceScopeQuoteId } : {}),
            ...(comp.sourceOfferId ? { offerId: comp.sourceOfferId } : {}),
            componentId: comp.id,
          });
        }
      }
    }
  }

  tenderOffers.sort((a, b) => {
    const resCmp = (b.resolutionDate || '').localeCompare(a.resolutionDate || '');
    if (resCmp !== 0) return resCmp;
    const nameCmp = a.tenderName.localeCompare(b.tenderName, 'pl', { sensitivity: 'base' });
    if (nameCmp !== 0) return nameCmp;
    return a.scopeName.localeCompare(b.scopeName, 'pl', { sensitivity: 'base' });
  });

  const hasFinancialAccess = hasGlobalFinance || sawFinanceView;
  const sums = sumProjectCostItems(visibleFinanceCosts);

  return {
    contractor,
    orders,
    sentReminders,
    tenderOffers,
    tenderOffersCount,
    summary: {
      ordersCount: orders.length,
      openOrdersCount,
      overdueOrdersCount,
      dueThisWeekOrdersCount,
      totalNet: hasFinancialAccess ? sums.totalNet : null,
      totalGross: hasFinancialAccess ? sums.totalGross : null,
      hasFinancialAccess,
      tenderOffersCount,
    },
  };
}

export function buildContractorOrdersFeed(
  appState: {
    contractors?: Contractor[];
    projects?: Project[];
    trash?: any[];
    tenders?: Tender[];
    companies?: Company[];
    variables?: { projectTypes?: ProjectTypeOption[] };
  },
  user: ContractorAccessUser,
  permConfig?: PermissionCheckContext,
  todayIso: string = getTodayIso()
): {
  orders: ContractorOrdersFeedItem[];
  summary: {
    openOrdersCount: number;
    overdueOrdersCount: number;
    dueThisWeekOrdersCount: number;
  };
} {
  const accessibleContractors = filterContractorsForUser(
    appState.contractors,
    user,
    appState,
    permConfig
  );
  if (accessibleContractors.length === 0) {
    return {
      orders: [],
      summary: { openOrdersCount: 0, overdueOrdersCount: 0, dueThisWeekOrdersCount: 0 },
    };
  }

  const contractorMap = new Map<string, Contractor>();
  for (const ctr of accessibleContractors) {
    contractorMap.set(ctr.id, ctr);
  }

  const accessibleProjects = (Array.isArray(appState.projects) ? appState.projects : []).filter(
    (p) => p && canUserAccessProject(user, p, permConfig)
  );
  const companyMap = new Map<string, Company>();
  for (const comp of Array.isArray(appState.companies) ? appState.companies : []) {
    if (comp && comp.id) companyMap.set(comp.id, comp);
  }
  const projectTypes = appState.variables?.projectTypes;
  const todayUtcMs = parseDateUtcMs(todayIso);

  const orders: ContractorOrdersFeedItem[] = [];
  let openOrdersCount = 0;
  let overdueOrdersCount = 0;
  let dueThisWeekOrdersCount = 0;

  for (const proj of accessibleProjects) {
    const costs = Array.isArray(proj.costs) ? proj.costs : [];
    if (costs.length === 0) continue;

    const projectFinanceView = canUserViewProjectFinance(user, proj, permConfig);
    const projectCanEditOrder = Boolean(
      user &&
        (can(user, 'finance.edit', proj, permConfig) ||
          can(user, 'contractors.edit', { type: 'contractor', companyId: proj.companyId }, permConfig) ||
          can(user, 'contractors.edit', undefined, permConfig))
    );
    const comp = proj.companyId ? companyMap.get(proj.companyId) : undefined;

    for (const c of costs) {
      if (!c || !c.contractorId) continue;
      const ctr = contractorMap.get(c.contractorId);
      if (!ctr) continue;

      const bucket = getContractorOrderDeadlineBucket(c.orderStatus, c.deliveryDueDate, todayIso);
      if (bucket !== 'closed') {
        openOrdersCount += 1;
        if (bucket === 'overdue') {
          overdueOrdersCount += 1;
        } else if (bucket === 'due_this_week') {
          dueThisWeekOrdersCount += 1;
        }
      }

      const meta = resolveProjectTypeAndSubtype(c.typeId, c.subtypeId, projectTypes);
      const dueMs = parseDateUtcMs(c.deliveryDueDate);
      const daysToDeadline =
        dueMs !== null && todayUtcMs !== null ? Math.round((dueMs - todayUtcMs) / MS_PER_DAY) : null;

      orders.push({
        contractorId: ctr.id,
        contractorName: ctr.name,
        contractorCategoryIds: Array.isArray(ctr.categoryIds) ? ctr.categoryIds : [SYSTEM_CONTRACTOR_CATEGORY_ID],
        contractorIsActive: ctr.isActive !== false,
        ...(ctr.email ? { contractorEmail: ctr.email } : {}),
        costId: c.id,
        projectId: proj.id,
        projectKey: proj.key || '',
        projectName: getProjectDisplayName(proj) || proj.name || '',
        ...(proj.shortName ? { projectShortName: proj.shortName } : {}),
        ...(proj.companyId ? { companyId: proj.companyId } : {}),
        ...(comp?.name ? { companyName: comp.name } : {}),
        title: c.title,
        category: c.category,
        ...(c.typeId ? { typeId: c.typeId } : {}),
        ...(c.subtypeId ? { subtypeId: c.subtypeId } : {}),
        ...(meta.type?.label ? { typeLabel: meta.type.label } : {}),
        ...(meta.subtype?.label ? { subtypeLabel: meta.subtype.label } : {}),
        ...(c.orderStatus ? { orderStatus: c.orderStatus } : {}),
        ...(c.orderedAt ? { orderedAt: c.orderedAt } : {}),
        ...(c.deliveryDueDate ? { deliveryDueDate: c.deliveryDueDate } : {}),
        ...(c.deliveredAt ? { deliveredAt: c.deliveredAt } : {}),
        ...(c.remindersMuted ? { remindersMuted: true } : {}),
        daysToDeadline,
        date: c.date,
        ...(c.dueDate ? { dueDate: c.dueDate } : {}),
        status: c.status,
        ...(c.isPaid !== undefined ? { isPaid: c.isPaid } : {}),
        ...(c.notes ? { notes: c.notes } : {}),
        ...(projectFinanceView
          ? {
              amountNet: c.amountNet,
              amountGross: c.amountGross,
              ...(c.vatRate !== undefined ? { vatRate: c.vatRate } : {}),
              ...(c.invoiceNumber ? { invoiceNumber: c.invoiceNumber } : {}),
            }
          : {}),
        hasFinanceView: projectFinanceView,
        canEditOrder: projectCanEditOrder,
        projectRevision: proj.revision !== undefined ? proj.revision : 1,
      });
    }
  }

  orders.sort((a, b) => {
    const aDue = a.deliveryDueDate || '9999-12-31';
    const bDue = b.deliveryDueDate || '9999-12-31';
    if (aDue !== bDue) return aDue.localeCompare(bDue);
    const cCmp = a.contractorName.localeCompare(b.contractorName, 'pl', { sensitivity: 'base' });
    if (cCmp !== 0) return cCmp;
    return a.title.localeCompare(b.title, 'pl', { sensitivity: 'base' });
  });

  return {
    orders,
    summary: {
      openOrdersCount,
      overdueOrdersCount,
      dueThisWeekOrdersCount,
    },
  };
}

function splitContractorCsvLines(text: string, delimiter: ';' | ','): string[][] {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(current);
      current = '';
    } else if (ch === '\r') {
      if (clean[i + 1] === '\n') i += 1;
      row.push(current);
      rows.push(row);
      row = [];
      current = '';
    } else if (ch === '\n') {
      row.push(current);
      rows.push(row);
      row = [];
      current = '';
    } else {
      current += ch;
    }
  }

  if (current.length > 0 || row.length > 0) {
    row.push(current);
    rows.push(row);
  }

  return rows.filter((r) => r.some((cell) => cell.trim() !== ''));
}

function mapContractorCsvHeader(
  header: string
): 'name' | 'categories' | 'nip' | 'address' | 'contactPerson' | 'email' | 'phone' | 'notes' | null {
  const norm = normalizeClientSearchText(header).replace(/[:*]/g, '').trim();
  if (norm === 'nazwa' || norm === 'name' || norm === 'kontrahent' || norm === 'podwykonawca' || norm === 'firma') {
    return 'name';
  }
  if (norm === 'kategoria' || norm === 'kategorie' || norm === 'kategorie uslug' || norm === 'category' || norm === 'categories' || norm === 'categoryids') {
    return 'categories';
  }
  if (norm === 'nip' || norm === 'nr nip') {
    return 'nip';
  }
  if (norm === 'adres' || norm === 'address' || norm === 'siedziba') {
    return 'address';
  }
  if (norm === 'osoba kontaktowa' || norm === 'osoba' || norm === 'kontakt' || norm === 'contactperson' || norm === 'contact_person') {
    return 'contactPerson';
  }
  if (norm === 'email' || norm === 'e-mail' || norm === 'mail' || norm === 'adres e-mail' || norm === 'adres email') {
    return 'email';
  }
  if (norm === 'telefon' || norm === 'tel' || norm === 'phone' || norm === 'nr telefonu') {
    return 'phone';
  }
  if (norm === 'uwagi' || norm === 'notatki' || norm === 'notes' || norm === 'opis') {
    return 'notes';
  }
  return null;
}

export function parseContractorsCsv(
  csvText: string,
  existingContractors: Contractor[],
  contractorCategories?: ContractorCategoryOption[] | null
): ParseContractorsCsvResult {
  const firstLine = String(csvText || '').replace(/^\uFEFF/, '').split(/\r?\n/)[0] || '';
  const semiCount = (firstLine.match(/;/g) || []).length;
  const commaCount = (firstLine.match(/,/g) || []).length;
  const delimiter: ';' | ',' = semiCount >= commaCount ? ';' : ',';

  const matrix = splitContractorCsvLines(csvText, delimiter);
  if (matrix.length === 0) {
    return {
      delimiter,
      rows: [],
      validPayloads: [],
      errors: [{ rowNumber: 1, message: 'Plik CSV jest pusty.' }],
    };
  }

  const rawHeaders = matrix[0];
  const mappedHeaders = rawHeaders.map(mapContractorCsvHeader);
  const nameColIdx = mappedHeaders.indexOf('name');
  if (nameColIdx === -1) {
    return {
      delimiter,
      rows: [],
      validPayloads: [],
      errors: [{ rowNumber: 1, message: 'Brak wymaganej kolumny „nazwa” w nagłówku pliku CSV.' }],
    };
  }

  const categories = normalizeContractorCategories(contractorCategories);
  const categoryLookup = new Map<string, ContractorCategoryOption>();
  for (const cat of categories) {
    categoryLookup.set(cat.id.toLowerCase(), cat);
    categoryLookup.set(normalizeClientSearchText(cat.label), cat);
  }
  const categoryById = new Map(categories.map((c) => [c.id, c]));

  const existingKeys = new Set(existingContractors.map((c) => normalizeContractorUniqueKey(c.name)));
  const fileSeenKeys = new Map<string, number>();
  const rows: CsvContractorPreviewRow[] = [];
  const validPayloads: ParseContractorsCsvResult['validPayloads'] = [];
  const errors: Array<{ rowNumber: number; message: string }> = [];

  for (let i = 1; i < matrix.length; i += 1) {
    const rawRow = matrix[i];
    const rowNumber = i + 1;
    const rawFields: Record<string, string> = {};
    for (let c = 0; c < mappedHeaders.length; c += 1) {
      const targetField = mappedHeaders[c];
      if (targetField && rawRow[c] !== undefined) {
        rawFields[targetField] = rawRow[c].trim();
      }
    }

    const cleanName = normalizeClientDisplayName(rawFields.name || '');
    let rowError: string | undefined;

    const resolvedCatIds: string[] = [];
    const rawCatText = rawFields.categories || '';
    if (rawCatText) {
      const parts = rawCatText
        .split(/[|,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      for (const part of parts) {
        const match =
          categoryLookup.get(part.toLowerCase()) ||
          categoryLookup.get(normalizeClientSearchText(part));
        if (!match) {
          rowError = `Nieznana kategoria usług „${part}”.`;
          break;
        }
        if (!resolvedCatIds.includes(match.id)) {
          resolvedCatIds.push(match.id);
        }
      }
    }
    const finalCategoryIds =
      resolvedCatIds.length > 0 ? resolvedCatIds : [SYSTEM_CONTRACTOR_CATEGORY_ID];
    const finalCategoryLabels = finalCategoryIds.map(
      (id) => categoryById.get(id)?.label || id
    );

    if (!rowError && !cleanName) {
      rowError = 'Brak nazwy kontrahenta.';
    } else if (!rowError && cleanName.length > CONTRACTOR_LIMITS.nameMax) {
      rowError = `Nazwa przekracza ${CONTRACTOR_LIMITS.nameMax} znaków.`;
    } else if (!rowError && rawFields.nip && rawFields.nip.length > CONTRACTOR_LIMITS.nipMax) {
      rowError = `NIP przekracza ${CONTRACTOR_LIMITS.nipMax} znaków.`;
    } else if (!rowError) {
      for (const f of ['address', 'contactPerson', 'email', 'phone'] as const) {
        if (rawFields[f] && rawFields[f].length > CONTRACTOR_LIMITS.fieldMax) {
          rowError = `Pole „${f}” przekracza ${CONTRACTOR_LIMITS.fieldMax} znaków.`;
          break;
        }
      }
    }

    if (!rowError && rawFields.email && !isValidEmail(rawFields.email)) {
      rowError = `Nieprawidłowy adres e-mail „${rawFields.email}”.`;
    }
    if (!rowError && rawFields.notes && rawFields.notes.length > CONTRACTOR_LIMITS.notesMax) {
      rowError = `Uwagi przekraczają ${CONTRACTOR_LIMITS.notesMax} znaków.`;
    }

    if (!rowError) {
      const uniqueKey = normalizeContractorUniqueKey(cleanName);
      if (existingKeys.has(uniqueKey)) {
        rowError = `Kontrahent „${cleanName}” już istnieje w bazie.`;
      } else if (fileSeenKeys.has(uniqueKey)) {
        rowError = `Duplikat w pliku CSV (wiersz ${fileSeenKeys.get(uniqueKey)}).`;
      } else if (existingContractors.length + validPayloads.length >= CONTRACTOR_LIMITS.maxContractors) {
        rowError = `Przekroczono limit ${CONTRACTOR_LIMITS.maxContractors} kontrahentów w bazie.`;
      } else {
        fileSeenKeys.set(uniqueKey, rowNumber);
      }
    }

    rows.push({
      rowNumber,
      name: cleanName || rawFields.name || '',
      categoryIds: finalCategoryIds,
      categoryLabels: finalCategoryLabels,
      ...(rawFields.nip ? { nip: rawFields.nip } : {}),
      ...(rawFields.address ? { address: rawFields.address } : {}),
      ...(rawFields.contactPerson ? { contactPerson: rawFields.contactPerson } : {}),
      ...(rawFields.email ? { email: rawFields.email } : {}),
      ...(rawFields.phone ? { phone: rawFields.phone } : {}),
      ...(rawFields.notes ? { notes: rawFields.notes } : {}),
      ...(rowError ? { error: rowError } : {}),
    });

    if (rowError) {
      errors.push({ rowNumber, message: rowError });
    } else {
      validPayloads.push({
        name: cleanName,
        categoryIds: finalCategoryIds,
        ...(rawFields.nip ? { nip: rawFields.nip } : {}),
        ...(rawFields.address ? { address: rawFields.address } : {}),
        ...(rawFields.contactPerson ? { contactPerson: rawFields.contactPerson } : {}),
        ...(rawFields.email ? { email: rawFields.email } : {}),
        ...(rawFields.phone ? { phone: rawFields.phone } : {}),
        ...(rawFields.notes ? { notes: rawFields.notes } : {}),
        isActive: true,
      });
    }
  }

  return {
    delimiter,
    rows,
    validPayloads,
    errors,
  };
}

export type ContractorScheduleItemKind =
  | 'execution'
  | 'completed'
  | 'delivered'
  | 'payment_due'
  | 'quotation_due'
  | 'paid';

export interface ContractorScheduleItem {
  id: string;
  kind: ContractorScheduleItemKind;
  label: string;
  projectId: string;
  projectKey: string;
  projectName: string;
  companyId?: string;
  companyName?: string;
  costId: string;
  quotationId?: string;
  contractorId: string;
  contractorName: string;
  title: string;
  orderStatus?: ContractorOrderStatus;
  orderStatusLabel?: string;
  isPaid?: boolean;
  startDate: string;
  dueDate: string;
  isPoint: boolean;
  isDiamond?: boolean;
  isOverdue?: boolean;
  orderedAt?: string;
  deliveryDueDate?: string;
  deliveredAt?: string;
  paidAt?: string;
  blockingTaskIds?: string[];
  isLocked?: boolean;
  lockReason?: ContractorOrderLockReason;
  canEditExecution?: boolean;
  canEditPayment?: boolean;
  projectRevision?: number;
  missingDate?: 'orderedAt' | 'deliveryDueDate';
  dateSource?: 'deliveredAt' | 'paidAt' | 'cost' | 'quotation';
  hasFinanceView: boolean;
  amountNet?: number;
  amountGross?: number;
  vatRate?: number;
}

export interface ContractorScheduleResponse {
  items: ContractorScheduleItem[];
  summary: {
    ordersCount: number;
    itemsCount: number;
    skippedScheduledPaymentsCount: number;
  };
}

export function validateBlockingTaskIdsForOrder(
  rawVal: unknown,
  projectId: string | undefined,
  projectTasks?: readonly { id: string; projectId?: string; status?: string; cancelledAt?: string }[]
):
  | { ok: true; ids: string[] }
  | { ok: false; status: number; error: string } {
  if (rawVal === null || rawVal === undefined) {
    return { ok: true, ids: [] };
  }
  if (!Array.isArray(rawVal)) {
    return {
      ok: false,
      status: 400,
      error: 'Pole blockingTaskIds musi być tablicą identyfikatorów zadań.',
    };
  }
  if (rawVal.length > 50) {
    return {
      ok: false,
      status: 400,
      error: 'Zamówienie może mieć maksymalnie 50 zadań blokujących.',
    };
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  const taskById = projectTasks
    ? new Map(projectTasks.filter((t) => t && t.id).map((t) => [t.id, t]))
    : null;

  for (const item of rawVal) {
    if (typeof item !== 'string' || !item.trim()) {
      return {
        ok: false,
        status: 400,
        error: 'Każde zadanie blokujące musi mieć niepusty identyfikator.',
      };
    }
    const cleanId = item.trim();
    if (cleanId.length > 100) {
      return {
        ok: false,
        status: 400,
        error: 'Identyfikator zadania blokującego przekracza limit 100 znaków.',
      };
    }
    if (seen.has(cleanId)) continue;
    if (taskById) {
      const targetTask = taskById.get(cleanId);
      if (!targetTask) {
        return {
          ok: false,
          status: 400,
          error: `Zadanie blokujące "${cleanId}" nie istnieje w tym projekcie.`,
        };
      }
      if (projectId && targetTask.projectId && targetTask.projectId !== projectId) {
        return {
          ok: false,
          status: 400,
          error: `Zadanie blokujące "${cleanId}" należy do innego projektu.`,
        };
      }
      if (isCancelledTask(targetTask)) {
        return {
          ok: false,
          status: 400,
          error: `Nie można ustawić anulowanego zadania "${cleanId}" jako blokującego.`,
        };
      }
    }
    seen.add(cleanId);
    normalized.push(cleanId);
  }
  return { ok: true, ids: normalized };
}

export function collectContractorOrderScheduleNodes(
  appState: { projects?: Project[] },
  projectId?: string
): ContractorOrderScheduleNode[] {
  const nodes: ContractorOrderScheduleNode[] = [];
  const projects = Array.isArray(appState.projects) ? appState.projects : [];
  for (const proj of projects) {
    if (!proj || !proj.id) continue;
    if (projectId && proj.id !== projectId) continue;
    const costs = Array.isArray(proj.costs) ? proj.costs : [];
    const quotations = Array.isArray(proj.quotations) ? proj.quotations : [];
    const quoteById = new Map(quotations.filter((q) => q && q.id).map((q) => [q.id, q]));
    const quoteByLinkedCostId = new Map(
      quotations
        .filter((q) => q && typeof q.linkedCostId === 'string' && q.linkedCostId.trim())
        .map((q) => [q.linkedCostId!.trim(), q])
    );

    for (const c of costs) {
      if (!c || !c.id || !c.contractorId) continue;
      const linkedQuote =
        (typeof c.sourceQuotationId === 'string' && c.sourceQuotationId.trim()
          ? quoteById.get(c.sourceQuotationId.trim())
          : undefined) || quoteByLinkedCostId.get(c.id);
      const isPaid = Boolean(
        c.isPaid === true || c.status === 'paid' || linkedQuote?.isPaid === true
      );
      nodes.push({
        costId: c.id,
        projectId: proj.id,
        title: c.title,
        ...(c.contractorName ? { contractorName: c.contractorName } : {}),
        ...(c.orderStatus ? { orderStatus: c.orderStatus } : {}),
        isPaid,
        status: c.status,
        ...(isValidIsoCalendarDate(c.orderedAt) ? { orderedAt: c.orderedAt.trim() } : {}),
        ...(isValidIsoCalendarDate(c.deliveryDueDate)
          ? { deliveryDueDate: c.deliveryDueDate.trim() }
          : {}),
        ...(Array.isArray(c.blockingTaskIds) && c.blockingTaskIds.length > 0
          ? { blockingTaskIds: c.blockingTaskIds }
          : {}),
      });
    }
  }
  return nodes;
}

/**
 * Usuwa wskazane ID zadań z `blockingTaskIds` na wszystkich zamówieniach (`projects[].costs[]`).
 * Podbija `project.revision` wyłącznie w projektach, w których doszło do zmiany.
 */
export function removeBlockingTaskIdsFromOrders(
  appState: { projects?: Project[] },
  taskIds: readonly string[]
): { affectedProjects: Project[]; removedLinksCount: number } {
  const removeSet = new Set(
    (Array.isArray(taskIds) ? taskIds : [])
      .filter((id): id is string => typeof id === 'string' && Boolean(id.trim()))
      .map((id) => id.trim())
  );
  if (removeSet.size === 0) {
    return { affectedProjects: [], removedLinksCount: 0 };
  }
  const affectedProjects: Project[] = [];
  let removedLinksCount = 0;
  for (const proj of Array.isArray(appState.projects) ? appState.projects : []) {
    if (!proj || !Array.isArray(proj.costs)) continue;
    let projectModified = false;
    for (const c of proj.costs) {
      if (!c || !Array.isArray(c.blockingTaskIds) || c.blockingTaskIds.length === 0) continue;
      const filtered = c.blockingTaskIds.filter((bid) => !removeSet.has(bid));
      if (filtered.length !== c.blockingTaskIds.length) {
        removedLinksCount += c.blockingTaskIds.length - filtered.length;
        if (filtered.length > 0) {
          c.blockingTaskIds = filtered;
        } else {
          delete c.blockingTaskIds;
        }
        projectModified = true;
      }
    }
    if (projectModified) {
      proj.revision = (proj.revision || 1) + 1;
      affectedProjects.push(proj);
    }
  }
  return { affectedProjects, removedLinksCount };
}

export function buildContractorScheduleItems(
  appState: {
    contractors?: Contractor[];
    projects?: Project[];
    trash?: any[];
    tenders?: Tender[];
    companies?: Company[];
  },
  user: ContractorAccessUser,
  permConfig?: PermissionCheckContext,
  options: {
    projectId?: string;
    todayIso?: string;
  } = {}
): ContractorScheduleResponse {
  const todayIso = options.todayIso ?? getTodayIso();
  const accessibleContractors = filterContractorsForUser(
    appState.contractors,
    user,
    appState,
    permConfig
  );
  if (accessibleContractors.length === 0) {
    return {
      items: [],
      summary: { ordersCount: 0, itemsCount: 0, skippedScheduledPaymentsCount: 0 },
    };
  }

  const contractorMap = new Map<string, Contractor>();
  for (const ctr of accessibleContractors) {
    contractorMap.set(ctr.id, ctr);
  }

  const companyMap = new Map<string, Company>();
  for (const comp of Array.isArray(appState.companies) ? appState.companies : []) {
    if (comp && comp.id) companyMap.set(comp.id, comp);
  }

  const accessibleProjects = (Array.isArray(appState.projects) ? appState.projects : []).filter(
    (p) => {
      if (!p || !canUserAccessProject(user, p, permConfig)) return false;
      if (options.projectId && p.id !== options.projectId) return false;
      return true;
    }
  );

  const items: ContractorScheduleItem[] = [];
  let ordersCount = 0;
  let skippedScheduledPaymentsCount = 0;

  for (const proj of accessibleProjects) {
    const costs = Array.isArray(proj.costs) ? proj.costs : [];
    if (costs.length === 0) continue;

    const quotations = Array.isArray(proj.quotations) ? proj.quotations : [];
    const quoteById = new Map(quotations.filter((q) => q && q.id).map((q) => [q.id, q]));
    const quoteByLinkedCostId = new Map(
      quotations
        .filter((q) => q && typeof q.linkedCostId === 'string' && q.linkedCostId.trim())
        .map((q) => [q.linkedCostId!.trim(), q])
    );

    const projectFinanceView = canUserViewProjectFinance(user, proj, permConfig);
    const projectCanEditFinance = Boolean(
      user && user.role && can(user, 'finance.edit', proj, permConfig)
    );
    const projectCanEditExecution = Boolean(
      projectCanEditFinance ||
        (user &&
          user.role &&
          (can(user, 'contractors.edit', { type: 'contractor', companyId: proj.companyId }, permConfig) ||
            can(user, 'contractors.edit', undefined, permConfig)))
    );
    const projectRev = proj.revision !== undefined ? proj.revision : 1;
    const comp = proj.companyId ? companyMap.get(proj.companyId) : undefined;
    const projectName = getProjectDisplayName(proj) || proj.name || '';

    const matchingCosts = costs
      .filter((c) => c && c.contractorId && contractorMap.has(c.contractorId))
      .sort((a, b) => {
        const aDue = isValidIsoCalendarDate(a.deliveryDueDate) ? a.deliveryDueDate.trim() : '9999-12-31';
        const bDue = isValidIsoCalendarDate(b.deliveryDueDate) ? b.deliveryDueDate.trim() : '9999-12-31';
        if (aDue !== bDue) return aDue.localeCompare(bDue);
        const aCtr = contractorMap.get(a.contractorId!)?.name || '';
        const bCtr = contractorMap.get(b.contractorId!)?.name || '';
        const cCmp = aCtr.localeCompare(bCtr, 'pl', { sensitivity: 'base' });
        if (cCmp !== 0) return cCmp;
        return (a.title || '').localeCompare(b.title || '', 'pl', { sensitivity: 'base' });
      });

    for (const c of matchingCosts) {
      const ctr = contractorMap.get(c.contractorId!)!;
      const linkedQuote =
        (typeof c.sourceQuotationId === 'string' && c.sourceQuotationId.trim()
          ? quoteById.get(c.sourceQuotationId.trim())
          : undefined) || quoteByLinkedCostId.get(c.id);

      ordersCount += 1;

      const orderedAt = isValidIsoCalendarDate(c.orderedAt) ? c.orderedAt.trim() : undefined;
      const deliveryDueDate = isValidIsoCalendarDate(c.deliveryDueDate)
        ? c.deliveryDueDate.trim()
        : undefined;
      const deliveredAt = isValidIsoCalendarDate(c.deliveredAt) ? c.deliveredAt.trim() : undefined;
      const costDueDate = isValidIsoCalendarDate(c.dueDate) ? c.dueDate.trim() : undefined;
      const quoteDueDate = isValidIsoCalendarDate(linkedQuote?.dueDate)
        ? linkedQuote!.dueDate!.trim()
        : undefined;
      const costPaidAt = isValidIsoCalendarDate(c.paidAt) ? c.paidAt.trim() : undefined;
      const quotePaidAt = isValidIsoCalendarDate(linkedQuote?.paidAt)
        ? linkedQuote!.paidAt!.trim()
        : undefined;
      const effectivePaidAt = costPaidAt || quotePaidAt;

      const isFullyPaid = Boolean(c.isPaid === true || c.status === 'paid' || linkedQuote?.isPaid === true);
      const lockReason = isContractorOrderLocked({
        orderStatus: c.orderStatus,
        isPaid: isFullyPaid,
        status: c.status,
      });
      const blockingTaskIds = Array.isArray(c.blockingTaskIds)
        ? Array.from(
            new Set(
              c.blockingTaskIds
                .filter((bid): bid is string => typeof bid === 'string' && Boolean(bid.trim()))
                .map((bid) => bid.trim())
            )
          )
        : [];
      const hasScheduledPaymentTask = Boolean(
        (typeof c.scheduledTaskId === 'string' && c.scheduledTaskId.trim()) ||
          (typeof linkedQuote?.scheduledTaskId === 'string' && linkedQuote.scheduledTaskId.trim())
      );

      const base: Omit<
        ContractorScheduleItem,
        'id' | 'kind' | 'label' | 'startDate' | 'dueDate' | 'isPoint'
      > = {
        projectId: proj.id,
        projectKey: proj.key || '',
        projectName,
        ...(proj.companyId ? { companyId: proj.companyId } : {}),
        ...(comp?.name ? { companyName: comp.name } : {}),
        costId: c.id,
        ...(linkedQuote?.id ? { quotationId: linkedQuote.id } : {}),
        contractorId: ctr.id,
        contractorName: ctr.name,
        title: c.title,
        ...(c.orderStatus ? { orderStatus: c.orderStatus } : {}),
        ...(c.orderStatus ? { orderStatusLabel: CONTRACTOR_ORDER_STATUS_LABELS[c.orderStatus] } : {}),
        ...(c.isPaid !== undefined || linkedQuote?.isPaid !== undefined ? { isPaid: isFullyPaid } : {}),
        ...(orderedAt ? { orderedAt } : {}),
        ...(deliveryDueDate ? { deliveryDueDate } : {}),
        ...(deliveredAt ? { deliveredAt } : {}),
        ...(effectivePaidAt ? { paidAt: effectivePaidAt } : {}),
        ...(blockingTaskIds.length > 0 ? { blockingTaskIds } : {}),
        ...(lockReason ? { isLocked: true, lockReason } : {}),
        canEditExecution: projectCanEditExecution,
        canEditPayment: projectCanEditFinance,
        projectRevision: projectRev,
        hasFinanceView: projectFinanceView,
        ...(projectFinanceView
          ? {
              amountNet: c.amountNet,
              amountGross: c.amountGross,
              ...(c.vatRate !== undefined ? { vatRate: c.vatRate } : {}),
            }
          : {}),
      };

      // 1. Pasek czasu opracowania (orderedAt -> deliveryDueDate) lub punkt przy braku jednej daty
      if (orderedAt && deliveryDueDate) {
        const rangeStart = orderedAt <= deliveryDueDate ? orderedAt : deliveryDueDate;
        const rangeEnd = orderedAt <= deliveryDueDate ? deliveryDueDate : orderedAt;
        const isSameDay = rangeStart === rangeEnd;
        const isOverdue = isContractorOrderOverdue(c.orderStatus, deliveryDueDate, todayIso);
        items.push({
          ...base,
          id: `ctr-sched-${proj.id}-${c.id}-execution`,
          kind: 'execution',
          label: isSameDay ? 'Realizacja zamówienia' : 'Czas opracowania',
          startDate: rangeStart,
          dueDate: rangeEnd,
          isPoint: isSameDay,
          ...(isOverdue ? { isOverdue: true } : {}),
        });
      } else if (orderedAt) {
        items.push({
          ...base,
          id: `ctr-sched-${proj.id}-${c.id}-execution`,
          kind: 'execution',
          label: 'Złożenie zamówienia',
          startDate: orderedAt,
          dueDate: orderedAt,
          isPoint: true,
          missingDate: 'deliveryDueDate',
        });
      } else if (deliveryDueDate) {
        const isOverdue = isContractorOrderOverdue(c.orderStatus, deliveryDueDate, todayIso);
        items.push({
          ...base,
          id: `ctr-sched-${proj.id}-${c.id}-execution`,
          kind: 'execution',
          label: 'Termin dostawy',
          startDate: deliveryDueDate,
          dueDate: deliveryDueDate,
          isPoint: true,
          missingDate: 'orderedAt',
          ...(isOverdue ? { isOverdue: true } : {}),
        });
      }

      // 2. Zakończone zamówienie -> pomarańczowy romb (deliveredAt, a przy braku: paidAt)
      let completedDate: string | undefined;
      if (c.orderStatus === 'accepted') {
        if (deliveredAt) {
          completedDate = deliveredAt;
          items.push({
            ...base,
            id: `ctr-sched-${proj.id}-${c.id}-completed`,
            kind: 'completed',
            label: 'Zamówienie zakończone',
            startDate: deliveredAt,
            dueDate: deliveredAt,
            isPoint: true,
            isDiamond: true,
            dateSource: 'deliveredAt',
          });
        } else if (effectivePaidAt) {
          completedDate = effectivePaidAt;
          items.push({
            ...base,
            id: `ctr-sched-${proj.id}-${c.id}-completed`,
            kind: 'completed',
            label: 'Zamówienie zakończone',
            startDate: effectivePaidAt,
            dueDate: effectivePaidAt,
            isPoint: true,
            isDiamond: true,
            dateSource: 'paidAt',
          });
        }
      } else if (deliveredAt) {
        items.push({
          ...base,
          id: `ctr-sched-${proj.id}-${c.id}-delivered`,
          kind: 'delivered',
          label: 'Dostarczono',
          startDate: deliveredAt,
          dueDate: deliveredAt,
          isPoint: true,
          dateSource: 'deliveredAt',
        });
      }

      // 3. Termin płatności zamówienia / powiązanej wyceny (pomijany, gdy istnieje scheduledTaskId)
      const primaryPaymentDue = costDueDate || quoteDueDate;
      if (primaryPaymentDue) {
        if (hasScheduledPaymentTask) {
          skippedScheduledPaymentsCount += 1;
        } else {
          items.push({
            ...base,
            id: `ctr-sched-${proj.id}-${c.id}-payment-due`,
            kind: 'payment_due',
            label: 'Termin płatności',
            startDate: primaryPaymentDue,
            dueDate: primaryPaymentDue,
            isPoint: true,
            dateSource: costDueDate ? 'cost' : 'quotation',
            ...(!isFullyPaid && primaryPaymentDue < todayIso ? { isOverdue: true } : {}),
          });
        }
      }

      if (costDueDate && quoteDueDate && quoteDueDate !== costDueDate) {
        if (hasScheduledPaymentTask) {
          skippedScheduledPaymentsCount += 1;
        } else {
          items.push({
            ...base,
            id: `ctr-sched-${proj.id}-${c.id}-quotation-due`,
            kind: 'quotation_due',
            label: 'Termin płatności wyceny',
            startDate: quoteDueDate,
            dueDate: quoteDueDate,
            isPoint: true,
            dateSource: 'quotation',
            ...(!isFullyPaid && quoteDueDate < todayIso ? { isOverdue: true } : {}),
          });
        }
      }

      // 4. Data zapłaty (jeśli nie została już użyta jako jedyny romb zakończenia)
      if (effectivePaidAt && (!completedDate || effectivePaidAt !== completedDate)) {
        items.push({
          ...base,
          id: `ctr-sched-${proj.id}-${c.id}-paid`,
          kind: 'paid',
          label: 'Zapłacono',
          startDate: effectivePaidAt,
          dueDate: effectivePaidAt,
          isPoint: true,
          dateSource: 'paidAt',
        });
      }
    }
  }

  return {
    items,
    summary: {
      ordersCount,
      itemsCount: items.length,
      skippedScheduledPaymentsCount,
    },
  };
}

