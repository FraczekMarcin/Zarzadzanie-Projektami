import type { ProjectMetaColorKey, TaskStatusOption } from '../types/index.js';
import {
  addCalendarDaysIso,
  diffCalendarDays,
  getTodayIsoInTimezone,
} from './deadlines.js';
import {
  PROJECT_META_ID_MAX,
  PROJECT_META_LABEL_MAX,
  VALID_PROJECT_META_COLORS,
  getPaletteDef,
} from './projectMeta.js';

export const SYSTEM_TASK_STATUS_IDS = new Set([
  'waiting',
  'to_do',
  'in_progress',
  'review',
  'blocked',
  'done',
  'cancelled',
]);

export const DEFAULT_TASK_STATUSES: TaskStatusOption[] = [
  {
    id: 'waiting',
    label: 'Oczekujący',
    color: 'purple',
    order: 1,
    isDefault: false,
    isClosed: false,
    isSystem: true,
  },
  {
    id: 'to_do',
    label: 'Do zrobienia',
    color: 'slate',
    order: 2,
    isDefault: true,
    isClosed: false,
    isSystem: true,
  },
  {
    id: 'in_progress',
    label: 'W toku',
    color: 'sky',
    order: 3,
    isDefault: false,
    isClosed: false,
    isSystem: true,
  },
  {
    id: 'review',
    label: 'Do weryfikacji',
    color: 'purple',
    order: 4,
    isDefault: false,
    isClosed: false,
    isSystem: true,
  },
  {
    id: 'blocked',
    label: 'Zablokowane',
    color: 'rose',
    order: 5,
    isDefault: false,
    isClosed: false,
    isSystem: true,
  },
  {
    id: 'done',
    label: 'Ukończone',
    color: 'emerald',
    order: 6,
    isDefault: false,
    isClosed: true,
    isSystem: true,
  },
  {
    id: 'cancelled',
    label: 'Anulowane',
    color: 'slate',
    order: 7,
    isDefault: false,
    isClosed: true,
    isSystem: true,
  },
];

export function normalizeTaskStatuses(raw: unknown): TaskStatusOption[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return DEFAULT_TASK_STATUSES.map((s) => ({ ...s }));
  }

  const byId = new Map<string, TaskStatusOption>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rawObj = item as Record<string, any>;
    const id =
      typeof rawObj.id === 'string'
        ? rawObj.id.trim().slice(0, PROJECT_META_ID_MAX)
        : '';
    const label =
      typeof rawObj.label === 'string'
        ? rawObj.label.trim().slice(0, PROJECT_META_LABEL_MAX)
        : '';
    if (!id || !label || byId.has(id)) continue;

    const defFallback = DEFAULT_TASK_STATUSES.find((d) => d.id === id);
    const color: ProjectMetaColorKey = VALID_PROJECT_META_COLORS.has(rawObj.color)
      ? rawObj.color
      : defFallback?.color || 'slate';
    const order =
      typeof rawObj.order === 'number' && Number.isInteger(rawObj.order)
        ? rawObj.order
        : defFallback?.order ?? byId.size + 1;
    const isSystem = SYSTEM_TASK_STATUS_IDS.has(id) || Boolean(rawObj.isSystem);
    const isClosed =
      id === 'done' || id === 'cancelled'
        ? true
        : typeof rawObj.isClosed === 'boolean'
          ? rawObj.isClosed
          : Boolean(defFallback?.isClosed);
    const isDefault = id === 'cancelled' ? false : Boolean(rawObj.isDefault);

    byId.set(id, {
      id,
      label,
      color,
      order,
      isDefault,
      isClosed,
      ...(isSystem ? { isSystem: true } : {}),
    });
  }

  for (const sys of DEFAULT_TASK_STATUSES) {
    if (!byId.has(sys.id)) {
      byId.set(sys.id, { ...sys });
    }
  }

  const list = Array.from(byId.values()).sort(
    (a, b) => a.order - b.order || a.label.localeCompare(b.label, 'pl')
  );

  let foundDefault = false;
  for (const item of list) {
    if (item.id === 'cancelled') {
      item.isDefault = false;
      item.isClosed = true;
      item.isSystem = true;
      continue;
    }
    if (item.isDefault && !foundDefault) {
      foundDefault = true;
    } else {
      item.isDefault = false;
    }
  }
  if (!foundDefault && list.length > 0) {
    const todo =
      list.find((item) => item.id === 'to_do') ||
      list.find((item) => item.id !== 'cancelled') ||
      list[0];
    if (todo && todo.id !== 'cancelled') {
      todo.isDefault = true;
    }
  }

  if (list.length > 0 && !list.some((item) => !item.isClosed)) {
    const openCandidate =
      list.find((item) => item.id === 'to_do') ||
      list.find((item) => item.id !== 'done' && item.id !== 'cancelled');
    if (openCandidate) {
      openCandidate.isClosed = false;
    }
  }

  return list;
}

