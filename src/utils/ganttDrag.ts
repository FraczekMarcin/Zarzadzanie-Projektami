import type { Task, TaskStatusOption } from '../types/index.js';
import { addCalendarDaysIso, diffCalendarDays } from './deadlines.js';
import {
  getContractorOrderSkipReasonLabel,
  getTaskSkipReasonLabel,
  planReschedule,
  type ContractorOrderScheduleNode,
  type OrderRescheduleChange,
  type OrderRescheduleSkipped,
  type TaskRescheduleChange,
  type TaskRescheduleReason,
  type TaskRescheduleSkipped,
  type TaskRescheduleSkipReason,
  type TaskRescheduleWarning,
} from './taskReschedule.js';

export type GanttDragMode = 'move' | 'resize-start' | 'resize-end';

export interface DraggedDateRange {
  startDate: string;
  dueDate: string;
  durationDays: number;
  deltaDays: number;
}

export interface ReschedulePreviewItem {
  id: string;
  code: string;
  title: string;
  reason: TaskRescheduleReason;
  oldStartDate: string;
  oldDueDate: string;
  newStartDate: string;
  newDueDate: string;
}

export interface RescheduleSkippedItem {
  id: string;
  code: string;
  title: string;
  reason: TaskRescheduleSkipReason;
  reasonLabel: string;
}

export interface RescheduleOrderSkippedItem {
  costId: string;
  projectId: string;
  title: string;
  contractorName?: string;
  reason: OrderRescheduleSkipped['reason'];
  reasonLabel: string;
}

export interface GanttReschedulePreview {
  changes: TaskRescheduleChange[];
  changesById: Map<string, TaskRescheduleChange>;
  affectedItems: ReschedulePreviewItem[];
  skipped: TaskRescheduleSkipped[];
  skippedById: Map<string, TaskRescheduleSkipped>;
  skippedItems: RescheduleSkippedItem[];
  orderChanges: OrderRescheduleChange[];
  orderChangesById: Map<string, OrderRescheduleChange>;
  skippedOrders: OrderRescheduleSkipped[];
  skippedOrderItems: RescheduleOrderSkippedItem[];
  warnings: TaskRescheduleWarning[];
  hasCycle?: boolean;
  durationDays: number | null;
  error?: string;
}

function isValidIsoDate(value: string): boolean {
  return diffCalendarDays(value, value) !== null;
}

/**
 * Converts a horizontal drag delta in pixels into whole snapped calendar days
 * according to the current rendered width of a single day column.
 */
export function pixelsToDeltaDays(deltaPx: number, dayWidthPx: number): number {
  if (!Number.isFinite(deltaPx) || !Number.isFinite(dayWidthPx) || dayWidthPx <= 0) {
    return 0;
  }
  const snapped = Math.round(deltaPx / dayWidthPx);
  return snapped === 0 ? 0 : snapped;
}

/**
 * Computes snapped start/due dates for a Gantt bar drag operation.
 * - 'move': shifts both start and due by deltaDays, keeping duration.
 * - 'resize-start': moves startDate, clamped to <= dueDate (min 1 day).
 * - 'resize-end': moves dueDate, clamped to >= startDate (min 1 day).
 */
export function computeDraggedDateRange(
  originStartDate: string,
  originDueDate: string,
  mode: GanttDragMode,
  rawDeltaDays: number
): DraggedDateRange {
  const safeStart = originStartDate.trim();
  const safeDue = originDueDate.trim();
  if (!isValidIsoDate(safeStart) || !isValidIsoDate(safeDue)) {
    return {
      startDate: safeStart,
      dueDate: safeDue,
      durationDays: 1,
      deltaDays: 0,
    };
  }

  const delta = Number.isFinite(rawDeltaDays) ? Math.trunc(rawDeltaDays) : 0;

  if (mode === 'move') {
    const startDate = addCalendarDaysIso(safeStart, delta);
    const dueDate = addCalendarDaysIso(safeDue, delta);
    const durationDays = Math.max(1, (diffCalendarDays(dueDate, startDate) ?? 0) + 1);
    return { startDate, dueDate, durationDays, deltaDays: delta };
  }

  if (mode === 'resize-start') {
    const candidateStart = addCalendarDaysIso(safeStart, delta);
    const startDate = candidateStart > safeDue ? safeDue : candidateStart;
    const effectiveDelta = diffCalendarDays(startDate, safeStart) ?? 0;
    const durationDays = Math.max(1, (diffCalendarDays(safeDue, startDate) ?? 0) + 1);
    return { startDate, dueDate: safeDue, durationDays, deltaDays: effectiveDelta };
  }

  // resize-end
  const candidateDue = addCalendarDaysIso(safeDue, delta);
  const dueDate = candidateDue < safeStart ? safeStart : candidateDue;
  const effectiveDelta = diffCalendarDays(dueDate, safeDue) ?? 0;
  const durationDays = Math.max(1, (diffCalendarDays(dueDate, safeStart) ?? 0) + 1);
  return { startDate: safeStart, dueDate, durationDays, deltaDays: effectiveDelta };
}

