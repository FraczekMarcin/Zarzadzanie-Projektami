import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ScrollRegion } from '../ScrollRegion';
import type { Client, ClientKind, User } from '../../types';
import {
  CLIENT_KIND_LABELS,
  CLIENT_LIMITS,
  canViewClientContacts,
  normalizeClientSearchText,
} from '../../utils/clients';
import { can } from '../../utils/permissions';
import { useFocusTrap } from '../../utils/useFocusTrap';
import { useDismissOnOutsideClick } from '../../hooks/useDismissOnOutsideClick';
import { parseApiErrorResponse, useFormSubmit } from '../../hooks/useFormSubmit';
import { FormError } from '../FormError';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Building2,
  CheckCircle2,
  Edit3,
  FileSpreadsheet,
  GitMerge,
  Lock,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';

interface ClientWithCounts extends Client {
  projectsCount?: number;
  trashCount?: number;
  tendersCount?: number;
  totalCount?: number;
  isSample?: boolean;
}

type ClientSortKey = 'name' | 'kind' | 'projectsCount' | 'tendersCount' | 'isActive';

interface CsvPreviewRow {
  rowNumber: number;
  name: string;
  shortName?: string;
  kind?: string;
  nip?: string;
  error?: string;
}

interface CsvPreviewResult {
  delimiter: string;
  totalRows: number;
  validCount: number;
  errorCount: number;
  rows: CsvPreviewRow[];
  errors: Array<{ rowNumber: number; message: string }>;
}

export interface ClientsTabProps {
  isOpen: boolean;
  currentUser: User | null;
  onRefreshState?: () => Promise<void> | void;
}

