import React, { useRef, useState } from 'react';
import { Task, Project, User, TaskStatus, Comment, ActivityLog, TaskEvent } from '../types';
import type { TaskEventInput } from '../utils/taskEvents';
import { getTodayIso, addDaysIso } from '../utils/today';
import {
  calculateDurationDays,
  getTodayIsoInTimezone,
  normalizeDurationDays,
} from '../utils/deadlines';
import { applyDependencyRules } from '../utils/taskDependencies';
import type { NotificationToast } from './useAuthSession';
import { attemptSilentDeviceLogin } from '../utils/deviceLoginClient';
import {
  DEFAULT_PROGRESS_WEIGHTING,
  hasDirectSubtasks,
  type ProgressWeighting,
} from '../utils/progress';
import {
  canAccessProject,
  canCancelTask,
  canDeleteTasks,
  canRestoreCancelledTask,
  generateTaskCode,
} from '../utils/access';
import { can } from '../utils/permissions';
import { canReparent, reconcileParentCompletionOnReparent } from '../utils/taskTree';
import {
  buildTaskRemovalPlan,
  validateRemovalSelection,
} from '../utils/taskRemovalPlan';
import { getAppTimezone, getTaskStatuses } from '../utils/variableSettings';
import {
  getTaskStatusMeta,
  isTaskCancelled,
  isTaskCompleted,
  isTaskStatusClosed,
} from '../utils/taskMeta';
import {
  normalizeSubmitError,
  parseApiErrorResponse,
  type FormSubmitResult,
} from './useFormSubmit';

interface UseTaskActionsParams {
  tasks: Task[];
  setTasks: React.Dispatch<React.SetStateAction<Task[]>>;
  projects: Project[];
  setProjects?: React.Dispatch<React.SetStateAction<Project[]>>;
  currentUser: User;
  progressWeighting?: ProgressWeighting;
  editingTask: Task | null;
  setEditingTask: React.Dispatch<React.SetStateAction<Task | null>>;
  selectedTaskDetail: Task | null;
  setSelectedTaskDetail: React.Dispatch<React.SetStateAction<Task | null>>;
  setComments: React.Dispatch<React.SetStateAction<Comment[]>>;
  setActivityLogs?: React.Dispatch<React.SetStateAction<ActivityLog[]>>;
  setIsAuthenticated: React.Dispatch<React.SetStateAction<boolean>>;
  setNotificationToast: React.Dispatch<React.SetStateAction<NotificationToast | null>>;
  applyRevision: (rev: number) => void;
  fetchFreshState: (showNotification?: boolean) => Promise<void>;
  logActivity: (action: string, taskId?: string, details?: string) => void;
  onOpenDependencyDetails?: (details: { title: string; events: string[] }) => void;
}

const formatTasksCountPl = (n: number): string => {
  if (n === 1) return '1 zadanie';
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return `${n} zadania`;
  return `${n} zadań`;
};

const formatDeadlinesCountPl = (n: number): string => {
  if (n === 1) return '1 termin';
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return `${n} terminy`;
  return `${n} terminów`;
};

