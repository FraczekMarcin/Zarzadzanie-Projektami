import { FIELD_LIMITS, hasForbiddenKeys } from './access.js';
import { USER_ROLES } from './permissions.js';
import { validateImportedTaskEvents } from './taskEvents.js';
import { isValidContractDate, validateImportedContractAnnexes } from './contractAnnexes.js';
import { validateActivityLogChangesAndUndone } from './taskHistoryUndo.js';
import { validateImportedOffices } from './offices.js';

const USER_ROLE_SET = new Set<string>(USER_ROLES);

export const STATE_IMPORT_LIMITS = {
  maxProjects: 1000,
  maxTasks: 10000,
  maxUsers: 500,
  maxComments: 20000,
  maxActivityLogs: 20000,
  maxCompanies: 26,
  maxIdLength: 200,
  maxShortTextLength: 500,
  maxLongTextLength: FIELD_LIMITS.description,
  maxGenericStringLength: FIELD_LIMITS.description,
  maxNestingDepth: 12,
} as const;

export const ALLOWED_STATE_IMPORT_KEYS: ReadonlySet<string> = new Set<string>([
  // Pola domenowe importowane przy przywracaniu kopii
  'projects',
  'tasks',
  'users',
  'comments',
  'activityLogs',
  'companies',
  'projectNumbering',
  // Metadane stanu z GET /api/state oraz obsługa If-Match
  'initialized',
  'revision',
  'updatedAt',
  'expectedRevision',
  'appTimezone',
  // Pola zarządzane wyłącznie po stronie serwera (akceptowane w kopii, ale pomijane przy zapisie)
  'serverSettings',
  'permissionConfig',
  'trash',
  'tenders',
  'clients',
  'contractors',
  'projectTemplates',
  'reminderState',
  'weeklySummaryState',
  'tenderReminderState',
  'contractorReminderState',
  'backupState',
  'trustedDevices',
  'variables',
  'progressWeighting',
]);

export interface StateImportValidationOptions {
  existingUserIds?: ReadonlySet<string>;
  limits?: Partial<typeof STATE_IMPORT_LIMITS>;
}

export interface StateImportValidationResult {
  ok: boolean;
  error?: string;
  unknownKeys?: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function formatKeyPreview(keys: string[], maxShown: number = 5): string {
  const shown = keys.slice(0, maxShown).map((k) => String(k).slice(0, 60));
  const remaining = keys.length - shown.length;
  return remaining > 0 ? `${shown.join(', ')} i jeszcze ${remaining}` : shown.join(', ');
}

function validateNestedValue(
  value: unknown,
  pathLabel: string,
  depth: number,
  maxDepth: number,
  maxStringLength: number
): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    if (value.length > maxStringLength) {
      return `Pole tekstowe „${pathLabel}” przekracza maksymalną długość (${maxStringLength} znaków).`;
    }
    return null;
  }
  if (typeof value !== 'object') return null;
  if (depth > maxDepth) {
    return `Struktura danych w „${pathLabel}” przekracza maksymalną głębokość zagnieżdżenia (${maxDepth}).`;
  }
  if (hasForbiddenKeys(value)) {
    return `Wykryto niedozwolony klucz prototypowy w „${pathLabel}”.`;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const err = validateNestedValue(value[i], `${pathLabel}[${i}]`, depth + 1, maxDepth, maxStringLength);
      if (err) return err;
    }
    return null;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const err = validateNestedValue(v, `${pathLabel}.${k}`, depth + 1, maxDepth, maxStringLength);
    if (err) return err;
  }
  return null;
}

function validateStringFieldLengths(
  item: Record<string, unknown>,
  label: string,
  shortFields: readonly string[],
  longFields: readonly string[],
  limits: typeof STATE_IMPORT_LIMITS
): string | null {
  for (const field of shortFields) {
    if (field in item && item[field] !== undefined && item[field] !== null) {
      if (typeof item[field] !== 'string') {
        return `Nieprawidłowy typ pola „${label}.${field}”: oczekiwano tekstu.`;
      }
      if ((item[field] as string).length > limits.maxShortTextLength) {
        return `Pole „${label}.${field}” przekracza maksymalną długość (${limits.maxShortTextLength} znaków).`;
      }
    }
  }
  for (const field of longFields) {
    if (field in item && item[field] !== undefined && item[field] !== null) {
      if (typeof item[field] !== 'string') {
        return `Nieprawidłowy typ pola „${label}.${field}”: oczekiwano tekstu.`;
      }
      if ((item[field] as string).length > limits.maxLongTextLength) {
        return `Pole „${label}.${field}” przekracza maksymalną długość (${limits.maxLongTextLength} znaków).`;
      }
    }
  }
  return null;
}

