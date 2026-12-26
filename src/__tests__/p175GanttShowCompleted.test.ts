import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  SHOW_COMPLETED_TASKS_PREF_KEY,
  countGanttCompletedItems,
  filterGanttVisibleContractorItems,
  filterGanttVisibleTasks,
  getShowCompletedTasksPreference,
  setShowCompletedTasksPreference,
} from '../utils/ganttCompletedUi.js';
import { clearOphStorageOnLogout } from '../utils/variableSettings.js';
import type { ContractorScheduleItem } from '../utils/contractors.js';
import type { Task, TaskStatusOption } from '../types/index.js';

function makeTask(overrides: Partial<Task> & Pick<Task, 'id' | 'projectId'>): Task {
  return {
    code: overrides.id.toUpperCase(),
    title: `Zadanie ${overrides.id}`,
    description: '',
    assigneeId: 'u1',
    reporterId: 'u1',
    status: 'in_progress',
    priority: 'normal',
    type: 'task',
    progress: 0,
    startDate: '2026-05-01',
    dueDate: '2026-05-05',
    durationDays: 5,
    dependencies: [],
    createdAt: '2026-05-01T08:00:00.000Z',
    updatedAt: '2026-05-01T08:00:00.000Z',
    ...overrides,
  };
}

function makeContractorItem(
  overrides: Partial<ContractorScheduleItem> &
    Pick<ContractorScheduleItem, 'id' | 'projectId' | 'costId' | 'kind'>
): ContractorScheduleItem {
  return {
    label: overrides.kind,
    projectKey: overrides.projectId.toUpperCase(),
    projectName: `Projekt ${overrides.projectId}`,
    contractorId: 'ctr-1',
    contractorName: 'Geodezja Test',
    title: `Zamówienie ${overrides.costId}`,
    startDate: '2026-05-02',
    dueDate: '2026-05-06',
    isPoint: overrides.kind !== 'execution',
    hasFinanceView: true,
    ...overrides,
  };
}

