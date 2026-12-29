import type {
  ActivityLog,
  ActivityLogChange,
  ActivityLogUndoneMeta,
  Task,
  TaskStatusOption,
  UndoableTaskField,
  UndoableTaskFieldValue,
  User,
} from '../types';
import type { TaskTypeDefinition } from './variablesSchema.js';
import { PRIORITY_LABELS, STATUS_LABELS, formatDurationDays } from './labels.js';
import { getTaskStatusMeta, isTaskStatusClosed } from './taskMeta.js';

export const UNDOABLE_TASK_FIELDS: readonly UndoableTaskField[] = [
  'status',
  'progress',
  'priority',
  'title',
  'description',
  'startDate',
  'dueDate',
  'durationDays',
  'assigneeId',
  'type',
  'parentId',
  'blockingTaskIds',
] as const;

const UNDOABLE_TASK_FIELD_SET = new Set<string>(UNDOABLE_TASK_FIELDS);

export const TASK_FIELD_LABELS: Record<UndoableTaskField, string> = {
  status: 'Status',
  progress: 'Postęp',
  priority: 'Priorytet',
  title: 'Tytuł',
  description: 'Opis',
  startDate: 'Data rozpoczęcia',
  dueDate: 'Termin końcowy',
  durationDays: 'Czas trwania',
  assigneeId: 'Przypisana osoba',
  type: 'Typ zadania',
  parentId: 'Zadanie nadrzędne',
  blockingTaskIds: 'Zadania blokujące',
};

const DEFAULT_TASK_TYPE_LABELS: Record<string, string> = {
  projekt: 'Projekt / Dokumentacja',
  uzgodnienia: 'Uzgodnienia urzędowe',
  nadzor: 'Nadzór autorski',
  koordynacja: 'Koordynacja międzybranżowa',
  kamien_milowy: 'Kamień milowy',
  spotkanie: 'Spotkanie / Rada',
};

const MAX_UNDO_CHANGES_PER_LOG = UNDOABLE_TASK_FIELDS.length;
const MAX_UNDO_STRING_LENGTH = 20000;
const MAX_UNDO_ARRAY_LENGTH = 200;
const MAX_UNDO_ID_LENGTH = 200;

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  result.sort((a, b) => a.localeCompare(b));
  return result;
}

export function isUndoableTaskField(value: unknown): value is UndoableTaskField {
  return typeof value === 'string' && UNDOABLE_TASK_FIELD_SET.has(value);
}

export function normalizeFieldValueForCompare(
  field: UndoableTaskField,
  raw: unknown
): UndoableTaskFieldValue {
  if (field === 'blockingTaskIds') {
    return normalizeStringArray(raw);
  }
  if (field === 'progress' || field === 'durationDays') {
    if (raw === null || raw === undefined || raw === '') return null;
    const num = Number(raw);
    if (!Number.isFinite(num)) return null;
    return Math.round(num);
  }
  if (raw === null || raw === undefined) return null;
  const str = String(raw);
  if (
    field === 'description' ||
    field === 'startDate' ||
    field === 'dueDate' ||
    field === 'assigneeId' ||
    field === 'parentId'
  ) {
    const trimmed = field === 'description' ? str : str.trim();
    return trimmed.length === 0 ? null : trimmed;
  }
  if (field === 'priority' && str === 'medium') {
    return 'normal';
  }
  return str.length === 0 ? null : str;
}

export function readUndoableTaskField(
  task: Partial<Task> & Record<string, any>,
  field: UndoableTaskField
): UndoableTaskFieldValue {
  if (field === 'blockingTaskIds') {
    const source = Array.isArray(task.blockingTaskIds)
      ? task.blockingTaskIds
      : Array.isArray(task.dependencies)
        ? task.dependencies
        : [];
    return normalizeStringArray(source);
  }
  return normalizeFieldValueForCompare(field, task[field]);
}

