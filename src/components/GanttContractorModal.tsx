import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, ExternalLink, Lock, Truck } from 'lucide-react';
import type { Task } from '../types';
import type { ContractorScheduleItem } from '../utils/contractors';
import { isTaskCancelled } from '../utils/taskMeta';
import {
  getContractorOrderLockBarLabel,
  getContractorOrderLockErrorMessage,
} from '../utils/taskReschedule';
import { useFocusTrap } from '../utils/useFocusTrap';
import { useDismissOnOutsideClick } from '../hooks/useDismissOnOutsideClick';
import { useFormSubmit, type FormSubmitResult } from '../hooks/useFormSubmit';
import { formatPln } from '../utils/economy';

export type EditableContractorScheduleKind =
  | 'execution'
  | 'delivered'
  | 'payment_due'
  | 'quotation_due';

export interface ContractorScheduleSavePayload {
  kind: EditableContractorScheduleKind;
  orderedAt?: string | null;
  deliveryDueDate?: string | null;
  deliveredAt?: string | null;
  dueDate?: string | null;
  blockingTaskIds?: string[];
  expectedRevision?: number;
}

interface GanttContractorModalProps {
  item: ContractorScheduleItem | null;
  projectTasks: readonly Task[];
  initialDates?: {
    orderedAt?: string;
    deliveryDueDate?: string;
    deliveredAt?: string;
    dueDate?: string;
  } | null;
  isFromDrag?: boolean;
  onCancel: () => void;
  onOpenContractor?: (contractorId: string) => void;
  onSave: (
    item: ContractorScheduleItem,
    payload: ContractorScheduleSavePayload
  ) => Promise<FormSubmitResult<unknown>>;
}

function isEditableKind(kind: ContractorScheduleItem['kind']): kind is EditableContractorScheduleKind {
  return (
    kind === 'execution' ||
    kind === 'delivered' ||
    kind === 'payment_due' ||
    kind === 'quotation_due'
  );
}