describe('P175: Pokaż zakończone (N) w harmonogramie Gantta', () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    const mockStorage = {
      get length() {
        return store.size;
      },
      clear: () => store.clear(),
      getItem: (key: string) => store.get(key) ?? null,
      key: (index: number) => Array.from(store.keys())[index] ?? null,
      removeItem: (key: string) => {
        store.delete(key);
      },
      setItem: (key: string, value: string) => {
        store.set(key, String(value));
      },
    };
    vi.stubGlobal('window', { localStorage: mockStorage });
  });

  it('domyślna wartość preferencji wynosi true, zapisuje się w oph_pref_* i przetrwa wylogowanie', () => {
    expect(SHOW_COMPLETED_TASKS_PREF_KEY.startsWith('oph_pref_')).toBe(true);
    expect(getShowCompletedTasksPreference()).toBe(true);

    setShowCompletedTasksPreference(false);
    expect(window.localStorage.getItem(SHOW_COMPLETED_TASKS_PREF_KEY)).toBe('false');
    expect(getShowCompletedTasksPreference()).toBe(false);

    window.localStorage.setItem('oph_temp_session_flag', '1');
    clearOphStorageOnLogout(window.localStorage);

    expect(window.localStorage.getItem('oph_temp_session_flag')).toBeNull();
    expect(window.localStorage.getItem(SHOW_COMPLETED_TASKS_PREF_KEY)).toBe('false');
    expect(getShowCompletedTasksPreference()).toBe(false);

    // Błąd odczytu/zapisu localStorage -> bezpieczny fallback
    vi.stubGlobal('window', {
      localStorage: {
        getItem: () => {
          throw new Error('blocked');
        },
        setItem: () => {
          throw new Error('quota');
        },
      },
    });
    expect(getShowCompletedTasksPreference()).toBe(true);
    expect(() => setShowCompletedTasksPreference(false)).not.toThrow();
  });

  it('filtruje zakończone zadania przez isTaskCompleted (w tym własne statusy zamknięte) i zostawia niezakończone podzadania oraz anulowane', () => {
    const customStatuses: TaskStatusOption[] = [
      { id: 'to_do', label: 'Do zrobienia', color: 'slate', order: 1, isDefault: true, isClosed: false },
      { id: 'in_progress', label: 'W toku', color: 'sky', order: 2, isDefault: false, isClosed: false },
      { id: 'zatwierdzone', label: 'Zatwierdzone', color: 'emerald', order: 3, isDefault: false, isClosed: true },
      { id: 'done', label: 'Ukończone', color: 'emerald', order: 4, isDefault: false, isClosed: true, isSystem: true },
      { id: 'cancelled', label: 'Anulowane', color: 'slate', order: 5, isDefault: false, isClosed: true, isSystem: true },
    ];

    const tasks: Task[] = [
      makeTask({ id: 't-open', projectId: 'p1', status: 'in_progress' }),
      makeTask({ id: 't-done-parent', projectId: 'p1', status: 'done' }),
      makeTask({ id: 't-open-child', projectId: 'p1', parentId: 't-done-parent', status: 'in_progress' }),
      makeTask({ id: 't-custom-closed', projectId: 'p1', status: 'zatwierdzone' }),
      makeTask({ id: 't-cancelled', projectId: 'p1', status: 'cancelled' }),
      makeTask({ id: 't-p2-done', projectId: 'p2', status: 'done' }),
    ];

    const allVisible = filterGanttVisibleTasks(tasks, {
      selectedProjectId: null,
      priorityFilter: 'all',
      showCancelledTasks: true,
      showCompletedTasks: true,
      taskStatuses: customStatuses,
    });
    expect(allVisible.map((t) => t.id)).toEqual([
      't-open',
      't-done-parent',
      't-open-child',
      't-custom-closed',
      't-cancelled',
      't-p2-done',
    ]);

    const hideCompleted = filterGanttVisibleTasks(tasks, {
      selectedProjectId: null,
      priorityFilter: 'all',
      showCancelledTasks: true,
      showCompletedTasks: false,
      taskStatuses: customStatuses,
    });
    expect(hideCompleted.map((t) => t.id)).toEqual(['t-open', 't-open-child', 't-cancelled']);

    const hideCompletedAndCancelledP1 = filterGanttVisibleTasks(tasks, {
      selectedProjectId: 'p1',
      priorityFilter: 'all',
      showCancelledTasks: false,
      showCompletedTasks: false,
      taskStatuses: customStatuses,
    });
    expect(hideCompletedAndCancelledP1.map((t) => t.id)).toEqual(['t-open', 't-open-child']);
  });

  it('ukrywa wszystkie pozycje zakończonego zamówienia (pasek, romb, płatności), ale zostawia dostarczone nieopłacone i otwarte', () => {
    const items: ContractorScheduleItem[] = [
      // Zamówienie zakończone (accepted) — 4 pozycje
      makeContractorItem({ id: 'a-exec', projectId: 'p1', costId: 'c-acc', kind: 'execution', orderStatus: 'accepted' }),
      makeContractorItem({ id: 'a-comp', projectId: 'p1', costId: 'c-acc', kind: 'completed', orderStatus: 'accepted', isDiamond: true }),
      makeContractorItem({ id: 'a-pay', projectId: 'p1', costId: 'c-acc', kind: 'payment_due', orderStatus: 'accepted' }),
      makeContractorItem({ id: 'a-paid', projectId: 'p1', costId: 'c-acc', kind: 'paid', orderStatus: 'accepted' }),
      // Zamówienie dostarczone, ale nieopłacone w całości — ma zostać widoczne!
      makeContractorItem({ id: 'd-exec', projectId: 'p1', costId: 'c-del', kind: 'execution', orderStatus: 'delivered', isPaid: false }),
      makeContractorItem({ id: 'd-del', projectId: 'p1', costId: 'c-del', kind: 'delivered', orderStatus: 'delivered', isPaid: false }),
      makeContractorItem({ id: 'd-pay', projectId: 'p1', costId: 'c-del', kind: 'payment_due', orderStatus: 'delivered', isPaid: false }),
      // Zamówienie otwarte
      makeContractorItem({ id: 'o-exec', projectId: 'p1', costId: 'c-open', kind: 'execution', orderStatus: 'in_progress' }),
    ];

    const whenShown = filterGanttVisibleContractorItems(items, {
      showContractorItems: true,
      priorityFilter: 'all',
      showCompletedTasks: true,
    });
    expect(whenShown).toHaveLength(items.length);

    const whenHidden = filterGanttVisibleContractorItems(items, {
      showContractorItems: true,
      priorityFilter: 'all',
      showCompletedTasks: false,
    });
    expect(whenHidden.map((i) => i.id)).toEqual(['d-exec', 'd-del', 'd-pay', 'o-exec']);

    const whenContractorsToggleOff = filterGanttVisibleContractorItems(items, {
      showContractorItems: false,
      priorityFilter: 'all',
      showCompletedTasks: true,
    });
    expect(whenContractorsToggleOff).toEqual([]);
  });

  it('liczy N jako sumę zakończonych zadań i unikalnych zakończonych zamówień z uwzględnieniem projektu i uprawnień do kontrahentów', () => {
    const customStatuses: TaskStatusOption[] = [
      { id: 'in_progress', label: 'W toku', color: 'sky', order: 1, isDefault: true, isClosed: false },
      { id: 'zatwierdzone', label: 'Zatwierdzone', color: 'emerald', order: 2, isDefault: false, isClosed: true },
      { id: 'done', label: 'Ukończone', color: 'emerald', order: 3, isDefault: false, isClosed: true, isSystem: true },
      { id: 'cancelled', label: 'Anulowane', color: 'slate', order: 4, isDefault: false, isClosed: true, isSystem: true },
    ];

    const tasks: Task[] = [
      makeTask({ id: 't1', projectId: 'p1', status: 'done' }),
      makeTask({ id: 't2', projectId: 'p1', status: 'zatwierdzone' }),
      makeTask({ id: 't3', projectId: 'p1', status: 'cancelled' }),
      makeTask({ id: 't4', projectId: 'p1', status: 'in_progress' }),
      makeTask({ id: 't5', projectId: 'p2', status: 'done' }),
    ];

    const contractorItems: ContractorScheduleItem[] = [
      makeContractorItem({ id: 'c1-1', projectId: 'p1', costId: 'cost-1', kind: 'execution', orderStatus: 'accepted' }),
      makeContractorItem({ id: 'c1-2', projectId: 'p1', costId: 'cost-1', kind: 'completed', orderStatus: 'accepted', isDiamond: true }),
      makeContractorItem({ id: 'c1-3', projectId: 'p1', costId: 'cost-1', kind: 'payment_due', orderStatus: 'accepted' }),
      makeContractorItem({ id: 'c2-1', projectId: 'p1', costId: 'cost-2', kind: 'delivered', orderStatus: 'delivered', isPaid: false }),
      makeContractorItem({ id: 'c3-1', projectId: 'p2', costId: 'cost-3', kind: 'execution', orderStatus: 'accepted' }),
    ];

    const allWithContractors = countGanttCompletedItems({
      tasks,
      contractorItems,
      selectedProjectId: null,
      canViewContractors: true,
      taskStatuses: customStatuses,
    });
    expect(allWithContractors).toEqual({
      completedTasksCount: 3,
      completedOrdersCount: 2,
      totalCount: 5,
    });

    const allWithoutContractors = countGanttCompletedItems({
      tasks,
      contractorItems,
      selectedProjectId: null,
      canViewContractors: false,
      taskStatuses: customStatuses,
    });
    expect(allWithoutContractors).toEqual({
      completedTasksCount: 3,
      completedOrdersCount: 0,
      totalCount: 3,
    });

    const p1WithContractors = countGanttCompletedItems({
      tasks,
      contractorItems,
      selectedProjectId: 'p1',
      canViewContractors: true,
      taskStatuses: customStatuses,
    });
    expect(p1WithContractors).toEqual({
      completedTasksCount: 2,
      completedOrdersCount: 1,
      totalCount: 3,
    });
  });
});
