import React, { useState, useRef, useId, useEffect, useCallback, useMemo } from 'react';
import { ScrollRegion } from './ScrollRegion';
import { Task, Project, User, Priority, TaskStatus, Comment, ActivityLog, TaskEvent } from '../types';
import { TaskEventsSection } from './TaskEventsSection';
import { shouldShowTaskEventsSection, type TaskEventInput } from '../utils/taskEvents';
import {
  getOfficeMailtoHref,
  getOfficeTelHref,
  isOfficeTaskEligible,
  resolveTaskOfficeInfo,
} from '../utils/offices';
import { useFocusTrap } from '../utils/useFocusTrap';
import { useDismissOnOutsideClick } from '../hooks/useDismissOnOutsideClick';
import { useFormSubmit, type FormSubmitResult } from '../hooks/useFormSubmit';
import { FormError } from './FormError';
import { FIELD_LIMITS, canDeleteTasks, canCancelTask, canRestoreCancelledTask } from '../utils/access';
import { can } from '../utils/permissions';
import { getProjectDisplayName } from '../utils/projectMeta';
import { generateGoogleCalendarUrl, downloadIcsFile } from '../utils/calendar';
import { formatTaskCancelledDate } from '../utils/taskCancelUi';
import { ProjectNameLabel } from './ProjectNameLabel';
import { useVariables } from '../hooks/useVariables';
import {
  formatWaitingTaskDeadlineText,
  getOrderedTaskStatuses,
  getSelectableTaskStatuses,
  getTaskStatusMeta,
  isTaskCancelled,
  isTaskCompleted,
  isTaskStatusClosed,
} from '../utils/taskMeta';
import {
  calculateDueDateFromDuration,
  calculateDurationDays,
  normalizeDurationDays,
} from '../utils/deadlines';
import {
  TASK_FIELD_LABELS,
  formatUndoableFieldValue,
  formatUndoneMetaLabel,
  isUndoableActivityLog,
} from '../utils/taskHistoryUndo';
import { 
  X, 
  Calendar, 
  ExternalLink, 
  Download, 
  User as UserIcon, 
  CheckCircle2, 
  Edit3, 
  MessageSquare, 
  Send,
  AlertCircle,
  ArrowRight,
  Flame,
  GitMerge,
  Tag,
  Clock,
  Trash2,
  Ban,
  RotateCcw,
  Landmark,
  Phone,
  Mail
} from 'lucide-react';
import { getBusinessDaysRemaining, isApproachingOfficialDeadline } from '../utils/businessDays';
import {
  DEFAULT_PROGRESS_WEIGHTING,
  getSubtaskProgressSummary,
  ProgressWeighting,
} from '../utils/progress';

interface TaskDetailDrawerProps {
  task: Task | null;
  projects?: Project[];
  users?: User[];
  allTasks?: Task[];
  progressWeighting?: ProgressWeighting;
  currentUser: User;
  onClose: () => void;
  onEdit: (task: Task) => void;
  onDeleteTask?: (taskId: string) => void;
  onCancelTask?: (taskId: string) => void;
  onRestoreTask?: (taskId: string) => void;
  onNavigateToTask?: (task: Task) => void;
  onUpdateStatus: (taskId: string, status: TaskStatus) => void;
  onUpdateProgress: (taskId: string, progress: number) => void;
  onUpdateTaskFields?: (taskId: string, patch: Partial<Task>) => void;
  onAddComment: (
    taskId: string,
    text: string
  ) => Promise<FormSubmitResult<Comment> | void> | FormSubmitResult<Comment> | void;
  onAddTaskEvent?: (
    taskId: string,
    input: TaskEventInput
  ) => Promise<FormSubmitResult<TaskEvent>>;
  onUpdateTaskEvent?: (
    taskId: string,
    eventId: string,
    input: TaskEventInput
  ) => Promise<FormSubmitResult<TaskEvent>>;
  onDeleteTaskEvent?: (
    taskId: string,
    eventId: string
  ) => Promise<FormSubmitResult<{ removedEventId: string }>>;
  onSetTaskPriorityCritical?: (taskId: string) => Promise<FormSubmitResult<Task>>;
  onUndoTaskChange?: (
    taskId: string,
    logId: string
  ) => Promise<FormSubmitResult<Task> & { conflicts?: Array<{ field: string; label: string }> }>;
  comments?: { id: string; taskId: string; userId: string; content: string; createdAt: string }[];
  activityLogs?: ActivityLog[];
}

interface DraftFields {
  title: string;
  description: string;
  startDate: string;
  dueDate: string;
  durationDays: string;
  priority: Priority;
  assigneeId: string;
}