export function useTaskActions({
  tasks,
  setTasks,
  projects,
  setProjects,
  currentUser,
  progressWeighting = DEFAULT_PROGRESS_WEIGHTING,
  editingTask,
  setEditingTask,
  selectedTaskDetail,
  setSelectedTaskDetail,
  setComments,
  setActivityLogs,
  setIsAuthenticated,
  setNotificationToast,
  applyRevision,
  fetchFreshState,
  logActivity,
  onOpenDependencyDetails,
}: UseTaskActionsParams) {
  // Kolejka debouncingu 500 ms dla aktualizacji wielu pól jednego zadania
  const taskPatchDebounceTimers = useRef<
    Map<
      string,
      {
        timer: any;
        patch: Partial<Task>;
        baseRevision: number;
        previousTasksSnapshot?: Task[];
      }
    >
  >(new Map());
  const tasksRef = useRef<Task[]>(tasks);
  tasksRef.current = tasks;
  const [taskToDelete, setTaskToDeleteState] = useState<Task | null>(null);
  const [deleteTaskError, setDeleteTaskError] = useState<string | null>(null);
  const [isDeletingTask, setIsDeletingTask] = useState<boolean>(false);
  const setTaskToDelete = (next: Task | null) => {
    setDeleteTaskError(null);
    setTaskToDeleteState(next);
  };
  const [taskToCancel, setTaskToCancelState] = useState<Task | null>(null);
  const [cancelTaskError, setCancelTaskError] = useState<string | null>(null);
  const [isCancellingTask, setIsCancellingTask] = useState<boolean>(false);
  const setTaskToCancel = (next: Task | null) => {
    setCancelTaskError(null);
    setTaskToCancelState(next);
  };
  const clearCancelTaskError = () => {
    setCancelTaskError(null);
  };
  const [taskToRestore, setTaskToRestoreState] = useState<Task | null>(null);
  const [restoreTaskError, setRestoreTaskError] = useState<string | null>(null);
  const [isRestoringTask, setIsRestoringTask] = useState<boolean>(false);
  const setTaskToRestore = (next: Task | null) => {
    setRestoreTaskError(null);
    setTaskToRestoreState(next);
  };
  const [recentlyUnblockedTaskIds, setRecentlyUnblockedTaskIds] = useState<Set<string>>(() => new Set());
  const unblockTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const markTasksUnblocked = (taskIds: string[]) => {
    const validIds = taskIds.filter(Boolean);
    if (validIds.length === 0) return;
    setRecentlyUnblockedTaskIds((prev) => {
      const next = new Set(prev);
      for (const id of validIds) next.add(id);
      return next;
    });
    for (const id of validIds) {
      const prevTimer = unblockTimersRef.current.get(id);
      if (prevTimer) clearTimeout(prevTimer);
      const timer = setTimeout(() => {
        unblockTimersRef.current.delete(id);
        setRecentlyUnblockedTaskIds((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }, 900);
      unblockTimersRef.current.set(id, timer);
    }
  };

  const mergeServerTaskUpdate = (local: Task, srv: Task): Task => {
    const queued = taskPatchDebounceTimers.current.get(local.id);
    if (queued) {
      if (typeof srv.revision === 'number' && srv.revision > queued.baseRevision) {
        queued.baseRevision = srv.revision;
      }
      return local;
    }
    if (
      typeof local.revision === 'number' &&
      typeof srv.revision === 'number' &&
      srv.revision < local.revision
    ) {
      return local;
    }
    return srv;
  };

  const resolveEventTaskId = (eventText: string, taskList: Task[], fallbackTaskId?: string): string | undefined => {
    const match = eventText.match(/\[([^\]]+)\]/);
    if (match) {
      const code = match[1];
      const found = taskList.find((t) => t.code === code);
      if (found) return found.id;
    }
    return fallbackTaskId;
  };

  const applyServerDependencyEffects = (
    data: {
      task?: Task;
      affectedTasks?: Task[];
      affectedProjects?: Project[];
      events?: string[];
      cancelledIds?: string[];
      removedIds?: string[];
    },
    prevSnapshot?: Task[],
    options?: {
      mode?: 'default' | 'cancel' | 'restore' | 'cancel_selected' | 'delete_selected';
      primaryCount?: number;
    }
  ) => {
    if (setProjects && Array.isArray(data.affectedProjects) && data.affectedProjects.length > 0) {
      const affectedProjMap = new Map<string, Project>();
      for (const ap of data.affectedProjects) {
        if (ap && ap.id) affectedProjMap.set(ap.id, ap);
      }
      if (affectedProjMap.size > 0) {
        setProjects((prev) => prev.map((p) => affectedProjMap.get(p.id) || p));
      }
    }
    const mode = options?.mode ?? 'default';
    const baseTasks = prevSnapshot || tasksRef.current;
    const prevById = new Map<string, Task>();
    for (const t of baseTasks) prevById.set(t.id, t);

    const serverTask = data.task;
    const affected = Array.isArray(data.affectedTasks) ? data.affectedTasks : [];
    const allReturned = [...(serverTask ? [serverTask] : []), ...affected];
    const allCurrentTasks = tasksRef.current;

    const taskStatuses = getTaskStatuses();
    const excludedIds = new Set<string>([
      ...(Array.isArray(data.cancelledIds) ? data.cancelledIds : []),
      ...(Array.isArray(data.removedIds) ? data.removedIds : []),
    ]);

    const unblockedIds: string[] = [];
    for (const srv of allReturned) {
      if (!srv || !srv.id) continue;
      if (excludedIds.has(srv.id)) continue;
      if (isTaskCancelled(srv)) continue;
      const prev = prevById.get(srv.id);
      if (prev && prev.status === 'blocked' && srv.status !== 'blocked') {
        unblockedIds.push(srv.id);
      }
    }
    if (unblockedIds.length > 0) {
      markTasksUnblocked(unblockedIds);
    }

    const events = Array.isArray(data.events) ? data.events.filter(Boolean) : [];
    const combinedPool = [...allReturned, ...allCurrentTasks];
    for (const evt of events) {
      const targetId = resolveEventTaskId(evt, combinedPool, serverTask?.id);
      logActivity(evt, targetId);
    }

    let unlockedCount = 0;
    let shiftedCount = 0;
    for (const evt of events) {
      if (/^Odblokowano zadanie\b/i.test(evt)) unlockedCount += 1;
      else if (/^Przesunięto termin zadania\b/i.test(evt)) shiftedCount += 1;
    }

    if (mode === 'cancel_selected' || mode === 'delete_selected') {
      const count =
        typeof options?.primaryCount === 'number'
          ? options.primaryCount
          : mode === 'cancel_selected'
            ? (data.cancelledIds?.length ?? 0)
            : (data.removedIds?.length ?? 0);
      const verb = mode === 'cancel_selected' ? 'Anulowano' : 'Usunięto';
      const effectiveUnlocked = Math.max(unlockedCount, unblockedIds.length);
      const message = `${verb} ${count}, odblokowano ${effectiveUnlocked}, przesunięto ${shiftedCount} terminów`;
      setNotificationToast({
        message,
        type: 'success',
        durationMs: 8000,
        action:
          events.length > 0 && onOpenDependencyDetails
            ? {
                label: 'Szczegóły',
                onClick: () =>
                  onOpenDependencyDetails({
                    title:
                      mode === 'cancel_selected'
                        ? `Skutki anulowania zadań (${count})`
                        : `Skutki usunięcia zadań (${count})`,
                    events,
                  }),
              }
            : undefined,
      });
      return;
    }

    if (events.length === 0) {
      if (mode === 'cancel' && serverTask) {
        setNotificationToast({
          message: serverTask.code
            ? `Anulowano zadanie [${serverTask.code}].`
            : 'Anulowano zadanie.',
          type: 'success',
          durationMs: 5000,
        });
      } else if (mode === 'restore' && serverTask) {
        setNotificationToast({
          message: serverTask.code
            ? `Przywrócono zadanie [${serverTask.code}].`
            : 'Przywrócono zadanie.',
          type: 'success',
          durationMs: 5000,
        });
      }
      return;
    }

    const isPrimaryClosed = serverTask
      ? isTaskCompleted(serverTask, taskStatuses)
      : false;
    const prefix = serverTask?.code
      ? mode === 'cancel'
        ? `Anulowano [${serverTask.code}]. `
        : mode === 'restore'
          ? `Przywrócono [${serverTask.code}]. `
          : isPrimaryClosed
            ? `Ukończono [${serverTask.code}]. `
            : `Zaktualizowano [${serverTask.code}]. `
      : '';

    let summaryBody = '';
    if (unlockedCount > 0 && shiftedCount > 0) {
      summaryBody = `Odblokowano ${formatTasksCountPl(unlockedCount)}, przesunięto ${formatDeadlinesCountPl(shiftedCount)}`;
    } else if (unlockedCount > 0) {
      summaryBody = `Odblokowano ${formatTasksCountPl(unlockedCount)}`;
    } else if (shiftedCount > 0) {
      summaryBody = `Przesunięto ${formatDeadlinesCountPl(shiftedCount)}`;
    } else {
      summaryBody = events[0];
    }

    setNotificationToast({
      message: `${prefix}${summaryBody}`,
      type: 'success',
      durationMs: 8000,
      action: onOpenDependencyDetails
        ? {
            label: 'Szczegóły',
            icon: 'details',
            onClick: () =>
              onOpenDependencyDetails({
                title: serverTask?.code
                  ? `Skutki zmian dla zadania [${serverTask.code}]`
                  : 'Skutki zmian zależności',
                events,
              }),
          }
        : undefined,
    });
  };

  const restoreFromTrashById = async (trashId: string) => {
    try {
      const res = await fetch(`/api/trash/${encodeURIComponent(trashId)}/restore`, {
        method: 'POST',
        credentials: 'same-origin',
      });
      if (res.status === 401) {
        const deviceAuth = await attemptSilentDeviceLogin();
        if (!deviceAuth.ok) {
          setIsAuthenticated(false);
        }
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setNotificationToast({
          message: data.error || 'Nie udało się przywrócić elementu z kosza.',
          type: 'error',
        });
        return;
      }
      if (typeof data.revision === 'number') {
        applyRevision(data.revision);
      }
      await fetchFreshState(false);
      setNotificationToast({
        message: 'Przywrócono element z kosza.',
        type: 'success',
      });
    } catch {
      setNotificationToast({
        message: 'Błąd połączenia z serwerem podczas przywracania z kosza.',
        type: 'error',
      });
    }
  };

  const upsertActivityLogFromServer = (incoming: unknown) => {
    if (!incoming || typeof incoming !== 'object' || !setActivityLogs) return;
    const logItem = incoming as ActivityLog;
    if (!logItem.id) return;
    setActivityLogs((prev) => {
      const idx = prev.findIndex((a) => a.id === logItem.id);
      if (idx === -1) {
        return [logItem, ...prev].slice(0, 500);
      }
      const next = [...prev];
      next[idx] = logItem;
      return next;
    });
  };

  const saveTaskPatchToServer = async (
    taskId: string,
    patch: Partial<Task>,
    baseRevision?: number,
    retryCount = 0,
    prevSnapshot?: Task[]
  ): Promise<FormSubmitResult<Task>> => {
    const capturedSnapshot = prevSnapshot || tasksRef.current;
    try {
      const targetRev = baseRevision !== undefined ? baseRevision : 1;
      const res = await fetch(`/api/tasks/${taskId}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': String(targetRev),
        },
        body: JSON.stringify(patch),
      });

      if (res.status === 401) {
        const deviceAuth = await attemptSilentDeviceLogin();
        if (deviceAuth.ok && retryCount === 0) {
          return saveTaskPatchToServer(taskId, patch, baseRevision, retryCount + 1, capturedSnapshot);
        }
        if (!deviceAuth.ok) {
          setIsAuthenticated(false);
        }
        return {
          ok: false,
          status: 401,
          error: 'Sesja wygasła. Zaloguj się ponownie.',
        };
      }

      if (res.status === 409) {
        // Obsługa 409 Conflict: pobranie aktualnego zasobu, scalenie lokalnych zmian i ponowienie
        const conflictData = await res.json().catch(() => ({}));
        const currentTask: Task = conflictData.currentTask;
        if (currentTask && retryCount < 3) {
          // Last-write-wins dla edytowanego pola
          const mergedPatch: Partial<Task> = { ...patch };
          setNotificationToast({
            message: 'Zadanie zostało zmienione przez innego użytkownika, zastosowano Twoją wersję',
            type: 'info',
          });
          return await saveTaskPatchToServer(
            taskId,
            mergedPatch,
            currentTask.revision || 1,
            retryCount + 1,
            capturedSnapshot
          );
        }
        return {
          ok: false,
          status: 409,
          error:
            conflictData?.error ||
            'Konflikt wersji zadania. Odśwież dane i spróbuj ponownie.',
        };
      }

      if (res.ok) {
        const data = await res.json();
        if (typeof data.revision === 'number') {
          applyRevision(data.revision);
        }
        const serverUpdates = new Map<string, Task>();
        if (data.task && data.task.id) {
          serverUpdates.set(data.task.id, data.task);
        }
        if (Array.isArray(data.affectedTasks)) {
          for (const at of data.affectedTasks) {
            if (at && at.id) {
              serverUpdates.set(at.id, at);
            }
          }
        }
        if (serverUpdates.size > 0) {
          setTasks((prev) =>
            prev.map((t) => {
              const srv = serverUpdates.get(t.id);
              return srv ? mergeServerTaskUpdate(t, srv) : t;
            })
          );
          setSelectedTaskDetail((prev) => {
            if (!prev) return prev;
            const srv = serverUpdates.get(prev.id);
            return srv ? mergeServerTaskUpdate(prev, srv) : prev;
          });
        }
        upsertActivityLogFromServer(data.activityLog);
        applyServerDependencyEffects(data, capturedSnapshot);
        if (setProjects && Array.isArray(data.affectedProjects) && data.affectedProjects.length > 0) {
          const affectedProjMap = new Map<string, Project>();
          for (const ap of data.affectedProjects) {
            if (ap && ap.id) affectedProjMap.set(ap.id, ap);
          }
          if (affectedProjMap.size > 0) {
            setProjects((prev) => prev.map((p) => affectedProjMap.get(p.id) || p));
          }
        }
        if (Array.isArray(data.activatedProjects) && data.activatedProjects.length > 0) {
          await fetchFreshState(false);
        }
        return {
          ok: true,
          status: res.status,
          data: data.task as Task | undefined,
        };
      } else {
        const parsed = await parseApiErrorResponse(
          res,
          'Nie udało się zapisać zmian zadania na serwerze.'
        );
        setNotificationToast({
          message: parsed.error,
          type: 'error',
        });
        return {
          ok: false,
          status: res.status,
          error: parsed.error,
          field: parsed.field,
        };
      }
    } catch (err) {
      console.warn('Błąd zapisu zadania do API:', err);
      const normalized = normalizeSubmitError(
        err,
        'Nie udało się zapisać zmian zadania na serwerze.'
      );
      return {
        ok: false,
        error: normalized.error,
        field: normalized.field,
      };
    }
  };

  const queueTaskPatch = (
    taskId: string,
    patch: Partial<Task>,
    baseRevision?: number,
    previousTasksSnapshot?: Task[]
  ) => {
    const existing = taskPatchDebounceTimers.current.get(taskId);
    if (existing) {
      clearTimeout(existing.timer);
      existing.patch = { ...existing.patch, ...patch };
    } else {
      taskPatchDebounceTimers.current.set(taskId, {
        timer: null,
        patch,
        baseRevision: baseRevision || 1,
        previousTasksSnapshot,
      });
    }

    const record = taskPatchDebounceTimers.current.get(taskId)!;
    record.timer = setTimeout(() => {
      const queued = taskPatchDebounceTimers.current.get(taskId);
      taskPatchDebounceTimers.current.delete(taskId);
      if (queued) {
        void saveTaskPatchToServer(
          taskId,
          queued.patch,
          queued.baseRevision,
          0,
          queued.previousTasksSnapshot
        );
      }
    }, 500);
  };

  const createTaskOnServer = async (
    task: Task,
    retryCount = 0,
    prevSnapshot?: Task[]
  ): Promise<FormSubmitResult<Task>> => {
    const capturedSnapshot = prevSnapshot || tasksRef.current;
    try {
      const res = await fetch('/api/tasks', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(task),
      });
      if (res.status === 401) {
        const deviceAuth = await attemptSilentDeviceLogin();
        if (deviceAuth.ok && retryCount === 0) {
          return createTaskOnServer(task, retryCount + 1, capturedSnapshot);
        }
        if (!deviceAuth.ok) {
          setIsAuthenticated(false);
        }
        return {
          ok: false,
          status: 401,
          error: 'Sesja wygasła. Zaloguj się ponownie.',
        };
      }
      if (res.ok) {
        const data = await res.json();
        if (typeof data.revision === 'number') {
          applyRevision(data.revision);
        }
        if (data.task) {
          const affectedMap = new Map<string, Task>();
          if (Array.isArray(data.affectedTasks)) {
            for (const at of data.affectedTasks) {
              if (at && at.id) affectedMap.set(at.id, at);
            }
          }
          setTasks((prev) => {
            const exists = prev.some((t) => t.id === task.id || t.id === data.task.id);
            const nextList = exists
              ? prev.map((t) =>
                  t.id === task.id || t.id === data.task.id
                    ? mergeServerTaskUpdate(t, data.task)
                    : t
                )
              : [data.task, ...prev];
            return affectedMap.size > 0
              ? nextList.map((t) => {
                  const srv = affectedMap.get(t.id);
                  return srv ? mergeServerTaskUpdate(t, srv) : t;
                })
              : nextList;
          });
          if (affectedMap.size > 0) {
            setSelectedTaskDetail((prev) => {
              if (!prev) return prev;
              const srv = affectedMap.get(prev.id);
              return srv ? mergeServerTaskUpdate(prev, srv) : prev;
            });
          }
          applyServerDependencyEffects(data, capturedSnapshot);
          if (Array.isArray(data.activatedProjects) && data.activatedProjects.length > 0) {
            await fetchFreshState(false);
          }
          return {
            ok: true,
            status: res.status,
            data: data.task as Task,
          };
        }
        return {
          ok: false,
          status: res.status,
          error: 'Nieprawidłowa odpowiedź serwera podczas tworzenia zadania.',
        };
      } else {
        const parsed = await parseApiErrorResponse(
          res,
          'Nie udało się zapisać nowego zadania na serwerze.'
        );
        setNotificationToast({
          message: parsed.error,
          type: 'error',
        });
        return {
          ok: false,
          status: res.status,
          error: parsed.error,
          field: parsed.field,
        };
      }
    } catch (err) {
      console.warn('Błąd tworzenia zadania na serwerze:', err);
      const normalized = normalizeSubmitError(
        err,
        'Nie udało się zapisać nowego zadania na serwerze.'
      );
      return {
        ok: false,
        error: normalized.error,
        field: normalized.field,
      };
    }
  };

  const deleteTaskOnServer = async (
    taskId: string,
    retryCount = 0
  ): Promise<{ ok: boolean; error?: string }> => {
    try {
      const res = await fetch(`/api/tasks/${taskId}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      if (res.status === 401) {
        const deviceAuth = await attemptSilentDeviceLogin();
        if (deviceAuth.ok && retryCount === 0) {
          return deleteTaskOnServer(taskId, retryCount + 1);
        }
        if (!deviceAuth.ok) {
          setIsAuthenticated(false);
        }
        return { ok: false, error: 'Sesja wygasła. Zaloguj się ponownie.' };
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const errorMsg =
          typeof data?.error === 'string' && data.error.trim()
            ? data.error
            : 'Nie udało się usunąć zadania.';
        return { ok: false, error: errorMsg };
      }

      if (typeof data.revision === 'number') {
        applyRevision(data.revision);
      }

      const capturedSnapshot = tasksRef.current;
      const deletedTask = capturedSnapshot.find((t) => t.id === taskId);
      const serverUpdates = new Map<string, Task>();
      if (Array.isArray(data.affectedTasks)) {
        for (const at of data.affectedTasks) {
          if (at && at.id) {
            serverUpdates.set(at.id, at);
          }
        }
      }

      setTasks((prev) =>
        prev
          .filter((t) => t.id !== taskId)
          .map((t) => {
            const srv = serverUpdates.get(t.id);
            let nextTask = t;
            let changed = false;

            if (nextTask.parentId === taskId) {
              const { parentId: _omitParent, ...rest } = nextTask;
              nextTask = rest;
              changed = true;
            }
            if (Array.isArray(nextTask.blockingTaskIds) && nextTask.blockingTaskIds.includes(taskId)) {
              nextTask = {
                ...nextTask,
                blockingTaskIds: nextTask.blockingTaskIds.filter((id) => id !== taskId),
              };
              changed = true;
            }
            if (Array.isArray(nextTask.dependencies) && nextTask.dependencies.includes(taskId)) {
              nextTask = {
                ...nextTask,
                dependencies: nextTask.dependencies.filter((id) => id !== taskId),
              };
              changed = true;
            }

            if (srv) {
              return mergeServerTaskUpdate(changed ? nextTask : t, srv);
            }
            return nextTask;
          })
      );

      setSelectedTaskDetail((prev) => {
        if (!prev) return prev;
        if (prev.id === taskId) return null;
        const srv = serverUpdates.get(prev.id);
        return srv ? mergeServerTaskUpdate(prev, srv) : prev;
      });

      if (deletedTask) {
        logActivity(
          `${currentUser.name} usunął zadanie [${deletedTask.code}]: ${deletedTask.title}`,
          taskId
        );
      }

      applyServerDependencyEffects(
        {
          affectedTasks: Array.isArray(data.affectedTasks) ? data.affectedTasks : undefined,
          events: Array.isArray(data.events) ? data.events : undefined,
        },
        capturedSnapshot
      );

      setNotificationToast({
        message: 'Przeniesiono do kosza',
        type: 'info',
        durationMs: 8000,
        action:
          typeof data.trashId === 'string'
            ? {
                label: 'Cofnij',
                onClick: () => restoreFromTrashById(data.trashId),
              }
            : undefined,
      });

      return { ok: true };
    } catch (err) {
      console.warn('Błąd usuwania zadania z serwera:', err);
      const normalized = normalizeSubmitError(
        err,
        'Błąd połączenia z serwerem podczas usuwania zadania.'
      );
      return { ok: false, error: normalized.error };
    }
  };

  const createCommentOnServer = async (
    comment: Comment,
    retryCount = 0
  ): Promise<FormSubmitResult<Comment>> => {
    try {
      const res = await fetch('/api/comments', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(comment),
      });
      if (res.status === 401) {
        const deviceAuth = await attemptSilentDeviceLogin();
        if (deviceAuth.ok && retryCount === 0) {
          return createCommentOnServer(comment, retryCount + 1);
        }
        if (!deviceAuth.ok) {
          setIsAuthenticated(false);
        }
        return {
          ok: false,
          status: 401,
          error: 'Sesja wygasła. Zaloguj się ponownie.',
        };
      }
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        if (typeof data.revision === 'number') {
          applyRevision(data.revision);
        }
        return {
          ok: true,
          status: res.status,
          data: (data?.comment as Comment | undefined) || comment,
        };
      } else {
        const parsed = await parseApiErrorResponse(
          res,
          'Nie udało się zapisać komentarza na serwerze.'
        );
        setNotificationToast({
          message: parsed.error,
          type: 'error',
        });
        return {
          ok: false,
          status: res.status,
          error: parsed.error,
          field: parsed.field,
        };
      }
    } catch (err) {
      console.warn('Błąd dodawania komentarza na serwerze:', err);
      const normalized = normalizeSubmitError(
        err,
        'Nie udało się zapisać komentarza na serwerze.'
      );
      return {
        ok: false,
        error: normalized.error,
        field: normalized.field,
      };
    }
  };

  /**
   * Safe task selection handler: normalizes all fields to prevent any drawer crash
   */
  const handleSelectTask = (task: Task) => {
    if (!task) return;
    const priority = (task.priority as any) === 'medium' ? 'normal' : (task.priority || 'normal');
    const safeTask: Task = {
      ...task,
      title: task.title || 'Zadanie',
      code: task.code || 'ZAD',
      priority,
      status: task.status || 'to_do',
      durationDays: normalizeDurationDays(
        task.durationDays,
        calculateDurationDays(task.startDate, task.dueDate)
      ),
      startDate: task.startDate || getTodayIso(),
      dueDate: task.dueDate || addDaysIso(getTodayIso(), 7),
      progress: task.progress !== undefined ? task.progress : 0,
      blockingTaskIds: Array.isArray(task.blockingTaskIds) ? task.blockingTaskIds : (task.dependencies || []),
      dependencies: Array.isArray(task.dependencies) ? task.dependencies : (task.blockingTaskIds || []),
      tags: Array.isArray(task.tags) ? task.tags : [],
    };
    setSelectedTaskDetail(safeTask);
  };

  /**
   * DEPENDENCY & TREE HIERARCHY ENGINE
   */
  const processDependencyRules = (
    currentTasks: Task[],
    previousTasks?: Task[]
  ): { updatedTasks: Task[]; triggeredEvents: string[] } => {
    const taskStatuses = getTaskStatuses();
    const timezone = getAppTimezone();
    const today = getTodayIsoInTimezone(timezone);
    const res = applyDependencyRules(currentTasks, {
      today,
      timezone,
      statuses: taskStatuses,
      previousTasks,
    });
    return {
      updatedTasks: res.updatedTasks,
      triggeredEvents: res.events,
    };
  };

  // Task actions
  const handleSaveTask = async (
    taskData: Omit<Task, 'id' | 'code' | 'createdAt' | 'updatedAt'>
  ): Promise<FormSubmitResult<Task>> => {
    const currentTasks = tasksRef.current;
    let savedTask: Task;

    if (editingTask) {
      const isParentTask = hasDirectSubtasks(currentTasks, editingTask.id);
      const patchToSend: Partial<Task> = isParentTask
        ? (() => {
            const { progress: _omitProgress, ...rest } = taskData;
            return rest;
          })()
        : taskData;

      const queued = taskPatchDebounceTimers.current.get(editingTask.id);
      if (queued) {
        clearTimeout(queued.timer);
        taskPatchDebounceTimers.current.delete(editingTask.id);
      }
      const mergedPatch: Partial<Task> = queued
        ? { ...queued.patch, ...patchToSend }
        : patchToSend;
      const baseRevision = queued?.baseRevision ?? (editingTask.revision || 1);

      const result = await saveTaskPatchToServer(
        editingTask.id,
        mergedPatch,
        baseRevision,
        0,
        currentTasks
      );
      if (!result.ok) {
        return result;
      }

      savedTask = result.data || {
        ...editingTask,
        ...mergedPatch,
        updatedAt: new Date().toISOString(),
      };

      setEditingTask(null);
      return { ok: true, status: result.status, data: savedTask };
    }

    const targetProject = projects.find((p) => p.id === taskData.projectId) || projects[0];
    if (!targetProject) {
      return {
        ok: false,
        error: 'Nie znaleziono wybranego projektu.',
        field: 'projectId',
      };
    }
    const existingProjectTasksCount = currentTasks.filter(
      (t) => t.projectId === targetProject.id
    ).length;
    const code = generateTaskCode(targetProject.key, existingProjectTasksCount);

    const newTask: Task = {
      ...taskData,
      id: `tsk-${Date.now()}`,
      code,
      revision: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const result = await createTaskOnServer(newTask, 0, currentTasks);
    if (!result.ok || !result.data) {
      return result;
    }

    savedTask = result.data;

    logActivity(
      `${currentUser.name} utworzył nowe zadanie [${savedTask.code || code}]: ${savedTask.title}`,
      savedTask.id,
      `Czas: ${savedTask.durationDays} dni, Priorytet: ${savedTask.priority}`
    );

    setEditingTask(null);
    return { ok: true, status: result.status, data: savedTask };
  };

  const handleDeleteTask = (taskId: string) => {
    if (!canDeleteTasks(currentUser)) {
      setNotificationToast({
        message: 'Usuwanie zadań jest dostępne tylko dla administratora.',
        type: 'error',
      });
      return;
    }
    const target = tasks.find((t) => t.id === taskId);
    if (!target) return;
    setDeleteTaskError(null);
    setTaskToDeleteState(target);
  };

  const deleteSelectedTasksOnServer = async (
    rootTaskId: string,
    taskIds: string[],
    baseRevision?: number,
    expectedRevisions?: Record<string, number>,
    retryCount = 0
  ): Promise<{ ok: boolean; error?: string }> => {
    try {
      const targetRev = baseRevision !== undefined ? baseRevision : 1;
      const res = await fetch(`/api/tasks/${encodeURIComponent(rootTaskId)}/delete-selected`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': String(targetRev),
        },
        body: JSON.stringify({
          taskIds,
          expectedRevision: targetRev,
          ...(expectedRevisions ? { expectedRevisions } : {}),
        }),
      });
      if (res.status === 401) {
        const deviceAuth = await attemptSilentDeviceLogin();
        if (deviceAuth.ok && retryCount === 0) {
          return deleteSelectedTasksOnServer(
            rootTaskId,
            taskIds,
            baseRevision,
            expectedRevisions,
            retryCount + 1
          );
        }
        if (!deviceAuth.ok) {
          setIsAuthenticated(false);
        }
        return { ok: false, error: 'Sesja wygasła. Zaloguj się ponownie.' };
      }
      if (!res.ok) {
        const parsed = await parseApiErrorResponse(res, 'Nie udało się usunąć wybranych zadań.');
        return { ok: false, error: parsed.error };
      }
      const data = await res.json();
      if (typeof data.revision === 'number') {
        applyRevision(data.revision);
      }
      const capturedSnapshot = tasksRef.current;
      const removedIds: string[] = Array.isArray(data.removedIds) ? data.removedIds : taskIds;
      const removedSet = new Set(removedIds);
      const serverUpdates = new Map<string, Task>();
      if (Array.isArray(data.affectedTasks)) {
        for (const at of data.affectedTasks) {
          if (at && at.id && !removedSet.has(at.id)) {
            serverUpdates.set(at.id, at);
          }
        }
      }

      setTasks((prev) =>
        prev
          .filter((t) => !removedSet.has(t.id))
          .map((t) => {
            const srv = serverUpdates.get(t.id);
            let nextTask = t;
            let changed = false;

            if (nextTask.parentId && removedSet.has(nextTask.parentId)) {
              const { parentId: _omitParent, ...rest } = nextTask;
              nextTask = rest;
              changed = true;
            }
            if (
              Array.isArray(nextTask.blockingTaskIds) &&
              nextTask.blockingTaskIds.some((id) => removedSet.has(id))
            ) {
              nextTask = {
                ...nextTask,
                blockingTaskIds: nextTask.blockingTaskIds.filter((id) => !removedSet.has(id)),
              };
              changed = true;
            }
            if (
              Array.isArray(nextTask.dependencies) &&
              nextTask.dependencies.some((id) => removedSet.has(id))
            ) {
              nextTask = {
                ...nextTask,
                dependencies: nextTask.dependencies.filter((id) => !removedSet.has(id)),
              };
              changed = true;
            }

            if (srv) {
              return mergeServerTaskUpdate(changed ? nextTask : t, srv);
            }
            return nextTask;
          })
      );

      setSelectedTaskDetail((prev) => {
        if (!prev) return prev;
        if (removedSet.has(prev.id)) return null;
        const srv = serverUpdates.get(prev.id);
        return srv ? mergeServerTaskUpdate(prev, srv) : prev;
      });

      const removedCodes = removedIds
        .map((rid) => capturedSnapshot.find((t) => t.id === rid)?.code || rid)
        .join(', ');
      logActivity(
        `${currentUser.name} usunął wybrane zadania (${removedIds.length}): ${removedCodes}`,
        rootTaskId
      );

      applyServerDependencyEffects(
        {
          affectedTasks: Array.isArray(data.affectedTasks) ? data.affectedTasks : undefined,
          events: Array.isArray(data.events) ? data.events : undefined,
          removedIds,
        },
        capturedSnapshot,
        { mode: 'delete_selected', primaryCount: removedIds.length }
      );

      if (Array.isArray(data.activatedProjects) && data.activatedProjects.length > 0) {
        await fetchFreshState(false);
      }

      return { ok: true };
    } catch (err) {
      const normalized = normalizeSubmitError(
        err,
        'Błąd połączenia z serwerem podczas usuwania zadań.'
      );
      return { ok: false, error: normalized.error };
    }
  };

  const confirmDeleteTask = async (selectedTaskIds?: string[]) => {
    if (!taskToDelete || isDeletingTask) return;
    if (!canDeleteTasks(currentUser)) {
      setDeleteTaskError(
        'Usuwanie zadań jest dostępne tylko dla administratora. Jeśli jesteś przypisany do zadania, możesz je anulować.'
      );
      return;
    }
    const taskId = taskToDelete.id;
    setIsDeletingTask(true);
    setDeleteTaskError(null);
    let result: { ok: boolean; error?: string };
    if (Array.isArray(selectedTaskIds)) {
      if (selectedTaskIds.length === 0) {
        setIsDeletingTask(false);
        setDeleteTaskError('Nie wybrano żadnych zadań do usunięcia.');
        return;
      }
      const expectedRevisions: Record<string, number> = {};
      for (const tid of new Set([taskId, ...selectedTaskIds])) {
        const found = tasksRef.current.find((t) => t.id === tid);
        if (found) expectedRevisions[tid] = found.revision || 1;
      }
      result = await deleteSelectedTasksOnServer(
        taskId,
        selectedTaskIds,
        taskToDelete.revision || 1,
        expectedRevisions
      );
    } else {
      result = await deleteTaskOnServer(taskId);
    }
    setIsDeletingTask(false);
    if (!result.ok) {
      setDeleteTaskError(result.error || 'Nie udało się usunąć zadania.');
      return;
    }
    setTaskToDeleteState(null);
    setDeleteTaskError(null);
  };

  const cancelTaskOnServer = async (
    taskId: string,
    reason: string,
    baseRevision?: number,
    options?: {
      taskIds?: string[];
      expectedRevisions?: Record<string, number>;
    },
    retryCount = 0
  ): Promise<{ ok: boolean; error?: string }> => {
    try {
      const targetRev = baseRevision !== undefined ? baseRevision : 1;
      const bodyPayload: Record<string, any> = {
        reason,
        expectedRevision: targetRev,
      };
      if (Array.isArray(options?.taskIds)) {
        bodyPayload.taskIds = options.taskIds;
      }
      if (options?.expectedRevisions) {
        bodyPayload.expectedRevisions = options.expectedRevisions;
      }
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': String(targetRev),
        },
        body: JSON.stringify(bodyPayload),
      });
      if (res.status === 401) {
        const deviceAuth = await attemptSilentDeviceLogin();
        if (deviceAuth.ok && retryCount === 0) {
          return cancelTaskOnServer(taskId, reason, baseRevision, options, retryCount + 1);
        }
        if (!deviceAuth.ok) {
          setIsAuthenticated(false);
        }
        return { ok: false, error: 'Sesja wygasła. Zaloguj się ponownie.' };
      }
      if (!res.ok) {
        const parsed = await parseApiErrorResponse(res, 'Nie udało się anulować zadania.');
        return { ok: false, error: parsed.error };
      }
      const data = await res.json();
      if (typeof data.revision === 'number') {
        applyRevision(data.revision);
      }
      const capturedSnapshot = tasksRef.current;
      const serverUpdates = new Map<string, Task>();
      if (data.task && data.task.id) {
        serverUpdates.set(data.task.id, data.task);
      }
      if (Array.isArray(data.affectedTasks)) {
        for (const at of data.affectedTasks) {
          if (at && at.id) {
            serverUpdates.set(at.id, at);
          }
        }
      }
      if (serverUpdates.size > 0) {
        setTasks((prev) =>
          prev.map((t) => {
            const srv = serverUpdates.get(t.id);
            return srv ? mergeServerTaskUpdate(t, srv) : t;
          })
        );
        setSelectedTaskDetail((prev) => {
          if (!prev) return prev;
          const srv = serverUpdates.get(prev.id);
          return srv ? mergeServerTaskUpdate(prev, srv) : prev;
        });
      }
      const trimmedReason = reason.trim();
      const isSelectedMode = Array.isArray(options?.taskIds);
      const cancelledIds: string[] = Array.isArray(data.cancelledIds)
        ? data.cancelledIds
        : isSelectedMode
          ? options!.taskIds!
          : [taskId];
      if (isSelectedMode) {
        const cancelledCodes = cancelledIds
          .map((cid) => capturedSnapshot.find((t) => t.id === cid)?.code || cid)
          .join(', ');
        logActivity(
          `${currentUser.name} anulował wybrane zadania (${cancelledIds.length}): ${cancelledCodes}${trimmedReason ? ` (powód: ${trimmedReason})` : ''}`,
          taskId
        );
        applyServerDependencyEffects(data, capturedSnapshot, {
          mode: 'cancel_selected',
          primaryCount: cancelledIds.length,
        });
      } else {
        const taskCode = data.task?.code || capturedSnapshot.find((t) => t.id === taskId)?.code || taskId;
        logActivity(
          `${currentUser.name} anulował zadanie [${taskCode}]${trimmedReason ? ` (powód: ${trimmedReason})` : ''}`,
          taskId
        );
        applyServerDependencyEffects(data, capturedSnapshot, { mode: 'cancel' });
      }
      if (Array.isArray(data.activatedProjects) && data.activatedProjects.length > 0) {
        await fetchFreshState(false);
      }
      return { ok: true };
    } catch (err) {
      const normalized = normalizeSubmitError(err, 'Błąd połączenia z serwerem podczas anulowania zadania.');
      return { ok: false, error: normalized.error };
    }
  };

  const handleRequestCancelTask = (taskId: string) => {
    const target = tasksRef.current.find((t) => t.id === taskId);
    if (!target) return;
    const taskStatuses = getTaskStatuses();
    if (isTaskCancelled(target) || isTaskCompleted(target, taskStatuses)) {
      return;
    }
    const targetProject = projects.find((p) => p.id === target.projectId) || null;
    if (!canCancelTask(currentUser, target, targetProject)) {
      setNotificationToast({
        message: 'Anulować zadanie może wyłącznie administrator lub osoba przypisana do zadania.',
        type: 'error',
      });
      return;
    }
    setCancelTaskError(null);
    setTaskToCancelState(target);
  };

  const confirmCancelTask = async (reason: string, selectedTaskIds?: string[]) => {
    if (!taskToCancel || isCancellingTask) return;
    const targetProject = projects.find((p) => p.id === taskToCancel.projectId) || null;
    const isSelectedMode = Array.isArray(selectedTaskIds);
    if (isSelectedMode) {
      if (selectedTaskIds.length === 0) {
        setCancelTaskError('Nie wybrano żadnych zadań do anulowania.');
        return;
      }
      const plan = buildTaskRemovalPlan(tasksRef.current, taskToCancel.id, 'cancel', currentUser, {
        project: targetProject,
        taskStatuses: getTaskStatuses(),
      });
      const validation = validateRemovalSelection(plan, selectedTaskIds);
      if (!validation.valid) {
        setCancelTaskError(validation.error || 'Nieprawidłowy wybór zadań.');
        return;
      }
      for (const tid of selectedTaskIds) {
        const queued = taskPatchDebounceTimers.current.get(tid);
        if (queued) {
          clearTimeout(queued.timer);
          taskPatchDebounceTimers.current.delete(tid);
        }
      }
      const expectedRevisions: Record<string, number> = {};
      for (const tid of new Set([taskToCancel.id, ...selectedTaskIds])) {
        const found = tasksRef.current.find((t) => t.id === tid);
        if (found) expectedRevisions[tid] = found.revision || 1;
      }
      setIsCancellingTask(true);
      setCancelTaskError(null);
      const result = await cancelTaskOnServer(
        taskToCancel.id,
        reason,
        taskToCancel.revision || 1,
        { taskIds: selectedTaskIds, expectedRevisions }
      );
      setIsCancellingTask(false);
      if (!result.ok) {
        setCancelTaskError(result.error || 'Nie udało się anulować zadania.');
        return;
      }
      setTaskToCancelState(null);
      setCancelTaskError(null);
      return;
    }

    if (!canCancelTask(currentUser, taskToCancel, targetProject)) {
      setCancelTaskError('Anulować zadanie może wyłącznie administrator lub osoba przypisana do zadania.');
      return;
    }
    const queued = taskPatchDebounceTimers.current.get(taskToCancel.id);
    if (queued) {
      clearTimeout(queued.timer);
      taskPatchDebounceTimers.current.delete(taskToCancel.id);
    }
    setIsCancellingTask(true);
    setCancelTaskError(null);
    const result = await cancelTaskOnServer(
      taskToCancel.id,
      reason,
      taskToCancel.revision || 1
    );
    setIsCancellingTask(false);
    if (!result.ok) {
      setCancelTaskError(result.error || 'Nie udało się anulować zadania.');
      return;
    }
    setTaskToCancelState(null);
    setCancelTaskError(null);
  };

  const restoreTaskOnServer = async (
    taskId: string,
    baseRevision?: number,
    retryCount = 0
  ): Promise<{ ok: boolean; error?: string }> => {
    try {
      const targetRev = baseRevision !== undefined ? baseRevision : 1;
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/restore`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': String(targetRev),
        },
        body: JSON.stringify({ expectedRevision: targetRev }),
      });
      if (res.status === 401) {
        const deviceAuth = await attemptSilentDeviceLogin();
        if (deviceAuth.ok && retryCount === 0) {
          return restoreTaskOnServer(taskId, baseRevision, retryCount + 1);
        }
        if (!deviceAuth.ok) {
          setIsAuthenticated(false);
        }
        return { ok: false, error: 'Sesja wygasła. Zaloguj się ponownie.' };
      }
      if (!res.ok) {
        const parsed = await parseApiErrorResponse(res, 'Nie udało się przywrócić zadania.');
        return { ok: false, error: parsed.error };
      }
      const data = await res.json();
      if (typeof data.revision === 'number') {
        applyRevision(data.revision);
      }
      const capturedSnapshot = tasksRef.current;
      const serverUpdates = new Map<string, Task>();
      if (data.task && data.task.id) {
        serverUpdates.set(data.task.id, data.task);
      }
      if (Array.isArray(data.affectedTasks)) {
        for (const at of data.affectedTasks) {
          if (at && at.id) {
            serverUpdates.set(at.id, at);
          }
        }
      }
      if (serverUpdates.size > 0) {
        setTasks((prev) =>
          prev.map((t) => {
            const srv = serverUpdates.get(t.id);
            return srv ? mergeServerTaskUpdate(t, srv) : t;
          })
        );
        setSelectedTaskDetail((prev) => {
          if (!prev) return prev;
          const srv = serverUpdates.get(prev.id);
          return srv ? mergeServerTaskUpdate(prev, srv) : prev;
        });
      }
      const taskCode = data.task?.code || capturedSnapshot.find((t) => t.id === taskId)?.code || taskId;
      logActivity(
        `${currentUser.name} przywrócił anulowane zadanie [${taskCode}]`,
        taskId
      );
      applyServerDependencyEffects(data, capturedSnapshot, { mode: 'restore' });
      if (Array.isArray(data.activatedProjects) && data.activatedProjects.length > 0) {
        await fetchFreshState(false);
      }
      return { ok: true };
    } catch (err) {
      const normalized = normalizeSubmitError(err, 'Błąd połączenia z serwerem podczas przywracania zadania.');
      return { ok: false, error: normalized.error };
    }
  };

  const handleRequestRestoreTask = (taskId: string) => {
    const target = tasksRef.current.find((t) => t.id === taskId);
    if (!target || !isTaskCancelled(target)) return;
    const targetProject = projects.find((p) => p.id === target.projectId) || null;
    if (!canRestoreCancelledTask(currentUser, target, targetProject)) {
      setNotificationToast({
        message: 'Przywrócić anulowane zadanie może wyłącznie administrator lub osoba przypisana do zadania.',
        type: 'error',
      });
      return;
    }
    setRestoreTaskError(null);
    setTaskToRestoreState(target);
  };

  const confirmRestoreTask = async () => {
    if (!taskToRestore || isRestoringTask) return;
    const targetProject = projects.find((p) => p.id === taskToRestore.projectId) || null;
    if (!canRestoreCancelledTask(currentUser, taskToRestore, targetProject)) {
      setRestoreTaskError('Przywrócić anulowane zadanie może wyłącznie administrator lub osoba przypisana do zadania.');
      return;
    }
    setIsRestoringTask(true);
    setRestoreTaskError(null);
    const result = await restoreTaskOnServer(
      taskToRestore.id,
      taskToRestore.revision || 1
    );
    setIsRestoringTask(false);
    if (!result.ok) {
      setRestoreTaskError(result.error || 'Nie udało się przywrócić zadania.');
      return;
    }
    setTaskToRestoreState(null);
    setRestoreTaskError(null);
  };

  const handleUpdateStatus = async (taskId: string, newStatus: TaskStatus, immediate = false) => {
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return;
    if (newStatus === 'cancelled' || isTaskCancelled(task)) return;

    const taskStatuses = getTaskStatuses();
    const blockerIds = task.blockingTaskIds || task.dependencies || [];
    const unfinishedBlockers = tasks.filter(
      (t) => blockerIds.includes(t.id) && !isTaskStatusClosed(t.status, taskStatuses)
    );

    if (
      unfinishedBlockers.length > 0 &&
      (newStatus === 'in_progress' || isTaskStatusClosed(newStatus, taskStatuses))
    ) {
      setNotificationToast({
        message:
          `Nie można przenieść zadania [${task.code}] przed ukończeniem zadań blokujących: ` +
          unfinishedBlockers.map((b) => `[${b.code}] ${b.title}`).join(', '),
        type: 'error',
      });
      return;
    }

    const isParentTask = hasDirectSubtasks(tasks, taskId);
    const nextIsClosed = isTaskStatusClosed(newStatus, taskStatuses);
    const prevIsClosed = isTaskCompleted(task, taskStatuses);
    const progress = nextIsClosed
      ? 100
      : prevIsClosed && task.progress === 100 && !isTaskCancelled(newStatus)
        ? 99
        : task.progress;
    const updated: Task = {
      ...task,
      status: newStatus,
      ...(isParentTask ? {} : { progress }),
      updatedAt: new Date().toISOString(),
    };

    const prevSnapshot = tasks;
    const newTaskList = tasks.map((t) => (t.id === taskId ? updated : t));
    const { updatedTasks } = processDependencyRules(newTaskList, prevSnapshot);
    const optimisticUnblocked = updatedTasks
      .filter((ut) => {
        const prev = prevSnapshot.find((p) => p.id === ut.id);
        return prev?.status === 'blocked' && ut.status !== 'blocked';
      })
      .map((ut) => ut.id);
    if (optimisticUnblocked.length > 0) {
      markTasksUnblocked(optimisticUnblocked);
    }
    setTasks(updatedTasks);

    if (selectedTaskDetail?.id === taskId) {
      const refreshed = updatedTasks.find((t) => t.id === taskId);
      if (refreshed) handleSelectTask(refreshed);
    }

    const statusPatch: Partial<Task> = isParentTask
      ? { status: newStatus }
      : { status: newStatus, progress };

    if (immediate || task.status === 'waiting') {
      const existing = taskPatchDebounceTimers.current.get(taskId);
      if (existing) {
        clearTimeout(existing.timer);
        taskPatchDebounceTimers.current.delete(taskId);
      }
      await saveTaskPatchToServer(
        taskId,
        { ...(existing?.patch || {}), ...statusPatch },
        existing?.baseRevision ?? (task.revision || 1),
        0,
        existing?.previousTasksSnapshot ?? prevSnapshot
      );
    } else {
      queueTaskPatch(taskId, statusPatch, task.revision || 1, prevSnapshot);
    }
  };

  const handleUpdateProgress = (taskId: string, progress: number) => {
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return;
    if (hasDirectSubtasks(tasks, taskId)) return;
    if (isTaskCancelled(task)) return;

    const taskStatuses = getTaskStatuses();
    const isActivatingWaiting = task.status === 'waiting' && progress > 1;
    const transitionedTo100 = Number(task.progress ?? 0) < 100 && progress === 100;
    const status: TaskStatus =
      transitionedTo100 && !isTaskCancelled(task)
        ? isTaskStatusClosed(task.status, taskStatuses)
          ? task.status
          : 'done'
        : isActivatingWaiting
          ? 'in_progress'
          : task.status;
    const updated: Task = {
      ...task,
      progress,
      status,
      updatedAt: new Date().toISOString(),
    };

    const prevSnapshot = tasks;
    const newTaskList = tasks.map((t) => (t.id === taskId ? updated : t));
    const { updatedTasks } = processDependencyRules(newTaskList, prevSnapshot);
    const optimisticUnblocked = updatedTasks
      .filter((ut) => {
        const prev = prevSnapshot.find((p) => p.id === ut.id);
        return prev?.status === 'blocked' && ut.status !== 'blocked';
      })
      .map((ut) => ut.id);
    if (optimisticUnblocked.length > 0) {
      markTasksUnblocked(optimisticUnblocked);
    }
    setTasks(updatedTasks);

    if (selectedTaskDetail?.id === taskId) {
      const refreshed = updatedTasks.find((t) => t.id === taskId);
      if (refreshed) handleSelectTask(refreshed);
    }

    if (isActivatingWaiting) {
      const existing = taskPatchDebounceTimers.current.get(taskId);
      if (existing) {
        clearTimeout(existing.timer);
        taskPatchDebounceTimers.current.delete(taskId);
      }
      void saveTaskPatchToServer(
        taskId,
        { ...(existing?.patch || {}), progress, status },
        existing?.baseRevision ?? (task.revision || 1),
        0,
        existing?.previousTasksSnapshot ?? prevSnapshot
      );
    } else {
      queueTaskPatch(taskId, { progress, status }, task.revision || 1, prevSnapshot);
    }
  };

  const handleUpdateTaskFields = (taskId: string, patch: Partial<Task>) => {
    const currentList = tasksRef.current;
    const task = currentList.find((t) => t.id === taskId);
    if (!task || isTaskCancelled(task)) return;
    const targetProject = projects.find((p) => p.id === task.projectId);
    if (!currentUser || !can(currentUser, 'tasks.edit', { type: 'task', task, project: targetProject })) {
      return;
    }

    const queued = taskPatchDebounceTimers.current.get(taskId);
    if (queued) {
      clearTimeout(queued.timer);
      taskPatchDebounceTimers.current.delete(taskId);
    }

    const basePatch: Partial<Task> = queued ? { ...queued.patch, ...patch } : { ...patch };
    const isParentTask = hasDirectSubtasks(currentList, taskId);
    const mergedPatch: Partial<Task> = isParentTask
      ? (() => {
          const { progress: _omitProgress, ...rest } = basePatch;
          return rest;
        })()
      : basePatch;

    const nextStart = mergedPatch.startDate ?? task.startDate;
    const nextDue = mergedPatch.dueDate ?? task.dueDate;
    if (('startDate' in mergedPatch || 'dueDate' in mergedPatch) && !('durationDays' in mergedPatch)) {
      if (nextStart && nextDue) {
        mergedPatch.durationDays = calculateDurationDays(nextStart, nextDue);
      }
    }

    const updated: Task = {
      ...task,
      ...mergedPatch,
      updatedAt: new Date().toISOString(),
    };

    const newTaskList = currentList.map((t) => (t.id === taskId ? updated : t));
    const { updatedTasks } = processDependencyRules(newTaskList, currentList);
    tasksRef.current = updatedTasks;
    setTasks(updatedTasks);

    if (selectedTaskDetail?.id === taskId) {
      const refreshed = updatedTasks.find((t) => t.id === taskId);
      if (refreshed) handleSelectTask(refreshed);
    }

    const baseRev = queued?.baseRevision ?? (task.revision !== undefined ? task.revision : 1);
    void saveTaskPatchToServer(
      taskId,
      mergedPatch,
      baseRev,
      0,
      queued?.previousTasksSnapshot ?? currentList
    );
  };

  const handleReparentTask = async (
    taskId: string,
    newParentId: string | null,
    options?: {
      isUndo?: boolean;
      overrideRevision?: number;
      restoreLeaves?: Array<{ id: string; status: TaskStatus; progress: number }>;
    }
  ): Promise<{ ok: boolean; error?: string }> => {
    const currentTasks = tasksRef.current;
    const task = currentTasks.find((t) => t.id === taskId);
    if (!task) {
      return { ok: false, error: 'Nie znaleziono zadania do przeniesienia.' };
    }
    if (isTaskCancelled(task)) {
      return { ok: false, error: 'Zadanie anulowane nie może zostać przeniesione.' };
    }

    const targetProject = projects.find((p) => p.id === task.projectId);
    if (!currentUser || !can(currentUser, 'tasks.edit', { type: 'task', task, project: targetProject })) {
      const msg = 'Brak uprawnienia: tasks.edit. Poproś administratora.';
      setNotificationToast({ message: msg, type: 'error' });
      return { ok: false, error: msg };
    }

    const oldParentId =
      typeof task.parentId === 'string' && task.parentId.trim() ? task.parentId.trim() : null;
    const normalizedNewParentId =
      typeof newParentId === 'string' && newParentId.trim() ? newParentId.trim() : null;

    if (oldParentId === normalizedNewParentId) {
      return { ok: true };
    }

    const validation = canReparent(currentTasks, taskId, normalizedNewParentId, task.projectId);
    if (!validation.ok) {
      const msg = validation.error || 'Nieprawidłowy cel przeniesienia zadania.';
      setNotificationToast({ message: msg, type: 'error' });
      return { ok: false, error: msg };
    }

    const previousTasks = currentTasks;
    const previousSelectedDetail = selectedTaskDetail;
    const nowIso = new Date().toISOString();
    const baseRev = options?.overrideRevision ?? (task.revision !== undefined ? task.revision : 1);

    // Optymistyczna zmiana wyłącznie parentId oraz przeliczenie łańcuchów rodziców (daty i dependencies zostają bez zmian)
    const movedList = currentTasks.map((t) => {
      if (t.id !== taskId) return t;
      const nextTask: Task = {
        ...t,
        updatedAt: nowIso,
      };
      if (normalizedNewParentId) {
        nextTask.parentId = normalizedNewParentId;
      } else {
        delete nextTask.parentId;
      }
      return nextTask;
    });

    const reconciled = reconcileParentCompletionOnReparent(movedList, {
      movedTaskId: taskId,
      oldParentId,
      newParentId: normalizedNewParentId,
      projectId: task.projectId,
      progressOptions: { weighting: progressWeighting },
      nowIso,
    });

    const leavesToRestoreOnThisUndo =
      options?.isUndo && Array.isArray(options.restoreLeaves)
        ? options.restoreLeaves.filter((leaf) => {
            const hasRemainingSubtasks = reconciled.tasks.some(
              (t) =>
                t.projectId === task.projectId &&
                typeof t.parentId === 'string' &&
                t.parentId.trim() === leaf.id &&
                !isTaskCancelled(t)
            );
            return !hasRemainingSubtasks;
          })
        : [];

    const optimisticTasks =
      leavesToRestoreOnThisUndo.length > 0
        ? reconciled.tasks.map((t) => {
            const match = leavesToRestoreOnThisUndo.find((l) => l.id === t.id);
            return match ? { ...t, status: match.status, progress: match.progress, updatedAt: nowIso } : t;
          })
        : reconciled.tasks;

    setTasks(optimisticTasks);
    if (selectedTaskDetail) {
      const refreshedDetail = optimisticTasks.find((t) => t.id === selectedTaskDetail.id);
      if (refreshedDetail) {
        setSelectedTaskDetail(refreshedDetail);
      }
    }

    // Zapamiętaj liście (bez wcześniejszych podzadań), których status zmienił się przez to przeniesienie, aby Cofnij mogło je odtworzyć
    const reopenedLeaves: Array<{ id: string; status: TaskStatus; progress: number }> = [];
    if (!options?.isUndo && reconciled.changedStatusParentIds.length > 0) {
      for (const pid of reconciled.changedStatusParentIds) {
        const hadSubtasksBefore = previousTasks.some(
          (t) =>
            t.projectId === task.projectId &&
            typeof t.parentId === 'string' &&
            t.parentId.trim() === pid &&
            !isTaskCancelled(t)
        );
        if (!hadSubtasksBefore) {
          const prevLeaf = previousTasks.find((t) => t.id === pid);
          if (prevLeaf) {
            reopenedLeaves.push({
              id: prevLeaf.id,
              status: prevLeaf.status,
              progress: prevLeaf.progress ?? 0,
            });
          }
        }
      }
    }

    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': String(baseRev),
        },
        body: JSON.stringify({
          parentId: normalizedNewParentId,
        }),
      });

      if (res.status === 401) {
        setTasks(previousTasks);
        setSelectedTaskDetail(previousSelectedDetail);
        const deviceAuth = await attemptSilentDeviceLogin();
        if (!deviceAuth.ok) {
          setIsAuthenticated(false);
        }
        return { ok: false, error: 'Sesja wygasła. Zaloguj się ponownie.' };
      }

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setTasks(previousTasks);
        setSelectedTaskDetail(previousSelectedDetail);
        const msg =
          data.error ||
          (res.status === 409
            ? 'Konflikt wersji zadania (zostało zmodyfikowane przez innego użytkownika).'
            : 'Nie udało się przenieść zadania.');
        setNotificationToast({ message: msg, type: 'error' });
        return { ok: false, error: msg };
      }

      if (typeof data.revision === 'number') {
        applyRevision(data.revision);
      }

      const serverUpdates = new Map<string, Task>();
      if (data.task) serverUpdates.set(data.task.id, data.task);
      if (Array.isArray(data.affectedTasks)) {
        for (const at of data.affectedTasks) {
          if (at && at.id) serverUpdates.set(at.id, at);
        }
      }

      // Przy cofaniu przywróć na serwerze status i postęp dawnych liści (0 podzadań), otwartych wyłącznie tym przeniesieniem
      for (const leaf of leavesToRestoreOnThisUndo) {
        try {
          const leafRes = await fetch(`/api/tasks/${encodeURIComponent(leaf.id)}`, {
            method: 'PATCH',
            credentials: 'same-origin',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              status: leaf.status,
              progress: leaf.progress,
            }),
          });
          if (leafRes.ok) {
            const leafData = await leafRes.json().catch(() => ({}));
            if (typeof leafData.revision === 'number') {
              applyRevision(leafData.revision);
            }
            if (leafData.task?.id) {
              serverUpdates.set(leafData.task.id, leafData.task);
            }
          }
        } catch {}
      }

      if (serverUpdates.size > 0) {
        setTasks((prev) =>
          prev.map((t) => {
            const srv = serverUpdates.get(t.id);
            return srv ? mergeServerTaskUpdate(t, srv) : t;
          })
        );
      }

      upsertActivityLogFromServer(data.activityLog);

      if (Array.isArray(data.events) && data.events.length > 0) {
        applyServerDependencyEffects(data, previousTasks);
      } else if (!options?.isUndo) {
        const nextRevision = data.task?.revision ?? baseRev + 1;
        setNotificationToast({
          message: 'Przeniesiono zadanie.',
          type: 'info',
          durationMs: 8000,
          action: {
            label: 'Cofnij',
            onClick: () => {
              void handleReparentTask(taskId, oldParentId, {
                isUndo: true,
                overrideRevision: nextRevision,
                restoreLeaves: reopenedLeaves.length > 0 ? reopenedLeaves : undefined,
              });
            },
          },
        });
      } else {
        setNotificationToast({
          message: 'Cofnięto przeniesienie.',
          type: 'info',
          durationMs: 4000,
        });
      }

      return { ok: true };
    } catch {
      setTasks(previousTasks);
      setSelectedTaskDetail(previousSelectedDetail);
      const msg = 'Błąd połączenia z serwerem — wycofano przeniesienie zadania.';
      setNotificationToast({ message: msg, type: 'error' });
      return { ok: false, error: msg };
    }
  };

  const handleAddComment = async (
    taskId: string,
    content: string
  ): Promise<FormSubmitResult<Comment>> => {
    const newComment: Comment = {
      id: `com-${Date.now()}`,
      taskId,
      userId: currentUser.id,
      content,
      createdAt: new Date().toISOString(),
    };
    const result = await createCommentOnServer(newComment);
    if (!result.ok) {
      return result;
    }
    const savedComment = result.data || newComment;
    setComments((prev) => [...prev, savedComment]);
    logActivity(`${currentUser.name} dodał komentarz do zadania`, taskId, content);
    return { ok: true, status: result.status, data: savedComment };
  };

  const rescheduleTaskOnServer = async (
    taskId: string,
    startDate: string,
    dueDate: string,
    options?: {
      baseRevision?: number;
      expectedRevisions?: Record<string, number>;
      expectedProjectRevisions?: Record<string, number>;
    },
    retryCount = 0
  ): Promise<FormSubmitResult<Task>> => {
    const capturedSnapshot = tasksRef.current;
    const currentTask = capturedSnapshot.find((t) => t.id === taskId);
    const targetRev =
      options?.baseRevision ??
      (currentTask && typeof currentTask.revision === 'number' ? currentTask.revision : 1);

    try {
      const payload: Record<string, unknown> = {
        startDate,
        dueDate,
        expectedRevision: targetRev,
      };
      if (options?.expectedRevisions && Object.keys(options.expectedRevisions).length > 0) {
        payload.expectedRevisions = options.expectedRevisions;
      }
      if (
        options?.expectedProjectRevisions &&
        Object.keys(options.expectedProjectRevisions).length > 0
      ) {
        payload.expectedProjectRevisions = options.expectedProjectRevisions;
      }

      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/reschedule`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': String(targetRev),
        },
        body: JSON.stringify(payload),
      });

      if (res.status === 401) {
        const deviceAuth = await attemptSilentDeviceLogin();
        if (deviceAuth.ok && retryCount === 0) {
          return rescheduleTaskOnServer(taskId, startDate, dueDate, options, retryCount + 1);
        }
        if (!deviceAuth.ok) {
          setIsAuthenticated(false);
        }
        return {
          ok: false,
          status: 401,
          error: 'Sesja wygasła. Zaloguj się ponownie.',
        };
      }

      if (!res.ok) {
        const parsed = await parseApiErrorResponse(
          res,
          'Nie udało się zapisać zmiany terminów zadania na serwerze.'
        );
        return {
          ok: false,
          status: res.status,
          error: parsed.error,
          field: parsed.field,
        };
      }

      const data = await res.json();
      if (typeof data.revision === 'number') {
        applyRevision(data.revision);
      }

      const serverUpdates = new Map<string, Task>();
      if (data.task && data.task.id) {
        serverUpdates.set(data.task.id, data.task);
      }
      if (Array.isArray(data.affectedTasks)) {
        for (const at of data.affectedTasks) {
          if (at && at.id) {
            serverUpdates.set(at.id, at);
          }
        }
      }

      if (serverUpdates.size > 0) {
        setTasks((prev) =>
          prev.map((t) => {
            const srv = serverUpdates.get(t.id);
            return srv ? mergeServerTaskUpdate(t, srv) : t;
          })
        );
        setSelectedTaskDetail((prev) => {
          if (!prev) return prev;
          const srv = serverUpdates.get(prev.id);
          return srv ? mergeServerTaskUpdate(prev, srv) : prev;
        });
      }

      upsertActivityLogFromServer(data.activityLog);
      applyServerDependencyEffects(data, capturedSnapshot);

      if (setProjects && Array.isArray(data.affectedProjects) && data.affectedProjects.length > 0) {
        const affectedProjMap = new Map<string, Project>();
        for (const ap of data.affectedProjects) {
          if (ap && ap.id) affectedProjMap.set(ap.id, ap);
        }
        if (affectedProjMap.size > 0) {
          setProjects((prev) => prev.map((p) => affectedProjMap.get(p.id) || p));
        }
      }

      if (Array.isArray(data.activatedProjects) && data.activatedProjects.length > 0) {
        await fetchFreshState(false);
      }

      return {
        ok: true,
        status: res.status,
        data: data.task as Task | undefined,
      };
    } catch (err) {
      const normalized = normalizeSubmitError(
        err,
        'Nie udało się zapisać zmiany terminów zadania na serwerze.'
      );
      return {
        ok: false,
        error: normalized.error,
        field: normalized.field,
      };
    }
  };

  const applyTaskEventServerResponse = (taskId: string, data: any) => {
    if (typeof data?.revision === 'number') {
      applyRevision(data.revision);
    }
    if (data?.task && data.task.id) {
      const serverTask = data.task as Task;
      setTasks((prev) => prev.map((t) => (t.id === taskId ? serverTask : t)));
      setSelectedTaskDetail((prev) => (prev && prev.id === taskId ? serverTask : prev));
    }
    upsertActivityLogFromServer(data?.activityLog);
  };

  const requestTaskEventMutation = async <T,>(
    taskId: string,
    url: string,
    method: 'POST' | 'PATCH' | 'DELETE',
    fallbackError: string,
    bodyPayload: Record<string, unknown> | undefined,
    extractData: (data: any) => T
  ): Promise<FormSubmitResult<T>> => {
    const currentTask = tasksRef.current.find((t) => t.id === taskId);
    const expectedRevision =
      currentTask && typeof currentTask.revision === 'number' ? currentTask.revision : 1;
    try {
      const headers: Record<string, string> = {
        'If-Match': String(expectedRevision),
      };
      let body: string | undefined;
      if (bodyPayload !== undefined) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify({ ...bodyPayload, expectedRevision });
      }
      const res = await fetch(url, {
        method,
        credentials: 'same-origin',
        headers,
        ...(body !== undefined ? { body } : {}),
      });
      if (res.status === 401) {
        const deviceAuth = await attemptSilentDeviceLogin();
        if (!deviceAuth.ok) {
          setIsAuthenticated(false);
        }
        return { ok: false, status: 401, error: 'Sesja wygasła. Zaloguj się ponownie.' };
      }
      if (!res.ok) {
        if (res.status === 409) {
          const conflict = await res.json().catch(() => ({}));
          if (conflict?.currentTask?.id) {
            setTasks((prev) =>
              prev.map((t) => (t.id === taskId ? (conflict.currentTask as Task) : t))
            );
            setSelectedTaskDetail((prev) =>
              prev && prev.id === taskId ? (conflict.currentTask as Task) : prev
            );
          }
          if (typeof conflict?.revision === 'number') {
            applyRevision(conflict.revision);
          }
          return {
            ok: false,
            status: 409,
            error:
              conflict?.error ||
              'Zadanie zostało zmodyfikowane przez innego użytkownika. Dane zostały odświeżone.',
          };
        }
        const parsed = await parseApiErrorResponse(res, fallbackError);
        return { ok: false, status: res.status, error: parsed.error, field: parsed.field };
      }
      const data = await res.json();
      applyTaskEventServerResponse(taskId, data);
      return { ok: true, status: res.status, data: extractData(data) };
    } catch (err) {
      const normalized = normalizeSubmitError(err, fallbackError);
      return { ok: false, status: 0, error: normalized.error, field: normalized.field };
    }
  };

  const handleAddTaskEvent = async (
    taskId: string,
    input: TaskEventInput
  ): Promise<FormSubmitResult<TaskEvent>> =>
    requestTaskEventMutation(
      taskId,
      `/api/tasks/${encodeURIComponent(taskId)}/events`,
      'POST',
      'Nie udało się dodać wydarzenia na serwerze.',
      { ...input },
      (data) => data.event as TaskEvent
    );

  const handleUpdateTaskEvent = async (
    taskId: string,
    eventId: string,
    input: TaskEventInput
  ): Promise<FormSubmitResult<TaskEvent>> =>
    requestTaskEventMutation(
      taskId,
      `/api/tasks/${encodeURIComponent(taskId)}/events/${encodeURIComponent(eventId)}`,
      'PATCH',
      'Nie udało się zapisać zmian wydarzenia na serwerze.',
      { ...input },
      (data) => data.event as TaskEvent
    );

  const handleDeleteTaskEvent = async (
    taskId: string,
    eventId: string
  ): Promise<FormSubmitResult<{ removedEventId: string }>> => {
    const currentTask = tasksRef.current.find((t) => t.id === taskId);
    const expectedRevision =
      currentTask && typeof currentTask.revision === 'number' ? currentTask.revision : 1;
    return requestTaskEventMutation(
      taskId,
      `/api/tasks/${encodeURIComponent(taskId)}/events/${encodeURIComponent(eventId)}?expectedRevision=${encodeURIComponent(String(expectedRevision))}`,
      'DELETE',
      'Nie udało się usunąć wydarzenia na serwerze.',
      undefined,
      () => ({ removedEventId: eventId })
    );
  };

  const handleSetTaskPriorityCritical = async (
    taskId: string
  ): Promise<FormSubmitResult<Task>> =>
    requestTaskEventMutation(
      taskId,
      `/api/tasks/${encodeURIComponent(taskId)}`,
      'PATCH',
      'Nie udało się zmienić priorytetu zadania na krytyczny.',
      { priority: 'critical' },
      (data) => data.task as Task
    );

  const handleUndoTaskChange = async (
    taskId: string,
    logId: string,
    retryCount = 0
  ): Promise<FormSubmitResult<Task> & { conflicts?: Array<{ field: string; label: string }> }> => {
    const capturedSnapshot = tasksRef.current;
    const currentTask = capturedSnapshot.find((t) => t.id === taskId);
    const targetRev =
      currentTask && typeof currentTask.revision === 'number' ? currentTask.revision : 1;

    try {
      const res = await fetch(
        `/api/tasks/${encodeURIComponent(taskId)}/history/${encodeURIComponent(logId)}/undo`,
        {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/json',
            'If-Match': String(targetRev),
          },
          body: JSON.stringify({ expectedRevision: targetRev }),
        }
      );

      if (res.status === 401) {
        const deviceAuth = await attemptSilentDeviceLogin();
        if (deviceAuth.ok && retryCount === 0) {
          return handleUndoTaskChange(taskId, logId, retryCount + 1);
        }
        if (!deviceAuth.ok) {
          setIsAuthenticated(false);
        }
        return {
          ok: false,
          status: 401,
          error: 'Sesja wygasła. Zaloguj się ponownie.',
        };
      }

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          error: data?.error || 'Nie udało się cofnąć zmiany zadania.',
          conflicts: Array.isArray(data?.conflicts) ? data.conflicts : undefined,
        };
      }

      if (typeof data.revision === 'number') {
        applyRevision(data.revision);
      }

      const serverUpdates = new Map<string, Task>();
      if (data.task && data.task.id) {
        serverUpdates.set(data.task.id, data.task);
      }
      if (Array.isArray(data.affectedTasks)) {
        for (const at of data.affectedTasks) {
          if (at && at.id) {
            serverUpdates.set(at.id, at);
          }
        }
      }
      if (serverUpdates.size > 0) {
        setTasks((prev) =>
          prev.map((t) => {
            const srv = serverUpdates.get(t.id);
            return srv ? mergeServerTaskUpdate(t, srv) : t;
          })
        );
        setSelectedTaskDetail((prev) => {
          if (!prev) return prev;
          const srv = serverUpdates.get(prev.id);
          return srv ? mergeServerTaskUpdate(prev, srv) : prev;
        });
      }

      upsertActivityLogFromServer(data.activityLog);
      applyServerDependencyEffects(data, capturedSnapshot);

      if (setProjects && Array.isArray(data.affectedProjects) && data.affectedProjects.length > 0) {
        const affectedProjMap = new Map<string, Project>();
        for (const ap of data.affectedProjects) {
          if (ap && ap.id) affectedProjMap.set(ap.id, ap);
        }
        if (affectedProjMap.size > 0) {
          setProjects((prev) => prev.map((p) => affectedProjMap.get(p.id) || p));
        }
      }

      if (Array.isArray(data.activatedProjects) && data.activatedProjects.length > 0) {
        await fetchFreshState(false);
      }

      setNotificationToast({
        message: 'Cofnięto zmianę zadania.',
        type: 'info',
        durationMs: 4000,
      });

      return {
        ok: true,
        status: res.status,
        data: data.task as Task | undefined,
      };
    } catch (err) {
      const normalized = normalizeSubmitError(
        err,
        'Nie udało się cofnąć zmiany zadania.'
      );
      return {
        ok: false,
        error: normalized.error,
        field: normalized.field,
      };
    }
  };

  return {
    createTaskOnServer,
    saveTaskPatchToServer,
    rescheduleTaskOnServer,
    restoreFromTrashById,
    processDependencyRules,
    recentlyUnblockedTaskIds,
    handleSelectTask,
    handleSaveTask,
    handleDeleteTask,
    taskToDelete,
    setTaskToDelete,
    deleteTaskError,
    isDeletingTask,
    confirmDeleteTask,
    handleRequestCancelTask,
    taskToCancel,
    setTaskToCancel,
    cancelTaskError,
    clearCancelTaskError,
    isCancellingTask,
    confirmCancelTask,
    handleRequestRestoreTask,
    taskToRestore,
    setTaskToRestore,
    restoreTaskError,
    isRestoringTask,
    confirmRestoreTask,
    handleUpdateStatus,
    handleUpdateProgress,
    handleUpdateTaskFields,
    handleReparentTask,
    handleAddComment,
    handleAddTaskEvent,
    handleUpdateTaskEvent,
    handleDeleteTaskEvent,
    handleSetTaskPriorityCritical,
    handleUndoTaskChange,
  };
}
