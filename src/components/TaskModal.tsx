import React, { useState, useEffect, useRef, useId, useMemo } from 'react';
import { ScrollRegion } from './ScrollRegion';
import { Task, Project, User, Priority, TaskType, TaskStatus } from '../types';
import { X, Calendar, UserCheck, AlertTriangle, Layers, Lock, GitMerge, Landmark, Phone, Mail } from 'lucide-react';
import { TaskTypeDefinition } from '../utils/variableSettings';
import { useVariables } from '../hooks/useVariables';
import {
  getOfficeMailtoHref,
  getOfficeTelHref,
  isOfficeTaskEligible,
} from '../utils/offices';
import { FIELD_LIMITS } from '../utils/access';
import { hasDirectSubtasks } from '../utils/progress';
import { getProjectDisplayName } from '../utils/projectMeta';
import {
  getDefaultTaskStatusId,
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
import { useFocusTrap } from '../utils/useFocusTrap';
import { useDismissOnOutsideClick } from '../hooks/useDismissOnOutsideClick';
import { useFormSubmit, type FormSubmitResult } from '../hooks/useFormSubmit';
import { FormError } from './FormError';
import { DiscardChangesModal } from './DiscardChangesModal';

interface TaskModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSave: (
    taskData: Omit<Task, 'id' | 'code' | 'createdAt' | 'updatedAt'>
  ) => Promise<FormSubmitResult<Task> | void> | FormSubmitResult<Task> | void;
  projects: Project[];
  users: User[];
  allTasks: Task[];
  defaultProjectId?: string | null;
  defaultDate?: string;
  defaultParentId?: string;
  initialTask?: Task | null;
}

// Helper to get today's date in YYYY-MM-DD
const getTodayIsoDate = (): string => {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};

