import React, { useMemo, useState } from 'react';
import {
  FileText,
  Plus,
  Pencil,
  Trash2,
  AlertTriangle,
  Calendar,
  DollarSign,
  Check,
  X,
} from 'lucide-react';
import type { ContractAnnex } from '../../types';
import {
  MAX_CONTRACT_DURATION_DAYS,
  isValidContractDate,
  sortContractAnnexes,
  validateContractAnnexInput,
  type ContractTrancheMismatchInfo,
} from '../../utils/contractAnnexes';
import {
  calculateDueDateFromDuration,
  calculateDurationDays,
} from '../../utils/deadlines';
import { formatMoney, parseMoney } from '../../utils/money';

interface ContractAnnexesEditorProps {
  contractDate: string;
  annexes: ContractAnnex[];
  onChange: (next: ContractAnnex[]) => void;
  canViewFinance: boolean;
  canEditFinance: boolean;
  valueFromMilestones?: boolean;
  disabled?: boolean;
  originalDueDate?: string;
  originalDurationDays?: number;
  effectiveDueDate?: string;
  effectiveDurationDays?: number;
  originalValueNet?: number;
  effectiveValueNet?: number;
  effectiveValueGross?: number;
  trancheMismatch?: ContractTrancheMismatchInfo | null;
}

