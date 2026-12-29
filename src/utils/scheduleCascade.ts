import { Task } from '../types';
import {
  addCalendarDaysIso,
  calculateDueDateFromDuration as sharedCalculateDueDateFromDuration,
  calculateDurationDays,
} from './deadlines.js';

/**
 * Dodaje liczbę dni do daty w formacie YYYY-MM-DD (UTC, odporne na DST).
 */
export function addDays(dateStr: string, days: number): string {
  return addCalendarDaysIso(dateStr, days);
}

/**
 * Oblicza liczbę dni między dwiema datami (dzień startu = 0, UTC, odporne na DST).
 */
export function calculateDaysBetween(startDate: string, dueDate: string): number {
  return calculateDurationDays(startDate, dueDate);
}

/**
 * Oblicza termin końcowy na podstawie daty rozpoczęcia i czasu trwania w dniach (dzień startu = 0).
 */
export function calculateDueDateFromDuration(startDate: string, durationDays: number): string {
  return sharedCalculateDueDateFromDuration(startDate, durationDays);
}

/**
 * Silnik kaskadowego dostosowywania terminów kolejnych etapów (Schedule Cascading):
 * - Przy zadaniu blokowanym przez inne, data rozpoczęcia jest dostosowywana w dzień zakończenia poprzedzającego zadania.
 * - Jeśli data poprzednika się zmieni, system automatycznie i kaskadowo dostosowuje daty wszystkich kolejnych etapów.
 */
export function cascadeScheduleDates(tasks: Task[]): { updatedTasks: Task[]; cascadedEvents: string[] } {
  const taskMap = new Map<string, Task>(tasks.map((t) => [t.id, { ...t }]));
  const events: string[] = [];
  let changed = true;
  let iterations = 0;
  const maxIterations = 50; // Zabezpieczenie przed pętlami zależności

  while (changed && iterations < maxIterations) {
    changed = false;
    iterations++;

    for (const [taskId, task] of taskMap.entries()) {
      const blockerIds = task.blockingTaskIds || task.dependencies || [];
      if (blockerIds.length === 0) continue;

      // Znajdź zadania blokujące w aktualnym stanie
      const blockers = blockerIds
        .map((bId) => taskMap.get(bId))
        .filter((b): b is Task => !!b);

      if (blockers.length === 0) continue;

      // Wyznacz najpóźniejszy dzień zakończenia spośród wszystkich poprzedników
      let maxBlockerDueDate = '';
      let triggerBlocker: Task | null = null;
      for (const b of blockers) {
        if (b.dueDate && (!maxBlockerDueDate || b.dueDate > maxBlockerDueDate)) {
          maxBlockerDueDate = b.dueDate;
          triggerBlocker = b;
        }
      }

      if (maxBlockerDueDate && task.startDate !== maxBlockerDueDate) {
        const oldStart = task.startDate;
        const duration =
          typeof task.durationDays === 'number' &&
          Number.isFinite(task.durationDays) &&
          task.durationDays >= 0
            ? Math.round(task.durationDays)
            : calculateDaysBetween(task.startDate, task.dueDate);
        const newStart = maxBlockerDueDate;
        const newDue = calculateDueDateFromDuration(newStart, duration);

        if (task.startDate !== newStart || task.dueDate !== newDue) {
          const updatedTask: Task = {
            ...task,
            startDate: newStart,
            dueDate: newDue,
            durationDays: duration,
            updatedAt: new Date().toISOString(),
          };

          taskMap.set(taskId, updatedTask);
          changed = true;

          events.push(
            `Dostosowano termin kolejnego etapu [${task.code}] "${task.title}": start w dzień zakończenia [${triggerBlocker?.code || 'poprzednika'}] (${newStart}), termin: ${newDue} (${duration} dni).`
          );
        }
      }
    }
  }

  return {
    updatedTasks: Array.from(taskMap.values()),
    cascadedEvents: events,
  };
}
