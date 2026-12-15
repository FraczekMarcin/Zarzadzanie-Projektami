import React, { useRef, useState } from 'react';
import { Task, Project, User, TaskStatus, Comment } from '../types';
import { getTodayIso, addDaysIso } from '../utils/today';
import { cascadeScheduleDates } from '../utils/scheduleCascade';
import type { NotificationToast } from './useAuthSession';
import { attemptSilentDeviceLogin } from '../utils/deviceLoginClient';
import {
  DEFAULT_PROGRESS_WEIGHTING,
  hasDirectSubtasks,
  type ProgressWeighting,
} from '../utils/progress';
import { canAccessProject, generateTaskCode } from '../utils/access';
import { can } from '../utils/permissions';
import { canReparent, reconcileParentCompletionOnReparent } from '../utils/taskTree';
import { getTaskStatuses } from '../utils/variableSettings';
import { getTaskStatusMeta, isTaskStatusClosed } from '../utils/taskMeta';
import {
  normalizeSubmitError,
  parseApiErrorResponse,
  type FormSubmitResult,
} from './useFormSubmit';

interface UseTaskActionsParams {
  tasks: Task[];
  setTasks: React.Dispatch<React.SetStateAction<Task[]>>;
  projects: Project[];
  currentUser: User;
  progressWeighting?: ProgressWeighting;
  editingTask: Task | null;
  setEditingTask: React.Dispatch<React.SetStateAction<Task | null>>;
  selectedTaskDetail: Task | null;
  setSelectedTaskDetail: React.Dispatch<React.SetStateAction<Task | null>>;
  setComments: React.Dispatch<React.SetStateAction<Comment[]>>;
  setIsAuthenticated: React.Dispatch<React.SetStateAction<boolean>>;
  setNotificationToast: React.Dispatch<React.SetStateAction<NotificationToast | null>>;
  applyRevision: (rev: number) => void;
  fetchFreshState: (showNotification?: boolean) => Promise<void>;
  logActivity: (action: string, taskId?: string, details?: string) => void;
}