function validateEntityArray(
  raw: unknown,
  collectionName: string,
  maxCount: number,
  options: {
    requireId: boolean;
    shortFields: readonly string[];
    longFields: readonly string[];
    limits: typeof STATE_IMPORT_LIMITS;
    extraCheck?: (item: Record<string, unknown>, label: string) => string | null;
  }
): string | null {
  if (!Array.isArray(raw)) {
    return `Nieprawidłowy typ pola „${collectionName}”: oczekiwano tablicy obiektów.`;
  }
  if (raw.length > maxCount) {
    return `Pole „${collectionName}” przekracza maksymalną liczbę elementów (${maxCount}, otrzymano ${raw.length}).`;
  }

  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    const label = `${collectionName}[${i}]`;
    if (!isPlainObject(entry)) {
      return `Nieprawidłowy element „${label}”: oczekiwano obiektu.`;
    }
    if (hasForbiddenKeys(entry)) {
      return `Wykryto niedozwolony klucz prototypowy w „${label}”.`;
    }

    const rawId = entry.id;
    if (options.requireId) {
      if (typeof rawId !== 'string' || rawId.trim().length === 0) {
        return `Brak wymaganego identyfikatora tekstowego „${label}.id”.`;
      }
      if (rawId.length > options.limits.maxIdLength) {
        return `Identyfikator „${label}.id” przekracza maksymalną długość (${options.limits.maxIdLength} znaków).`;
      }
    } else if (rawId !== undefined && rawId !== null) {
      if (typeof rawId !== 'string' || rawId.trim().length === 0) {
        return `Nieprawidłowy identyfikator „${label}.id”: oczekiwano niepustego tekstu.`;
      }
      if (rawId.length > options.limits.maxIdLength) {
        return `Identyfikator „${label}.id” przekracza maksymalną długość (${options.limits.maxIdLength} znaków).`;
      }
    }

    const fieldsErr = validateStringFieldLengths(
      entry,
      label,
      options.shortFields,
      options.longFields,
      options.limits
    );
    if (fieldsErr) return fieldsErr;

    if (options.extraCheck) {
      const extraErr = options.extraCheck(entry, label);
      if (extraErr) return extraErr;
    }

    const nestedErr = validateNestedValue(
      entry,
      label,
      1,
      options.limits.maxNestingDepth,
      options.limits.maxGenericStringLength
    );
    if (nestedErr) return nestedErr;
  }

  return null;
}

