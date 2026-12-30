import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Clock,
  Edit3,
  FileText,
  Mail,
  Phone,
  PhoneIncoming,
  PhoneOutgoing,
  Plus,
  Trash2,
  User as UserIcon,
} from 'lucide-react';
import type { Task, TaskEvent, TaskEventKind } from '../types';
import { useFormSubmit, type FormSubmitResult } from '../hooks/useFormSubmit';
import { FormError } from './FormError';
import { getTodayIso } from '../utils/today';
import { useFocusTrap } from '../utils/useFocusTrap';
import {
  calculateEventDueDate,
  calculateEventRawDueDate,
  getEventDateLabel,
  getEventDeadlineStatus,
  getTaskEventKindLabel,
  MAX_TASK_EVENTS,
  sanitizeEmailForHref,
  sanitizePhoneForHref,
  sortTaskEventsNewestFirst,
  supportsEventDeadline,
  TASK_EVENT_KINDS,
  TASK_EVENT_LIMITS,
  TASK_EVENT_REPLY_DAYS_MAX,
  TASK_EVENT_REPLY_DAYS_MIN,
  validateTaskEventInput,
  type TaskEventInput,
} from '../utils/taskEvents';

interface TaskEventsSectionProps {
  task: Task;
  canEdit: boolean;
  onAddEvent?: (
    taskId: string,
    input: TaskEventInput
  ) => Promise<FormSubmitResult<TaskEvent>>;
  onUpdateEvent?: (
    taskId: string,
    eventId: string,
    input: TaskEventInput
  ) => Promise<FormSubmitResult<TaskEvent>>;
  onDeleteEvent?: (
    taskId: string,
    eventId: string
  ) => Promise<FormSubmitResult<{ removedEventId: string }>>;
  onSetTaskPriorityCritical?: (taskId: string) => Promise<FormSubmitResult<Task>>;
}

interface EventFormDraft {
  kind: TaskEventKind;
  date: string;
  dueDate: string;
  replyDays: string;
  title: string;
  officer: string;
  phone: string;
  email: string;
  description: string;
}

const createEmptyDraft = (): EventFormDraft => ({
  kind: 'pismo',
  date: getTodayIso(),
  dueDate: '',
  replyDays: '',
  title: '',
  officer: '',
  phone: '',
  email: '',
  description: '',
});

const getKindBadgeClass = (kind: TaskEventKind): string => {
  switch (kind) {
    case 'pismo':
      return 'bg-orange-100 text-orange-900 border-orange-300 dark:bg-orange-950/70 dark:text-orange-200 dark:border-orange-700';
    case 'uzupelnienie':
      return 'bg-amber-100 text-amber-900 border-amber-300 dark:bg-amber-950/70 dark:text-amber-200 dark:border-amber-700';
    case 'email':
      return 'bg-emerald-100 text-emerald-900 border-emerald-300 dark:bg-emerald-950/70 dark:text-emerald-200 dark:border-emerald-700';
    case 'telefon_przychodzacy':
      return 'bg-sky-100 text-sky-900 border-sky-300 dark:bg-sky-950/70 dark:text-sky-200 dark:border-sky-700';
    case 'telefon_wychodzacy':
      return 'bg-indigo-100 text-indigo-900 border-indigo-300 dark:bg-indigo-950/70 dark:text-indigo-200 dark:border-indigo-700';
    default:
      return 'bg-slate-100 text-slate-800 border-slate-300 dark:bg-slate-800 dark:text-slate-200 dark:border-slate-600';
  }
};

export const renderTaskEventKindIcon = (
  kind: TaskEventKind | string | undefined,
  className = 'w-3.5 h-3.5 shrink-0'
): React.ReactNode => {
  if (kind === 'telefon_przychodzacy') {
    return <PhoneIncoming className={className} aria-hidden="true" />;
  }
  if (kind === 'telefon_wychodzacy') {
    return <PhoneOutgoing className={className} aria-hidden="true" />;
  }
  if (kind === 'email') {
    return <Mail className={className} aria-hidden="true" />;
  }
  return <FileText className={className} aria-hidden="true" />;
};