export const GanttContractorModal: React.FC<GanttContractorModalProps> = ({
  item,
  projectTasks,
  initialDates,
  isFromDrag = false,
  onCancel,
  onOpenContractor,
  onSave,
}) => {
  const panelRef = useRef<HTMLDivElement>(null);
  const firstInputRef = useRef<HTMLInputElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  const [orderedAt, setOrderedAt] = useState('');
  const [deliveryDueDate, setDeliveryDueDate] = useState('');
  const [deliveredAt, setDeliveredAt] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [blockingTaskIds, setBlockingTaskIds] = useState<string[]>([]);

  const isOpen = Boolean(item);
  const { isSubmitting, submitError, alertRef, submit, clearError } = useFormSubmit<unknown>();

  useEffect(() => {
    if (!item) return;
    clearError();
    setOrderedAt(initialDates?.orderedAt ?? item.orderedAt ?? '');
    setDeliveryDueDate(initialDates?.deliveryDueDate ?? item.deliveryDueDate ?? '');
    setDeliveredAt(initialDates?.deliveredAt ?? item.deliveredAt ?? '');
    setDueDate(
      initialDates?.dueDate ??
        (item.kind === 'payment_due' || item.kind === 'quotation_due' ? item.dueDate : '')
    );
    setBlockingTaskIds(Array.isArray(item.blockingTaskIds) ? [...item.blockingTaskIds] : []);
  }, [item, initialDates, clearError]);

  const selectableTasks = useMemo(() => {
    if (!item || item.kind !== 'execution') return [];
    return projectTasks.filter((t) => t && t.projectId === item.projectId && !isTaskCancelled(t));
  }, [item, projectTasks]);

  const handleClose = () => {
    if (isSubmitting) return;
    clearError();
    onCancel();
  };

  const isLocked = Boolean(item?.isLocked || item?.kind === 'completed' || item?.kind === 'paid');
  const editableKind = item && isEditableKind(item.kind) ? item.kind : null;
  const hasPermissionForKind = Boolean(
    item &&
      editableKind &&
      (editableKind === 'payment_due' || editableKind === 'quotation_due'
        ? item.canEditPayment !== false
        : item.canEditExecution !== false)
  );
  const canSubmit = Boolean(item && editableKind && !isLocked && hasPermissionForKind);

  const { backdropProps, flashClassName } = useDismissOnOutsideClick({
    isOpen,
    mode: canSubmit ? 'form' : 'dismiss',
    panelRef,
    cancelButtonRef: closeButtonRef,
    isDirty: canSubmit,
    disabled: isSubmitting,
    onDismiss: handleClose,
  });

  useFocusTrap({
    isOpen,
    containerRef: panelRef,
    initialFocusRef: canSubmit ? firstInputRef : closeButtonRef,
    onClose: handleClose,
    disableEscape: isSubmitting,
  });

  if (!item) return null;

  const executionRangeError =
    item.kind === 'execution' && orderedAt && deliveryDueDate && orderedAt > deliveryDueDate
      ? 'Data złożenia zamówienia nie może być późniejsza niż termin dostawy.'
      : null;

  const lockBannerMessage = item.lockReason
    ? getContractorOrderLockErrorMessage(item.lockReason)
    : item.kind === 'completed'
      ? getContractorOrderLockErrorMessage('zakonczone')
      : item.kind === 'paid'
        ? getContractorOrderLockErrorMessage('oplacone')
        : null;

  const toggleBlockingTask = (taskId: string) => {
    clearError();
    setBlockingTaskIds((prev) =>
      prev.includes(taskId) ? prev.filter((id) => id !== taskId) : [...prev, taskId]
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit || !editableKind || isSubmitting || executionRangeError) return;

    const payload: ContractorScheduleSavePayload = {
      kind: editableKind,
      ...(typeof item.projectRevision === 'number'
        ? { expectedRevision: item.projectRevision }
        : {}),
    };

    if (editableKind === 'execution') {
      payload.orderedAt = orderedAt.trim() ? orderedAt.trim() : null;
      payload.deliveryDueDate = deliveryDueDate.trim() ? deliveryDueDate.trim() : null;
      payload.blockingTaskIds = blockingTaskIds;
    } else if (editableKind === 'delivered') {
      payload.deliveredAt = deliveredAt.trim() ? deliveredAt.trim() : null;
    } else if (editableKind === 'payment_due' || editableKind === 'quotation_due') {
      payload.dueDate = dueDate.trim() ? dueDate.trim() : null;
    }

    const result = await submit(() => onSave(item, payload), {
      fallbackError: 'Nie udało się zapisać terminu zamówienia.',
    });
    if (result.ok) {
      onCancel();
    }
  };

  const rangeErrorId = 'gantt-contractor-range-error';
  const serverErrorId = 'gantt-contractor-server-error';

  return (
    <div
      className="fixed inset-0 z-60 bg-black/60 backdrop-blur-2xs flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="gantt-contractor-modal-title"
      data-testid="gantt-contractor-dialog"
      {...backdropProps}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className={`bg-white dark:bg-slate-900 border border-orange-300 dark:border-orange-700 rounded-xl p-5 max-w-lg w-full max-h-[90vh] overflow-y-auto shadow-2xl space-y-4 focus:outline-none ${flashClassName}`}
      >
        <div className="flex items-start gap-2.5">
          <Truck
            className="w-5 h-5 text-orange-700 dark:text-orange-400 shrink-0 mt-0.5"
            aria-hidden="true"
          />
          <div className="min-w-0 flex-1">
            <h3
              id="gantt-contractor-modal-title"
              className="text-sm font-bold text-slate-900 dark:text-white"
            >
              {isFromDrag
                ? 'Potwierdź zmianę terminu zamówienia'
                : canSubmit
                  ? 'Edytuj termin zamówienia kontrahenta'
                  : 'Szczegóły terminu zamówienia'}
            </h3>
            <p className="text-xs text-slate-700 dark:text-slate-300 mt-0.5 break-words">
              <span className="font-semibold text-orange-800 dark:text-orange-300">
                {item.label}
              </span>
              {' · '}
              <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                [{item.projectKey}]
              </span>{' '}
              {item.title}
            </p>
            <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5">
              Kontrahent:{' '}
              <span className="font-semibold text-slate-900 dark:text-white">
                {item.contractorName}
              </span>
              {item.orderStatusLabel ? (
                <span className="ml-2 inline-block text-[10px] font-semibold px-1.5 py-0.5 rounded border border-orange-300 dark:border-orange-700 bg-orange-50 dark:bg-orange-950/60 text-orange-900 dark:text-orange-200">
                  {item.orderStatusLabel}
                </span>
              ) : null}
            </p>
            {item.hasFinanceView && item.amountGross !== undefined ? (
              <p className="text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-400 mt-0.5">
                Kwota: {formatPln(item.amountGross)} brutto
                {item.amountNet !== undefined ? ` (${formatPln(item.amountNet)} netto)` : ''}
              </p>
            ) : null}
          </div>
        </div>

        {lockBannerMessage && (
          <div
            role="status"
            data-testid="gantt-contractor-lock-banner"
            className="flex items-start gap-2 rounded-md border border-slate-300 dark:border-slate-600 bg-slate-100 dark:bg-slate-800 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
          >
            <Lock className="w-4 h-4 shrink-0 mt-0.5 text-slate-700 dark:text-slate-300" aria-hidden="true" />
            <div>
              <p className="font-semibold">
                {item.lockReason
                  ? getContractorOrderLockBarLabel(item.lockReason)
                  : item.kind === 'completed'
                    ? getContractorOrderLockBarLabel('zakonczone')
                    : getContractorOrderLockBarLabel('oplacone')}
              </p>
              <p className="text-slate-700 dark:text-slate-300 mt-0.5">{lockBannerMessage}</p>
            </div>
          </div>
        )}

        {!isLocked && editableKind && !hasPermissionForKind && (
          <div
            role="status"
            className="flex items-start gap-2 rounded-md border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/60 px-3 py-2 text-xs text-amber-950 dark:text-amber-100"
          >
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
            <span>
              {editableKind === 'payment_due' || editableKind === 'quotation_due'
                ? 'Brak uprawnień do edycji terminów płatności w tym projekcie.'
                : 'Brak uprawnień do edycji terminów realizacji zamówienia w tym projekcie.'}
            </span>
          </div>
        )}

        <form onSubmit={handleSubmit} noValidate className="space-y-4">
          {editableKind === 'execution' && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="gantt-contractor-ordered-at"
                    className="block text-xs font-semibold text-slate-800 dark:text-slate-200 mb-1"
                  >
                    Data złożenia zamówienia
                  </label>
                  <input
                    ref={firstInputRef}
                    id="gantt-contractor-ordered-at"
                    data-testid="gantt-contractor-ordered-at"
                    type="date"
                    value={orderedAt}
                    disabled={!canSubmit || isSubmitting}
                    aria-invalid={Boolean(executionRangeError)}
                    aria-describedby={executionRangeError ? rangeErrorId : undefined}
                    onChange={(e) => {
                      clearError();
                      setOrderedAt(e.target.value);
                    }}
                    className="w-full rounded-md border border-slate-300 dark:border-slate-600 px-2.5 py-1.5 text-xs font-mono tabular-nums bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-orange-500 disabled:opacity-60"
                  />
                </div>
                <div>
                  <label
                    htmlFor="gantt-contractor-delivery-due"
                    className="block text-xs font-semibold text-slate-800 dark:text-slate-200 mb-1"
                  >
                    Termin dostawy
                  </label>
                  <input
                    id="gantt-contractor-delivery-due"
                    data-testid="gantt-contractor-delivery-due"
                    type="date"
                    value={deliveryDueDate}
                    disabled={!canSubmit || isSubmitting}
                    aria-invalid={Boolean(executionRangeError)}
                    aria-describedby={executionRangeError ? rangeErrorId : undefined}
                    onChange={(e) => {
                      clearError();
                      setDeliveryDueDate(e.target.value);
                    }}
                    className="w-full rounded-md border border-slate-300 dark:border-slate-600 px-2.5 py-1.5 text-xs font-mono tabular-nums bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-orange-500 disabled:opacity-60"
                  />
                </div>
              </div>

              {selectableTasks.length > 0 && (
                <fieldset className="space-y-1.5">
                  <legend className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                    Zadania blokujące realizację zamówienia ({blockingTaskIds.length})
                  </legend>
                  <div
                    tabIndex={0}
                    aria-label="Lista zadań blokujących realizację zamówienia"
                    className="max-h-36 overflow-y-auto rounded-md border border-slate-200 dark:border-slate-700 divide-y divide-slate-200 dark:divide-slate-700 bg-slate-50 dark:bg-slate-800/50 focus:outline-none focus:ring-2 focus:ring-orange-500"
                    data-testid="gantt-contractor-blocking-list"
                  >
                    {selectableTasks.map((t) => {
                      const checked = blockingTaskIds.includes(t.id);
                      return (
                        <label
                          key={t.id}
                          className="flex items-center gap-2 px-2.5 py-1.5 text-xs cursor-pointer hover:bg-orange-50/70 dark:hover:bg-orange-950/30"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={!canSubmit || isSubmitting}
                            onChange={() => toggleBlockingTask(t.id)}
                            className="rounded border-slate-400 text-orange-600 focus:ring-orange-500"
                          />
                          <span className="font-mono text-[11px] text-slate-700 dark:text-slate-300 shrink-0">
                            [{t.code}]
                          </span>
                          <span className="truncate text-slate-900 dark:text-slate-100">
                            {t.title}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </fieldset>
              )}
            </>
          )}

          {editableKind === 'delivered' && (
            <div>
              <label
                htmlFor="gantt-contractor-delivered-at"
                className="block text-xs font-semibold text-slate-800 dark:text-slate-200 mb-1"
              >
                Data dostawy
              </label>
              <input
                ref={firstInputRef}
                id="gantt-contractor-delivered-at"
                data-testid="gantt-contractor-delivered-at"
                type="date"
                value={deliveredAt}
                disabled={!canSubmit || isSubmitting}
                onChange={(e) => {
                  clearError();
                  setDeliveredAt(e.target.value);
                }}
                className="w-full rounded-md border border-slate-300 dark:border-slate-600 px-2.5 py-1.5 text-xs font-mono tabular-nums bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-orange-500 disabled:opacity-60"
              />
            </div>
          )}

          {(editableKind === 'payment_due' || editableKind === 'quotation_due') && (
            <div>
              <label
                htmlFor="gantt-contractor-due-date"
                className="block text-xs font-semibold text-slate-800 dark:text-slate-200 mb-1"
              >
                {editableKind === 'quotation_due'
                  ? 'Termin płatności wyceny'
                  : 'Termin płatności'}
              </label>
              <input
                ref={firstInputRef}
                id="gantt-contractor-due-date"
                data-testid="gantt-contractor-due-date"
                type="date"
                value={dueDate}
                disabled={!canSubmit || isSubmitting}
                onChange={(e) => {
                  clearError();
                  setDueDate(e.target.value);
                }}
                className="w-full rounded-md border border-slate-300 dark:border-slate-600 px-2.5 py-1.5 text-xs font-mono tabular-nums bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-orange-500 disabled:opacity-60"
              />
            </div>
          )}

          {!editableKind && (
            <div className="rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 px-3 py-2 text-xs text-slate-800 dark:text-slate-200">
              Data pozycji:{' '}
              <span className="font-mono font-semibold tabular-nums">{item.dueDate}</span>
            </div>
          )}

          {executionRangeError && (
            <div
              id={rangeErrorId}
              role="alert"
              className="flex items-start gap-2 rounded-md border border-red-300 dark:border-red-700 bg-red-50 dark:bg-red-950/70 px-3 py-2 text-xs text-red-800 dark:text-red-200"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{executionRangeError}</span>
            </div>
          )}

          {submitError && (
            <div
              ref={alertRef}
              id={serverErrorId}
              role="alert"
              tabIndex={-1}
              data-testid="gantt-contractor-server-error"
              className="flex items-start gap-2 rounded-md border border-red-400 dark:border-red-700 bg-red-50 dark:bg-red-950/80 px-3 py-2 text-xs text-red-900 dark:text-red-100 focus:outline-none focus:ring-2 focus:ring-red-500"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{submitError}</span>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200 dark:border-slate-700">
            <div>
              {onOpenContractor && (
                <button
                  type="button"
                  disabled={isSubmitting}
                  data-testid="gantt-contractor-open-card"
                  onClick={() => {
                    onCancel();
                    onOpenContractor(item.contractorId);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-md border border-orange-300 dark:border-orange-700 bg-orange-50 dark:bg-orange-950/50 text-orange-900 dark:text-orange-200 hover:bg-orange-100 dark:hover:bg-orange-900/60 focus:outline-none focus:ring-2 focus:ring-orange-500 disabled:opacity-60"
                >
                  <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                  Przejdź do kontrahenta
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                ref={closeButtonRef}
                type="button"
                disabled={isSubmitting}
                data-testid="gantt-contractor-close"
                onClick={handleClose}
                className="px-4 py-2 text-xs font-semibold rounded-md bg-slate-200 hover:bg-slate-300 dark:bg-slate-700 dark:hover:bg-slate-600 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500 disabled:opacity-60"
              >
                Zamknij
              </button>
              {editableKind && (
                <button
                  type="submit"
                  disabled={!canSubmit || isSubmitting || Boolean(executionRangeError)}
                  data-testid="gantt-contractor-save"
                  className="px-4 py-2 text-xs font-semibold rounded-md bg-orange-700 hover:bg-orange-800 text-white focus:outline-none focus:ring-2 focus:ring-orange-500 focus:ring-offset-2 dark:focus:ring-offset-slate-900 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >
                  {isSubmitting ? 'Zapisywanie…' : 'Zapisz'}
                </button>
              )}
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
