import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Task } from '../types';
import {
  SHOW_CANCELLED_TASKS_PREF_KEY,
  computeTaskCancelPreview,
  computeTaskRestorePreview,
  formatTaskCancelledDate,
  getShowCancelledTasksPreference,
  setShowCancelledTasksPreference,
} from '../utils/taskCancelUi';
import { clearOphStorageOnLogout } from '../utils/variableSettings';

function makeTask(overrides: Partial<Task> & { id: string }): Task {
  return {
    projectId: 'p1',
    code: overrides.id.toUpperCase(),
    title: `Zadanie ${overrides.id}`,
    description: '',
    type: 'zadanie',
    status: 'to_do',
    priority: 'normal',
    progress: 0,
    startDate: '2026-04-01',
    dueDate: '2026-04-10',
    durationDays: 5,
    assigneeId: 'u1',
    reporterId: 'u1',
    createdAt: '2026-04-01T00:00:00.000Z',
    updatedAt: '2026-04-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('P120: UI helpers dla anulowania i przywracania zadań', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  beforeEach(() => {
    const store = new Map<string, string>();
    const fakeStorage = {
      get length() {
        return store.size;
      },
      key(idx: number) {
        return Array.from(store.keys())[idx] ?? null;
      },
      getItem(k: string) {
        return store.has(k) ? store.get(k)! : null;
      },
      setItem(k: string, v: string) {
        store.set(k, String(v));
      },
      removeItem(k: string) {
        store.delete(k);
      },
    };
    (globalThis as { window?: unknown }).window = { localStorage: fakeStorage };
  });

  afterEach(() => {
    (globalThis as { window?: unknown }).window = originalWindow;
  });

  it('computeTaskCancelPreview liczy podzadania kaskadowe z pominięciem ukończonych i anulowanych oraz obsługuje cykle', () => {
    const parent = makeTask({ id: 't1', status: 'in_progress' });
    const subActive = makeTask({ id: 't2', parentId: 't1', status: 'to_do' });
    const subNested = makeTask({ id: 't3', parentId: 't2', status: 'blocked' });
    const subDone = makeTask({ id: 't4', parentId: 't1', status: 'done', progress: 100 });
    const subCancelled = makeTask({ id: 't5', parentId: 't1', status: 'cancelled' });
    // Cykl między t2 a t1 nie powinien zawiesić obliczeń
    subNested.parentId = 't2';
    parent.parentId = 't3';

    const preview = computeTaskCancelPreview(parent, [
      parent,
      subActive,
      subNested,
      subDone,
      subCancelled,
    ]);

    expect(preview.subtasksCount).toBe(2);
    expect(preview.subtaskIds).toEqual(['t2', 't3']);
  });

  it('computeTaskCancelPreview zlicza zadania odblokowywane tylko gdy wszystkie blokery są zamknięte lub anulowane teraz', () => {
    const target = makeTask({ id: 't1', status: 'in_progress' });
    const child = makeTask({ id: 't1a', parentId: 't1', status: 'to_do' });
    const otherDone = makeTask({ id: 't2', status: 'done', progress: 100 });
    const otherOpen = makeTask({ id: 't3', status: 'in_progress' });

    const unlockedSingle = makeTask({
      id: 'dep1',
      status: 'blocked',
      blockingTaskIds: ['t1'],
    });
    const unlockedViaChildAndDone = makeTask({
      id: 'dep2',
      status: 'blocked',
      blockingTaskIds: ['t1a', 't2'],
    });
    const stillBlocked = makeTask({
      id: 'dep3',
      status: 'blocked',
      blockingTaskIds: ['t1', 't3'],
    });

    const preview = computeTaskCancelPreview(target, [
      target,
      child,
      otherDone,
      otherOpen,
      unlockedSingle,
      unlockedViaChildAndDone,
      stillBlocked,
    ]);

    expect(preview.unblockedCount).toBe(2);
    expect(preview.unblockedTaskIds).toEqual(['dep1', 'dep2']);
  });

  it('computeTaskRestorePreview zlicza podzadania anulowane kaskadowo i wykrywa anulowanego rodzica', () => {
    const parent = makeTask({
      id: 'p1',
      status: 'cancelled',
      cancelledAt: '2026-04-05T10:00:00.000Z',
    });
    const childCascade = makeTask({
      id: 'c1',
      parentId: 'p1',
      status: 'cancelled',
      cancelledWithParentId: 'p1',
    });
    const childManual = makeTask({
      id: 'c2',
      parentId: 'p1',
      status: 'cancelled',
    });
    const grandchildCascade = makeTask({
      id: 'g1',
      parentId: 'c1',
      status: 'cancelled',
      cancelledWithParentId: 'p1',
    });

    const all = [parent, childCascade, childManual, grandchildCascade];

    const parentPreview = computeTaskRestorePreview(parent, all);
    expect(parentPreview.blockedByCancelledParent).toBeNull();
    expect(parentPreview.subtasksToRestoreCount).toBe(2);
    expect(parentPreview.subtaskIdsToRestore).toEqual(['c1', 'g1']);

    const childPreview = computeTaskRestorePreview(childCascade, all);
    expect(childPreview.blockedByCancelledParent?.id).toBe('p1');

    const activeParent = makeTask({ id: 'p1', status: 'to_do' });
    const childAfterParentRestore = computeTaskRestorePreview(childCascade, [
      activeParent,
      childCascade,
    ]);
    expect(childAfterParentRestore.blockedByCancelledParent).toBeNull();
  });

  it('formatTaskCancelledDate obsługuje cancelledAt, updatedAt, dueDate oraz fallback', () => {
    expect(
      formatTaskCancelledDate({
        cancelledAt: '2026-05-01T14:20:00.000Z',
        updatedAt: '2026-05-02T00:00:00.000Z',
        dueDate: '2026-05-10',
      })
    ).toBe('2026-05-01');
    expect(
      formatTaskCancelledDate({
        updatedAt: '2026-05-02T08:00:00.000Z',
        dueDate: '2026-05-10',
      })
    ).toBe('2026-05-02');
    expect(formatTaskCancelledDate({ dueDate: '2026-05-10' })).toBe('2026-05-10');
    expect(formatTaskCancelledDate({})).toBe('—');
    expect(formatTaskCancelledDate(null)).toBe('—');
  });

  it('preferencja Pokaż anulowane domyślnie wynosi true i przetrwa wylogowanie (oph_pref_*)', () => {
    expect(getShowCancelledTasksPreference()).toBe(true);
    setShowCancelledTasksPreference(false);
    expect(window.localStorage.getItem(SHOW_CANCELLED_TASKS_PREF_KEY)).toBe('false');
    expect(getShowCancelledTasksPreference()).toBe(false);

    window.localStorage.setItem('oph_temp_flag', '1');
    clearOphStorageOnLogout(window.localStorage);

    expect(window.localStorage.getItem('oph_temp_flag')).toBeNull();
    expect(window.localStorage.getItem(SHOW_CANCELLED_TASKS_PREF_KEY)).toBe('false');
    expect(getShowCancelledTasksPreference()).toBe(false);
  });
});