export function areUndoableFieldValuesEqual(
  field: UndoableTaskField,
  a: unknown,
  b: unknown
): boolean {
  const normA = normalizeFieldValueForCompare(field, a);
  const normB = normalizeFieldValueForCompare(field, b);
  if (field === 'blockingTaskIds') {
    const arrA = Array.isArray(normA) ? normA : [];
    const arrB = Array.isArray(normB) ? normB : [];
    if (arrA.length !== arrB.length) return false;
    for (let i = 0; i < arrA.length; i += 1) {
      if (arrA[i] !== arrB[i]) return false;
    }
    return true;
  }
  return normA === normB;
}

export function computeUndoableTaskChanges(
  beforeTask: Partial<Task> & Record<string, any>,
  afterTask: Partial<Task> & Record<string, any>,
  fields: readonly UndoableTaskField[] = UNDOABLE_TASK_FIELDS
): ActivityLogChange[] {
  const changes: ActivityLogChange[] = [];
  for (const field of fields) {
    const before = readUndoableTaskField(beforeTask, field);
    const after = readUndoableTaskField(afterTask, field);
    if (!areUndoableFieldValuesEqual(field, before, after)) {
      changes.push({ field, before, after });
    }
  }
  return changes;
}

export interface FormatUndoableFieldContext {
  users?: Array<Pick<User, 'id' | 'name'>>;
  tasks?: Array<Pick<Task, 'id' | 'code' | 'title'>>;
  taskStatuses?: TaskStatusOption[];
  taskTypes?: TaskTypeDefinition[];
}