export const TaskDetailDrawer: React.FC<TaskDetailDrawerProps> = ({
  task,
  projects = [],
  users = [],
  allTasks = [],
  progressWeighting = DEFAULT_PROGRESS_WEIGHTING,
  currentUser,
  onClose,
  onEdit,
  onDeleteTask,
  onCancelTask,
  onRestoreTask,
  onNavigateToTask,
  onUpdateStatus,
  onUpdateProgress,
  onUpdateTaskFields,
  onAddComment,
  onAddTaskEvent,
  onUpdateTaskEvent,
  onDeleteTaskEvent,
  onSetTaskPriorityCritical,
  onUndoTaskChange,
  comments = [],
  activityLogs = [],
}) => {
  const { taskStatuses: rawTaskStatuses, taskTypes: rawTaskTypes, offices } = useVariables();
  const orderedStatuses = useMemo(
    () => getOrderedTaskStatuses(rawTaskStatuses),
    [rawTaskStatuses]
  );
  const [commentText, setCommentText] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [titleError, setTitleError] = useState<string | null>(null);
  const [datesError, setDatesError] = useState<string | null>(null);
  const [undoTargetLog, setUndoTargetLog] = useState<ActivityLog | null>(null);
  const [undoError, setUndoError] = useState<string | null>(null);
  const [isUndoingChange, setIsUndoingChange] = useState(false);
  const commentSubmit = useFormSubmit<Comment>();

  const normalizePriority = (p?: Priority | string): Priority => {
    if (p === 'medium') return 'normal';
    if (p === 'low' || p === 'normal' || p === 'high' || p === 'critical') return p;
    return 'normal';
  };

  const [titleDraft, setTitleDraft] = useState(task?.title || '');
  const [descriptionDraft, setDescriptionDraft] = useState(task?.description || '');
  const [startDateDraft, setStartDateDraft] = useState(task?.startDate || '');
  const [dueDateDraft, setDueDateDraft] = useState(task?.dueDate || '');
  const [durationDaysDraft, setDurationDaysDraft] = useState(
    task ? String(normalizeDurationDays(task.durationDays, 0)) : ''
  );
  const [priorityDraft, setPriorityDraft] = useState<Priority>(normalizePriority(task?.priority));
  const [assigneeIdDraft, setAssigneeIdDraft] = useState(task?.assigneeId || '');

  const draftRef = useRef<DraftFields>({
    title: task?.title || '',
    description: task?.description || '',
    startDate: task?.startDate || '',
    dueDate: task?.dueDate || '',
    durationDays: task ? String(normalizeDurationDays(task.durationDays, 0)) : '',
    priority: normalizePriority(task?.priority),
    assigneeId: task?.assigneeId || '',
  });

  const drawerRef = useRef<HTMLDivElement>(null);
  const undoModalRef = useRef<HTMLDivElement>(null);
  const undoAlertRef = useRef<HTMLDivElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const startDateInputRef = useRef<HTMLInputElement>(null);
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const undoModalTitleId = `${baseId}-undo-title`;

  const taskProject =
    task && Array.isArray(projects)
      ? projects.find((p) => p.id === task.projectId)
      : undefined;
  const isCancelled = Boolean(task && isTaskCancelled(task));
  const canEditThisTask = Boolean(
    task && can(currentUser, 'tasks.edit', { type: 'task', task, project: taskProject })
  );
  const isReadOnly = !canEditThisTask || !onUpdateTaskFields || isCancelled;

  const prevTaskIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!task) {
      prevTaskIdRef.current = null;
      return;
    }
    const isTaskChanged = prevTaskIdRef.current !== task.id;
    prevTaskIdRef.current = task.id;

    if (isTaskChanged) {
      const nextDraft: DraftFields = {
        title: task.title || '',
        description: task.description || '',
        startDate: task.startDate || '',
        dueDate: task.dueDate || '',
        durationDays: String(
          normalizeDurationDays(
            task.durationDays,
            task.startDate && task.dueDate ? calculateDurationDays(task.startDate, task.dueDate) : 0
          )
        ),
        priority: normalizePriority(task.priority),
        assigneeId: task.assigneeId || '',
      };
      setTitleDraft(nextDraft.title);
      setDescriptionDraft(nextDraft.description);
      setStartDateDraft(nextDraft.startDate);
      setDueDateDraft(nextDraft.dueDate);
      setDurationDaysDraft(nextDraft.durationDays);
      setPriorityDraft(nextDraft.priority);
      setAssigneeIdDraft(nextDraft.assigneeId);
      draftRef.current = nextDraft;
      setTitleError(null);
      setDatesError(null);
      setErrorMessage(null);
      setUndoTargetLog(null);
      setUndoError(null);
      setIsUndoingChange(false);
      commentSubmit.clearError();
      return;
    }

    const nextStart = task.startDate || '';
    const nextDue = task.dueDate || '';
    const nextDur = String(
      normalizeDurationDays(
        task.durationDays,
        nextStart && nextDue ? calculateDurationDays(nextStart, nextDue) : 0
      )
    );
    if (nextStart !== draftRef.current.startDate && document.activeElement !== startDateInputRef.current) {
      setStartDateDraft(nextStart);
      draftRef.current.startDate = nextStart;
    }
    const dueInput = document.getElementById(`${baseId}-due-date`);
    if (nextDue !== draftRef.current.dueDate && document.activeElement !== dueInput) {
      setDueDateDraft(nextDue);
      draftRef.current.dueDate = nextDue;
    }
    const durInput = document.getElementById(`${baseId}-duration-days`);
    if (nextDur !== draftRef.current.durationDays && document.activeElement !== durInput) {
      setDurationDaysDraft(nextDur);
      draftRef.current.durationDays = nextDur;
    }
  }, [task?.id, task?.startDate, task?.dueDate, task?.durationDays, baseId]);

  const validateAndCommit = useCallback((): boolean => {
    if (!task) return true;
    const current = draftRef.current;
    const trimmedTitle = current.title.trim();

    if (!trimmedTitle) {
      setTitleError('Tytuł zadania nie może być pusty.');
      titleInputRef.current?.focus({ preventScroll: true });
      return false;
    }

    if (current.durationDays.trim() !== '') {
      const parsedDur = Number(current.durationDays.trim());
      if (!Number.isFinite(parsedDur) || !Number.isInteger(parsedDur) || parsedDur < 0 || parsedDur > 3650) {
        setDatesError('Czas trwania musi być liczbą całkowitą od 0 do 3650 dni.');
        return false;
      }
    }

    if (current.startDate && current.dueDate && current.startDate > current.dueDate) {
      setDatesError('Data rozpoczęcia nie może być późniejsza niż termin końcowy.');
      startDateInputRef.current?.focus({ preventScroll: true });
      return false;
    }

    setTitleError(null);
    setDatesError(null);

    if (isReadOnly || !onUpdateTaskFields) return true;

    const patch: Partial<Task> = {};
    if (trimmedTitle !== (task.title || '').trim()) {
      patch.title = trimmedTitle;
    }
    if (current.description !== (task.description || '')) {
      patch.description = current.description;
    }
    if (current.startDate && current.startDate !== task.startDate) {
      patch.startDate = current.startDate;
    }
    if (current.dueDate && current.dueDate !== task.dueDate) {
      patch.dueDate = current.dueDate;
    }
    if (current.durationDays.trim() !== '') {
      const nextDurNum = Number(current.durationDays.trim());
      if (nextDurNum !== normalizeDurationDays(task.durationDays, 0)) {
        patch.durationDays = nextDurNum;
      }
    }
    if (current.priority !== normalizePriority(task.priority)) {
      patch.priority = current.priority;
    }
    const prevAssignee = task.assigneeId || '';
    if (current.assigneeId !== prevAssignee) {
      patch.assigneeId = current.assigneeId || undefined;
    }

    if (Object.keys(patch).length > 0) {
      onUpdateTaskFields(task.id, patch);
    }

    return true;
  }, [isReadOnly, onUpdateTaskFields, task]);

  const closeUndoModal = useCallback(() => {
    if (isUndoingChange) return;
    setUndoTargetLog(null);
    setUndoError(null);
  }, [isUndoingChange]);

  const { backdropProps, requestClose } = useDismissOnOutsideClick({
    isOpen: Boolean(task) && !undoTargetLog,
    mode: 'dismiss',
    panelRef: drawerRef,
    onDismiss: onClose,
    onBeforeDismiss: validateAndCommit,
  });

  useFocusTrap({
    isOpen: Boolean(task) && !undoTargetLog,
    onClose: requestClose,
    containerRef: drawerRef,
  });

  useFocusTrap({
    isOpen: Boolean(undoTargetLog),
    onClose: closeUndoModal,
    containerRef: undoModalRef,
  });

  if (!task) return null;

  const safeProjects = Array.isArray(projects) ? projects : [];
  const safeUsers = Array.isArray(users) ? users : [];
  const safeAllTasks = Array.isArray(allTasks) ? allTasks : [];
  const safeComments = Array.isArray(comments) ? comments : [];
  const safeActivityLogs = Array.isArray(activityLogs) ? activityLogs : [];

  const project = safeProjects.find((p) => p.id === task.projectId);
  const assignee = safeUsers.find((u) => u.id === (assigneeIdDraft || task.assigneeId));
  const reporter = safeUsers.find((u) => u.id === task.reporterId);
  const taskComments = safeComments.filter((c) => c && c.taskId === task.id);
  const taskHistoryLogs = safeActivityLogs.filter((entry) => entry && entry.taskId === task.id);
  const gCalUrl = generateGoogleCalendarUrl(task, project);

  const isWaiting = task.status === 'waiting';
  const isClosed = isTaskStatusClosed(task.status, orderedStatuses);
  const isCompleted = isTaskCompleted(task, orderedStatuses);
  const selectableStatuses = getSelectableTaskStatuses(orderedStatuses);
  const isOfficialApproaching = !isCancelled && isApproachingOfficialDeadline(task, undefined, orderedStatuses);
  const cancelledByUser = task.cancelledBy
    ? safeUsers.find((u) => u.id === task.cancelledBy)
    : undefined;
  const cancelledByName = cancelledByUser
    ? cancelledByUser.name
    : task.cancelledBy || 'Użytkownik';
  const cancelledDateText = formatTaskCancelledDate(task);
  const cancelledParentTask = task.cancelledWithParentId
    ? safeAllTasks.find((t) => t.id === task.cancelledWithParentId)
    : undefined;
  const canShowCancelAction = Boolean(
    onCancelTask &&
      canCancelTask(currentUser, task, taskProject) &&
      !isCompleted &&
      !isCancelled
  );
  const canShowRestoreAction = Boolean(
    onRestoreTask &&
      isCancelled &&
      canRestoreCancelledTask(currentUser, task, taskProject)
  );
  const canShowDeleteAction = Boolean(canDeleteTasks(currentUser) && onDeleteTask);

  // Blocker dependencies analysis
  const blockerIds = task.blockingTaskIds || task.dependencies || [];
  const blockingTasks = safeAllTasks.filter((t) => blockerIds.includes(t.id));
  const unfinishedBlockers = blockingTasks.filter(
    (t) => !isTaskStatusClosed(t.status, orderedStatuses)
  );
  const isBlockedByDependencies = unfinishedBlockers.length > 0;

  // Tasks that this task blocks
  const tasksBlockedByThis = safeAllTasks.filter((t) => {
    const bIds = t.blockingTaskIds || t.dependencies || [];
    return bIds.includes(task.id);
  });

  // Parent and Subtasks (Drzewo zależności)
  const parentTask = task.parentId ? safeAllTasks.find((t) => t.id === task.parentId) : null;
  const subtasks = safeAllTasks.filter((t) => t.parentId === task.id);
  const subtaskProgressSummary = getSubtaskProgressSummary(safeAllTasks, task.id, progressWeighting);
  const hasDerivedProgress = subtaskProgressSummary.total > 0;

  const handleStatusChange = (newStatus: TaskStatus) => {
    if (isCancelled || isTaskCancelled(newStatus)) return;
    setErrorMessage(null);
    if (
      (newStatus === 'in_progress' ||
        newStatus === 'review' ||
        isTaskStatusClosed(newStatus, orderedStatuses)) &&
      isBlockedByDependencies
    ) {
      const targetLabel = getTaskStatusMeta(newStatus, orderedStatuses).label;
      setErrorMessage(
        `Nie można zmienić statusu na "${targetLabel}". To zadanie jest zablokowane przez: ${unfinishedBlockers
          .map((b) => b.code)
          .join(', ')}. Ukończ najpierw zadania blokujące!`
      );
      return;
    }
    onUpdateStatus(task.id, newStatus);
  };

  const handleCommentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = commentText.trim();
    if (!trimmed) return;
    const res = await commentSubmit.submit(
      () => Promise.resolve(onAddComment(task.id, trimmed)),
      { fallbackError: 'Nie udało się zapisać komentarza na serwerze.' }
    );
    if (res.ok) {
      setCommentText('');
    }
  };

  const handleEditButtonClick = () => {
    if (!validateAndCommit()) return;
    const latestTask: Task = {
      ...task,
      title: draftRef.current.title.trim() || task.title,
      description: draftRef.current.description,
      startDate: draftRef.current.startDate || task.startDate,
      dueDate: draftRef.current.dueDate || task.dueDate,
      priority: draftRef.current.priority,
      assigneeId: draftRef.current.assigneeId || undefined,
    };
    onEdit(latestTask);
  };

  const undoFormatCtx = {
    users: safeUsers,
    tasks: safeAllTasks,
    taskStatuses: orderedStatuses,
    taskTypes: rawTaskTypes,
  };

  const handleConfirmUndo = async () => {
    if (!undoTargetLog || !onUndoTaskChange || isUndoingChange) return;
    setIsUndoingChange(true);
    setUndoError(null);
    try {
      const res = await onUndoTaskChange(task.id, undoTargetLog.id);
      if (res.ok) {
        setUndoTargetLog(null);
        setUndoError(null);
      } else {
        setUndoError(res.error || 'Nie udało się cofnąć zmiany zadania.');
        requestAnimationFrame(() => undoAlertRef.current?.focus());
      }
    } finally {
      setIsUndoingChange(false);
    }
  };

  const getPriorityBadge = (priority?: Priority | string) => {
    switch (priority) {
      case 'critical':
        return <span className="text-xs font-bold text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/50 px-2 py-0.5 rounded border border-rose-200 dark:border-rose-800">Krytyczny (P1)</span>;
      case 'high':
        return <span className="text-xs font-semibold text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/50 px-2 py-0.5 rounded border border-amber-200 dark:border-amber-800">Wysoki (P2)</span>;
      case 'normal':
      case 'medium':
        return <span className="text-xs font-medium text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/50 px-2 py-0.5 rounded border border-blue-200 dark:border-blue-800">Normalny (P3)</span>;
      case 'low':
        return <span className="text-xs text-slate-700 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700">Niski (P4)</span>;
      default:
        return <span className="text-xs font-medium text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/50 px-2 py-0.5 rounded border border-blue-200 dark:border-blue-800">Normalny</span>;
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 overflow-hidden bg-slate-900/40 dark:bg-slate-950/70 backdrop-blur-xs flex justify-end"
      {...backdropProps}
    >
      <div
        ref={drawerRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="w-full max-w-xl bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 h-full shadow-2xl flex flex-col border-l border-slate-200 dark:border-slate-800 animate-in slide-in-from-right duration-200"
      >
        {/* Drawer Header */}
        <div className="p-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/70 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="font-mono text-xs font-bold text-sky-700 dark:text-sky-300 bg-sky-100/80 dark:bg-sky-950/60 px-2 py-0.5 rounded border border-sky-200 dark:border-sky-800">
              {task.code || 'ZAD'}
            </span>
            <span className="text-xs text-slate-600 dark:text-slate-400" aria-hidden="true">·</span>
            <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 truncate max-w-[220px]">
              {project ? <ProjectNameLabel project={project} /> : 'Zarządzanie Projektami'}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!canEditThisTask || isCancelled}
              title={
                !canEditThisTask
                  ? 'Brak uprawnienia: tasks.edit. Poproś administratora.'
                  : isCancelled
                    ? 'Zadanie anulowane — przywróć zadanie, aby je edytować.'
                    : undefined
              }
              onClick={() => {
                if (!canEditThisTask || isCancelled) return;
                handleEditButtonClick();
              }}
              className="flex items-center gap-1 text-xs text-slate-700 dark:text-slate-200 hover:text-slate-900 dark:hover:text-white px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors font-medium"
            >
              <Edit3 className="w-3.5 h-3.5 text-slate-600 dark:text-slate-300" aria-hidden="true" />
              <span>Edytuj</span>
            </button>
            <button
              type="button"
              onClick={requestClose}
              aria-label="Zamknij szczegóły zadania"
              className="p-1 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-200 dark:hover:bg-slate-800 rounded transition-colors"
            >
              <X className="w-5 h-5" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Content Body */}
        <ScrollRegion label="Szczegóły zadania" className="p-6 overflow-y-auto flex-1 space-y-6 text-xs">
          {/* Error Banner when blocked */}
          {errorMessage && (
            <div role="alert" aria-live="assertive" className="p-3 bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 rounded-lg text-rose-800 dark:text-rose-200 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-rose-700 dark:text-rose-400 shrink-0 mt-0.5" aria-hidden="true" />
              <div>
                <span className="font-bold block">Blokada zależności!</span>
                <p className="mt-0.5 leading-relaxed">{errorMessage}</p>
              </div>
            </div>
          )}

          {isCancelled && (
            <div
              data-testid="task-cancelled-banner"
              className="p-3.5 rounded-lg bg-slate-100 dark:bg-slate-800/80 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 flex items-start gap-2.5"
            >
              <Ban className="w-4 h-4 text-slate-700 dark:text-slate-300 shrink-0 mt-0.5" aria-hidden="true" />
              <div className="space-y-1 min-w-0">
                <p className="font-semibold leading-snug">
                  Zadanie anulowane {cancelledDateText} przez {cancelledByName}.
                  {task.cancelReason ? ` Powód: ${task.cancelReason}` : ''}
                </p>
                {task.cancelledWithParentId && (
                  <p className="text-[11px] text-slate-700 dark:text-slate-300">
                    Anulowano razem z zadaniem nadrzędnym{' '}
                    {cancelledParentTask
                      ? `[${cancelledParentTask.code}] ${cancelledParentTask.title}`
                      : task.cancelledWithParentId}
                    .
                  </p>
                )}
              </div>
            </div>
          )}

          {/* Title & Priority Header */}
          <div>
            <div className="flex flex-wrap items-center gap-2 mb-2">
              {isCancelled ? (
                <span className="inline-flex items-center gap-1 text-xs font-semibold text-slate-800 dark:text-slate-100 bg-slate-200 dark:bg-slate-800 px-2 py-0.5 rounded border border-slate-300 dark:border-slate-600">
                  <Ban className="w-3 h-3" aria-hidden="true" />
                  <span>Anulowane</span>
                </span>
              ) : (
                getPriorityBadge(priorityDraft)
              )}
              <span className="text-slate-600 dark:text-slate-400 uppercase tracking-wide font-medium">
                Typ: {task.type || 'zadanie'}
              </span>
              {parentTask && (
                <span className="text-slate-600 dark:text-slate-400 font-mono">
                  · Podzadanie w: <strong className="text-slate-800 dark:text-slate-200">{parentTask.code}</strong>
                </span>
              )}
            </div>
            <h2 id={titleId} className="sr-only">
              {task.title}
            </h2>
            {isReadOnly ? (
              <p
                className={`text-base font-bold leading-snug ${
                  isCancelled
                    ? 'line-through text-slate-700 dark:text-slate-300'
                    : 'text-slate-900 dark:text-white'
                }`}
              >
                {task.title}
              </p>
            ) : (
              <div>
                <label htmlFor={`${baseId}-title-input`} className="sr-only">
                  Tytuł zadania
                </label>
                <input
                  ref={titleInputRef}
                  id={`${baseId}-title-input`}
                  type="text"
                  maxLength={FIELD_LIMITS.title}
                  aria-invalid={Boolean(titleError)}
                  aria-describedby={titleError ? `${baseId}-title-error` : undefined}
                  value={titleDraft}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setTitleDraft(nextVal);
                    draftRef.current.title = nextVal;
                    if (titleError && nextVal.trim()) {
                      setTitleError(null);
                    }
                  }}
                  onBlur={() => {
                    if (!draftRef.current.title.trim()) {
                      setTitleError('Tytuł zadania nie może być pusty.');
                      return;
                    }
                    validateAndCommit();
                  }}
                  className={`w-full text-base font-bold bg-transparent border rounded-lg px-2.5 py-1.5 text-slate-900 dark:text-white leading-snug transition-colors ${
                    titleError
                      ? 'border-rose-500 dark:border-rose-500 bg-rose-50/40 dark:bg-rose-950/30'
                      : 'border-slate-200 dark:border-slate-700/80 hover:border-slate-300 dark:hover:border-slate-600 focus:bg-white dark:focus:bg-slate-800 focus:border-sky-500'
                  }`}
                />
                {titleError && (
                  <p id={`${baseId}-title-error`} role="alert" className="mt-1 text-[11px] font-semibold text-rose-700 dark:text-rose-400">
                    {titleError}
                  </p>
                )}
              </div>
            )}
          </div>

          {/* OFFICIAL STATUTORY DEADLINE WARNING BANNER */}
          {task.isOfficialDeadline && (
            <div className={`p-3.5 rounded-lg border flex items-start gap-3 ${
              isCancelled
                ? 'bg-slate-100 dark:bg-slate-800/60 border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200'
                : isOfficialApproaching
                  ? 'bg-rose-50 dark:bg-rose-950/50 border-rose-300 dark:border-rose-800 text-rose-950 dark:text-rose-100 animate-official-deadline'
                  : 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-950 dark:text-amber-100'
            }`}>
              <div className={`p-1.5 text-white rounded shrink-0 ${isCancelled ? 'bg-slate-600 dark:bg-slate-700' : 'bg-rose-700'}`}>
                <Flame className="w-4 h-4" aria-hidden="true" />
              </div>
              <div className="flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span className={`font-bold text-xs uppercase tracking-wide ${isCancelled ? 'text-slate-800 dark:text-slate-200' : 'text-rose-900 dark:text-rose-200'}`}>
                    Termin urzędowy (rygor administracyjny / prawny)
                  </span>
                  {!isWaiting && !isClosed && !isCancelled && (
                    <span className="font-mono font-bold text-[11px] bg-rose-200/80 dark:bg-rose-900/70 px-2 py-0.5 rounded text-rose-950 dark:text-rose-100">
                      Pozostało: {getBusinessDaysRemaining(dueDateDraft || task.dueDate)} dni roboczych
                    </span>
                  )}
                </div>
                <p className={`text-[11px] mt-1 leading-relaxed ${isCancelled ? 'text-slate-700 dark:text-slate-300' : 'text-rose-900/90 dark:text-rose-200'}`}>
                  {isCancelled
                    ? 'Zadanie anulowane — ostrzeżenia i odliczanie terminu urzędowego są nieaktywne.'
                    : isWaiting
                      ? 'Zadanie w stanie Oczekujący — odliczanie terminu urzędowego rozpocznie się po przekroczeniu 1% postępu.'
                      : isOfficialApproaching
                        ? '⚠️ Uwaga! Do upływu terminu urzędowego pozostały 3 dni robocze lub mniej (z wyłączeniem sobót, niedziel i polskich świąt ustawowych). Całe zadanie mruga na listach i harmonogramie, aby zapobiec uchybieniu terminu!'
                        : `Zadanie oznaczone jako termin urzędowy. Mruganie rozpocznie się automatycznie na 3 dni robocze przed ${dueDateDraft || task.dueDate} (dni robocze z pominięciem świąt).`}
                </p>
              </div>
            </div>
          )}

          {/* BLOCKER DEPENDENCY ALERT CARD WITH DIRECT JUMP */}
          {isBlockedByDependencies ? (
            <div className="bg-slate-100 dark:bg-slate-800 border-2 border-rose-400 dark:border-rose-700 rounded-lg p-3.5 space-y-2.5 task-blocked-style">
              <div className="flex items-center justify-between relative z-10">
                <div className="flex items-center gap-2 text-rose-900 dark:text-rose-200 font-bold">
                  <div className="p-1 bg-rose-700 text-white rounded">
                    <AlertCircle className="w-4 h-4" aria-hidden="true" />
                  </div>
                  <span className="text-sm">To zadanie jest obecnie ZABLOKOWANE</span>
                </div>
                <span className="text-[10px] bg-rose-100 dark:bg-rose-950/80 text-rose-900 dark:text-rose-200 border border-rose-200 dark:border-rose-800 font-bold px-2 py-0.5 rounded">
                  Wymaga ukończenia {unfinishedBlockers.length} zadań
                </span>
              </div>

              <p className="text-slate-800 dark:text-slate-200 leading-relaxed text-[11px] relative z-10 font-medium bg-white/90 dark:bg-slate-900/90 p-2 rounded border border-slate-200 dark:border-slate-700">
                Zgodnie z regułami zależności, realizacja tego zadania będzie możliwa dopiero po ukończeniu poniższych zadań blokujących. Kliknij zadanie, aby natychmiast do niego przejść:
              </p>

              <div className="space-y-1.5 pt-1 relative z-10">
                {blockingTasks.map((b) => (
                  <div
                    key={b.id}
                    className="flex flex-wrap items-center justify-between gap-2 bg-white/95 dark:bg-slate-900/95 backdrop-blur-xs p-2.5 rounded-md border border-slate-300 dark:border-slate-700 shadow-xs hover:border-sky-400 dark:hover:border-sky-500 transition-colors"
                  >
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <span className="font-mono font-bold text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/60 px-1.5 py-0.5 rounded border border-sky-100 dark:border-sky-800 text-[11px] shrink-0">
                        {b.code}
                      </span>
                      <span className="font-semibold text-slate-900 dark:text-white text-xs truncate" title={b.title}>
                        {b.title}
                      </span>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {(() => {
                        const blockerCompleted = isTaskCompleted(b, orderedStatuses);
                        const blockerCancelled = isTaskCancelled(b);
                        const blockerClosed = blockerCompleted || blockerCancelled;
                        const blockerLabel = getTaskStatusMeta(b.status, orderedStatuses).label;
                        return (
                          <span
                            className={`font-mono text-[10px] px-2 py-0.5 rounded font-medium ${
                              blockerCompleted
                                ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 font-bold'
                                : blockerClosed
                                ? 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                                : 'bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-300'
                            }`}
                          >
                            {blockerCompleted
                              ? `${blockerLabel} ✓`
                              : blockerCancelled
                              ? blockerLabel
                              : `Status: ${blockerLabel}`}
                          </span>
                        );
                      })()}

                      {onNavigateToTask && (
                        <button
                          type="button"
                          onClick={() => onNavigateToTask(b)}
                          className="flex items-center gap-1 bg-slate-900 dark:bg-sky-700 hover:bg-slate-800 dark:hover:bg-sky-600 text-white px-2.5 py-1 rounded text-[11px] font-semibold transition-colors"
                          title={`Przejdź do zadania [${b.code}]`}
                        >
                          <span>Przejdź</span>
                          <ArrowRight className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : blockingTasks.length > 0 ? (() => {
            const blockerCompletionDates = blockingTasks
              .map((b) => (b.completedAt ? b.completedAt.slice(0, 10) : b.dueDate))
              .filter((d): d is string => Boolean(d))
              .sort();
            const latestBlockerDate = blockerCompletionDates[blockerCompletionDates.length - 1];
            return (
              <div
                data-testid="task-unblocked-banner"
                className="bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 rounded-lg p-3 text-emerald-900 dark:text-emerald-200 flex items-center gap-2"
              >
                <CheckCircle2 className="w-4 h-4 text-emerald-700 dark:text-emerald-400 shrink-0" aria-hidden="true" />
                <span>
                  {latestBlockerDate
                    ? `Odblokowano: poprzednik zakończony ${latestBlockerDate}`
                    : `Wszystkie zadania blokujące (${blockingTasks.length}) zostały ukończone. Zadanie odblokowane!`}
                </span>
              </div>
            );
          })() : null}

          {/* GOOGLE CALENDAR & TIMELINE CARD */}
          <div
            className={`border rounded-lg p-4 space-y-3 ${
              isCancelled
                ? 'bg-slate-100/80 dark:bg-slate-800/50 border-slate-300 dark:border-slate-700'
                : 'bg-sky-50/70 dark:bg-sky-950/30 border-sky-200 dark:border-sky-800'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div
                className={`flex items-center gap-2 font-semibold ${
                  isCancelled ? 'text-slate-800 dark:text-slate-200' : 'text-sky-900 dark:text-sky-200'
                }`}
              >
                <Calendar
                  className={`w-4 h-4 ${isCancelled ? 'text-slate-600 dark:text-slate-400' : 'text-sky-700 dark:text-sky-400'}`}
                  aria-hidden="true"
                />
                <span>Terminarz & Kalendarz Google</span>
              </div>
              {isCancelled ? (
                <div className="text-[11px] font-mono font-semibold text-slate-700 dark:text-slate-300">
                  Anulowano {cancelledDateText}
                </div>
              ) : isWaiting ? (
                <div
                  data-testid="task-waiting-deadline"
                  className="text-[11px] font-semibold text-purple-700 dark:text-purple-300"
                >
                  {formatWaitingTaskDeadlineText(task.durationDays)}
                </div>
              ) : (
                <div className="text-[11px] font-mono text-sky-800 dark:text-sky-300 tabular-nums font-semibold">
                  Czas trwania: {normalizeDurationDays(task.durationDays, 0)} dni ({startDateDraft || task.startDate || 'Brak daty'} → {dueDateDraft || task.dueDate || 'Brak daty'})
                </div>
              )}
            </div>
            {(task.startedAt || ((isCompleted || task.completedAt) && !isCancelled)) && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-mono font-semibold">
                {task.startedAt && (
                  <div
                    data-testid="task-started-at"
                    className="text-sky-800 dark:text-sky-300"
                  >
                    Rozpoczęte: {task.startedAt.slice(0, 10)}
                  </div>
                )}
                {(isCompleted || task.completedAt) && !isCancelled && (
                  <div
                    data-testid="task-completed-at"
                    className="text-emerald-800 dark:text-emerald-300"
                  >
                    Zakończono: {(task.completedAt && task.completedAt.slice(0, 10)) || dueDateDraft || task.dueDate || '—'} · Termin końcowy: {dueDateDraft || task.dueDate || '—'}
                  </div>
                )}
              </div>
            )}

            {!isCancelled && (
              <>
                <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
                  Dodaj to zadanie do Kalendarza Google lub pobierz uniwersalny plik terminów .ics.
                </p>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <a
                    href={gCalUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-1.5 bg-sky-700 hover:bg-sky-600 text-white text-xs font-medium px-3 py-1.5 rounded transition-colors shadow-xs"
                  >
                    <span>Dodaj do Kalendarza Google</span>
                    <ExternalLink className="w-3 h-3" aria-hidden="true" />
                  </a>

                  <button
                    type="button"
                    onClick={() => downloadIcsFile([task], `${task.code || 'zadanie'}-termin.ics`, project ? getProjectDisplayName(project) : undefined)}
                    className="flex items-center gap-1.5 bg-white dark:bg-slate-800 border border-sky-300 dark:border-sky-700 hover:bg-sky-100/60 dark:hover:bg-slate-700 text-sky-900 dark:text-sky-200 text-xs font-medium px-3 py-1.5 rounded transition-colors"
                  >
                    <Download className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                    <span>Pobierz plik .ics</span>
                  </button>
                </div>
              </>
            )}
          </div>

          {/* Status & Progress Selector */}
          <div className="grid grid-cols-2 gap-4 bg-slate-50 dark:bg-slate-800/50 p-4 rounded-lg border border-slate-200 dark:border-slate-700">
            <div>
              <label htmlFor={`${baseId}-status`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">Status zadania</label>
              <select
                id={`${baseId}-status`}
                value={task.status || 'to_do'}
                disabled={isCancelled}
                onChange={(e) => handleStatusChange(e.target.value as TaskStatus)}
                className="w-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 font-medium focus:ring-1 focus:ring-sky-500 disabled:opacity-60 disabled:cursor-not-allowed"
              >
                {selectableStatuses.map((st) => (
                  <option key={st.id} value={st.id}>
                    {st.label}
                  </option>
                ))}
                {task.status && !selectableStatuses.some((s) => s.id === task.status) && (
                  <option value={task.status}>
                    {getTaskStatusMeta(task.status, orderedStatuses).label}
                  </option>
                )}
              </select>
              {isWaiting && (
                <p
                  data-testid="task-waiting-helper"
                  className="mt-1.5 text-[11px] text-purple-700 dark:text-purple-300 font-medium"
                >
                  Czas zadania zacznie biec po przekroczeniu 1% postępu
                </p>
              )}
            </div>

            <div>
              <div className="flex justify-between items-center mb-1 gap-2">
                <label htmlFor={`${baseId}-progress`} className="font-semibold text-slate-700 dark:text-slate-200">Postęp</label>
                <span className="font-mono tabular-nums font-bold text-slate-700 dark:text-slate-200">
                  {task.progress || 0}%
                </span>
              </div>
              <input
                id={`${baseId}-progress`}
                type="range"
                min={0}
                max={100}
                step={1}
                disabled={hasDerivedProgress || isCancelled}
                title={hasDerivedProgress ? subtaskProgressSummary.tooltip : undefined}
                value={task.progress || 0}
                onChange={(e) => {
                  if (hasDerivedProgress || isCancelled) return;
                  onUpdateProgress(task.id, Number(e.target.value));
                }}
                className={`w-full accent-sky-600 ${hasDerivedProgress || isCancelled ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer'}`}
              />
              {hasDerivedProgress && (
                <div
                  title={subtaskProgressSummary.tooltip}
                  className="mt-1 flex items-center justify-between gap-2 text-[11px] text-sky-700 dark:text-sky-300 font-medium"
                >
                  <span>Wyliczany z podzadań</span>
                  <span className="font-mono text-[10px] text-slate-600 dark:text-slate-400">
                    {subtaskProgressSummary.done}/{subtaskProgressSummary.total} · {subtaskProgressSummary.weightLabel}
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* SUBTASKS HIERARCHY TREE (Drzewo podzadań) */}
          {subtasks.length > 0 && (
            <div className="border border-slate-200 dark:border-slate-700 rounded-lg p-3.5 bg-slate-50/70 dark:bg-slate-800/40 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                  <GitMerge className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                  <span>Podzadania w drzewie zależności ({subtasks.length})</span>
                </span>
                <span className="text-[11px] font-mono text-slate-600 dark:text-slate-400">
                  {subtasks.filter((s) => isTaskCompleted(s, orderedStatuses)).length}/{subtasks.length} ukończone
                </span>
              </div>
              <p className="text-[11px] text-slate-600 dark:text-slate-400">
                Ukończenie wszystkich podzadań automatycznie zakończy to zadanie nadrzędne.
              </p>
              <div className="space-y-1">
                {subtasks.map((st) => {
                  const subCompleted = isTaskCompleted(st, orderedStatuses);
                  const subLabel = getTaskStatusMeta(st.status, orderedStatuses).label;
                  return (
                    <div
                      key={st.id}
                      className="flex items-center justify-between bg-white dark:bg-slate-900 px-3 py-1.5 rounded border border-slate-200 dark:border-slate-700"
                    >
                      <div className="flex items-center gap-2 truncate">
                        <span className="font-mono text-slate-600 dark:text-slate-400 font-bold">{st.code}</span>
                        <span className="truncate text-slate-900 dark:text-slate-100">{st.title}</span>
                      </div>
                      <span
                        className={`font-mono text-[10px] px-1.5 py-0.5 rounded ${
                          subCompleted
                            ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 font-bold'
                            : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        {subCompleted ? `${subLabel} ✓` : subLabel}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* TASKS BLOCKED BY THIS TASK */}
          {tasksBlockedByThis.length > 0 && (
            <div className="border border-slate-200 dark:border-slate-700 rounded-lg p-3 bg-slate-50 dark:bg-slate-800/40 space-y-1.5">
              <span className="font-semibold text-slate-700 dark:text-slate-200 block text-[11px]">
                Zadania oczekujące na wykonanie tego zadania:
              </span>
              <div className="space-y-1">
                {tasksBlockedByThis.map((t) => {
                  const successorStillBlocked = t.status === 'blocked';
                  const successorLabel = getTaskStatusMeta(t.status, orderedStatuses).label;
                  return (
                    <div key={t.id} className="flex items-center justify-between bg-white dark:bg-slate-900 p-1.5 rounded border border-slate-200 dark:border-slate-700 text-[11px]">
                      <span className="font-mono font-medium text-slate-800 dark:text-slate-200">[{t.code}] {t.title}</span>
                      <span
                        className={
                          successorStillBlocked
                            ? 'text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/50 px-1.5 py-0.5 rounded border border-amber-200 dark:border-amber-800'
                            : 'text-emerald-800 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/50 px-1.5 py-0.5 rounded border border-emerald-200 dark:border-emerald-800 font-medium'
                        }
                      >
                        {successorStillBlocked ? 'Oczekuje na odblokowanie' : `Odblokowane (${successorLabel})`}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Description */}
          <div>
            <label htmlFor={`${baseId}-desc-input`} className="block font-semibold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-1.5">
              Opis i zakres
            </label>
            {isReadOnly ? (
              <div className="text-slate-800 dark:text-slate-200 leading-relaxed bg-white dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 p-3.5 rounded-md whitespace-pre-line">
                {task.description || 'Brak opisu dla tego zadania.'}
              </div>
            ) : (
              <textarea
                id={`${baseId}-desc-input`}
                rows={3}
                maxLength={FIELD_LIMITS.description}
                value={descriptionDraft}
                placeholder="Dodaj opis i zakres prac dla tego zadania..."
                onChange={(e) => {
                  const nextVal = e.target.value;
                  setDescriptionDraft(nextVal);
                  draftRef.current.description = nextVal;
                }}
                onBlur={() => {
                  validateAndCommit();
                }}
                className="w-full text-slate-800 dark:text-slate-200 leading-relaxed bg-white dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 p-3 rounded-md focus:outline-none focus:ring-1 focus:ring-sky-500"
              />
            )}
          </div>

          {/* Metadata & Live Scheduling Grid */}
          <div className="grid grid-cols-2 gap-3 border border-slate-200 dark:border-slate-700 rounded-lg p-3.5 bg-slate-50/50 dark:bg-slate-800/40">
            <div>
              <label htmlFor={`${baseId}-assignee-input`} className="text-slate-600 dark:text-slate-400 block text-[11px] mb-1">
                Osoba przypisana
              </label>
              {isReadOnly ? (
                <span className="font-medium text-slate-900 dark:text-white flex items-center gap-1">
                  <UserIcon className="w-3.5 h-3.5 text-slate-600 dark:text-slate-400" aria-hidden="true" />
                  <span>{assignee ? assignee.name : 'Brak'}</span>
                </span>
              ) : (
                <select
                  id={`${baseId}-assignee-input`}
                  value={assigneeIdDraft}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setAssigneeIdDraft(nextVal);
                    draftRef.current.assigneeId = nextVal;
                    validateAndCommit();
                  }}
                  className="w-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded px-2 py-1 text-xs text-slate-900 dark:text-slate-100 font-medium"
                >
                  <option value="">Brak przypisania</option>
                  {safeUsers.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name}
                    </option>
                  ))}
                </select>
              )}
            </div>

            <div>
              <label htmlFor={`${baseId}-priority-input`} className="text-slate-600 dark:text-slate-400 block text-[11px] mb-1">
                Priorytet
              </label>
              {isReadOnly ? (
                <span className="font-medium text-slate-900 dark:text-white">{priorityDraft}</span>
              ) : (
                <select
                  id={`${baseId}-priority-input`}
                  value={priorityDraft}
                  onChange={(e) => {
                    const nextVal = e.target.value as Priority;
                    setPriorityDraft(nextVal);
                    draftRef.current.priority = nextVal;
                    validateAndCommit();
                  }}
                  className="w-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded px-2 py-1 text-xs text-slate-900 dark:text-slate-100 font-medium"
                >
                  <option value="low">Niski (P4)</option>
                  <option value="normal">Normalny (P3)</option>
                  <option value="high">Wysoki (P2)</option>
                  <option value="critical">Krytyczny (P1)</option>
                </select>
              )}
            </div>

            <div>
              <label htmlFor={`${baseId}-start-date`} className="text-slate-600 dark:text-slate-400 block text-[11px] mb-1">
                Data rozpoczęcia
              </label>
              {isReadOnly ? (
                <span className="font-mono tabular-nums text-slate-700 dark:text-slate-300">
                  {task.startDate || '—'}
                </span>
              ) : (
                <input
                  ref={startDateInputRef}
                  id={`${baseId}-start-date`}
                  type="date"
                  value={startDateDraft}
                  aria-invalid={Boolean(datesError)}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setStartDateDraft(nextVal);
                    draftRef.current.startDate = nextVal;
                    const durRaw = draftRef.current.durationDays.trim();
                    const durNum = durRaw !== '' ? Number(durRaw) : NaN;
                    if (
                      nextVal &&
                      Number.isFinite(durNum) &&
                      Number.isInteger(durNum) &&
                      durNum >= 0 &&
                      durNum <= 3650
                    ) {
                      const nextDue = calculateDueDateFromDuration(nextVal, durNum);
                      setDueDateDraft(nextDue);
                      draftRef.current.dueDate = nextDue;
                    }
                    if (datesError && (!nextVal || !draftRef.current.dueDate || nextVal <= draftRef.current.dueDate)) {
                      setDatesError(null);
                    }
                  }}
                  onBlur={() => {
                    validateAndCommit();
                  }}
                  className={`w-full bg-white dark:bg-slate-800 border rounded px-2 py-1 text-xs font-mono text-slate-900 dark:text-slate-100 ${
                    datesError ? 'border-rose-500 dark:border-rose-500' : 'border-slate-200 dark:border-slate-700'
                  }`}
                />
              )}
            </div>

            <div>
              <label htmlFor={`${baseId}-due-date`} className="text-slate-600 dark:text-slate-400 block text-[11px] mb-1">
                Termin końcowy
              </label>
              {isReadOnly ? (
                <span className="font-mono tabular-nums text-slate-700 dark:text-slate-300">
                  {task.dueDate || '—'}
                </span>
              ) : (
                <input
                  id={`${baseId}-due-date`}
                  data-testid="drawer-due-date-input"
                  type="date"
                  value={dueDateDraft}
                  aria-invalid={Boolean(datesError)}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setDueDateDraft(nextVal);
                    draftRef.current.dueDate = nextVal;
                    if (nextVal && draftRef.current.startDate && nextVal >= draftRef.current.startDate) {
                      const nextDur = String(calculateDurationDays(draftRef.current.startDate, nextVal));
                      setDurationDaysDraft(nextDur);
                      draftRef.current.durationDays = nextDur;
                    }
                    if (datesError && (!draftRef.current.startDate || !nextVal || draftRef.current.startDate <= nextVal)) {
                      setDatesError(null);
                    }
                  }}
                  onBlur={() => {
                    validateAndCommit();
                  }}
                  className={`w-full bg-white dark:bg-slate-800 border rounded px-2 py-1 text-xs font-mono text-slate-900 dark:text-slate-100 ${
                    datesError ? 'border-rose-500 dark:border-rose-500' : 'border-slate-200 dark:border-slate-700'
                  }`}
                />
              )}
            </div>

            {datesError && (
              <p id={`${baseId}-dates-error`} role="alert" className="col-span-2 text-[11px] font-semibold text-rose-700 dark:text-rose-400">
                {datesError}
              </p>
            )}

            <div>
              <span className="text-slate-600 dark:text-slate-400 block text-[11px]">Zgłaszający:</span>
              <span className="font-medium text-slate-900 dark:text-white">{reporter ? reporter.name : 'System'}</span>
            </div>

            <div>
              <label htmlFor={`${baseId}-duration-days`} className="text-slate-600 dark:text-slate-400 block text-[11px] mb-1">
                Czas trwania (dni)
              </label>
              {isReadOnly ? (
                <span className="font-mono tabular-nums text-slate-900 dark:text-white font-bold">
                  {normalizeDurationDays(task.durationDays, 0)} dni
                </span>
              ) : (
                <div className="flex items-center gap-1.5">
                  <input
                    id={`${baseId}-duration-days`}
                    data-testid="drawer-duration-input"
                    type="number"
                    min={0}
                    max={3650}
                    step={1}
                    value={durationDaysDraft}
                    aria-invalid={Boolean(datesError)}
                    onChange={(e) => {
                      const nextRaw = e.target.value;
                      setDurationDaysDraft(nextRaw);
                      draftRef.current.durationDays = nextRaw;
                      const trimmed = nextRaw.trim();
                      if (trimmed !== '') {
                        const parsed = Number(trimmed);
                        if (
                          Number.isFinite(parsed) &&
                          Number.isInteger(parsed) &&
                          parsed >= 0 &&
                          parsed <= 3650 &&
                          draftRef.current.startDate
                        ) {
                          const nextDue = calculateDueDateFromDuration(
                            draftRef.current.startDate,
                            parsed
                          );
                          setDueDateDraft(nextDue);
                          draftRef.current.dueDate = nextDue;
                          if (datesError) setDatesError(null);
                        }
                      }
                    }}
                    onBlur={() => {
                      validateAndCommit();
                    }}
                    className={`w-full bg-white dark:bg-slate-800 border rounded px-2 py-1 text-xs font-mono font-bold text-slate-900 dark:text-slate-100 ${
                      datesError ? 'border-rose-500 dark:border-rose-500' : 'border-slate-200 dark:border-slate-700'
                    }`}
                  />
                  <span className="font-mono text-slate-600 dark:text-slate-400 shrink-0">dni</span>
                </div>
              )}
            </div>
          </div>

          {/* Tags */}
          {task.tags && task.tags.length > 0 && (
            <div>
              <h3 className="font-semibold text-slate-700 dark:text-slate-300 mb-1.5 flex items-center gap-1">
                <Tag className="w-3.5 h-3.5 text-slate-600 dark:text-slate-400" aria-hidden="true" />
                <span>Etykiety</span>
              </h3>
              <div className="flex flex-wrap gap-1.5">
                {task.tags.map((t, idx) => (
                  <span
                    key={idx}
                    className="text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 px-2 py-0.5 rounded"
                  >
                    {t}
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Urząd i kontakt (P185) */}
          {(isOfficeTaskEligible(task) || Boolean(task.officeId)) && (() => {
            const { office, contact } = resolveTaskOfficeInfo(task, offices);
            const officeTelHref = getOfficeTelHref(office?.phone);
            const officeMailHref = getOfficeMailtoHref(office?.email);
            const contactTelHref = getOfficeTelHref(contact?.phone);
            const contactMailHref = getOfficeMailtoHref(contact?.email);

            return (
              <section
                data-testid="task-drawer-office-section"
                aria-labelledby={`${baseId}-office-heading`}
                className="p-3 rounded-lg border border-sky-200 dark:border-sky-800/80 bg-sky-50/50 dark:bg-sky-950/25 space-y-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3
                    id={`${baseId}-office-heading`}
                    className="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-1.5"
                  >
                    <Landmark className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400 shrink-0" aria-hidden="true" />
                    <span>Urząd i kontakt</span>
                  </h3>
                  {!isOfficeTaskEligible(task) && task.officeId && (
                    <span className="text-[10px] text-slate-600 dark:text-slate-300">
                      Zachowane po zmianie typu zadania
                    </span>
                  )}
                </div>

                {!isReadOnly && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <div>
                      <label htmlFor={`${baseId}-drawer-office`} className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Urząd
                      </label>
                      <select
                        id={`${baseId}-drawer-office`}
                        data-testid="drawer-office-select"
                        value={task.officeId || ''}
                        onChange={(e) => {
                          const nextOfficeId = e.target.value;
                          if (!onUpdateTaskFields) return;
                          onUpdateTaskFields(task.id, {
                            officeId: nextOfficeId || '',
                            officeContactId: '',
                          });
                        }}
                        className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded px-2 py-1 text-xs text-slate-900 dark:text-slate-100"
                      >
                        <option value="">— Brak przypisanego urzędu —</option>
                        {offices.map((o) => (
                          <option key={o.id} value={o.id}>
                            {o.name}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label htmlFor={`${baseId}-drawer-office-contact`} className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Osoba w urzędzie
                      </label>
                      <select
                        id={`${baseId}-drawer-office-contact`}
                        data-testid="drawer-office-contact-select"
                        value={task.officeContactId || ''}
                        disabled={!office || office.contacts.length === 0}
                        onChange={(e) => {
                          if (!onUpdateTaskFields) return;
                          onUpdateTaskFields(task.id, {
                            officeContactId: e.target.value || '',
                          });
                        }}
                        className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded px-2 py-1 text-xs text-slate-900 dark:text-slate-100 disabled:opacity-60"
                      >
                        <option value="">
                          {!office
                            ? '— Najpierw wybierz urząd —'
                            : office.contacts.length === 0
                              ? '— Brak osób w urzędzie —'
                              : '— Bez konkretnej osoby —'}
                        </option>
                        {(office?.contacts || []).map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}{c.position ? ` (${c.position})` : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}

                {office ? (
                  <div className="rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/80 p-2.5 space-y-1.5 text-xs text-slate-700 dark:text-slate-300">
                    <div>
                      <div className="font-bold text-slate-900 dark:text-white">{office.name}</div>
                      {office.address && (
                        <div className="text-[11px] text-slate-600 dark:text-slate-300">{office.address}</div>
                      )}
                      {(officeTelHref || officeMailHref) && (
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1 text-[11px]">
                          {officeTelHref && (
                            <a
                              href={officeTelHref}
                              data-testid="drawer-office-phone-link"
                              className="inline-flex items-center gap-1 text-sky-700 dark:text-sky-400 hover:underline font-mono tabular-nums"
                            >
                              <Phone className="w-3 h-3 shrink-0" aria-hidden="true" />
                              {office.phone}
                            </a>
                          )}
                          {officeMailHref && (
                            <a
                              href={officeMailHref}
                              data-testid="drawer-office-email-link"
                              className="inline-flex items-center gap-1 text-sky-700 dark:text-sky-400 hover:underline break-all"
                            >
                              <Mail className="w-3 h-3 shrink-0" aria-hidden="true" />
                              {office.email}
                            </a>
                          )}
                        </div>
                      )}
                    </div>

                    {contact && (
                      <div className="pt-1.5 border-t border-slate-100 dark:border-slate-800 space-y-0.5">
                        <div className="text-[11px] font-semibold text-slate-900 dark:text-white">
                          {contact.name}
                          {contact.position ? (
                            <span className="font-normal text-slate-600 dark:text-slate-300"> · {contact.position}</span>
                          ) : null}
                        </div>
                        {(contactTelHref || contactMailHref) && (
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
                            {contactTelHref && (
                              <a
                                href={contactTelHref}
                                data-testid="drawer-office-contact-phone-link"
                                className="inline-flex items-center gap-1 text-sky-700 dark:text-sky-400 hover:underline font-mono tabular-nums"
                              >
                                <Phone className="w-3 h-3 shrink-0" aria-hidden="true" />
                                {contact.phone}
                              </a>
                            )}
                            {contactMailHref && (
                              <a
                                href={contactMailHref}
                                data-testid="drawer-office-contact-email-link"
                                className="inline-flex items-center gap-1 text-sky-700 dark:text-sky-400 hover:underline break-all"
                              >
                                <Mail className="w-3 h-3 shrink-0" aria-hidden="true" />
                                {contact.email}
                              </a>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ) : task.officeId ? (
                  <p className="text-[11px] text-amber-800 dark:text-amber-300">
                    Przypisany urząd nie znajduje się już na liście urzędów.
                  </p>
                ) : (
                  <p className="text-[11px] text-slate-600 dark:text-slate-300">
                    Brak przypisanego urzędu.
                  </p>
                )}
              </section>
            );
          })()}

          {/* Wydarzenia (P177) — bezpośrednio przed Historią zmian zadania */}
          {shouldShowTaskEventsSection(task) && (
            <TaskEventsSection
              task={task}
              canEdit={canEditThisTask && !isCancelled}
              onAddEvent={onAddTaskEvent}
              onUpdateEvent={onUpdateTaskEvent}
              onDeleteEvent={onDeleteTaskEvent}
              onSetTaskPriorityCritical={onSetTaskPriorityCritical}
            />
          )}

          {/* Task Activity History */}
          {taskHistoryLogs.length > 0 && (
            <div className="pt-4 border-t border-slate-200 dark:border-slate-800">
              <h3 className="font-semibold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-2.5 flex items-center gap-1.5">
                <Clock className="w-4 h-4 text-slate-600 dark:text-slate-400" aria-hidden="true" />
                <span>Historia zmian zadania ({taskHistoryLogs.length})</span>
              </h3>
              <ul data-testid="task-history-list" className="space-y-1.5">
                {taskHistoryLogs.slice(0, 15).map((entry) => {
                  const tsFormatted =
                    entry.timestamp && entry.timestamp.length >= 16
                      ? `${entry.timestamp.slice(0, 10)} ${entry.timestamp.slice(11, 16)}`
                      : entry.timestamp || '';
                  const isUndone = Boolean(entry.undone);
                  const canUndoEntry = Boolean(
                    onUndoTaskChange &&
                      canEditThisTask &&
                      !isCancelled &&
                      isUndoableActivityLog(entry)
                  );
                  return (
                    <li
                      key={entry.id}
                      data-testid="task-history-item"
                      data-undone={isUndone ? 'true' : 'false'}
                      className="bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded px-2.5 py-2 flex items-start justify-between gap-2"
                    >
                      <div className="min-w-0 flex-1">
                        <p
                          className={`font-medium leading-snug ${
                            isUndone
                              ? 'line-through text-slate-600 dark:text-slate-300'
                              : 'text-slate-900 dark:text-slate-100'
                          }`}
                        >
                          {entry.action}
                        </p>
                        {entry.details && (
                          <p
                            className={`text-[11px] mt-0.5 ${
                              isUndone
                                ? 'line-through text-slate-600 dark:text-slate-400'
                                : 'text-slate-600 dark:text-slate-400'
                            }`}
                          >
                            {entry.details}
                          </p>
                        )}
                        {entry.undone && (
                          <p
                            data-testid="task-history-undone-label"
                            className="text-[11px] font-medium text-amber-800 dark:text-amber-300 mt-1"
                          >
                            {formatUndoneMetaLabel(entry.undone)}
                          </p>
                        )}
                      </div>
                      <div className="flex flex-col items-end gap-1.5 shrink-0">
                        {tsFormatted && (
                          <span className="text-[10px] text-slate-600 dark:text-slate-400 font-mono tabular-nums">
                            {tsFormatted}
                          </span>
                        )}
                        {canUndoEntry && (
                          <button
                            type="button"
                            data-testid="task-history-undo-btn"
                            aria-label={`Cofnij zmianę: ${entry.action}`}
                            onClick={() => {
                              setUndoError(null);
                              setUndoTargetLog(entry);
                            }}
                            className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 focus:outline-none focus:ring-2 focus:ring-sky-500 transition-colors cursor-pointer"
                          >
                            <RotateCcw className="w-3 h-3" aria-hidden="true" />
                            <span>Cofnij</span>
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {/* Comments and Multi-user collaboration */}
          <div className="pt-4 border-t border-slate-200 dark:border-slate-800">
            <h3 className="font-semibold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-3 flex items-center gap-1.5">
              <MessageSquare className="w-4 h-4 text-slate-600 dark:text-slate-400" aria-hidden="true" />
              <span>Dyskusja zespołu ({taskComments.length})</span>
            </h3>

            <div className="space-y-3 mb-4">
              {taskComments.length === 0 ? (
                <div className="text-slate-600 dark:text-slate-400 italic py-2">Brak komentarzy. Dodaj pierwszy wpis!</div>
              ) : (
                taskComments.map((c) => {
                  const author = safeUsers.find((u) => u.id === c.userId);
                  const timeFormatted =
                    c.createdAt && c.createdAt.length >= 16 ? c.createdAt.slice(11, 16) : 'Teraz';
                  return (
                    <div key={c.id} className="bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded p-2.5">
                      <div className="flex items-center justify-between mb-1">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">{author ? author.name : 'Użytkownik'}</span>
                        <span className="text-[10px] text-slate-600 dark:text-slate-400 font-mono tabular-nums">
                          {timeFormatted}
                        </span>
                      </div>
                      <p className="text-slate-700 dark:text-slate-300 leading-relaxed">{c.content}</p>
                    </div>
                  );
                })
              )}
            </div>

            {isCancelled ? (
              <p className="text-xs text-slate-600 dark:text-slate-400 italic">
                Zadanie anulowane — dodawanie komentarzy jest zablokowane do czasu przywrócenia.
              </p>
            ) : (
              <>
                <FormError
                  id={`${baseId}-comment-error`}
                  error={commentSubmit.submitError}
                  alertRef={commentSubmit.alertRef}
                  onDismiss={commentSubmit.clearError}
                  className="mb-3"
                />

                <form onSubmit={handleCommentSubmit} className="flex gap-2">
                  <input
                    id={`${baseId}-comment`}
                    type="text"
                    aria-label="Treść komentarza"
                    value={commentText}
                    disabled={commentSubmit.isSubmitting}
                    onChange={(e) => setCommentText(e.target.value)}
                    {...commentSubmit.getFieldA11yProps('content', `${baseId}-comment-error`)}
                    placeholder={`Napisz jako ${currentUser?.name || 'Użytkownik'}...`}
                    className="flex-1 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-sky-500 disabled:opacity-60"
                  />
                  <button
                    type="submit"
                    disabled={commentSubmit.isSubmitting}
                    className="bg-slate-900 dark:bg-sky-700 hover:bg-slate-800 dark:hover:bg-sky-600 disabled:opacity-60 text-white px-3 py-1.5 rounded transition-colors flex items-center gap-1 shrink-0 font-medium"
                  >
                    <Send className="w-3 h-3" aria-hidden="true" />
                    <span>{commentSubmit.isSubmitting ? 'Wysyłanie...' : 'Wyślij'}</span>
                  </button>
                </form>
              </>
            )}
          </div>
        </ScrollRegion>
        {(canShowCancelAction || canShowRestoreAction || canShowDeleteAction) && (
          <div className="px-6 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/70 flex flex-wrap items-center justify-end gap-2 shrink-0">
            {canShowRestoreAction && onRestoreTask && (
              <button
                type="button"
                onClick={() => onRestoreTask(task.id)}
                aria-label={`Przywróć zadanie ${task.code}`}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-800 dark:text-emerald-200 bg-emerald-50 dark:bg-emerald-950/60 hover:bg-emerald-100 dark:hover:bg-emerald-900/60 border border-emerald-300 dark:border-emerald-700 px-3 py-1.5 rounded transition-colors"
              >
                <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Przywróć zadanie</span>
              </button>
            )}
            {canShowCancelAction && onCancelTask && (
              <button
                type="button"
                onClick={() => onCancelTask(task.id)}
                aria-label={`Anuluj zadanie ${task.code}`}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-600 px-3 py-1.5 rounded transition-colors"
              >
                <Ban className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Anuluj zadanie</span>
              </button>
            )}
            {canShowDeleteAction && onDeleteTask && (
              <button
                type="button"
                onClick={() => onDeleteTask(task.id)}
                aria-label={`Usuń zadanie ${task.code}`}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-rose-700 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/50 hover:bg-rose-100 dark:hover:bg-rose-900/60 border border-rose-200 dark:border-rose-800 px-3 py-1.5 rounded transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Usuń zadanie</span>
              </button>
            )}
          </div>
        )}
      </div>

      {undoTargetLog && (
        <div
          className="fixed inset-0 z-[60] bg-slate-900/50 dark:bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              closeUndoModal();
            }
          }}
        >
          <div
            ref={undoModalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={undoModalTitleId}
            data-testid="undo-task-change-modal"
            className="w-full max-w-lg rounded-lg bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 shadow-2xl overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-700 flex items-center justify-between gap-3">
              <h2
                id={undoModalTitleId}
                className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2"
              >
                <RotateCcw className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                <span>Cofnąć tę zmianę zadania?</span>
              </h2>
              <button
                type="button"
                aria-label="Zamknij okno cofania zmiany"
                disabled={isUndoingChange}
                onClick={closeUndoModal}
                className="p-1 rounded text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 focus:outline-none focus:ring-2 focus:ring-sky-500 disabled:opacity-50"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            <ScrollRegion
              label="Szczegóły cofanej zmiany zadania"
              className="px-5 py-4 space-y-3 max-h-[60vh] overflow-y-auto"
            >
              <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                {undoTargetLog.action}
              </p>

              <FormError
                id={`${baseId}-undo-error`}
                error={undoError}
                alertRef={undoAlertRef}
                onDismiss={() => setUndoError(null)}
              />

              <div className="border border-slate-200 dark:border-slate-700 rounded overflow-hidden">
                <table className="w-full text-xs border-collapse">
                  <thead className="bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200">
                    <tr>
                      <th scope="col" className="text-left font-semibold px-3 py-2 border-b border-slate-200 dark:border-slate-700">
                        Pole
                      </th>
                      <th scope="col" className="text-left font-semibold px-3 py-2 border-b border-slate-200 dark:border-slate-700">
                        Po zmianie (obecnie)
                      </th>
                      <th scope="col" className="text-left font-semibold px-3 py-2 border-b border-slate-200 dark:border-slate-700">
                        Przed zmianą (przywrócenie)
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-700">
                    {(undoTargetLog.changes || []).map((chg) => (
                      <tr key={chg.field} className="bg-white dark:bg-slate-900">
                        <td className="px-3 py-2 font-medium text-slate-900 dark:text-slate-100 align-top">
                          {TASK_FIELD_LABELS[chg.field] || chg.field}
                        </td>
                        <td className="px-3 py-2 text-slate-700 dark:text-slate-300 align-top break-words">
                          {formatUndoableFieldValue(chg.field, chg.after, undoFormatCtx)}
                        </td>
                        <td className="px-3 py-2 font-medium text-sky-800 dark:text-sky-300 align-top break-words">
                          {formatUndoableFieldValue(chg.field, chg.before, undoFormatCtx)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </ScrollRegion>

            <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950/70 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={isUndoingChange}
                onClick={closeUndoModal}
                className="px-3 py-1.5 text-xs font-medium rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 focus:outline-none focus:ring-2 focus:ring-sky-500 disabled:opacity-50 cursor-pointer"
              >
                Anuluj
              </button>
              <button
                type="button"
                data-testid="undo-confirm-btn"
                disabled={isUndoingChange}
                onClick={handleConfirmUndo}
                className="px-3 py-1.5 text-xs font-semibold rounded bg-sky-700 hover:bg-sky-800 dark:bg-sky-700 dark:hover:bg-sky-600 text-white focus:outline-none focus:ring-2 focus:ring-sky-500 focus:ring-offset-1 dark:focus:ring-offset-slate-900 disabled:opacity-50 cursor-pointer"
              >
                {isUndoingChange ? 'Cofanie...' : 'Potwierdź cofnięcie'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