export function useTaskActions({
  tasks,
  setTasks,
  projects,
  currentUser,
  progressWeighting = DEFAULT_PROGRESS_WEIGHTING,
  editingTask,
  setEditingTask,
  selectedTaskDetail,
  setSelectedTaskDetail,
  setComments,
  setIsAuthenticated,
  setNotificationToast,
  applyRevision,
  fetchFreshState,
  logActivity,
}: UseTaskActionsParams) {
  // Kolejka debouncingu 500 ms dla aktualizacji wielu pól jednego zadania
  const taskPatchDebounceTimers = useRef<Map<string, { timer: any; patch: Partial<Task>; baseRevision: number }>>(new Map());
  const tasksRef = useRef<Task[]>(tasks);
  tasksRef.current = tasks;
  const [taskToDelete, setTaskToDelete] = useState<Task | null>(null);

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

  const saveTaskPatchToServer = async (
    taskId: string,
    patch: Partial<Task>,
    baseRevision?: number,
    retryCount = 0
  ): Promise<FormSubmitResult<Task>> => {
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
          return saveTaskPatchToServer(taskId, patch, baseRevision, retryCount + 1);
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
            retryCount + 1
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
              return srv ? { ...t, ...srv } : t;
            })
          );
          setSelectedTaskDetail((prev) => {
            if (!prev) return prev;
            const srv = serverUpdates.get(prev.id);
            return srv ? { ...prev, ...srv } : prev;
          });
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

  const queueTaskPatch = (taskId: string, patch: Partial<Task>, baseRevision?: number) => {
    const existing = taskPatchDebounceTimers.current.get(taskId);
    if (existing) {
      clearTimeout(existing.timer);
      existing.patch = { ...existing.patch, ...patch };
    } else {
      taskPatchDebounceTimers.current.set(taskId, {
        timer: null,
        patch,
        baseRevision: baseRevision || 1,
      });
    }

    const record = taskPatchDebounceTimers.current.get(taskId)!;
    record.timer = setTimeout(() => {
      const queued = taskPatchDebounceTimers.current.get(taskId);
      taskPatchDebounceTimers.current.delete(taskId);
      if (queued) {
        void saveTaskPatchToServer(taskId, queued.patch, queued.baseRevision);
      }
    }, 500);
  };

  const createTaskOnServer = async (
    task: Task,
    retryCount = 0
  ): Promise<FormSubmitResult<Task>> => {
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
          return createTaskOnServer(task, retryCount + 1);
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
                  t.id === task.id || t.id === data.task.id ? { ...t, ...data.task } : t
                )
              : [data.task, ...prev];
            return affectedMap.size > 0
              ? nextList.map((t) => {
                  const srv = affectedMap.get(t.id);
                  return srv ? { ...t, ...srv } : t;
                })
              : nextList;
          });
          if (affectedMap.size > 0) {
            setSelectedTaskDetail((prev) => {
              if (!prev) return prev;
              const srv = affectedMap.get(prev.id);
              return srv ? { ...prev, ...srv } : prev;
            });
          }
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

  const deleteTaskOnServer = async (taskId: string) => {
    try {
      const res = await fetch(`/api/tasks/${taskId}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      if (res.status === 401) {
        const deviceAuth = await attemptSilentDeviceLogin();
        if (!deviceAuth.ok) {
          setIsAuthenticated(false);
        }
        return;
      }
      if (!res.ok) {
        const errData = await res.json();
        setNotificationToast({
          message: errData.error || 'Nie udało się usunąć zadania',
          type: 'error',
        });
        await fetchFreshState(false);
        return;
      }
      const data = await res.json();
      if (typeof data.revision === 'number') {
        applyRevision(data.revision);
      }
      await fetchFreshState(false);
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
    } catch (err) {
      console.warn('Błąd usuwania zadania z serwera:', err);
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
   * Helper to add days to a date string 'YYYY-MM-DD'
   */
  const addDaysToDate = (dateStr: string, daysToAdd: number): string => {
    try {
      const d = new Date(dateStr + 'T00:00:00');
      d.setDate(d.getDate() + daysToAdd);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    } catch {
      return dateStr;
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
      durationDays: task.durationDays || 7,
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
  const processDependencyRules = (currentTasks: Task[]): { updatedTasks: Task[]; triggeredEvents: string[] } => {
    const taskStatuses = getTaskStatuses();
    // Krok 0: Kaskadowe dostosowanie dat kolejnych etapów (w dzień zakończenia poprzedzającego zadania)
    const { updatedTasks: cascadedTasks, cascadedEvents } = cascadeScheduleDates(currentTasks);
    let tasksCopy = [...cascadedTasks];
    const events: string[] = [...cascadedEvents];

    // Step 1: Check all tasks with blockingTaskIds
    tasksCopy = tasksCopy.map((task) => {
      const blockerIds = task.blockingTaskIds || task.dependencies || [];
      if (blockerIds.length === 0) return task;

      const blockers = tasksCopy.filter((t) => blockerIds.includes(t.id));
      const allBlockersDone =
        blockers.length > 0 && blockers.every((b) => isTaskStatusClosed(b.status, taskStatuses));

      // Rule: If all blockers are done, unlock task (transition from 'blocked' to 'in_progress')
      // and adjust start date to the latest finish date of blockers!
      if (allBlockersDone && task.status === 'blocked') {
        let latestBlockerDueDate = task.startDate || getTodayIso();
        blockers.forEach((b) => {
          if (b.dueDate && b.dueDate > latestBlockerDueDate) {
            latestBlockerDueDate = b.dueDate;
          }
        });

        const newStartDate = latestBlockerDueDate;
        const taskDuration = task.durationDays || 7;
        const newDueDate = addDaysToDate(newStartDate, taskDuration - 1);

        events.push(
          `Odblokowano zadanie [${task.code}]: po ukończeniu poprzedników przeszło w stan "W toku", a czas trwania (${taskDuration} dni) liczony jest od ${newStartDate}.`
        );

        return {
          ...task,
          status: 'in_progress',
          startDate: newStartDate,
          dueDate: newDueDate,
          updatedAt: new Date().toISOString(),
        };
      }

      // Rule: If any blocker is NOT closed and task is not closed, ensure it stays blocked
      if (!allBlockersDone && !isTaskStatusClosed(task.status, taskStatuses)) {
        return {
          ...task,
          status: 'blocked',
          updatedAt: new Date().toISOString(),
        };
      }

      return task;
    });

    // Step 2: Parent-Subtask Tree Hierarchy Rule (zachowaj automatyczne ukończenie rodzica; wyliczanie postępu pochodzi z progress.ts/serwera)
    const parentIds = Array.from(new Set(tasksCopy.map((t) => t.parentId).filter(Boolean))) as string[];

    parentIds.forEach((parentId) => {
      const subtasks = tasksCopy.filter(
        (t) => t.parentId === parentId && (t.status as string) !== 'cancelled'
      );
      const allSubtasksDone =
        subtasks.length > 0 && subtasks.every((s) => isTaskStatusClosed(s.status, taskStatuses));
      const parentTask = tasksCopy.find((t) => t.id === parentId);

      if (parentTask && allSubtasksDone && !isTaskStatusClosed(parentTask.status, taskStatuses)) {
        tasksCopy = tasksCopy.map((t) =>
          t.id === parentId
            ? {
                ...t,
                status: 'done',
                progress: 100,
                updatedAt: new Date().toISOString(),
              }
            : t
        );
        events.push(
          `Wszystkie podzadania zostały ukończone! Zadanie nadrzędne [${parentTask.code}] "${parentTask.title}" zostało automatycznie zakończone.`
        );
      }
    });

    return { updatedTasks: tasksCopy, triggeredEvents: events };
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

      const result = await saveTaskPatchToServer(editingTask.id, mergedPatch, baseRevision);
      if (!result.ok) {
        return result;
      }

      savedTask = result.data || {
        ...editingTask,
        ...mergedPatch,
        updatedAt: new Date().toISOString(),
      };
      const newTaskList = tasksRef.current.map((t) =>
        t.id === editingTask.id ? { ...t, ...savedTask } : t
      );
      const { updatedTasks, triggeredEvents } = processDependencyRules(newTaskList);
      setTasks(updatedTasks);

      logActivity(
        `${currentUser.name} zaktualizował zadanie [${editingTask.code}]: ${savedTask.title}`,
        editingTask.id,
        `Status: ${savedTask.status}, Czas trwania: ${savedTask.durationDays} dni, Priorytet: ${savedTask.priority}`
      );

      if (triggeredEvents.length > 0) {
        triggeredEvents.forEach((evt) => logActivity(evt));
        setNotificationToast({ message: triggeredEvents[0], type: 'success' });
      }

      if (selectedTaskDetail) {
        const refreshed = updatedTasks.find((t) => t.id === selectedTaskDetail.id);
        if (refreshed) handleSelectTask(refreshed);
      }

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

    const result = await createTaskOnServer(newTask);
    if (!result.ok || !result.data) {
      return result;
    }

    savedTask = result.data;
    const latestTasks = tasksRef.current;
    const newTaskList = latestTasks.some((t) => t.id === savedTask.id)
      ? latestTasks.map((t) => (t.id === savedTask.id ? { ...t, ...savedTask } : t))
      : [savedTask, ...latestTasks];

    const { updatedTasks, triggeredEvents } = processDependencyRules(newTaskList);
    setTasks(updatedTasks);

    logActivity(
      `${currentUser.name} utworzył nowe zadanie [${savedTask.code || code}]: ${savedTask.title}`,
      savedTask.id,
      `Czas: ${savedTask.durationDays} dni, Priorytet: ${savedTask.priority}`
    );

    if (triggeredEvents.length > 0) {
      triggeredEvents.forEach((evt) => logActivity(evt));
      setNotificationToast({ message: triggeredEvents[0], type: 'success' });
    }

    if (selectedTaskDetail) {
      const refreshed = updatedTasks.find((t) => t.id === selectedTaskDetail.id);
      if (refreshed) handleSelectTask(refreshed);
    }

    setEditingTask(null);
    return { ok: true, status: result.status, data: savedTask };
  };

  const handleDeleteTask = (taskId: string) => {
    const target = tasks.find((t) => t.id === taskId);
    if (!target) return;
    setTaskToDelete(target);
  };

  const confirmDeleteTask = () => {
    if (!taskToDelete) return;
    const taskId = taskToDelete.id;
    setTaskToDelete(null);

    const filtered = tasks.filter((t) => t.id !== taskId);
    const { updatedTasks } = processDependencyRules(filtered);
    setTasks(updatedTasks);
    if (selectedTaskDetail?.id === taskId) {
      setSelectedTaskDetail(null);
    }
    void deleteTaskOnServer(taskId);
  };

  const handleUpdateStatus = async (taskId: string, newStatus: TaskStatus, immediate = false) => {
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return;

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
    const prevIsClosed = isTaskStatusClosed(task.status, taskStatuses);
    const progress = nextIsClosed
      ? 100
      : prevIsClosed && task.progress === 100 && (newStatus as string) !== 'cancelled'
        ? 99
        : task.progress;
    const updated: Task = {
      ...task,
      status: newStatus,
      ...(isParentTask ? {} : { progress }),
      updatedAt: new Date().toISOString(),
    };

    const newTaskList = tasks.map((t) => (t.id === taskId ? updated : t));
    const { updatedTasks, triggeredEvents } = processDependencyRules(newTaskList);
    setTasks(updatedTasks);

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
        task.revision || 1
      );
    } else {
      queueTaskPatch(taskId, statusPatch, task.revision || 1);
    }
    const statusLabel = getTaskStatusMeta(newStatus, taskStatuses).label;
    logActivity(`${currentUser.name} zmienił status [${task.code}] na "${statusLabel}"`, taskId);

    if (triggeredEvents.length > 0) {
      triggeredEvents.forEach((evt) => logActivity(evt));
      setNotificationToast({ message: triggeredEvents[0], type: 'success' });
    }

    if (selectedTaskDetail?.id === taskId) {
      const refreshed = updatedTasks.find((t) => t.id === taskId);
      if (refreshed) handleSelectTask(refreshed);
    }
  };

  const handleUpdateProgress = (taskId: string, progress: number) => {
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return;
    if (hasDirectSubtasks(tasks, taskId)) return;

    const taskStatuses = getTaskStatuses();
    const isActivatingWaiting = task.status === 'waiting' && progress > 1;
    const status: TaskStatus =
      progress === 100 && (task.status as string) !== 'cancelled'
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

    const newTaskList = tasks.map((t) => (t.id === taskId ? updated : t));
    const { updatedTasks, triggeredEvents } = processDependencyRules(newTaskList);
    setTasks(updatedTasks);

    if (isActivatingWaiting) {
      const existing = taskPatchDebounceTimers.current.get(taskId);
      if (existing) {
        clearTimeout(existing.timer);
        taskPatchDebounceTimers.current.delete(taskId);
      }
      void saveTaskPatchToServer(
        taskId,
        { ...(existing?.patch || {}), progress, status },
        task.revision || 1
      );
    } else {
      queueTaskPatch(taskId, { progress, status }, task.revision || 1);
    }

    if (triggeredEvents.length > 0) {
      triggeredEvents.forEach((evt) => logActivity(evt));
      setNotificationToast({ message: triggeredEvents[0], type: 'success' });
    }

    if (selectedTaskDetail?.id === taskId) {
      const refreshed = updatedTasks.find((t) => t.id === taskId);
      if (refreshed) handleSelectTask(refreshed);
    }
  };

  const handleUpdateTaskFields = (taskId: string, patch: Partial<Task>) => {
    const currentList = tasksRef.current;
    const task = currentList.find((t) => t.id === taskId);
    if (!task) return;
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
      const startMs = Date.parse(`${nextStart}T00:00:00Z`);
      const dueMs = Date.parse(`${nextDue}T00:00:00Z`);
      if (Number.isFinite(startMs) && Number.isFinite(dueMs)) {
        mergedPatch.durationDays = Math.max(1, Math.round((dueMs - startMs) / 86400000) + 1);
      }
    }

    const updated: Task = {
      ...task,
      ...mergedPatch,
      updatedAt: new Date().toISOString(),
    };

    const newTaskList = currentList.map((t) => (t.id === taskId ? updated : t));
    const { updatedTasks, triggeredEvents } = processDependencyRules(newTaskList);
    tasksRef.current = updatedTasks;
    setTasks(updatedTasks);

    const baseRev = queued?.baseRevision ?? (task.revision !== undefined ? task.revision : 1);
    void saveTaskPatchToServer(taskId, mergedPatch, baseRev);

    if (triggeredEvents.length > 0) {
      triggeredEvents.forEach((evt) => logActivity(evt));
      setNotificationToast({ message: triggeredEvents[0], type: 'success' });
    } else if (mergedPatch.title) {
      logActivity(`Zaktualizowano zadanie ${updated.code}: "${updated.title}"`, taskId);
    }

    if (selectedTaskDetail?.id === taskId) {
      const refreshed = updatedTasks.find((t) => t.id === taskId);
      if (refreshed) handleSelectTask(refreshed);
    }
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
                (t.status as string) !== 'cancelled'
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
            (t.status as string) !== 'cancelled'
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
            return srv ? { ...t, ...srv } : t;
          })
        );
      }

      const targetParent = normalizedNewParentId
        ? previousTasks.find((t) => t.id === normalizedNewParentId)
        : undefined;
      const activityText = targetParent
        ? `Przeniesiono zadanie ${task.code} pod ${targetParent.code}`
        : `Przeniesiono zadanie ${task.code} na poziom główny`;
      logActivity(activityText, task.id);

      if (!options?.isUndo) {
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

  return {
    createTaskOnServer,
    saveTaskPatchToServer,
    restoreFromTrashById,
    processDependencyRules,
    handleSelectTask,
    handleSaveTask,
    handleDeleteTask,
    taskToDelete,
    setTaskToDelete,
    confirmDeleteTask,
    handleUpdateStatus,
    handleUpdateProgress,
    handleUpdateTaskFields,
    handleReparentTask,
    handleAddComment,
  };
}