function truncateDisplay(value: string, max = 140): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, max - 1)}…`;
}

export function formatUndoableFieldValue(
  field: UndoableTaskField,
  value: UndoableTaskFieldValue,
  ctx?: FormatUndoableFieldContext
): string {
  if (value === null || value === undefined) return 'Brak';
  if (field === 'blockingTaskIds') {
    const ids = Array.isArray(value) ? value : [];
    if (ids.length === 0) return 'Brak';
    return ids
      .map((id) => {
        const found = ctx?.tasks?.find((t) => t.id === id);
        if (!found) return id;
        return found.code ? `${found.code} (${truncateDisplay(found.title, 40)})` : truncateDisplay(found.title, 40);
      })
      .join(', ');
  }
  if (field === 'progress') {
    return `${Number(value)}%`;
  }
  if (field === 'durationDays') {
    return formatDurationDays(Number(value));
  }
  const str = String(value);
  if (!str.trim()) return 'Brak';
  if (field === 'status') {
    if (ctx?.taskStatuses && ctx.taskStatuses.length > 0) {
      return getTaskStatusMeta(str, ctx.taskStatuses).label;
    }
    return STATUS_LABELS[str] || str;
  }
  if (field === 'priority') {
    return PRIORITY_LABELS[str] || str;
  }
  if (field === 'type') {
    const custom = ctx?.taskTypes?.find((t) => t.id === str);
    return custom?.label || custom?.name || DEFAULT_TASK_TYPE_LABELS[str] || str;
  }
  if (field === 'assigneeId') {
    const user = ctx?.users?.find((u) => u.id === str);
    return user ? user.name : str;
  }
  if (field === 'parentId') {
    const parent = ctx?.tasks?.find((t) => t.id === str);
    if (!parent) return str;
    return parent.code ? `${parent.code} (${truncateDisplay(parent.title, 40)})` : truncateDisplay(parent.title, 40);
  }
  if (field === 'description') {
    return truncateDisplay(str, 160);
  }
  return truncateDisplay(str, 140);
}

export function buildTaskChangeActivityText(options: {
  actorName: string;
  taskCode: string;
  changes: ActivityLogChange[];
  taskStatuses?: TaskStatusOption[];
  users?: Array<Pick<User, 'id' | 'name'>>;
  tasks?: Array<Pick<Task, 'id' | 'code' | 'title'>>;
  taskTypes?: TaskTypeDefinition[];
}): { action: string; details?: string } {
  const { actorName, taskCode, changes, taskStatuses, users, tasks, taskTypes } = options;
  const ctx: FormatUndoableFieldContext = { taskStatuses, users, tasks, taskTypes };
  const safeCode = taskCode || 'zadanie';

  if (changes.length === 1) {
    const only = changes[0];
    if (only.field === 'priority') {
      const prevLabel = formatUndoableFieldValue('priority', only.before, ctx);
      const nextLabel = formatUndoableFieldValue('priority', only.after, ctx);
      return {
        action: `${actorName} zmienił priorytet zadania [${safeCode}]`,
        details: `${prevLabel} → ${nextLabel}`,
      };
    }
    if (only.field === 'status') {
      const nextRaw = typeof only.after === 'string' ? only.after : '';
      const nextLabel = formatUndoableFieldValue('status', only.after, ctx);
      const prevLabel = formatUndoableFieldValue('status', only.before, ctx);
      const suffix = nextRaw === 'done' ? '"done"' : `"${nextLabel}"`;
      return {
        action: `${actorName} zmienił status [${safeCode}] na ${suffix}`,
        details: `${prevLabel} → ${nextLabel}`,
      };
    }
  }

  const statusChange = changes.find((c) => c.field === 'status');
  const statusBecameDone = Boolean(
    statusChange &&
      typeof statusChange.after === 'string' &&
      (statusChange.after === 'done' || isTaskStatusClosed(statusChange.after, taskStatuses))
  );

  const action = statusBecameDone
    ? `${actorName} zaktualizował zadanie [${safeCode}] (status: "done")`
    : `${actorName} zaktualizował zadanie [${safeCode}]`;

  const detailParts = changes.map((c) => {
    const label = TASK_FIELD_LABELS[c.field] || c.field;
    const beforeTxt = formatUndoableFieldValue(c.field, c.before, ctx);
    const afterTxt = formatUndoableFieldValue(c.field, c.after, ctx);
    return `${label}: ${beforeTxt} → ${afterTxt}`;
  });
  const details = detailParts.join(' · ').slice(0, 5000);

  return { action, details: details || undefined };
}

export interface UndoConflictItem {
  field: UndoableTaskField;
  label: string;
  expectedAfter: UndoableTaskFieldValue;
  currentValue: UndoableTaskFieldValue;
}

export function findUndoConflicts(
  currentTask: Partial<Task> & Record<string, any>,
  changes: ActivityLogChange[]
): UndoConflictItem[] {
  const conflicts: UndoConflictItem[] = [];
  for (const change of changes) {
    if (!isUndoableTaskField(change.field)) continue;
    const currentValue = readUndoableTaskField(currentTask, change.field);
    if (!areUndoableFieldValuesEqual(change.field, currentValue, change.after)) {
      conflicts.push({
        field: change.field,
        label: TASK_FIELD_LABELS[change.field] || change.field,
        expectedAfter: normalizeFieldValueForCompare(change.field, change.after),
        currentValue,
      });
    }
  }
  return conflicts;
}

export function buildUndoPatch(changes: ActivityLogChange[]): Record<string, any> {
  const patch: Record<string, any> = {};
  for (const change of changes) {
    if (!isUndoableTaskField(change.field)) continue;
    const val = normalizeFieldValueForCompare(change.field, change.before);
    if (change.field === 'blockingTaskIds') {
      patch.blockingTaskIds = Array.isArray(val) ? [...val] : [];
    } else if (
      change.field === 'assigneeId' ||
      change.field === 'parentId' ||
      change.field === 'startDate' ||
      change.field === 'dueDate'
    ) {
      patch[change.field] = val === null ? undefined : val;
    } else if (change.field === 'description') {
      patch.description = val === null ? '' : String(val);
    } else if (change.field === 'progress') {
      patch.progress = val === null ? 0 : Number(val);
    } else if (change.field === 'durationDays') {
      patch.durationDays = val === null ? 1 : Number(val);
    } else {
      patch[change.field] = val;
    }
  }
  return patch;
}

export function isUndoableActivityLog(entry: ActivityLog | null | undefined): boolean {
  return Boolean(
    entry &&
      entry.taskId &&
      Array.isArray(entry.changes) &&
      entry.changes.length > 0 &&
      !entry.undone
  );
}

export function formatUndoneMetaLabel(undone: ActivityLogUndoneMeta): string {
  const by = undone.by && undone.by.trim() ? undone.by.trim() : 'Użytkownik';
  const at =
    typeof undone.at === 'string' && undone.at.length >= 16
      ? `${undone.at.slice(0, 10)} ${undone.at.slice(11, 16)}`
      : undone.at || '';
  return at ? `Cofnięte przez ${by}, ${at}` : `Cofnięte przez ${by}`;
}

function isValidUndoValue(field: UndoableTaskField, val: unknown): boolean {
  if (val === null) return true;
  if (field === 'blockingTaskIds') {
    if (!Array.isArray(val) || val.length > MAX_UNDO_ARRAY_LENGTH) return false;
    return val.every((item) => typeof item === 'string' && item.length <= MAX_UNDO_ID_LENGTH);
  }
  if (field === 'progress' || field === 'durationDays') {
    return typeof val === 'number' && Number.isFinite(val);
  }
  return typeof val === 'string' && val.length <= MAX_UNDO_STRING_LENGTH;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function hasProtoPollutionKey(obj: Record<string, unknown>): boolean {
  return (
    Object.prototype.hasOwnProperty.call(obj, '__proto__') ||
    Object.prototype.hasOwnProperty.call(obj, 'constructor') ||
    Object.prototype.hasOwnProperty.call(obj, 'prototype')
  );
}

export function validateActivityLogChangesAndUndone(
  log: Record<string, unknown>,
  label: string
): string | null {
  if (log.changes !== undefined) {
    if (!Array.isArray(log.changes)) {
      return `Nieprawidłowy typ pola „${label}.changes”: oczekiwano tablicy.`;
    }
    if (log.changes.length > MAX_UNDO_CHANGES_PER_LOG) {
      return `Pole „${label}.changes” przekracza maksymalną liczbę zmian (${MAX_UNDO_CHANGES_PER_LOG}).`;
    }
    const seenFields = new Set<string>();
    for (let i = 0; i < log.changes.length; i += 1) {
      const item = log.changes[i];
      if (!isPlainRecord(item) || hasProtoPollutionKey(item)) {
        return `Nieprawidłowy wpis w „${label}.changes[${i}]”.`;
      }
      if (!isUndoableTaskField(item.field)) {
        return `Nieprawidłowa nazwa pola w „${label}.changes[${i}].field”.`;
      }
      if (seenFields.has(item.field)) {
        return `Zduplikowane pole „${item.field}” w „${label}.changes”.`;
      }
      seenFields.add(item.field);
      if (!isValidUndoValue(item.field, item.before) || !isValidUndoValue(item.field, item.after)) {
        return `Nieprawidłowa wartość before/after w „${label}.changes[${i}]” dla pola „${item.field}”.`;
      }
    }
  }

  if (log.undone !== undefined) {
    if (!isPlainRecord(log.undone) || hasProtoPollutionKey(log.undone)) {
      return `Nieprawidłowy typ pola „${label}.undone”: oczekiwano obiektu.`;
    }
    if (typeof log.undone.at !== 'string' || !log.undone.at.trim() || log.undone.at.length > 64) {
      return `Nieprawidłowe pole „${label}.undone.at”: oczekiwano daty w formacie tekstu.`;
    }
    if (typeof log.undone.by !== 'string' || !log.undone.by.trim() || log.undone.by.length > MAX_UNDO_ID_LENGTH) {
      return `Nieprawidłowe pole „${label}.undone.by”: oczekiwano nazwy użytkownika.`;
    }
    if (
      log.undone.byUserId !== undefined &&
      (typeof log.undone.byUserId !== 'string' || log.undone.byUserId.length > MAX_UNDO_ID_LENGTH)
    ) {
      return `Nieprawidłowe pole „${label}.undone.byUserId”: oczekiwano tekstu.`;
    }
  }

  return null;
}