export const ContractAnnexesEditor: React.FC<ContractAnnexesEditorProps> = ({
  contractDate,
  annexes,
  onChange,
  canViewFinance,
  canEditFinance,
  valueFromMilestones = false,
  disabled = false,
  originalDueDate,
  originalDurationDays,
  effectiveDueDate,
  effectiveDurationDays,
  originalValueNet,
  effectiveValueNet,
  effectiveValueGross,
  trancheMismatch,
}) => {
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [number, setNumber] = useState('');
  const [date, setDate] = useState('');
  const [newDurationDaysStr, setNewDurationDaysStr] = useState('');
  const [newDueDate, setNewDueDate] = useState('');
  const [newValueNetStr, setNewValueNetStr] = useState('');
  const [notes, setNotes] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const hasValidContractDate = isValidContractDate(contractDate);

  const sortedAnnexes = useMemo(() => sortContractAnnexes(annexes), [annexes]);

  const resetForm = () => {
    setIsFormOpen(false);
    setEditingId(null);
    setNumber('');
    setDate('');
    setNewDurationDaysStr('');
    setNewDueDate('');
    setNewValueNetStr('');
    setNotes('');
    setFormError(null);
  };

  const openAddForm = () => {
    if (!hasValidContractDate || disabled) return;
    setEditingId(null);
    setNumber(`Aneks nr ${annexes.length + 1}`);
    setDate(contractDate);
    setNewDurationDaysStr('');
    setNewDueDate('');
    setNewValueNetStr('');
    setNotes('');
    setFormError(null);
    setConfirmDeleteId(null);
    setIsFormOpen(true);
  };

  const openEditForm = (annex: ContractAnnex) => {
    if (disabled) return;
    setEditingId(annex.id);
    setNumber(annex.number);
    setDate(annex.date);
    const initDue = annex.newDueDate || '';
    const initDur =
      annex.newDurationDays !== undefined
        ? String(annex.newDurationDays)
        : initDue && hasValidContractDate
        ? String(calculateDurationDays(contractDate, initDue))
        : '';
    setNewDurationDaysStr(initDur);
    setNewDueDate(
      initDue ||
        (annex.newDurationDays !== undefined && hasValidContractDate
          ? calculateDueDateFromDuration(contractDate, annex.newDurationDays)
          : '')
    );
    setNewValueNetStr(
      annex.newValueNet !== undefined && annex.newValueNet !== null
        ? String(annex.newValueNet)
        : ''
    );
    setNotes(annex.notes || '');
    setFormError(null);
    setConfirmDeleteId(null);
    setIsFormOpen(true);
  };

  const handleAnnexDurationChange = (raw: string) => {
    setNewDurationDaysStr(raw);
    setFormError(null);
    const trimmed = raw.trim();
    if (!trimmed) {
      setNewDueDate('');
      return;
    }
    const parsed = Number(trimmed);
    if (
      hasValidContractDate &&
      Number.isFinite(parsed) &&
      Number.isInteger(parsed) &&
      parsed >= 0 &&
      parsed <= MAX_CONTRACT_DURATION_DAYS
    ) {
      setNewDueDate(calculateDueDateFromDuration(contractDate, parsed));
    }
  };

  const handleAnnexDueDateChange = (nextDue: string) => {
    setNewDueDate(nextDue);
    setFormError(null);
    if (!nextDue) {
      setNewDurationDaysStr('');
      return;
    }
    if (hasValidContractDate && isValidContractDate(nextDue) && nextDue >= contractDate) {
      setNewDurationDaysStr(String(calculateDurationDays(contractDate, nextDue)));
    }
  };

  const handleSaveAnnex = () => {
    const trimmedVal = newValueNetStr.trim();
    let rawValueNet: number | string | undefined;
    if (canEditFinance && !valueFromMilestones && trimmedVal !== '') {
      const parsed = parseMoney(trimmedVal);
      if (parsed === null || parsed < 0) {
        setFormError(
          'Nowa kwota netto umowy musi być poprawną liczbą nieujemną (maks. 2 miejsca po przecinku).'
        );
        return;
      }
      rawValueNet = parsed;
    }

    const existingAnnex = editingId ? annexes.find((a) => a.id === editingId) : undefined;
    const preservedValueNet =
      !canEditFinance && existingAnnex?.newValueNet !== undefined
        ? existingAnnex.newValueNet
        : rawValueNet;

    const trimmedDur = newDurationDaysStr.trim();
    const validation = validateContractAnnexInput(
      {
        id: editingId || undefined,
        number,
        date,
        newDurationDays: trimmedDur !== '' ? Number(trimmedDur) : undefined,
        newDueDate: newDueDate.trim() || undefined,
        newValueNet: preservedValueNet,
        notes: notes.trim() || undefined,
      },
      {
        contractDate,
        valueFromMilestones,
        existingAnnexes: annexes,
        editingAnnexId: editingId,
      }
    );

    if (!validation.ok) {
      setFormError(validation.error);
      return;
    }

    const nextAnnex: ContractAnnex = {
      ...validation.annex,
      id:
        editingId ||
        (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? `anx-${crypto.randomUUID()}`
          : `anx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
      createdAt: existingAnnex?.createdAt || new Date().toISOString(),
    };

    if (editingId) {
      onChange(annexes.map((a) => (a.id === editingId ? nextAnnex : a)));
    } else {
      onChange([...annexes, nextAnnex]);
    }
    resetForm();
  };

  const handleDeleteConfirm = (id: string) => {
    onChange(annexes.filter((a) => a.id !== id));
    setConfirmDeleteId(null);
    if (editingId === id) {
      resetForm();
    }
  };

  return (
    <section
      data-testid="contract-annexes-section"
      aria-labelledby="contract-annexes-heading"
      className="p-3 bg-indigo-50/50 dark:bg-indigo-950/20 border border-indigo-200 dark:border-indigo-900/50 rounded-lg space-y-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3
          id="contract-annexes-heading"
          className="font-semibold text-indigo-950 dark:text-indigo-200 text-[11px] uppercase tracking-wide flex items-center gap-1.5"
        >
          <FileText className="w-3.5 h-3.5 text-indigo-700 dark:text-indigo-400" aria-hidden="true" />
          <span>Aneksy do umowy ({annexes.length})</span>
        </h3>
        <button
          type="button"
          data-testid="contract-annex-add-btn"
          disabled={disabled || !hasValidContractDate}
          onClick={openAddForm}
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded text-[11px] font-semibold bg-indigo-700 hover:bg-indigo-800 text-white disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          <Plus className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Dodaj aneks</span>
        </button>
      </div>

      {!hasValidContractDate && (
        <p
          data-testid="contract-annex-requires-date-note"
          className="text-[11px] text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 rounded px-2.5 py-1.5"
        >
          Aby dodać aneks do umowy, uzupełnij najpierw pole „Data umowy”.
        </p>
      )}

      {annexes.length > 0 && (
        <div
          data-testid="contract-effective-summary"
          className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px] bg-white dark:bg-slate-900 border border-indigo-200/80 dark:border-indigo-900/50 rounded px-2.5 py-2"
        >
          <div>
            <span className="text-slate-600 dark:text-slate-400 block">
              Termin zakończenia (pierwotny → obowiązujący)
            </span>
            <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
              {originalDueDate || '—'}
              {originalDurationDays !== undefined ? ` (${originalDurationDays} dni)` : ''} →{' '}
              {effectiveDueDate || '—'}
              {effectiveDurationDays !== undefined ? ` (${effectiveDurationDays} dni)` : ''}
            </span>
          </div>
          {canViewFinance && (
            <div>
              <span className="text-slate-600 dark:text-slate-400 block">
                Kwota netto umowy (pierwotna → obowiązująca)
              </span>
              <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                {originalValueNet !== undefined ? `${formatMoney(originalValueNet)} PLN` : '—'} →{' '}
                {effectiveValueNet !== undefined ? `${formatMoney(effectiveValueNet)} PLN` : '—'}
                {effectiveValueGross !== undefined && (
                  <span className="text-slate-600 dark:text-slate-400 font-normal">
                    {' '}
                    ({formatMoney(effectiveValueGross)} brutto)
                  </span>
                )}
              </span>
            </div>
          )}
        </div>
      )}

      {canViewFinance && trancheMismatch && (
        <div
          role="alert"
          data-testid="contract-tranche-mismatch-warning"
          className="flex items-start gap-2 text-[11px] text-amber-900 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 rounded px-2.5 py-2"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 text-amber-700 dark:text-amber-400 mt-0.5" aria-hidden="true" />
          <span>{trancheMismatch.message}</span>
        </div>
      )}

      {isFormOpen && (
        <div
          data-testid="contract-annex-form"
          className="p-2.5 bg-white dark:bg-slate-900 border border-indigo-300 dark:border-indigo-700 rounded space-y-2.5"
        >
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold text-slate-900 dark:text-slate-100">
              {editingId ? 'Edytuj aneks do umowy' : 'Nowy aneks do umowy'}
            </span>
            <button
              type="button"
              onClick={resetForm}
              aria-label="Zamknij formularz aneksu"
              className="p-0.5 text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div>
              <label
                htmlFor="contract-annex-number-input"
                className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1"
              >
                Numer aneksu *
              </label>
              <input
                id="contract-annex-number-input"
                data-testid="contract-annex-number-input"
                type="text"
                value={number}
                onChange={(e) => {
                  setNumber(e.target.value);
                  setFormError(null);
                }}
                maxLength={100}
                placeholder="np. Aneks nr 1/2026"
                className="w-full bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded px-2 py-1 text-xs text-slate-900 dark:text-white"
              />
            </div>

            <div>
              <label
                htmlFor="contract-annex-date-input"
                className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1"
              >
                Data aneksu *
              </label>
              <input
                id="contract-annex-date-input"
                data-testid="contract-annex-date-input"
                type="date"
                min={hasValidContractDate ? contractDate : undefined}
                value={date}
                onChange={(e) => {
                  setDate(e.target.value);
                  setFormError(null);
                }}
                className="w-full bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded px-2 py-1 text-xs text-slate-900 dark:text-white font-mono"
              />
            </div>

            <div>
              <label
                htmlFor="contract-annex-duration-input"
                className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1"
              >
                Nowy czas trwania umowy (dni)
              </label>
              <div className="flex items-center gap-1.5">
                <input
                  id="contract-annex-duration-input"
                  data-testid="contract-annex-duration-input"
                  type="number"
                  min={0}
                  max={MAX_CONTRACT_DURATION_DAYS}
                  step={1}
                  placeholder="Bez zmiany"
                  value={newDurationDaysStr}
                  onChange={(e) => handleAnnexDurationChange(e.target.value)}
                  className="w-full bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded px-2 py-1 text-xs text-slate-900 dark:text-white font-mono"
                />
                <span className="font-mono text-slate-600 dark:text-slate-400 shrink-0">dni</span>
              </div>
            </div>

            <div>
              <label
                htmlFor="contract-annex-due-date-input"
                className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1"
              >
                Nowy termin zakończenia
              </label>
              <input
                id="contract-annex-due-date-input"
                data-testid="contract-annex-due-date-input"
                type="date"
                min={hasValidContractDate ? contractDate : undefined}
                value={newDueDate}
                onChange={(e) => handleAnnexDueDateChange(e.target.value)}
                className="w-full bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded px-2 py-1 text-xs text-slate-900 dark:text-white font-mono"
              />
            </div>

            {canViewFinance && (
              <div>
                <label
                  htmlFor="contract-annex-value-input"
                  className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1"
                >
                  Nowa łączna kwota netto (PLN)
                </label>
                <input
                  id="contract-annex-value-input"
                  data-testid="contract-annex-value-input"
                  type="number"
                  min="0"
                  step="0.01"
                  disabled={!canEditFinance || valueFromMilestones}
                  value={newValueNetStr}
                  onChange={(e) => {
                    setNewValueNetStr(e.target.value);
                    setFormError(null);
                  }}
                  placeholder={valueFromMilestones ? 'Zablokowane (odbiory)' : 'Bez zmiany'}
                  className="w-full bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded px-2 py-1 text-xs text-slate-900 dark:text-white font-mono disabled:opacity-60"
                />
                {valueFromMilestones && (
                  <p className="mt-1 text-[10px] text-amber-800 dark:text-amber-300">
                    Wartość projektu pochodzi z odbiorów częściowych — aneks może zmienić tylko termin.
                  </p>
                )}
              </div>
            )}
          </div>

          <div>
            <label
              htmlFor="contract-annex-notes-input"
              className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1"
            >
              Uwagi
            </label>
            <textarea
              id="contract-annex-notes-input"
              data-testid="contract-annex-notes-input"
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              maxLength={2000}
              placeholder="Opcjonalny opis zmian wynikających z aneksu..."
              className="w-full bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded px-2 py-1 text-xs text-slate-900 dark:text-white"
            />
          </div>

          {formError && (
            <p
              role="alert"
              data-testid="contract-annex-form-error"
              className="text-[11px] font-medium text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 rounded px-2 py-1"
            >
              {formError}
            </p>
          )}

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={resetForm}
              className="px-2.5 py-1 rounded text-[11px] font-semibold border border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              Anuluj
            </button>
            <button
              type="button"
              data-testid="contract-annex-save-btn"
              onClick={handleSaveAnnex}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded text-[11px] font-semibold bg-indigo-700 hover:bg-indigo-800 text-white"
            >
              <Check className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{editingId ? 'Zapisz zmiany' : 'Dodaj do listy'}</span>
            </button>
          </div>
        </div>
      )}

      {sortedAnnexes.length === 0 ? (
        <p className="text-[11px] text-slate-600 dark:text-slate-400">
          Brak dodanych aneksów do umowy.
        </p>
      ) : (
        <ul className="space-y-1.5" data-testid="contract-annexes-list">
          {sortedAnnexes.map((annex) => {
            const isConfirming = confirmDeleteId === annex.id;
            const cannotDeleteDueToFinance =
              !canEditFinance && annex.newValueNet !== undefined;
            return (
              <li
                key={annex.id}
                data-testid="contract-annex-item"
                className="p-2 rounded border border-indigo-200/80 dark:border-indigo-900/50 bg-white dark:bg-slate-900 text-xs flex flex-col gap-1.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                        {annex.number}
                      </span>
                      <span className="text-[11px] font-mono text-slate-600 dark:text-slate-400">
                        data: {annex.date}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-700 dark:text-slate-300">
                      {(annex.newDueDate || annex.newDurationDays !== undefined) && (
                        <span className="inline-flex items-center gap-1 font-mono">
                          <Calendar className="w-3 h-3 text-indigo-700 dark:text-indigo-400" aria-hidden="true" />
                          Nowy termin: {annex.newDueDate || (hasValidContractDate && annex.newDurationDays !== undefined ? calculateDueDateFromDuration(contractDate, annex.newDurationDays) : '—')}
                          {annex.newDurationDays !== undefined
                            ? ` (${annex.newDurationDays} dni)`
                            : annex.newDueDate && hasValidContractDate
                            ? ` (${calculateDurationDays(contractDate, annex.newDueDate)} dni)`
                            : ''}
                        </span>
                      )}
                      {canViewFinance && annex.newValueNet !== undefined && (
                        <span className="inline-flex items-center gap-1 font-mono">
                          <DollarSign className="w-3 h-3 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
                          Nowa kwota netto: {formatMoney(annex.newValueNet)} PLN
                        </span>
                      )}
                    </div>
                    {annex.notes && (
                      <p className="text-[11px] text-slate-600 dark:text-slate-400 whitespace-pre-wrap break-words">
                        {annex.notes}
                      </p>
                    )}
                  </div>

                  {!disabled && (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        data-testid="contract-annex-edit-btn"
                        aria-label={`Edytuj aneks ${annex.number}`}
                        onClick={() => openEditForm(annex)}
                        className="p-1 rounded text-slate-600 hover:text-indigo-700 dark:text-slate-300 dark:hover:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/50"
                      >
                        <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                      {!isConfirming && (
                        <button
                          type="button"
                          data-testid="contract-annex-delete-btn"
                          disabled={cannotDeleteDueToFinance}
                          aria-label={`Usuń aneks ${annex.number}`}
                          title={
                            cannotDeleteDueToFinance
                              ? 'Aneks zmienia kwotę umowy — wymagane uprawnienia finansowe.'
                              : undefined
                          }
                          onClick={() => setConfirmDeleteId(annex.id)}
                          className="p-1 rounded text-slate-600 hover:text-rose-700 dark:text-slate-300 dark:hover:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/50 disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {isConfirming && (
                  <div
                    data-testid="contract-annex-delete-confirm"
                    className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-rose-200 dark:border-rose-900/60 text-[11px]"
                  >
                    <span className="text-rose-800 dark:text-rose-300 font-medium">
                      Usunąć aneks „{annex.number}”? Wartości zostaną przeliczone ponownie.
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        Anuluj
                      </button>
                      <button
                        type="button"
                        data-testid="contract-annex-delete-confirm-btn"
                        onClick={() => handleDeleteConfirm(annex.id)}
                        className="px-2 py-0.5 rounded bg-rose-700 hover:bg-rose-800 text-white font-semibold"
                      >
                        Usuń aneks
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
