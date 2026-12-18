import type { Task, TaskStatusOption } from '../types/index.js';
import { isTaskCancelled, isTaskCompleted } from './taskMeta.js';

export const SHOW_CANCELLED_TASKS_PREF_KEY = 'oph_pref_show_cancelled_tasks';

export function getShowCancelledTasksPreference(): boolean {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved = window.localStorage.getItem(SHOW_CANCELLED_TASKS_PREF_KEY);
      return saved === 'false' ? false : true;
    }
  } catch {}
  return true;
}

export function setShowCancelledTasksPreference(show: boolean): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(SHOW_CANCELLED_TASKS_PREF_KEY, show ? 'true' : 'false');
    }
  } catch {}
}

export function formatTaskCancelledDate(
  task: Partial<Pick<Task, 'cancelledAt' | 'updatedAt' | 'dueDate'>> | null | undefined
): string {
  if (!task) return '—';
  const candidates = [task.cancelledAt, task.updatedAt, task.dueDate];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
      return trimmed.slice(0, 10);
    }
  }
  return '—';
}

function getTaskBlockerIds(task: Task | null | undefined): string[] {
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

export interface TaskCancelPreview {
  subtasksCount: number;
  subtaskIds: string[];
  unblockedCount: number;
  unblockedTaskIds: string[];
}

export function computeTaskCancelPreview(
  task: Task | null | undefined,
  allTasks: readonly Task[],
  statuses?: readonly TaskStatusOption[] | null
): TaskCancelPreview {
  if (!task || !task.id) {
    return {
      subtasksCount: 0,
      subtaskIds: [],
      unblockedCount: 0,
      unblockedTaskIds: [],
    };
  }

  const projectTasks = allTasks.filter((t) => t && t.id && t.projectId === task.projectId);
  const projectById = new Map<string, Task>();
  for (const t of projectTasks) {
    projectById.set(t.id, t);
  }

  // Cykloodporny BFS po potomkach w tym samym projekcie
  const descendants: Task[] = [];
  const visited = new Set<string>([task.id]);
  const queue: string[] = [task.id];

  while (queue.length > 0) {
    const currParentId = queue.shift()!;
    for (const candidate of projectTasks) {
      if (visited.has(candidate.id)) continue;
      const pId = typeof candidate.parentId === 'string' ? candidate.parentId.trim() : '';
      if (pId === currParentId) {
        visited.add(candidate.id);
        descendants.push(candidate);
        queue.push(candidate.id);
      }
    }
  }

  const subtaskIds = descendants
    .filter((child) => !isTaskCancelled(child) && !isTaskCompleted(child, statuses))
    .map((child) => child.id);

  const cancelledNowSet = new Set<string>([task.id, ...subtaskIds]);

  const unblockedTaskIds: string[] = [];
  for (const candidate of projectTasks) {
    if (cancelledNowSet.has(candidate.id)) continue;
    if (isTaskCancelled(candidate) || isTaskCompleted(candidate, statuses)) continue;
    if (candidate.status !== 'blocked') continue;

    const blockerIds = getTaskBlockerIds(candidate);
    if (blockerIds.length === 0) continue;

    const touchesCancelledNow = blockerIds.some((bId) => cancelledNowSet.has(bId));
    if (!touchesCancelledNow) continue;

    const allBlockersSatisfied = blockerIds.every((bId) => {
      if (cancelledNowSet.has(bId)) return true;
      const blockerTask = projectById.get(bId);
      if (!blockerTask) return true;
      return isTaskCancelled(blockerTask) || isTaskCompleted(blockerTask, statuses);
    });

    if (allBlockersSatisfied) {
      unblockedTaskIds.push(candidate.id);
    }
  }

  return {
    subtasksCount: subtaskIds.length,
    subtaskIds,
    unblockedCount: unblockedTaskIds.length,
    unblockedTaskIds,
  };
}

export interface TaskRestorePreview {
  subtasksToRestoreCount: number;
  subtaskIdsToRestore: string[];
  blockedByCancelledParent: Task | null;
}

export function computeTaskRestorePreview(
  task: Task | null | undefined,
  allTasks: readonly Task[]
): TaskRestorePreview {
  if (!task || !task.id) {
    return {
      subtasksToRestoreCount: 0,
      subtaskIdsToRestore: [],
      blockedByCancelledParent: null,
    };
  }

  const parentCascadeId =
    typeof task.cancelledWithParentId === 'string' ? task.cancelledWithParentId.trim() : '';
  const cascadeParent = parentCascadeId
    ? allTasks.find((t) => t && t.id === parentCascadeId) || null
    : null;
  const blockedByCancelledParent =
    cascadeParent && isTaskCancelled(cascadeParent) ? cascadeParent : null;

  const projectTasks = allTasks.filter((t) => t && t.id && t.projectId === task.projectId);
  const visited = new Set<string>([task.id]);
  const queue: string[] = [task.id];
  const subtaskIdsToRestore: string[] = [];

  while (queue.length > 0) {
    const currParentId = queue.shift()!;
    for (const candidate of projectTasks) {
      if (visited.has(candidate.id)) continue;
      const pId = typeof candidate.parentId === 'string' ? candidate.parentId.trim() : '';
      if (pId === currParentId) {
        visited.add(candidate.id);
        if (isTaskCancelled(candidate) && candidate.cancelledWithParentId === task.id) {
          subtaskIdsToRestore.push(candidate.id);
        }
        queue.push(candidate.id);
      }
    }
  }

  return {
    subtasksToRestoreCount: subtaskIdsToRestore.length,
    subtaskIdsToRestore,
    blockedByCancelledParent,
  };
}
