import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, AlertTriangle, Ban, RotateCcw } from 'lucide-react';
import type { Project, Task, TaskStatusOption, User } from '../types';
import { FIELD_LIMITS } from '../utils/access';
import { computeTaskCancelPreview, computeTaskRestorePreview } from '../utils/taskCancelUi';
import {
  buildTaskRemovalPlan,
  getDefaultSelection,
} from '../utils/taskRemovalPlan';
import { useFocusTrap } from '../utils/useFocusTrap';
import { useDismissOnOutsideClick } from '../hooks/useDismissOnOutsideClick';
import { DiscardChangesModal } from './DiscardChangesModal';
import { TaskRemovalSelector } from './TaskRemovalSelector';

interface TaskCancelModalProps {
  task: Task | null;
  allTasks: readonly Task[];
  currentUser?: User | null;
  project?: Project | null;
  users?: readonly User[];
  taskStatuses?: readonly TaskStatusOption[] | null;
  isSubmitting: boolean;
  error: string | null;
  onClearError?: () => void;
  onClose: () => void;
  onConfirm: (reason: string, selectedTaskIds?: string[]) => void | Promise<void>;
}

export const TaskCancelModal: React.FC<TaskCancelModalProps> = ({
  task,
  allTasks,
  currentUser,
  project,
  users = [],
  taskStatuses,
  isSubmitting,
  error,
  onClearError,
  onClose,
  onConfirm,
}) => {
  const [reason, setReason] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const panelRef = useRef<HTMLDivElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const removalPlan = useMemo(() => {
    if (!task) return null;
    return buildTaskRemovalPlan(allTasks, task.id, 'cancel', currentUser ?? null, {
      project: project ?? null,
      taskStatuses,
    });
  }, [task, allTasks, currentUser, project, taskStatuses]);

  const hasSelector = Boolean(removalPlan && removalPlan.items.length > 1);

  useEffect(() => {
    setReason('');
    if (task && removalPlan) {
      setSelectedIds(getDefaultSelection(removalPlan));
    } else {
      setSelectedIds([]);
    }
    // Inicjalizuj zaznaczenie wyłącznie przy otwarciu okna dla nowego zadania
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task?.id]);

  const preview = useMemo(
    () => computeTaskCancelPreview(task, allTasks, taskStatuses),
    [task, allTasks, taskStatuses]
  );

  const isDirty = reason.trim().length > 0;

  const {
    backdropProps,
    flashClassName,
    requestClose,
    isDiscardModalOpen,
    confirmDiscard,
    cancelDiscard,
  } = useDismissOnOutsideClick({
    isOpen: Boolean(task),
    mode: 'form',
    panelRef,
    cancelButtonRef,
    isDirty,
    disabled: isSubmitting,
    onDismiss: onClose,
  });

  useFocusTrap({
    isOpen: Boolean(task) && !isDiscardModalOpen,
    containerRef: panelRef,
    initialFocusRef: textareaRef,
    onClose: () => {
      if (!isSubmitting) requestClose();
    },
    disableEscape: isSubmitting || isDiscardModalOpen,
  });

  if (!task) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    if (hasSelector) {
      if (selectedIds.length === 0) return;
      void onConfirm(reason.trim(), selectedIds);
    } else {
      void onConfirm(reason.trim());
    }
  };

  const selectedCount = selectedIds.length;

  return (
    <div
      className="fixed inset-0 z-60 bg-black/60 backdrop-blur-2xs flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cancel-task-modal-title"
      data-testid="cancel-task-modal"
      {...backdropProps}
    >
      <div
        ref={panelRef}
        tabIndex={0}
        className={`bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl p-5 ${
          hasSelector ? 'max-w-2xl' : 'max-w-md'
        } w-full max-h-[90vh] overflow-y-auto shadow-2xl space-y-3.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 ${flashClassName}`}
      >
        <div className="flex items-center gap-2.5 text-slate-800 dark:text-slate-100">
          <Ban className="w-5 h-5 text-slate-600 dark:text-slate-300 shrink-0" aria-hidden="true" />
          <h3 id="cancel-task-modal-title" className="text-sm font-bold text-slate-900 dark:text-white">
            Anuluj zadanie
          </h3>
        </div>

        <p className="text-xs text-slate-700 dark:text-slate-200 leading-relaxed">
          Czy na pewno chcesz anulować zadanie{' '}
          <strong>
            [{task.code}] {task.title}
          </strong>
          ? Zadanie pozostanie w historii projektu jako anulowane i będzie można je przywrócić.
        </p>

        <form onSubmit={handleSubmit} className="space-y-3">
          <div>
            <div className="flex items-center justify-between gap-2 mb-1">
              <label
                htmlFor="cancel-task-reason"
                className="block text-xs font-semibold text-slate-700 dark:text-slate-200"
              >
                Powód anulowania (opcjonalnie)
              </label>
              <span
                className="text-[11px] font-mono text-slate-500 dark:text-slate-400"
                data-testid="cancel-reason-counter"
              >
                {reason.length}/{FIELD_LIMITS.cancelReason}
              </span>
            </div>
            <textarea
              ref={textareaRef}
              id="cancel-task-reason"
              rows={3}
              maxLength={FIELD_LIMITS.cancelReason}
              disabled={isSubmitting}
              value={reason}
              onChange={(e) => {
                setReason(e.target.value);
                if (error && onClearError) onClearError();
              }}
              placeholder="Np. Zmiana zakresu umowy przez inwestora…"
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-500 disabled:opacity-60"
            />
          </div>

          {hasSelector && removalPlan ? (
            <TaskRemovalSelector
              plan={removalPlan}
              selectedIds={selectedIds}
              onChange={(nextIds) => {
                setSelectedIds(nextIds);
                if (error && onClearError) onClearError();
              }}
              users={users}
              taskStatuses={taskStatuses}
              disabled={isSubmitting}
            />
          ) : (
            <div
              className="space-y-1.5 text-xs text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 rounded-lg p-3"
              data-testid="cancel-task-impact"
            >
              {preview.subtasksCount > 0 && (
                <div>
                  Podzadania do anulowania razem z zadaniem:{' '}
                  <strong>{preview.subtasksCount}</strong>
                </div>
              )}
              <div>
                Zostaną odblokowane: <strong>{preview.unblockedCount}</strong>
              </div>
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-200 flex items-start gap-2"
            >
              <AlertCircle className="w-4 h-4 text-rose-700 dark:text-rose-300 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              ref={cancelButtonRef}
              type="button"
              disabled={isSubmitting}
              onClick={requestClose}
              className="px-3 py-1.5 rounded text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
            >
              Zamknij
            </button>
            <button
              type="submit"
              disabled={isSubmitting || (hasSelector && selectedCount === 0)}
              className="px-3.5 py-1.5 rounded bg-slate-800 hover:bg-slate-700 dark:bg-slate-200 dark:hover:bg-white text-white dark:text-slate-900 disabled:opacity-50 text-xs font-semibold shadow-xs inline-flex items-center gap-1.5"
            >
              <Ban className="w-3.5 h-3.5" aria-hidden="true" />
              <span>
                {isSubmitting
                  ? 'Anulowanie...'
                  : hasSelector
                    ? `Anuluj zaznaczone (${selectedCount})`
                    : 'Anuluj zadanie'}
              </span>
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

interface TaskRestoreModalProps {
  task: Task | null;
  allTasks: readonly Task[];
  isSubmitting: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
}

export const TaskRestoreModal: React.FC<TaskRestoreModalProps> = ({
  task,
  allTasks,
  isSubmitting,
  error,
  onClose,
  onConfirm,
}) => {
  const panelRef = useRef<HTMLDivElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);

  const preview = useMemo(
    () => computeTaskRestorePreview(task, allTasks),
    [task, allTasks]
  );

  const { backdropProps, flashClassName } = useDismissOnOutsideClick({
    isOpen: Boolean(task),
    mode: 'form',
    panelRef,
    cancelButtonRef,
    isDirty: false,
    disabled: isSubmitting,
    onDismiss: onClose,
  });

  useFocusTrap({
    isOpen: Boolean(task),
    containerRef: panelRef,
    onClose: () => {
      if (!isSubmitting) onClose();
    },
    disableEscape: isSubmitting,
  });

  if (!task) return null;

  return (
    <div
      className="fixed inset-0 z-60 bg-black/60 backdrop-blur-2xs flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="restore-task-modal-title"
      data-testid="restore-task-modal"
      {...backdropProps}
    >
      <div
        ref={panelRef}
        className={`bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl p-5 max-w-md w-full shadow-2xl space-y-3.5 ${flashClassName}`}
      >
        <div className="flex items-center gap-2.5 text-slate-900 dark:text-white">
          <RotateCcw className="w-5 h-5 text-emerald-700 dark:text-emerald-400 shrink-0" aria-hidden="true" />
          <h3 id="restore-task-modal-title" className="text-sm font-bold">
            Przywróć zadanie
          </h3>
        </div>

        <p className="text-xs text-slate-700 dark:text-slate-200 leading-relaxed">
          Czy chcesz przywrócić anulowane zadanie{' '}
          <strong>
            [{task.code}] {task.title}
          </strong>
          ? Zadanie otrzyma status „Do zrobienia”.
        </p>

        {preview.subtasksToRestoreCount > 0 && (
          <div className="text-xs text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 rounded-lg p-3">
            Podzadania anulowane razem z tym zadaniem do przywrócenia:{' '}
            <strong>{preview.subtasksToRestoreCount}</strong>
          </div>
        )}

        {preview.blockedByCancelledParent && (
          <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-700 dark:text-amber-300 shrink-0 mt-0.5" aria-hidden="true" />
            <span>
              To zadanie zostało anulowane razem z zadaniem nadrzędnym{' '}
              <strong>
                [{preview.blockedByCancelledParent.code}] {preview.blockedByCancelledParent.title}
              </strong>
              . Najpierw przywróć zadanie nadrzędne.
            </span>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-200 flex items-start gap-2"
          >
            <AlertCircle className="w-4 h-4 text-rose-700 dark:text-rose-300 shrink-0 mt-0.5" aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            ref={cancelButtonRef}
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            className="px-3 py-1.5 rounded text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
          >
            Zamknij
          </button>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={() => void onConfirm()}
            className="px-3.5 py-1.5 rounded bg-emerald-700 hover:bg-emerald-600 disabled:opacity-50 text-white text-xs font-semibold shadow-xs inline-flex items-center gap-1.5"
          >
            <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{isSubmitting ? 'Przywracanie...' : 'Przywróć zadanie'}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
