import React, { useEffect, useId, useMemo, useState } from 'react';
import { Edit3, Mail, Phone, Plus, Trash2, User as UserIcon } from 'lucide-react';
import type { Task, TaskEvent, TaskEventKind } from '../types';
import { useFormSubmit, type FormSubmitResult } from '../hooks/useFormSubmit';
import { FormError } from './FormError';
import { getTodayIso } from '../utils/today';
import {
  getTaskEventKindLabel,
  MAX_TASK_EVENTS,
  sanitizeEmailForHref,
  sanitizePhoneForHref,
  sortTaskEventsNewestFirst,
  TASK_EVENT_KINDS,
  TASK_EVENT_LIMITS,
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
}

interface EventFormDraft {
  kind: TaskEventKind;
  date: string;
  title: string;
  officer: string;
  phone: string;
  email: string;
  description: string;
}

const createEmptyDraft = (): EventFormDraft => ({
  kind: 'pismo',
  date: getTodayIso(),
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
    default:
      return 'bg-slate-100 text-slate-800 border-slate-300 dark:bg-slate-800 dark:text-slate-200 dark:border-slate-600';
  }
};

export const TaskEventsSection: React.FC<TaskEventsSectionProps> = ({
  task,
  canEdit,
  onAddEvent,
  onUpdateEvent,
  onDeleteEvent,
}) => {
  const baseId = useId();
  const [formMode, setFormMode] = useState<'closed' | 'create' | 'edit'>('closed');
  const [editingEventId, setEditingEventId] = useState<string | null>(null);
  const [draft, setDraft] = useState<EventFormDraft>(createEmptyDraft);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const eventSubmit = useFormSubmit<TaskEvent>();
  const deleteSubmit = useFormSubmit<{ removedEventId: string }>();

  const sortedEvents = useMemo(
    () => sortTaskEventsNewestFirst(task.events),
    [task.events]
  );

  useEffect(() => {
    setFormMode('closed');
    setEditingEventId(null);
    setConfirmDeleteId(null);
    setDraft(createEmptyDraft());
    eventSubmit.clearError();
    deleteSubmit.clearError();
  }, [task.id]);

  const canMutate = Boolean(canEdit && onAddEvent && onUpdateEvent && onDeleteEvent);
  const isLimitReached = sortedEvents.length >= MAX_TASK_EVENTS;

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

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canMutate) return;

    const validation = validateTaskEventInput(draft);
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
      setFormMode('closed');
      setEditingEventId(null);
      setDraft(createEmptyDraft());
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
          <Mail className="w-4 h-4 text-orange-700 dark:text-orange-400" aria-hidden="true" />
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

      {task.type !== 'uzgodnienia' && sortedEvents.length > 0 && (
        <p className="text-[11px] text-slate-600 dark:text-slate-400">
          Typ zadania został zmieniony, ale zapisane wydarzenia pozostają widoczne.
        </p>
      )}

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
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, kind: e.target.value as TaskEventKind }))
                }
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
                Data otrzymania *
              </label>
              <input
                id={`${baseId}-event-date`}
                data-testid="task-event-date-input"
                type="date"
                value={draft.date}
                onChange={(e) => setDraft((prev) => ({ ...prev, date: e.target.value }))}
                {...eventSubmit.getFieldA11yProps('date', formErrorId)}
                disabled={eventSubmit.isSubmitting}
                className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 rounded px-2.5 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-orange-500"
              />
            </div>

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

            return (
              <li
                key={ev.id}
                data-testid="task-event-item"
                className="bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-md p-3 space-y-1.5"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
                    <span
                      className={`text-[11px] font-semibold px-1.5 py-0.5 rounded border shrink-0 ${getKindBadgeClass(ev.kind)}`}
                    >
                      {getTaskEventKindLabel(ev.kind)}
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
    </section>
  );
};
