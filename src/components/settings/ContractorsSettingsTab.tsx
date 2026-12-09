import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ScrollRegion } from '../ScrollRegion';
import type { Contractor, ContractorCategoryOption, User } from '../../types';
import {
  canEditContractorsModule,
  type ContractorListSummaryItem,
  type CsvContractorPreviewRow,
} from '../../utils/contractors';
import { saveVariablesToServer, VARIABLES_LIMITS } from '../../utils/variableSettings';
import { SYSTEM_CONTRACTOR_CATEGORY_ID } from '../../utils/variablesSchema';
import { useVariables } from '../../hooks/useVariables';
import { useFocusTrap } from '../../utils/useFocusTrap';
import { useDismissOnOutsideClick } from '../../hooks/useDismissOnOutsideClick';
import { parseApiErrorResponse, useFormSubmit } from '../../hooks/useFormSubmit';
import { FormError } from '../FormError';
import {
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  GitMerge,
  Lock,
  Plus,
  RefreshCw,
  Tag,
  Trash2,
  Upload,
  X,
} from 'lucide-react';

interface CsvImportPreviewPayload {
  delimiter: string;
  totalRows: number;
  validCount: number;
  errorCount: number;
  rows: CsvContractorPreviewRow[];
  errors: Array<{ rowNumber: number; message: string }>;
}

export interface ContractorsSettingsTabProps {
  isOpen: boolean;
  currentUser: User | null;
  contractors?: Contractor[];
  onRefreshState?: () => Promise<void> | void;
}

function slugifyCategoryId(label: string, existingIds: Set<string>): string {
  const base = label
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40) || 'kategoria';
  let candidate = base;
  let counter = 2;
  while (existingIds.has(candidate)) {
    candidate = `${base.slice(0, 36)}_${counter}`;
    counter += 1;
  }
  return candidate;
}