export function getOrderedTaskStatuses(
  statuses?: readonly TaskStatusOption[] | null
): TaskStatusOption[] {
  const source =
    Array.isArray(statuses) && statuses.length > 0 ? statuses : DEFAULT_TASK_STATUSES;
  return [...source].sort(
    (a, b) => (a.order ?? 0) - (b.order ?? 0) || a.label.localeCompare(b.label, 'pl')
  );
}

export function getDefaultTaskStatusId(
  statuses?: readonly TaskStatusOption[] | null
): string {
  const ordered = getOrderedTaskStatuses(statuses);
  return ordered.find((s) => s.isDefault)?.id || ordered[0]?.id || 'to_do';
}

export function getTaskStatusMeta(
  statusId: string | undefined | null,
  statuses?: readonly TaskStatusOption[] | null
): {
  id: string;
  label: string;
  color: ProjectMetaColorKey;
  isClosed: boolean;
  badgeClass: string;
  textClass: string;
  barClass: string;
} {
  const ordered = getOrderedTaskStatuses(statuses);
  const id = typeof statusId === 'string' && statusId.trim() ? statusId.trim() : 'to_do';
  const match =
    ordered.find((s) => s.id === id) ||
    DEFAULT_TASK_STATUSES.find((s) => s.id === id);
  const color: ProjectMetaColorKey = match?.color || 'slate';
  const palette = getPaletteDef(color);
  return {
    id,
    label: match?.label || (id === 'cancelled' ? 'Anulowane' : id),
    color,
    isClosed: match ? Boolean(match.isClosed) : id === 'done' || id === 'cancelled',
    badgeClass: palette.badgeClass,
    textClass: palette.textClass,
    barClass: palette.barClass,
  };
}

export function getTaskStatusBorderClass(color: ProjectMetaColorKey): string {
  switch (color) {
    case 'sky':
      return 'border-sky-500';
    case 'emerald':
      return 'border-emerald-500';
    case 'amber':
      return 'border-amber-500';
    case 'orange':
      return 'border-orange-500';
    case 'rose':
      return 'border-rose-500';
    case 'indigo':
      return 'border-indigo-500';
    case 'purple':
      return 'border-purple-500';
    case 'slate':
    default:
      return 'border-slate-400 dark:border-slate-600';
  }
}

export const resolveTaskStatus = getTaskStatusMeta;

export function isTaskCancelled(
  taskOrStatus: { status?: unknown } | string | null | undefined
): boolean {
  if (!taskOrStatus) return false;
  if (typeof taskOrStatus === 'string') {
    return taskOrStatus.trim() === 'cancelled';
  }
  return typeof taskOrStatus.status === 'string' && taskOrStatus.status.trim() === 'cancelled';
}

export function isTaskStatusClosed(
  statusId: string | undefined | null,
  statuses?: readonly TaskStatusOption[] | null
): boolean {
  if (!statusId) return false;
  if (statusId === 'done' || statusId === 'cancelled') return true;
  const source =
    Array.isArray(statuses) && statuses.length > 0 ? statuses : DEFAULT_TASK_STATUSES;
  const match = source.find((s) => s.id === statusId);
  if (match) {
    return Boolean(match.isClosed);
  }
  return false;
}

export function isTaskCompleted(
  task: { status?: unknown } | null | undefined,
  statuses?: readonly TaskStatusOption[] | null
): boolean {
  if (!task || isTaskCancelled(task)) return false;
  if (typeof task.status !== 'string') return false;
  return isTaskStatusClosed(task.status, statuses);
}

