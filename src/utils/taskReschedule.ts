import type { Task, TaskStatusOption } from '../types/index.js';
import { addCalendarDaysIso, diffCalendarDays } from './deadlines.js';
import { isCancelledTask } from './progress.js';
import { getDefaultTaskStatusId, isTaskCompleted } from './taskMeta.js';

export type TaskRescheduleReason = 'self' | 'subtask' | 'successor';
export type TaskLockReason = 'zakonczone' | 'termin_urzedowy_rozpoczete';
export type TaskRescheduleSkipReason = TaskLockReason | 'anulowane';
export type ContractorOrderLockReason = 'zakonczone' | 'oplacone';

export interface ContractorOrderScheduleNode {
  costId: string;
  projectId: string;
  title: string;
  contractorName?: string;
  orderStatus?: string;
  isPaid?: boolean;
  status?: string;
  orderedAt?: string;
  deliveryDueDate?: string;
  blockingTaskIds?: readonly string[];
}

export interface OrderRescheduleChange {
  costId: string;
  projectId: string;
  title: string;
  contractorName?: string;
  oldOrderedAt?: string;
  oldDeliveryDueDate?: string;
  orderedAt?: string;
  deliveryDueDate?: string;
  blockingTaskId: string;
}

export interface OrderRescheduleSkipped {
  costId: string;
  projectId: string;
  title: string;
  contractorName?: string;
  reason: ContractorOrderLockReason;
}

export interface TaskRescheduleChange {
  id: string;
  startDate: string;
  dueDate: string;
  reason: TaskRescheduleReason;
}

export interface TaskRescheduleSkipped {
  id: string;
  reason: TaskRescheduleSkipReason;
}

export interface TaskRescheduleWarning {
  predecessorId: string;
  successorId: string;
  predecessorNewDueDate: string;
  successorStartDate: string;
  message: string;
}

export interface PlanRescheduleOptions {
  statuses?: readonly TaskStatusOption[] | null;
  orders?: readonly ContractorOrderScheduleNode[] | null;
}

export interface PlanRescheduleResult {
  changes: TaskRescheduleChange[];
  skipped: TaskRescheduleSkipped[];
  warnings: TaskRescheduleWarning[];
  orderChanges?: OrderRescheduleChange[];
  skippedOrders?: OrderRescheduleSkipped[];
  hasCycle?: boolean;
  error?: string;
}

const UNSTARTED_STATUS_IDS = new Set(['to_do', 'waiting', 'blocked']);

function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return diffCalendarDays(trimmed, trimmed) !== null;
}

/**
 * Determines whether a non-cancelled task has been started:
 * progress > 0 OR status other than unstarted ('to_do', 'waiting', 'blocked', or default status).
 */
export function isTaskStarted(
  task: Pick<Task, 'status' | 'progress'> | null | undefined,
  statuses?: readonly TaskStatusOption[] | null
): boolean {
  if (!task || isCancelledTask(task)) return false;
  const progressNum = Number(task.progress);
  if (Number.isFinite(progressNum) && progressNum > 0) return true;
  const statusId = typeof task.status === 'string' ? task.status.trim() : '';
  if (!statusId) return false;
  if (UNSTARTED_STATUS_IDS.has(statusId)) return false;
  const defaultStatusId = getDefaultTaskStatusId(statuses);
  if (statusId === defaultStatusId) return false;
  return true;
}

/**
 * Returns lock reason for tasks whose dates must never be moved in Gantt/reschedule:
 * - 'zakonczone': completed status (done / isClosed) or progress === 100
 * - 'termin_urzedowy_rozpoczete': official deadline task that has already started
 * Cancelled tasks return null here because they are handled separately as 'anulowane'.
 */
export function isTaskLocked(
  task: Pick<Task, 'status' | 'progress' | 'isOfficialDeadline'> | null | undefined,
  statuses?: readonly TaskStatusOption[] | null
): TaskLockReason | null {
  if (!task || isCancelledTask(task)) return null;
  if (isTaskCompleted(task, statuses) || Number(task.progress) === 100) {
    return 'zakonczone';
  }
  if (Boolean(task.isOfficialDeadline) && isTaskStarted(task, statuses)) {
    return 'termin_urzedowy_rozpoczete';
  }
  return null;
}

