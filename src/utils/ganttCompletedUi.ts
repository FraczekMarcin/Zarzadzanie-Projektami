import type { Priority, Task, TaskStatusOption } from '../types/index.js';
import type { ContractorScheduleItem } from './contractors.js';
import { isTaskCancelled, isTaskCompleted } from './taskMeta.js';

export const SHOW_COMPLETED_TASKS_PREF_KEY = 'oph_pref_show_completed_tasks';

export function getShowCompletedTasksPreference(): boolean {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved = window.localStorage.getItem(SHOW_COMPLETED_TASKS_PREF_KEY);
      return saved === 'false' ? false : true;
    }
  } catch {}
  return true;
}

export function setShowCompletedTasksPreference(show: boolean): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(SHOW_COMPLETED_TASKS_PREF_KEY, show ? 'true' : 'false');
    }
  } catch {}
}

export function getContractorOrderKey(
  item: Pick<ContractorScheduleItem, 'projectId' | 'costId'>
): string {
  return `${item.projectId}::${item.costId}`;
}

export function isContractorScheduleItemOrderCompleted(
  item: Pick<ContractorScheduleItem, 'orderStatus' | 'kind'> | null | undefined
): boolean {
  if (!item) return false;
  return item.orderStatus === 'accepted' || item.kind === 'completed';
}

export function collectCompletedContractorOrderKeys(
  items: readonly Pick<ContractorScheduleItem, 'projectId' | 'costId' | 'orderStatus' | 'kind'>[]
): Set<string> {
  const keys = new Set<string>();
  for (const item of items) {
    if (!item || !item.projectId || !item.costId) continue;
    if (isContractorScheduleItemOrderCompleted(item)) {
      keys.add(getContractorOrderKey(item));
    }
  }
  return keys;
}

export interface FilterGanttTasksOptions {
  selectedProjectId: string | null;
  priorityFilter: Priority | 'all';
  showCancelledTasks: boolean;
  showCompletedTasks: boolean;
  taskStatuses?: readonly TaskStatusOption[] | null;
}

export function filterGanttVisibleTasks(
  tasks: readonly Task[],
  options: FilterGanttTasksOptions
): Task[] {
  const {
    selectedProjectId,
    priorityFilter,
    showCancelledTasks,
    showCompletedTasks,
    taskStatuses,
  } = options;
  return tasks.filter((task) => {
    if (selectedProjectId && task.projectId !== selectedProjectId) return false;
    if (priorityFilter !== 'all' && task.priority !== priorityFilter) return false;
    if (!showCancelledTasks && isTaskCancelled(task)) return false;
    if (!showCompletedTasks && isTaskCompleted(task, taskStatuses)) return false;
    return true;
  });
}

export interface FilterGanttContractorItemsOptions {
  showContractorItems: boolean;
  priorityFilter: Priority | 'all';
  showCompletedTasks: boolean;
  completedOrderKeys?: ReadonlySet<string>;
}

export function filterGanttVisibleContractorItems(
  items: readonly ContractorScheduleItem[],
  options: FilterGanttContractorItemsOptions
): ContractorScheduleItem[] {
  const { showContractorItems, priorityFilter, showCompletedTasks } = options;
  if (!showContractorItems || priorityFilter !== 'all') return [];
  if (showCompletedTasks) return [...items];
  const completedKeys = options.completedOrderKeys ?? collectCompletedContractorOrderKeys(items);
  return items.filter((item) => !completedKeys.has(getContractorOrderKey(item)));
}

export interface CountGanttCompletedItemsOptions {
  tasks: readonly Task[];
  contractorItems: readonly Pick<
    ContractorScheduleItem,
    'projectId' | 'costId' | 'orderStatus' | 'kind'
  >[];
  selectedProjectId: string | null;
  canViewContractors: boolean;
  taskStatuses?: readonly TaskStatusOption[] | null;
}

export interface GanttCompletedCounts {
  completedTasksCount: number;
  completedOrdersCount: number;
  totalCount: number;
}

export function countGanttCompletedItems(
  options: CountGanttCompletedItemsOptions
): GanttCompletedCounts {
  const { tasks, contractorItems, selectedProjectId, canViewContractors, taskStatuses } = options;
  let completedTasksCount = 0;
  for (const task of tasks) {
    if (selectedProjectId && task.projectId !== selectedProjectId) continue;
    if (isTaskCompleted(task, taskStatuses)) {
      completedTasksCount += 1;
    }
  }

  let completedOrdersCount = 0;
  if (canViewContractors) {
    const scoped = selectedProjectId
      ? contractorItems.filter((item) => item.projectId === selectedProjectId)
      : contractorItems;
    completedOrdersCount = collectCompletedContractorOrderKeys(scoped).size;
  }

  return {
    completedTasksCount,
    completedOrdersCount,
    totalCount: completedTasksCount + completedOrdersCount,
  };
}