export function validateImportedState(
  raw: unknown,
  options: StateImportValidationOptions = {}
): StateImportValidationResult {
  const limits: typeof STATE_IMPORT_LIMITS = {
    ...STATE_IMPORT_LIMITS,
    ...(options.limits || {}),
  };

  if (!isPlainObject(raw)) {
    return {
      ok: false,
      error: 'Nieprawidłowy format danych importu: oczekiwano obiektu JSON.',
    };
  }

  if (hasForbiddenKeys(raw)) {
    return {
      ok: false,
      error: 'Odrzucono import stanu: wykryto niedozwolone klucze prototypowe.',
    };
  }

  const unknownKeys = Object.keys(raw).filter((k) => !ALLOWED_STATE_IMPORT_KEYS.has(k));
  if (unknownKeys.length > 0) {
    return {
      ok: false,
      unknownKeys,
      error: `Odrzucono import stanu: wykryto ${unknownKeys.length} nieznanych kluczy najwyższego poziomu (${formatKeyPreview(unknownKeys)}).`,
    };
  }

  if (raw.initialized !== undefined && typeof raw.initialized !== 'boolean') {
    return { ok: false, error: 'Nieprawidłowy typ pola „initialized”: oczekiwano wartości logicznej.' };
  }
  if (raw.revision !== undefined && (typeof raw.revision !== 'number' || !Number.isFinite(raw.revision))) {
    return { ok: false, error: 'Nieprawidłowy typ pola „revision”: oczekiwano liczby.' };
  }
  if (raw.updatedAt !== undefined && (typeof raw.updatedAt !== 'string' || raw.updatedAt.length > 100)) {
    return { ok: false, error: 'Nieprawidłowe pole „updatedAt”: oczekiwano krótkiego tekstu ISO.' };
  }
  if (raw.appTimezone !== undefined && (typeof raw.appTimezone !== 'string' || raw.appTimezone.length > 100)) {
    return { ok: false, error: 'Nieprawidłowe pole „appTimezone”: oczekiwano nazwy strefy czasowej.' };
  }
  if (
    raw.expectedRevision !== undefined &&
    !(
      (typeof raw.expectedRevision === 'number' && Number.isFinite(raw.expectedRevision)) ||
      (typeof raw.expectedRevision === 'string' && raw.expectedRevision.length <= 50)
    )
  ) {
    return { ok: false, error: 'Nieprawidłowy typ pola „expectedRevision”.' };
  }

  if (raw.projects !== undefined) {
    const err = validateEntityArray(raw.projects, 'projects', limits.maxProjects, {
      requireId: true,
      shortFields: [
        'name',
        'shortName',
        'key',
        'code',
        'clientName',
        'clientEmail',
        'clientPhone',
        'clientNip',
        'clientAddress',
        'clientContactPerson',
        'contractNumber',
      ],
      longFields: ['description'],
      limits,
      extraCheck: (project, label) => {
        if (project.contractDate !== undefined && project.contractDate !== null && project.contractDate !== '') {
          if (!isValidContractDate(project.contractDate)) {
            return `Nieprawidłowa data „contractDate” w ${label}.`;
          }
        }
        if (project.contractEndDate !== undefined && project.contractEndDate !== null && project.contractEndDate !== '') {
          if (!isValidContractDate(project.contractEndDate)) {
            return `Nieprawidłowa data „contractEndDate” w ${label}.`;
          }
        }
        if (project.contractDurationDays !== undefined && project.contractDurationDays !== null) {
          if (
            typeof project.contractDurationDays !== 'number' ||
            !Number.isFinite(project.contractDurationDays) ||
            !Number.isInteger(project.contractDurationDays) ||
            project.contractDurationDays < 0 ||
            project.contractDurationDays > 3650
          ) {
            return `Nieprawidłowa liczba dni „contractDurationDays” w ${label}.`;
          }
        }
        if (project.originalDueDate !== undefined && project.originalDueDate !== null && project.originalDueDate !== '') {
          if (!isValidContractDate(project.originalDueDate)) {
            return `Nieprawidłowa data „originalDueDate” w ${label}.`;
          }
        }
        if (project.originalDurationDays !== undefined && project.originalDurationDays !== null) {
          if (
            typeof project.originalDurationDays !== 'number' ||
            !Number.isFinite(project.originalDurationDays) ||
            !Number.isInteger(project.originalDurationDays) ||
            project.originalDurationDays < 0 ||
            project.originalDurationDays > 3650
          ) {
            return `Nieprawidłowa liczba dni „originalDurationDays” w ${label}.`;
          }
        }
        if (project.originalValueNet !== undefined && project.originalValueNet !== null) {
          if (typeof project.originalValueNet !== 'number' || !Number.isFinite(project.originalValueNet) || project.originalValueNet < 0) {
            return `Nieprawidłowa kwota „originalValueNet” w ${label}.`;
          }
        }
        return validateImportedContractAnnexes(project.contractAnnexes, label);
      },
    });
    if (err) return { ok: false, error: err };
  }

  if (raw.tasks !== undefined) {
    const err = validateEntityArray(raw.tasks, 'tasks', limits.maxTasks, {
      requireId: true,
      shortFields: ['title', 'code', 'status', 'priority', 'type', 'cancelReason'],
      longFields: ['description', 'notes'],
      limits,
      extraCheck: (task, label) => validateImportedTaskEvents(task.events, label),
    });
    if (err) return { ok: false, error: err };
  }

  if (raw.users !== undefined) {
    const existingUserIds = options.existingUserIds;
    const err = validateEntityArray(raw.users, 'users', limits.maxUsers, {
      requireId: true,
      shortFields: ['name', 'email', 'department', 'initials'],
      longFields: [],
      limits,
      extraCheck: (user, label) => {
        const userId = String(user.id).trim();
        const isExisting = Boolean(existingUserIds && existingUserIds.has(userId));
        if (user.role !== undefined) {
          if (typeof user.role !== 'string' || !USER_ROLE_SET.has(user.role)) {
            return `Nieprawidłowa rola użytkownika w „${label}.role”. Dozwolone: ${USER_ROLES.join(', ')}.`;
          }
        } else if (!isExisting) {
          return `Nowy użytkownik w „${label}” wymaga poprawnej roli (${USER_ROLES.join(', ')}).`;
        }
        if (user.isApproved !== undefined && typeof user.isApproved !== 'boolean') {
          return `Nieprawidłowy typ pola „${label}.isApproved”: oczekiwano wartości logicznej.`;
        }
        return null;
      },
    });
    if (err) return { ok: false, error: err };
  }

  if (raw.comments !== undefined) {
    const err = validateEntityArray(raw.comments, 'comments', limits.maxComments, {
      requireId: true,
      shortFields: [],
      longFields: ['content'],
      limits,
    });
    if (err) return { ok: false, error: err };
  }

  if (raw.activityLogs !== undefined) {
    const err = validateEntityArray(raw.activityLogs, 'activityLogs', limits.maxActivityLogs, {
      requireId: true,
      shortFields: ['action', 'userName', 'entityType', 'entityId'],
      longFields: [],
      limits,
      extraCheck: (log, label) => {
        if (typeof log.details === 'string' && log.details.length > limits.maxLongTextLength) {
          return `Pole „${label}.details” przekracza maksymalną długość (${limits.maxLongTextLength} znaków).`;
        }
        return validateActivityLogChangesAndUndone(log, label);
      },
    });
    if (err) return { ok: false, error: err };
  }

  if (raw.companies !== undefined) {
    const err = validateEntityArray(raw.companies, 'companies', limits.maxCompanies, {
      requireId: false,
      shortFields: ['name', 'letter', 'nip', 'address'],
      longFields: ['vatExemptionBasis'],
      limits,
    });
    if (err) return { ok: false, error: err };
  }

  if (raw.projectNumbering !== undefined) {
    if (!isPlainObject(raw.projectNumbering)) {
      return {
        ok: false,
        error: 'Nieprawidłowy typ pola „projectNumbering”: oczekiwano obiektu.',
      };
    }
    if (hasForbiddenKeys(raw.projectNumbering)) {
      return {
        ok: false,
        error: 'Wykryto niedozwolony klucz prototypowy w „projectNumbering”.',
      };
    }
    if (
      raw.projectNumbering.scope !== undefined &&
      raw.projectNumbering.scope !== 'year' &&
      raw.projectNumbering.scope !== 'company'
    ) {
      return {
        ok: false,
        error: 'Nieprawidłowa wartość pola „projectNumbering.scope”: dozwolone to „year” lub „company”.',
      };
    }
    if (
      raw.projectNumbering.defaultCompanyId !== undefined &&
      (typeof raw.projectNumbering.defaultCompanyId !== 'string' ||
        raw.projectNumbering.defaultCompanyId.length > limits.maxIdLength)
    ) {
      return {
        ok: false,
        error: `Nieprawidłowe pole „projectNumbering.defaultCompanyId”: oczekiwano tekstu do ${limits.maxIdLength} znaków.`,
      };
    }
  }

  if (raw.variables !== undefined) {
    if (!isPlainObject(raw.variables)) {
      return { ok: false, error: 'Nieprawidłowy typ pola „variables”: oczekiwano obiektu.' };
    }
    if (hasForbiddenKeys(raw.variables)) {
      return { ok: false, error: 'Wykryto niedozwolony klucz prototypowy w „variables”.' };
    }
    const officesErr = validateImportedOffices(raw.variables.offices, 'variables.offices');
    if (officesErr) {
      return { ok: false, error: officesErr };
    }
  }

  return { ok: true };
}