/**
 * Computes client-side live preview of rescheduling a task, its subtasks,
 * blocked successors, and blocked contractor orders using the shared `planReschedule` helper.
 */
export function buildGanttReschedulePreview(
  tasks: readonly Task[],
  taskId: string,
  newStartDate: string,
  newDueDate: string,
  statuses?: readonly TaskStatusOption[] | null,
  orders?: readonly ContractorOrderScheduleNode[] | null
): GanttReschedulePreview {
  const plan = planReschedule(tasks, taskId, newStartDate, newDueDate, {
    statuses,
    orders,
  });
  const changesById = new Map<string, TaskRescheduleChange>();
  const taskById = new Map<string, Task>();
  for (const t of tasks) {
    if (t && t.id) taskById.set(t.id, t);
  }

  const affectedItems: ReschedulePreviewItem[] = [];
  for (const change of plan.changes) {
    changesById.set(change.id, change);
    if (change.reason === 'self') continue;
    const original = taskById.get(change.id);
    if (!original) continue;
    affectedItems.push({
      id: change.id,
      code: original.code || original.id,
      title: original.title || 'Zadanie',
      reason: change.reason,
      oldStartDate: original.startDate,
      oldDueDate: original.dueDate,
      newStartDate: change.startDate,
      newDueDate: change.dueDate,
    });
  }

  const skippedById = new Map<string, TaskRescheduleSkipped>();
  const skippedItems: RescheduleSkippedItem[] = [];
  for (const item of plan.skipped) {
    skippedById.set(item.id, item);
    const original = taskById.get(item.id);
    if (!original) continue;
    skippedItems.push({
      id: item.id,
      code: original.code || original.id,
      title: original.title || 'Zadanie',
      reason: item.reason,
      reasonLabel: getTaskSkipReasonLabel(item.reason),
    });
  }

  const orderChanges = plan.orderChanges || [];
  const orderChangesById = new Map<string, OrderRescheduleChange>();
  for (const oc of orderChanges) {
    orderChangesById.set(oc.costId, oc);
  }
  const skippedOrders = plan.skippedOrders || [];
  const skippedOrderItems: RescheduleOrderSkippedItem[] = skippedOrders.map((so) => ({
    costId: so.costId,
    projectId: so.projectId,
    title: so.title,
    ...(so.contractorName ? { contractorName: so.contractorName } : {}),
    reason: so.reason,
    reasonLabel: getContractorOrderSkipReasonLabel(so.reason),
  }));

  const startTrimmed = newStartDate.trim();
  const dueTrimmed = newDueDate.trim();
  const diff =
    isValidIsoDate(startTrimmed) && isValidIsoDate(dueTrimmed)
      ? diffCalendarDays(dueTrimmed, startTrimmed)
      : null;
  const durationDays = diff !== null && diff >= 0 ? diff + 1 : null;

  return {
    changes: plan.changes,
    changesById,
    affectedItems,
    skipped: plan.skipped,
    skippedById,
    skippedItems,
    orderChanges,
    orderChangesById,
    skippedOrders,
    skippedOrderItems,
    warnings: plan.warnings,
    ...(plan.hasCycle ? { hasCycle: true } : {}),
    durationDays,
    error: plan.error,
  };
}

export function formatPolishDaysCount(days: number): string {
  const abs = Math.abs(Math.trunc(days));
  if (abs === 1) return `${days} dzień`;
  return `${days} dni`;
}

export function formatPolishDateRange(startDate: string, dueDate: string): string {
  if (startDate === dueDate) return startDate;
  return `${startDate} – ${dueDate}`;
}