export const TaskEventsSection: React.FC<TaskEventsSectionProps> = ({
  task,
  canEdit,
  onAddEvent,
  onUpdateEvent,
  onDeleteEvent,
  onSetTaskPriorityCritical,
}) => {
  const baseId = useId();
  const [formMode, setFormMode] = useState<'closed' | 'create' | 'edit'>('closed');
  const [editingEventId, setEditingEventId] = useState<string | null>(null);
  const [draft, setDraft] = useState<EventFormDraft>(createEmptyDraft);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [isPriorityPromptOpen, setIsPriorityPromptOpen] = useState(false);

  const eventSubmit = useFormSubmit<TaskEvent>();
  const deleteSubmit = useFormSubmit<{ removedEventId: string }>();
  const prioritySubmit = useFormSubmit<Task>();

  const priorityDialogRef = useRef<HTMLDivElement>(null);
  const priorityDeclineRef = useRef<HTMLButtonElement>(null);
  const priorityTitleId = `${baseId}-priority-dialog-title`;
  const priorityDescId = `${baseId}-priority-dialog-desc`;
  const priorityErrorId = `${baseId}-priority-dialog-error`;

  const closePriorityPrompt = () => {
    if (prioritySubmit.isSubmitting) return;
    setIsPriorityPromptOpen(false);
    prioritySubmit.clearError();
  };

  useFocusTrap({
    isOpen: isPriorityPromptOpen,
    onClose: closePriorityPrompt,
    containerRef: priorityDialogRef,
    initialFocusRef: priorityDeclineRef,
  });

  const sortedEvents = useMemo(
    () => sortTaskEventsNewestFirst(task.events),
    [task.events]
  );

  const todayIso = getTodayIso();

  useEffect(() => {
    setFormMode('closed');
    setEditingEventId(null);
    setConfirmDeleteId(null);
    setIsPriorityPromptOpen(false);
    setDraft(createEmptyDraft());
    eventSubmit.clearError();
    deleteSubmit.clearError();
    prioritySubmit.clearError();
  }, [task.id]);

  const canMutate = Boolean(canEdit && onAddEvent && onUpdateEvent && onDeleteEvent);
  const isLimitReached = sortedEvents.length >= MAX_TASK_EVENTS;
  const deadlineSupported = supportsEventDeadline(draft.kind);

  const computedDeadlinePreview = useMemo(() => {
    if (!deadlineSupported) return null;
    const rawDays = draft.replyDays.trim();
    if (!rawDays || !/^\d+$/.test(rawDays)) return null;
    const parsedDays = Number(rawDays);
    if (
      !Number.isInteger(parsedDays) ||
      parsedDays < TASK_EVENT_REPLY_DAYS_MIN ||
      parsedDays > TASK_EVENT_REPLY_DAYS_MAX
    ) {
      return null;
    }
    const rawDue = calculateEventRawDueDate(draft.date, parsedDays);
    const dueDate = calculateEventDueDate(draft.date, parsedDays);
    if (!dueDate || !rawDue) return null;
    return {
      rawDue,
      dueDate,
      wasShifted: rawDue !== dueDate,
      days: parsedDays,
    };
  }, [deadlineSupported, draft.date, draft.replyDays]);

  const openCreateForm = () => {
    setConfirmDeleteId(null);
    deleteSubmit.clearError();
    eventSubmit.clearError();
    setEditingEventId(null);
    setDraft(createEmptyDraft());
    setFormMode('create');
  };

  const openEditForm = (ev: TaskEvent) => {
    setConfirmDeleteId(null);
    deleteSubmit.clearError();
    eventSubmit.clearError();
    setEditingEventId(ev.id);
    setDraft({
      kind: ev.kind,
      date: ev.date || getTodayIso(),
      dueDate: ev.dueDate || '',
      replyDays: ev.replyDays !== undefined ? String(ev.replyDays) : '',
      title: ev.title || '',
      officer: ev.officer || '',
      phone: ev.phone || '',
      email: ev.email || '',
      description: ev.description || '',
    });
    setFormMode('edit');
  };

  const closeForm = () => {
    setFormMode('closed');
    setEditingEventId(null);
    eventSubmit.clearError();
  };

  const handleKindChange = (nextKind: TaskEventKind) => {
    setDraft((prev) => {
      if (!supportsEventDeadline(nextKind)) {
        return { ...prev, kind: nextKind, dueDate: '', replyDays: '' };
      }
      return { ...prev, kind: nextKind };
    });
  };

  const handleDateChange = (nextDate: string) => {
    setDraft((prev) => {
      if (supportsEventDeadline(prev.kind) && prev.replyDays.trim() && /^\d+$/.test(prev.replyDays.trim())) {
        const parsedDays = Number(prev.replyDays.trim());
        const recalculated = calculateEventDueDate(nextDate, parsedDays);
        return {
          ...prev,
          date: nextDate,
          dueDate: recalculated || '',
        };
      }
      return { ...prev, date: nextDate };
    });
  };

  const handleReplyDaysChange = (nextReplyDays: string) => {
    setDraft((prev) => {
      const trimmed = nextReplyDays.trim();
      if (!trimmed) {
        return { ...prev, replyDays: '', dueDate: '' };
      }
      if (/^\d+$/.test(trimmed)) {
        const parsedDays = Number(trimmed);
        const computed = calculateEventDueDate(prev.date, parsedDays);
        return {
          ...prev,
          replyDays: nextReplyDays,
          dueDate: computed || '',
        };
      }
      return { ...prev, replyDays: nextReplyDays, dueDate: '' };
    });
  };

  const handleDueDateChange = (nextDueDate: string) => {
    setDraft((prev) => ({
      ...prev,
      dueDate: nextDueDate,
      replyDays: '',
    }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canMutate) return;

    const isCreate = formMode === 'create';
    const rawPayload: Record<string, unknown> = {
      kind: draft.kind,
      date: draft.date,
      title: draft.title,
      officer: draft.officer,
      phone: draft.phone,
      email: draft.email,
      description: draft.description,
    };
    if (supportsEventDeadline(draft.kind)) {
      if (draft.replyDays.trim() !== '') {
        rawPayload.replyDays = draft.replyDays.trim();
      } else if (draft.dueDate.trim() !== '') {
        rawPayload.dueDate = draft.dueDate.trim();
      }
    }

    const validation = validateTaskEventInput(rawPayload);
    const res = await eventSubmit.submit(
      async () => {
        if (!validation.ok || !validation.value) {
          return {
            ok: false,
            error: validation.error || 'Sprawdź poprawność pól wydarzenia.',
            field: validation.field,
          };
        }
        if (formMode === 'edit' && editingEventId && onUpdateEvent) {
          return onUpdateEvent(task.id, editingEventId, validation.value);
        }
        if (onAddEvent) {
          return onAddEvent(task.id, validation.value);
        }
        return { ok: false, error: 'Brak obsługi zapisu wydarzeń.' };
      },
      { fallbackError: 'Nie udało się zapisać wydarzenia na serwerze.' }
    );

    if (res.ok) {
      const shouldAskPriority =
        isCreate &&
        validation.value?.kind === 'uzupelnienie' &&
        task.priority !== 'critical' &&
        Boolean(onSetTaskPriorityCritical);

      setFormMode('closed');
      setEditingEventId(null);
      setDraft(createEmptyDraft());

      if (shouldAskPriority) {
        prioritySubmit.clearError();
        setIsPriorityPromptOpen(true);
      }
    }
  };

  const handleConfirmCriticalPriority = async () => {
    if (!onSetTaskPriorityCritical) return;
    const res = await prioritySubmit.submit(
      () => onSetTaskPriorityCritical(task.id),
      { fallbackError: 'Nie udało się zmienić priorytetu zadania na krytyczny.' }
    );
    if (res.ok) {
      setIsPriorityPromptOpen(false);
    }
  };

  const handleConfirmDelete = async (eventId: string) => {
    if (!onDeleteEvent) return;
    const res = await deleteSubmit.submit(
      () => onDeleteEvent(task.id, eventId),
      { fallbackError: 'Nie udało się usunąć wydarzenia na serwerze.' }
    );
    if (res.ok) {
      setConfirmDeleteId(null);
      if (editingEventId === eventId) {
        closeForm();
      }
    }
  };

  const formErrorId = `${baseId}-event-form-error`;
  const deleteErrorId = `${baseId}-event-delete-error`;
  const dateFieldLabel = getEventDateLabel(draft.kind);

  return (
    <section
      data-testid="task-events-section"
      aria-labelledby={`${baseId}-events-heading`}
      className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3
          id={`${baseId}-events-heading`}
          className="font-semibold text-slate-700 dark:text-slate-300 uppercase tracking-wider flex items-center gap-1.5"
        >
          <FileText className="w-4 h-4 text-orange-700 dark:text-orange-400" aria-hidden="true" />
          <span>Wydarzenia ({sortedEvents.length})</span>
        </h3>

        {canMutate && formMode === 'closed' && (
          <button
            type="button"
            data-testid="task-event-add-button"
            disabled={isLimitReached}
            title={
              isLimitReached
                ? `Osiągnięto limit ${MAX_TASK_EVENTS} wydarzeń dla tego zadania.`
                : undefined
            }
            onClick={openCreateForm}
            className="inline-flex items-center gap-1 rounded border border-orange-300 dark:border-orange-700 bg-orange-50 dark:bg-orange-950/60 hover:bg-orange-100 dark:hover:bg-orange-900/60 text-orange-900 dark:text-orange-200 px-2.5 py-1 text-[11px] font-semibold disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Dodaj wydarzenie</span>
          </button>
        )}
      </div>

      {formMode !== 'closed' && canMutate && (
        <form
          data-testid="task-event-form"
          onSubmit={handleSubmit}
          noValidate
          className="bg-orange-50/50 dark:bg-slate-800/70 border border-orange-200 dark:border-slate-700 rounded-lg p-3.5 space-y-3"
        >
          <div className="flex items-center justify-between">
            <span className="font-semibold text-slate-900 dark:text-slate-100 text-xs">
              {formMode === 'edit' ? 'Edytuj wydarzenie' : 'Nowe wydarzenie'}
            </span>
          </div>

          <FormError
            id={formErrorId}
            error={eventSubmit.submitError}
            alertRef={eventSubmit.alertRef}
            onDismiss={eventSubmit.clearError}
          />

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label
                htmlFor={`${baseId}-event-kind`}
                className="block text-[11px] font-semibold text-slate-700 dark:text-slate-200 mb-1"
              >
                Rodzaj *
              </label>
              <select
                id={`${baseId}-event-kind`}
                data-testid="task-event-kind-input"
                value={draft.kind}
                onChange={(e) => handleKindChange(e.target.value as TaskEventKind)}
                {...eventSubmit.getFieldA11yProps('kind', formErrorId)}
                disabled={eventSubmit.isSubmitting}
                className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-orange-500"
              >
                {TASK_EVENT_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {getTaskEventKindLabel(k)}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor={`${baseId}-event-date`}
                className="block text-[11px] font-semibold text-slate-700 dark:text-slate-200 mb-1"
              >
                {dateFieldLabel} *
              </label>
              <input
                id={`${baseId}-event-date`}
                data-testid="task-event-date-input"
                type="date"
                value={draft.date}
                onChange={(e) => handleDateChange(e.target.value)}
                {...eventSubmit.getFieldA11yProps('date', formErrorId)}
                disabled={eventSubmit.isSubmitting}
                className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 rounded px-2.5 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-orange-500"
              />
            </div>

            {deadlineSupported && (
              <>
                <div>
                  <label
                    htmlFor={`${baseId}-event-reply-days`}
                    className="block text-[11px] font-semibold text-slate-700 dark:text-slate-200 mb-1"
                  >
                    Liczba dni na uzupełnienie
                  </label>
                  <input
                    id={`${baseId}-event-reply-days`}
                    data-testid="task-event-reply-days-input"
                    type="number"
                    min={TASK_EVENT_REPLY_DAYS_MIN}
                    max={TASK_EVENT_REPLY_DAYS_MAX}
                    step={1}
                    inputMode="numeric"
                    placeholder="np. 14"
                    value={draft.replyDays}
                    onChange={(e) => handleReplyDaysChange(e.target.value)}
                    {...eventSubmit.getFieldA11yProps('replyDays', formErrorId)}
                    disabled={eventSubmit.isSubmitting}
                    className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 rounded px-2.5 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-orange-500"
                  />
                </div>

                <div>
                  <label
                    htmlFor={`${baseId}-event-due-date`}
                    className="block text-[11px] font-semibold text-slate-700 dark:text-slate-200 mb-1"
                  >
                    Uzupełnić do
                  </label>
                  <input
                    id={`${baseId}-event-due-date`}
                    data-testid="task-event-due-date-input"
                    type="date"
                    min={draft.date || undefined}
                    value={draft.dueDate}
                    onChange={(e) => handleDueDateChange(e.target.value)}
                    {...eventSubmit.getFieldA11yProps('dueDate', formErrorId)}
                    disabled={eventSubmit.isSubmitting}
                    className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 rounded px-2.5 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-orange-500"
                  />
                </div>

                {computedDeadlinePreview && (
                  <p
                    data-testid="task-event-due-date-preview"
                    className="sm:col-span-2 text-[11px] text-amber-950 dark:text-amber-200 bg-amber-100/80 dark:bg-amber-950/50 border border-amber-300 dark:border-amber-700 rounded px-2.5 py-1.5 flex items-center gap-1.5"
                  >
                    <Clock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      Wyliczony termin:{' '}
                      <strong className="font-mono tabular-nums">
                        {computedDeadlinePreview.dueDate}
                      </strong>
                      {computedDeadlinePreview.wasShifted
                        ? ` (przesunięto z ${computedDeadlinePreview.rawDue} na najbliższy dzień roboczy)`
                        : ''}
                    </span>
                  </p>
                )}
              </>
            )}

            <div className="sm:col-span-2">
              <label
                htmlFor={`${baseId}-event-title`}
                className="block text-[11px] font-semibold text-slate-700 dark:text-slate-200 mb-1"
              >
                Tytuł *
              </label>
              <input
                id={`${baseId}-event-title`}
                data-testid="task-event-title-input"
                type="text"
                maxLength={TASK_EVENT_LIMITS.title}
                value={draft.title}
                onChange={(e) => setDraft((prev) => ({ ...prev, title: e.target.value }))}
                {...eventSubmit.getFieldA11yProps('title', formErrorId)}
                disabled={eventSubmit.isSubmitting}
                placeholder="np. Pismo z urzędu – wezwanie do uzupełnienia"
                className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-orange-500"
              />
            </div>

            <div className="sm:col-span-2">
              <label
                htmlFor={`${baseId}-event-officer`}
                className="block text-[11px] font-semibold text-slate-700 dark:text-slate-200 mb-1"
              >
                Prowadzący
              </label>
              <input
                id={`${baseId}-event-officer`}
                data-testid="task-event-officer-input"
                type="text"
                maxLength={TASK_EVENT_LIMITS.officer}
                value={draft.officer}
                onChange={(e) => setDraft((prev) => ({ ...prev, officer: e.target.value }))}
                {...eventSubmit.getFieldA11yProps('officer', formErrorId)}
                disabled={eventSubmit.isSubmitting}
                placeholder="Imię i nazwisko osoby prowadzącej"
                className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-orange-500"
              />
            </div>

            <div>
              <label
                htmlFor={`${baseId}-event-phone`}
                className="block text-[11px] font-semibold text-slate-700 dark:text-slate-200 mb-1"
              >
                Telefon
              </label>
              <input
                id={`${baseId}-event-phone`}
                data-testid="task-event-phone-input"
                type="tel"
                maxLength={TASK_EVENT_LIMITS.phone}
                value={draft.phone}
                onChange={(e) => setDraft((prev) => ({ ...prev, phone: e.target.value }))}
                {...eventSubmit.getFieldA11yProps('phone', formErrorId)}
                disabled={eventSubmit.isSubmitting}
                placeholder="+48 500 100 200"
                className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-orange-500"
              />
            </div>

            <div>
              <label
                htmlFor={`${baseId}-event-email`}
                className="block text-[11px] font-semibold text-slate-700 dark:text-slate-200 mb-1"
              >
                E-mail
              </label>
              <input
                id={`${baseId}-event-email`}
                data-testid="task-event-email-input"
                type="email"
                maxLength={TASK_EVENT_LIMITS.email}
                value={draft.email}
                onChange={(e) => setDraft((prev) => ({ ...prev, email: e.target.value }))}
                {...eventSubmit.getFieldA11yProps('email', formErrorId)}
                disabled={eventSubmit.isSubmitting}
                placeholder="kontakt@urzad.pl"
                className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-orange-500"
              />
            </div>

            <div className="sm:col-span-2">
              <label
                htmlFor={`${baseId}-event-description`}
                className="block text-[11px] font-semibold text-slate-700 dark:text-slate-200 mb-1"
              >
                Opis
              </label>
              <textarea
                id={`${baseId}-event-description`}
                data-testid="task-event-description-input"
                rows={2}
                maxLength={TASK_EVENT_LIMITS.description}
                value={draft.description}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, description: e.target.value }))
                }
                {...eventSubmit.getFieldA11yProps('description', formErrorId)}
                disabled={eventSubmit.isSubmitting}
                placeholder="Dodatkowe informacje o wydarzeniu..."
                className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-orange-500"
              />
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={closeForm}
              disabled={eventSubmit.isSubmitting}
              className="px-3 py-1.5 rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 text-xs font-medium transition-colors"
            >
              Anuluj
            </button>
            <button
              type="submit"
              data-testid="task-event-save-button"
              disabled={eventSubmit.isSubmitting}
              className="px-3 py-1.5 rounded bg-orange-700 hover:bg-orange-800 text-white text-xs font-semibold disabled:opacity-60 transition-colors"
            >
              {eventSubmit.isSubmitting
                ? 'Zapisywanie...'
                : formMode === 'edit'
                  ? 'Zapisz zmiany'
                  : 'Dodaj wydarzenie'}
            </button>
          </div>
        </form>
      )}

      {deleteSubmit.submitError && (
        <FormError
          id={deleteErrorId}
          error={deleteSubmit.submitError}
          alertRef={deleteSubmit.alertRef}
          onDismiss={deleteSubmit.clearError}
        />
      )}

      {sortedEvents.length === 0 ? (
        <p className="text-slate-600 dark:text-slate-400 italic py-1">
          Brak zapisanych wydarzeń dla tego zadania.
        </p>
      ) : (
        <ul data-testid="task-events-list" className="space-y-2">
          {sortedEvents.map((ev) => {
            const safePhoneHref = sanitizePhoneForHref(ev.phone);
            const safeEmailHref = sanitizeEmailForHref(ev.email);
            const isConfirmingDelete = confirmDeleteId === ev.id;
            const deadlineStatus = ev.dueDate
              ? getEventDeadlineStatus(ev.dueDate, todayIso)
              : null;

            return (
              <li
                key={ev.id}
                data-testid="task-event-item"
                className="bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-md p-3 space-y-1.5"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
                    <span
                      className={`inline-flex items-center gap-1 text-[11px] font-semibold px-1.5 py-0.5 rounded border shrink-0 ${getKindBadgeClass(ev.kind)}`}
                    >
                      {renderTaskEventKindIcon(ev.kind, 'w-3 h-3 shrink-0')}
                      <span>{getTaskEventKindLabel(ev.kind)}</span>
                    </span>
                    <span className="font-mono tabular-nums text-[11px] font-semibold text-slate-700 dark:text-slate-300 shrink-0">
                      {ev.date}
                    </span>
                    <span className="font-semibold text-slate-900 dark:text-slate-100 break-words">
                      {ev.title}
                    </span>
                  </div>

                  {canMutate && !isConfirmingDelete && (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        data-testid={`task-event-edit-${ev.id}`}
                        onClick={() => openEditForm(ev)}
                        aria-label={`Edytuj wydarzenie ${ev.title}`}
                        className="p-1 rounded text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors"
                      >
                        <Edit3 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        data-testid={`task-event-delete-${ev.id}`}
                        onClick={() => {
                          deleteSubmit.clearError();
                          setConfirmDeleteId(ev.id);
                        }}
                        aria-label={`Usuń wydarzenie ${ev.title}`}
                        className="p-1 rounded text-rose-700 dark:text-rose-400 hover:bg-rose-100 dark:hover:bg-rose-950/60 transition-colors"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  )}
                </div>

                {ev.dueDate && deadlineStatus && (
                  <div
                    data-testid="task-event-deadline-info"
                    className={`inline-flex flex-wrap items-center gap-1.5 text-[11px] font-semibold px-2 py-0.5 rounded border ${
                      deadlineStatus.isOverdue
                        ? 'bg-rose-100 text-rose-900 border-rose-300 dark:bg-rose-950/60 dark:text-rose-200 dark:border-rose-700'
                        : 'bg-amber-100 text-amber-950 border-amber-300 dark:bg-amber-950/60 dark:text-amber-200 dark:border-amber-700'
                    }`}
                  >
                    {deadlineStatus.isOverdue ? (
                      <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" />
                    ) : (
                      <Clock className="w-3 h-3 shrink-0" aria-hidden="true" />
                    )}
                    <span>
                      Uzupełnić do:{' '}
                      <span className="font-mono tabular-nums">{ev.dueDate}</span>
                      {ev.replyDays ? ` (${ev.replyDays} dni)` : ''}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{deadlineStatus.label}</span>
                  </div>
                )}

                {ev.description && (
                  <p className="text-slate-700 dark:text-slate-300 leading-relaxed whitespace-pre-line">
                    {ev.description}
                  </p>
                )}

                {(ev.officer || ev.phone || ev.email) && (
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-700 dark:text-slate-300 pt-0.5">
                    {ev.officer && (
                      <span className="inline-flex items-center gap-1">
                        <UserIcon
                          className="w-3 h-3 text-slate-600 dark:text-slate-400 shrink-0"
                          aria-hidden="true"
                        />
                        <span>Prowadzący: {ev.officer}</span>
                      </span>
                    )}
                    {ev.phone &&
                      (safePhoneHref ? (
                        <a
                          href={`tel:${safePhoneHref}`}
                          className="inline-flex items-center gap-1 text-sky-800 dark:text-sky-300 hover:underline font-medium"
                        >
                          <Phone className="w-3 h-3 shrink-0" aria-hidden="true" />
                          <span>{ev.phone}</span>
                        </a>
                      ) : (
                        <span className="inline-flex items-center gap-1">
                          <Phone className="w-3 h-3 shrink-0" aria-hidden="true" />
                          <span>{ev.phone}</span>
                        </span>
                      ))}
                    {ev.email &&
                      (safeEmailHref ? (
                        <a
                          href={`mailto:${safeEmailHref}`}
                          className="inline-flex items-center gap-1 text-sky-800 dark:text-sky-300 hover:underline font-medium break-all"
                        >
                          <Mail className="w-3 h-3 shrink-0" aria-hidden="true" />
                          <span>{ev.email}</span>
                        </a>
                      ) : (
                        <span className="inline-flex items-center gap-1 break-all">
                          <Mail className="w-3 h-3 shrink-0" aria-hidden="true" />
                          <span>{ev.email}</span>
                        </span>
                      ))}
                  </div>
                )}

                {canMutate && isConfirmingDelete && (
                  <div
                    role="group"
                    aria-label={`Potwierdzenie usunięcia wydarzenia ${ev.title}`}
                    data-testid="task-event-delete-confirm"
                    className="mt-2 pt-2 border-t border-rose-200 dark:border-rose-800/70 flex flex-wrap items-center justify-between gap-2 bg-rose-50 dark:bg-rose-950/40 rounded px-2.5 py-2"
                  >
                    <span className="text-[11px] font-semibold text-rose-900 dark:text-rose-200">
                      Usunąć to wydarzenie?
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        disabled={deleteSubmit.isSubmitting}
                        className="px-2 py-1 rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200 text-[11px] font-medium hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        Anuluj
                      </button>
                      <button
                        type="button"
                        data-testid="task-event-delete-confirm-button"
                        onClick={() => handleConfirmDelete(ev.id)}
                        disabled={deleteSubmit.isSubmitting}
                        className="px-2 py-1 rounded bg-rose-700 hover:bg-rose-800 text-white text-[11px] font-semibold disabled:opacity-60"
                      >
                        {deleteSubmit.isSubmitting ? 'Usuwanie...' : 'Tak, usuń'}
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {isPriorityPromptOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="fixed inset-0 z-[80] bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-4"
            onPointerDown={(e) => {
              e.stopPropagation();
            }}
            onClick={(e) => {
              e.stopPropagation();
              closePriorityPrompt();
            }}
          >
            <div
              ref={priorityDialogRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby={priorityTitleId}
              aria-describedby={priorityDescId}
              data-testid="task-event-priority-modal"
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-5 shadow-2xl space-y-4 text-xs"
            >
              <div className="flex items-start gap-3">
                <div className="p-2 rounded-lg bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-300 shrink-0">
                  <AlertTriangle className="w-5 h-5" aria-hidden="true" />
                </div>
                <div className="space-y-1">
                  <h3
                    id={priorityTitleId}
                    className="text-sm font-bold text-slate-900 dark:text-white"
                  >
                    Ustawić priorytet zadania na krytyczny?
                  </h3>
                  <p
                    id={priorityDescId}
                    className="text-slate-700 dark:text-slate-300 leading-relaxed"
                  >
                    Dodano nowe wydarzenie typu „Uzupełnienie” do zadania{' '}
                    <strong className="font-mono">{task.code}</strong>. Czy chcesz zmienić jego priorytet na krytyczny?
                  </p>
                </div>
              </div>

              <FormError
                id={priorityErrorId}
                error={prioritySubmit.submitError}
                alertRef={prioritySubmit.alertRef}
                onDismiss={prioritySubmit.clearError}
              />

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                <button
                  ref={priorityDeclineRef}
                  type="button"
                  data-testid="task-event-priority-decline-button"
                  onClick={closePriorityPrompt}
                  disabled={prioritySubmit.isSubmitting}
                  className="px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 font-semibold transition-colors disabled:opacity-60"
                >
                  Nie zmieniaj
                </button>
                <button
                  type="button"
                  data-testid="task-event-priority-confirm-button"
                  onClick={handleConfirmCriticalPriority}
                  disabled={prioritySubmit.isSubmitting}
                  className="px-4 py-2 rounded-lg bg-rose-700 hover:bg-rose-800 text-white font-semibold transition-colors disabled:opacity-60"
                >
                  {prioritySubmit.isSubmitting ? 'Zapisywanie...' : 'Tak, ustaw krytyczny'}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </section>
  );
};
