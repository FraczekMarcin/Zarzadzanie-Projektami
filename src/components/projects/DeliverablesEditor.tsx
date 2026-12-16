import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { PaymentTranche, Project, ProjectDeliverable } from '../../types';
import type { FormSubmitResult } from '../../hooks/useFormSubmit';
import {
  DELIVERABLE_LIMITS,
  getDeliverablesSummary,
  normalizeDeliverablesList,
  suggestSubitemCopies,
} from '../../utils/deliverables';
import {
  addDeliverableItem,
  addDeliverableSubitem,
  applyLocalDeliverableDoneCopies,
  buildNextSubitemDraft,
  computeDeliverablePercent,
  countTotalDeliverableEntries,
  formatDeliverableProgressText,
  getDeliverableCompletionStatus,
  moveDeliverableItem,
  moveDeliverableSubitem,
  removeDeliverableItem,
  removeDeliverableSubitem,
  updateDeliverableItemFields,
  updateDeliverableSubitemFields,
  validateDeliverableNumericDoneCopies,
  validateNewDeliverableDraft,
} from '../../utils/deliverablesUi';
import { formatMoney } from '../../utils/money';
import { FormError } from '../FormError';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Minus,
  PackageCheck,
  Plus,
  Trash2,
} from 'lucide-react';

export interface DeliverablesEditorProps {
  deliverables: ProjectDeliverable[];
  paymentTranches?: PaymentTranche[];
  canEdit: boolean;
  mode: 'form' | 'immediate';
  currentUserName?: string;
  isSaving?: boolean;
  serverError?: string | null;
  onClearServerError?: () => void;
  onChange?: (nextDeliverables: ProjectDeliverable[]) => void;
  onSaveList?: (
    nextDeliverables: ProjectDeliverable[]
  ) => Promise<FormSubmitResult<Project> | void> | void;
  onQuickProgress?: (
    deliverableId: string,
    doneCopies: number,
    subitemId?: string
  ) => Promise<FormSubmitResult<Project> | void> | void;
  sectionId?: string;
  inputIdPrefix?: string;
  showHeader?: boolean;
  listAriaLabel?: string;
}

const EMPTY_TRANCHES: PaymentTranche[] = [];

function formatTrancheOptionLabel(tranche: PaymentTranche): string {
  const title = (tranche.title || '').trim() || 'Transza';
  const amount = formatMoney(Number(tranche.amountNet) || 0);
  const due = tranche.dueDate ? `, termin: ${tranche.dueDate}` : '';
  const skipped = tranche.isSkipped ? ' (pominięta)' : '';
  return `${title} (${amount} zł netto${due})${skipped}`;
}

type PendingDeleteTarget =
  | { kind: 'item'; itemId: string }
  | { kind: 'subitem'; itemId: string; subitemId: string };

interface LeafControlsProps {
  leafKey: string;
  name: string;
  copies: number;
  doneCopies: number;
  unit: string;
  isDone: boolean;
  doneAt?: string;
  doneBy?: string;
  canEdit: boolean;
  isBusy: boolean;
  draftNumber?: string;
  fieldError?: string;
  uid: string;
  onToggleAll: (checked: boolean) => void;
  onStep: (delta: -1 | 1) => void;
  onNumberChange: (raw: string) => void;
  onNumberCommit: (raw: string) => void;
}