export function getTaskLockErrorMessage(reason: TaskLockReason): string {
  if (reason === 'zakonczone') {
    return 'Zadanie zakończone nie może być przesunięte.';
  }
  return 'Zadanie z terminem urzędowym, które jest rozpoczęte, nie może być przesunięte.';
}

export function getTaskLockBarLabel(reason: TaskLockReason): string {
  if (reason === 'zakonczone') {
    return 'Zakończone – nie można przesunąć';
  }
  return 'Termin urzędowy (rozpoczęte) – nie można przesunąć';
}

export function getTaskSkipReasonLabel(reason: TaskRescheduleSkipReason): string {
  if (reason === 'zakonczone') return 'Zakończone';
  if (reason === 'termin_urzedowy_rozpoczete') {
    return 'Termin urzędowy (rozpoczęte)';
  }
  return 'Anulowane';
}

export function isContractorOrderLocked(
  order: Pick<ContractorOrderScheduleNode, 'orderStatus' | 'isPaid' | 'status'> | null | undefined
): ContractorOrderLockReason | null {
  if (!order) return null;
  if (order.orderStatus === 'accepted') return 'zakonczone';
  if (order.isPaid === true || order.status === 'paid') return 'oplacone';
  return null;
}

export function getContractorOrderLockErrorMessage(reason: ContractorOrderLockReason): string {
  if (reason === 'zakonczone') {
    return 'Zakończone zamówienie nie może być przesunięte.';
  }
  return 'Opłacone zamówienie nie może być przesunięte.';
}

export function getContractorOrderLockBarLabel(reason: ContractorOrderLockReason): string {
  if (reason === 'zakonczone') {
    return 'Zakończone – nie można przesunąć';
  }
  return 'Opłacone – nie można przesunąć';
}

export function getContractorOrderSkipReasonLabel(reason: ContractorOrderLockReason): string {
  return reason === 'zakonczone' ? 'Zakończone' : 'Opłacone';
}

