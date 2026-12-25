import React, { useEffect, useMemo, useRef } from 'react';
import { AlertCircle, AlertTriangle, ArrowRight, CalendarClock } from 'lucide-react';
import type { Task, TaskStatusOption } from '../types';
import type { ContractorOrderScheduleNode } from '../utils/taskReschedule';
import { useFocusTrap } from '../utils/useFocusTrap';
import { useDismissOnOutsideClick } from '../hooks/useDismissOnOutsideClick';
import { useFormSubmit, type FormSubmitResult } from '../hooks/useFormSubmit';
import {
  buildGanttReschedulePreview,
  formatPolishDateRange,
  formatPolishDaysCount,
} from '../utils/ganttDrag';

interface GanttRescheduleModalProps {
  task: Task | null;
  allTasks: readonly Task[];
  taskStatuses?: readonly TaskStatusOption[] | null;
  orders?: readonly ContractorOrderScheduleNode[] | null;
  projectRevisionsById?: Record<string, number>;
  startDate: string;
  dueDate: string;
  onDatesChange: (nextStartDate: string, nextDueDate: string) => void;
  onCancel: () => void;
  onAccept: (
    taskId: string,
    startDate: string,
    dueDate: string,
    expectedRevisions: Record<string, number>,
    expectedProjectRevisions?: Record<string, number>
  ) => Promise<FormSubmitResult<Task>>;
}

