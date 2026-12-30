import type { Task, TaskStatusOption } from '../types/index.js';
import {
  calculateDueDateFromDuration as sharedCalculateDueDateFromDuration,
  calculateDurationDays,
  diffCalendarDays,
  getTodayIsoInTimezone,
} from './deadlines.js';
import { enforceTaskProgressStatusCap, isCancelledTask } from './progress.js';
import { isTaskCompleted } from './taskMeta.js';
import { getDepth } from './taskTree.js';

export const MAX_DEPENDENCY_ITERATIONS = 50;
export const MAX_DEPENDENCY_EVENTS = 20;
export const DEFAULT_UNBLOCKED_DURATION_DAYS = 7;

export interface ApplyDependencyRulesOptions {
  /** Bieżąca data w formacie YYYY-MM-DD (w strefie czasowej aplikacji). */
  today?: string;
  /** Strefa czasowa IANA aplikacji (domyślnie Europe/Warsaw). */
  timezone?: string | null;
  /** Referencyjny czas (używany, gdy nie podano `today` lub `nowIso`). */
  now?: Date;
  /** Znacznik ISO dla pól `completedAt` / `updatedAt`. */
  nowIso?: string;
  /** Skonfigurowane stany zadań (domyślnie DEFAULT_TASK_STATUSES). */
  statuses?: readonly TaskStatusOption[] | null;
  /** Opcjonalna migawka zadań PRZED bieżącą edycją (umożliwia dokładne wykrycie przejść i zmian dat). */
  previousTasks?: readonly Task[] | null;
  /** Opcjonalny identyfikator projektu ograniczający zakres reguł do jednego projektu. */
  projectId?: string | null;
  /** Pomija automatyczne zamykanie zadań nadrzędnych (np. przy tworzeniu lub usuwaniu podzadania). */
  skipParentAutoCompletion?: boolean;
  /** Maksymalna liczba zdarzeń w wyniku (domyślnie 20). */
  maxEvents?: number;
}

export interface ApplyDependencyRulesResult {
  patches: Map<string, Partial<Task>>;
  events: string[];
  warnings: string[];
  updatedTasks: Task[];
}

function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return diffCalendarDays(trimmed, trimmed) !== null;
}

export function calculateDaysBetween(startDate?: string, dueDate?: string): number {
  return calculateDurationDays(startDate, dueDate);
}

export function calculateDueDateFromDuration(startDate: string, durationDays: number): string {
  return sharedCalculateDueDateFromDuration(startDate, durationDays);
}

function resolveTaskDuration(task: Task): number {
  if (
    typeof task.durationDays === 'number' &&
    Number.isFinite(task.durationDays) &&
    task.durationDays >= 0
  ) {
    return Math.round(task.durationDays);
  }
  return DEFAULT_UNBLOCKED_DURATION_DAYS;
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

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function formatTaskLabel(task: Task): string {
  return task.code ? `[${task.code}]` : `[${task.id}]`;
}

/**
 * Wykrywa wszystkie zadania należące do cykli zależności (włącznie z pętlami własnymi)
 * wśród nieanulowanych, niezamkniętych i nieoczekujących zadań w jednym projekcie.
 */
function findCyclicTaskIds(
  projectTasks: readonly Task[],
  projectById: ReadonlyMap<string, Task>,
  statuses?: readonly TaskStatusOption[] | null
): { cyclicIds: Set<string>; cycleGroups: string[][] } {
  const activeNodes = projectTasks.filter(
    (t) =>
      t &&
      t.id &&
      !isCancelledTask(t) &&
      !isTaskCompleted(t, statuses) &&
      t.status !== 'waiting'
  );
  const activeIdSet = new Set(activeNodes.map((t) => t.id));
  const adjacency = new Map<string, string[]>();
  const cyclicIds = new Set<string>();

  for (const task of activeNodes) {
    const deps: string[] = [];
    for (const blockerId of getBlockerIds(task)) {
      if (blockerId === task.id) {
        cyclicIds.add(task.id);
        continue;
      }
      const blocker = projectById.get(blockerId);
      if (!blocker || !activeIdSet.has(blockerId)) continue;
      deps.push(blockerId);
    }
    adjacency.set(task.id, deps);
  }

  // Algorytm Tarjana do wyznaczenia silnie spójnych składowych (SCC)
  let indexCounter = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycleGroups: string[][] = [];

  for (const id of cyclicIds) {
    cycleGroups.push([id]);
  }

  const strongConnect = (v: string) => {
    indices.set(v, indexCounter);
    lowlink.set(v, indexCounter);
    indexCounter += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of adjacency.get(v) || []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
        if (w === v) break;
      }
      if (scc.length > 1) {
        for (const id of scc) {
          cyclicIds.add(id);
        }
        cycleGroups.push(scc);
      }
    }
  };

  for (const node of activeNodes) {
    if (!indices.has(node.id)) {
      strongConnect(node.id);
    }
  }

  return { cyclicIds, cycleGroups };
}