const LeafCompletionControls: React.FC<LeafControlsProps> = ({
  leafKey,
  name,
  copies,
  doneCopies,
  unit,
  isDone,
  doneAt,
  doneBy,
  canEdit,
  isBusy,
  draftNumber,
  fieldError,
  uid,
  onToggleAll,
  onStep,
  onNumberChange,
  onNumberCommit,
}) => {
  const status = getDeliverableCompletionStatus(doneCopies, copies);
  const percent = computeDeliverablePercent(doneCopies, copies);
  const progressText = formatDeliverableProgressText(doneCopies, copies, unit);
  const errorId = `${uid}-leaf-err-${leafKey}`;
  const inputId = `${uid}-leaf-num-${leafKey}`;
  const cbId = `${uid}-leaf-cb-${leafKey}`;
  const displayValue = draftNumber !== undefined ? draftNumber : String(doneCopies);

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        {canEdit && (
          <label
            htmlFor={cbId}
            className="inline-flex items-center gap-1.5 cursor-pointer select-none shrink-0"
          >
            <input
              id={cbId}
              type="checkbox"
              checked={isDone}
              disabled={isBusy}
              aria-label={`Wykonano wszystko: ${name}`}
              onChange={(e) => onToggleAll(e.target.checked)}
              className="rounded border-slate-400 dark:border-slate-600 text-emerald-700 focus:ring-emerald-600 disabled:opacity-50 cursor-pointer"
            />
            <span className="text-[11px] font-semibold text-slate-700 dark:text-slate-200">
              Wykonano wszystko
            </span>
          </label>
        )}

        <div className="flex flex-wrap items-center gap-2">
          {canEdit && (
            <div className="inline-flex items-center rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 overflow-hidden">
              <button
                type="button"
                disabled={isBusy || doneCopies <= 0}
                onClick={() => onStep(-1)}
                aria-label={`Zmniejsz liczbę wykonanych dla: ${name}`}
                className="px-2 py-1 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sky-600"
              >
                <Minus className="w-3 h-3" aria-hidden="true" />
              </button>
              <input
                id={inputId}
                type="number"
                min={0}
                max={copies}
                step={1}
                disabled={isBusy}
                value={displayValue}
                aria-label={`Liczba wykonanych dla: ${name}`}
                aria-invalid={fieldError ? true : undefined}
                aria-describedby={fieldError ? errorId : undefined}
                onChange={(e) => onNumberChange(e.target.value)}
                onBlur={(e) => onNumberCommit(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    onNumberCommit((e.target as HTMLInputElement).value);
                  }
                }}
                className="w-12 text-center font-mono tabular-nums text-xs bg-transparent text-slate-900 dark:text-white py-0.5 border-x border-slate-200 dark:border-slate-700 focus:outline-none focus:ring-2 focus:ring-inset focus:ring-sky-600 disabled:opacity-50"
              />
              <button
                type="button"
                disabled={isBusy || doneCopies >= copies}
                onClick={() => onStep(1)}
                aria-label={`Zwiększ liczbę wykonanych dla: ${name}`}
                className="px-2 py-1 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sky-600"
              >
                <Plus className="w-3 h-3" aria-hidden="true" />
              </button>
            </div>
          )}

          <span className="font-mono tabular-nums text-[11px] font-semibold text-slate-800 dark:text-slate-200">
            {progressText}
          </span>

          {status === 'partial' && (
            <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-100 dark:bg-amber-950/70 text-amber-900 dark:text-amber-200 border border-amber-300 dark:border-amber-800">
              Częściowo
            </span>
          )}
          {status === 'done' && (
            <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-100 dark:bg-emerald-950/70 text-emerald-900 dark:text-emerald-200 border border-emerald-300 dark:border-emerald-800">
              Wykonano
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 min-w-[110px] ml-auto">
          <div
            role="progressbar"
            aria-label={`Postęp wykonania: ${name}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            className="w-20 bg-slate-200 dark:bg-slate-700 rounded-full h-1.5 overflow-hidden shrink-0"
          >
            <div
              style={{ width: `${percent}%` }}
              className={`h-full transition-all ${
                status === 'done'
                  ? 'bg-emerald-600 dark:bg-emerald-500'
                  : status === 'partial'
                    ? 'bg-amber-500 dark:bg-amber-400'
                    : 'bg-slate-400 dark:bg-slate-600'
              }`}
            />
          </div>
          <span className="font-mono tabular-nums text-[11px] font-semibold text-slate-700 dark:text-slate-300 w-9 text-right">
            {percent}%
          </span>
        </div>
      </div>

      {fieldError && (
        <p id={errorId} role="alert" className="text-[11px] font-semibold text-rose-700 dark:text-rose-400">
          {fieldError}
        </p>
      )}

      {isDone && (doneAt || doneBy) && (
        <p className="text-[10px] text-emerald-800 dark:text-emerald-300">
          Wykonano
          {doneAt ? `: ${new Date(doneAt).toLocaleString('pl-PL')}` : ''}
          {doneBy ? ` · ${doneBy}` : ''}
        </p>
      )}
    </div>
  );
};

export const DeliverablesEditor: React.FC<DeliverablesEditorProps> = ({
  deliverables,
  paymentTranches = EMPTY_TRANCHES,
  canEdit,
  mode,
  currentUserName = 'Użytkownik',
  isSaving = false,
  serverError = null,
  onClearServerError,
  onChange,
  onSaveList,
  onQuickProgress,
  sectionId,
  inputIdPrefix,
  showHeader = true,
  listAriaLabel = 'Lista elementów do odbioru',
}) => {
  const uid = useId();
  const normalizedServer = useMemo(() => normalizeDeliverablesList(deliverables), [deliverables]);
  const [optimisticList, setOptimisticList] = useState<ProjectDeliverable[] | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [localSaving, setLocalSaving] = useState(false);
  const inFlightRef = useRef(false);

  // Stany pól formularza dodawania elementu głównego
  const [newName, setNewName] = useState('');
  const [newCopies, setNewCopies] = useState<string>(String(DELIVERABLE_LIMITS.defaultCopies));
  const [newUnit, setNewUnit] = useState<string>(DELIVERABLE_LIMITS.defaultUnit);
  const [newNotes, setNewNotes] = useState('');
  const [addError, setAddError] = useState<{ field: string; message: string } | null>(null);

  // Zwijanie/rozwijanie podkategorii oraz przeniesienie fokusu po dodaniu podkategorii
  const [collapsedIds, setCollapsedIds] = useState<Record<string, boolean>>({});
  const subitemNameRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const pendingFocusSubitemIdRef = useRef<string | null>(null);

  // Inline potwierdzenie usunięcia (bez window.confirm)
  const [pendingDelete, setPendingDelete] = useState<PendingDeleteTarget | null>(null);

  // Lokalne wartości robocze pól liczbowych, podkategorii i baseCopies oraz błędy walidacji pól
  const [draftNumbers, setDraftNumbers] = useState<Record<string, string>>({});
  const [draftSubFields, setDraftSubFields] = useState<
    Record<string, { name?: string; copies?: string; unit?: string }>
  >({});
  const [draftBaseCopies, setDraftBaseCopies] = useState<Record<string, string>>({});
  const [leafErrors, setLeafErrors] = useState<Record<string, string>>({});
  const [rowFieldErrors, setRowFieldErrors] = useState<Record<string, string>>({});
  const debounceTimersRef = useRef<Record<string, number>>({});
  const lastCommittedRef = useRef<Record<string, number>>({});

  useEffect(() => {
    setOptimisticList(null);
    setDraftNumbers({});
    setDraftSubFields({});
    setDraftBaseCopies({});
    setLeafErrors({});
    lastCommittedRef.current = {};
  }, [deliverables]);

  useEffect(() => {
    return () => {
      Object.values(debounceTimersRef.current).forEach((timerId) => {
        window.clearTimeout(timerId);
      });
    };
  }, []);

  const activeList = optimisticList ?? normalizedServer;
  const tranchesList = useMemo(
    () => (Array.isArray(paymentTranches) ? paymentTranches : EMPTY_TRANCHES),
    [paymentTranches]
  );
  const trancheById = useMemo(
    () => new Map(tranchesList.map((t) => [t.id, t])),
    [tranchesList]
  );
  const summary = useMemo(() => getDeliverablesSummary(activeList), [activeList]);
  const totalEntries = useMemo(() => countTotalDeliverableEntries(activeList), [activeList]);
  const isBusy = Boolean(isSaving) || localSaving;

  useEffect(() => {
    const targetSubId = pendingFocusSubitemIdRef.current;
    if (!targetSubId || isBusy) return;
    const input = subitemNameRefs.current[targetSubId];
    if (input && !input.disabled) {
      pendingFocusSubitemIdRef.current = null;
      input.focus();
      input.select();
    }
  }, [activeList, collapsedIds, isBusy]);

  const displayError = serverError || localError;
  const topAddPrefix = inputIdPrefix || `${uid}-new`;
  const topAddErrId = `${uid}-add-err`;

  const clearDebounceForLeaf = (leafKey: string) => {
    const existingTimer = debounceTimersRef.current[leafKey];
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
      delete debounceTimersRef.current[leafKey];
    }
  };

  const commitListChange = async (
    nextList: ProjectDeliverable[],
    onSuccess?: () => void
  ): Promise<boolean> => {
    setLocalError(null);
    onClearServerError?.();

    if (mode === 'form') {
      onChange?.(nextList);
      onSuccess?.();
      return true;
    }

    if (!onSaveList || inFlightRef.current) return false;
    inFlightRef.current = true;
    setLocalSaving(true);
    setOptimisticList(nextList);
    try {
      const res = await onSaveList(nextList);
      if (res && typeof res === 'object' && 'ok' in res && !res.ok) {
        setOptimisticList(null);
        setLocalError(res.error || 'Nie udało się zapisać elementów do odbioru.');
        return false;
      }
      setOptimisticList(null);
      onSuccess?.();
      return true;
    } catch (err: any) {
      setOptimisticList(null);
      setLocalError(err?.message || 'Nie udało się zapisać elementów do odbioru.');
      return false;
    } finally {
      inFlightRef.current = false;
      setLocalSaving(false);
    }
  };

  const commitQuickProgress = async (
    deliverableId: string,
    doneCopies: number,
    subitemId?: string
  ): Promise<void> => {
    const leafKey = subitemId ? `${deliverableId}:${subitemId}` : deliverableId;
    clearDebounceForLeaf(leafKey);
    setLocalError(null);
    onClearServerError?.();

    const nextList = applyLocalDeliverableDoneCopies(
      activeList,
      deliverableId,
      doneCopies,
      currentUserName,
      subitemId
    );

    if (mode === 'form') {
      setDraftNumbers((prev) => {
        if (!(leafKey in prev)) return prev;
        const copy = { ...prev };
        delete copy[leafKey];
        return copy;
      });
      setLeafErrors((prev) => {
        if (!(leafKey in prev)) return prev;
        const copy = { ...prev };
        delete copy[leafKey];
        return copy;
      });
      onChange?.(nextList);
      return;
    }

    if (!onQuickProgress || inFlightRef.current) return;
    inFlightRef.current = true;
    lastCommittedRef.current[leafKey] = doneCopies;
    setLocalSaving(true);
    setOptimisticList(nextList);
    try {
      const res = await onQuickProgress(deliverableId, doneCopies, subitemId);
      if (res && typeof res === 'object' && 'ok' in res && !res.ok) {
        setOptimisticList(null);
        delete lastCommittedRef.current[leafKey];
        setLocalError(res.error || 'Nie udało się zapisać postępu wykonania.');
      } else {
        setOptimisticList(null);
        setDraftNumbers((prev) => {
          const copy = { ...prev };
          delete copy[leafKey];
          return copy;
        });
      }
    } catch (err: any) {
      setOptimisticList(null);
      delete lastCommittedRef.current[leafKey];
      setLocalError(err?.message || 'Nie udało się zapisać postępu wykonania.');
    } finally {
      inFlightRef.current = false;
      setLocalSaving(false);
    }
  };

  const handleLeafNumberChange = (
    deliverableId: string,
    maxCopies: number,
    raw: string,
    subitemId?: string
  ) => {
    const leafKey = subitemId ? `${deliverableId}:${subitemId}` : deliverableId;
    setDraftNumbers((prev) => ({ ...prev, [leafKey]: raw }));
    clearDebounceForLeaf(leafKey);

    const check = validateDeliverableNumericDoneCopies(raw, maxCopies);
    if (!check.ok) {
      setLeafErrors((prev) => ({ ...prev, [leafKey]: check.error }));
      return;
    }

    setLeafErrors((prev) => {
      if (!(leafKey in prev)) return prev;
      const copy = { ...prev };
      delete copy[leafKey];
      return copy;
    });

    if (mode === 'form') {
      const nextList = applyLocalDeliverableDoneCopies(
        activeList,
        deliverableId,
        check.value,
        currentUserName,
        subitemId
      );
      onChange?.(nextList);
      return;
    }

    // Tryb immediate: odśwież podgląd natychmiast i wyślij PATCH po krótkiej zwłoce (lub na Enter/blur)
    const nextList = applyLocalDeliverableDoneCopies(
      activeList,
      deliverableId,
      check.value,
      currentUserName,
      subitemId
    );
    setOptimisticList(nextList);
    debounceTimersRef.current[leafKey] = window.setTimeout(() => {
      void commitQuickProgress(deliverableId, check.value, subitemId);
    }, 150);
  };

  const getServerLeafDoneCopies = (deliverableId: string, subitemId?: string): number => {
    const srvItem = normalizedServer.find((d) => d.id === deliverableId);
    if (!srvItem) return 0;
    if (subitemId) {
      const srvSub = srvItem.subitems?.find((s) => s.id === subitemId);
      if (!srvSub) return 0;
      return srvSub.doneCopies ?? (srvSub.isDone ? srvSub.copies : 0);
    }
    return srvItem.doneCopies ?? (srvItem.isDone ? srvItem.copies : 0);
  };

  const handleLeafNumberCommit = (
    deliverableId: string,
    maxCopies: number,
    raw: string,
    subitemId?: string
  ) => {
    const leafKey = subitemId ? `${deliverableId}:${subitemId}` : deliverableId;
    clearDebounceForLeaf(leafKey);
    const check = validateDeliverableNumericDoneCopies(raw, maxCopies);
    if (!check.ok) {
      setLeafErrors((prev) => ({ ...prev, [leafKey]: check.error }));
      return;
    }
    setLeafErrors((prev) => {
      if (!(leafKey in prev)) return prev;
      const copy = { ...prev };
      delete copy[leafKey];
      return copy;
    });

    if (mode === 'form') {
      setDraftNumbers((prev) => {
        const copy = { ...prev };
        delete copy[leafKey];
        return copy;
      });
      onChange?.(
        applyLocalDeliverableDoneCopies(
          activeList,
          deliverableId,
          check.value,
          currentUserName,
          subitemId
        )
      );
      return;
    }

    const currentServerDone = getServerLeafDoneCopies(deliverableId, subitemId);
    const lastSent = lastCommittedRef.current[leafKey];
    if (check.value === currentServerDone && lastSent === undefined) {
      setOptimisticList(null);
      setDraftNumbers((prev) => {
        const copy = { ...prev };
        delete copy[leafKey];
        return copy;
      });
      return;
    }
    if (lastSent === check.value && inFlightRef.current) {
      return;
    }
    void commitQuickProgress(deliverableId, check.value, subitemId);
  };

  const handleAddTopDeliverable = async () => {
    if (!canEdit || isBusy) return;
    const res = validateNewDeliverableDraft({
      name: newName,
      copies: newCopies,
      unit: newUnit,
      notes: newNotes,
      currentItemsCount: activeList.length,
      currentTotalEntries: totalEntries,
    });
    if (!res.ok) {
      setAddError({ field: res.field, message: res.error });
      return;
    }
    setAddError(null);
    const nextList = addDeliverableItem(activeList, {
      name: res.name,
      copies: res.copies,
      unit: res.unit,
      notes: res.notes,
    });
    await commitListChange(nextList, () => {
      setNewName('');
      setNewCopies(String(DELIVERABLE_LIMITS.defaultCopies));
      setNewUnit(DELIVERABLE_LIMITS.defaultUnit);
      setNewNotes('');
    });
  };

  const applyPendingSubDraftsForParent = (
    list: ProjectDeliverable[],
    parentId: string
  ): { ok: true; list: ProjectDeliverable[]; changed: boolean } | { ok: false; key: string; error: string } => {
    const parent = list.find((d) => d.id === parentId);
    if (!parent || !Array.isArray(parent.subitems)) {
      return { ok: true, list, changed: false };
    }
    let nextList = list;
    let changed = false;
    for (const sub of parent.subitems) {
      const subKey = `${parentId}:${sub.id}`;
      const draft = draftSubFields[subKey];
      if (!draft) continue;
      const patch: { name?: string; copies?: number; unit?: string } = {};
      if (draft.name !== undefined) {
        const trimmed = draft.name.trim();
        if (!trimmed) {
          return { ok: false, key: subKey, error: 'Nazwa podkategorii nie może być pusta.' };
        }
        if (trimmed !== sub.name) {
          patch.name = trimmed;
        }
      }
      if (draft.copies !== undefined) {
        const parsed = Number(draft.copies.trim());
        if (
          !draft.copies.trim() ||
          !Number.isInteger(parsed) ||
          parsed < DELIVERABLE_LIMITS.copiesMin ||
          parsed > DELIVERABLE_LIMITS.copiesMax
        ) {
          return {
            ok: false,
            key: subKey,
            error: `Liczba egzemplarzy musi być liczbą całkowitą z zakresu ${DELIVERABLE_LIMITS.copiesMin}–${DELIVERABLE_LIMITS.copiesMax}.`,
          };
        }
        if (parsed !== sub.copies) {
          patch.copies = parsed;
        }
      }
      if (draft.unit !== undefined) {
        const trimmedUnit = draft.unit.trim() || DELIVERABLE_LIMITS.defaultUnit;
        if (trimmedUnit !== sub.unit) {
          patch.unit = trimmedUnit;
        }
      }
      if (Object.keys(patch).length > 0) {
        nextList = updateDeliverableSubitemFields(nextList, parentId, sub.id, patch);
        changed = true;
      }
    }
    return { ok: true, list: nextList, changed };
  };

  const commitSubitemDraft = async (itemId: string, subId: string) => {
    const subKey = `${itemId}:${subId}`;
    const draft = draftSubFields[subKey];
    if (!draft) return;

    const flushed = applyPendingSubDraftsForParent(activeList, itemId);
    if (!flushed.ok) {
      setRowFieldErrors((prev) => ({ ...prev, [flushed.key]: flushed.error }));
      return;
    }

    setRowFieldErrors((prev) => {
      if (!(subKey in prev)) return prev;
      const copy = { ...prev };
      delete copy[subKey];
      return copy;
    });

    if (mode === 'form' || !flushed.changed) {
      setDraftSubFields((prev) => {
        const copy = { ...prev };
        delete copy[subKey];
        return copy;
      });
      return;
    }

    await commitListChange(flushed.list, () => {
      setDraftSubFields((prev) => {
        const copy = { ...prev };
        delete copy[subKey];
        return copy;
      });
    });
  };

  const commitBaseCopiesDraft = async (item: ProjectDeliverable, rawValue: string) => {
    const errKey = `${item.id}:baseCopies`;
    const trimmed = rawValue.trim();
    if (!trimmed) {
      setRowFieldErrors((prev) => {
        if (!(errKey in prev)) return prev;
        const copy = { ...prev };
        delete copy[errKey];
        return copy;
      });
      if (item.baseCopies === undefined) {
        setDraftBaseCopies((prev) => {
          const copy = { ...prev };
          delete copy[item.id];
          return copy;
        });
        return;
      }
      const nextList = updateDeliverableItemFields(activeList, item.id, { baseCopies: undefined });
      await commitListChange(nextList, () => {
        setDraftBaseCopies((prev) => {
          const copy = { ...prev };
          delete copy[item.id];
          return copy;
        });
      });
      return;
    }

    const parsed = Number(trimmed);
    if (
      !Number.isInteger(parsed) ||
      parsed < DELIVERABLE_LIMITS.copiesMin ||
      parsed > DELIVERABLE_LIMITS.copiesMax
    ) {
      setRowFieldErrors((prev) => ({
        ...prev,
        [errKey]: `Ilość sugerowana musi być liczbą całkowitą (${DELIVERABLE_LIMITS.copiesMin}–${DELIVERABLE_LIMITS.copiesMax}).`,
      }));
      return;
    }

    setRowFieldErrors((prev) => {
      if (!(errKey in prev)) return prev;
      const copy = { ...prev };
      delete copy[errKey];
      return copy;
    });
    if (parsed === item.baseCopies) {
      setDraftBaseCopies((prev) => {
        const copy = { ...prev };
        delete copy[item.id];
        return copy;
      });
      return;
    }
    const nextList = updateDeliverableItemFields(activeList, item.id, { baseCopies: parsed });
    await commitListChange(nextList, () => {
      setDraftBaseCopies((prev) => {
        const copy = { ...prev };
        delete copy[item.id];
        return copy;
      });
    });
  };

  const handleAddSubitemDirect = async (parent: ProjectDeliverable) => {
    if (!canEdit || isBusy) return;
    const subCount = parent.subitems?.length || 0;
    if (
      subCount >= DELIVERABLE_LIMITS.maxSubitemsPerItem ||
      totalEntries >= DELIVERABLE_LIMITS.maxTotalEntries
    ) {
      return;
    }

    const flushed = applyPendingSubDraftsForParent(activeList, parent.id);
    if (!flushed.ok) {
      setRowFieldErrors((prev) => ({ ...prev, [flushed.key]: flushed.error }));
      return;
    }

    const latestParent = flushed.list.find((d) => d.id === parent.id) || parent;
    const existingIds = new Set((latestParent.subitems || []).map((s) => s.id));
    const draft = buildNextSubitemDraft(latestParent);
    const nextList = addDeliverableSubitem(flushed.list, parent.id, draft);
    const updatedParent = nextList.find((d) => d.id === parent.id);
    const createdSub = updatedParent?.subitems?.find((s) => !existingIds.has(s.id));

    if (createdSub) {
      pendingFocusSubitemIdRef.current = createdSub.id;
    }
    setCollapsedIds((prev) => ({ ...prev, [parent.id]: false }));
    setDraftSubFields((prev) => {
      const copy = { ...prev };
      for (const key of Object.keys(copy)) {
        if (key.startsWith(`${parent.id}:`)) delete copy[key];
      }
      return copy;
    });

    const ok = await commitListChange(nextList);
    if (!ok) {
      pendingFocusSubitemIdRef.current = null;
    }
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete || !canEdit || isBusy) return;
    const target = pendingDelete;
    const nextList =
      target.kind === 'item'
        ? removeDeliverableItem(activeList, target.itemId)
        : removeDeliverableSubitem(activeList, target.itemId, target.subitemId);
    await commitListChange(nextList, () => {
      setPendingDelete(null);
    });
  };

  const summaryStatus = getDeliverableCompletionStatus(summary.copiesDone, summary.copiesTotal);

  return (
    <div
      id={sectionId}
      className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/60 space-y-3"
    >
      {showHeader && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800 dark:text-slate-100 uppercase tracking-wide">
            <PackageCheck className="w-4 h-4 text-emerald-700 dark:text-emerald-400 shrink-0" aria-hidden="true" />
            <span>
              Elementy do odbioru ({activeList.length}/{DELIVERABLE_LIMITS.maxItems})
            </span>
          </div>

          {activeList.length > 0 && (
            <div className="flex items-center gap-2.5">
              <span
                data-testid="deliverables-summary-label"
                className="font-mono tabular-nums text-xs font-bold text-emerald-800 dark:text-emerald-300"
              >
                {summary.label}
              </span>
              <div
                role="progressbar"
                aria-label="Łączny postęp elementów do odbioru"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={summary.percent}
                className="w-24 bg-slate-200 dark:bg-slate-700 rounded-full h-2 overflow-hidden shrink-0"
              >
                <div
                  style={{ width: `${summary.percent}%` }}
                  className={`h-full transition-all ${
                    summaryStatus === 'done'
                      ? 'bg-emerald-600 dark:bg-emerald-500'
                      : summaryStatus === 'partial'
                        ? 'bg-amber-500 dark:bg-amber-400'
                        : 'bg-sky-500'
                  }`}
                />
              </div>
              <span className="font-mono tabular-nums text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                {summary.percent}%
              </span>
            </div>
          )}
        </div>
      )}

      {displayError && (
        <FormError
          error={displayError}
          onDismiss={() => {
            setLocalError(null);
            onClearServerError?.();
          }}
        />
      )}

      {activeList.length === 0 ? (
        <p className="text-xs text-slate-600 dark:text-slate-400 italic">
          Brak zdefiniowanych elementów do odbioru w tym projekcie.
        </p>
      ) : (
        <ul className="space-y-2.5" aria-label={listAriaLabel}>
          {activeList.map((item, idx) => {
            const subitems = Array.isArray(item.subitems) ? item.subitems : [];
            const hasSubitems = subitems.length > 0;
            const isCollapsed = Boolean(collapsedIds[item.id]);
            const itemDoneCopies = item.doneCopies ?? (item.isDone ? item.copies : 0);
            const itemStatus = getDeliverableCompletionStatus(itemDoneCopies, item.copies);
            const itemPercent = computeDeliverablePercent(itemDoneCopies, item.copies);
            const isConfirmingItemDelete =
              pendingDelete?.kind === 'item' && pendingDelete.itemId === item.id;
            const itemRowErr = rowFieldErrors[item.id];
            const itemRowErrId = `${uid}-row-err-${item.id}`;
            const baseCopiesErr = rowFieldErrors[`${item.id}:baseCopies`];
            const baseCopiesInputId = `${uid}-base-copies-${item.id}`;
            const baseCopiesErrId = `${uid}-base-copies-err-${item.id}`;
            const trancheSelectId = `${uid}-tranche-${item.id}`;
            const linkedTranche = item.trancheId ? trancheById.get(item.trancheId) : undefined;
            const atSubitemLimit =
              subitems.length >= DELIVERABLE_LIMITS.maxSubitemsPerItem ||
              totalEntries >= DELIVERABLE_LIMITS.maxTotalEntries;
            const suggestedNextCopies = suggestSubitemCopies(
              subitems.length === 0 ? { ...item, baseCopies: item.baseCopies ?? item.copies } : item
            );

            return (
              <li
                key={item.id}
                data-testid="deliverable-item-row"
                data-deliverable-id={item.id}
                className="p-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 space-y-2.5"
              >
                {/* Nagłówek i kontrolki pozycji głównej */}
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex items-start gap-2 min-w-0 flex-1">
                    {hasSubitems && (
                      <button
                        type="button"
                        onClick={() =>
                          setCollapsedIds((prev) => ({ ...prev, [item.id]: !prev[item.id] }))
                        }
                        aria-expanded={!isCollapsed}
                        aria-label={
                          isCollapsed
                            ? `Rozwiń podkategorie elementu ${item.name}`
                            : `Zwiń podkategorie elementu ${item.name}`
                        }
                        className="mt-0.5 p-1 rounded border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-600"
                      >
                        {isCollapsed ? (
                          <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
                        ) : (
                          <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                        )}
                      </button>
                    )}

                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        {canEdit && mode === 'form' ? (
                          <>
                            <input
                              type="text"
                              aria-label={`Nazwa elementu ${idx + 1}`}
                              value={item.name}
                              maxLength={DELIVERABLE_LIMITS.nameMax}
                              disabled={isBusy}
                              aria-invalid={itemRowErr ? true : undefined}
                              aria-describedby={itemRowErr ? itemRowErrId : undefined}
                              onChange={(e) => {
                                const val = e.target.value;
                                if (!val.trim()) {
                                  setRowFieldErrors((prev) => ({
                                    ...prev,
                                    [item.id]: 'Nazwa elementu nie może być pusta.',
                                  }));
                                } else {
                                  setRowFieldErrors((prev) => {
                                    if (!(item.id in prev)) return prev;
                                    const copy = { ...prev };
                                    delete copy[item.id];
                                    return copy;
                                  });
                                }
                                onChange?.(
                                  updateDeliverableItemFields(activeList, item.id, { name: val })
                                );
                              }}
                              className={`flex-1 min-w-[160px] border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 rounded px-2 py-1 text-xs font-semibold ${
                                item.isDone
                                  ? 'line-through text-slate-500 dark:text-slate-400'
                                  : 'text-slate-900 dark:text-white'
                              }`}
                            />
                            {!hasSubitems ? (
                              <>
                                <input
                                  type="number"
                                  aria-label={`Liczba egzemplarzy dla ${item.name}`}
                                  min={DELIVERABLE_LIMITS.copiesMin}
                                  max={DELIVERABLE_LIMITS.copiesMax}
                                  disabled={isBusy}
                                  value={item.copies}
                                  onChange={(e) => {
                                    const parsed = Number(e.target.value);
                                    if (
                                      Number.isInteger(parsed) &&
                                      parsed >= DELIVERABLE_LIMITS.copiesMin &&
                                      parsed <= DELIVERABLE_LIMITS.copiesMax
                                    ) {
                                      onChange?.(
                                        updateDeliverableItemFields(activeList, item.id, {
                                          copies: parsed,
                                        })
                                      );
                                    }
                                  }}
                                  className="w-16 border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 rounded px-2 py-1 text-xs font-mono text-slate-900 dark:text-white"
                                />
                                <input
                                  type="text"
                                  aria-label={`Jednostka dla ${item.name}`}
                                  value={item.unit}
                                  maxLength={DELIVERABLE_LIMITS.unitMax}
                                  disabled={isBusy}
                                  onChange={(e) =>
                                    onChange?.(
                                      updateDeliverableItemFields(activeList, item.id, {
                                        unit: e.target.value,
                                      })
                                    )
                                  }
                                  className="w-16 border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 rounded px-2 py-1 text-xs text-slate-900 dark:text-white"
                                />
                              </>
                            ) : (
                              <span
                                title="Wartość wyliczana automatycznie jako suma podkategorii"
                                className="font-mono tabular-nums text-[11px] font-semibold px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200"
                              >
                                Suma: {item.copies} {item.unit}
                              </span>
                            )}
                          </>
                        ) : (
                          <>
                            <span
                              className={`font-semibold text-xs ${
                                item.isDone
                                  ? 'line-through text-slate-500 dark:text-slate-400'
                                  : 'text-slate-900 dark:text-white'
                              }`}
                            >
                              {item.name}
                            </span>
                            <span className="font-mono tabular-nums text-[11px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300">
                              {item.copies} {item.unit}
                            </span>
                          </>
                        )}
                      </div>

                      {itemRowErr && (
                        <p id={itemRowErrId} role="alert" className="text-[11px] font-semibold text-rose-700 dark:text-rose-400">
                          {itemRowErr}
                        </p>
                      )}

                      {item.notes && (
                        <p className="text-[11px] text-slate-600 dark:text-slate-400">{item.notes}</p>
                      )}

                      {/* Element bez podkategorii -> pełne kontrolki liścia; z podkategoriami -> podsumowanie pochodne tylko do odczytu */}
                      {!hasSubitems ? (
                        <LeafCompletionControls
                          leafKey={item.id}
                          name={item.name}
                          copies={item.copies}
                          doneCopies={itemDoneCopies}
                          unit={item.unit}
                          isDone={item.isDone}
                          doneAt={item.doneAt}
                          doneBy={item.doneBy}
                          canEdit={canEdit}
                          isBusy={isBusy}
                          draftNumber={draftNumbers[item.id]}
                          fieldError={leafErrors[item.id]}
                          uid={uid}
                          onToggleAll={(checked) => {
                            void commitQuickProgress(item.id, checked ? item.copies : 0);
                          }}
                          onStep={(delta) => {
                            const nextVal = Math.min(item.copies, Math.max(0, itemDoneCopies + delta));
                            void commitQuickProgress(item.id, nextVal);
                          }}
                          onNumberChange={(raw) =>
                            handleLeafNumberChange(item.id, item.copies, raw)
                          }
                          onNumberCommit={(raw) =>
                            handleLeafNumberCommit(item.id, item.copies, raw)
                          }
                        />
                      ) : (
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pt-0.5">
                          <span className="font-mono tabular-nums text-[11px] font-semibold text-slate-800 dark:text-slate-200">
                            {formatDeliverableProgressText(itemDoneCopies, item.copies, item.unit)}
                          </span>
                          <span className="text-[11px] text-slate-600 dark:text-slate-400">
                            ({subitems.filter((s) => s.isDone).length}/{subitems.length} podkategorii)
                          </span>
                          {itemStatus === 'partial' && (
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-100 dark:bg-amber-950/70 text-amber-900 dark:text-amber-200 border border-amber-300 dark:border-amber-800">
                              Częściowo
                            </span>
                          )}
                          {itemStatus === 'done' && (
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-100 dark:bg-emerald-950/70 text-emerald-900 dark:text-emerald-200 border border-emerald-300 dark:border-emerald-800">
                              Wykonano
                            </span>
                          )}
                          <div className="flex items-center gap-2 min-w-[110px] ml-auto">
                            <div
                              role="progressbar"
                              aria-label={`Postęp elementu nadrzędnego: ${item.name}`}
                              aria-valuemin={0}
                              aria-valuemax={100}
                              aria-valuenow={itemPercent}
                              className="w-20 bg-slate-200 dark:bg-slate-700 rounded-full h-1.5 overflow-hidden shrink-0"
                            >
                              <div
                                style={{ width: `${itemPercent}%` }}
                                className={`h-full transition-all ${
                                  itemStatus === 'done'
                                    ? 'bg-emerald-600 dark:bg-emerald-500'
                                    : itemStatus === 'partial'
                                      ? 'bg-amber-500 dark:bg-amber-400'
                                      : 'bg-slate-400 dark:bg-slate-600'
                                }`}
                              />
                            </div>
                            <span className="font-mono tabular-nums text-[11px] font-semibold text-slate-700 dark:text-slate-300 w-9 text-right">
                              {itemPercent}%
                            </span>
                          </div>
                        </div>
                      )}
                      {/* Ilość sugerowana dla podkategorii (baseCopies) i powiązanie z transzą płatności */}
                      {(hasSubitems || canEdit || Boolean(item.trancheId)) && (
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 pt-1 text-[11px]">
                          {hasSubitems && (
                            <div className="flex flex-wrap items-center gap-1.5">
                              {canEdit ? (
                                <>
                                  <label
                                    htmlFor={baseCopiesInputId}
                                    className="font-medium text-slate-700 dark:text-slate-300"
                                  >
                                    Ilość sugerowana dla podkategorii:
                                  </label>
                                  <input
                                    id={baseCopiesInputId}
                                    type="number"
                                    min={DELIVERABLE_LIMITS.copiesMin}
                                    max={DELIVERABLE_LIMITS.copiesMax}
                                    step={1}
                                    disabled={isBusy}
                                    value={
                                      draftBaseCopies[item.id] ??
                                      (item.baseCopies !== undefined ? String(item.baseCopies) : '')
                                    }
                                    placeholder={String(suggestedNextCopies)}
                                    aria-invalid={baseCopiesErr ? true : undefined}
                                    aria-describedby={baseCopiesErr ? baseCopiesErrId : undefined}
                                    onChange={(e) => {
                                      const raw = e.target.value;
                                      setDraftBaseCopies((prev) => ({ ...prev, [item.id]: raw }));
                                      if (mode === 'form') {
                                        void commitBaseCopiesDraft(item, raw);
                                      }
                                    }}
                                    onBlur={(e) => {
                                      void commitBaseCopiesDraft(item, e.target.value);
                                    }}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter') {
                                        e.preventDefault();
                                        void commitBaseCopiesDraft(item, (e.target as HTMLInputElement).value);
                                      }
                                    }}
                                    className="w-16 border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 rounded px-2 py-0.5 text-xs font-mono text-slate-900 dark:text-white disabled:opacity-50"
                                  />
                                </>
                              ) : (
                                item.baseCopies !== undefined && (
                                  <span className="text-slate-600 dark:text-slate-400">
                                    Ilość sugerowana dla podkategorii:{' '}
                                    <strong className="font-mono text-slate-800 dark:text-slate-200">
                                      {item.baseCopies}
                                    </strong>
                                  </span>
                                )
                              )}
                              {baseCopiesErr && (
                                <span
                                  id={baseCopiesErrId}
                                  role="alert"
                                  className="text-[11px] font-semibold text-rose-700 dark:text-rose-400"
                                >
                                  {baseCopiesErr}
                                </span>
                              )}
                            </div>
                          )}

                          {canEdit ? (
                            <div className="flex flex-wrap items-center gap-1.5">
                              <label
                                htmlFor={trancheSelectId}
                                className="font-medium text-slate-700 dark:text-slate-300"
                              >
                                Transza płatności:
                              </label>
                              <select
                                id={trancheSelectId}
                                value={item.trancheId || ''}
                                disabled={isBusy || tranchesList.length === 0}
                                onChange={(e) => {
                                  const nextTrancheId = e.target.value || undefined;
                                  const nextList = updateDeliverableItemFields(activeList, item.id, {
                                    trancheId: nextTrancheId,
                                  });
                                  void commitListChange(nextList);
                                }}
                                className="max-w-[260px] border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 rounded px-2 py-0.5 text-xs text-slate-900 dark:text-white disabled:opacity-60"
                              >
                                <option value="">— brak —</option>
                                {tranchesList.map((tranche) => (
                                  <option key={tranche.id} value={tranche.id}>
                                    {formatTrancheOptionLabel(tranche)}
                                  </option>
                                ))}
                                {item.trancheId && !linkedTranche && (
                                  <option value={item.trancheId}>
                                    Powiązana transza ({item.trancheId})
                                  </option>
                                )}
                              </select>
                              {tranchesList.length === 0 && (
                                <span className="text-[10px] text-slate-600 dark:text-slate-400">
                                  Dodaj transzę w finansach projektu
                                </span>
                              )}
                            </div>
                          ) : (
                            (linkedTranche || item.trancheId) && (
                              <div className="flex items-center gap-1.5 text-slate-700 dark:text-slate-300">
                                <span>Transza płatności:</span>
                                <span className="font-semibold text-slate-900 dark:text-white">
                                  {linkedTranche
                                    ? formatTrancheOptionLabel(linkedTranche)
                                    : 'Powiązana z transzą płatności'}
                                </span>
                              </div>
                            )
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  {canEdit && (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        disabled={idx === 0 || isBusy}
                        onClick={() =>
                          void commitListChange(moveDeliverableItem(activeList, idx, -1))
                        }
                        aria-label={`Przesuń element "${item.name}" w górę`}
                        className="p-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
                      >
                        <ArrowUp className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        disabled={idx === activeList.length - 1 || isBusy}
                        onClick={() =>
                          void commitListChange(moveDeliverableItem(activeList, idx, 1))
                        }
                        aria-label={`Przesuń element "${item.name}" w dół`}
                        className="p-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
                      >
                        <ArrowDown className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => setPendingDelete({ kind: 'item', itemId: item.id })}
                        aria-label={`Usuń element "${item.name}"`}
                        className="p-1 rounded border border-rose-200 dark:border-rose-900/50 bg-white dark:bg-slate-900 text-rose-700 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/50 disabled:opacity-40"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  )}
                </div>

                {/* Potwierdzenie usunięcia elementu w oknie */}
                {canEdit && isConfirmingItemDelete && (
                  <div className="p-2.5 rounded-lg border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="text-rose-900 dark:text-rose-200 font-medium">
                      {hasSubitems
                        ? `Czy na pewno usunąć element „${item.name}” wraz z ${subitems.length} podkategoriami?`
                        : `Czy na pewno usunąć element „${item.name}”?`}
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => setPendingDelete(null)}
                        className="px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 font-semibold"
                      >
                        Anuluj
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleConfirmDelete()}
                        aria-label={`Potwierdź usunięcie elementu ${item.name}`}
                        className="px-2.5 py-1 rounded bg-rose-700 hover:bg-rose-800 text-white font-semibold disabled:opacity-50"
                      >
                        Potwierdź usunięcie
                      </button>
                    </div>
                  </div>
                )}

                {/* Wcięta lista podkategorii + bezpośrednie dodawanie kolejnych */}
                {hasSubitems && !isCollapsed && (
                  <div className="pl-5 sm:pl-7 border-l-2 border-slate-200 dark:border-slate-700 space-y-2">
                    <ul
                      className="space-y-2"
                      aria-label={`Podkategorie elementu ${item.name}`}
                    >
                      {subitems.map((sub, subIdx) => {
                        const subKey = `${item.id}:${sub.id}`;
                        const subDoneCopies = sub.doneCopies ?? (sub.isDone ? sub.copies : 0);
                        const isConfirmingSubDelete =
                          pendingDelete?.kind === 'subitem' &&
                          pendingDelete.itemId === item.id &&
                          pendingDelete.subitemId === sub.id;
                        const subRowErr = rowFieldErrors[subKey];
                        const subRowErrId = `${uid}-subrow-err-${sub.id}`;
                        const subDraft = draftSubFields[subKey];
                        const displaySubName = subDraft?.name !== undefined ? subDraft.name : sub.name;
                        const displaySubCopies =
                          subDraft?.copies !== undefined ? subDraft.copies : String(sub.copies);
                        const displaySubUnit = subDraft?.unit !== undefined ? subDraft.unit : sub.unit;

                        return (
                          <li
                            key={sub.id}
                            data-testid="deliverable-subitem-row"
                            data-deliverable-id={item.id}
                            data-subitem-id={sub.id}
                            className="p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/80 dark:bg-slate-800/40 space-y-1.5"
                          >
                            <div className="flex flex-wrap items-start justify-between gap-2">
                              <div className="min-w-0 flex-1 space-y-1.5">
                                <div className="flex flex-wrap items-center gap-2">
                                  {canEdit ? (
                                    <>
                                      <input
                                        ref={(el) => {
                                          if (el) {
                                            subitemNameRefs.current[sub.id] = el;
                                          } else {
                                            delete subitemNameRefs.current[sub.id];
                                          }
                                        }}
                                        type="text"
                                        aria-label={`Nazwa podkategorii ${subIdx + 1} elementu ${item.name}`}
                                        value={displaySubName}
                                        maxLength={DELIVERABLE_LIMITS.nameMax}
                                        disabled={isBusy}
                                        aria-invalid={subRowErr ? true : undefined}
                                        aria-describedby={subRowErr ? subRowErrId : undefined}
                                        onChange={(e) => {
                                          const val = e.target.value;
                                          setDraftSubFields((prev) => ({
                                            ...prev,
                                            [subKey]: { ...prev[subKey], name: val },
                                          }));
                                          if (!val.trim()) {
                                            setRowFieldErrors((prev) => ({
                                              ...prev,
                                              [subKey]: 'Nazwa podkategorii nie może być pusta.',
                                            }));
                                          } else {
                                            setRowFieldErrors((prev) => {
                                              if (!(subKey in prev)) return prev;
                                              const copy = { ...prev };
                                              delete copy[subKey];
                                              return copy;
                                            });
                                            if (mode === 'form') {
                                              onChange?.(
                                                updateDeliverableSubitemFields(
                                                  activeList,
                                                  item.id,
                                                  sub.id,
                                                  { name: val }
                                                )
                                              );
                                            }
                                          }
                                        }}
                                        onBlur={(e) => {
                                          if (
                                            e.relatedTarget instanceof HTMLElement &&
                                            e.relatedTarget.getAttribute('data-add-subitem-for') === item.id
                                          ) {
                                            return;
                                          }
                                          void commitSubitemDraft(item.id, sub.id);
                                        }}
                                        onKeyDown={(e) => {
                                          if (e.key === 'Enter') {
                                            e.preventDefault();
                                            void handleAddSubitemDirect(item);
                                          }
                                        }}
                                        className={`flex-1 min-w-[140px] border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 rounded px-2 py-1 text-xs font-medium ${
                                          sub.isDone
                                            ? 'line-through text-slate-500 dark:text-slate-400'
                                            : 'text-slate-900 dark:text-white'
                                        }`}
                                      />
                                      <input
                                        type="number"
                                        aria-label={`Liczba egzemplarzy podkategorii ${sub.name}`}
                                        min={DELIVERABLE_LIMITS.copiesMin}
                                        max={DELIVERABLE_LIMITS.copiesMax}
                                        disabled={isBusy}
                                        value={displaySubCopies}
                                        onChange={(e) => {
                                          const raw = e.target.value;
                                          setDraftSubFields((prev) => ({
                                            ...prev,
                                            [subKey]: { ...prev[subKey], copies: raw },
                                          }));
                                          const parsed = Number(raw);
                                          if (
                                            raw.trim() &&
                                            Number.isInteger(parsed) &&
                                            parsed >= DELIVERABLE_LIMITS.copiesMin &&
                                            parsed <= DELIVERABLE_LIMITS.copiesMax
                                          ) {
                                            setRowFieldErrors((prev) => {
                                              if (!(subKey in prev)) return prev;
                                              const copy = { ...prev };
                                              delete copy[subKey];
                                              return copy;
                                            });
                                            if (mode === 'form') {
                                              onChange?.(
                                                updateDeliverableSubitemFields(
                                                  activeList,
                                                  item.id,
                                                  sub.id,
                                                  { copies: parsed }
                                                )
                                              );
                                            }
                                          }
                                        }}
                                        onBlur={(e) => {
                                          if (
                                            e.relatedTarget instanceof HTMLElement &&
                                            e.relatedTarget.getAttribute('data-add-subitem-for') === item.id
                                          ) {
                                            return;
                                          }
                                          void commitSubitemDraft(item.id, sub.id);
                                        }}
                                        onKeyDown={(e) => {
                                          if (e.key === 'Enter') {
                                            e.preventDefault();
                                            void commitSubitemDraft(item.id, sub.id);
                                          }
                                        }}
                                        className="w-16 border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 rounded px-2 py-1 text-xs font-mono text-slate-900 dark:text-white"
                                      />
                                      <input
                                        type="text"
                                        aria-label={`Jednostka podkategorii ${sub.name}`}
                                        value={displaySubUnit}
                                        maxLength={DELIVERABLE_LIMITS.unitMax}
                                        disabled={isBusy}
                                        onChange={(e) => {
                                          const val = e.target.value;
                                          setDraftSubFields((prev) => ({
                                            ...prev,
                                            [subKey]: { ...prev[subKey], unit: val },
                                          }));
                                          if (mode === 'form') {
                                            onChange?.(
                                              updateDeliverableSubitemFields(
                                                activeList,
                                                item.id,
                                                sub.id,
                                                { unit: val }
                                              )
                                            );
                                          }
                                        }}
                                        onBlur={(e) => {
                                          if (
                                            e.relatedTarget instanceof HTMLElement &&
                                            e.relatedTarget.getAttribute('data-add-subitem-for') === item.id
                                          ) {
                                            return;
                                          }
                                          void commitSubitemDraft(item.id, sub.id);
                                        }}
                                        onKeyDown={(e) => {
                                          if (e.key === 'Enter') {
                                            e.preventDefault();
                                            void commitSubitemDraft(item.id, sub.id);
                                          }
                                        }}
                                        className="w-16 border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 rounded px-2 py-1 text-xs text-slate-900 dark:text-white"
                                      />
                                    </>
                                  ) : (
                                    <>
                                      <span
                                        className={`font-medium text-xs ${
                                          sub.isDone
                                            ? 'line-through text-slate-500 dark:text-slate-400'
                                            : 'text-slate-900 dark:text-white'
                                        }`}
                                      >
                                        {sub.name}
                                      </span>
                                      <span className="font-mono tabular-nums text-[11px] px-1.5 py-0.5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300">
                                        {sub.copies} {sub.unit}
                                      </span>
                                    </>
                                  )}
                                </div>

                                {subRowErr && (
                                  <p id={subRowErrId} role="alert" className="text-[11px] font-semibold text-rose-700 dark:text-rose-400">
                                    {subRowErr}
                                  </p>
                                )}

                                <LeafCompletionControls
                                  leafKey={subKey}
                                  name={sub.name}
                                  copies={sub.copies}
                                  doneCopies={subDoneCopies}
                                  unit={sub.unit}
                                  isDone={sub.isDone}
                                  doneAt={sub.doneAt}
                                  doneBy={sub.doneBy}
                                  canEdit={canEdit}
                                  isBusy={isBusy}
                                  draftNumber={draftNumbers[subKey]}
                                  fieldError={leafErrors[subKey]}
                                  uid={uid}
                                  onToggleAll={(checked) => {
                                    void commitQuickProgress(
                                      item.id,
                                      checked ? sub.copies : 0,
                                      sub.id
                                    );
                                  }}
                                  onStep={(delta) => {
                                    const nextVal = Math.min(
                                      sub.copies,
                                      Math.max(0, subDoneCopies + delta)
                                    );
                                    void commitQuickProgress(item.id, nextVal, sub.id);
                                  }}
                                  onNumberChange={(raw) =>
                                    handleLeafNumberChange(item.id, sub.copies, raw, sub.id)
                                  }
                                  onNumberCommit={(raw) =>
                                    handleLeafNumberCommit(item.id, sub.copies, raw, sub.id)
                                  }
                                />
                              </div>

                              {canEdit && (
                                <div className="flex items-center gap-1 shrink-0">
                                  <button
                                    type="button"
                                    disabled={subIdx === 0 || isBusy}
                                    onClick={() =>
                                      void commitListChange(
                                        moveDeliverableSubitem(activeList, item.id, subIdx, -1)
                                      )
                                    }
                                    aria-label={`Przesuń podkategorię "${sub.name}" w górę`}
                                    className="p-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
                                  >
                                    <ArrowUp className="w-3 h-3" aria-hidden="true" />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={subIdx === subitems.length - 1 || isBusy}
                                    onClick={() =>
                                      void commitListChange(
                                        moveDeliverableSubitem(activeList, item.id, subIdx, 1)
                                      )
                                    }
                                    aria-label={`Przesuń podkategorię "${sub.name}" w dół`}
                                    className="p-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
                                  >
                                    <ArrowDown className="w-3 h-3" aria-hidden="true" />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() =>
                                      setPendingDelete({
                                        kind: 'subitem',
                                        itemId: item.id,
                                        subitemId: sub.id,
                                      })
                                    }
                                    aria-label={`Usuń podkategorię "${sub.name}"`}
                                    className="p-1 rounded border border-rose-200 dark:border-rose-900/50 bg-white dark:bg-slate-900 text-rose-700 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/50 disabled:opacity-40"
                                  >
                                    <Trash2 className="w-3 h-3" aria-hidden="true" />
                                  </button>
                                </div>
                              )}
                            </div>

                            {canEdit && isConfirmingSubDelete && (
                              <div className="p-2 rounded border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 flex flex-wrap items-center justify-between gap-2 text-xs">
                                <span className="text-rose-900 dark:text-rose-200 font-medium">
                                  Czy na pewno usunąć podkategorię „{sub.name}”?
                                </span>
                                <div className="flex items-center gap-2">
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => setPendingDelete(null)}
                                    className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 font-semibold"
                                  >
                                    Anuluj
                                  </button>
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => void handleConfirmDelete()}
                                    aria-label={`Potwierdź usunięcie podkategorii ${sub.name}`}
                                    className="px-2 py-0.5 rounded bg-rose-700 hover:bg-rose-800 text-white font-semibold disabled:opacity-50"
                                  >
                                    Potwierdź usunięcie
                                  </button>
                                </div>
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </ul>

                    {canEdit && (
                      <div className="pt-1 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            data-add-subitem-for={item.id}
                            disabled={isBusy || atSubitemLimit}
                            onClick={() => void handleAddSubitemDirect(item)}
                            aria-label={`Dodaj kolejną podkategorię do: ${item.name}`}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-sky-200 dark:border-sky-800 bg-sky-50 dark:bg-sky-950/40 text-[11px] font-semibold text-sky-800 dark:text-sky-200 hover:bg-sky-100 dark:hover:bg-sky-900/60 disabled:opacity-40 transition-colors"
                          >
                            <Plus className="w-3 h-3" aria-hidden="true" />
                            <span>Dodaj kolejną podkategorię</span>
                          </button>
                          <span className="font-mono tabular-nums text-[11px] text-slate-600 dark:text-slate-400">
                            {subitems.length}/{DELIVERABLE_LIMITS.maxSubitemsPerItem} podkategorii
                          </span>
                        </div>
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">
                          {atSubitemLimit
                            ? subitems.length >= DELIVERABLE_LIMITS.maxSubitemsPerItem
                              ? `Osiągnięto limit ${DELIVERABLE_LIMITS.maxSubitemsPerItem} podkategorii.`
                              : `Osiągnięto łączny limit ${DELIVERABLE_LIMITS.maxTotalEntries} pozycji.`
                            : `Sugerowana ilość jak w kategorii głównej: ${suggestedNextCopies}`}
                        </span>
                      </div>
                    )}
                  </div>
                )}

                {/* Przycisk dodawania podkategorii pod elementem (gdy brak podkategorii lub gdy lista jest zwinięta) */}
                {canEdit && (!hasSubitems || isCollapsed) && (
                  <div className="pt-1 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        data-add-subitem-for={item.id}
                        disabled={isBusy || atSubitemLimit}
                        onClick={() => void handleAddSubitemDirect(item)}
                        aria-label={
                          hasSubitems
                            ? `Dodaj kolejną podkategorię do: ${item.name}`
                            : `Dodaj podkategorię do: ${item.name}`
                        }
                        className="inline-flex items-center gap-1 text-[11px] font-semibold text-sky-700 dark:text-sky-300 hover:text-sky-900 dark:hover:text-sky-200 disabled:opacity-40"
                      >
                        <Plus className="w-3 h-3" aria-hidden="true" />
                        <span>{hasSubitems ? 'Dodaj kolejną podkategorię' : 'Dodaj podkategorię'}</span>
                      </button>
                      {hasSubitems && (
                        <span className="font-mono tabular-nums text-[11px] text-slate-600 dark:text-slate-400">
                          {subitems.length}/{DELIVERABLE_LIMITS.maxSubitemsPerItem} podkategorii
                        </span>
                      )}
                    </div>
                    <span className="text-[11px] text-slate-600 dark:text-slate-400">
                      {atSubitemLimit
                        ? subitems.length >= DELIVERABLE_LIMITS.maxSubitemsPerItem
                          ? `Osiągnięto limit ${DELIVERABLE_LIMITS.maxSubitemsPerItem} podkategorii.`
                          : `Osiągnięto łączny limit ${DELIVERABLE_LIMITS.maxTotalEntries} pozycji.`
                        : `Sugerowana ilość jak w kategorii głównej: ${suggestedNextCopies}`}
                    </span>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {/* Dodawanie nowego elementu głównego */}
      {canEdit && (
        <div className="space-y-1.5 pt-2 border-t border-slate-200 dark:border-slate-800">
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
            <input
              id={`${topAddPrefix}-name`}
              type="text"
              aria-label="Nazwa nowego elementu do odbioru"
              value={newName}
              maxLength={DELIVERABLE_LIMITS.nameMax}
              disabled={isBusy}
              aria-invalid={
                addError && (addError.field === 'name' || addError.field === 'limit')
                  ? true
                  : undefined
              }
              aria-describedby={addError ? topAddErrId : undefined}
              onChange={(e) => {
                setNewName(e.target.value);
                if (addError) setAddError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleAddTopDeliverable();
                }
              }}
              placeholder="Nazwa elementu do odbioru (np. Projekt architektoniczno-budowlany)"
              className="sm:col-span-6 border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-white"
            />
            <input
              id={`${topAddPrefix}-copies`}
              type="number"
              aria-label="Liczba egzemplarzy nowego elementu"
              min={DELIVERABLE_LIMITS.copiesMin}
              max={DELIVERABLE_LIMITS.copiesMax}
              disabled={isBusy}
              value={newCopies}
              aria-invalid={addError?.field === 'copies' ? true : undefined}
              aria-describedby={addError ? topAddErrId : undefined}
              onChange={(e) => {
                setNewCopies(e.target.value);
                if (addError) setAddError(null);
              }}
              className="sm:col-span-2 border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 rounded px-2 py-1.5 text-xs font-mono text-slate-900 dark:text-white"
            />
            <input
              id={`${topAddPrefix}-unit`}
              type="text"
              aria-label="Jednostka nowego elementu"
              value={newUnit}
              maxLength={DELIVERABLE_LIMITS.unitMax}
              disabled={isBusy}
              aria-invalid={addError?.field === 'unit' ? true : undefined}
              aria-describedby={addError ? topAddErrId : undefined}
              onChange={(e) => {
                setNewUnit(e.target.value);
                if (addError) setAddError(null);
              }}
              placeholder="egz."
              className="sm:col-span-2 border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 rounded px-2 py-1.5 text-xs text-slate-900 dark:text-white"
            />
            <button
              type="button"
              disabled={
                isBusy ||
                activeList.length >= DELIVERABLE_LIMITS.maxItems ||
                totalEntries >= DELIVERABLE_LIMITS.maxTotalEntries
              }
              onClick={() => void handleAddTopDeliverable()}
              className="sm:col-span-2 inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded bg-sky-700 hover:bg-sky-800 disabled:opacity-50 text-white font-semibold text-xs transition-colors"
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Dodaj</span>
            </button>
          </div>
          {addError && (
            <p
              id={topAddErrId}
              role="alert"
              className="text-[11px] font-semibold text-rose-700 dark:text-rose-400"
            >
              {addError.message}
            </p>
          )}
        </div>
      )}
    </div>
  );
};
