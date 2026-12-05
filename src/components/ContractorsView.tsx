import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ScrollRegion } from './ScrollRegion';
import type {
  Company,
  Contractor,
  ContractorOrderStatus,
  ContractorReminderConfig,
  User,
} from '../types';
import {
  ALLOWED_CONTRACTOR_REMINDER_DAYS,
  CONTRACTOR_LIMITS,
  CONTRACTOR_ORDER_STATUSES,
  CONTRACTOR_ORDER_STATUS_LABELS,
  canEditContractorsModule,
  canViewContractorsModule,
  createDefaultContractorReminders,
  isContractorOrderOpen,
  type ContractorListSummaryItem,
  type ContractorOrderView,
  type ContractorOrdersFeedItem,
  type ContractorSentReminderItem,
} from '../utils/contractors';
import { normalizeClientSearchText } from '../utils/clients';
import { evaluateProjectDeadline, getTodayIsoInTimezone } from '../utils/deadlines';
import { formatCsvCell, formatPln } from '../utils/economy';
import { SYSTEM_CONTRACTOR_CATEGORY_ID } from '../utils/variablesSchema';
import { useAppTimezone, useVariables } from '../hooks/useVariables';
import { useFocusTrap } from '../utils/useFocusTrap';
import { useDismissOnOutsideClick } from '../hooks/useDismissOnOutsideClick';
import { parseApiErrorResponse, useFormSubmit } from '../hooks/useFormSubmit';
import { FormError } from './FormError';
import { ProjectNameLabel } from './ProjectNameLabel';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Bell,
  BellOff,
  Briefcase,
  Building2,
  Calendar,
  CheckCircle2,
  Clock,
  Download,
  Edit3,
  History,
  Mail,
  Phone,
  Plus,
  RefreshCw,
  Search,
  Send,
  Settings as SettingsIcon,
  Trash2,
  User as UserIcon,
  X,
} from 'lucide-react';

type SubTab = 'list' | 'deadlines';
type ContractorSortKey =
  | 'name'
  | 'category'
  | 'openOrdersCount'
  | 'nearestDeliveryDueDate'
  | 'totalValue';

interface ContractorDetailPayload {
  contractor: Contractor;
  orders: ContractorOrderView[];
  sentReminders: ContractorSentReminderItem[];
  summary: {
    ordersCount: number;
    openOrdersCount: number;
    overdueOrdersCount: number;
    dueThisWeekOrdersCount: number;
    totalNet: number | null;
    totalGross: number | null;
    hasFinancialAccess: boolean;
  };
}

interface ReminderPreviewPayload {
  contractorId: string;
  contractorName: string;
  to: string;
  cc: string[];
  subject: string;
  text: string;
  html: string;
  ordersCount: number;
  date?: string;
  smtpConfigured: boolean;
}

interface OrderRowDraft {
  orderStatus: ContractorOrderStatus | '';
  deliveryDueDate: string;
  saving?: boolean;
  error?: string | null;
}

export interface ContractorsViewProps {
  currentUser: User | null;
  companies?: Company[];
  onRefreshState?: () => Promise<void> | void;
  pendingContractorId?: string | null;
  onConsumePendingContractor?: () => void;
  onOpenSettingsTab?: () => void;
  onNotify?: (message: string, type?: 'success' | 'error' | 'info') => void;
}

const ORDER_STATUS_BADGE_MAP: Record<ContractorOrderStatus, string> = {
  planned:
    'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700',
  ordered:
    'bg-sky-50 dark:bg-sky-950/60 text-sky-800 dark:text-sky-300 border-sky-200 dark:border-sky-800',
  in_progress:
    'bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800',
  delivered:
    'bg-teal-50 dark:bg-teal-950/60 text-teal-800 dark:text-teal-300 border-teal-200 dark:border-teal-800',
  accepted:
    'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800',
};

const REMINDER_KIND_LABELS: Record<'upcoming' | 'overdue' | 'manual', string> = {
  upcoming: 'Nadchodzący termin',
  overdue: 'Po terminie',
  manual: 'Ręczne',
};

function orderDraftKey(projectId: string, costId: string): string {
  return `${projectId}::${costId}`;
}