export const ContractorsSettingsTab: React.FC<ContractorsSettingsTabProps> = ({
  isOpen,
  currentUser,
  onRefreshState,
}) => {
  const uid = useId();
  const isAdmin = currentUser?.role === 'admin';
  const canEdit = canEditContractorsModule(currentUser);
  const { contractorCategories } = useVariables();

  const [contractorsList, setContractorsList] = useState<ContractorListSummaryItem[]>([]);
  const [isLoadingContractors, setIsLoadingContractors] = useState(false);

  // Service categories editing state
  const [newCategoryLabel, setNewCategoryLabel] = useState('');
  const [catSaving, setCatSaving] = useState(false);
  const [catError, setCatError] = useState<string | null>(null);
  const [catSuccess, setCatSuccess] = useState<string | null>(null);
  const [editingCatId, setEditingCatId] = useState<string | null>(null);
  const [editingCatLabel, setEditingCatLabel] = useState('');

  // Merge duplicates modal (Group B)
  const [isMergeOpen, setIsMergeOpen] = useState(false);
  const [mergeSourceId, setMergeSourceId] = useState('');
  const [mergeTargetId, setMergeTargetId] = useState('');
  const mergeModalRef = useRef<HTMLDivElement>(null);
  const mergeCancelRef = useRef<HTMLButtonElement>(null);
  const mergeSubmit = useFormSubmit();
  const [toolBanner, setToolBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(
    null
  );

  // CSV Import modal (Group B)
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [csvText, setCsvText] = useState('');
  const [csvPreview, setCsvPreview] = useState<CsvImportPreviewPayload | null>(null);
  const importModalRef = useRef<HTMLDivElement>(null);
  const importCancelRef = useRef<HTMLButtonElement>(null);
  const importSubmit = useFormSubmit();

  const fetchContractors = useCallback(async () => {
    setIsLoadingContractors(true);
    try {
      const res = await fetch('/api/contractors', { credentials: 'same-origin' });
      const data = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(data.contractors)) {
        setContractorsList(data.contractors);
      }
    } finally {
      setIsLoadingContractors(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    void fetchContractors();
  }, [isOpen, fetchContractors]);

  const { backdropProps: mergeBackdropProps } = useDismissOnOutsideClick({
    isOpen: isMergeOpen,
    mode: 'form',
    panelRef: mergeModalRef,
    onDismiss: () => setIsMergeOpen(false),
    disabled: mergeSubmit.isSubmitting,
    cancelButtonRef: mergeCancelRef,
  });

  useFocusTrap({
    isOpen: isMergeOpen,
    containerRef: mergeModalRef,
    onClose: () => setIsMergeOpen(false),
    disableEscape: mergeSubmit.isSubmitting,
  });

  const { backdropProps: importBackdropProps } = useDismissOnOutsideClick({
    isOpen: isImportOpen,
    mode: 'form',
    panelRef: importModalRef,
    onDismiss: () => setIsImportOpen(false),
    disabled: importSubmit.isSubmitting,
    cancelButtonRef: importCancelRef,
  });

  useFocusTrap({
    isOpen: isImportOpen,
    containerRef: importModalRef,
    onClose: () => setIsImportOpen(false),
    disableEscape: importSubmit.isSubmitting,
  });

  const categoryUsageCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of contractorsList) {
      for (const cid of c.categoryIds || []) {
        map.set(cid, (map.get(cid) || 0) + 1);
      }
    }
    return map;
  }, [contractorsList]);

  const persistCategories = async (
    nextList: ContractorCategoryOption[],
    successMsg: string
  ) => {
    setCatError(null);
    setCatSuccess(null);
    setCatSaving(true);
    try {
      const res = await saveVariablesToServer({ contractorCategories: nextList });
      if (!res.ok) {
        setCatError(res.error || 'Nie udało się zapisać kategorii usług.');
        return false;
      }
      setCatSuccess(successMsg);
      await onRefreshState?.();
      return true;
    } catch (err: any) {
      setCatError(err?.message || 'Błąd połączenia z serwerem.');
      return false;
    } finally {
      setCatSaving(false);
    }
  };

  const handleAddCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmin) return;
    const clean = newCategoryLabel.trim();
    if (!clean) {
      setCatError('Podaj nazwę nowej kategorii usług.');
      return;
    }
    if (clean.length > 60) {
      setCatError('Nazwa kategorii nie może przekraczać 60 znaków.');
      return;
    }
    if (contractorCategories.length >= VARIABLES_LIMITS.contractorCategoriesMax) {
      setCatError(
        `Osiągnięto maksymalny limit ${VARIABLES_LIMITS.contractorCategoriesMax} kategorii usług.`
      );
      return;
    }
    const duplicate = contractorCategories.find(
      (c) => c.label.trim().toLowerCase() === clean.toLowerCase()
    );
    if (duplicate) {
      setCatError(`Kategoria „${duplicate.label}” już istnieje.`);
      return;
    }
    const existingIds = new Set(contractorCategories.map((c) => c.id));
    const newId = slugifyCategoryId(clean, existingIds);
    const nextList = [...contractorCategories, { id: newId, label: clean, isSystem: false }];
    const ok = await persistCategories(nextList, `Dodano kategorię „${clean}”.`);
    if (ok) {
      setNewCategoryLabel('');
    }
  };

  const handleSaveRenameCategory = async (catId: string) => {
    if (!isAdmin) return;
    const clean = editingCatLabel.trim();
    if (!clean) {
      setCatError('Nazwa kategorii nie może być pusta.');
      return;
    }
    const duplicate = contractorCategories.find(
      (c) => c.id !== catId && c.label.trim().toLowerCase() === clean.toLowerCase()
    );
    if (duplicate) {
      setCatError(`Kategoria „${duplicate.label}” już istnieje.`);
      return;
    }
    const nextList = contractorCategories.map((c) =>
      c.id === catId ? { ...c, label: clean } : c
    );
    const ok = await persistCategories(nextList, `Zmieniono nazwę kategorii na „${clean}”.`);
    if (ok) {
      setEditingCatId(null);
      setEditingCatLabel('');
    }
  };

  const handleMoveCategory = async (index: number, delta: -1 | 1) => {
    if (!isAdmin) return;
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= contractorCategories.length) return;
    const copy = [...contractorCategories];
    const [item] = copy.splice(index, 1);
    copy.splice(targetIdx, 0, item);
    await persistCategories(copy, 'Zaktualizowano kolejność kategorii usług.');
  };

  const handleDeleteCategory = async (cat: ContractorCategoryOption) => {
    if (!isAdmin) return;
    if (cat.id === SYSTEM_CONTRACTOR_CATEGORY_ID || cat.isSystem) {
      setCatError('Kategoria systemowa nie może zostać usunięta.');
      return;
    }
    const nextList = contractorCategories.filter((c) => c.id !== cat.id);
    await persistCategories(nextList, `Usunięto kategorię „${cat.label}”.`);
  };

  // Merge helpers
  const openMergeModal = () => {
    if (contractorsList.length < 2) return;
    mergeSubmit.clearError();
    setMergeSourceId(contractorsList[0]?.id || '');
    setMergeTargetId(contractorsList[1]?.id || contractorsList[0]?.id || '');
    setIsMergeOpen(true);
  };

  const mergeSourceContractor = useMemo(
    () => contractorsList.find((c) => c.id === mergeSourceId) || null,
    [contractorsList, mergeSourceId]
  );
  const mergeTargetContractor = useMemo(
    () => contractorsList.find((c) => c.id === mergeTargetId) || null,
    [contractorsList, mergeTargetId]
  );

  const handleConfirmMerge = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mergeSourceId || !mergeTargetId || mergeSourceId === mergeTargetId) {
      mergeSubmit.setValidationError('Wybierz dwóch różnych kontrahentów do scalenia.');
      return;
    }
    await mergeSubmit.submit(
      async () => {
        const res = await fetch('/api/contractors/merge', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sourceId: mergeSourceId, targetId: mergeTargetId }),
        });
        if (!res.ok) {
          const parsed = await parseApiErrorResponse(res, 'Nie udało się scalić kontrahentów.');
          return { ok: false, status: res.status, ...parsed };
        }
        const data = await res.json().catch(() => null);
        setIsMergeOpen(false);
        await fetchContractors();
        await onRefreshState?.();
        setToolBanner({
          type: 'success',
          text: `Scalono kontrahenta „${data?.merged?.sourceName || ''}” do „${data?.merged?.targetName || ''}” (przeniesiono kosztów: ${data?.merged?.costsMoved ?? 0}, wycen: ${data?.merged?.quotationsMoved ?? 0}).`,
        });
        return { ok: true };
      },
      { fallbackError: 'Nie udało się scalić kontrahentów.' }
    );
  };

  // CSV Import helpers
  const openImportModal = () => {
    importSubmit.clearError();
    setCsvText('');
    setCsvPreview(null);
    setIsImportOpen(true);
  };

  const handleCsvFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setCsvText(reader.result);
        setCsvPreview(null);
      }
    };
    reader.readAsText(file, 'utf-8');
    e.target.value = '';
  };

  const handleDownloadSampleCsv = () => {
    const sample =
      '\uFEFFnazwa;kategorie;nip;adres;osoba kontaktowa;email;telefon;uwagi\r\n' +
      'GeoMap Pracownia Geodezyjna;Geodeta;123-456-78-90;ul. Geodetów 4, 00-001 Warszawa;Jan Kowalski;biuro@geomap.pl;+48 600 100 200;Stały podwykonawca\r\n';
    const blob = new Blob([sample], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'szablon-kontrahentow.csv';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handleRunCsvPreview = async () => {
    if (!csvText.trim()) {
      importSubmit.setValidationError('Wklej dane CSV lub wczytaj plik.');
      return;
    }
    await importSubmit.submit(
      async () => {
        const res = await fetch('/api/contractors/import', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ csvText, dryRun: true }),
        });
        if (!res.ok) {
          const parsed = await parseApiErrorResponse(
            res,
            'Nie udało się przeanalizować pliku CSV.'
          );
          return { ok: false, status: res.status, ...parsed };
        }
        const data = (await res.json().catch(() => null)) as CsvImportPreviewPayload | null;
        setCsvPreview(data);
        return { ok: true };
      },
      { fallbackError: 'Nie udało się przeanalizować pliku CSV.' }
    );
  };

  const handleCommitCsvImport = async () => {
    if (!csvText.trim()) {
      importSubmit.setValidationError('Wklej dane CSV lub wczytaj plik.');
      return;
    }
    await importSubmit.submit(
      async () => {
        const res = await fetch('/api/contractors/import', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ csvText, dryRun: false }),
        });
        if (!res.ok) {
          const parsed = await parseApiErrorResponse(
            res,
            'Nie udało się zaimportować kontrahentów.'
          );
          return { ok: false, status: res.status, ...parsed };
        }
        const data = await res.json().catch(() => null);
        setIsImportOpen(false);
        await fetchContractors();
        await onRefreshState?.();
        setToolBanner({
          type: 'success',
          text: `Zaimportowano ${data?.importedCount ?? 0} kontrahentów (pominięto błędnych wierszy: ${data?.errorCount ?? 0}).`,
        });
        return { ok: true };
      },
      { fallbackError: 'Nie udało się zaimportować kontrahentów.' }
    );
  };

  return (
    <div className="space-y-6 text-xs">
      {/* Section 1: Kategorie usług kontrahentów */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <Tag className="w-4 h-4 text-indigo-700 dark:text-indigo-400" aria-hidden="true" />
              <span>Kategorie usług kontrahentów</span>
            </h4>
            <p className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
              Słownik kategorii przypisywanych do podwykonawców i filtrów w module Kontrahenci.
            </p>
          </div>
          {!isAdmin && (
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-[11px] font-medium">
              <Lock className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Edycja słownika tylko dla administratora</span>
            </span>
          )}
        </div>

        {catError && (
          <div
            role="alert"
            className="p-2.5 rounded-lg border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 font-medium"
          >
            {catError}
          </div>
        )}
        {catSuccess && (
          <div
            role="status"
            className="p-2.5 rounded-lg border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-200 font-medium flex items-center gap-1.5"
          >
            <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>{catSuccess}</span>
          </div>
        )}

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 bg-white dark:bg-slate-900">
          {contractorCategories.map((cat, idx) => {
            const isSystem = cat.id === SYSTEM_CONTRACTOR_CATEGORY_ID || Boolean(cat.isSystem);
            const usageCount = categoryUsageCounts.get(cat.id) || 0;
            const isEditing = editingCatId === cat.id;
            return (
              <div
                key={cat.id}
                className="px-3 py-2 flex flex-wrap items-center justify-between gap-2"
              >
                <div className="flex items-center gap-2 min-w-0">
                  {isEditing ? (
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        maxLength={60}
                        value={editingCatLabel}
                        onChange={(e) => setEditingCatLabel(e.target.value)}
                        aria-label="Edytuj nazwę kategorii usług"
                        className="rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-2 py-1 text-xs"
                      />
                      <button
                        type="button"
                        disabled={catSaving}
                        onClick={() => void handleSaveRenameCategory(cat.id)}
                        className="px-2.5 py-1 rounded bg-sky-700 hover:bg-sky-800 text-white font-semibold"
                      >
                        Zapisz
                      </button>
                      <button
                        type="button"
                        disabled={catSaving}
                        onClick={() => {
                          setEditingCatId(null);
                          setEditingCatLabel('');
                        }}
                        className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300"
                      >
                        Anuluj
                      </button>
                    </div>
                  ) : (
                    <>
                      <span className="font-semibold text-slate-900 dark:text-white">
                        {cat.label}
                      </span>
                      <span className="font-mono text-[10px] px-1.5 py-0.2 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400">
                        {cat.id}
                      </span>
                      {isSystem && (
                        <span className="text-[10px] px-1.5 py-0.2 rounded bg-indigo-50 dark:bg-indigo-950/60 text-indigo-800 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800 font-semibold">
                          Systemowa
                        </span>
                      )}
                      {usageCount > 0 && (
                        <span className="text-[11px] text-slate-500 dark:text-slate-400">
                          ({usageCount} kontrahentów)
                        </span>
                      )}
                    </>
                  )}
                </div>

                {isAdmin && !isEditing && (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={catSaving || idx === 0}
                      onClick={() => void handleMoveCategory(idx, -1)}
                      aria-label={`Przesuń kategorię ${cat.label} w górę`}
                      className="p-1 rounded border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
                    >
                      <ArrowUp className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      disabled={catSaving || idx === contractorCategories.length - 1}
                      onClick={() => void handleMoveCategory(idx, 1)}
                      aria-label={`Przesuń kategorię ${cat.label} w dół`}
                      className="p-1 rounded border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
                    >
                      <ArrowDown className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      disabled={catSaving}
                      onClick={() => {
                        setEditingCatId(cat.id);
                        setEditingCatLabel(cat.label);
                      }}
                      className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 font-semibold"
                    >
                      Zmień nazwę
                    </button>
                    {!isSystem && (
                      <button
                        type="button"
                        disabled={catSaving || usageCount > 0}
                        title={
                          usageCount > 0
                            ? 'Kategoria jest przypisana do istniejących kontrahentów'
                            : 'Usuń kategorię'
                        }
                        onClick={() => void handleDeleteCategory(cat)}
                        aria-label={`Usuń kategorię ${cat.label}`}
                        className="p-1 rounded border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/50 disabled:opacity-40"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {isAdmin && (
          <form onSubmit={handleAddCategory} className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              maxLength={60}
              disabled={catSaving}
              value={newCategoryLabel}
              onChange={(e) => setNewCategoryLabel(e.target.value)}
              aria-label="Nazwa nowej kategorii usług"
              placeholder="Nowa kategoria usług (np. Ekspertyza techniczna)..."
              className="flex-1 min-w-[220px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-3 py-1.5"
            />
            <button
              type="submit"
              disabled={catSaving || !newCategoryLabel.trim()}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-sky-700 hover:bg-sky-800 disabled:opacity-50 text-white font-semibold shadow-xs"
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Dodaj kategorię</span>
            </button>
          </form>
        )}
      </div>

      {/* Section 2: Import CSV i Scalanie duplikatów */}
      <div className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="text-sm font-bold text-slate-900 dark:text-white">
              Narzędzia bazy kontrahentów ({contractorsList.length})
            </h4>
            <p className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
              Masowy import podwykonawców z CSV oraz łączenie zduplikowanych wpisów z przeniesieniem zamówień.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void fetchContractors()}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${isLoadingContractors ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>Odśwież</span>
          </button>
        </div>

        {toolBanner && (
          <div
            role="status"
            className={`p-3 rounded-lg border font-medium ${
              toolBanner.type === 'success'
                ? 'border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-200'
                : 'border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200'
            }`}
          >
            {toolBanner.text}
          </div>
        )}

        {canEdit ? (
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={openImportModal}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 font-semibold"
            >
              <FileSpreadsheet className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />
              <span>Importuj kontrahentów z CSV</span>
            </button>

            <button
              type="button"
              disabled={contractorsList.length < 2}
              onClick={openMergeModal}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 font-semibold disabled:opacity-50"
            >
              <GitMerge className="w-4 h-4 text-indigo-700 dark:text-indigo-400" aria-hidden="true" />
              <span>Scal duplikaty</span>
            </button>
          </div>
        ) : (
          <p className="text-slate-600 dark:text-slate-400">
            Brak uprawnień do importu lub scalania kontrahentów (`contractors.edit`).
          </p>
        )}
      </div>

      {/* Merge Duplicates Modal (Group B) */}
      {isMergeOpen && (
        <div
          className="fixed inset-0 z-70 bg-slate-950/65 backdrop-blur-2xs flex items-center justify-center p-4"
          {...mergeBackdropProps}
        >
          <div
            ref={mergeModalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${uid}-merge-title`}
            className="w-full max-w-lg rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-2xl overflow-hidden text-xs"
          >
            <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 flex items-center justify-between">
              <h3
                id={`${uid}-merge-title`}
                className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2"
              >
                <GitMerge className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                <span>Scal duplikaty kontrahentów</span>
              </h3>
              <button
                type="button"
                onClick={() => setIsMergeOpen(false)}
                aria-label="Zamknij okno scalania kontrahentów"
                className="p-1 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={handleConfirmMerge} className="p-5 space-y-3">
              <FormError
                id={`${uid}-merge-error`}
                error={mergeSubmit.submitError}
                alertRef={mergeSubmit.alertRef}
                onDismiss={mergeSubmit.clearError}
              />

              <p className="text-slate-600 dark:text-slate-300">
                Wszystkie koszty, wyceny i składowe przetargowe wskazujące kontrahenta źródłowego
                zostaną przeniesione na kontrahenta docelowego, a wpis źródłowy zostanie usunięty.
              </p>

              <div>
                <label
                  htmlFor={`${uid}-merge-src`}
                  className="block font-semibold text-slate-700 dark:text-slate-200 mb-1"
                >
                  Kontrahent źródłowy (zostanie usunięty)
                </label>
                <select
                  id={`${uid}-merge-src`}
                  value={mergeSourceId}
                  onChange={(e) => setMergeSourceId(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-2.5 py-1.5"
                >
                  {contractorsList.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} (zamówienia: {c.ordersCount})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor={`${uid}-merge-dst`}
                  className="block font-semibold text-slate-700 dark:text-slate-200 mb-1"
                >
                  Kontrahent docelowy (zostanie zachowany)
                </label>
                <select
                  id={`${uid}-merge-dst`}
                  value={mergeTargetId}
                  onChange={(e) => setMergeTargetId(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-2.5 py-1.5"
                >
                  {contractorsList.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} (zamówienia: {c.ordersCount})
                    </option>
                  ))}
                </select>
              </div>

              {mergeSourceContractor &&
                mergeTargetContractor &&
                mergeSourceContractor.id !== mergeTargetContractor.id && (
                  <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200 text-[11px]">
                    Przeniesionych zostanie {mergeSourceContractor.ordersCount} zamówień z{' '}
                    <strong>{mergeSourceContractor.name}</strong> do{' '}
                    <strong>{mergeTargetContractor.name}</strong>.
                  </div>
                )}

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
                <button
                  ref={mergeCancelRef}
                  type="button"
                  disabled={mergeSubmit.isSubmitting}
                  onClick={() => setIsMergeOpen(false)}
                  className="px-3.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 font-semibold"
                >
                  Anuluj
                </button>
                <button
                  type="submit"
                  disabled={
                    mergeSubmit.isSubmitting ||
                    !mergeSourceId ||
                    !mergeTargetId ||
                    mergeSourceId === mergeTargetId
                  }
                  className="px-4 py-1.5 rounded-lg bg-sky-700 hover:bg-sky-800 disabled:opacity-50 text-white font-semibold"
                >
                  {mergeSubmit.isSubmitting ? 'Scalanie...' : 'Scal kontrahentów'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* CSV Import Modal (Group B) */}
      {isImportOpen && (
        <div
          className="fixed inset-0 z-70 bg-slate-950/65 backdrop-blur-2xs flex items-center justify-center p-4"
          {...importBackdropProps}
        >
          <div
            ref={importModalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${uid}-import-title`}
            className="w-full max-w-2xl max-h-[90vh] flex flex-col rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-2xl overflow-hidden text-xs"
          >
            <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 flex items-center justify-between">
              <h3
                id={`${uid}-import-title`}
                className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2"
              >
                <FileSpreadsheet
                  className="w-4 h-4 text-sky-700 dark:text-sky-400"
                  aria-hidden="true"
                />
                <span>Import kontrahentów z CSV</span>
              </h3>
              <button
                type="button"
                onClick={() => setIsImportOpen(false)}
                aria-label="Zamknij okno importu CSV"
                className="p-1 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            <ScrollRegion label="Zawartość okna importu kontrahentów z CSV" className="p-5 overflow-y-auto space-y-3">
              <FormError
                id={`${uid}-import-error`}
                error={importSubmit.submitError}
                alertRef={importSubmit.alertRef}
                onDismiss={importSubmit.clearError}
              />

              <p className="text-slate-600 dark:text-slate-300">
                Obsługiwane kolumny (separator <code className="font-mono">;</code> lub{' '}
                <code className="font-mono">,</code>):{' '}
                <span className="font-mono text-[11px]">
                  nazwa; kategorie; nip; adres; osoba kontaktowa; email; telefon; uwagi
                </span>
                . Kategorie można rozdzielić znakiem <code className="font-mono">|</code>.
              </p>

              <div className="flex flex-wrap items-center gap-2">
                <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 cursor-pointer font-semibold">
                  <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Wczytaj plik .csv</span>
                  <input
                    type="file"
                    accept=".csv,text/csv"
                    onChange={handleCsvFileUpload}
                    className="sr-only"
                  />
                </label>

                <button
                  type="button"
                  onClick={handleDownloadSampleCsv}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 font-semibold"
                >
                  <Download className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Pobierz szablon CSV</span>
                </button>
              </div>

              <div>
                <label
                  htmlFor={`${uid}-csv-text`}
                  className="block font-semibold text-slate-700 dark:text-slate-200 mb-1"
                >
                  Zawartość CSV
                </label>
                <textarea
                  id={`${uid}-csv-text`}
                  rows={6}
                  value={csvText}
                  onChange={(e) => {
                    setCsvText(e.target.value);
                    setCsvPreview(null);
                  }}
                  placeholder={
                    'nazwa;kategorie;nip;email\nGeoMap Sp. z o.o.;Geodeta;1234567890;biuro@geomap.pl'
                  }
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-3 py-2 font-mono text-[11px]"
                />
              </div>

              {csvPreview && (
                <div className="space-y-2 border border-slate-200 dark:border-slate-700 rounded-lg p-3 bg-slate-50 dark:bg-slate-800/40">
                  <div className="font-semibold">
                    Podgląd: {csvPreview.validCount} poprawnych / {csvPreview.errorCount} błędów
                    (razem {csvPreview.totalRows})
                  </div>

                  {csvPreview.errors.length > 0 && (
                    <ScrollRegion label="Lista błędów importu kontrahentów CSV" className="max-h-28 overflow-y-auto">
                      <ul className="space-y-1 text-[11px] text-rose-700 dark:text-rose-300">
                      {csvPreview.errors.map((err, i) => (
                        <li key={`${err.rowNumber}-${i}`}>
                          Wiersz {err.rowNumber}: {err.message}
                        </li>
                      ))}
                      </ul>
                    </ScrollRegion>
                  )}

                  {csvPreview.rows.length > 0 && (
                    <ScrollRegion
                      label="Podgląd wierszy importu kontrahentów CSV"
                      className="max-h-40 overflow-y-auto border border-slate-200 dark:border-slate-700 rounded bg-white dark:bg-slate-900"
                    >
                      <table className="w-full text-left text-[11px]">
                        <thead className="sticky top-0 z-10 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200">
                          <tr>
                            <th className="py-1 px-2">#</th>
                            <th className="py-1 px-2">Nazwa</th>
                            <th className="py-1 px-2">Kategorie</th>
                            <th className="py-1 px-2">Status</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                          {csvPreview.rows.slice(0, 50).map((row) => (
                            <tr key={row.rowNumber}>
                              <td className="py-1 px-2 font-mono">{row.rowNumber}</td>
                              <td className="py-1 px-2">{row.name || '—'}</td>
                              <td className="py-1 px-2">{row.categoryLabels.join(', ')}</td>
                              <td className="py-1 px-2">
                                {!row.error ? (
                                  <span className="text-emerald-700 dark:text-emerald-300 font-semibold">
                                    OK
                                  </span>
                                ) : (
                                  <span className="text-rose-700 dark:text-rose-300 font-semibold">
                                    {row.error}
                                  </span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </ScrollRegion>
                  )}
                </div>
              )}
            </ScrollRegion>

            <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 flex flex-wrap items-center justify-end gap-2">
              <button
                ref={importCancelRef}
                type="button"
                disabled={importSubmit.isSubmitting}
                onClick={() => setIsImportOpen(false)}
                className="px-3.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 font-semibold"
              >
                Anuluj
              </button>
              <button
                type="button"
                disabled={importSubmit.isSubmitting || !csvText.trim()}
                onClick={() => void handleRunCsvPreview()}
                className="px-3.5 py-1.5 rounded-lg border border-sky-700 dark:border-sky-600 text-sky-800 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/40 font-semibold disabled:opacity-50"
              >
                Podgląd importu
              </button>
              <button
                type="button"
                disabled={
                  importSubmit.isSubmitting ||
                  !csvText.trim() ||
                  (csvPreview !== null && csvPreview.validCount === 0)
                }
                onClick={() => void handleCommitCsvImport()}
                className="px-4 py-1.5 rounded-lg bg-sky-700 hover:bg-sky-800 disabled:opacity-50 text-white font-semibold"
              >
                {importSubmit.isSubmitting
                  ? 'Importowanie...'
                  : `Importuj${csvPreview ? ` (${csvPreview.validCount})` : ''}`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default ContractorsSettingsTab;