function applyCompletionDates(
  task: Task,
  targetDueDate: string,
  nowIso: string,
  ensureCompletedAt: boolean
): void {
  const safeDue = isValidIsoDate(targetDueDate) ? targetDueDate.trim() : getTodayIsoInTimezone();
  task.dueDate = safeDue;

  const currentStart = isValidIsoDate(task.startDate) ? task.startDate.trim() : '';
  const diffFromStart = currentStart ? diffCalendarDays(safeDue, currentStart) : null;
  if (diffFromStart === null || diffFromStart < 0) {
    task.startDate = safeDue;
    task.durationDays = 0;
  } else {
    task.startDate = currentStart;
    task.durationDays = calculateDaysBetween(currentStart, safeDue);
  }

  if (ensureCompletedAt && !task.completedAt) {
    task.completedAt = nowIso;
  }
}

export function applyDependencyRules(
  tasks: readonly Task[],
  options: ApplyDependencyRulesOptions = {}
): ApplyDependencyRulesResult {
  const sourceTasks = Array.isArray(tasks) ? tasks : [];
  const statuses = options.statuses;
  const nowRef = options.now ?? new Date();
  const todayIso = isValidIsoDate(options.today)
    ? options.today.trim()
    : getTodayIsoInTimezone(options.timezone, nowRef);
  const nowIso =
    typeof options.nowIso === 'string' && options.nowIso.trim()
      ? options.nowIso.trim()
      : nowRef.toISOString();
  const maxEvents =
    typeof options.maxEvents === 'number' && options.maxEvents >= 0
      ? Math.floor(options.maxEvents)
      : MAX_DEPENDENCY_EVENTS;

  const working: Task[] = sourceTasks.map((t) => ({ ...t }));
  const originalById = new Map<string, Task>();
  const workingById = new Map<string, Task>();
  for (let i = 0; i < sourceTasks.length; i += 1) {
    const orig = sourceTasks[i];
    const clone = working[i];
    if (orig?.id) {
      originalById.set(orig.id, orig);
      workingById.set(clone.id, clone);
    }
  }

  const hasPreviousSnapshot = Array.isArray(options.previousTasks);
  const prevById = new Map<string, Task>();
  if (hasPreviousSnapshot) {
    for (const pt of options.previousTasks!) {
      if (pt?.id) {
        prevById.set(pt.id, pt);
      }
    }
  }

  const events: string[] = [];
  const eventIndexByKey = new Map<string, number>();
  const pushOrReplaceEvent = (key: string, message: string) => {
    const existingIdx = eventIndexByKey.get(key);
    if (existingIdx !== undefined) {
      events[existingIdx] = message;
      return;
    }
    if (events.length >= maxEvents) return;
    eventIndexByKey.set(key, events.length);
    events.push(message);
  };

  const warnings: string[] = [];
  const warningSet = new Set<string>();
  const pushWarning = (message: string) => {
    if (warningSet.has(message)) return;
    warningSet.add(message);
    warnings.push(message);
  };

  const scopedProjectId =
    typeof options.projectId === 'string' && options.projectId.trim()
      ? options.projectId.trim()
      : null;

  const projectGroups = new Map<string, Task[]>();
  for (const task of working) {
    if (!task?.id) continue;
    const pid = typeof task.projectId === 'string' && task.projectId ? task.projectId : '__default__';
    if (scopedProjectId && pid !== scopedProjectId) continue;
    const list = projectGroups.get(pid);
    if (list) {
      list.push(task);
    } else {
      projectGroups.set(pid, [task]);
    }
  }

  for (const [, projectTasks] of projectGroups.entries()) {
    const projectById = new Map<string, Task>();
    for (const t of projectTasks) {
      projectById.set(t.id, t);
    }

    // Zbuduj mapę bezpośrednich nieanulowanych podzadań oraz zbiór wszystkich rodziców mających jakiekolwiek podzadania (także anulowane)
    const directSubtasksByParent = new Map<string, Task[]>();
    const allParentIdsWithAnySubtask = new Set<string>();
    for (const t of projectTasks) {
      const rawParentId = typeof t.parentId === 'string' ? t.parentId.trim() : '';
      if (!rawParentId || rawParentId === t.id) continue;
      if (!projectById.has(rawParentId)) continue;
      allParentIdsWithAnySubtask.add(rawParentId);
      if (isCancelledTask(t)) continue;
      const list = directSubtasksByParent.get(rawParentId);
      if (list) {
        list.push(t);
      } else {
        directSubtasksByParent.set(rawParentId, [t]);
      }
    }
    const parentIdsWithSubtasks = new Set<string>(directSubtasksByParent.keys());

    // Sprawdź zależności międzyprojektowe i zgłoś ostrzeżenia
    for (const t of projectTasks) {
      if (isCancelledTask(t)) continue;
      for (const bId of getBlockerIds(t)) {
        if (projectById.has(bId)) continue;
        const foreign = workingById.get(bId);
        if (foreign && foreign.projectId !== t.projectId) {
          pushWarning(
            `Zignorowano zależność międzyprojektową zadania ${formatTaskLabel(t)} od ${formatTaskLabel(foreign)} (inny projekt).`
          );
        }
      }
    }

    const { cyclicIds, cycleGroups } = findCyclicTaskIds(projectTasks, projectById, statuses);
    for (const group of cycleGroups) {
      const labels = group
        .map((id) => projectById.get(id))
        .filter((t): t is Task => Boolean(t))
        .map(formatTaskLabel)
        .join(', ');
      if (labels) {
        pushWarning(
          `Wykryto cykl zależności dla zadań ${labels} — pominięto automatyczną zmianę terminów w cyklu.`
        );
      }
    }

    const changedDateTaskIds = new Set<string>();
    const changedBlockersTaskIds = new Set<string>();

    if (hasPreviousSnapshot) {
      for (const t of projectTasks) {
        const prev = prevById.get(t.id);
        if (!prev) continue;
        if (prev.dueDate !== t.dueDate || prev.startDate !== t.startDate) {
          changedDateTaskIds.add(t.id);
        }
        const currBlockers = getBlockerIds(t);
        const blockerWasCancelled = currBlockers.some((bId) => {
          const prevBlocker = prevById.get(bId);
          const currBlocker = projectById.get(bId);
          return Boolean(prevBlocker && !isCancelledTask(prevBlocker) && currBlocker && isCancelledTask(currBlocker));
        });
        if (!arraysEqual(getBlockerIds(prev), currBlockers) || blockerWasCancelled) {
          changedBlockersTaskIds.add(t.id);
        }
      }
    }

    // KROK 1A: Ukończenie i ponowne otwarcie zadań liściowych (bez podzadań — także anulowanych)
    for (const task of projectTasks) {
      if (isCancelledTask(task) || allParentIdsWithAnySubtask.has(task.id)) continue;

      const isClosedNow = isTaskCompleted(task, statuses);
      const isProgress100 = Number(task.progress) === 100;
      const prev = prevById.get(task.id);

      const wasClosedStatusBefore = hasPreviousSnapshot
        ? Boolean(prev && isTaskCompleted(prev, statuses))
        : Boolean(task.completedAt);

      const prevProgressNum = prev ? Number(prev.progress) : NaN;
      const transitionedTo100 =
        hasPreviousSnapshot &&
        Boolean(prev) &&
        !isCancelledTask(prev) &&
        Number.isFinite(prevProgressNum) &&
        prevProgressNum < 100 &&
        isProgress100;

      if (!isClosedNow && transitionedTo100) {
        const prevStart = task.startDate;
        const prevDue = task.dueDate;
        task.status = 'done';
        task.progress = 100;
        applyCompletionDates(task, todayIso, nowIso, true);
        if (task.startDate !== prevStart || task.dueDate !== prevDue) {
          changedDateTaskIds.add(task.id);
        }
      } else if (isClosedNow && !wasClosedStatusBefore) {
        const prevStart = task.startDate;
        const prevDue = task.dueDate;
        task.progress = 100;
        applyCompletionDates(task, todayIso, nowIso, true);
        if (task.startDate !== prevStart || task.dueDate !== prevDue) {
          changedDateTaskIds.add(task.id);
        }
      } else if (!isClosedNow) {
        if (task.completedAt) {
          delete task.completedAt;
        }
        const rawProg = Number(task.progress);
        if (Number.isFinite(rawProg) && rawProg > 99) {
          task.progress = enforceTaskProgressStatusCap(task.status, rawProg, statuses);
        }
      }
    }

    // KROK 1B: Zadania nadrzędne (bottom-up: najgłębsze dzieci przed rodzicami; wymaga >= 1 nieanulowanego podzadania)
    if (!options.skipParentAutoCompletion && parentIdsWithSubtasks.size > 0) {
      const sortedParentIds = Array.from(parentIdsWithSubtasks).sort(
        (a, b) => getDepth(projectTasks, b) - getDepth(projectTasks, a)
      );

      for (const parentId of sortedParentIds) {
        const parent = projectById.get(parentId);
        if (!parent || isCancelledTask(parent) || parent.status === 'waiting') continue;

        const directSubtasks = directSubtasksByParent.get(parentId) || [];
        if (directSubtasks.length === 0) continue;

        const allSubtasksClosed = directSubtasks.every((s) =>
          isTaskCompleted(s, statuses)
        );
        const prevParent = prevById.get(parent.id);
        const isParentClosedNow = isTaskCompleted(parent, statuses);
        const wasParentClosedBefore = hasPreviousSnapshot
          ? Boolean(prevParent && isTaskCompleted(prevParent, statuses))
          : Boolean(parent.completedAt && isParentClosedNow);

        const prevDirectSubtasks = hasPreviousSnapshot
          ? Array.from(prevById.values()).filter(
              (p) =>
                p &&
                typeof p.parentId === 'string' &&
                p.parentId.trim() === parentId &&
                !isCancelledTask(p)
            )
          : [];
        const allSubtasksClosedBefore =
          prevDirectSubtasks.length > 0 &&
          prevDirectSubtasks.every((s) => isTaskCompleted(s, statuses));

        if (allSubtasksClosed) {
          if (hasPreviousSnapshot && !allSubtasksClosedBefore) {
            const prevStart = parent.startDate;
            const prevDue = parent.dueDate;
            let maxSubtaskDueDate = '';
            for (const sub of directSubtasks) {
              if (isValidIsoDate(sub.dueDate)) {
                const trimmedDue = sub.dueDate.trim();
                if (!maxSubtaskDueDate || trimmedDue > maxSubtaskDueDate) {
                  maxSubtaskDueDate = trimmedDue;
                }
              }
            }
            const targetDue = maxSubtaskDueDate || todayIso;

            if (!isParentClosedNow) {
              parent.status = 'done';
              pushOrReplaceEvent(
                `parent-done:${parent.id}`,
                `Wszystkie podzadania zostały ukończone! Zadanie nadrzędne ${formatTaskLabel(parent)} "${parent.title}" zostało automatycznie zakończone.`
              );
            }
            parent.progress = 100;
            applyCompletionDates(parent, targetDue, nowIso, true);
            if (parent.startDate !== prevStart || parent.dueDate !== prevDue) {
              changedDateTaskIds.add(parent.id);
            }
          } else if (!isParentClosedNow) {
            if (parent.completedAt) {
              delete parent.completedAt;
            }
            const rawParentProg = Number(parent.progress);
            if (Number.isFinite(rawParentProg) && rawParentProg > 99) {
              parent.progress = enforceTaskProgressStatusCap(parent.status, rawParentProg, statuses);
            }
          }
        } else if (isParentClosedNow && wasParentClosedBefore) {
          // Jeśli rodzic był zamknięty, a któreś podzadanie zostało ponownie otwarte -> otwórz rodzica i wyczyść completedAt (bez zmiany dueDate)
          parent.status = 'in_progress';
          delete parent.completedAt;
          const rawParentProg = Number(parent.progress);
          if (Number.isFinite(rawParentProg) && rawParentProg > 99) {
            parent.progress = enforceTaskProgressStatusCap(parent.status, rawParentProg, statuses);
          }
        }
      }
    }

    // KROK 2: Odblokowanie następników i kaskadowe przesuwanie terminów (wprzód i wstecz)
    let iterations = 0;
    let changedInPass = true;

    while (changedInPass && iterations < MAX_DEPENDENCY_ITERATIONS) {
      changedInPass = false;
      iterations += 1;

      for (const task of projectTasks) {
        if (
          isCancelledTask(task) ||
          isTaskCompleted(task, statuses) ||
          task.status === 'waiting' ||
          cyclicIds.has(task.id)
        ) {
          continue;
        }

        const isParent = parentIdsWithSubtasks.has(task.id);
        const blockerIds = getBlockerIds(task);
        const blockers = blockerIds
          .map((bId) => projectById.get(bId))
          .filter((b): b is Task => Boolean(b) && !isCancelledTask(b));

        if (blockers.length === 0) {
          // Jeśli zadanie miało wcześniej blokujące w tym projekcie (usunięte lub anulowane) i było 'blocked' -> odblokuj i przelicz daty
          if (!isParent && task.status === 'blocked') {
            const hasCancelledBlockerInProject = blockerIds.some((bId) => {
              const bt = projectById.get(bId);
              return Boolean(bt && isCancelledTask(bt));
            });
            const prev = hasPreviousSnapshot ? prevById.get(task.id) : undefined;
            const prevValidBlockersCount = prev
              ? getBlockerIds(prev).filter((bId) => {
                  const pt = prevById.get(bId);
                  return Boolean(pt && pt.projectId === task.projectId && !isCancelledTask(pt));
                }).length
              : 0;
            if (hasCancelledBlockerInProject || (hasPreviousSnapshot && prevValidBlockersCount > 0)) {
              task.status = 'to_do';
              const duration = resolveTaskDuration(task);
              const newStart = todayIso;
              const newDue = calculateDueDateFromDuration(newStart, duration);
              if (
                task.startDate !== newStart ||
                task.dueDate !== newDue ||
                task.durationDays !== duration
              ) {
                task.startDate = newStart;
                task.dueDate = newDue;
                task.durationDays = duration;
                changedDateTaskIds.add(task.id);
              }
              changedInPass = true;
              pushOrReplaceEvent(
                `unblock:${task.id}`,
                hasCancelledBlockerInProject
                  ? `Odblokowano zadanie ${formatTaskLabel(task)}: poprzednik anulowany, start ${newStart}, status Do zrobienia.`
                  : `Odblokowano zadanie ${formatTaskLabel(task)}: usunięto zadania blokujące, status Do zrobienia.`
              );
            }
          }
          continue;
        }

        const allBlockersClosed = blockers.every((b) => isTaskCompleted(b, statuses));
        let maxBlockerDueDate = '';
        let latestBlocker: Task | null = null;
        for (const b of blockers) {
          if (!isValidIsoDate(b.dueDate)) continue;
          const bDue = b.dueDate.trim();
          if (!maxBlockerDueDate || bDue > maxBlockerDueDate) {
            maxBlockerDueDate = bDue;
            latestBlocker = b;
          }
        }

        let unblockedNow = false;
        if (!isParent) {
          if (allBlockersClosed && task.status === 'blocked') {
            task.status = 'to_do';
            unblockedNow = true;
            changedInPass = true;
          } else if (!allBlockersClosed && task.status !== 'blocked') {
            task.status = 'blocked';
            changedInPass = true;
          }
        }

        const hasBlockerDateChanged = blockers.some((b) => changedDateTaskIds.has(b.id));
        const shouldShiftDates =
          Boolean(maxBlockerDueDate) &&
          (unblockedNow ||
            task.status === 'blocked' ||
            hasBlockerDateChanged ||
            changedBlockersTaskIds.has(task.id));

        if (shouldShiftDates && maxBlockerDueDate) {
          const duration = resolveTaskDuration(task);
          const newStart = maxBlockerDueDate;
          const newDue = calculateDueDateFromDuration(newStart, duration);
          const datesChanged =
            task.startDate !== newStart ||
            task.dueDate !== newDue ||
            task.durationDays !== duration;

          if (datesChanged) {
            task.startDate = newStart;
            task.dueDate = newDue;
            task.durationDays = duration;
            changedDateTaskIds.add(task.id);
            changedInPass = true;

            if (!unblockedNow) {
              pushOrReplaceEvent(
                `shift:${task.id}`,
                `Przesunięto termin zadania ${formatTaskLabel(task)} "${task.title}" na ${newStart}–${newDue} (${duration} dni, wg ${latestBlocker ? formatTaskLabel(latestBlocker) : 'poprzednika'}).`
              );
            }
          }
        }

        if (unblockedNow) {
          const startInfo = task.startDate ? `, start ${task.startDate}` : '';
          pushOrReplaceEvent(
            `unblock:${task.id}`,
            `Odblokowano zadanie ${formatTaskLabel(task)}: poprzednik zakończony${startInfo}, status Do zrobienia.`
          );
        }
      }
    }

    if (changedInPass && iterations >= MAX_DEPENDENCY_ITERATIONS) {
      pushWarning(
        `Przerwano kaskadę terminów po ${MAX_DEPENDENCY_ITERATIONS} iteracjach (możliwy cykl zależności).`
      );
    }
  }

  // Zbuduj mapę zmian (patches) względem tablicy wejściowej
  const patches = new Map<string, Partial<Task>>();
  const trackedFields: Array<keyof Task> = [
    'status',
    'progress',
    'startDate',
    'dueDate',
    'durationDays',
    'completedAt',
  ];

  for (const updated of working) {
    const orig = originalById.get(updated.id);
    if (!orig) continue;

    const patch: Partial<Task> = {};
    let hasChanges = false;
    for (const field of trackedFields) {
      if (updated[field] !== orig[field]) {
        (patch as Record<string, unknown>)[field] = updated[field];
        hasChanges = true;
      }
    }

    if (hasChanges) {
      updated.updatedAt = nowIso;
      patch.updatedAt = nowIso;
      patches.set(updated.id, patch);
    }
  }

  return {
    patches,
    events,
    warnings,
    updatedTasks: working,
  };
}