export const ClientsTab: React.FC<ClientsTabProps> = ({
  isOpen,
  currentUser,
  onRefreshState,
}) => {
  const uid = useId();
  const canEdit = can(currentUser, 'clients.edit');
  const showContacts = canViewClientContacts(currentUser);

  const [clients, setClients] = useState<ClientWithCounts[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<{ type: 'success' | 'info' | 'error'; text: string } | null>(null);

  // Filters & sorting
  const [searchQuery, setSearchQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | ClientKind>('all');
  const [activeFilter, setActiveFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [sortKey, setSortKey] = useState<ClientSortKey>('name');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');

  // Create / Edit modal
  const [formModalState, setFormModalState] = useState<{
    isOpen: boolean;
    editing: ClientWithCounts | null;
  }>({ isOpen: false, editing: null });
  const formModalRef = useRef<HTMLDivElement>(null);
  const formCancelRef = useRef<HTMLButtonElement>(null);
  const formSubmit = useFormSubmit<Client>();
  const [fName, setFName] = useState('');
  const [fShortName, setFShortName] = useState('');
  const [fKind, setFKind] = useState<ClientKind>('public');
  const [fNip, setFNip] = useState('');
  const [fAddress, setFAddress] = useState('');
  const [fContactPerson, setFContactPerson] = useState('');
  const [fEmail, setFEmail] = useState('');
  const [fPhone, setFPhone] = useState('');
  const [fNotes, setFNotes] = useState('');
  const [fIsActive, setFIsActive] = useState(true);

  // Delete confirmation / block modal
  const [deleteTarget, setDeleteTarget] = useState<ClientWithCounts | null>(null);
  const deleteModalRef = useRef<HTMLDivElement>(null);
  const deleteCancelRef = useRef<HTMLButtonElement>(null);
  const deleteSubmit = useFormSubmit();

  // Merge duplicates modal
  const [isMergeOpen, setIsMergeOpen] = useState(false);
  const [mergeSourceId, setMergeSourceId] = useState('');
  const [mergeTargetId, setMergeTargetId] = useState('');
  const mergeModalRef = useRef<HTMLDivElement>(null);
  const mergeCancelRef = useRef<HTMLButtonElement>(null);
  const mergeSubmit = useFormSubmit();

  // CSV Import modal
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [csvText, setCsvText] = useState('');
  const [csvPreview, setCsvPreview] = useState<CsvPreviewResult | null>(null);
  const importModalRef = useRef<HTMLDivElement>(null);
  const importCancelRef = useRef<HTMLButtonElement>(null);
  const importSubmit = useFormSubmit();

  // Sample clients cleanup modal
  const [isSampleCleanupOpen, setIsSampleCleanupOpen] = useState(false);
  const sampleCleanupModalRef = useRef<HTMLDivElement>(null);
  const sampleCleanupCancelRef = useRef<HTMLButtonElement>(null);
  const sampleCleanupSubmit = useFormSubmit<{ deletedCount: number; deleted: Array<{ id: string; name: string }> }>();

  const fetchClients = useCallback(async () => {
    setIsLoading(true);
    setLoadError(null);
    try {
      const res = await fetch('/api/clients?withCounts=true', { credentials: 'same-origin' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setLoadError(data?.error || 'Nie udało się pobrać listy zamawiających.');
        return;
      }
      setClients(Array.isArray(data.clients) ? data.clients : []);
    } catch (err: any) {
      setLoadError(err?.message || 'Błąd połączenia z serwerem.');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    void fetchClients();
  }, [isOpen, fetchClients]);

  const { backdropProps: formBackdropProps, flashClassName: formFlashClassName } =
    useDismissOnOutsideClick({
      isOpen: formModalState.isOpen,
      mode: 'form',
      panelRef: formModalRef,
      onDismiss: () => setFormModalState({ isOpen: false, editing: null }),
      disabled: formSubmit.isSubmitting,
      cancelButtonRef: formCancelRef,
    });

  useFocusTrap({
    isOpen: formModalState.isOpen,
    containerRef: formModalRef,
    onClose: () => setFormModalState({ isOpen: false, editing: null }),
    disableEscape: formSubmit.isSubmitting,
  });

  const { backdropProps: deleteBackdropProps } = useDismissOnOutsideClick({
    isOpen: Boolean(deleteTarget),
    mode: 'form',
    panelRef: deleteModalRef,
    onDismiss: () => setDeleteTarget(null),
    disabled: deleteSubmit.isSubmitting,
    cancelButtonRef: deleteCancelRef,
  });

  useFocusTrap({
    isOpen: Boolean(deleteTarget),
    containerRef: deleteModalRef,
    onClose: () => setDeleteTarget(null),
    disableEscape: deleteSubmit.isSubmitting,
  });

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

  const { backdropProps: sampleCleanupBackdropProps } = useDismissOnOutsideClick({
    isOpen: isSampleCleanupOpen,
    mode: 'form',
    panelRef: sampleCleanupModalRef,
    onDismiss: () => setIsSampleCleanupOpen(false),
    disabled: sampleCleanupSubmit.isSubmitting,
    cancelButtonRef: sampleCleanupCancelRef,
  });

  useFocusTrap({
    isOpen: isSampleCleanupOpen,
    containerRef: sampleCleanupModalRef,
    onClose: () => setIsSampleCleanupOpen(false),
    disableEscape: sampleCleanupSubmit.isSubmitting,
  });

  const filteredAndSorted = useMemo(() => {
    const cleanQ = normalizeClientSearchText(searchQuery);
    const tokens = cleanQ ? cleanQ.split(' ').filter(Boolean) : [];

    const filtered = clients.filter((c) => {
      if (kindFilter !== 'all' && c.kind !== kindFilter) return false;
      if (activeFilter === 'active' && c.isActive === false) return false;
      if (activeFilter === 'inactive' && c.isActive !== false) return false;
      if (tokens.length > 0) {
        const hay = normalizeClientSearchText(
          [c.name, c.shortName || '', c.nip || '', c.contactPerson || '', c.email || ''].join(' ')
        );
        if (!tokens.every((tok) => hay.includes(tok))) return false;
      }
      return true;
    });

    const dir = sortDir === 'asc' ? 1 : -1;
    return filtered.sort((a, b) => {
      if (sortKey === 'name') {
        return a.name.localeCompare(b.name, 'pl', { sensitivity: 'base' }) * dir;
      }
      if (sortKey === 'kind') {
        return a.kind.localeCompare(b.kind, 'pl') * dir;
      }
      if (sortKey === 'projectsCount') {
        return ((a.projectsCount || 0) - (b.projectsCount || 0)) * dir;
      }
      if (sortKey === 'tendersCount') {
        return ((a.tendersCount || 0) - (b.tendersCount || 0)) * dir;
      }
      if (sortKey === 'isActive') {
        const aVal = a.isActive !== false ? 1 : 0;
        const bVal = b.isActive !== false ? 1 : 0;
        return (aVal - bVal) * dir;
      }
      return 0;
    });
  }, [clients, searchQuery, kindFilter, activeFilter, sortKey, sortDir]);

  const handleSort = (key: ClientSortKey) => {
    if (sortKey === key) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'projectsCount' || key === 'tendersCount' ? 'desc' : 'asc');
    }
  };

  const renderSortIcon = (key: ClientSortKey) => {
    if (sortKey !== key) {
      return <ArrowUpDown className="w-3 h-3 opacity-60" aria-hidden="true" />;
    }
    return sortDir === 'asc' ? (
      <ArrowUp className="w-3 h-3 text-sky-700 dark:text-sky-400" aria-hidden="true" />
    ) : (
      <ArrowDown className="w-3 h-3 text-sky-700 dark:text-sky-400" aria-hidden="true" />
    );
  };

  const openCreateModal = () => {
    formSubmit.clearError();
    setFName('');
    setFShortName('');
    setFKind('public');
    setFNip('');
    setFAddress('');
    setFContactPerson('');
    setFEmail('');
    setFPhone('');
    setFNotes('');
    setFIsActive(true);
    setFormModalState({ isOpen: true, editing: null });
  };

  const openEditModal = (client: ClientWithCounts) => {
    formSubmit.clearError();
    setFName(client.name || '');
    setFShortName(client.shortName || '');
    setFKind(client.kind === 'public' ? 'public' : 'private');
    setFNip(client.nip || '');
    setFAddress(client.address || '');
    setFContactPerson(client.contactPerson || '');
    setFEmail(client.email || '');
    setFPhone(client.phone || '');
    setFNotes(client.notes || '');
    setFIsActive(client.isActive !== false);
    setFormModalState({ isOpen: true, editing: client });
  };

  const handleSaveForm = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = fName.trim();
    if (!cleanName) {
      formSubmit.setValidationError('Nazwa zamawiającego jest wymagana.', 'name');
      return;
    }

    const editing = formModalState.editing;
    const payload = {
      name: cleanName,
      shortName: fShortName.trim() || null,
      kind: fKind,
      nip: fNip.trim() || null,
      address: fAddress.trim() || null,
      contactPerson: fContactPerson.trim() || null,
      email: fEmail.trim() || null,
      phone: fPhone.trim() || null,
      notes: fNotes.trim() || null,
      isActive: fIsActive,
    };

    const res = await formSubmit.submit(
      async () => {
        const url = editing ? `/api/clients/${editing.id}` : '/api/clients';
        const method = editing ? 'PATCH' : 'POST';
        const r = await fetch(url, {
          method,
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!r.ok) {
          const parsed = await parseApiErrorResponse(
            r,
            editing
              ? 'Nie udało się zaktualizować zamawiającego.'
              : 'Nie udało się utworzyć zamawiającego.'
          );
          return { ok: false, status: r.status, ...parsed };
        }
        const data = await r.json().catch(() => null);
        return { ok: true, data: data?.client };
      },
      { fallbackError: 'Błąd zapisu zamawiającego.' }
    );

    if (res.ok) {
      setFormModalState({ isOpen: false, editing: null });
      setStatusBanner({
        type: 'success',
        text: editing
          ? `Zaktualizowano zamawiającego „${cleanName}” i zsynchronizowano powiązane projekty oraz przetargi.`
          : `Dodano zamawiającego „${cleanName}” do bazy.`,
      });
      await fetchClients();
      await onRefreshState?.();
    }
  };

  const handleToggleActive = async (client: ClientWithCounts) => {
    if (!canEdit) return;
    const nextActive = client.isActive === false;
    try {
      const res = await fetch(`/api/clients/${client.id}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isActive: nextActive }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStatusBanner({
          type: 'error',
          text: data?.error || 'Nie udało się zmienić statusu aktywności.',
        });
        return;
      }
      setStatusBanner({
        type: 'success',
        text: nextActive
          ? `Aktywowano zamawiającego „${client.name}”.`
          : `Dezaktywowano zamawiającego „${client.name}”.`,
      });
      await fetchClients();
      await onRefreshState?.();
    } catch {
      setStatusBanner({ type: 'error', text: 'Błąd połączenia z serwerem.' });
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    const res = await deleteSubmit.submit(
      async () => {
        const r = await fetch(`/api/clients/${target.id}`, {
          method: 'DELETE',
          credentials: 'same-origin',
        });
        if (!r.ok) {
          const parsed = await parseApiErrorResponse(r, 'Nie udało się usunąć zamawiającego.');
          return { ok: false, status: r.status, ...parsed };
        }
        return { ok: true };
      },
      { fallbackError: 'Nie udało się usunąć zamawiającego.' }
    );
    if (res.ok) {
      setDeleteTarget(null);
      setStatusBanner({
        type: 'success',
        text: `Usunięto zamawiającego „${target.name}” z bazy.`,
      });
      await fetchClients();
      await onRefreshState?.();
    }
  };

  const handleDeactivateFromDelete = async () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    await handleToggleActive({ ...target, isActive: true });
  };

  const openMergeModal = () => {
    mergeSubmit.clearError();
    const sorted = [...clients].sort((a, b) => a.name.localeCompare(b.name, 'pl'));
    setMergeSourceId(sorted[0]?.id || '');
    setMergeTargetId(sorted[1]?.id || '');
    setIsMergeOpen(true);
  };

  const handleConfirmMerge = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mergeSourceId || !mergeTargetId) {
      mergeSubmit.setValidationError('Wybierz zamawiającego źródłowego i docelowego.');
      return;
    }
    if (mergeSourceId === mergeTargetId) {
      mergeSubmit.setValidationError('Zamawiający źródłowy i docelowy muszą być różni.');
      return;
    }

    const res = await mergeSubmit.submit(
      async () => {
        const r = await fetch('/api/clients/merge', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sourceId: mergeSourceId, targetId: mergeTargetId }),
        });
        if (!r.ok) {
          const parsed = await parseApiErrorResponse(r, 'Nie udało się scalić zamawiających.');
          return { ok: false, status: r.status, ...parsed };
        }
        const data = await r.json().catch(() => null);
        return { ok: true, data };
      },
      { fallbackError: 'Błąd połączenia podczas scalania.' }
    );

    if (res.ok) {
      const merged = (res.data as any)?.merged;
      setIsMergeOpen(false);
      setStatusBanner({
        type: 'success',
        text: merged
          ? `Scalono „${merged.sourceName}” do „${merged.targetName}” (przeniesiono projekty: ${merged.projectsMoved}, przetargi: ${merged.tendersMoved}).`
          : 'Scalono zamawiających.',
      });
      await fetchClients();
      await onRefreshState?.();
    }
  };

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
      const content = typeof reader.result === 'string' ? reader.result : '';
      setCsvText(content);
      setCsvPreview(null);
    };
    reader.readAsText(file, 'utf-8');
  };

  const handleRunCsvPreview = async () => {
    if (!csvText.trim()) {
      importSubmit.setValidationError('Wklej dane CSV lub wczytaj plik przed podglądem.');
      return;
    }
    const res = await importSubmit.submit(
      async () => {
        const r = await fetch('/api/clients/import', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ csvText, dryRun: true }),
        });
        if (!r.ok) {
          const parsed = await parseApiErrorResponse(r, 'Nie udało się przeanalizować pliku CSV.');
          return { ok: false, status: r.status, ...parsed };
        }
        const data = await r.json().catch(() => null);
        return { ok: true, data };
      },
      { fallbackError: 'Błąd analizy CSV.' }
    );
    if (res.ok && res.data) {
      setCsvPreview(res.data as CsvPreviewResult);
    }
  };

  const handleCommitCsvImport = async () => {
    if (!csvText.trim()) {
      importSubmit.setValidationError('Brak danych CSV do zaimportowania.');
      return;
    }
    const res = await importSubmit.submit(
      async () => {
        const r = await fetch('/api/clients/import', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ csvText, dryRun: false }),
        });
        if (!r.ok) {
          const parsed = await parseApiErrorResponse(r, 'Nie udało się zaimportować zamawiających.');
          return { ok: false, status: r.status, ...parsed };
        }
        const data = await r.json().catch(() => null);
        return { ok: true, data };
      },
      { fallbackError: 'Błąd importu CSV.' }
    );
    if (res.ok) {
      const d = res.data as any;
      setIsImportOpen(false);
      setStatusBanner({
        type: 'success',
        text: `Zaimportowano ${d?.importedCount ?? 0} zamawiających (błędne/pominięte wiersze: ${d?.errorCount ?? 0}).`,
      });
      await fetchClients();
      await onRefreshState?.();
    }
  };

  const mergeSourceClient = useMemo(
    () => clients.find((c) => c.id === mergeSourceId) || null,
    [clients, mergeSourceId]
  );
  const mergeTargetClient = useMemo(
    () => clients.find((c) => c.id === mergeTargetId) || null,
    [clients, mergeTargetId]
  );

  const unusedSampleClients = useMemo(
    () => clients.filter((c) => Boolean(c.isSample) && (c.totalCount || 0) === 0),
    [clients]
  );
  const usedSampleClientsCount = useMemo(
    () => clients.filter((c) => Boolean(c.isSample) && (c.totalCount || 0) > 0).length,
    [clients]
  );

  const openSampleCleanupModal = () => {
    sampleCleanupSubmit.clearError();
    setIsSampleCleanupOpen(true);
  };

  const handleConfirmSampleCleanup = async () => {
    const res = await sampleCleanupSubmit.submit(
      async () => {
        const response = await fetch('/api/clients/cleanup-samples', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({}),
        });
        if (!response.ok) {
          const parsed = await parseApiErrorResponse(
            response,
            'Nie udało się usunąć nieużywanych przykładowych wpisów.'
          );
          return { ok: false, status: response.status, ...parsed };
        }
        const data = (await response.json().catch(() => null)) as {
          deletedCount: number;
          deleted: Array<{ id: string; name: string }>;
        } | null;
        return { ok: true, data: data ?? { deletedCount: 0, deleted: [] } };
      },
      { fallbackError: 'Błąd podczas usuwania przykładowych wpisów.' }
    );
    if (res.ok) {
      const count = res.data?.deletedCount ?? 0;
      setIsSampleCleanupOpen(false);
      setStatusBanner({
        type: 'success',
        text:
          count > 0
            ? `Usunięto nieużywane przykładowe wpisy zamawiających (${count}).`
            : 'Brak nieużywanych przykładowych wpisów do usunięcia.',
      });
      await fetchClients();
      await onRefreshState?.();
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h4 className="font-bold text-slate-900 dark:text-white text-sm flex items-center gap-2">
            <Building2 className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />
            <span>
              Wspólna baza zamawiających ({clients.length}/{CLIENT_LIMITS.maxClients})
            </span>
          </h4>
          <p className="text-slate-600 dark:text-slate-400 text-xs mt-0.5">
            Jednolita lista zamawiających, inwestorów i klientów współdzielona przez projekty oraz przetargi.
            Edycja automatycznie aktualizuje kopie danych w powiązanych rekordach.
          </p>
        </div>

        {canEdit && (
          <div className="flex flex-wrap items-center gap-2">
            {unusedSampleClients.length > 0 && (
              <button
                type="button"
                onClick={openSampleCleanupModal}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/50 text-xs font-semibold transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Usuń nieużywane przykładowe wpisy ({unusedSampleClients.length})</span>
              </button>
            )}
            <button
              type="button"
              disabled={clients.length < 2}
              onClick={openMergeModal}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 text-xs font-semibold transition-colors"
            >
              <GitMerge className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Scal duplikaty</span>
            </button>
            <button
              type="button"
              onClick={openImportModal}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold transition-colors"
            >
              <FileSpreadsheet className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Import CSV</span>
            </button>
            <button
              type="button"
              onClick={openCreateModal}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-sky-700 hover:bg-sky-800 text-white text-xs font-semibold shadow-xs transition-colors"
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Dodaj zamawiającego</span>
            </button>
          </div>
        )}
      </div>

      {!canEdit && (
        <div
          role="note"
          className="p-3 bg-slate-100 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-700 dark:text-slate-300 text-xs flex items-center gap-2"
        >
          <Lock className="w-4 h-4 text-slate-600 dark:text-slate-400 shrink-0" aria-hidden="true" />
          <span>Podgląd bazy zamawiających. Dodawanie, edycja i scalanie wymagają uprawnienia clients.edit.</span>
        </div>
      )}

      {statusBanner && (
        <div
          role="status"
          className={`p-3 rounded-lg border text-xs flex items-center justify-between gap-2 ${
            statusBanner.type === 'error'
              ? 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200'
              : 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
          }`}
        >
          <div className="flex items-center gap-2">
            {statusBanner.type === 'error' ? (
              <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
            ) : (
              <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
            )}
            <span>{statusBanner.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setStatusBanner(null)}
            aria-label="Zamknij komunikat"
            className="p-0.5 rounded hover:bg-black/5 dark:hover:bg-white/10"
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Search & Filter bar */}
      <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/30 text-slate-900 dark:text-slate-100 flex flex-wrap items-end gap-3">
        <div className="flex-1 min-w-[200px]">
          <label htmlFor={`${uid}-search`} className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
            Szukaj zamawiającego
          </label>
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" aria-hidden="true" />
            <input
              id={`${uid}-search`}
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Nazwa, skrót, NIP, e-mail..."
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white pl-8 pr-2.5 py-1.5 text-xs"
            />
          </div>
        </div>

        <div>
          <label htmlFor={`${uid}-kind`} className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
            Rodzaj
          </label>
          <select
            id={`${uid}-kind`}
            value={kindFilter}
            onChange={(e) => setKindFilter(e.target.value as 'all' | ClientKind)}
            className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white px-2.5 py-1.5 text-xs"
          >
            <option value="all">Wszyscy</option>
            <option value="public">Publiczny</option>
            <option value="private">Prywatny</option>
          </select>
        </div>

        <div>
          <label htmlFor={`${uid}-active`} className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
            Status
          </label>
          <select
            id={`${uid}-active`}
            value={activeFilter}
            onChange={(e) => setActiveFilter(e.target.value as 'all' | 'active' | 'inactive')}
            className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white px-2.5 py-1.5 text-xs"
          >
            <option value="all">Wszystkie</option>
            <option value="active">Aktywni</option>
            <option value="inactive">Nieaktywni</option>
          </select>
        </div>
      </div>

      {/* Table */}
      <div className="border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100">
        {loadError ? (
          <div className="p-6 text-center space-y-2 text-xs">
            <p className="text-rose-700 dark:text-rose-300 font-semibold">{loadError}</p>
            <button
              type="button"
              onClick={fetchClients}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 dark:bg-sky-700 text-white font-semibold"
            >
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Ponów</span>
            </button>
          </div>
        ) : isLoading && clients.length === 0 ? (
          <div role="status" className="p-6 text-center text-xs text-slate-600 dark:text-slate-400 flex items-center justify-center gap-2">
            <RefreshCw className="w-4 h-4 animate-spin" aria-hidden="true" />
            <span>Wczytywanie zamawiających...</span>
          </div>
        ) : (
          <ScrollRegion label="Tabela zamawiających" className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border-b border-slate-200 dark:border-slate-700">
                <tr>
                  <th scope="col" className="py-2.5 px-3 font-semibold">
                    <button type="button" onClick={() => handleSort('name')} className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white">
                      <span>Nazwa / Skrót</span>
                      {renderSortIcon('name')}
                    </button>
                  </th>
                  <th scope="col" className="py-2.5 px-3 font-semibold">
                    <button type="button" onClick={() => handleSort('kind')} className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white">
                      <span>Rodzaj</span>
                      {renderSortIcon('kind')}
                    </button>
                  </th>
                  {showContacts && (
                    <th scope="col" className="py-2.5 px-3 font-semibold">NIP / Kontakt</th>
                  )}
                  <th scope="col" className="py-2.5 px-3 font-semibold text-center">
                    <button type="button" onClick={() => handleSort('projectsCount')} className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white">
                      <span>Projekty</span>
                      {renderSortIcon('projectsCount')}
                    </button>
                  </th>
                  <th scope="col" className="py-2.5 px-3 font-semibold text-center">
                    <button type="button" onClick={() => handleSort('tendersCount')} className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white">
                      <span>Przetargi</span>
                      {renderSortIcon('tendersCount')}
                    </button>
                  </th>
                  <th scope="col" className="py-2.5 px-3 font-semibold text-center">
                    <button type="button" onClick={() => handleSort('isActive')} className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white">
                      <span>Status</span>
                      {renderSortIcon('isActive')}
                    </button>
                  </th>
                  {canEdit && <th scope="col" className="py-2.5 px-3 font-semibold text-right">Akcje</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {filteredAndSorted.length === 0 ? (
                  <tr>
                    <td
                      colSpan={4 + (showContacts ? 1 : 0) + (canEdit ? 1 : 0) + 1}
                      className="py-6 text-center text-slate-600 dark:text-slate-400"
                    >
                      Brak zamawiających spełniających kryteria filtrowania.
                    </td>
                  </tr>
                ) : (
                  filteredAndSorted.map((c) => {
                    const totalLinked = c.totalCount || 0;
                    const projTotal = (c.projectsCount || 0) + (c.trashCount || 0);
                    return (
                      <tr key={c.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/50 text-slate-900 dark:text-slate-100">
                        <td className="py-2.5 px-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-semibold text-slate-900 dark:text-white">{c.name}</span>
                            {c.isSample && (
                              <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold border bg-amber-50 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border-amber-300 dark:border-amber-700">
                                Przykładowy wpis
                              </span>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-2 text-[10px] text-slate-600 dark:text-slate-400">
                            {c.shortName && <span className="font-semibold text-sky-700 dark:text-sky-400">{c.shortName}</span>}
                            {showContacts && c.address && <span>{c.address}</span>}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${
                              c.kind === 'public'
                                ? 'bg-sky-50 dark:bg-sky-950/60 text-sky-800 dark:text-sky-300 border-sky-200 dark:border-sky-800'
                                : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                            }`}
                          >
                            {CLIENT_KIND_LABELS[c.kind]}
                          </span>
                        </td>
                        {showContacts && (
                          <td className="py-2.5 px-3 text-[11px] text-slate-700 dark:text-slate-300">
                            {c.nip && <div className="font-mono">NIP: {c.nip}</div>}
                            {c.contactPerson && <div>{c.contactPerson}</div>}
                            {(c.email || c.phone) && (
                              <div className="text-[10px] text-slate-600 dark:text-slate-400">
                                {[c.phone, c.email].filter(Boolean).join(' • ')}
                              </div>
                            )}
                            {!c.nip && !c.contactPerson && !c.email && !c.phone && '—'}
                          </td>
                        )}
                        <td className="py-2.5 px-3 text-center font-mono">
                          {projTotal}
                        </td>
                        <td className="py-2.5 px-3 text-center font-mono">
                          {c.tendersCount || 0}
                        </td>
                        <td className="py-2.5 px-3 text-center">
                          {canEdit ? (
                            <button
                              type="button"
                              onClick={() => handleToggleActive(c)}
                              className={`px-2 py-0.5 rounded text-[10px] font-semibold border transition-colors ${
                                c.isActive !== false
                                  ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800'
                                  : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-300 dark:border-slate-700'
                              }`}
                            >
                              {c.isActive !== false ? 'Aktywny' : 'Nieaktywny'}
                            </button>
                          ) : (
                            <span
                              className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${
                                c.isActive !== false
                                  ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800'
                                  : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-300 dark:border-slate-700'
                              }`}
                            >
                              {c.isActive !== false ? 'Aktywny' : 'Nieaktywny'}
                            </span>
                          )}
                        </td>
                        {canEdit && (
                          <td className="py-2.5 px-3 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => openEditModal(c)}
                                aria-label={`Edytuj zamawiającego ${c.name}`}
                                className="p-1 text-slate-600 dark:text-slate-400 hover:text-sky-700 dark:hover:text-sky-300"
                              >
                                <Edit3 className="w-3.5 h-3.5" aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  deleteSubmit.clearError();
                                  setDeleteTarget(c);
                                }}
                                aria-label={`Usuń zamawiającego ${c.name}`}
                                title={
                                  totalLinked > 0
                                    ? `Powiązany (${totalLinked}) — sprawdź opcje usunięcia lub dezaktywacji`
                                    : 'Usuń zamawiającego'
                                }
                                className="p-1 text-slate-600 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-400"
                              >
                                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                              </button>
                            </div>
                          </td>
                        )}
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </ScrollRegion>
        )}
      </div>

      {/* Add/Edit Modal */}
      {formModalState.isOpen && (
        <div
          className="fixed inset-0 z-70 bg-slate-950/65 backdrop-blur-2xs flex items-center justify-center p-4"
          {...formBackdropProps}
        >
          <div
            ref={formModalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${uid}-form-title`}
            className={`w-full max-w-xl max-h-[90vh] flex flex-col rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-2xl overflow-hidden ${formFlashClassName}`}
          >
            <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-900 dark:text-slate-100 flex items-center justify-between">
              <h3 id={`${uid}-form-title`} className="text-sm font-bold text-slate-900 dark:text-white">
                {formModalState.editing ? 'Edycja zamawiającego' : 'Nowy zamawiający'}
              </h3>
              <button
                type="button"
                onClick={() => setFormModalState({ isOpen: false, editing: null })}
                aria-label="Zamknij formularz zamawiającego"
                className="p-1 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={handleSaveForm} className="p-5 overflow-y-auto space-y-3 text-xs">
              <FormError
                id={`${uid}-form-error`}
                error={formSubmit.submitError}
                alertRef={formSubmit.alertRef}
                onDismiss={formSubmit.clearError}
              />

              <div>
                <label htmlFor={`${uid}-f-name`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                  Pełna nazwa <span className="text-rose-600 dark:text-rose-400">*</span>
                </label>
                <input
                  id={`${uid}-f-name`}
                  type="text"
                  required
                  maxLength={CLIENT_LIMITS.nameMax}
                  disabled={formSubmit.isSubmitting}
                  value={fName}
                  onChange={(e) => setFName(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-3 py-1.5"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor={`${uid}-f-short`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                    Nazwa skrócona
                  </label>
                  <input
                    id={`${uid}-f-short`}
                    type="text"
                    maxLength={CLIENT_LIMITS.shortNameMax}
                    disabled={formSubmit.isSubmitting}
                    value={fShortName}
                    onChange={(e) => setFShortName(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-3 py-1.5"
                  />
                </div>
                <div>
                  <label htmlFor={`${uid}-f-kind`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                    Rodzaj
                  </label>
                  <select
                    id={`${uid}-f-kind`}
                    disabled={formSubmit.isSubmitting}
                    value={fKind}
                    onChange={(e) => setFKind(e.target.value as ClientKind)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-2.5 py-1.5"
                  >
                    <option value="public">Publiczny (uczestniczy w przetargach)</option>
                    <option value="private">Prywatny</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor={`${uid}-f-nip`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                    NIP
                  </label>
                  <input
                    id={`${uid}-f-nip`}
                    type="text"
                    maxLength={CLIENT_LIMITS.nipMax}
                    disabled={formSubmit.isSubmitting}
                    value={fNip}
                    onChange={(e) => setFNip(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-3 py-1.5 font-mono"
                  />
                </div>
                <div>
                  <label htmlFor={`${uid}-f-contact`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                    Osoba kontaktowa
                  </label>
                  <input
                    id={`${uid}-f-contact`}
                    type="text"
                    maxLength={CLIENT_LIMITS.fieldMax}
                    disabled={formSubmit.isSubmitting}
                    value={fContactPerson}
                    onChange={(e) => setFContactPerson(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-3 py-1.5"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor={`${uid}-f-email`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                    E-mail
                  </label>
                  <input
                    id={`${uid}-f-email`}
                    type="email"
                    maxLength={CLIENT_LIMITS.fieldMax}
                    disabled={formSubmit.isSubmitting}
                    value={fEmail}
                    onChange={(e) => setFEmail(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-3 py-1.5"
                  />
                </div>
                <div>
                  <label htmlFor={`${uid}-f-phone`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                    Telefon
                  </label>
                  <input
                    id={`${uid}-f-phone`}
                    type="text"
                    maxLength={CLIENT_LIMITS.fieldMax}
                    disabled={formSubmit.isSubmitting}
                    value={fPhone}
                    onChange={(e) => setFPhone(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-3 py-1.5"
                  />
                </div>
              </div>

              <div>
                <label htmlFor={`${uid}-f-address`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                  Adres
                </label>
                <input
                  id={`${uid}-f-address`}
                  type="text"
                  maxLength={CLIENT_LIMITS.fieldMax}
                  disabled={formSubmit.isSubmitting}
                  value={fAddress}
                  onChange={(e) => setFAddress(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-3 py-1.5"
                />
              </div>

              <div>
                <label htmlFor={`${uid}-f-notes`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                  Uwagi wewnętrzne
                </label>
                <textarea
                  id={`${uid}-f-notes`}
                  rows={2}
                  maxLength={CLIENT_LIMITS.notesMax}
                  disabled={formSubmit.isSubmitting}
                  value={fNotes}
                  onChange={(e) => setFNotes(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-3 py-1.5"
                />
              </div>

              <label className="inline-flex items-center gap-2 cursor-pointer text-slate-800 dark:text-slate-200">
                <input
                  type="checkbox"
                  checked={fIsActive}
                  disabled={formSubmit.isSubmitting}
                  onChange={(e) => setFIsActive(e.target.checked)}
                />
                <span>Aktywny na listach wyboru</span>
              </label>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
                <button
                  ref={formCancelRef}
                  type="button"
                  disabled={formSubmit.isSubmitting}
                  onClick={() => setFormModalState({ isOpen: false, editing: null })}
                  className="px-3.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 font-semibold"
                >
                  Anuluj
                </button>
                <button
                  type="submit"
                  disabled={formSubmit.isSubmitting}
                  className="px-4 py-1.5 rounded-lg bg-sky-700 hover:bg-sky-800 disabled:opacity-50 text-white font-semibold"
                >
                  {formSubmit.isSubmitting ? 'Zapisywanie...' : 'Zapisz'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete Guard Modal */}
      {deleteTarget && (
        <div
          className="fixed inset-0 z-70 bg-slate-950/65 backdrop-blur-2xs flex items-center justify-center p-4"
          {...deleteBackdropProps}
        >
          <div
            ref={deleteModalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${uid}-del-title`}
            className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-2xl p-5 space-y-3 text-xs"
          >
            <div className="flex items-center gap-2 text-rose-700 dark:text-rose-400">
              <AlertTriangle className="w-5 h-5 shrink-0" aria-hidden="true" />
              <h3 id={`${uid}-del-title`} className="text-sm font-bold text-slate-900 dark:text-white">
                Usuwanie zamawiającego
              </h3>
            </div>

            <FormError
              id={`${uid}-del-error`}
              error={deleteSubmit.submitError}
              alertRef={deleteSubmit.alertRef}
              onDismiss={deleteSubmit.clearError}
            />

            {(deleteTarget.totalCount || 0) > 0 ? (
              <p className="text-slate-700 dark:text-slate-300 leading-relaxed">
                Nie można usunąć zamawiającego <strong>{deleteTarget.name}</strong>, ponieważ jest powiązany z projektami ({(deleteTarget.projectsCount || 0) + (deleteTarget.trashCount || 0)}) lub przetargami ({deleteTarget.tendersCount || 0}). Możesz oznaczyć go jako nieaktywnego.
              </p>
            ) : (
              <p className="text-slate-700 dark:text-slate-300 leading-relaxed">
                Czy na pewno chcesz trwale usunąć zamawiającego <strong>{deleteTarget.name}</strong> z bazy?
              </p>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
              <button
                ref={deleteCancelRef}
                type="button"
                disabled={deleteSubmit.isSubmitting}
                onClick={() => setDeleteTarget(null)}
                className="px-3.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 font-semibold"
              >
                Anuluj
              </button>
              {(deleteTarget.totalCount || 0) > 0 ? (
                deleteTarget.isActive !== false && (
                  <button
                    type="button"
                    onClick={handleDeactivateFromDelete}
                    className="px-3.5 py-1.5 rounded-lg bg-amber-700 hover:bg-amber-800 text-white font-semibold"
                  >
                    Oznacz jako nieaktywnego
                  </button>
                )
              ) : (
                <button
                  type="button"
                  disabled={deleteSubmit.isSubmitting}
                  onClick={handleConfirmDelete}
                  className="px-3.5 py-1.5 rounded-lg bg-rose-700 hover:bg-rose-800 disabled:opacity-50 text-white font-semibold"
                >
                  {deleteSubmit.isSubmitting ? 'Usuwanie...' : 'Tak, usuń'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Merge Duplicates Modal */}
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
            <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-900 dark:text-slate-100 flex items-center justify-between">
              <h3 id={`${uid}-merge-title`} className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <GitMerge className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                <span>Scal duplikaty zamawiających</span>
              </h3>
              <button
                type="button"
                onClick={() => setIsMergeOpen(false)}
                aria-label="Zamknij okno scalania"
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
                Wszystkie projekty i przetargi powiązane z rekordem źródłowym zostaną przepisane na rekord docelowy, a rekord źródłowy zostanie usunięty.
              </p>

              <div>
                <label htmlFor={`${uid}-merge-src`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                  Zamawiający źródłowy (zostanie usunięty)
                </label>
                <select
                  id={`${uid}-merge-src`}
                  value={mergeSourceId}
                  onChange={(e) => setMergeSourceId(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-2.5 py-1.5"
                >
                  {clients.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({CLIENT_KIND_LABELS[c.kind]}, proj: {(c.projectsCount || 0) + (c.trashCount || 0)}, przet: {c.tendersCount || 0})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor={`${uid}-merge-dst`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                  Zamawiający docelowy (zostanie zachowany)
                </label>
                <select
                  id={`${uid}-merge-dst`}
                  value={mergeTargetId}
                  onChange={(e) => setMergeTargetId(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-2.5 py-1.5"
                >
                  {clients.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({CLIENT_KIND_LABELS[c.kind]}, proj: {(c.projectsCount || 0) + (c.trashCount || 0)}, przet: {c.tendersCount || 0})
                    </option>
                  ))}
                </select>
              </div>

              {mergeSourceClient && mergeTargetClient && mergeSourceClient.id !== mergeTargetClient.id && (
                <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200 text-[11px] space-y-1">
                  <div>
                    Przeniesione zostaną powiązania z <strong>{mergeSourceClient.name}</strong>: projekty ({(mergeSourceClient.projectsCount || 0) + (mergeSourceClient.trashCount || 0)}), przetargi ({mergeSourceClient.tendersCount || 0}).
                  </div>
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
                  disabled={mergeSubmit.isSubmitting || !mergeSourceId || !mergeTargetId || mergeSourceId === mergeTargetId}
                  className="px-4 py-1.5 rounded-lg bg-sky-700 hover:bg-sky-800 disabled:opacity-50 text-white font-semibold"
                >
                  {mergeSubmit.isSubmitting ? 'Scalanie...' : 'Scal rekordy'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* CSV Import Modal */}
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
            <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-900 dark:text-slate-100 flex items-center justify-between">
              <h3 id={`${uid}-import-title`} className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <FileSpreadsheet className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                <span>Import zamawiających z CSV</span>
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

            <ScrollRegion label="Zawartość okna importu zamawiających z CSV" className="p-5 overflow-y-auto space-y-3">
              <FormError
                id={`${uid}-import-error`}
                error={importSubmit.submitError}
                alertRef={importSubmit.alertRef}
                onDismiss={importSubmit.clearError}
              />

              <p className="text-slate-600 dark:text-slate-300">
                Obsługiwane kolumny (separator <code className="font-mono">;</code> lub <code className="font-mono">,</code>):{' '}
                <span className="font-mono text-[11px]">nazwa; skrót; rodzaj; nip; adres; osoba kontaktowa; e-mail; telefon; uwagi</span>.
              </p>

              <div className="flex flex-wrap items-center gap-2">
                <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 cursor-pointer font-semibold">
                  <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Wczytaj plik .csv</span>
                  <input type="file" accept=".csv,text/csv" onChange={handleCsvFileUpload} className="sr-only" />
                </label>
              </div>

              <div>
                <label htmlFor={`${uid}-csv-text`} className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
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
                  placeholder={'nazwa;skrót;rodzaj;nip\nGmina Kraków;GMK;publiczny;6761013717'}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-3 py-2 font-mono text-[11px]"
                />
              </div>

              {csvPreview && (
                <div className="space-y-2 border border-slate-200 dark:border-slate-700 rounded-lg p-3 bg-slate-50 dark:bg-slate-800/40 text-slate-900 dark:text-slate-100">
                  <div className="flex flex-wrap items-center justify-between gap-2 font-semibold">
                    <span>
                      Podgląd: {csvPreview.validCount} poprawnych / {csvPreview.errorCount} błędów (razem {csvPreview.totalRows})
                    </span>
                  </div>

                  {csvPreview.errors.length > 0 && (
                    <ScrollRegion label="Lista błędów importu zamawiających CSV" className="max-h-28 overflow-y-auto">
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
                      label="Podgląd wierszy importu zamawiających CSV"
                      className="max-h-40 overflow-y-auto border border-slate-200 dark:border-slate-700 rounded bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                    >
                      <table className="w-full text-left text-[11px]">
                        <thead className="bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200">
                          <tr>
                            <th className="py-1 px-2">#</th>
                            <th className="py-1 px-2">Nazwa</th>
                            <th className="py-1 px-2">Rodzaj</th>
                            <th className="py-1 px-2">Status</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                          {csvPreview.rows.slice(0, 50).map((row) => (
                            <tr key={row.rowNumber}>
                              <td className="py-1 px-2 font-mono">{row.rowNumber}</td>
                              <td className="py-1 px-2">{row.name || '—'}</td>
                              <td className="py-1 px-2">
                                {row.kind === 'public'
                                  ? 'Publiczny'
                                  : row.kind === 'private'
                                    ? 'Prywatny'
                                    : row.kind || '—'}
                              </td>
                              <td className="py-1 px-2">
                                {!row.error ? (
                                  <span className="text-emerald-700 dark:text-emerald-300 font-semibold">OK</span>
                                ) : (
                                  <span className="text-rose-700 dark:text-rose-300 font-semibold">{row.error}</span>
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

            <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-900 dark:text-slate-100 flex flex-wrap items-center justify-end gap-2">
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
                onClick={handleRunCsvPreview}
                className="px-3.5 py-1.5 rounded-lg border border-sky-700 dark:border-sky-600 text-sky-800 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/40 font-semibold disabled:opacity-50"
              >
                Podgląd importu
              </button>
              <button
                type="button"
                disabled={importSubmit.isSubmitting || !csvText.trim() || (csvPreview !== null && csvPreview.validCount === 0)}
                onClick={handleCommitCsvImport}
                className="px-4 py-1.5 rounded-lg bg-sky-700 hover:bg-sky-800 disabled:opacity-50 text-white font-semibold"
              >
                {importSubmit.isSubmitting ? 'Importowanie...' : `Importuj${csvPreview ? ` (${csvPreview.validCount})` : ''}`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Sample Clients Cleanup Confirmation Modal */}
      {isSampleCleanupOpen && (
        <div
          className="fixed inset-0 z-70 bg-slate-950/65 backdrop-blur-2xs flex items-center justify-center p-4"
          {...sampleCleanupBackdropProps}
        >
          <div
            ref={sampleCleanupModalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${uid}-sample-cleanup-title`}
            className="w-full max-w-lg max-h-[90vh] flex flex-col rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-2xl overflow-hidden text-xs"
          >
            <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-900 dark:text-slate-100 flex items-center justify-between">
              <h3
                id={`${uid}-sample-cleanup-title`}
                className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2"
              >
                <Trash2 className="w-4 h-4 text-amber-700 dark:text-amber-400" aria-hidden="true" />
                <span>Usuń nieużywane przykładowe wpisy</span>
              </h3>
              <button
                type="button"
                disabled={sampleCleanupSubmit.isSubmitting}
                onClick={() => setIsSampleCleanupOpen(false)}
                aria-label="Zamknij okno usuwania przykładowych wpisów"
                className="p-1 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800 disabled:opacity-50"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            <ScrollRegion
              label="Podgląd przykładowych zamawiających do usunięcia"
              className="p-5 overflow-y-auto space-y-3"
            >
              <FormError
                id={`${uid}-sample-cleanup-error`}
                error={sampleCleanupSubmit.submitError}
                alertRef={sampleCleanupSubmit.alertRef}
                onDismiss={sampleCleanupSubmit.clearError}
              />

              <p className="text-slate-700 dark:text-slate-300">
                Poniższe rekordy dokładnie odpowiadają dawnym przykładowym wpisom domyślnym, nie były
                edytowane przez użytkowników i nie są powiązane z żadnym projektem ani przetargiem.
                Usunięcie zostanie odnotowane w dzienniku bezpieczeństwa.
              </p>

              {unusedSampleClients.length === 0 ? (
                <div className="p-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 text-slate-600 dark:text-slate-300">
                  Brak nieużywanych przykładowych wpisów do usunięcia.
                </div>
              ) : (
                <ul className="divide-y divide-slate-200 dark:divide-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/40 text-slate-900 dark:text-slate-100">
                  {unusedSampleClients.map((sample) => (
                    <li key={sample.id} className="px-3 py-2 space-y-0.5">
                      <div className="font-semibold text-slate-900 dark:text-white">
                        {sample.name}
                      </div>
                      {showContacts && (sample.nip || sample.email) && (
                        <div className="text-[11px] text-slate-600 dark:text-slate-400">
                          {[sample.nip ? `NIP: ${sample.nip}` : null, sample.email]
                            .filter(Boolean)
                            .join(' • ')}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}

              {usedSampleClientsCount > 0 && (
                <p className="text-[11px] text-amber-900 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 rounded-lg px-3 py-2">
                  Pominięto przykładowe wpisy powiązane z projektami lub przetargami ({usedSampleClientsCount}).
                </p>
              )}
            </ScrollRegion>

            <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-900 dark:text-slate-100 flex items-center justify-end gap-2">
              <button
                ref={sampleCleanupCancelRef}
                type="button"
                disabled={sampleCleanupSubmit.isSubmitting}
                onClick={() => setIsSampleCleanupOpen(false)}
                className="px-3.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 font-semibold"
              >
                Anuluj
              </button>
              <button
                type="button"
                disabled={sampleCleanupSubmit.isSubmitting || unusedSampleClients.length === 0}
                onClick={() => void handleConfirmSampleCleanup()}
                className="px-4 py-1.5 rounded-lg bg-rose-700 hover:bg-rose-800 disabled:opacity-50 text-white font-semibold"
              >
                {sampleCleanupSubmit.isSubmitting
                  ? 'Usuwanie...'
                  : `Usuń (${unusedSampleClients.length})`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default ClientsTab;