export const GanttRescheduleModal: React.FC<GanttRescheduleModalProps> = ({
  task,
  allTasks,
  taskStatuses,
  orders,
  projectRevisionsById,
  startDate,
  dueDate,
  onDatesChange,
  onCancel,
  onAccept,
}) => {
  const panelRef = useRef<HTMLDivElement>(null);
  const startInputRef = useRef<HTMLInputElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  const isOpen = Boolean(task);

  const {
    isSubmitting,
    submitError,
    alertRef,
    submit,
    clearError,
  } = useFormSubmit<Task>();

  useEffect(() => {
    if (task?.id) {
      clearError();
    }
  }, [task?.id, clearError]);

  const preview = useMemo(() => {
    if (!task) return null;
    return buildGanttReschedulePreview(allTasks, task.id, startDate, dueDate, taskStatuses, orders);
  }, [task, allTasks, startDate, dueDate, taskStatuses, orders]);

  const validationError = preview?.error ?? null;

  const handleClose = () => {
    if (isSubmitting) return;
    clearError();
    onCancel();
  };

  // Group B ('form'): NIE zamyka się kliknięciem w tło; fokus trafia na przycisk „Zamknij”.
  const { backdropProps, flashClassName } = useDismissOnOutsideClick({
    isOpen,
    mode: 'form',
    panelRef,
    cancelButtonRef: closeButtonRef,
    isDirty: true,
    disabled: isSubmitting,
    onDismiss: handleClose,
  });

  useFocusTrap({
    isOpen,
    containerRef: panelRef,
    initialFocusRef: startInputRef,
    onClose: handleClose,
    disableEscape: isSubmitting,
  });

  if (!task || !preview) return null;

  const isNoop =
    startDate === task.startDate && dueDate === task.dueDate && !validationError;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting || validationError) return;

    const expectedRevisions: Record<string, number> = {};
    const changedIds = new Set<string>([
      task.id,
      ...preview.changes.map((c) => c.id),
    ]);
    for (const tid of changedIds) {
      const found = allTasks.find((t) => t.id === tid);
      if (found && typeof found.revision === 'number') {
        expectedRevisions[tid] = found.revision;
      }
    }

    const expectedProjectRevisions: Record<string, number> = {};
    if (projectRevisionsById && preview.orderChanges.length > 0) {
      for (const och of preview.orderChanges) {
        const rev = projectRevisionsById[och.projectId];
        if (typeof rev === 'number') {
          expectedProjectRevisions[och.projectId] = rev;
        }
      }
    }

    const result = await submit(
      () =>
        onAccept(
          task.id,
          startDate,
          dueDate,
          expectedRevisions,
          Object.keys(expectedProjectRevisions).length > 0
            ? expectedProjectRevisions
            : undefined
        ),
      { fallbackError: 'Nie udało się zapisać zmiany terminów na serwerze.' }
    );
    if (result.ok) {
      onCancel();
    }
  };

  const dateValidationId = 'gantt-reschedule-date-error';
  const serverErrorId = 'gantt-reschedule-server-error';
  const describedBy = validationError ? dateValidationId : undefined;

  return (
    <div
      className="fixed inset-0 z-60 bg-black/60 backdrop-blur-2xs flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="gantt-reschedule-modal-title"
      data-testid="gantt-reschedule-dialog"
      {...backdropProps}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className={`bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl p-5 max-w-lg w-full max-h-[90vh] overflow-y-auto shadow-2xl space-y-4 focus:outline-none ${flashClassName}`}
      >
        <div className="flex items-start gap-2.5">
          <CalendarClock
            className="w-5 h-5 text-sky-700 dark:text-sky-400 shrink-0 mt-0.5"
            aria-hidden="true"
          />
          <div className="min-w-0">
            <h3
              id="gantt-reschedule-modal-title"
              className="text-sm font-bold text-slate-900 dark:text-white"
            >
              Potwierdź zmianę terminów zadania
            </h3>
            <p className="text-xs text-slate-700 dark:text-slate-300 mt-0.5 break-words">
              <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                [{task.code}]
              </span>{' '}
              {task.title}
            </p>
          </div>
        </div>

        <form onSubmit={handleSubmit} noValidate className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="gantt-reschedule-start"
                className="block text-xs font-semibold text-slate-800 dark:text-slate-200 mb-1"
              >
                Początek
              </label>
              <input
                ref={startInputRef}
                id="gantt-reschedule-start"
                name="startDate"
                type="date"
                value={startDate}
                disabled={isSubmitting}
                aria-invalid={Boolean(validationError)}
                aria-describedby={describedBy}
                onChange={(e) => {
                  clearError();
                  onDatesChange(e.target.value, dueDate);
                }}
                className={`w-full rounded-md border px-2.5 py-1.5 text-xs font-mono tabular-nums bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500 disabled:opacity-60 ${
                  validationError
                    ? 'border-red-600 dark:border-red-400'
                    : 'border-slate-300 dark:border-slate-600'
                }`}
              />
            </div>

            <div>
              <label
                htmlFor="gantt-reschedule-due"
                className="block text-xs font-semibold text-slate-800 dark:text-slate-200 mb-1"
              >
                Termin
              </label>
              <input
                id="gantt-reschedule-due"
                name="dueDate"
                type="date"
                value={dueDate}
                disabled={isSubmitting}
                aria-invalid={Boolean(validationError)}
                aria-describedby={describedBy}
                onChange={(e) => {
                  clearError();
                  onDatesChange(startDate, e.target.value);
                }}
                className={`w-full rounded-md border px-2.5 py-1.5 text-xs font-mono tabular-nums bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500 disabled:opacity-60 ${
                  validationError
                    ? 'border-red-600 dark:border-red-400'
                    : 'border-slate-300 dark:border-slate-600'
                }`}
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 px-3 py-2 text-xs text-slate-700 dark:text-slate-200">
            <span>
              Poprzednio:{' '}
              <span className="font-mono tabular-nums text-slate-900 dark:text-slate-100">
                {formatPolishDateRange(task.startDate, task.dueDate)}
              </span>
            </span>
            <span className="font-semibold text-slate-900 dark:text-white">
              Czas trwania:{' '}
              <span
                className="font-mono tabular-nums"
                data-testid="gantt-reschedule-duration"
              >
                {preview.durationDays !== null
                  ? formatPolishDaysCount(preview.durationDays)
                  : '—'}
              </span>
            </span>
          </div>

          {validationError && (
            <div
              id={dateValidationId}
              role="alert"
              className="flex items-start gap-2 rounded-md border border-red-300 dark:border-red-700 bg-red-50 dark:bg-red-950/70 px-3 py-2 text-xs text-red-800 dark:text-red-200"
            >
              <AlertCircle
                className="w-4 h-4 shrink-0 mt-0.5 text-red-700 dark:text-red-300"
                aria-hidden="true"
              />
              <span>{validationError}</span>
            </div>
          )}

          {submitError && (
            <div
              ref={alertRef}
              id={serverErrorId}
              role="alert"
              tabIndex={-1}
              data-testid="gantt-reschedule-server-error"
              className="flex items-start gap-2 rounded-md border border-red-400 dark:border-red-700 bg-red-50 dark:bg-red-950/80 px-3 py-2 text-xs text-red-900 dark:text-red-100 focus:outline-none focus:ring-2 focus:ring-red-500"
            >
              <AlertCircle
                className="w-4 h-4 shrink-0 mt-0.5 text-red-700 dark:text-red-300"
                aria-hidden="true"
              />
              <span>{submitError}</span>
            </div>
          )}

          <div className="space-y-2">
            <h4 className="text-xs font-semibold text-slate-800 dark:text-slate-200">
              Zmienione zadania powiązane ({preview.affectedItems.length + preview.orderChanges.length})
            </h4>

            {preview.affectedItems.length === 0 && preview.orderChanges.length === 0 ? (
              <p className="text-xs text-slate-600 dark:text-slate-400 rounded-md border border-dashed border-slate-300 dark:border-slate-700 px-3 py-2.5">
                {isNoop
                  ? 'Wybrane daty są identyczne z obecnymi — żadne zadanie nie ulegnie zmianie.'
                  : 'Brak innych zmienionych zadań.'}
              </p>
            ) : (
              <ul
                data-testid="gantt-reschedule-affected-list"
                tabIndex={0}
                aria-label="Lista zmienionych zadań i zamówień powiązanych"
                className="divide-y divide-slate-200 dark:divide-slate-700 rounded-md border border-slate-200 dark:border-slate-700 max-h-52 overflow-y-auto bg-white dark:bg-slate-800/40 focus:outline-none focus:ring-2 focus:ring-sky-500"
              >
                {preview.affectedItems.map((item) => {
                  const isSubtask = item.reason === 'subtask';
                  return (
                    <li
                      key={item.id}
                      data-testid={`gantt-reschedule-affected-${item.id}`}
                      className="px-3 py-2 text-xs space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-slate-900 dark:text-slate-100 truncate">
                          <span className="font-mono text-slate-700 dark:text-slate-300 mr-1">
                            [{item.code}]
                          </span>
                          {item.title}
                        </span>
                        <span
                          className={`shrink-0 text-[10px] font-semibold px-1.5 py-0.5 rounded border ${
                            isSubtask
                              ? 'bg-amber-50 dark:bg-amber-950/70 text-amber-900 dark:text-amber-200 border-amber-300 dark:border-amber-700'
                              : 'bg-emerald-50 dark:bg-emerald-950/70 text-emerald-900 dark:text-emerald-200 border-emerald-300 dark:border-emerald-700'
                          }`}
                        >
                          {isSubtask ? 'Podzadanie' : 'Następnik'}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 font-mono tabular-nums text-[11px] text-slate-700 dark:text-slate-300">
                        <span>{formatPolishDateRange(item.oldStartDate, item.oldDueDate)}</span>
                        <ArrowRight
                          className="w-3 h-3 text-slate-500 dark:text-slate-400 shrink-0"
                          aria-hidden="true"
                        />
                        <span className="font-semibold text-slate-900 dark:text-white">
                          {formatPolishDateRange(item.newStartDate, item.newDueDate)}
                        </span>
                      </div>
                    </li>
                  );
                })}
                {preview.orderChanges.map((ord) => {
                  const oldRange = formatPolishDateRange(
                    ord.oldOrderedAt || ord.oldDeliveryDueDate || '',
                    ord.oldDeliveryDueDate || ord.oldOrderedAt || ''
                  );
                  const newRange = formatPolishDateRange(
                    ord.orderedAt || ord.deliveryDueDate || '',
                    ord.deliveryDueDate || ord.orderedAt || ''
                  );
                  return (
                    <li
                      key={`order-${ord.costId}`}
                      data-testid={`gantt-reschedule-affected-order-${ord.costId}`}
                      className="px-3 py-2 text-xs space-y-1 bg-orange-50/40 dark:bg-orange-950/20"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-slate-900 dark:text-slate-100 truncate">
                          {ord.title}
                        </span>
                        <span className="shrink-0 text-[10px] font-semibold px-1.5 py-0.5 rounded border bg-orange-100 dark:bg-orange-950/80 text-orange-950 dark:text-orange-200 border-orange-400 dark:border-orange-600">
                          Zamówienie
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 font-mono tabular-nums text-[11px] text-slate-700 dark:text-slate-300">
                        <span>{oldRange}</span>
                        <ArrowRight
                          className="w-3 h-3 text-slate-500 dark:text-slate-400 shrink-0"
                          aria-hidden="true"
                        />
                        <span className="font-semibold text-slate-900 dark:text-white">
                          {newRange}
                        </span>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {(preview.skippedItems.length > 0 || preview.skippedOrderItems.length > 0) && (
            <div
              className="space-y-2"
              data-testid="gantt-reschedule-skipped-section"
            >
              <h4 className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                Nie zostaną przesunięte ({preview.skippedItems.length + preview.skippedOrderItems.length})
              </h4>
              <ul
                data-testid="gantt-reschedule-skipped-list"
                tabIndex={0}
                aria-label="Lista zadań i zamówień, które nie zostaną przesunięte"
                className="divide-y divide-slate-200 dark:divide-slate-700 rounded-md border border-slate-200 dark:border-slate-700 max-h-40 overflow-y-auto bg-slate-50 dark:bg-slate-800/60 focus:outline-none focus:ring-2 focus:ring-sky-500"
              >
                {preview.skippedItems.map((item) => (
                  <li
                    key={item.id}
                    data-testid={`gantt-reschedule-skipped-${item.id}`}
                    className="px-3 py-2 text-xs flex items-center justify-between gap-2"
                  >
                    <span className="font-medium text-slate-900 dark:text-slate-100 truncate">
                      <span className="font-mono text-slate-700 dark:text-slate-300 mr-1">
                        [{item.code}]
                      </span>
                      {item.title}
                    </span>
                    <span className="shrink-0 text-[10px] font-semibold px-1.5 py-0.5 rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 whitespace-nowrap">
                      {item.reasonLabel}
                    </span>
                  </li>
                ))}
                {preview.skippedOrderItems.map((ord) => (
                  <li
                    key={`skipped-order-${ord.costId}`}
                    data-testid={`gantt-reschedule-skipped-order-${ord.costId}`}
                    className="px-3 py-2 text-xs flex items-center justify-between gap-2 bg-orange-50/40 dark:bg-orange-950/20"
                  >
                    <span className="font-medium text-slate-900 dark:text-slate-100 truncate">
                      {ord.title}
                      {ord.contractorName ? (
                        <span className="text-slate-600 dark:text-slate-400 ml-1">
                          ({ord.contractorName})
                        </span>
                      ) : null}
                    </span>
                    <span className="shrink-0 text-[10px] font-semibold px-1.5 py-0.5 rounded border border-orange-400 dark:border-orange-600 bg-white dark:bg-slate-900 text-orange-950 dark:text-orange-200 whitespace-nowrap">
                      Zamówienie · {ord.reasonLabel}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {preview.warnings.length > 0 && (
            <div
              role="status"
              data-testid="gantt-reschedule-warnings"
              className="space-y-1.5"
            >
              {preview.warnings.map((warning) => (
                <div
                  key={`${warning.predecessorId}->${warning.successorId}`}
                  data-testid={`gantt-reschedule-warning-${warning.predecessorId}-${warning.successorId}`}
                  className="flex items-start gap-2 rounded-md border border-amber-400 dark:border-amber-600 bg-amber-50 dark:bg-amber-950/80 px-3 py-2 text-xs text-amber-950 dark:text-amber-100"
                >
                  <AlertTriangle
                    className="w-4 h-4 shrink-0 mt-0.5 text-amber-800 dark:text-amber-300"
                    aria-hidden="true"
                  />
                  <span>{warning.message}</span>
                </div>
              ))}
            </div>
          )}

          <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-200 dark:border-slate-700">
            <button
              ref={closeButtonRef}
              type="button"
              disabled={isSubmitting}
              onClick={handleClose}
              data-testid="gantt-reschedule-close"
              className="px-4 py-2 text-xs font-semibold rounded-md bg-red-700 hover:bg-red-800 text-white focus:outline-none focus:ring-2 focus:ring-red-500 focus:ring-offset-2 dark:focus:ring-offset-slate-900 disabled:opacity-60 disabled:cursor-not-allowed transition-colors"
            >
              Zamknij
            </button>
            <button
              type="submit"
              disabled={isSubmitting || Boolean(validationError)}
              data-testid="gantt-reschedule-accept"
              className="px-4 py-2 text-xs font-semibold rounded-md bg-green-700 hover:bg-green-800 text-white focus:outline-none focus:ring-2 focus:ring-green-500 focus:ring-offset-2 dark:focus:ring-offset-slate-900 disabled:opacity-60 disabled:cursor-not-allowed transition-colors"
            >
              {isSubmitting ? 'Zapisywanie…' : 'Zaakceptuj'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
