import type { Task, TaskStatusOption } from '../types/index.js';
import { addCalendarDaysIso, diffCalendarDays } from './deadlines.js';
import { isCancelledTask } from './progress.js';
import { isTaskCompleted } from './taskMeta.js';

export type TaskRescheduleReason = 'self' | 'subtask' | 'successor';

export interface TaskRescheduleChange {
  id: string;
  startDate: string;
  dueDate: string;
  reason: TaskRescheduleReason;
}

export interface PlanRescheduleOptions {
  statuses?: readonly TaskStatusOption[] | null;
}

export interface PlanRescheduleResult {
  changes: TaskRescheduleChange[];
  error?: string;
}

function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return diffCalendarDays(trimmed, trimmed) !== null;
}

function isLockedTask(
  task: Task | null | undefined,
  statuses?: readonly TaskStatusOption[] | null
): boolean {
  if (!task) return true;
  if (isCancelledTask(task)) return true;
  if (isTaskCompleted(task, statuses)) return true;
  return Number(task.progress) === 100;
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

/**
 * Pure calendar-day reschedule planner (Europe/Warsaw calendar dates YYYY-MM-DD,
 * DST-immune via UTC midnight arithmetic in `deadlines.ts`).
 *
 * Rules:
 * - Self: validates dates (YYYY-MM-DD, start <= due) and rejects cancelled/closed/100% tasks.
 * - Subtasks (all descendants by parentId in same project):
 *   - Pure shift (unchanged duration): shifts all non-locked descendants by deltaStart, keeping duration.
 *   - Edge resize (changed duration): clamps non-locked descendants outside [newStart, newDue]
 *     to that range (minimum 1 calendar day); descendants already inside stay unchanged.
 * - Successors (blocked by root or by any changed subtask, cascading):
 *   - Shifts by predecessor's deltaEnd keeping own duration; protected by visited set against cycles.
 * - Cancelled, closed (`done` / `isClosed`), and 100% tasks are never modified and stop propagation.
 */
export function planReschedule(
  tasks: readonly Task[],
  taskId: string,
  newStartDate: string,
  newDueDate: string,
  options: PlanRescheduleOptions = {}
): PlanRescheduleResult {
  if (!Array.isArray(tasks) || typeof taskId !== 'string' || !taskId.trim()) {
    return { changes: [], error: 'Nie znaleziono zadania.' };
  }

  const cleanTaskId = taskId.trim();
  const rootTask = tasks.find((t) => t && t.id === cleanTaskId);
  if (!rootTask) {
    return { changes: [], error: `Zadanie o ID "${cleanTaskId}" nie zostało znalezione.` };
  }

  if (!isValidIsoDate(newStartDate)) {
    return {
      changes: [],
      error: 'Nieprawidłowy format daty rozpoczęcia (wymagany YYYY-MM-DD).',
    };
  }
  if (!isValidIsoDate(newDueDate)) {
    return {
      changes: [],
      error: 'Nieprawidłowy format daty zakończenia (wymagany YYYY-MM-DD).',
    };
  }

  const cleanNewStart = newStartDate.trim();
  const cleanNewDue = newDueDate.trim();
  if (diffCalendarDays(cleanNewDue, cleanNewStart)! < 0) {
    return {
      changes: [],
      error: 'Data rozpoczęcia nie może być późniejsza niż data zakończenia.',
    };
  }

  const statuses = options.statuses;
  if (isLockedTask(rootTask, statuses)) {
    return {
      changes: [],
      error: 'Nie można przesuwać terminów zadania anulowanego lub ukończonego.',
    };
  }

  if (!isValidIsoDate(rootTask.startDate) || !isValidIsoDate(rootTask.dueDate)) {
    return {
      changes: [],
      error: 'Zadanie nie ma poprawnych dat początkowych (wymagany format YYYY-MM-DD).',
    };
  }

  const oldRootStart = rootTask.startDate.trim();
  const oldRootDue = rootTask.dueDate.trim();
  const deltaStart = diffCalendarDays(cleanNewStart, oldRootStart)!;
  const deltaEnd = diffCalendarDays(cleanNewDue, oldRootDue)!;

  if (deltaStart === 0 && deltaEnd === 0) {
    return { changes: [] };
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

      // Cancelled/closed/100% subtasks are never modified and stop propagation
      if (isLockedTask(child, statuses)) {
        visitedForCascade.add(child.id);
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

  while (cascadeQueue.length > 0) {
    const current = cascadeQueue.shift()!;
    if (current.deltaEnd === 0) continue;

    const successors = successorsByBlocker.get(current.id) || [];
    for (const successor of successors) {
      if (visitedForCascade.has(successor.id)) continue;
      visitedForCascade.add(successor.id);

      // Cancelled/closed/100% successors are never modified and stop propagation
      if (isLockedTask(successor, statuses)) {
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
        cascadeQueue.push({ id: successor.id, deltaEnd: current.deltaEnd });
      }
    }
  }

  return { changes };
}