function getBlockerIds(task: Task | null | undefined): string[] {
  if (!task) return [];
  const raw = Array.isArray(task.blockingTaskIds)
    ? task.blockingTaskIds
    : Array.isArray(task.dependencies)
      ? task.dependencies
      : [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function sameProjectScope(a: Task, b: Task): boolean {
  const pidA = typeof a.projectId === 'string' ? a.projectId.trim() : '';
  const pidB = typeof b.projectId === 'string' ? b.projectId.trim() : '';
  return pidA === pidB;
}

function formatTaskRef(task: Task): string {
  const label = task.code ? `[${task.code}]` : `[${task.id}]`;
  return task.title ? `${label} „${task.title}”` : label;
}

/**
 * Pure calendar-day reschedule planner (Europe/Warsaw calendar dates YYYY-MM-DD,
 * DST-immune via UTC midnight arithmetic in `deadlines.ts`).
 *
 * Rules:
 * - Self: validates dates (YYYY-MM-DD, start <= due) and rejects cancelled/completed/100%
 *   and started official-deadline tasks with exact Polish error messages.
 * - Subtasks (all descendants by parentId in same project):
 *   - Pure shift (unchanged duration): shifts all non-locked descendants by deltaStart, keeping duration.
 *   - Edge resize (changed duration): clamps non-locked descendants outside [newStart, newDue]
 *     to that range (minimum 1 calendar day); descendants already inside stay unchanged.
 * - Successors (blocked by root or by any changed subtask, cascading):
 *   - Shifts by predecessor's deltaEnd keeping own duration; protected by visited set against cycles.
 * - Cancelled, completed (`done` / `isClosed` / `progress === 100`), and started official-deadline
 *   tasks are never modified, stop propagation, and are reported in `skipped`.
 * - If a locked successor starts before a moved predecessor's new end date, a text warning is
 *   added to `warnings` without blocking the reschedule.
 */
export function planReschedule(
  tasks: readonly Task[],
  taskId: string,
  newStartDate: string,
  newDueDate: string,
  options: PlanRescheduleOptions = {}
): PlanRescheduleResult {
  if (!Array.isArray(tasks) || typeof taskId !== 'string' || !taskId.trim()) {
    return { changes: [], skipped: [], warnings: [], error: 'Nie znaleziono zadania.' };
  }

  const cleanTaskId = taskId.trim();
  const rootTask = tasks.find((t) => t && t.id === cleanTaskId);
  if (!rootTask) {
    return {
      changes: [],
      skipped: [],
      warnings: [],
      error: `Zadanie o ID "${cleanTaskId}" nie zostało znalezione.`,
    };
  }

  if (!isValidIsoDate(newStartDate)) {
    return {
      changes: [],
      skipped: [],
      warnings: [],
      error: 'Nieprawidłowy format daty rozpoczęcia (wymagany YYYY-MM-DD).',
    };
  }
  if (!isValidIsoDate(newDueDate)) {
    return {
      changes: [],
      skipped: [],
      warnings: [],
      error: 'Nieprawidłowy format daty zakończenia (wymagany YYYY-MM-DD).',
    };
  }

  const cleanNewStart = newStartDate.trim();
  const cleanNewDue = newDueDate.trim();
  if (diffCalendarDays(cleanNewDue, cleanNewStart)! < 0) {
    return {
      changes: [],
      skipped: [],
      warnings: [],
      error: 'Data rozpoczęcia nie może być późniejsza niż data zakończenia.',
    };
  }

  const statuses = options.statuses;
  if (isCancelledTask(rootTask)) {
    return {
      changes: [],
      skipped: [],
      warnings: [],
      error: 'Nie można przesuwać terminów zadania anulowanego.',
    };
  }

  const rootLockReason = isTaskLocked(rootTask, statuses);
  if (rootLockReason) {
    return {
      changes: [],
      skipped: [],
      warnings: [],
      error: getTaskLockErrorMessage(rootLockReason),
    };
  }

  if (!isValidIsoDate(rootTask.startDate) || !isValidIsoDate(rootTask.dueDate)) {
    return {
      changes: [],
      skipped: [],
      warnings: [],
      error: 'Zadanie nie ma poprawnych dat początkowych (wymagany format YYYY-MM-DD).',
    };
  }

  const oldRootStart = rootTask.startDate.trim();
  const oldRootDue = rootTask.dueDate.trim();
  const deltaStart = diffCalendarDays(cleanNewStart, oldRootStart)!;
  const deltaEnd = diffCalendarDays(cleanNewDue, oldRootDue)!;

  if (deltaStart === 0 && deltaEnd === 0) {
    return { changes: [], skipped: [], warnings: [] };
  }

  const oldDuration = diffCalendarDays(oldRootDue, oldRootStart)! + 1;
  const newDuration = diffCalendarDays(cleanNewDue, cleanNewStart)! + 1;
  const isPureShift = newDuration === oldDuration;

  const projectTasks = tasks.filter((t) => t && t.id && sameProjectScope(t, rootTask));
  const byId = new Map<string, Task>();
  const childrenByParent = new Map<string, Task[]>();
  const successorsByBlocker = new Map<string, Task[]>();

  for (const t of projectTasks) {
    byId.set(t.id, t);
  }

  for (const t of projectTasks) {
    const parentId = typeof t.parentId === 'string' ? t.parentId.trim() : '';
    if (parentId && parentId !== t.id && byId.has(parentId)) {
      const list = childrenByParent.get(parentId);
      if (list) {
        list.push(t);
      } else {
        childrenByParent.set(parentId, [t]);
      }
    }

    for (const blockerId of getBlockerIds(t)) {
      if (blockerId === t.id || !byId.has(blockerId)) continue;
      const list = successorsByBlocker.get(blockerId);
      if (list) {
        list.push(t);
      } else {
        successorsByBlocker.set(blockerId, [t]);
      }
    }
  }

  const changes: TaskRescheduleChange[] = [
    {
      id: rootTask.id,
      startDate: cleanNewStart,
      dueDate: cleanNewDue,
      reason: 'self',
    },
  ];
  const skipped: TaskRescheduleSkipped[] = [];
  const skippedIds = new Set<string>();
  const recordSkipped = (id: string, reason: TaskRescheduleSkipReason) => {
    if (skippedIds.has(id)) return;
    skippedIds.add(id);
    skipped.push({ id, reason });
  };

  const visitedForCascade = new Set<string>([rootTask.id]);
  const cascadeSeeds: Array<{ id: string; deltaEnd: number }> = [];
  if (deltaEnd !== 0) {
    cascadeSeeds.push({ id: rootTask.id, deltaEnd });
  }

  // Step 1: Traverse descendants (subtasks) by parentId
  const visitedDescendants = new Set<string>([rootTask.id]);
  const descendantQueue: string[] = [rootTask.id];

  while (descendantQueue.length > 0) {
    const parentId = descendantQueue.shift()!;
    const children = childrenByParent.get(parentId) || [];

    for (const child of children) {
      if (visitedDescendants.has(child.id)) continue;
      visitedDescendants.add(child.id);

      // Cancelled/completed/100%/started-official-deadline subtasks are never modified and stop propagation
      if (isCancelledTask(child)) {
        visitedForCascade.add(child.id);
        recordSkipped(child.id, 'anulowane');
        continue;
      }
      const childLockReason = isTaskLocked(child, statuses);
      if (childLockReason) {
        visitedForCascade.add(child.id);
        recordSkipped(child.id, childLockReason);
        continue;
      }

      if (isValidIsoDate(child.startDate) && isValidIsoDate(child.dueDate)) {
        const subOldStart = child.startDate.trim();
        const subOldDue = child.dueDate.trim();
        let subNewStart = subOldStart;
        let subNewDue = subOldDue;

        if (isPureShift) {
          subNewStart = addCalendarDaysIso(subOldStart, deltaStart);
          subNewDue = addCalendarDaysIso(subOldDue, deltaStart);
        } else {
          subNewStart = subOldStart < cleanNewStart ? cleanNewStart : subOldStart;
          subNewDue = subOldDue > cleanNewDue ? cleanNewDue : subOldDue;
          if (subNewStart > subNewDue) {
            if (subOldDue < cleanNewStart) {
              subNewStart = cleanNewStart;
              subNewDue = cleanNewStart;
            } else {
              subNewStart = cleanNewDue;
              subNewDue = cleanNewDue;
            }
          }
        }

        if (subNewStart !== subOldStart || subNewDue !== subOldDue) {
          changes.push({
            id: child.id,
            startDate: subNewStart,
            dueDate: subNewDue,
            reason: 'subtask',
          });
          visitedForCascade.add(child.id);
          const subDeltaEnd = diffCalendarDays(subNewDue, subOldDue)!;
          if (subDeltaEnd !== 0) {
            cascadeSeeds.push({ id: child.id, deltaEnd: subDeltaEnd });
          }
        }
      }

      descendantQueue.push(child.id);
    }
  }

  // Step 2: Cascade shifts to blocked successors (BFS with visited set for cycle protection)
  const cascadeQueue: Array<{ id: string; deltaEnd: number }> = [...cascadeSeeds];
  const deltaEndByTaskId = new Map<string, number>();
  for (const ch of changes) {
    const tOrig = byId.get(ch.id);
    if (tOrig && isValidIsoDate(tOrig.dueDate) && isValidIsoDate(ch.dueDate)) {
      deltaEndByTaskId.set(ch.id, diffCalendarDays(ch.dueDate.trim(), tOrig.dueDate.trim())!);
    }
  }
  let hasCycle = false;
  const cycleWarningIds = new Set<string>();

  while (cascadeQueue.length > 0) {
    const current = cascadeQueue.shift()!;
    if (current.deltaEnd === 0) continue;

    const successors = successorsByBlocker.get(current.id) || [];
    for (const successor of successors) {
      if (visitedForCascade.has(successor.id)) {
        // Wykrycie cyklu w zależnościach (np. A -> B -> A)
        if (!cycleWarningIds.has(successor.id) && successor.id === rootTask.id) {
          hasCycle = true;
          cycleWarningIds.add(successor.id);
        }
        continue;
      }
      visitedForCascade.add(successor.id);

      // Cancelled/completed/100%/started-official-deadline successors are never modified and stop propagation
      if (isCancelledTask(successor)) {
        recordSkipped(successor.id, 'anulowane');
        continue;
      }
      const succLockReason = isTaskLocked(successor, statuses);
      if (succLockReason) {
        recordSkipped(successor.id, succLockReason);
        continue;
      }

      if (!isValidIsoDate(successor.startDate) || !isValidIsoDate(successor.dueDate)) {
        continue;
      }

      const succOldStart = successor.startDate.trim();
      const succOldDue = successor.dueDate.trim();
      const succNewStart = addCalendarDaysIso(succOldStart, current.deltaEnd);
      const succNewDue = addCalendarDaysIso(succOldDue, current.deltaEnd);

      if (succNewStart !== succOldStart || succNewDue !== succOldDue) {
        changes.push({
          id: successor.id,
          startDate: succNewStart,
          dueDate: succNewDue,
          reason: 'successor',
        });
        deltaEndByTaskId.set(successor.id, current.deltaEnd);
        cascadeQueue.push({ id: successor.id, deltaEnd: current.deltaEnd });
      }
    }
  }

  // Step 3: Detect dependency conflicts where a locked successor starts before a moved predecessor's new end
  const warnings: TaskRescheduleWarning[] = [];
  const seenWarnings = new Set<string>();

  if (hasCycle) {
    warnings.push({
      predecessorId: rootTask.id,
      successorId: rootTask.id,
      predecessorNewDueDate: cleanNewDue,
      successorStartDate: cleanNewStart,
      message: `Wykryto cykl zależności wokół zadania ${formatTaskRef(rootTask)} — przerwano zapętlenie kaskady terminów.`,
    });
  }

  for (const ch of changes) {
    const predTask = byId.get(ch.id);
    if (!predTask || !isValidIsoDate(ch.dueDate)) continue;
    const predNewDue = ch.dueDate.trim();
    const successors = successorsByBlocker.get(ch.id) || [];

    for (const succ of successors) {
      const succLockReason = isTaskLocked(succ, statuses);
      if (!succLockReason) continue;
      if (!isValidIsoDate(succ.startDate)) continue;
      const succStart = succ.startDate.trim();
      if (succStart >= predNewDue) continue;

      const warnKey = `${predTask.id}->${succ.id}`;
      if (seenWarnings.has(warnKey)) continue;
      seenWarnings.add(warnKey);

      const lockText =
        succLockReason === 'zakonczone'
          ? 'zakończone'
          : 'z terminem urzędowym (rozpoczęte)';
      warnings.push({
        predecessorId: predTask.id,
        successorId: succ.id,
        predecessorNewDueDate: predNewDue,
        successorStartDate: succStart,
        message: `Konflikt z zależnością: ${formatTaskRef(succ)} (${lockText}) rozpoczyna się ${succStart}, przed nowym końcem ${formatTaskRef(predTask)} (${predNewDue}). Zadanie nie zostanie przesunięte.`,
      });
    }
  }

  // Step 4: Cascade shifts to contractor orders blocked by moved tasks in the same project (P170)
  const rawOrders = Array.isArray(options.orders) ? options.orders : null;
  let orderChanges: OrderRescheduleChange[] | undefined;
  let skippedOrders: OrderRescheduleSkipped[] | undefined;

  if (rawOrders && rawOrders.length > 0) {
    orderChanges = [];
    skippedOrders = [];
    const rootProjectId = typeof rootTask.projectId === 'string' ? rootTask.projectId.trim() : '';
    const changedTaskDueById = new Map<string, string>();
    for (const ch of changes) {
      if (isValidIsoDate(ch.dueDate)) {
        changedTaskDueById.set(ch.id, ch.dueDate.trim());
      }
    }

    const seenOrders = new Set<string>();
    for (const order of rawOrders) {
      if (!order || !order.costId) continue;
      const orderProjectId = typeof order.projectId === 'string' ? order.projectId.trim() : '';
      if (orderProjectId !== rootProjectId) continue;
      if (seenOrders.has(order.costId)) continue;

      const rawBlockers = Array.isArray(order.blockingTaskIds) ? order.blockingTaskIds : [];
      if (rawBlockers.length === 0) continue;

      const matchingMovedBlockers: Array<{ taskId: string; deltaEnd: number; newDue: string }> = [];
      const seenBlockers = new Set<string>();
      for (const rawId of rawBlockers) {
        if (typeof rawId !== 'string') continue;
        const bid = rawId.trim();
        if (!bid || seenBlockers.has(bid)) continue;
        seenBlockers.add(bid);
        const deltaEnd = deltaEndByTaskId.get(bid);
        const newDue = changedTaskDueById.get(bid);
        if (deltaEnd !== undefined && deltaEnd !== 0 && newDue) {
          matchingMovedBlockers.push({ taskId: bid, deltaEnd, newDue });
        }
      }

      if (matchingMovedBlockers.length === 0) continue;
      seenOrders.add(order.costId);

      // Wybierz blokujące o największym przesunięciu (tie-break: najpóźniejszy nowy koniec)
      matchingMovedBlockers.sort((a, b) => {
        if (b.deltaEnd !== a.deltaEnd) return b.deltaEnd - a.deltaEnd;
        return b.newDue.localeCompare(a.newDue);
      });
      const chosenBlocker = matchingMovedBlockers[0];

      const lockReason = isContractorOrderLocked(order);
      const oldOrderedAt = isValidIsoDate(order.orderedAt) ? order.orderedAt.trim() : undefined;
      const oldDeliveryDueDate = isValidIsoDate(order.deliveryDueDate)
        ? order.deliveryDueDate.trim()
        : undefined;

      if (lockReason) {
        skippedOrders.push({
          costId: order.costId,
          projectId: orderProjectId,
          title: order.title || 'Zamówienie',
          ...(order.contractorName ? { contractorName: order.contractorName } : {}),
          reason: lockReason,
        });
        const orderStart = oldOrderedAt || oldDeliveryDueDate;
        const predTask = byId.get(chosenBlocker.taskId);
        if (orderStart && predTask && orderStart < chosenBlocker.newDue) {
          const warnKey = `${predTask.id}->order:${order.costId}`;
          if (!seenWarnings.has(warnKey)) {
            seenWarnings.add(warnKey);
            const lockLabel = lockReason === 'zakonczone' ? 'zakończone' : 'opłacone';
            warnings.push({
              predecessorId: predTask.id,
              successorId: `order:${order.costId}`,
              predecessorNewDueDate: chosenBlocker.newDue,
              successorStartDate: orderStart,
              message: `Konflikt z zależnością: zamówienie „${order.title}” (${lockLabel}) rozpoczyna się ${orderStart}, przed nowym końcem ${formatTaskRef(predTask)} (${chosenBlocker.newDue}). Zamówienie nie zostanie przesunięte.`,
            });
          }
        }
        continue;
      }

      if (!oldOrderedAt && !oldDeliveryDueDate) {
        continue;
      }

      const newOrderedAt = oldOrderedAt
        ? addCalendarDaysIso(oldOrderedAt, chosenBlocker.deltaEnd)
        : undefined;
      const newDeliveryDueDate = oldDeliveryDueDate
        ? addCalendarDaysIso(oldDeliveryDueDate, chosenBlocker.deltaEnd)
        : undefined;

      if (newOrderedAt !== oldOrderedAt || newDeliveryDueDate !== oldDeliveryDueDate) {
        orderChanges.push({
          costId: order.costId,
          projectId: orderProjectId,
          title: order.title || 'Zamówienie',
          ...(order.contractorName ? { contractorName: order.contractorName } : {}),
          ...(oldOrderedAt ? { oldOrderedAt } : {}),
          ...(oldDeliveryDueDate ? { oldDeliveryDueDate } : {}),
          ...(newOrderedAt ? { orderedAt: newOrderedAt } : {}),
          ...(newDeliveryDueDate ? { deliveryDueDate: newDeliveryDueDate } : {}),
          blockingTaskId: chosenBlocker.taskId,
        });
      }
    }
  }

  return {
    changes,
    skipped,
    warnings,
    ...(orderChanges !== undefined ? { orderChanges } : {}),
    ...(skippedOrders !== undefined ? { skippedOrders } : {}),
    ...(hasCycle ? { hasCycle: true } : {}),
  };
}
