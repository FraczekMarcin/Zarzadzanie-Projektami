import { describe, expect, it } from 'vitest';
import type { Task } from '../types/index.js';
import {
  buildGanttReschedulePreview,
  computeDraggedDateRange,
  formatPolishDateRange,
  formatPolishDaysCount,
  pixelsToDeltaDays,
} from '../utils/ganttDrag.js';

function makeTask(overrides: Partial<Task> & { id: string }): Task {
  return {
    projectId: 'prj-1',
    reporterId: 'u-admin',
    code: overrides.id.toUpperCase(),
    title: `Zadanie ${overrides.id}`,
    description: '',
    type: 'rysunek',
    status: 'in_progress',
    priority: 'normal',
    startDate: '2026-04-10',
    dueDate: '2026-04-14',
    durationDays: 5,
    progress: 0,
    blockingTaskIds: [],
    dependencies: [],
    tags: [],
    createdAt: '2026-04-01T08:00:00Z',
    updatedAt: '2026-04-01T08:00:00Z',
    ...overrides,
  };
}

describe('P130: ganttDrag (przeliczanie px -> dni, przyciąganie i podgląd)', () => {
  it('przelicza przesunięcie w pikselach na pełne dni dla obu skal i obsługuje wartości brzegowe', () => {
    // Skala dni: 38 px / dzień
    expect(pixelsToDeltaDays(0, 38)).toBe(0);
    expect(pixelsToDeltaDays(18, 38)).toBe(0);
    expect(pixelsToDeltaDays(19, 38)).toBe(1);
    expect(pixelsToDeltaDays(76, 38)).toBe(2);
    expect(pixelsToDeltaDays(-18, 38)).toBe(0);
    expect(pixelsToDeltaDays(-20, 38)).toBe(-1);
    expect(pixelsToDeltaDays(-95, 38)).toBe(-2);

    // Skala kompaktowa: 22 px / dzień
    expect(pixelsToDeltaDays(22, 22)).toBe(1);
    expect(pixelsToDeltaDays(67, 22)).toBe(3);
    expect(pixelsToDeltaDays(-44, 22)).toBe(-2);

    // Nieprawidłowe dane
    expect(pixelsToDeltaDays(100, 0)).toBe(0);
    expect(pixelsToDeltaDays(100, -10)).toBe(0);
    expect(pixelsToDeltaDays(Number.NaN, 38)).toBe(0);
  });

  it('wylicza daty w trybie move z zachowaniem czasu trwania (w tym przez DST)', () => {
    const forward = computeDraggedDateRange('2026-03-27', '2026-03-31', 'move', 3);
    expect(forward).toEqual({
      startDate: '2026-03-30',
      dueDate: '2026-04-03',
      durationDays: 5,
      deltaDays: 3,
    });

    const backward = computeDraggedDateRange('2026-10-24', '2026-10-27', 'move', -2);
    expect(backward).toEqual({
      startDate: '2026-10-22',
      dueDate: '2026-10-25',
      durationDays: 4,
      deltaDays: -2,
    });
  });

  it('wylicza daty w trybie resize-start i przycina do min. 1 dnia', () => {
    const expanded = computeDraggedDateRange('2026-04-10', '2026-04-14', 'resize-start', -2);
    expect(expanded).toEqual({
      startDate: '2026-04-08',
      dueDate: '2026-04-14',
      durationDays: 7,
      deltaDays: -2,
    });

    const clamped = computeDraggedDateRange('2026-04-10', '2026-04-14', 'resize-start', 10);
    expect(clamped).toEqual({
      startDate: '2026-04-14',
      dueDate: '2026-04-14',
      durationDays: 1,
      deltaDays: 4,
    });
  });

  it('wylicza daty w trybie resize-end i przycina do min. 1 dnia', () => {
    const extended = computeDraggedDateRange('2026-04-10', '2026-04-14', 'resize-end', 3);
    expect(extended).toEqual({
      startDate: '2026-04-10',
      dueDate: '2026-04-17',
      durationDays: 8,
      deltaDays: 3,
    });

    const clamped = computeDraggedDateRange('2026-04-10', '2026-04-14', 'resize-end', -9);
    expect(clamped).toEqual({
      startDate: '2026-04-10',
      dueDate: '2026-04-10',
      durationDays: 1,
      deltaDays: -4,
    });
  });

  it('buduje podgląd na żywo obejmujący podzadania i zablokowane następniki z pominięciem ukończonych/anulowanych', () => {
    const tasks: Task[] = [
      makeTask({ id: 'root', title: 'Etap główny', startDate: '2026-04-10', dueDate: '2026-04-14', durationDays: 5 }),
      makeTask({
        id: 'sub',
        parentId: 'root',
        title: 'Podzadanie aktywne',
        startDate: '2026-04-11',
        dueDate: '2026-04-13',
        durationDays: 3,
      }),
      makeTask({
        id: 'sub-done',
        parentId: 'root',
        title: 'Podzadanie ukończone',
        status: 'done',
        progress: 100,
        startDate: '2026-04-10',
        dueDate: '2026-04-11',
        durationDays: 2,
      }),
      makeTask({
        id: 'sub-cancel',
        parentId: 'root',
        title: 'Podzadanie anulowane',
        status: 'cancelled',
        startDate: '2026-04-10',
        dueDate: '2026-04-12',
        durationDays: 3,
      }),
      makeTask({
        id: 'succ',
        title: 'Zablokowany następnik',
        status: 'blocked',
        blockingTaskIds: ['root'],
        startDate: '2026-04-15',
        dueDate: '2026-04-18',
        durationDays: 4,
      }),
    ];

    const preview = buildGanttReschedulePreview(tasks, 'root', '2026-04-12', '2026-04-16');
    expect(preview.error).toBeUndefined();
    expect(preview.durationDays).toBe(5);
    expect(preview.changesById.get('root')).toMatchObject({
      startDate: '2026-04-12',
      dueDate: '2026-04-16',
      reason: 'self',
    });
    expect(preview.changesById.has('sub-done')).toBe(false);
    expect(preview.changesById.has('sub-cancel')).toBe(false);

    expect(preview.affectedItems).toEqual([
      {
        id: 'sub',
        code: 'SUB',
        title: 'Podzadanie aktywne',
        reason: 'subtask',
        oldStartDate: '2026-04-11',
        oldDueDate: '2026-04-13',
        newStartDate: '2026-04-13',
        newDueDate: '2026-04-15',
      },
      {
        id: 'succ',
        code: 'SUCC',
        title: 'Zablokowany następnik',
        reason: 'successor',
        oldStartDate: '2026-04-15',
        oldDueDate: '2026-04-18',
        newStartDate: '2026-04-17',
        newDueDate: '2026-04-20',
      },
    ]);
  });

  it('zwraca błąd walidacji gdy start jest późniejszy niż termin i formatuje etykiety dni po polsku', () => {
    const tasks: Task[] = [makeTask({ id: 't1', startDate: '2026-04-10', dueDate: '2026-04-14' })];
    const invalid = buildGanttReschedulePreview(tasks, 't1', '2026-04-20', '2026-04-15');
    expect(invalid.error).toBeTruthy();
    expect(invalid.changes).toEqual([]);
    expect(invalid.durationDays).toBeNull();

    expect(formatPolishDaysCount(1)).toBe('1 dzień');
    expect(formatPolishDaysCount(2)).toBe('2 dni');
    expect(formatPolishDaysCount(5)).toBe('5 dni');
    expect(formatPolishDateRange('2026-04-10', '2026-04-10')).toBe('2026-04-10');
    expect(formatPolishDateRange('2026-04-10', '2026-04-14')).toBe('2026-04-10 – 2026-04-14');
  });
});