export const ContractorsView: React.FC<ContractorsViewProps> = ({
  currentUser,
  onRefreshState,
  pendingContractorId,
  onConsumePendingContractor,
  onOpenSettingsTab,
  onNotify,
}) => {
  const uid = useId();
  const { contractorCategories, projectDeadline } = useVariables();
  const appTimezone = useAppTimezone();
  const todayIso = useMemo(() => getTodayIsoInTimezone(appTimezone), [appTimezone]);

  const canView = canViewContractorsModule(currentUser);
  const canEdit = canEditContractorsModule(currentUser);

  const categoryLabelMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const cat of contractorCategories) {
      m.set(cat.id, cat.label);
    }
    return m;
  }, [contractorCategories]);

  const [subTab, setSubTab] = useState<SubTab>('list');
  const [contractors, setContractors] = useState<ContractorListSummaryItem[]>([]);
  const [isLoadingList, setIsLoadingList] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  // List filters & sorting
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [activeFilter, setActiveFilter] = useState<'all' | 'active' | 'inactive'>('active');
  const [overdueOnlyFilter, setOverdueOnlyFilter] = useState(false);
  const [sortKey, setSortKey] = useState<ContractorSortKey>('name');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');

  // Feed ("Wg terminów") state
  const [ordersFeed, setOrdersFeed] = useState<ContractorOrdersFeedItem[]>([]);
  const [feedSummary, setFeedSummary] = useState<{
    openOrdersCount: number;
    overdueOrdersCount: number;
    dueThisWeekOrdersCount: number;
  }>({ openOrdersCount: 0, overdueOrdersCount: 0, dueThisWeekOrdersCount: 0 });
  const [isLoadingFeed, setIsLoadingFeed] = useState(false);
  const [feedError, setFeedError] = useState<string | null>(null);
  const [feedCategoryFilter, setFeedCategoryFilter] = useState<string>('all');
  const [feedContractorFilter, setFeedContractorFilter] = useState<string>('all');
  const [feedStatusFilter, setFeedStatusFilter] = useState<'open' | 'all' | 'overdue'>('open');

  // Detail Drawer (Group A dismiss)
  const [selectedContractorId, setSelectedContractorId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ContractorDetailPayload | null>(null);
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const drawerRef = useRef<HTMLDivElement>(null);

  // Create / Edit Contractor Modal (Group B form)
  const [formModal, setFormModal] = useState<{
    isOpen: boolean;
    editing: Contractor | null;
  }>({ isOpen: false, editing: null });
  const formModalRef = useRef<HTMLDivElement>(null);
  const formCancelRef = useRef<HTMLButtonElement>(null);
  const formSubmit = useFormSubmit<Contractor>();
  const [fName, setFName] = useState('');
  const [fCategoryIds, setFCategoryIds] = useState<string[]>([SYSTEM_CONTRACTOR_CATEGORY_ID]);
  const [fNip, setFNip] = useState('');
  const [fAddress, setFAddress] = useState('');
  const [fContactPerson, setFContactPerson] = useState('');
  const [fEmail, setFEmail] = useState('');
  const [fPhone, setFPhone] = useState('');
  const [fNotes, setFNotes] = useState('');
  const [fIsActive, setFIsActive] = useState(true);

  // Delete Contractor Confirm Modal (Group B)
  const [deleteTarget, setDeleteTarget] = useState<Contractor | null>(null);
  const deleteModalRef = useRef<HTMLDivElement>(null);
  const deleteCancelRef = useRef<HTMLButtonElement>(null);
  const deleteSubmit = useFormSubmit();

  // Reminder settings saving state in drawer
  const [reminderSaving, setReminderSaving] = useState(false);
  const [reminderError, setReminderError] = useState<string | null>(null);
  const [reminderSavedBanner, setReminderSavedBanner] = useState(false);

  // Send Reminder Preview + Confirm Modal (Group B)
  const [reminderPreviewModal, setReminderPreviewModal] = useState<{
    isOpen: boolean;
    preview: ReminderPreviewPayload | null;
  }>({ isOpen: false, preview: null });
  const [isLoadingPreview, setIsLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const reminderModalRef = useRef<HTMLDivElement>(null);
  const reminderCancelRef = useRef<HTMLButtonElement>(null);
  const reminderSendSubmit = useFormSubmit();

  // Inline Order row drafts (shared cleanly by drawer and "Wg terminów")
  // Preserves entered status / deliveryDueDate even on server error!
  const [orderDrafts, setOrderDrafts] = useState<Record<string, OrderRowDraft>>({});

  const fetchContractors = useCallback(async () => {
    if (!canView) return;
    setIsLoadingList(true);
    setListError(null);
    try {
      const res = await fetch('/api/contractors', { credentials: 'same-origin' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setListError(data?.error || 'Nie udało się pobrać listy kontrahentów.');
        return;
      }
      setContractors(Array.isArray(data.contractors) ? data.contractors : []);
    } catch (err: any) {
      setListError(err?.message || 'Błąd połączenia z serwerem.');
    } finally {
      setIsLoadingList(false);
    }
  }, [canView]);

  const fetchOrdersFeed = useCallback(async () => {
    if (!canView) return;
    setIsLoadingFeed(true);
    setFeedError(null);
    try {
      const res = await fetch('/api/contractors/orders', { credentials: 'same-origin' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFeedError(data?.error || 'Nie udało się pobrać listy zamówień.');
        return;
      }
      setOrdersFeed(Array.isArray(data.orders) ? data.orders : []);
      if (data.summary) {
        setFeedSummary({
          openOrdersCount: Number(data.summary.openOrdersCount || 0),
          overdueOrdersCount: Number(data.summary.overdueOrdersCount || 0),
          dueThisWeekOrdersCount: Number(data.summary.dueThisWeekOrdersCount || 0),
        });
      }
    } catch (err: any) {
      setFeedError(err?.message || 'Błąd połączenia z serwerem.');
    } finally {
      setIsLoadingFeed(false);
    }
  }, [canView]);

  const fetchContractorDetail = useCallback(
    async (contractorId: string) => {
      if (!canView || !contractorId) return;
      setIsLoadingDetail(true);
      setDetailError(null);
      try {
        const res = await fetch(`/api/contractors/${encodeURIComponent(contractorId)}`, {
          credentials: 'same-origin',
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setDetailError(data?.error || 'Nie udało się pobrać szczegółów kontrahenta.');
          return;
        }
        setDetail(data as ContractorDetailPayload);
      } catch (err: any) {
        setDetailError(err?.message || 'Błąd połączenia z serwerem.');
      } finally {
        setIsLoadingDetail(false);
      }
    },
    [canView]
  );

  useEffect(() => {
    void fetchContractors();
  }, [fetchContractors]);

  useEffect(() => {
    if (subTab === 'deadlines') {
      void fetchOrdersFeed();
    }
  }, [subTab, fetchOrdersFeed]);

  useEffect(() => {
    if (pendingContractorId && canView) {
      setSelectedContractorId(pendingContractorId);
      setPreviewError(null);
      setReminderError(null);
      setReminderSavedBanner(false);
      void fetchContractorDetail(pendingContractorId);
      onConsumePendingContractor?.();
    }
  }, [pendingContractorId, canView, fetchContractorDetail, onConsumePendingContractor]);

  const openContractorDrawer = (contractorId: string) => {
    setSelectedContractorId(contractorId);
    setDetail(null);
    setDetailError(null);
    setPreviewError(null);
    setReminderError(null);
    setReminderSavedBanner(false);
    void fetchContractorDetail(contractorId);
  };

  const closeContractorDrawer = useCallback(() => {
    setSelectedContractorId(null);
    setDetail(null);
    setDetailError(null);
    setPreviewError(null);
  }, []);

  const hasNestedModalOpen = Boolean(
    formModal.isOpen || deleteTarget || reminderPreviewModal.isOpen
  );

  const { backdropProps: drawerBackdropProps } = useDismissOnOutsideClick({
    isOpen: Boolean(selectedContractorId),
    mode: 'dismiss',
    panelRef: drawerRef,
    onDismiss: closeContractorDrawer,
    disabled: hasNestedModalOpen,
  });

  useFocusTrap({
    isOpen: Boolean(selectedContractorId),
    containerRef: drawerRef,
    onClose: closeContractorDrawer,
    disableEscape: hasNestedModalOpen,
  });

  const { backdropProps: formBackdropProps, flashClassName: formFlashClassName } =
    useDismissOnOutsideClick({
      isOpen: formModal.isOpen,
      mode: 'form',
      panelRef: formModalRef,
      onDismiss: () => setFormModal({ isOpen: false, editing: null }),
      disabled: formSubmit.isSubmitting,
      cancelButtonRef: formCancelRef,
    });

  useFocusTrap({
    isOpen: formModal.isOpen,
    containerRef: formModalRef,
    onClose: () => setFormModal({ isOpen: false, editing: null }),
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

  const { backdropProps: reminderBackdropProps } = useDismissOnOutsideClick({
    isOpen: reminderPreviewModal.isOpen,
    mode: 'form',
    panelRef: reminderModalRef,
    onDismiss: () => setReminderPreviewModal({ isOpen: false, preview: null }),
    disabled: reminderSendSubmit.isSubmitting,
    cancelButtonRef: reminderCancelRef,
  });

  useFocusTrap({
    isOpen: reminderPreviewModal.isOpen,
    containerRef: reminderModalRef,
    onClose: () => setReminderPreviewModal({ isOpen: false, preview: null }),
    disableEscape: reminderSendSubmit.isSubmitting,
  });

  const anyFinancialAccess = useMemo(
    () => contractors.some((c) => c.hasFinancialAccess),
    [contractors]
  );

  // Summary card counts across accessible contractors
  const globalSummary = useMemo(() => {
    if (subTab === 'deadlines' && ordersFeed.length > 0) {
      return feedSummary;
    }
    return contractors.reduce(
      (acc, c) => {
        acc.openOrdersCount += c.openOrdersCount || 0;
        acc.overdueOrdersCount += c.overdueOrdersCount || 0;
        acc.dueThisWeekOrdersCount += c.dueThisWeekOrdersCount || 0;
        return acc;
      },
      { openOrdersCount: 0, overdueOrdersCount: 0, dueThisWeekOrdersCount: 0 }
    );
  }, [contractors, subTab, ordersFeed.length, feedSummary]);

  const filteredAndSortedContractors = useMemo(() => {
    const cleanQ = normalizeClientSearchText(searchQuery);
    const tokens = cleanQ ? cleanQ.split(' ').filter(Boolean) : [];

    const filtered = contractors.filter((c) => {
      if (categoryFilter !== 'all') {
        const cats = Array.isArray(c.categoryIds) ? c.categoryIds : [];
        if (!cats.includes(categoryFilter)) return false;
      }
      if (activeFilter === 'active' && c.isActive === false) return false;
      if (activeFilter === 'inactive' && c.isActive !== false) return false;
      if (overdueOnlyFilter && !c.hasOverdueOrders) return false;
      if (tokens.length > 0) {
        const catLabels = (Array.isArray(c.categoryIds) ? c.categoryIds : [])
          .map((id) => categoryLabelMap.get(id) || id)
          .join(' ');
        const hay = normalizeClientSearchText(
          [c.name, c.nip || '', c.contactPerson || '', c.email || '', c.phone || '', catLabels].join(' ')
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
      if (sortKey === 'category') {
        const aCat = (a.categoryIds || []).map((id) => categoryLabelMap.get(id) || id).join(', ');
        const bCat = (b.categoryIds || []).map((id) => categoryLabelMap.get(id) || id).join(', ');
        const cmp = aCat.localeCompare(bCat, 'pl', { sensitivity: 'base' });
        return (cmp !== 0 ? cmp : a.name.localeCompare(b.name, 'pl', { sensitivity: 'base' })) * dir;
      }
      if (sortKey === 'openOrdersCount') {
        const cmp = (a.openOrdersCount || 0) - (b.openOrdersCount || 0);
        return (cmp !== 0 ? cmp : a.name.localeCompare(b.name, 'pl', { sensitivity: 'base' })) * dir;
      }
      if (sortKey === 'nearestDeliveryDueDate') {
        const aDue = a.nearestDeliveryDueDate || (dir === 1 ? '9999-12-31' : '0000-01-01');
        const bDue = b.nearestDeliveryDueDate || (dir === 1 ? '9999-12-31' : '0000-01-01');
        const cmp = aDue.localeCompare(bDue);
        return (cmp !== 0 ? cmp : a.name.localeCompare(b.name, 'pl', { sensitivity: 'base' })) * dir;
      }
      if (sortKey === 'totalValue') {
        const aVal = a.totalNet ?? -1;
        const bVal = b.totalNet ?? -1;
        return (aVal - bVal) * dir;
      }
      return 0;
    });
  }, [
    contractors,
    searchQuery,
    categoryFilter,
    activeFilter,
    overdueOnlyFilter,
    sortKey,
    sortDir,
    categoryLabelMap,
  ]);

  const handleSort = (key: ContractorSortKey) => {
    if (key === 'totalValue' && !anyFinancialAccess) return;
    if (sortKey === key) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'openOrdersCount' || key === 'totalValue' ? 'desc' : 'asc');
    }
  };

  const renderSortIcon = (key: ContractorSortKey) => {
    if (sortKey !== key) {
      return <ArrowUpDown className="w-3 h-3 opacity-50" aria-hidden="true" />;
    }
    return sortDir === 'asc' ? (
      <ArrowUp className="w-3 h-3 text-sky-700 dark:text-sky-400" aria-hidden="true" />
    ) : (
      <ArrowDown className="w-3 h-3 text-sky-700 dark:text-sky-400" aria-hidden="true" />
    );
  };

  // Create / Edit modal helpers
  const openCreateModal = () => {
    formSubmit.clearError();
    setFName('');
    setFCategoryIds([SYSTEM_CONTRACTOR_CATEGORY_ID]);
    setFNip('');
    setFAddress('');
    setFContactPerson('');
    setFEmail('');
    setFPhone('');
    setFNotes('');
    setFIsActive(true);
    setFormModal({ isOpen: true, editing: null });
  };

  const openEditModal = (contractor: Contractor) => {
    formSubmit.clearError();
    setFName(contractor.name || '');
    setFCategoryIds(
      Array.isArray(contractor.categoryIds) && contractor.categoryIds.length > 0
        ? contractor.categoryIds
        : [SYSTEM_CONTRACTOR_CATEGORY_ID]
    );
    setFNip(contractor.nip || '');
    setFAddress(contractor.address || '');
    setFContactPerson(contractor.contactPerson || '');
    setFEmail(contractor.email || '');
    setFPhone(contractor.phone || '');
    setFNotes(contractor.notes || '');
    setFIsActive(contractor.isActive !== false);
    setFormModal({ isOpen: true, editing: contractor });
  };

  const toggleFormCategory = (catId: string) => {
    setFCategoryIds((prev) => {
      if (prev.includes(catId)) {
        const next = prev.filter((x) => x !== catId);
        return next.length > 0 ? next : [SYSTEM_CONTRACTOR_CATEGORY_ID];
      }
      return [...prev, catId];
    });
  };

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = fName.trim();
    if (!cleanName) {
      formSubmit.setValidationError('Nazwa kontrahenta jest wymagana.', 'name');
      return;
    }

    const editing = formModal.editing;
    await formSubmit.submit(
      async () => {
        const payload: Record<string, any> = {
          name: cleanName,
          categoryIds: fCategoryIds.length > 0 ? fCategoryIds : [SYSTEM_CONTRACTOR_CATEGORY_ID],
          nip: fNip.trim() || null,
          address: fAddress.trim() || null,
          contactPerson: fContactPerson.trim() || null,
          email: fEmail.trim() || null,
          phone: fPhone.trim() || null,
          notes: fNotes.trim() || null,
          isActive: fIsActive,
        };
        const url = editing
          ? `/api/contractors/${encodeURIComponent(editing.id)}`
          : '/api/contractors';
        const res = await fetch(url, {
          method: editing ? 'PATCH' : 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const parsed = await parseApiErrorResponse(
            res,
            editing ? 'Nie udało się zapisać zmian kontrahenta.' : 'Nie udało się utworzyć kontrahenta.'
          );
          return { ok: false, status: res.status, ...parsed };
        }
        const data = await res.json().catch(() => null);
        const saved = data?.contractor as Contractor | undefined;
        setFormModal({ isOpen: false, editing: null });
        await fetchContractors();
        if (selectedContractorId && saved && selectedContractorId === saved.id) {
          await fetchContractorDetail(saved.id);
        } else if (!editing && saved) {
          openContractorDrawer(saved.id);
        }
        await onRefreshState?.();
        onNotify?.(
          editing ? `Zaktualizowano kontrahenta „${cleanName}”.` : `Dodano kontrahenta „${cleanName}”.`,
          'success'
        );
        return { ok: true, data: saved };
      },
      {
        fallbackError: editing
          ? 'Nie udało się zapisać zmian kontrahenta.'
          : 'Nie udało się utworzyć kontrahenta.',
      }
    );
  };

  // Delete or deactivate contractor
  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    await deleteSubmit.submit(
      async () => {
        const res = await fetch(`/api/contractors/${encodeURIComponent(deleteTarget.id)}`, {
          method: 'DELETE',
          credentials: 'same-origin',
        });
        if (!res.ok) {
          const parsed = await parseApiErrorResponse(res, 'Nie udało się usunąć kontrahenta.');
          return { ok: false, status: res.status, ...parsed };
        }
        const deletedName = deleteTarget.name;
        const deletedId = deleteTarget.id;
        setDeleteTarget(null);
        if (selectedContractorId === deletedId) {
          closeContractorDrawer();
        }
        await fetchContractors();
        await onRefreshState?.();
        onNotify?.(`Usunięto kontrahenta „${deletedName}”.`, 'success');
        return { ok: true };
      },
      { fallbackError: 'Nie udało się usunąć kontrahenta.' }
    );
  };

  const handleDeactivateFromDelete = async () => {
    if (!deleteTarget) return;
    await deleteSubmit.submit(
      async () => {
        const res = await fetch(`/api/contractors/${encodeURIComponent(deleteTarget.id)}`, {
          method: 'PATCH',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ isActive: false }),
        });
        if (!res.ok) {
          const parsed = await parseApiErrorResponse(res, 'Nie udało się dezaktywować kontrahenta.');
          return { ok: false, status: res.status, ...parsed };
        }
        setDeleteTarget(null);
        await fetchContractors();
        if (selectedContractorId === deleteTarget.id) {
          await fetchContractorDetail(deleteTarget.id);
        }
        await onRefreshState?.();
        onNotify?.(`Kontrahent „${deleteTarget.name}” został oznaczony jako nieaktywny.`, 'info');
        return { ok: true };
      },
      { fallbackError: 'Nie udało się dezaktywować kontrahenta.' }
    );
  };

  // Save reminder settings on contractor
  const updateContractorReminders = async (nextReminders: ContractorReminderConfig) => {
    if (!detail?.contractor) return;
    const contractorId = detail.contractor.id;
    setReminderSaving(true);
    setReminderError(null);
    setReminderSavedBanner(false);
    // Optimistically reflect in drawer
    setDetail((prev) =>
      prev
        ? {
            ...prev,
            contractor: { ...prev.contractor, reminders: nextReminders },
          }
        : prev
    );
    try {
      const res = await fetch(`/api/contractors/${encodeURIComponent(contractorId)}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reminders: nextReminders }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setReminderError(data?.error || 'Nie udało się zapisać ustawień przypomnień.');
        await fetchContractorDetail(contractorId);
        return;
      }
      if (data?.contractor) {
        setDetail((prev) => (prev ? { ...prev, contractor: data.contractor } : prev));
      }
      setReminderSavedBanner(true);
      await fetchContractors();
      await onRefreshState?.();
    } catch (err: any) {
      setReminderError(err?.message || 'Błąd połączenia z serwerem.');
    } finally {
      setReminderSaving(false);
    }
  };

  const handleToggleReminderDay = (day: number) => {
    if (!detail?.contractor || reminderSaving) return;
    const curr = detail.contractor.reminders || createDefaultContractorReminders();
    const nextDays = curr.daysBefore.includes(day)
      ? curr.daysBefore.filter((d) => d !== day)
      : [...curr.daysBefore, day].sort((a, b) => b - a);
    void updateContractorReminders({
      ...curr,
      daysBefore: nextDays,
    });
  };

  // Reminder preview + manual send
  const handleOpenReminderPreview = async () => {
    if (!detail?.contractor) return;
    setIsLoadingPreview(true);
    setPreviewError(null);
    reminderSendSubmit.clearError();
    try {
      const res = await fetch(
        `/api/contractors/${encodeURIComponent(detail.contractor.id)}/reminder-preview`,
        { credentials: 'same-origin' }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setPreviewError(data?.error || 'Nie udało się przygotować podglądu przypomnienia.');
        return;
      }
      setReminderPreviewModal({
        isOpen: true,
        preview: data.preview as ReminderPreviewPayload,
      });
    } catch (err: any) {
      setPreviewError(err?.message || 'Błąd połączenia z serwerem.');
    } finally {
      setIsLoadingPreview(false);
    }
  };

  const handleSendManualReminder = async () => {
    if (!detail?.contractor) return;
    const contractorId = detail.contractor.id;
    await reminderSendSubmit.submit(
      async () => {
        const res = await fetch(
          `/api/contractors/${encodeURIComponent(contractorId)}/remind-now`,
          {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          }
        );
        if (!res.ok) {
          const parsed = await parseApiErrorResponse(
            res,
            'Nie udało się wysłać przypomnienia.'
          );
          return { ok: false, status: res.status, ...parsed };
        }
        const data = await res.json().catch(() => null);
        setReminderPreviewModal({ isOpen: false, preview: null });
        if (Array.isArray(data?.sentReminders)) {
          setDetail((prev) => (prev ? { ...prev, sentReminders: data.sentReminders } : prev));
        } else {
          await fetchContractorDetail(contractorId);
        }
        onNotify?.('Wysłano przypomnienie do kontrahenta.', 'success');
        return { ok: true };
      },
      { fallbackError: 'Nie udało się wysłać przypomnienia.' }
    );
  };

  // Inline order row mutation (keeps entered values in orderDrafts on error!)
  const patchOrderInline = async (
    order: ContractorOrderView,
    patch: {
      orderStatus?: ContractorOrderStatus | '';
      deliveryDueDate?: string;
      remindersMuted?: boolean;
    }
  ) => {
    const key = orderDraftKey(order.projectId, order.costId);
    const prevDraft = orderDrafts[key];
    const nextOrderStatus =
      patch.orderStatus !== undefined
        ? patch.orderStatus
        : prevDraft?.orderStatus ?? order.orderStatus ?? '';
    const nextDeliveryDueDate =
      patch.deliveryDueDate !== undefined
        ? patch.deliveryDueDate
        : prevDraft?.deliveryDueDate ?? order.deliveryDueDate ?? '';

    setOrderDrafts((prev) => ({
      ...prev,
      [key]: {
        orderStatus: nextOrderStatus,
        deliveryDueDate: nextDeliveryDueDate,
        saving: true,
        error: null,
      },
    }));

    const body: Record<string, any> = {};
    if (patch.orderStatus !== undefined) {
      body.orderStatus = patch.orderStatus === '' ? null : patch.orderStatus;
    }
    if (patch.deliveryDueDate !== undefined) {
      body.deliveryDueDate = patch.deliveryDueDate.trim() === '' ? null : patch.deliveryDueDate.trim();
    }
    if (patch.remindersMuted !== undefined) {
      body.remindersMuted = patch.remindersMuted;
    }

    try {
      const res = await fetch(
        `/api/contractors/orders/${encodeURIComponent(order.projectId)}/${encodeURIComponent(order.costId)}`,
        {
          method: 'PATCH',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/json',
            'If-Match': String(order.projectRevision),
          },
          body: JSON.stringify(body),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg =
          typeof data?.error === 'string' && data.error.trim()
            ? data.error
            : 'Nie udało się zapisać zmiany zamówienia.';
        // Keep user's typed values in the row & show server error!
        setOrderDrafts((prev) => ({
          ...prev,
          [key]: {
            orderStatus: nextOrderStatus,
            deliveryDueDate: nextDeliveryDueDate,
            saving: false,
            error: msg,
          },
        }));
        return;
      }

      // Clear draft error on success and refresh views from server
      setOrderDrafts((prev) => {
        const copy = { ...prev };
        delete copy[key];
        return copy;
      });
      await fetchContractors();
      if (selectedContractorId) {
        await fetchContractorDetail(selectedContractorId);
      }
      if (subTab === 'deadlines') {
        await fetchOrdersFeed();
      }
      await onRefreshState?.();
    } catch (err: any) {
      setOrderDrafts((prev) => ({
        ...prev,
        [key]: {
          orderStatus: nextOrderStatus,
          deliveryDueDate: nextDeliveryDueDate,
          saving: false,
          error: err?.message || 'Błąd połączenia z serwerem.',
        },
      }));
    }
  };

  const resetOrderRowDraft = (projectId: string, costId: string) => {
    const key = orderDraftKey(projectId, costId);
    setOrderDrafts((prev) => {
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
  };

  // Filtered feed for "Wg terminów"
  const filteredFeedOrders = useMemo(() => {
    return ordersFeed.filter((o) => {
      if (feedCategoryFilter !== 'all' && !o.contractorCategoryIds.includes(feedCategoryFilter)) {
        return false;
      }
      if (feedContractorFilter !== 'all' && o.contractorId !== feedContractorFilter) {
        return false;
      }
      if (feedStatusFilter === 'open' && !isContractorOrderOpen(o.orderStatus)) {
        return false;
      }
      if (feedStatusFilter === 'overdue') {
        if (!isContractorOrderOpen(o.orderStatus)) return false;
        if (!o.deliveryDueDate || o.deliveryDueDate >= todayIso) return false;
      }
      return true;
    });
  }, [ordersFeed, feedCategoryFilter, feedContractorFilter, feedStatusFilter, todayIso]);

  const handleExportFeedCsv = () => {
    const includeFinance = filteredFeedOrders.some((o) => o.hasFinanceView);
    const headers = [
      'Kontrahent',
      'Kategorie usług',
      'Numer projektu',
      'Projekt',
      'Zamówienie',
      'Rodzaj',
      'Status zamówienia',
      'Termin wykonania',
      'Dni do terminu',
      'Wyciszone przypomnienia',
      ...(includeFinance ? ['Kwota netto', 'Kwota brutto'] : []),
    ];
    const rows = filteredFeedOrders.map((o) => {
      const catNames = o.contractorCategoryIds
        .map((cid) => categoryLabelMap.get(cid) || cid)
        .join(', ');
      const typeDisplay = [o.typeLabel, o.subtypeLabel].filter(Boolean).join(' / ') || o.category || '';
      const statusDisplay = o.orderStatus ? CONTRACTOR_ORDER_STATUS_LABELS[o.orderStatus] : 'Brak';
      const deadlineEval = evaluateProjectDeadline(o.deliveryDueDate, projectDeadline, {
        isClosed: !isContractorOrderOpen(o.orderStatus),
        todayIso,
        timezone: appTimezone,
      });
      const baseCells = [
        o.contractorName,
        catNames,
        o.projectKey,
        o.projectShortName ? `${o.projectShortName} (${o.projectName})` : o.projectName,
        o.title,
        typeDisplay,
        statusDisplay,
        o.deliveryDueDate || '',
        deadlineEval.showCounter && deadlineEval.text ? deadlineEval.text : '',
        o.remindersMuted ? 'Tak' : 'Nie',
      ];
      if (includeFinance) {
        if (o.hasFinanceView) {
          baseCells.push(
            Number(o.amountNet || 0).toFixed(2).replace('.', ','),
            Number(o.amountGross ?? o.amountNet ?? 0).toFixed(2).replace('.', ',')
          );
        } else {
          baseCells.push('—', '—');
        }
      }
      return baseCells.map((cell) => formatCsvCell(String(cell ?? ''))).join(';');
    });

    const csv = `\uFEFF${headers.map(formatCsvCell).join(';')}\r\n${rows.join('\r\n')}`;
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `zamowienia-kontrahentow-${todayIso}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  if (!canView) {
    return (
      <div className="p-8 text-center rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300">
        <p className="text-sm font-semibold">Brak uprawnień do przeglądania modułu Kontrahenci.</p>
      </div>
    );
  }

  const activeRemindersConfig =
    detail?.contractor.reminders || createDefaultContractorReminders();
  const detailShowsAmounts = Boolean(
    detail?.orders.some((o) => o.hasFinanceView) || detail?.summary.hasFinancialAccess
  );
  const feedShowsAmounts = filteredFeedOrders.some((o) => o.hasFinanceView);

  return (
    <div className="space-y-4">
      {/* Header + Subview Switcher */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 shadow-xs">
        <div className="flex items-start gap-3">
          <div className="p-2.5 rounded-xl bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-400 border border-indigo-200 dark:border-indigo-800 shrink-0">
            <Briefcase className="w-5 h-5" aria-hidden="true" />
          </div>
          <div>
            <h2 className="text-base font-bold text-slate-900 dark:text-white">
              Kontrahenci i podwykonawcy
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
              Baza wykonawców oraz bieżące zlecenia z kosztów projektów i automatyczne przypomnienia.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="tablist"
            aria-label="Widok modułu kontrahentów"
            className="inline-flex bg-slate-100 dark:bg-slate-800 p-0.5 rounded-lg border border-slate-200 dark:border-slate-700"
          >
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'list'}
              onClick={() => setSubTab('list')}
              className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors ${
                subTab === 'list'
                  ? 'bg-white dark:bg-slate-900 text-sky-700 dark:text-sky-300 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              Lista kontrahentów
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'deadlines'}
              onClick={() => setSubTab('deadlines')}
              className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors ${
                subTab === 'deadlines'
                  ? 'bg-white dark:bg-slate-900 text-sky-700 dark:text-sky-300 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              Wg terminów
            </button>
          </div>

          {onOpenSettingsTab && (currentUser?.role === 'admin' || canEdit) && (
            <button
              type="button"
              onClick={onOpenSettingsTab}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 text-xs font-semibold"
              title="Kategorie usług, import CSV i scalanie duplikatów"
            >
              <SettingsIcon className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Kategorie i narzędzia</span>
            </button>
          )}

          {canEdit && (
            <button
              type="button"
              onClick={openCreateModal}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-sky-700 hover:bg-sky-800 text-white text-xs font-semibold shadow-xs"
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              <span>Nowy kontrahent</span>
            </button>
          )}
        </div>
      </div>

      {/* Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 flex items-center justify-between shadow-xs">
          <div>
            <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-400">
              Otwarte zamówienia
            </div>
            <div className="text-2xl font-bold text-slate-900 dark:text-white mt-1 tabular-nums">
              {globalSummary.openOrdersCount}
            </div>
          </div>
          <div className="p-2.5 rounded-xl bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-400">
            <Briefcase className="w-5 h-5" aria-hidden="true" />
          </div>
        </div>

        <button
          type="button"
          onClick={() => {
            if (subTab === 'list') {
              setOverdueOnlyFilter((prev) => !prev);
            } else {
              setFeedStatusFilter((prev) => (prev === 'overdue' ? 'open' : 'overdue'));
            }
          }}
          className={`text-left rounded-xl border p-4 flex items-center justify-between shadow-xs transition-colors ${
            (subTab === 'list' && overdueOnlyFilter) || (subTab === 'deadlines' && feedStatusFilter === 'overdue')
              ? 'border-rose-400 dark:border-rose-700 bg-rose-50/70 dark:bg-rose-950/40'
              : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-rose-300 dark:hover:border-rose-800'
          }`}
        >
          <div>
            <div className="text-[11px] font-semibold uppercase tracking-wide text-rose-700 dark:text-rose-400">
              Po terminie
            </div>
            <div className="text-2xl font-bold text-rose-700 dark:text-rose-300 mt-1 tabular-nums">
              {globalSummary.overdueOrdersCount}
            </div>
          </div>
          <div className="p-2.5 rounded-xl bg-rose-100 dark:bg-rose-950/70 text-rose-700 dark:text-rose-400">
            <AlertTriangle className="w-5 h-5" aria-hidden="true" />
          </div>
        </button>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 flex items-center justify-between shadow-xs">
          <div>
            <div className="text-[11px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-400">
              W tym tygodniu
            </div>
            <div className="text-2xl font-bold text-slate-900 dark:text-white mt-1 tabular-nums">
              {globalSummary.dueThisWeekOrdersCount}
            </div>
          </div>
          <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-400">
            <Clock className="w-5 h-5" aria-hidden="true" />
          </div>
        </div>
      </div>

      {/* SUBTAB 1: LISTA KONTRAHENTÓW */}
      {subTab === 'list' && (
        <div className="space-y-3">
          {/* Filters Bar */}
          <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3 flex flex-wrap items-center gap-2.5 shadow-xs text-xs">
            <div className="relative flex-1 min-w-[200px]">
              <Search
                className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                aria-label="Szukaj kontrahenta"
                placeholder="Szukaj po nazwie, NIP, osobie kontaktowej lub kategorii..."
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white pl-8 pr-3 py-1.5"
              />
            </div>

            <select
              aria-label="Filtruj po kategorii usług"
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-2.5 py-1.5"
            >
              <option value="all">Wszystkie kategorie</option>
              {contractorCategories.map((cat) => (
                <option key={cat.id} value={cat.id}>
                  {cat.label}
                </option>
              ))}
            </select>

            <select
              aria-label="Filtruj po statusie aktywności"
              value={activeFilter}
              onChange={(e) => setActiveFilter(e.target.value as 'all' | 'active' | 'inactive')}
              className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-2.5 py-1.5"
            >
              <option value="active">Tylko aktywni</option>
              <option value="all">Wszyscy</option>
              <option value="inactive">Tylko nieaktywni</option>
            </select>

            <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 text-slate-800 dark:text-slate-200 cursor-pointer font-medium">
              <input
                type="checkbox"
                checked={overdueOnlyFilter}
                onChange={(e) => setOverdueOnlyFilter(e.target.checked)}
              />
              <span>Tylko z zamówieniami po terminie</span>
            </label>

            <button
              type="button"
              onClick={() => void fetchContractors()}
              aria-label="Odśwież listę kontrahentów"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${isLoadingList ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>Odśwież</span>
            </button>
          </div>

          {listError && (
            <div
              role="alert"
              className="p-3 rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 text-xs font-medium"
            >
              {listError}
            </div>
          )}

          {/* Contractors Table */}
          <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs overflow-hidden">
            <ScrollRegion label="Tabela listy kontrahentów" className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead className="bg-slate-50 dark:bg-slate-950/70 border-b border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300">
                  <tr>
                    <th className="py-2.5 px-3 font-semibold">
                      <button
                        type="button"
                        onClick={() => handleSort('name')}
                        className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white"
                      >
                        <span>Kontrahent</span>
                        {renderSortIcon('name')}
                      </button>
                    </th>
                    <th className="py-2.5 px-3 font-semibold">
                      <button
                        type="button"
                        onClick={() => handleSort('category')}
                        className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white"
                      >
                        <span>Kategorie</span>
                        {renderSortIcon('category')}
                      </button>
                    </th>
                    <th className="py-2.5 px-3 font-semibold">Kontakt</th>
                    <th className="py-2.5 px-3 font-semibold text-right">
                      <button
                        type="button"
                        onClick={() => handleSort('openOrdersCount')}
                        className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white"
                      >
                        <span>Otwarte zamówienia</span>
                        {renderSortIcon('openOrdersCount')}
                      </button>
                    </th>
                    <th className="py-2.5 px-3 font-semibold">
                      <button
                        type="button"
                        onClick={() => handleSort('nearestDeliveryDueDate')}
                        className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white"
                      >
                        <span>Najbliższy termin</span>
                        {renderSortIcon('nearestDeliveryDueDate')}
                      </button>
                    </th>
                    {anyFinancialAccess && (
                      <th className="py-2.5 px-3 font-semibold text-right">
                        <button
                          type="button"
                          onClick={() => handleSort('totalValue')}
                          className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white"
                        >
                          <span>Wartość zamówień</span>
                          {renderSortIcon('totalValue')}
                        </button>
                      </th>
                    )}
                    <th className="py-2.5 px-3 font-semibold text-right">Akcje</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {isLoadingList && contractors.length === 0 ? (
                    <tr>
                      <td
                        colSpan={anyFinancialAccess ? 7 : 6}
                        className="py-10 text-center text-slate-600 dark:text-slate-400"
                      >
                        Ładowanie listy kontrahentów...
                      </td>
                    </tr>
                  ) : filteredAndSortedContractors.length === 0 ? (
                    <tr>
                      <td
                        colSpan={anyFinancialAccess ? 7 : 6}
                        className="py-10 text-center text-slate-600 dark:text-slate-400"
                      >
                        Brak kontrahentów spełniających wybrane kryteria.
                      </td>
                    </tr>
                  ) : (
                    filteredAndSortedContractors.map((c) => {
                      const deadlineEval = evaluateProjectDeadline(
                        c.nearestDeliveryDueDate,
                        projectDeadline,
                        { todayIso, timezone: appTimezone }
                      );
                      return (
                        <tr
                          key={c.id}
                          className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition-colors"
                        >
                          <td className="py-2.5 px-3 align-top">
                            <button
                              type="button"
                              onClick={() => openContractorDrawer(c.id)}
                              className="text-left font-bold text-slate-900 dark:text-white hover:text-sky-700 dark:hover:text-sky-400 transition-colors"
                            >
                              {c.name}
                            </button>
                            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-400">
                              {c.nip && <span className="font-mono">NIP: {c.nip}</span>}
                              {c.isActive === false && (
                                <span className="px-1.5 py-0.2 rounded bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-800 font-semibold text-[10px]">
                                  Nieaktywny
                                </span>
                              )}
                              {!c.reminders?.enabled && (
                                <span className="inline-flex items-center gap-0.5 text-[10px] text-slate-500 dark:text-slate-400">
                                  <BellOff className="w-3 h-3" aria-hidden="true" />
                                  Przypomnienia wył.
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="py-2.5 px-3 align-top">
                            <div className="flex flex-wrap gap-1">
                              {(c.categoryIds || []).map((cid) => (
                                <span
                                  key={cid}
                                  className="px-1.5 py-0.5 rounded text-[10px] font-semibold border bg-indigo-50 dark:bg-indigo-950/60 text-indigo-800 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800"
                                >
                                  {categoryLabelMap.get(cid) || cid}
                                </span>
                              ))}
                            </div>
                          </td>
                          <td className="py-2.5 px-3 align-top text-[11px] text-slate-700 dark:text-slate-300 space-y-0.5">
                            {c.contactPerson && <div>{c.contactPerson}</div>}
                            {c.email && (
                              <div className="font-mono text-slate-600 dark:text-slate-400">
                                {c.email}
                              </div>
                            )}
                            {c.phone && (
                              <div className="text-slate-600 dark:text-slate-400">{c.phone}</div>
                            )}
                            {!c.contactPerson && !c.email && !c.phone && (
                              <span className="text-slate-400 dark:text-slate-500">—</span>
                            )}
                          </td>
                          <td className="py-2.5 px-3 align-top text-right tabular-nums">
                            <div className="font-bold text-slate-900 dark:text-white">
                              {c.openOrdersCount}
                              <span className="text-[11px] font-normal text-slate-500 dark:text-slate-400">
                                {' '}
                                / {c.ordersCount}
                              </span>
                            </div>
                            {c.overdueOrdersCount > 0 && (
                              <div className="text-[10px] font-semibold text-rose-700 dark:text-rose-400">
                                {c.overdueOrdersCount} po terminie
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 align-top">
                            {c.nearestDeliveryDueDate ? (
                              <div className="space-y-0.5">
                                <div className="font-mono text-slate-800 dark:text-slate-200">
                                  {c.nearestDeliveryDueDate}
                                </div>
                                {deadlineEval.showCounter && deadlineEval.text && (
                                  <span
                                    className={`inline-block px-1.5 py-0.2 rounded text-[10px] font-semibold ${
                                      deadlineEval.tone === 'critical'
                                        ? 'bg-rose-100 dark:bg-rose-950/70 text-rose-800 dark:text-rose-300 border border-rose-300 dark:border-rose-800'
                                        : deadlineEval.tone === 'warning'
                                          ? 'bg-amber-100 dark:bg-amber-950/70 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-800'
                                          : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700'
                                    }`}
                                  >
                                    {deadlineEval.text}
                                  </span>
                                )}
                              </div>
                            ) : (
                              <span className="text-slate-400 dark:text-slate-500">—</span>
                            )}
                          </td>
                          {anyFinancialAccess && (
                            <td className="py-2.5 px-3 align-top text-right tabular-nums">
                              {c.hasFinancialAccess && c.totalNet !== null ? (
                                <div>
                                  <div className="font-semibold text-slate-900 dark:text-white">
                                    {formatPln(c.totalNet)} netto
                                  </div>
                                  {c.totalGross !== null && (
                                    <div className="text-[10px] text-slate-500 dark:text-slate-400">
                                      {formatPln(c.totalGross)} brutto
                                    </div>
                                  )}
                                </div>
                              ) : (
                                <span className="text-slate-400 dark:text-slate-500">—</span>
                              )}
                            </td>
                          )}
                          <td className="py-2.5 px-3 align-top text-right">
                            <button
                              type="button"
                              onClick={() => openContractorDrawer(c.id)}
                              className="px-2.5 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 font-semibold text-[11px]"
                            >
                              Szczegóły
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </ScrollRegion>
          </div>
        </div>
      )}

      {/* SUBTAB 2: WG TERMINÓW */}
      {subTab === 'deadlines' && (
        <div className="space-y-3">
          <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3 flex flex-wrap items-center justify-between gap-2.5 shadow-xs text-xs">
            <div className="flex flex-wrap items-center gap-2.5">
              <select
                aria-label="Filtruj zamówienia po kategorii usług"
                value={feedCategoryFilter}
                onChange={(e) => setFeedCategoryFilter(e.target.value)}
                className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-2.5 py-1.5"
              >
                <option value="all">Wszystkie kategorie usług</option>
                {contractorCategories.map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {cat.label}
                  </option>
                ))}
              </select>

              <select
                aria-label="Filtruj zamówienia po kontrahencie"
                value={feedContractorFilter}
                onChange={(e) => setFeedContractorFilter(e.target.value)}
                className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-2.5 py-1.5"
              >
                <option value="all">Wszyscy kontrahenci</option>
                {contractors
                  .slice()
                  .sort((a, b) => a.name.localeCompare(b.name, 'pl', { sensitivity: 'base' }))
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
              </select>

              <select
                aria-label="Filtruj po stanie terminu"
                value={feedStatusFilter}
                onChange={(e) =>
                  setFeedStatusFilter(e.target.value as 'open' | 'all' | 'overdue')
                }
                className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-2.5 py-1.5"
              >
                <option value="open">Tylko otwarte</option>
                <option value="overdue">Tylko po terminie</option>
                <option value="all">Wszystkie (także dostarczone i odebrane)</option>
              </select>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void fetchOrdersFeed()}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${isLoadingFeed ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>Odśwież</span>
              </button>
              <button
                type="button"
                onClick={handleExportFeedCsv}
                disabled={filteredFeedOrders.length === 0}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 font-semibold disabled:opacity-50"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Eksport CSV</span>
              </button>
            </div>
          </div>

          {feedError && (
            <div
              role="alert"
              className="p-3 rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 text-xs font-medium"
            >
              {feedError}
            </div>
          )}

          <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs overflow-hidden">
            <ScrollRegion label="Tabela zamówień kontrahentów według terminów" className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead className="bg-slate-50 dark:bg-slate-950/70 border-b border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300">
                  <tr>
                    <th className="py-2.5 px-3 font-semibold">Termin wykonania</th>
                    <th className="py-2.5 px-3 font-semibold">Kontrahent</th>
                    <th className="py-2.5 px-3 font-semibold">Projekt</th>
                    <th className="py-2.5 px-3 font-semibold">Opis zlecenia / Rodzaj</th>
                    <th className="py-2.5 px-3 font-semibold">Status</th>
                    {feedShowsAmounts && (
                      <th className="py-2.5 px-3 font-semibold text-right">Kwota</th>
                    )}
                    <th className="py-2.5 px-3 font-semibold text-center">Przypomnienia</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {isLoadingFeed && ordersFeed.length === 0 ? (
                    <tr>
                      <td
                        colSpan={feedShowsAmounts ? 7 : 6}
                        className="py-10 text-center text-slate-600 dark:text-slate-400"
                      >
                        Ładowanie listy zamówień...
                      </td>
                    </tr>
                  ) : filteredFeedOrders.length === 0 ? (
                    <tr>
                      <td
                        colSpan={feedShowsAmounts ? 7 : 6}
                        className="py-10 text-center text-slate-600 dark:text-slate-400"
                      >
                        Brak zamówień dla wybranych filtrów.
                      </td>
                    </tr>
                  ) : (
                    filteredFeedOrders.map((order) => {
                      const dKey = orderDraftKey(order.projectId, order.costId);
                      const draft = orderDrafts[dKey];
                      const currentStatus =
                        draft !== undefined ? draft.orderStatus : order.orderStatus || '';
                      const currentDueDate =
                        draft !== undefined ? draft.deliveryDueDate : order.deliveryDueDate || '';
                      const deadlineEval = evaluateProjectDeadline(
                        currentDueDate || null,
                        projectDeadline,
                        {
                          isClosed: !isContractorOrderOpen(
                            (currentStatus || undefined) as ContractorOrderStatus | undefined
                          ),
                          todayIso,
                          timezone: appTimezone,
                        }
                      );
                      return (
                        <React.Fragment key={dKey}>
                          <tr className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40">
                            <td className="py-2.5 px-3 align-top">
                              {order.canEditOrder ? (
                                <input
                                  type="date"
                                  aria-label={`Termin wykonania: ${order.title}`}
                                  disabled={Boolean(draft?.saving)}
                                  value={currentDueDate}
                                  onChange={(e) =>
                                    void patchOrderInline(order, {
                                      deliveryDueDate: e.target.value,
                                    })
                                  }
                                  className="rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-2 py-1 text-[11px] font-mono"
                                />
                              ) : (
                                <span className="font-mono text-slate-800 dark:text-slate-200">
                                  {currentDueDate || '—'}
                                </span>
                              )}
                              {deadlineEval.showCounter && deadlineEval.text && (
                                <div className="mt-1">
                                  <span
                                    className={`inline-block px-1.5 py-0.2 rounded text-[10px] font-semibold ${
                                      deadlineEval.tone === 'critical'
                                        ? 'bg-rose-100 dark:bg-rose-950/70 text-rose-800 dark:text-rose-300 border border-rose-300 dark:border-rose-800'
                                        : deadlineEval.tone === 'warning'
                                          ? 'bg-amber-100 dark:bg-amber-950/70 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-800'
                                          : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700'
                                    }`}
                                  >
                                    {deadlineEval.text}
                                  </span>
                                </div>
                              )}
                            </td>
                            <td className="py-2.5 px-3 align-top">
                              <button
                                type="button"
                                onClick={() => openContractorDrawer(order.contractorId)}
                                className="font-bold text-slate-900 dark:text-white hover:text-sky-700 dark:hover:text-sky-400 text-left"
                              >
                                {order.contractorName}
                              </button>
                              <div className="mt-0.5 flex flex-wrap gap-1">
                                {order.contractorCategoryIds.map((cid) => (
                                  <span
                                    key={cid}
                                    className="px-1.5 py-0.2 rounded text-[10px] bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300"
                                  >
                                    {categoryLabelMap.get(cid) || cid}
                                  </span>
                                ))}
                              </div>
                            </td>
                            <td className="py-2.5 px-3 align-top">
                              <div className="flex items-center gap-1.5">
                                {order.projectKey && (
                                  <span className="font-mono text-[10px] font-bold px-1.5 py-0.2 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
                                    {order.projectKey}
                                  </span>
                                )}
                                <ProjectNameLabel
                                  project={{
                                    name: order.projectName,
                                    shortName: order.projectShortName,
                                  }}
                                  className="font-semibold text-slate-800 dark:text-slate-200"
                                />
                              </div>
                            </td>
                            <td className="py-2.5 px-3 align-top">
                              <div className="font-semibold text-slate-900 dark:text-white">
                                {order.title}
                              </div>
                              {(order.typeLabel || order.subtypeLabel) && (
                                <div className="text-[11px] text-slate-600 dark:text-slate-400">
                                  {[order.typeLabel, order.subtypeLabel].filter(Boolean).join(' / ')}
                                </div>
                              )}
                            </td>
                            <td className="py-2.5 px-3 align-top">
                              {order.canEditOrder ? (
                                <select
                                  aria-label={`Status zamówienia: ${order.title}`}
                                  disabled={Boolean(draft?.saving)}
                                  value={currentStatus}
                                  onChange={(e) =>
                                    void patchOrderInline(order, {
                                      orderStatus: e.target.value as ContractorOrderStatus | '',
                                    })
                                  }
                                  className="rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-2 py-1 text-[11px]"
                                >
                                  <option value="">Brak statusu</option>
                                  {CONTRACTOR_ORDER_STATUSES.map((st) => (
                                    <option key={st} value={st}>
                                      {CONTRACTOR_ORDER_STATUS_LABELS[st]}
                                    </option>
                                  ))}
                                </select>
                              ) : (
                                <span
                                  className={`inline-block px-2 py-0.5 rounded border text-[11px] font-semibold ${
                                    order.orderStatus
                                      ? ORDER_STATUS_BADGE_MAP[order.orderStatus]
                                      : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-700'
                                  }`}
                                >
                                  {order.orderStatus
                                    ? CONTRACTOR_ORDER_STATUS_LABELS[order.orderStatus]
                                    : 'Brak'}
                                </span>
                              )}
                            </td>
                            {feedShowsAmounts && (
                              <td className="py-2.5 px-3 align-top text-right tabular-nums">
                                {order.hasFinanceView && order.amountNet !== undefined ? (
                                  <div>
                                    <div className="font-semibold text-slate-900 dark:text-white">
                                      {formatPln(order.amountNet)} netto
                                    </div>
                                    {order.amountGross !== undefined && (
                                      <div className="text-[10px] text-slate-500 dark:text-slate-400">
                                        {formatPln(order.amountGross)} brutto
                                      </div>
                                    )}
                                  </div>
                                ) : (
                                  <span className="text-slate-400 dark:text-slate-500">—</span>
                                )}
                              </td>
                            )}
                            <td className="py-2.5 px-3 align-top text-center">
                              {order.canEditOrder ? (
                                <button
                                  type="button"
                                  disabled={Boolean(draft?.saving)}
                                  onClick={() =>
                                    void patchOrderInline(order, {
                                      remindersMuted: !order.remindersMuted,
                                    })
                                  }
                                  className={`inline-flex items-center gap-1 px-2 py-1 rounded border text-[10px] font-semibold transition-colors ${
                                    order.remindersMuted
                                      ? 'bg-slate-100 dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-400'
                                      : 'bg-sky-50 dark:bg-sky-950/60 border-sky-200 dark:border-sky-800 text-sky-800 dark:text-sky-300'
                                  }`}
                                  title={
                                    order.remindersMuted
                                      ? 'Kliknij, aby włączyć przypomnienia dla tego zamówienia'
                                      : 'Kliknij, aby wyciszyć przypomnienia dla tego zamówienia'
                                  }
                                >
                                  {order.remindersMuted ? (
                                    <>
                                      <BellOff className="w-3 h-3" aria-hidden="true" />
                                      <span>Wyciszone</span>
                                    </>
                                  ) : (
                                    <>
                                      <Bell className="w-3 h-3" aria-hidden="true" />
                                      <span>Aktywne</span>
                                    </>
                                  )}
                                </button>
                              ) : order.remindersMuted ? (
                                <span className="text-[10px] text-slate-500 dark:text-slate-400">
                                  Wyciszone
                                </span>
                              ) : (
                                <span className="text-[10px] text-slate-500 dark:text-slate-400">
                                  Aktywne
                                </span>
                              )}
                            </td>
                          </tr>
                          {draft?.error && (
                            <tr className="bg-rose-50/90 dark:bg-rose-950/50">
                              <td
                                colSpan={feedShowsAmounts ? 7 : 6}
                                className="px-3 py-2 text-[11px] text-rose-800 dark:text-rose-200"
                              >
                                <div role="alert" className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="font-semibold">{draft.error}</span>
                                  <button
                                    type="button"
                                    onClick={() => resetOrderRowDraft(order.projectId, order.costId)}
                                    className="px-2 py-0.5 rounded border border-rose-300 dark:border-rose-700 bg-white dark:bg-slate-900 text-rose-800 dark:text-rose-200 font-semibold"
                                  >
                                    Przywróć wartość z serwera
                                  </button>
                                </div>
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })
                  )}
                </tbody>
              </table>
            </ScrollRegion>
          </div>
        </div>
      )}

      {/* CONTRACTOR DETAIL DRAWER (Modal Group A: mode='dismiss') */}
      {selectedContractorId && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-2xs flex justify-end"
          {...drawerBackdropProps}
        >
          <div
            ref={drawerRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${uid}-drawer-title`}
            className="w-full max-w-4xl h-full bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border-l border-slate-200 dark:border-slate-800 shadow-2xl flex flex-col overflow-hidden"
          >
            {/* Drawer Header */}
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/70 flex items-start justify-between gap-3 shrink-0">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h3
                    id={`${uid}-drawer-title`}
                    className="text-base font-bold text-slate-900 dark:text-white"
                  >
                    {detail?.contractor.name || 'Szczegóły kontrahenta'}
                  </h3>
                  {detail?.contractor.isActive === false && (
                    <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-800">
                      Nieaktywny
                    </span>
                  )}
                </div>
                {detail?.contractor.categoryIds && (
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {detail.contractor.categoryIds.map((cid) => (
                      <span
                        key={cid}
                        className="px-2 py-0.5 rounded text-[11px] font-semibold border bg-indigo-50 dark:bg-indigo-950/60 text-indigo-800 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800"
                      >
                        {categoryLabelMap.get(cid) || cid}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {detail && canEdit && (
                  <>
                    <button
                      type="button"
                      onClick={() => openEditModal(detail.contractor)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold"
                    >
                      <Edit3 className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Edytuj dane</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        deleteSubmit.clearError();
                        setDeleteTarget(detail.contractor);
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-rose-300 dark:border-rose-800 bg-white dark:bg-slate-800 text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/40 text-xs font-semibold"
                      aria-label="Usuń kontrahenta"
                    >
                      <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Usuń</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={closeContractorDrawer}
                  aria-label="Zamknij panel kontrahenta"
                  className="p-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800"
                >
                  <X className="w-5 h-5" aria-hidden="true" />
                </button>
              </div>
            </div>

            {/* Drawer Body */}
            <ScrollRegion
              label="Szczegóły kontrahenta"
              className="flex-1 overflow-y-auto p-5 space-y-5 text-xs"
            >
              {isLoadingDetail && !detail ? (
                <div className="py-12 text-center text-slate-600 dark:text-slate-400">
                  Ładowanie danych kontrahenta...
                </div>
              ) : detailError ? (
                <div
                  role="alert"
                  className="p-3 rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200"
                >
                  {detailError}
                </div>
              ) : detail ? (
                <>
                  {/* Contact Info + Financial Summary Grid */}
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                    <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 p-4 space-y-2">
                      <h4 className="font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                        <Building2 className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                        <span>Dane kontaktowe</span>
                      </h4>
                      <dl className="grid grid-cols-[120px_1fr] gap-y-1.5 gap-x-2 text-xs">
                        <dt className="text-slate-500 dark:text-slate-400">NIP</dt>
                        <dd className="font-mono text-slate-900 dark:text-slate-100">
                          {detail.contractor.nip || '—'}
                        </dd>
                        <dt className="text-slate-500 dark:text-slate-400">Osoba kontaktowa</dt>
                        <dd className="text-slate-900 dark:text-slate-100 flex items-center gap-1">
                          {detail.contractor.contactPerson ? (
                            <>
                              <UserIcon className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
                              <span>{detail.contractor.contactPerson}</span>
                            </>
                          ) : (
                            '—'
                          )}
                        </dd>
                        <dt className="text-slate-500 dark:text-slate-400">E-mail</dt>
                        <dd className="text-slate-900 dark:text-slate-100 font-mono">
                          {detail.contractor.email ? (
                            <span className="inline-flex items-center gap-1">
                              <Mail className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
                              <span>{detail.contractor.email}</span>
                            </span>
                          ) : (
                            '—'
                          )}
                        </dd>
                        <dt className="text-slate-500 dark:text-slate-400">Telefon</dt>
                        <dd className="text-slate-900 dark:text-slate-100">
                          {detail.contractor.phone ? (
                            <span className="inline-flex items-center gap-1">
                              <Phone className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
                              <span>{detail.contractor.phone}</span>
                            </span>
                          ) : (
                            '—'
                          )}
                        </dd>
                        <dt className="text-slate-500 dark:text-slate-400">Adres</dt>
                        <dd className="text-slate-900 dark:text-slate-100">
                          {detail.contractor.address || '—'}
                        </dd>
                        {detail.contractor.notes && (
                          <>
                            <dt className="text-slate-500 dark:text-slate-400">Uwagi</dt>
                            <dd className="text-slate-800 dark:text-slate-200 whitespace-pre-line">
                              {detail.contractor.notes}
                            </dd>
                          </>
                        )}
                      </dl>
                    </div>

                    {/* Reminder Settings + Manual Trigger */}
                    <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 p-4 space-y-3">
                      <div className="flex items-center justify-between gap-2">
                        <h4 className="font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                          <Bell className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                          <span>Przypomnienia e-mail o terminach</span>
                        </h4>
                        {reminderSaving && (
                          <span className="text-[11px] text-sky-700 dark:text-sky-400">
                            Zapisywanie...
                          </span>
                        )}
                        {!reminderSaving && reminderSavedBanner && (
                          <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                            <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>Zapisano</span>
                          </span>
                        )}
                      </div>

                      {reminderError && (
                        <div
                          role="alert"
                          className="p-2 rounded-lg border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 text-[11px]"
                        >
                          {reminderError}
                        </div>
                      )}

                      <label className="flex items-center gap-2 cursor-pointer font-semibold text-slate-800 dark:text-slate-200">
                        <input
                          type="checkbox"
                          disabled={!canEdit || reminderSaving}
                          checked={activeRemindersConfig.enabled}
                          onChange={(e) =>
                            void updateContractorReminders({
                              ...activeRemindersConfig,
                              enabled: e.target.checked,
                            })
                          }
                        />
                        <span>Automatyczne przypomnienia włączone</span>
                      </label>

                      <div>
                        <div className="text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                          Wysyłaj przed terminem wykonania (dni):
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {ALLOWED_CONTRACTOR_REMINDER_DAYS.map((day) => {
                            const active = activeRemindersConfig.daysBefore.includes(day);
                            return (
                              <label
                                key={day}
                                className={`inline-flex items-center gap-1 px-2 py-1 rounded border text-[11px] font-semibold cursor-pointer ${
                                  active
                                    ? 'bg-sky-50 dark:bg-sky-950/60 border-sky-400 dark:border-sky-700 text-sky-900 dark:text-sky-200'
                                    : 'bg-white dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-400'
                                } ${!canEdit || !activeRemindersConfig.enabled ? 'opacity-60' : ''}`}
                              >
                                <input
                                  type="checkbox"
                                  disabled={!canEdit || reminderSaving || !activeRemindersConfig.enabled}
                                  checked={active}
                                  onChange={() => handleToggleReminderDay(day)}
                                />
                                <span>{day === 0 ? 'W dniu terminu (0)' : `${day} dn.`}</span>
                              </label>
                            );
                          })}
                        </div>
                      </div>

                      <label className="flex items-center gap-2 cursor-pointer text-slate-700 dark:text-slate-300">
                        <input
                          type="checkbox"
                          disabled={!canEdit || reminderSaving || !activeRemindersConfig.enabled}
                          checked={activeRemindersConfig.includeOverdue}
                          onChange={(e) =>
                            void updateContractorReminders({
                              ...activeRemindersConfig,
                              includeOverdue: e.target.checked,
                            })
                          }
                        />
                        <span>Uwzględniaj zamówienia po terminie wykonania</span>
                      </label>

                      {previewError && (
                        <div
                          role="alert"
                          className="p-2 rounded-lg border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 text-[11px]"
                        >
                          {previewError}
                        </div>
                      )}

                      {canEdit && (
                        <div className="pt-1 flex items-center justify-between gap-2">
                          <button
                            type="button"
                            disabled={isLoadingPreview}
                            onClick={() => void handleOpenReminderPreview()}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-700 hover:bg-sky-800 disabled:opacity-50 text-white text-xs font-semibold shadow-xs"
                          >
                            <Send className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>
                              {isLoadingPreview
                                ? 'Przygotowywanie podglądu...'
                                : 'Wyślij przypomnienie teraz'}
                            </span>
                          </button>
                          <span className="text-[11px] text-slate-500 dark:text-slate-400">
                            Bez kwot w treści wiadomości
                          </span>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Summary Strip for this Contractor */}
                  <div className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-2.5">
                    <span className="text-slate-700 dark:text-slate-300">
                      Zamówienia razem: <strong className="text-slate-900 dark:text-white">{detail.summary.ordersCount}</strong>
                    </span>
                    <span className="text-slate-300 dark:text-slate-700">|</span>
                    <span className="text-slate-700 dark:text-slate-300">
                      Otwarte: <strong className="text-slate-900 dark:text-white">{detail.summary.openOrdersCount}</strong>
                    </span>
                    {detail.summary.overdueOrdersCount > 0 && (
                      <>
                        <span className="text-slate-300 dark:text-slate-700">|</span>
                        <span className="text-rose-700 dark:text-rose-400 font-semibold">
                          Po terminie: {detail.summary.overdueOrdersCount}
                        </span>
                      </>
                    )}
                    {detailShowsAmounts && detail.summary.totalNet !== null && (
                      <>
                        <span className="text-slate-300 dark:text-slate-700">|</span>
                        <span className="text-slate-700 dark:text-slate-300">
                          Łącznie netto:{' '}
                          <strong className="text-slate-900 dark:text-white">
                            {formatPln(detail.summary.totalNet)}
                          </strong>
                          {detail.summary.totalGross !== null && (
                            <span className="text-slate-500 dark:text-slate-400">
                              {' '}
                              ({formatPln(detail.summary.totalGross)} brutto)
                            </span>
                          )}
                        </span>
                      </>
                    )}
                  </div>

                  {/* Orders Table */}
                  <div className="space-y-2">
                    <h4 className="font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                      <Calendar className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                      <span>Zamówienia u kontrahenta ({detail.orders.length})</span>
                    </h4>

                    <div className="rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden bg-white dark:bg-slate-900">
                      <ScrollRegion label="Tabela zamówień wybranego kontrahenta" className="overflow-x-auto">
                        <table className="w-full text-left text-xs border-collapse">
                          <thead className="bg-slate-50 dark:bg-slate-950/70 border-b border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300">
                            <tr>
                              <th className="py-2 px-3 font-semibold">Projekt</th>
                              <th className="py-2 px-3 font-semibold">Opis zlecenia</th>
                              <th className="py-2 px-3 font-semibold">Rodzaj</th>
                              <th className="py-2 px-3 font-semibold">Status</th>
                              <th className="py-2 px-3 font-semibold">Termin wykonania</th>
                              {detailShowsAmounts && (
                                <th className="py-2 px-3 font-semibold text-right">Kwota</th>
                              )}
                              <th className="py-2 px-3 font-semibold text-center">Przypomnienia</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                            {detail.orders.length === 0 ? (
                              <tr>
                                <td
                                  colSpan={detailShowsAmounts ? 7 : 6}
                                  className="py-6 text-center text-slate-500 dark:text-slate-400"
                                >
                                  Brak zamówień przypisanych do tego kontrahenta w dostępnych projektach.
                                </td>
                              </tr>
                            ) : (
                              detail.orders.map((order) => {
                                const dKey = orderDraftKey(order.projectId, order.costId);
                                const draft = orderDrafts[dKey];
                                const currentStatus =
                                  draft !== undefined ? draft.orderStatus : order.orderStatus || '';
                                const currentDueDate =
                                  draft !== undefined
                                    ? draft.deliveryDueDate
                                    : order.deliveryDueDate || '';
                                const deadlineEval = evaluateProjectDeadline(
                                  currentDueDate || null,
                                  projectDeadline,
                                  {
                                    isClosed: !isContractorOrderOpen(
                                      (currentStatus || undefined) as
                                        | ContractorOrderStatus
                                        | undefined
                                    ),
                                    todayIso,
                                    timezone: appTimezone,
                                  }
                                );
                                return (
                                  <React.Fragment key={dKey}>
                                    <tr className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40">
                                      <td className="py-2 px-3 align-top">
                                        <div className="flex items-center gap-1.5">
                                          {order.projectKey && (
                                            <span className="font-mono text-[10px] font-bold px-1.5 py-0.2 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
                                              {order.projectKey}
                                            </span>
                                          )}
                                          <ProjectNameLabel
                                            project={{
                                              name: order.projectName,
                                              shortName: order.projectShortName,
                                            }}
                                            className="font-semibold text-slate-900 dark:text-white"
                                          />
                                        </div>
                                      </td>
                                      <td className="py-2 px-3 align-top">
                                        <div className="font-semibold text-slate-900 dark:text-white">
                                          {order.title}
                                        </div>
                                        {order.notes && (
                                          <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                                            {order.notes}
                                          </div>
                                        )}
                                      </td>
                                      <td className="py-2 px-3 align-top text-[11px] text-slate-700 dark:text-slate-300">
                                        {[order.typeLabel, order.subtypeLabel]
                                          .filter(Boolean)
                                          .join(' / ') || order.category}
                                      </td>
                                      <td className="py-2 px-3 align-top">
                                        {order.canEditOrder ? (
                                          <select
                                            aria-label={`Status zamówienia ${order.title}`}
                                            disabled={Boolean(draft?.saving)}
                                            value={currentStatus}
                                            onChange={(e) =>
                                              void patchOrderInline(order, {
                                                orderStatus: e.target.value as
                                                  | ContractorOrderStatus
                                                  | '',
                                              })
                                            }
                                            className="rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-2 py-1 text-[11px]"
                                          >
                                            <option value="">Brak statusu</option>
                                            {CONTRACTOR_ORDER_STATUSES.map((st) => (
                                              <option key={st} value={st}>
                                                {CONTRACTOR_ORDER_STATUS_LABELS[st]}
                                              </option>
                                            ))}
                                          </select>
                                        ) : (
                                          <span
                                            className={`inline-block px-2 py-0.5 rounded border text-[11px] font-semibold ${
                                              order.orderStatus
                                                ? ORDER_STATUS_BADGE_MAP[order.orderStatus]
                                                : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-700'
                                            }`}
                                          >
                                            {order.orderStatus
                                              ? CONTRACTOR_ORDER_STATUS_LABELS[order.orderStatus]
                                              : 'Brak'}
                                          </span>
                                        )}
                                      </td>
                                      <td className="py-2 px-3 align-top">
                                        {order.canEditOrder ? (
                                          <input
                                            type="date"
                                            aria-label={`Termin wykonania ${order.title}`}
                                            disabled={Boolean(draft?.saving)}
                                            value={currentDueDate}
                                            onChange={(e) =>
                                              void patchOrderInline(order, {
                                                deliveryDueDate: e.target.value,
                                              })
                                            }
                                            className="rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-2 py-1 text-[11px] font-mono"
                                          />
                                        ) : (
                                          <span className="font-mono text-slate-800 dark:text-slate-200">
                                            {currentDueDate || '—'}
                                          </span>
                                        )}
                                        {deadlineEval.showCounter && deadlineEval.text && (
                                          <div className="mt-1">
                                            <span
                                              className={`inline-block px-1.5 py-0.2 rounded text-[10px] font-semibold ${
                                                deadlineEval.tone === 'critical'
                                                  ? 'bg-rose-100 dark:bg-rose-950/70 text-rose-800 dark:text-rose-300 border border-rose-300 dark:border-rose-800'
                                                  : deadlineEval.tone === 'warning'
                                                    ? 'bg-amber-100 dark:bg-amber-950/70 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-800'
                                                    : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700'
                                              }`}
                                            >
                                              {deadlineEval.text}
                                            </span>
                                          </div>
                                        )}
                                      </td>
                                      {detailShowsAmounts && (
                                        <td className="py-2 px-3 align-top text-right tabular-nums">
                                          {order.hasFinanceView && order.amountNet !== undefined ? (
                                            <div>
                                              <div className="font-semibold text-slate-900 dark:text-white">
                                                {formatPln(order.amountNet)} netto
                                              </div>
                                              {order.amountGross !== undefined && (
                                                <div className="text-[10px] text-slate-500 dark:text-slate-400">
                                                  {formatPln(order.amountGross)} brutto
                                                </div>
                                              )}
                                            </div>
                                          ) : (
                                            <span className="text-slate-400 dark:text-slate-500">
                                              —
                                            </span>
                                          )}
                                        </td>
                                      )}
                                      <td className="py-2 px-3 align-top text-center">
                                        {order.canEditOrder ? (
                                          <button
                                            type="button"
                                            disabled={Boolean(draft?.saving)}
                                            onClick={() =>
                                              void patchOrderInline(order, {
                                                remindersMuted: !order.remindersMuted,
                                              })
                                            }
                                            className={`inline-flex items-center gap-1 px-2 py-1 rounded border text-[10px] font-semibold ${
                                              order.remindersMuted
                                                ? 'bg-slate-100 dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-400'
                                                : 'bg-sky-50 dark:bg-sky-950/60 border-sky-200 dark:border-sky-800 text-sky-800 dark:text-sky-300'
                                            }`}
                                          >
                                            {order.remindersMuted ? (
                                              <>
                                                <BellOff className="w-3 h-3" aria-hidden="true" />
                                                <span>Wyciszone</span>
                                              </>
                                            ) : (
                                              <>
                                                <Bell className="w-3 h-3" aria-hidden="true" />
                                                <span>Aktywne</span>
                                              </>
                                            )}
                                          </button>
                                        ) : (
                                          <span className="text-[10px] text-slate-500 dark:text-slate-400">
                                            {order.remindersMuted ? 'Wyciszone' : 'Aktywne'}
                                          </span>
                                        )}
                                      </td>
                                    </tr>
                                    {draft?.error && (
                                      <tr className="bg-rose-50/90 dark:bg-rose-950/50">
                                        <td
                                          colSpan={detailShowsAmounts ? 7 : 6}
                                          className="px-3 py-2 text-[11px] text-rose-800 dark:text-rose-200"
                                        >
                                          <div
                                            role="alert"
                                            className="flex flex-wrap items-center justify-between gap-2"
                                          >
                                            <span className="font-semibold">{draft.error}</span>
                                            <button
                                              type="button"
                                              onClick={() =>
                                                resetOrderRowDraft(order.projectId, order.costId)
                                              }
                                              className="px-2 py-0.5 rounded border border-rose-300 dark:border-rose-700 bg-white dark:bg-slate-900 text-rose-800 dark:text-rose-200 font-semibold"
                                            >
                                              Przywróć wartość z serwera
                                            </button>
                                          </div>
                                        </td>
                                      </tr>
                                    )}
                                  </React.Fragment>
                                );
                              })
                            )}
                          </tbody>
                        </table>
                      </ScrollRegion>
                    </div>
                  </div>

                  {/* Sent Reminders History */}
                  <div className="space-y-2">
                    <h4 className="font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                      <History className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                      <span>Historia wysłanych przypomnień ({detail.sentReminders.length})</span>
                    </h4>
                    {detail.sentReminders.length === 0 ? (
                      <p className="text-slate-500 dark:text-slate-400 text-[11px]">
                        Brak zarejestrowanych wysłanych przypomnień dla tego kontrahenta.
                      </p>
                    ) : (
                      <div className="rounded-xl border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 bg-white dark:bg-slate-900">
                        {detail.sentReminders.map((rec) => (
                          <div
                            key={rec.key}
                            className="px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px]"
                          >
                            <div className="space-y-0.5">
                              <div className="font-semibold text-slate-900 dark:text-white">
                                <span className="font-mono text-[10px] mr-1.5 px-1.5 py-0.2 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                                  {rec.projectKey}
                                </span>
                                {rec.orderTitle}
                              </div>
                              <div className="text-slate-600 dark:text-slate-400">
                                {REMINDER_KIND_LABELS[rec.kind]} • odbiorca:{' '}
                                <span className="font-mono">{rec.recipientEmail}</span>
                                {rec.targetDate ? ` • termin: ${rec.targetDate}` : ''}
                              </div>
                            </div>
                            <div className="font-mono text-slate-500 dark:text-slate-400">
                              {new Date(rec.sentAt).toLocaleString('pl-PL')}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              ) : null}
            </ScrollRegion>
          </div>
        </div>
      )}

      {/* CREATE / EDIT CONTRACTOR MODAL (Group B) */}
      {formModal.isOpen && (
        <div
          className="fixed inset-0 z-70 bg-slate-950/65 backdrop-blur-2xs flex items-center justify-center p-4"
          {...formBackdropProps}
        >
          <div
            ref={formModalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${uid}-form-title`}
            className={`w-full max-w-lg rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-2xl overflow-hidden text-xs ${formFlashClassName}`}
          >
            <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 flex items-center justify-between">
              <h3
                id={`${uid}-form-title`}
                className="text-sm font-bold text-slate-900 dark:text-white"
              >
                {formModal.editing ? 'Edytuj dane kontrahenta' : 'Nowy kontrahent'}
              </h3>
              <button
                type="button"
                onClick={() => setFormModal({ isOpen: false, editing: null })}
                aria-label="Zamknij formularz kontrahenta"
                className="p-1 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={handleFormSubmit} className="p-5 space-y-3 max-h-[82vh] overflow-y-auto">
              <FormError
                id={`${uid}-form-error`}
                error={formSubmit.submitError}
                alertRef={formSubmit.alertRef}
                onDismiss={formSubmit.clearError}
              />

              <div>
                <label
                  htmlFor={`${uid}-f-name`}
                  className="block font-semibold text-slate-700 dark:text-slate-200 mb-1"
                >
                  Nazwa kontrahenta <span className="text-rose-600 dark:text-rose-400">*</span>
                </label>
                <input
                  id={`${uid}-f-name`}
                  type="text"
                  required
                  maxLength={CONTRACTOR_LIMITS.nameMax}
                  disabled={formSubmit.isSubmitting}
                  value={fName}
                  onChange={(e) => setFName(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-3 py-1.5"
                />
              </div>

              <div>
                <div className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                  Kategorie usług
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {contractorCategories.map((cat) => {
                    const checked = fCategoryIds.includes(cat.id);
                    return (
                      <label
                        key={cat.id}
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border cursor-pointer text-[11px] font-medium ${
                          checked
                            ? 'bg-indigo-50 dark:bg-indigo-950/60 border-indigo-400 dark:border-indigo-700 text-indigo-900 dark:text-indigo-200'
                            : 'bg-white dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={formSubmit.isSubmitting}
                          onChange={() => toggleFormCategory(cat.id)}
                        />
                        <span>{cat.label}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor={`${uid}-f-nip`}
                    className="block font-semibold text-slate-700 dark:text-slate-200 mb-1"
                  >
                    NIP
                  </label>
                  <input
                    id={`${uid}-f-nip`}
                    type="text"
                    maxLength={CONTRACTOR_LIMITS.nipMax}
                    disabled={formSubmit.isSubmitting}
                    value={fNip}
                    onChange={(e) => setFNip(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-3 py-1.5 font-mono"
                  />
                </div>
                <div>
                  <label
                    htmlFor={`${uid}-f-contact`}
                    className="block font-semibold text-slate-700 dark:text-slate-200 mb-1"
                  >
                    Osoba kontaktowa
                  </label>
                  <input
                    id={`${uid}-f-contact`}
                    type="text"
                    maxLength={CONTRACTOR_LIMITS.fieldMax}
                    disabled={formSubmit.isSubmitting}
                    value={fContactPerson}
                    onChange={(e) => setFContactPerson(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-3 py-1.5"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor={`${uid}-f-email`}
                    className="block font-semibold text-slate-700 dark:text-slate-200 mb-1"
                  >
                    E-mail
                  </label>
                  <input
                    id={`${uid}-f-email`}
                    type="email"
                    maxLength={CONTRACTOR_LIMITS.fieldMax}
                    disabled={formSubmit.isSubmitting}
                    value={fEmail}
                    onChange={(e) => setFEmail(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-3 py-1.5"
                  />
                </div>
                <div>
                  <label
                    htmlFor={`${uid}-f-phone`}
                    className="block font-semibold text-slate-700 dark:text-slate-200 mb-1"
                  >
                    Telefon
                  </label>
                  <input
                    id={`${uid}-f-phone`}
                    type="text"
                    maxLength={CONTRACTOR_LIMITS.fieldMax}
                    disabled={formSubmit.isSubmitting}
                    value={fPhone}
                    onChange={(e) => setFPhone(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-3 py-1.5"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor={`${uid}-f-address`}
                  className="block font-semibold text-slate-700 dark:text-slate-200 mb-1"
                >
                  Adres
                </label>
                <input
                  id={`${uid}-f-address`}
                  type="text"
                  maxLength={CONTRACTOR_LIMITS.fieldMax}
                  disabled={formSubmit.isSubmitting}
                  value={fAddress}
                  onChange={(e) => setFAddress(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-3 py-1.5"
                />
              </div>

              <div>
                <label
                  htmlFor={`${uid}-f-notes`}
                  className="block font-semibold text-slate-700 dark:text-slate-200 mb-1"
                >
                  Uwagi
                </label>
                <textarea
                  id={`${uid}-f-notes`}
                  rows={2}
                  maxLength={CONTRACTOR_LIMITS.notesMax}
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
                  onClick={() => setFormModal({ isOpen: false, editing: null })}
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

      {/* DELETE / DEACTIVATE CONTRACTOR MODAL (Group B) */}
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
                Usuwanie kontrahenta
              </h3>
            </div>

            <FormError
              id={`${uid}-del-error`}
              error={deleteSubmit.submitError}
              alertRef={deleteSubmit.alertRef}
              onDismiss={deleteSubmit.clearError}
            />

            <p className="text-slate-700 dark:text-slate-300 leading-relaxed">
              Czy na pewno chcesz trwale usunąć kontrahenta{' '}
              <strong>{deleteTarget.name}</strong>? Jeśli jest powiązany z kosztami lub ofertami,
              możesz oznaczyć go jako nieaktywnego.
            </p>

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
              {deleteTarget.isActive !== false && (
                <button
                  type="button"
                  disabled={deleteSubmit.isSubmitting}
                  onClick={() => void handleDeactivateFromDelete()}
                  className="px-3.5 py-1.5 rounded-lg bg-amber-700 hover:bg-amber-800 text-white font-semibold"
                >
                  Oznacz jako nieaktywnego
                </button>
              )}
              <button
                type="button"
                disabled={deleteSubmit.isSubmitting}
                onClick={() => void handleConfirmDelete()}
                className="px-3.5 py-1.5 rounded-lg bg-rose-700 hover:bg-rose-800 disabled:opacity-50 text-white font-semibold"
              >
                {deleteSubmit.isSubmitting ? 'Usuwanie...' : 'Usuń trwale'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* REMINDER PREVIEW & CONFIRM MODAL (Group B) */}
      {reminderPreviewModal.isOpen && reminderPreviewModal.preview && (
        <div
          className="fixed inset-0 z-70 bg-slate-950/65 backdrop-blur-2xs flex items-center justify-center p-4"
          {...reminderBackdropProps}
        >
          <div
            ref={reminderModalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${uid}-rem-title`}
            className="w-full max-w-2xl max-h-[88vh] flex flex-col rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-2xl overflow-hidden text-xs"
          >
            <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 flex items-center justify-between">
              <h3
                id={`${uid}-rem-title`}
                className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2"
              >
                <Send className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                <span>Potwierdź wysyłkę przypomnienia</span>
              </h3>
              <button
                type="button"
                onClick={() => setReminderPreviewModal({ isOpen: false, preview: null })}
                aria-label="Zamknij podgląd przypomnienia"
                className="p-1 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            <ScrollRegion label="Podgląd przypomnienia dla kontrahenta" className="p-5 overflow-y-auto space-y-3">
              <FormError
                id={`${uid}-rem-error`}
                error={reminderSendSubmit.submitError}
                alertRef={reminderSendSubmit.alertRef}
                onDismiss={reminderSendSubmit.clearError}
              />

              {!reminderPreviewModal.preview.smtpConfigured && (
                <div className="p-3 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200">
                  Serwer poczty SMTP nie jest skonfigurowany — wysyłka może zostać odrzucona do czasu skonfigurowania poczty w Ustawieniach.
                </div>
              )}

              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/40 p-3 space-y-1 text-[11px]">
                <div>
                  <span className="text-slate-500 dark:text-slate-400">Do: </span>
                  <span className="font-mono font-semibold text-slate-900 dark:text-white">
                    {reminderPreviewModal.preview.to}
                  </span>
                </div>
                {Array.isArray(reminderPreviewModal.preview.cc) &&
                  reminderPreviewModal.preview.cc.length > 0 && (
                    <div>
                      <span className="text-slate-500 dark:text-slate-400">DW (opiekunowie): </span>
                      <span className="font-mono text-slate-700 dark:text-slate-300">
                        {reminderPreviewModal.preview.cc.join(', ')}
                      </span>
                    </div>
                  )}
                <div>
                  <span className="text-slate-500 dark:text-slate-400">Temat: </span>
                  <span className="font-semibold text-slate-900 dark:text-white">
                    {reminderPreviewModal.preview.subject}
                  </span>
                </div>
              </div>

              <div>
                <div className="text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Podgląd treści wiadomości ({reminderPreviewModal.preview.ordersCount} zamówień, bez kwot):
                </div>
                <ScrollRegion
                  label="Treść wiadomości przypomnienia"
                  className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 max-h-64 overflow-y-auto"
                >
                  <pre className="whitespace-pre-wrap p-3 font-sans text-xs text-slate-800 dark:text-slate-200">
                    {reminderPreviewModal.preview.text}
                  </pre>
                </ScrollRegion>
              </div>
            </ScrollRegion>

            <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 flex items-center justify-end gap-2">
              <button
                ref={reminderCancelRef}
                type="button"
                disabled={reminderSendSubmit.isSubmitting}
                onClick={() => setReminderPreviewModal({ isOpen: false, preview: null })}
                className="px-3.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 font-semibold"
              >
                Anuluj
              </button>
              <button
                type="button"
                disabled={reminderSendSubmit.isSubmitting}
                onClick={() => void handleSendManualReminder()}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-sky-700 hover:bg-sky-800 disabled:opacity-50 text-white font-semibold"
              >
                <Send className="w-3.5 h-3.5" aria-hidden="true" />
                <span>
                  {reminderSendSubmit.isSubmitting
                    ? 'Wysyłanie...'
                    : 'Potwierdź i wyślij'}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default ContractorsView;