export function getSelectableTaskStatuses(
  statuses?: readonly TaskStatusOption[] | null
): TaskStatusOption[] {
  return getOrderedTaskStatuses(statuses).filter((s) => s.id !== 'cancelled');
}

export function isValidTaskStatus(
  statusId: string | undefined | null,
  statuses?: readonly TaskStatusOption[] | null,
  options: { allowCancelled?: boolean } = {}
): boolean {
  if (typeof statusId !== 'string' || !statusId.trim()) return false;
  const trimmed = statusId.trim();
  if (options.allowCancelled && trimmed === 'cancelled') {
    return true;
  }
  const source = getOrderedTaskStatuses(statuses);
  return source.some((s) => s.id === trimmed);
}

export interface TaskStatusUsageResult {
  tasksCount: number;
  sampleTasks: Array<{ id: string; code: string; title: string }>;
}

export function findTaskStatusUsage(
  statusId: string,
  appState: { tasks?: any[] }
): TaskStatusUsageResult {
  const sampleTasks: Array<{ id: string; code: string; title: string }> = [];
  let tasksCount = 0;
  for (const t of Array.isArray(appState.tasks) ? appState.tasks : []) {
    if (t && t.status === statusId) {
      tasksCount += 1;
      sampleTasks.push({
        id: String(t.id || ''),
        code: String(t.code || ''),
        title: String(t.title || ''),
      });
    }
  }
  return { tasksCount, sampleTasks };
}

export function formatWaitingTaskDeadlineText(durationDays?: number | null): string {
  const days =
    typeof durationDays === 'number' && Number.isFinite(durationDays) && durationDays >= 1
      ? Math.round(durationDays)
      : 1;
  return `Termin po rozpoczęciu (${days} dni)`;
}

export interface WaitingTaskLike {
  status?: string;
  progress?: number;
  durationDays?: number;
  startDate?: string;
  dueDate?: string;
  startedAt?: string;
}

export interface ActivateWaitingTaskOptions {
  nowIso?: string;
  forceManual?: boolean;
  preserveExplicitDates?: boolean;
}

export interface ActivateWaitingTaskResult {
  activated: boolean;
  previousStatus?: string;
  startDate?: string;
  dueDate?: string;
  startedAt?: string;
}

/**
 * Aktywuje zadanie ze stanu 'waiting' do 'in_progress' po przekroczeniu 1% postępu
 * (lub ręcznie przy forceManual=true), ustawiając startDate = todayIso,
 * dueDate = addCalendarDaysIso(startDate, max(1, durationDays) - 1) oraz startedAt.
 * Nie modyfikuje dat zadań nadrzędnych ani podrzędnych.
 */
export function activateWaitingTask(
  task: WaitingTaskLike | null | undefined,
  todayIso: string,
  options: ActivateWaitingTaskOptions = {}
): ActivateWaitingTaskResult {
  if (!task || typeof task !== 'object') {
    return { activated: false };
  }

  if (!options.forceManual) {
    if (task.status !== 'waiting') {
      return { activated: false };
    }
    const progressNum = Number(task.progress);
    if (!Number.isFinite(progressNum) || progressNum <= 1) {
      return { activated: false };
    }
  }

  const previousStatus = task.status;
  const resolvedTodayIso =
    typeof todayIso === 'string' && diffCalendarDays(todayIso, todayIso) !== null
      ? todayIso.trim()
      : getTodayIsoInTimezone();
  const rawDuration = Number(task.durationDays);
  const effectiveDuration =
    Number.isFinite(rawDuration) && rawDuration >= 1 ? Math.round(rawDuration) : 1;
  const startedAt =
    typeof options.nowIso === 'string' && options.nowIso.trim()
      ? options.nowIso.trim()
      : new Date().toISOString();

  task.status = 'in_progress';
  task.startedAt = startedAt;
  if (!options.preserveExplicitDates) {
    task.startDate = resolvedTodayIso;
    task.dueDate = addCalendarDaysIso(resolvedTodayIso, effectiveDuration - 1);
  }

  return {
    activated: true,
    previousStatus,
    startDate: task.startDate,
    dueDate: task.dueDate,
    startedAt: task.startedAt,
  };
}