export const TaskModal: React.FC<TaskModalProps> = ({
  isOpen,
  onClose,
  onSave,
  projects,
  users,
  allTasks,
  defaultProjectId,
  defaultDate,
  defaultParentId,
  initialTask,
}) => {
  const { taskTypes, taskStatuses: rawTaskStatuses, offices } = useVariables();
  const orderedStatuses = useMemo(
    () => getOrderedTaskStatuses(rawTaskStatuses),
    [rawTaskStatuses]
  );
  const defaultStatusId = useMemo(
    () => getDefaultTaskStatusId(orderedStatuses),
    [orderedStatuses]
  );
  const [projectId, setProjectId] = useState(defaultProjectId || (projects[0]?.id ?? ''));
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [type, setType] = useState<TaskType>('rysunek');
  const [priority, setPriority] = useState<Priority>('normal'); // Default Normalny as requested!
  const [status, setStatus] = useState<TaskStatus>(defaultStatusId);
  const [assigneeId, setAssigneeId] = useState<string>(users[0]?.id || '');
  const [startDate, setStartDate] = useState(defaultDate || getTodayIsoDate());
  const [durationDaysStr, setDurationDaysStr] = useState<string>('');
  const [dueDate, setDueDate] = useState('');
  const [progress, setProgress] = useState(0);
  const [tagsInput, setTagsInput] = useState('');
  const [blockingTaskIds, setBlockingTaskIds] = useState<string[]>([]);
  const [parentId, setParentId] = useState<string>('');
  const [isOfficialDeadline, setIsOfficialDeadline] = useState<boolean>(false);
  const [officeId, setOfficeId] = useState<string>('');
  const [officeContactId, setOfficeContactId] = useState<string>('');
  const [statusError, setStatusError] = useState<string | null>(null);
  const [baselineSnapshot, setBaselineSnapshot] = useState<string>('');
  const startDateTouchedRef = useRef(false);
  const modalRef = useRef<HTMLDivElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const baseId = useId();
  const titleId = `${baseId}-dialog-title`;
  const formErrorId = `${baseId}-form-error`;
  const {
    isSubmitting,
    submitError,
    alertRef,
    submit,
    clearError,
    setValidationError,
    getFieldA11yProps,
  } = useFormSubmit<Task>();

  const buildSnapshot = (vals: {
    projectId: string;
    title: string;
    description: string;
    type: TaskType;
    priority: Priority;
    status: TaskStatus;
    assigneeId: string;
    startDate: string;
    durationDaysStr: string;
    dueDate: string;
    progress: number;
    tagsInput: string;
    blockingTaskIds: string[];
    parentId: string;
    isOfficialDeadline: boolean;
    officeId: string;
    officeContactId: string;
  }) => JSON.stringify(vals);

  const currentSnapshot = buildSnapshot({
    projectId,
    title,
    description,
    type,
    priority,
    status,
    assigneeId,
    startDate,
    durationDaysStr,
    dueDate,
    progress,
    tagsInput,
    blockingTaskIds,
    parentId,
    isOfficialDeadline,
    officeId,
    officeContactId,
  });

  const isDirty = isOpen && baselineSnapshot !== '' && currentSnapshot !== baselineSnapshot;

  const {
    backdropProps,
    flashClassName,
    requestClose,
    isDiscardModalOpen,
    confirmDiscard,
    cancelDiscard,
  } = useDismissOnOutsideClick({
    isOpen,
    mode: 'form',
    panelRef: modalRef,
    onDismiss: onClose,
    isDirty,
    disabled: isSubmitting,
    cancelButtonRef,
  });

  useFocusTrap({
    isOpen,
    onClose: requestClose,
    containerRef: modalRef,
    disableEscape: isSubmitting,
  });

  // Helper to calculate due date from start date and duration days (day 0)
  const calculateDueDate = (start: string, days: number): string =>
    calculateDueDateFromDuration(start, days);

  // Helper to calculate days between dates (day 0)
  const calculateDays = (start: string, end: string): number =>
    calculateDurationDays(start, end);

  const resolveProjectDefaultStartDate = (proj?: Project | null): string => {
    const isoRe = /^\d{4}-\d{2}-\d{2}$/;
    if (proj?.contractDate && isoRe.test(proj.contractDate.trim())) {
      return proj.contractDate.trim();
    }
    if (proj?.startDate && isoRe.test(proj.startDate.trim())) {
      return proj.startDate.trim();
    }
    return getTodayIsoDate();
  };

  useEffect(() => {
    setStatusError(null);
    clearError();
    startDateTouchedRef.current = false;
    const currentTypes: TaskTypeDefinition[] = taskTypes;
    if (initialTask) {
      const initProjectId = initialTask.projectId;
      const initTitle = initialTask.title;
      const initDesc = initialTask.description || '';
      const initType = initialTask.type;
      const initPriority = initialTask.priority || 'normal';
      const initStatus = initialTask.status;
      const initAssignee = initialTask.assigneeId || '';
      const initStart = initialTask.startDate;
      const initDue = initialTask.dueDate;
      const days = normalizeDurationDays(
        initialTask.durationDays,
        calculateDays(initialTask.startDate, initialTask.dueDate)
      );
      const initDurStr = String(days);
      const initOfficial = !!initialTask.isOfficialDeadline;
      const initOfficeId = initialTask.officeId || '';
      const initOfficeContactId = initialTask.officeContactId || '';
      const initProg = initialTask.progress || 0;
      const initTags = initialTask.tags ? initialTask.tags.join(', ') : '';
      const initBlockers = initialTask.blockingTaskIds || initialTask.dependencies || [];
      const initParent = initialTask.parentId || '';

      setProjectId(initProjectId);
      setTitle(initTitle);
      setDescription(initDesc);
      setType(initType);
      setPriority(initPriority);
      setStatus(initStatus);
      setAssigneeId(initAssignee);
      setStartDate(initStart);
      setDueDate(initDue);
      setDurationDaysStr(initDurStr);
      setIsOfficialDeadline(initOfficial);
      setOfficeId(initOfficeId);
      setOfficeContactId(initOfficeContactId);
      setProgress(initProg);
      setTagsInput(initTags);
      setBlockingTaskIds(initBlockers);
      setParentId(initParent);
      setBaselineSnapshot(
        buildSnapshot({
          projectId: initProjectId,
          title: initTitle,
          description: initDesc,
          type: initType,
          priority: initPriority,
          status: initStatus,
          assigneeId: initAssignee,
          startDate: initStart,
          durationDaysStr: initDurStr,
          dueDate: initDue,
          progress: initProg,
          tagsInput: initTags,
          blockingTaskIds: initBlockers,
          parentId: initParent,
          isOfficialDeadline: initOfficial,
          officeId: initOfficeId,
          officeContactId: initOfficeContactId,
        })
      );
    } else {
      const initProjectId = defaultProjectId || (projects[0]?.id ?? '');
      const initProject = projects.find((p) => p.id === initProjectId) || null;
      const initType = currentTypes[0]?.id || 'rysunek';
      const initAssignee = users[0]?.id || '';
      const sDate = defaultDate || resolveProjectDefaultStartDate(initProject);
      const initParent = defaultParentId || '';

      setProjectId(initProjectId);
      setTitle('');
      setDescription('');
      setType(initType);
      setPriority('normal'); // Default Normalny
      setStatus(defaultStatusId);
      setAssigneeId(initAssignee);
      setStartDate(sDate);
      setDurationDaysStr('');
      setDueDate('');
      setIsOfficialDeadline(false);
      setOfficeId('');
      setOfficeContactId('');
      setProgress(0);
      setTagsInput('');
      setBlockingTaskIds([]);
      setParentId(initParent);
      setBaselineSnapshot(
        buildSnapshot({
          projectId: initProjectId,
          title: '',
          description: '',
          type: initType,
          priority: 'normal',
          status: defaultStatusId,
          assigneeId: initAssignee,
          startDate: sDate,
          durationDaysStr: '',
          dueDate: '',
          progress: 0,
          tagsInput: '',
          blockingTaskIds: [],
          parentId: initParent,
          isOfficialDeadline: false,
          officeId: '',
          officeContactId: '',
        })
      );
    }
  }, [isOpen, initialTask, defaultProjectId, defaultDate, defaultParentId, projects, users, defaultStatusId]);

  const parseDurationInput = (raw: string): number | null => {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const num = Number(trimmed);
    if (!Number.isFinite(num) || !Number.isInteger(num) || num < 0 || num > 3650) {
      return null;
    }
    return num;
  };

  // When start date changes, recompute due date from duration (or duration from due date)
  const handleStartDateChange = (newStart: string) => {
    startDateTouchedRef.current = true;
    setStartDate(newStart);
    const parsedDur = parseDurationInput(durationDaysStr);
    if (parsedDur !== null && newStart) {
      setDueDate(calculateDueDate(newStart, parsedDur));
    } else if (dueDate && newStart && dueDate >= newStart) {
      setDurationDaysStr(String(calculateDays(newStart, dueDate)));
    }
  };

  // When duration in days changes, recompute due date (0 = same day)
  const handleDurationDaysChange = (raw: string) => {
    setDurationDaysStr(raw);
    const trimmed = raw.trim();
    if (!trimmed) {
      setDueDate('');
      return;
    }
    const parsed = parseDurationInput(trimmed);
    if (parsed !== null && startDate) {
      setDueDate(calculateDueDate(startDate, parsed));
    }
  };

  // When due date is manually changed, update duration in days (0 = same day)
  const handleDueDateChange = (newEnd: string) => {
    setDueDate(newEnd);
    if (!newEnd) {
      setDurationDaysStr('');
      return;
    }
    if (startDate) {
      setDurationDaysStr(String(calculateDays(startDate, newEnd)));
    }
  };

  const handleProjectChange = (nextProjectId: string) => {
    setProjectId(nextProjectId);
    if (!initialTask && !defaultDate && !startDateTouchedRef.current) {
      const nextProj = projects.find((p) => p.id === nextProjectId) || null;
      const nextStart = resolveProjectDefaultStartDate(nextProj);
      setStartDate(nextStart);
      const parsedDur = parseDurationInput(durationDaysStr);
      if (parsedDur !== null) {
        setDueDate(calculateDueDate(nextStart, parsedDur));
      } else if (dueDate && dueDate >= nextStart) {
        setDurationDaysStr(String(calculateDays(nextStart, dueDate)));
      }
    }
  };

  const toggleBlockingTask = (taskId: string) => {
    let nextBlocking: string[];
    if (blockingTaskIds.includes(taskId)) {
      nextBlocking = blockingTaskIds.filter((id) => id !== taskId);
    } else {
      nextBlocking = [...blockingTaskIds, taskId];
    }
    setBlockingTaskIds(nextBlocking);

    // Zgodnie z wymaganiem: jeśli zadanie jest blokowane przez inne zmień status wykonania na zablokowane
    const hasUnfinished = nextBlocking.some((id) => {
      const b = allTasks.find((t) => t.id === id);
      return b && !isTaskStatusClosed(b.status, orderedStatuses);
    });
    if (hasUnfinished && !isTaskStatusClosed(status, orderedStatuses)) {
      setStatus('blocked');
    } else if (!hasUnfinished && status === 'blocked') {
      setStatus(defaultStatusId);
    }
    setStatusError(null);

    // Zgodnie z wymaganiem: przy dodawaniu zadania blokowanego przez inne dostosuj datę
    // poprzez propozycję daty w dzień zakończenia poprzedzającego zadania
    if (nextBlocking.length > 0) {
      const blockers = allTasks.filter((t) => nextBlocking.includes(t.id) && !isTaskCancelled(t));
      let maxBlockerDueDate = '';
      for (const b of blockers) {
        if (b.dueDate && (!maxBlockerDueDate || b.dueDate > maxBlockerDueDate)) {
          maxBlockerDueDate = b.dueDate;
        }
      }
      if (maxBlockerDueDate) {
        handleStartDateChange(maxBlockerDueDate);
      }
    }
  };

  if (!isOpen) return null;

  const selectableStatuses = getSelectableTaskStatuses(orderedStatuses);
  const isCancelledTask = isTaskCancelled(initialTask) || isTaskCancelled(status);

  // Other tasks in the same project available to block this task (prevent self-selection)
  const availableBlockers = allTasks.filter(
    (t) =>
      t.projectId === projectId &&
      (!initialTask || t.id !== initialTask.id) &&
      (!isTaskCancelled(t) || blockingTaskIds.includes(t.id))
  );

  // Available parent tasks
  const availableParents = allTasks.filter(
    (t) => t.projectId === projectId && (!initialTask || t.id !== initialTask.id) && !t.parentId
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!projectId) {
      setValidationError('Wybierz projekt nadrzędny.', 'projectId');
      return;
    }
    if (!title.trim()) {
      setValidationError('Tytuł zadania jest wymagany.', 'title');
      return;
    }

    if (!startDate.trim()) {
      setValidationError('Data rozpoczęcia jest wymagana.', 'startDate');
      return;
    }

    const hasDurInput = durationDaysStr.trim() !== '';
    const hasDueInput = dueDate.trim() !== '';
    if (!hasDurInput && !hasDueInput) {
      setValidationError('Podaj czas trwania (dni) albo termin końcowy zadania.', 'durationDays');
      return;
    }

    let finalDurationDays: number;
    let finalDueDate: string;
    if (hasDurInput) {
      const parsedDur = parseDurationInput(durationDaysStr);
      if (parsedDur === null) {
        setValidationError('Czas trwania musi być liczbą całkowitą od 0 do 3650 dni.', 'durationDays');
        return;
      }
      finalDurationDays = parsedDur;
      finalDueDate = hasDueInput ? dueDate.trim() : calculateDueDate(startDate, parsedDur);
    } else {
      finalDueDate = dueDate.trim();
      finalDurationDays = calculateDays(startDate, finalDueDate);
    }

    if (finalDueDate < startDate) {
      setValidationError('Termin końcowy nie może być wcześniejszy niż data rozpoczęcia.', 'dueDate');
      return;
    }

    const tags = tagsInput
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);

    // If there are blocking tasks that are NOT closed yet, status should be blocked
    let finalStatus = status;
    const hasUnfinishedBlockers = blockingTaskIds.some((id) => {
      const blocker = allTasks.find((t) => t.id === id);
      return blocker && !isTaskStatusClosed(blocker.status, orderedStatuses);
    });

    if (hasUnfinishedBlockers && !isTaskStatusClosed(finalStatus, orderedStatuses)) {
      finalStatus = 'blocked';
    }

    const isParentTask = Boolean(initialTask && hasDirectSubtasks(allTasks, initialTask.id));
    const wasClosedLeaf =
      !isParentTask && Boolean(initialTask && isTaskCompleted(initialTask, orderedStatuses));
    const isOpenNow = !isTaskStatusClosed(finalStatus, orderedStatuses);
    const nextProgress = isParentTask
      ? (initialTask?.progress ?? 0)
      : wasClosedLeaf && isOpenNow && Number(progress) === 100
        ? 99
        : Number(progress) || 0;

    const result = await submit(
      () =>
        Promise.resolve(
          onSave({
            projectId,
            title,
            description,
            type,
            priority,
            status: finalStatus,
            assigneeId: assigneeId || undefined,
            reporterId: 'usr-1',
            startDate,
            dueDate: finalDueDate,
            durationDays: finalDurationDays,
            isOfficialDeadline,
            officeId: officeId ? officeId : initialTask ? '' : undefined,
            officeContactId:
              officeId && officeContactId ? officeContactId : initialTask ? '' : undefined,
            ...(initialTask?.estimatedHours !== undefined
              ? { estimatedHours: initialTask.estimatedHours }
              : {}),
            ...(initialTask?.spentHours !== undefined
              ? { spentHours: initialTask.spentHours }
              : {}),
            progress: nextProgress,
            blockingTaskIds,
            dependencies: blockingTaskIds,
            parentId: parentId || undefined,
            tags,
          })
        ),
      { fallbackError: 'Nie udało się zapisać zadania na serwerze.' }
    );

    if (result.ok) {
      onClose();
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/40 dark:bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-4"
      {...backdropProps}
    >
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`bg-white dark:bg-slate-900 rounded-lg shadow-xl border border-slate-200 dark:border-slate-800 w-full max-w-2xl max-h-[92vh] flex flex-col overflow-hidden animate-in fade-in zoom-in-95 ${flashClassName}`}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950">
          <div>
            <h3 id={titleId} className="text-sm font-bold text-slate-900 dark:text-white">
              {initialTask ? `Edycja zadania [${initialTask.code}]` : 'Nowe Zadanie'}
            </h3>
            <p className="text-[11px] text-slate-600 dark:text-slate-300">
              Zarządzanie terminami w dniach, drzewem zależności i zadaniami blokującymi.
            </p>
          </div>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={requestClose}
            aria-label="Zamknij okno zadania"
            className="p-1 rounded text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-200/60 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="p-6 space-y-4 overflow-y-auto flex-1 text-xs">
          <FormError
            id={formErrorId}
            error={submitError}
            alertRef={alertRef}
            onDismiss={clearError}
          />

          {/* Project & Type */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor={`${baseId}-project`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">Projekt nadrzędny *</label>
              <select
                id={`${baseId}-project`}
                required
                value={projectId}
                onChange={(e) => handleProjectChange(e.target.value)}
                {...getFieldA11yProps('projectId', formErrorId)}
                className="w-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 rounded px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-sky-500"
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    [{p.key}] {getProjectDisplayName(p)}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor={`${baseId}-type`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">Typ zadania *</label>
              <select
                id={`${baseId}-type`}
                value={type}
                onChange={(e) => setType(e.target.value as TaskType)}
                className="w-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 rounded px-3 py-1.5 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-sky-500"
              >
                {taskTypes.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Title */}
          <div>
            <label htmlFor={`${baseId}-title`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">Tytuł zadania *</label>
            <input
              id={`${baseId}-title`}
              type="text"
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={FIELD_LIMITS.title}
              placeholder="np. Projekt wykonawczy konstrukcji żelbetowej lub uzgodnienia z rzeczoznawcą ds. PPOŻ"
              {...getFieldA11yProps('title', formErrorId)}
              className="w-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 rounded px-3 py-2 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-sky-500"
            />
          </div>

          {/* Description */}
          <div>
            <label htmlFor={`${baseId}-desc`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">Opis i kryteria ukończenia</label>
            <textarea
              id={`${baseId}-desc`}
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={FIELD_LIMITS.description}
              placeholder="Kryteria akceptacji lub szczegóły wykonania..."
              className="w-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 rounded px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-sky-500"
            />
          </div>

          {/* Priority & Status */}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label htmlFor={`${baseId}-priority`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Priorytet zadania (Domyślny: Normalny) *
              </label>
              <select
                id={`${baseId}-priority`}
                value={priority}
                onChange={(e) => setPriority(e.target.value as Priority)}
                className="w-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 rounded px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100 font-medium focus:outline-none focus:ring-1 focus:ring-sky-500"
              >
                <option value="critical">🔴 Krytyczny (P1 - Blokujący)</option>
                <option value="high">🟠 Wysoki (P2)</option>
                <option value="normal">🔵 Normalny (P3 - Domyślny)</option>
                <option value="low">⚪ Niski (P4)</option>
              </select>
            </div>

            <div>
              <label htmlFor={`${baseId}-status`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">Status wykonania</label>
              <select
                id={`${baseId}-status`}
                value={status}
                disabled={isCancelledTask}
                onChange={(e) => {
                  const val = e.target.value as TaskStatus;
                  if (isCancelledTask || isTaskCancelled(val)) return;
                  const hasUnfinished = blockingTaskIds.some((id) => {
                    const b = allTasks.find((t) => t.id === id);
                    return b && !isTaskStatusClosed(b.status, orderedStatuses);
                  });
                  if (hasUnfinished && val !== 'blocked' && !isTaskStatusClosed(val, orderedStatuses)) {
                    setStatusError('To zadanie ma nieukończone zadania blokujące. Status wykonania musi pozostać: "Zablokowane", dopóki poprzedzające zadania nie zostaną zakończone.');
                    setStatus('blocked');
                    return;
                  }
                  setStatusError(null);
                  setStatus(val);
                }}
                className="w-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 rounded px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-sky-500 disabled:opacity-60 disabled:cursor-not-allowed"
              >
                {selectableStatuses.map((st) => (
                  <option key={st.id} value={st.id}>
                    {st.label}
                  </option>
                ))}
                {status && !selectableStatuses.some((s) => s.id === status) && (
                  <option value={status}>{getTaskStatusMeta(status, orderedStatuses).label}</option>
                )}
              </select>
              {status === 'waiting' && (
                <p className="mt-1 text-[11px] text-purple-700 dark:text-purple-300 font-medium">
                  Czas zadania zacznie biec po przekroczeniu 1% postępu
                </p>
              )}
            </div>
          </div>

          {statusError && (
            <div role="alert" aria-live="assertive" className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200 text-xs flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-700 dark:text-rose-400 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{statusError}</span>
            </div>
          )}

          {/* DURATION IN DAYS & DATES */}
          <div className="p-3.5 bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 rounded-lg space-y-3">
            <span className="font-semibold text-slate-800 dark:text-slate-200 block text-[11px] uppercase tracking-wide">
              Harmonogram & Czas trwania w dniach
            </span>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label htmlFor={`${baseId}-start`} className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">Data rozpoczęcia</label>
                <input
                  id={`${baseId}-start`}
                  type="date"
                  required
                  value={startDate}
                  onChange={(e) => handleStartDateChange(e.target.value)}
                  {...getFieldA11yProps('startDate', formErrorId)}
                  className="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 font-mono"
                />
              </div>

              <div>
                <label htmlFor={`${baseId}-duration`} className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                  Czas trwania (dni)
                </label>
                <div className="flex items-center">
                  <input
                    id={`${baseId}-duration`}
                    data-testid="task-duration-input"
                    type="number"
                    min={0}
                    max={3650}
                    step={1}
                    placeholder="np. 0, 7"
                    value={durationDaysStr}
                    onChange={(e) => handleDurationDaysChange(e.target.value)}
                    {...getFieldA11yProps('durationDays', formErrorId)}
                    className="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 font-mono font-bold"
                  />
                  <span className="ml-2 font-mono text-slate-600 dark:text-slate-300">dni</span>
                </div>
              </div>

              <div>
                <label htmlFor={`${baseId}-due`} className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                  Termin końcowy
                </label>
                <input
                  id={`${baseId}-due`}
                  data-testid="task-due-date-input"
                  type="date"
                  value={dueDate}
                  onChange={(e) => handleDueDateChange(e.target.value)}
                  {...getFieldA11yProps('dueDate', formErrorId)}
                  className="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 font-mono"
                />
              </div>
            </div>
            <p className="text-[10px] text-slate-600 dark:text-slate-300">
              Wymagany jest czas trwania albo termin końcowy. 0 dni oznacza ten sam dzień co data rozpoczęcia.
            </p>

            {/* Official Deadline Toggle */}
            <div className="pt-2 border-t border-slate-200/80 dark:border-slate-700 flex items-center justify-between">
              <div>
                <label htmlFor={`${baseId}-official`} className="font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-1.5 cursor-pointer">
                  <input
                    id={`${baseId}-official`}
                    type="checkbox"
                    checked={isOfficialDeadline}
                    onChange={(e) => setIsOfficialDeadline(e.target.checked)}
                    className="rounded text-red-600 focus:ring-red-500 w-4 h-4 cursor-pointer"
                  />
                  <span className="text-xs text-red-900 dark:text-red-300 font-bold">Termin urzędowy (rygor prawny / administracyjny)</span>
                </label>
                <p className="text-[10px] text-slate-600 dark:text-slate-300 mt-0.5 ml-5.5">
                  Jeśli zaznaczysz tę opcję, zadanie będzie mrugać i alarmować zespół na 3 dni robocze (bez sobót i niedziel) przed upływem terminu.
                </p>
              </div>

              {isOfficialDeadline && (
                <span className="text-[10px] font-bold text-red-800 dark:text-red-200 bg-red-100 dark:bg-red-950/60 px-2 py-0.5 rounded border border-red-200 dark:border-red-800 animate-pulse">
                  Alarm 3 dni robocze
                </span>
              )}
            </div>

            {(isOfficeTaskEligible({ type, isOfficialDeadline }) || Boolean(officeId)) && (() => {
              const selectedOffice = officeId ? offices.find((o) => o.id === officeId) : undefined;
              const selectedContact = selectedOffice && officeContactId
                ? selectedOffice.contacts.find((c) => c.id === officeContactId)
                : undefined;
              const officeTelHref = getOfficeTelHref(selectedOffice?.phone);
              const officeMailHref = getOfficeMailtoHref(selectedOffice?.email);
              const contactTelHref = getOfficeTelHref(selectedContact?.phone);
              const contactMailHref = getOfficeMailtoHref(selectedContact?.email);
              const isEligibleNow = isOfficeTaskEligible({ type, isOfficialDeadline });

              return (
                <div
                  data-testid="task-modal-office-section"
                  className="pt-3 border-t border-slate-200/80 dark:border-slate-700 space-y-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-200">
                      <Landmark className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                      <span>Urząd i osoba w urzędzie</span>
                    </div>
                    {!isEligibleNow && officeId && (
                      <span className="text-[10px] text-slate-600 dark:text-slate-300">
                        Przypisanie zachowane po zmianie typu zadania
                      </span>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label htmlFor={`${baseId}-office`} className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                        Urząd
                      </label>
                      <select
                        id={`${baseId}-office`}
                        data-testid="task-office-select"
                        value={officeId}
                        onChange={(e) => {
                          const nextId = e.target.value;
                          setOfficeId(nextId);
                          if (!nextId) {
                            setOfficeContactId('');
                          } else {
                            const nextOffice = offices.find((o) => o.id === nextId);
                            if (
                              officeContactId &&
                              !nextOffice?.contacts.some((c) => c.id === officeContactId)
                            ) {
                              setOfficeContactId('');
                            }
                          }
                        }}
                        {...getFieldA11yProps('officeId', formErrorId)}
                        className="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                      >
                        <option value="">— Brak przypisanego urzędu —</option>
                        {offices.map((o) => (
                          <option key={o.id} value={o.id}>
                            {o.name}
                          </option>
                        ))}
                      </select>
                      {offices.length === 0 && (
                        <p className="text-[10px] text-slate-600 dark:text-slate-300 mt-1">
                          Listę urzędów skonfigurujesz w Ustawieniach → Zmienne & Terminy → Urzędy.
                        </p>
                      )}
                    </div>

                    <div>
                      <label htmlFor={`${baseId}-office-contact`} className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                        Osoba w urzędzie
                      </label>
                      <select
                        id={`${baseId}-office-contact`}
                        data-testid="task-office-contact-select"
                        value={officeContactId}
                        onChange={(e) => setOfficeContactId(e.target.value)}
                        disabled={!selectedOffice || selectedOffice.contacts.length === 0}
                        {...getFieldA11yProps('officeContactId', formErrorId)}
                        className="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 disabled:opacity-60"
                      >
                        <option value="">
                          {!selectedOffice
                            ? '— Najpierw wybierz urząd —'
                            : selectedOffice.contacts.length === 0
                              ? '— Brak osób w tym urzędzie —'
                              : '— Bez konkretnej osoby —'}
                        </option>
                        {(selectedOffice?.contacts || []).map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}{c.position ? ` (${c.position})` : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {selectedOffice && (selectedOffice.address || officeTelHref || officeMailHref || selectedContact) && (
                    <div className="rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/70 px-2.5 py-2 text-[11px] text-slate-700 dark:text-slate-300 space-y-1">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span className="font-semibold text-slate-900 dark:text-white">{selectedOffice.name}</span>
                        {selectedOffice.address && <span>{selectedOffice.address}</span>}
                        {officeTelHref && (
                          <a
                            href={officeTelHref}
                            className="inline-flex items-center gap-1 text-sky-700 dark:text-sky-400 hover:underline font-mono tabular-nums"
                          >
                            <Phone className="w-3 h-3 shrink-0" aria-hidden="true" />
                            {selectedOffice.phone}
                          </a>
                        )}
                        {officeMailHref && (
                          <a
                            href={officeMailHref}
                            className="inline-flex items-center gap-1 text-sky-700 dark:text-sky-400 hover:underline break-all"
                          >
                            <Mail className="w-3 h-3 shrink-0" aria-hidden="true" />
                            {selectedOffice.email}
                          </a>
                        )}
                      </div>
                      {selectedContact && (
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 border-t border-slate-100 dark:border-slate-800">
                          <span className="font-semibold text-slate-900 dark:text-white">
                            {selectedContact.name}
                            {selectedContact.position ? (
                              <span className="font-normal text-slate-600 dark:text-slate-300"> · {selectedContact.position}</span>
                            ) : null}
                          </span>
                          {contactTelHref && (
                            <a
                              href={contactTelHref}
                              className="inline-flex items-center gap-1 text-sky-700 dark:text-sky-400 hover:underline font-mono tabular-nums"
                            >
                              <Phone className="w-3 h-3 shrink-0" aria-hidden="true" />
                              {selectedContact.phone}
                            </a>
                          )}
                          {contactMailHref && (
                            <a
                              href={contactMailHref}
                              className="inline-flex items-center gap-1 text-sky-700 dark:text-sky-400 hover:underline break-all"
                            >
                              <Mail className="w-3 h-3 shrink-0" aria-hidden="true" />
                              {selectedContact.email}
                            </a>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })()}
          </div>

          {/* BLOCKING TASKS SELECTOR (ZADANIA BLOKUJĄCE) */}
          <div className="p-3.5 bg-amber-50/50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/70 rounded-lg space-y-2" role="group" aria-labelledby={`${baseId}-blockers-label`}>
            <div className="flex items-center justify-between">
              <span id={`${baseId}-blockers-label`} className="font-semibold text-amber-950 dark:text-amber-200 flex items-center gap-1.5">
                <Lock className="w-3.5 h-3.5 text-amber-700 dark:text-amber-400" aria-hidden="true" />
                <span>Zadania blokujące to zadanie (Wymagane do wykonania wcześniej)</span>
              </span>
              <span className="text-[10px] text-amber-800 dark:text-amber-300 font-semibold">
                {blockingTaskIds.length} wybranych
              </span>
            </div>

            <p className="text-[11px] text-amber-900 dark:text-amber-200/90 leading-relaxed">
              Zadanie otrzyma status <strong>Zablokowane</strong> i jego realizacja będzie możliwa dopiero po ukończeniu poniżej zaznaczonych zadań. Czas tego zadania zostanie przesunięty na moment ukończenia poprzednika.
            </p>

            <ScrollRegion
              label="Lista zadań blokujących"
              className="max-h-36 overflow-y-auto space-y-1 bg-white dark:bg-slate-900 p-2 border border-amber-200 dark:border-amber-800/60 rounded"
            >
              {availableBlockers.length === 0 ? (
                <div className="text-[11px] text-slate-600 dark:text-slate-300 py-1 italic">
                  Brak innych zadań w tym projekcie do ustawienia jako blokujące.
                </div>
              ) : (
                availableBlockers.map((bTask) => {
                  const isChecked = blockingTaskIds.includes(bTask.id);
                  const isDone = isTaskCompleted(bTask, orderedStatuses);
                  const statusLabel = getTaskStatusMeta(bTask.status, orderedStatuses).label;

                  return (
                    <label
                      key={bTask.id}
                      className={`flex items-center justify-between p-1.5 rounded cursor-pointer transition-colors ${
                        isChecked
                          ? 'bg-amber-100/70 dark:bg-amber-900/40 text-amber-950 dark:text-amber-200'
                          : 'hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200'
                      }`}
                    >
                      <div className="flex items-center gap-2 truncate pr-2">
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={() => toggleBlockingTask(bTask.id)}
                          className="rounded text-amber-600 focus:ring-0 shrink-0"
                        />
                        <span className="font-mono text-[11px] font-bold text-slate-600 dark:text-slate-400 shrink-0">
                          {bTask.code}
                        </span>
                        <span className="truncate">{bTask.title}</span>
                      </div>

                      <span
                        className={`text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded shrink-0 ${
                          isDone
                            ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300'
                            : 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        {isDone ? `${statusLabel} ✓` : statusLabel}
                      </span>
                    </label>
                  );
                })
              )}
            </ScrollRegion>
          </div>

          {/* PARENT TASK / DRZEWO ZALEŻNOŚCI */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor={`${baseId}-parent`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1 flex items-center gap-1">
                <GitMerge className="w-3.5 h-3.5 text-slate-600 dark:text-slate-400" aria-hidden="true" />
                <span>Zadanie nadrzędne (Drzewo zależności)</span>
              </label>
              <select
                id={`${baseId}-parent`}
                value={parentId}
                onChange={(e) => setParentId(e.target.value)}
                className="w-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 rounded px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-sky-500"
              >
                <option value="">Brak (Zadanie głównego poziomu)</option>
                {availableParents.map((pTask) => (
                  <option key={pTask.id} value={pTask.id}>
                    [{pTask.code}] {pTask.title}
                  </option>
                ))}
              </select>
              <span className="text-[10px] text-slate-600 dark:text-slate-300 mt-1 block">
                Ukończenie wszystkich podzadań automatycznie zakończy zadanie nadrzędne.
              </span>
            </div>

            <div>
              <label htmlFor={`${baseId}-assignee`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">Osoba przypisana</label>
              <select
                id={`${baseId}-assignee`}
                value={assigneeId}
                onChange={(e) => setAssigneeId(e.target.value)}
                className="w-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 rounded px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-sky-500"
              >
                <option value="">Brak przypisania</option>
                {users.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name} ({u.role})
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Tags */}
          <div>
            <label htmlFor={`${baseId}-tags`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">Etykiety / Tagi (oddzielone przecinkami)</label>
            <input
              id={`${baseId}-tags`}
              type="text"
              value={tagsInput}
              onChange={(e) => setTagsInput(e.target.value)}
              placeholder="np. Architektura, Konstrukcja, PPOŻ, Pilne"
              className="w-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 rounded px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-sky-500"
            />
          </div>

          {/* Footer buttons */}
          <div className="flex items-center justify-end gap-2 pt-4 border-t border-slate-200 dark:border-slate-800">
            <button
              ref={cancelButtonRef}
              type="button"
              disabled={isSubmitting}
              onClick={requestClose}
              className="px-4 py-2 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 rounded transition-colors"
            >
              Anuluj
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="px-4 py-2 text-xs font-medium bg-slate-900 dark:bg-sky-700 hover:bg-slate-800 dark:hover:bg-sky-600 disabled:opacity-50 text-white rounded transition-colors"
            >
              {isSubmitting
                ? 'Zapisywanie...'
                : initialTask
                  ? 'Zapisz zmiany'
                  : 'Utwórz zadanie'}
            </button>
          </div>
        </form>
      </div>
      <DiscardChangesModal
        isOpen={isDiscardModalOpen}
        onCancel={cancelDiscard}
        onConfirm={confirmDiscard}
      />
    </div>
  );
};
