import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ScrollRegion } from './ScrollRegion';
import { ViewShell } from './ViewShell';
import type {
  Company,
  Contractor,
  ContractorOrderStatus,
  ContractorReminderConfig,
  Project,
  TenderStatus,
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
  hasContractorOrderScheduleDate,
  isContractorOrderOpen,
  matchesContractorOrderFilter,
  matchesContractorSummaryFilter,
  type ContractorListSummaryItem,
  type ContractorOrderFilterValue,
  type ContractorOrderView,
  type ContractorOrdersFeedItem,
  type ContractorSentReminderItem,
  type ContractorTenderOfferView,
} from '../utils/contractors';
import {
  canAccessTenders,
  formatTenderPln,
  TENDER_STATUS_LABELS,
} from '../utils/tenderUi';
import {
  createKeyedWriteQueue,
  detectOrderConflict,
  isContractorOrderEditableField,
  normalizeOrderFieldValue,
  type ContractorOrderEditableField,
  type NormalizedOrderFieldValue,
} from '../utils/projectWriteQueue';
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
  buildWorkspaceFilterEmptyMessage,
  type ProjectCompanyFilter,
} from '../utils/projectFilters';
import { WorkspaceFilterEmptyState } from './projects/WorkspaceFilterEmptyState';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ArrowUpRight,
  Bell,
  BellOff,
  Briefcase,
  Building2,
  Calendar,
  CheckCircle2,
  Clock,
  Download,
  Edit3,
  Gavel,
  History,
  Mail,
  Phone,
  Plus,
  RefreshCw,
  Search,
  Send,
  Settings as SettingsIcon,
  Trash2,
  Trophy,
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
  tenderOffers?: ContractorTenderOfferView[];
  tenderOffersCount?: number;
  summary: {
    ordersCount: number;
    openOrdersCount: number;
    overdueOrdersCount: number;
    dueThisWeekOrdersCount: number;
    totalNet: number | null;
    totalGross: number | null;
    hasFinancialAccess: boolean;
    tenderOffersCount?: number;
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

interface OrderInlinePatch {
  orderStatus?: ContractorOrderStatus | '';
  deliveryDueDate?: string;
  remindersMuted?: boolean;
}

interface OrderConflictDisplayField {
  field: ContractorOrderEditableField;
  label: string;
  serverDisplay: string;
}

interface OrderConflictInfo {
  serverRevision: number;
  serverOrder: Record<string, any> | null;
  serverValues: Record<string, unknown>;
  conflictingFields: OrderConflictDisplayField[];
  pendingPatch: OrderInlinePatch;
}

interface OrderRowDraft {
  orderStatus: ContractorOrderStatus | '';
  deliveryDueDate: string;
  remindersMuted?: boolean;
  saving?: boolean;
  error?: string | null;
  conflict?: OrderConflictInfo;
}

const ORDER_CONFLICT_FIELD_LABELS: Record<ContractorOrderEditableField, string> = {
  orderStatus: 'Status',
  deliveryDueDate: 'Termin wykonania',
  orderedAt: 'Data zamówienia',
  deliveredAt: 'Data dostarczenia',
  remindersMuted: 'Przypomnienia',
  contractorId: 'Kontrahent',
  blockingTaskIds: 'Zadania blokujące',
};

function formatOrderConflictValue(
  field: ContractorOrderEditableField,
  value: NormalizedOrderFieldValue
): string {
  if (field === 'remindersMuted') {
    return value ? 'Wyciszone' : 'Aktywne';
  }
  if (field === 'orderStatus') {
    if (typeof value === 'string' && value in CONTRACTOR_ORDER_STATUS_LABELS) {
      return CONTRACTOR_ORDER_STATUS_LABELS[value as ContractorOrderStatus];
    }
    return 'Brak statusu';
  }
  if (field === 'deliveryDueDate') {
    return typeof value === 'string' && value ? value : 'Brak terminu';
  }
  if (field === 'orderedAt' || field === 'deliveredAt') {
    return typeof value === 'string' && value ? value : 'Brak daty';
  }
  return typeof value === 'string' && value ? value : 'Brak';
}

function mergeOrderRowWithServerFields<T extends ContractorOrderView>(
  row: T,
  nextProjectRevision: number,
  serverFields: Record<string, any> | null | undefined
): T {
  const next: T = { ...row, projectRevision: nextProjectRevision };
  if (!serverFields) return next;

  if (Object.prototype.hasOwnProperty.call(serverFields, 'orderStatus')) {
    const val = serverFields.orderStatus;
    next.orderStatus =
      typeof val === 'string' && val.trim() ? (val.trim() as ContractorOrderStatus) : undefined;
  }
  if (Object.prototype.hasOwnProperty.call(serverFields, 'deliveryDueDate')) {
    const val = serverFields.deliveryDueDate;
    next.deliveryDueDate = typeof val === 'string' && val.trim() ? val.trim() : undefined;
  }
  if (Object.prototype.hasOwnProperty.call(serverFields, 'deliveredAt')) {
    const val = serverFields.deliveredAt;
    next.deliveredAt = typeof val === 'string' && val.trim() ? val.trim() : undefined;
  }
  if (Object.prototype.hasOwnProperty.call(serverFields, 'orderedAt')) {
    const val = serverFields.orderedAt;
    next.orderedAt = typeof val === 'string' && val.trim() ? val.trim() : undefined;
  }
  if (Object.prototype.hasOwnProperty.call(serverFields, 'remindersMuted')) {
    next.remindersMuted = Boolean(serverFields.remindersMuted);
  }
  if (
    Object.prototype.hasOwnProperty.call(serverFields, 'contractorId') &&
    'contractorId' in next
  ) {
    const val = serverFields.contractorId;
    if (typeof val === 'string' && val.trim()) {
      (next as unknown as ContractorOrdersFeedItem).contractorId = val.trim();
    }
  }
  if (
    Object.prototype.hasOwnProperty.call(serverFields, 'contractorName') &&
    typeof serverFields.contractorName === 'string' &&
    'contractorName' in next
  ) {
    (next as unknown as ContractorOrdersFeedItem).contractorName = serverFields.contractorName;
  }
  return next;
}

export interface ContractorsViewProps {
  currentUser: User | null;
  companies?: Company[];
  projects?: Project[];
  selectedProjectId?: string | null;
  companyFilter?: ProjectCompanyFilter;
  onResetWorkspaceFilters?: () => void;
  stateRevision?: number;
  onRefreshState?: () => Promise<void> | void;
  pendingContractorId?: string | null;
  onConsumePendingContractor?: () => void;
  onOpenSettingsTab?: () => void;
  onOpenTender?: (tenderId: string) => void;
  canViewEconomy?: boolean;
  onOpenOrderInGantt?: (order: ContractorOrderView) => void;
  onOpenOrderInEconomy?: (order: ContractorOrderView) => void;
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
  companies = [],
  projects = [],
  selectedProjectId = null,
  companyFilter = 'all',
  onResetWorkspaceFilters,
  stateRevision = 0,
  onRefreshState,
  pendingContractorId,
  onConsumePendingContractor,
  onOpenSettingsTab,
  onOpenTender,
  canViewEconomy = false,
  onOpenOrderInGantt,
  onOpenOrderInEconomy,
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
  const [listOrderFilter, setListOrderFilter] = useState<ContractorOrderFilterValue>('all');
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
  const [feedStatusFilter, setFeedStatusFilter] = useState<ContractorOrderFilterValue>('open');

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
  // Preserves entered status / deliveryDueDate / remindersMuted even on server error!
  const [orderDrafts, setOrderDrafts] = useState<Record<string, OrderRowDraft>>({});

  // Kolejka zapisów per projectId + synchroniczna pamięć najnowszej rewizji i wiersza
  const writeQueueRef = useRef(createKeyedWriteQueue());
  const projectRevisionsRef = useRef<Map<string, number>>(new Map());
  const latestOrdersRef = useRef<Map<string, ContractorOrderView>>(new Map());
  const projectMutationGenRef = useRef<Map<string, number>>(new Map());
  const pendingDraftSeqRef = useRef<Map<string, number>>(new Map());
  const selectedContractorIdRef = useRef<string | null>(selectedContractorId);
  selectedContractorIdRef.current = selectedContractorId;
  const subTabRef = useRef<SubTab>(subTab);
  subTabRef.current = subTab;

  const reconcileFetchedOrders = useCallback(
    <T extends ContractorOrderView>(
      incoming: T[],
      genSnapshot: Map<string, number>
    ): T[] => {
      return incoming.map((item) => {
        const key = orderDraftKey(item.projectId, item.costId);
        const genChanged =
          (projectMutationGenRef.current.get(item.projectId) || 0) !==
          (genSnapshot.get(item.projectId) || 0);
        const isPending = writeQueueRef.current.hasPending(item.projectId);
        if (isPending || genChanged) {
          const cached = latestOrdersRef.current.get(key);
          const cachedRev = projectRevisionsRef.current.get(item.projectId);
          if (cached) {
            return {
              ...item,
              orderStatus: cached.orderStatus,
              deliveryDueDate: cached.deliveryDueDate,
              deliveredAt: cached.deliveredAt,
              orderedAt: cached.orderedAt,
              remindersMuted: cached.remindersMuted,
              projectRevision: cachedRev ?? cached.projectRevision,
            };
          }
          if (cachedRev !== undefined) {
            return { ...item, projectRevision: cachedRev };
          }
          return item;
        }
        projectRevisionsRef.current.set(item.projectId, item.projectRevision);
        latestOrdersRef.current.set(key, item);
        return item;
      });
    },
    []
  );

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
    const genSnapshot = new Map(projectMutationGenRef.current);
    setIsLoadingFeed(true);
    setFeedError(null);
    try {
      const res = await fetch('/api/contractors/orders', { credentials: 'same-origin' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFeedError(data?.error || 'Nie udało się pobrać listy zamówień.');
        return;
      }
      const rawOrders: ContractorOrdersFeedItem[] = Array.isArray(data.orders) ? data.orders : [];
      setOrdersFeed(reconcileFetchedOrders(rawOrders, genSnapshot));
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
  }, [canView, reconcileFetchedOrders]);

  const fetchContractorDetail = useCallback(
    async (contractorId: string) => {
      if (!canView || !contractorId) return;
      const genSnapshot = new Map(projectMutationGenRef.current);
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
        const payload = data as ContractorDetailPayload;
        const reconciledOrders = Array.isArray(payload.orders)
          ? reconcileFetchedOrders(payload.orders, genSnapshot)
          : [];
        setDetail({ ...payload, orders: reconciledOrders });
      } catch (err: any) {
        setDetailError(err?.message || 'Błąd połączenia z serwerem.');
      } finally {
        setIsLoadingDetail(false);
      }
    },
    [canView, reconcileFetchedOrders]
  );

  useEffect(() => {
    void fetchContractors();
  }, [fetchContractors]);

  useEffect(() => {
    if (subTab === 'deadlines') {
      void fetchOrdersFeed();
    }
  }, [subTab, fetchOrdersFeed]);

  const prevStateRevisionRef = useRef<number>(stateRevision);
  useEffect(() => {
    if (prevStateRevisionRef.current === stateRevision) return;
    prevStateRevisionRef.current = stateRevision;
    if (!canView) return;
    void fetchContractors();
    if (subTab === 'deadlines') {
      void fetchOrdersFeed();
    }
    if (selectedContractorId) {
      void fetchContractorDetail(selectedContractorId);
    }
  }, [stateRevision, canView, subTab, selectedContractorId, fetchContractors, fetchOrdersFeed, fetchContractorDetail]);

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

  const selectedProject = useMemo(
    () => (selectedProjectId ? projects.find((p) => p.id === selectedProjectId) ?? null : null),
    [projects, selectedProjectId]
  );

  const filteredAndSortedContractors = useMemo(() => {
    const cleanQ = normalizeClientSearchText(searchQuery);
    const tokens = cleanQ ? cleanQ.split(' ').filter(Boolean) : [];

    const filtered = contractors.filter((c) => {
      if (selectedProjectId) {
        const pIds = Array.isArray(c.projectIds) ? c.projectIds : [];
        if (!pIds.includes(selectedProjectId)) return false;
      }
      if (companyFilter === 'none') {
        if (!c.hasUnassignedCompanyOrder) return false;
      } else if (companyFilter !== 'all') {
        const cIds = Array.isArray(c.companyIds) ? c.companyIds : [];
        if (!cIds.includes(companyFilter)) return false;
      }
      if (categoryFilter !== 'all') {
        const cats = Array.isArray(c.categoryIds) ? c.categoryIds : [];
        if (!cats.includes(categoryFilter)) return false;
      }
      if (activeFilter === 'active' && c.isActive === false) return false;
      if (activeFilter === 'inactive' && c.isActive !== false) return false;
      if (!matchesContractorSummaryFilter(c, listOrderFilter)) return false;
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
    selectedProjectId,
    companyFilter,
    searchQuery,
    categoryFilter,
    activeFilter,
    listOrderFilter,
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

  const applyProjectRevisionOnly = useCallback((projectId: string, nextProjectRevision: number) => {
    projectRevisionsRef.current.set(projectId, nextProjectRevision);
    projectMutationGenRef.current.set(
      projectId,
      (projectMutationGenRef.current.get(projectId) || 0) + 1
    );
    for (const [entryKey, entryOrder] of latestOrdersRef.current.entries()) {
      if (entryOrder.projectId === projectId) {
        latestOrdersRef.current.set(entryKey, {
          ...entryOrder,
          projectRevision: nextProjectRevision,
        });
      }
    }
    setDetail((prev) =>
      prev
        ? {
            ...prev,
            orders: prev.orders.map((row) =>
              row.projectId === projectId ? { ...row, projectRevision: nextProjectRevision } : row
            ),
          }
        : prev
    );
    setOrdersFeed((prev) =>
      prev.map((row) =>
        row.projectId === projectId ? { ...row, projectRevision: nextProjectRevision } : row
      )
    );
  }, []);

  const applyServerOrderUpdate = useCallback(
    (
      projectId: string,
      costId: string,
      nextProjectRevision: number,
      serverFields: Record<string, any> | null | undefined,
      fallbackRow?: ContractorOrderView
    ) => {
      const targetKey = orderDraftKey(projectId, costId);
      projectRevisionsRef.current.set(projectId, nextProjectRevision);
      projectMutationGenRef.current.set(
        projectId,
        (projectMutationGenRef.current.get(projectId) || 0) + 1
      );

      let updatedTargetInCache = false;
      for (const [entryKey, entryOrder] of latestOrdersRef.current.entries()) {
        if (entryOrder.projectId !== projectId) continue;
        if (entryOrder.costId === costId) {
          latestOrdersRef.current.set(
            entryKey,
            mergeOrderRowWithServerFields(entryOrder, nextProjectRevision, serverFields)
          );
          updatedTargetInCache = true;
        } else {
          latestOrdersRef.current.set(entryKey, {
            ...entryOrder,
            projectRevision: nextProjectRevision,
          });
        }
      }
      if (!updatedTargetInCache && fallbackRow) {
        latestOrdersRef.current.set(
          targetKey,
          mergeOrderRowWithServerFields(fallbackRow, nextProjectRevision, serverFields)
        );
      }

      setDetail((prev) =>
        prev
          ? {
              ...prev,
              orders: prev.orders.map((row) => {
                if (row.projectId !== projectId) return row;
                if (row.costId === costId) {
                  return mergeOrderRowWithServerFields(row, nextProjectRevision, serverFields);
                }
                return { ...row, projectRevision: nextProjectRevision };
              }),
            }
          : prev
      );
      setOrdersFeed((prev) =>
        prev.map((row) => {
          if (row.projectId !== projectId) return row;
          if (row.costId === costId) {
            return mergeOrderRowWithServerFields(row, nextProjectRevision, serverFields);
          }
          return { ...row, projectRevision: nextProjectRevision };
        })
      );
    },
    []
  );

  const refreshViewsAfterOrderMutation = useCallback(async () => {
    await fetchContractors();
    const activeContractorId = selectedContractorIdRef.current;
    if (activeContractorId) {
      await fetchContractorDetail(activeContractorId);
    }
    if (subTabRef.current === 'deadlines') {
      await fetchOrdersFeed();
    }
    await onRefreshState?.();
  }, [fetchContractors, fetchContractorDetail, fetchOrdersFeed, onRefreshState]);

  const buildConflictDisplayFields = (
    body: Record<string, any>,
    serverValues: Record<string, unknown>,
    detectedFields: ContractorOrderEditableField[]
  ): OrderConflictDisplayField[] => {
    const fieldsToShow: ContractorOrderEditableField[] =
      detectedFields.length > 0
        ? detectedFields
        : Object.keys(body).filter(isContractorOrderEditableField);
    return fieldsToShow.map((field) => {
      const normalized = normalizeOrderFieldValue(field, serverValues[field]);
      return {
        field,
        label: ORDER_CONFLICT_FIELD_LABELS[field],
        serverDisplay: formatOrderConflictValue(field, normalized),
      };
    });
  };

  // Inline order row mutation (queued per projectId, keeps entered values on error/conflict!)
  const patchOrderInline = (
    order: ContractorOrderView,
    patch: OrderInlinePatch,
    options?: { forceRevision?: number; allowAutoRetry?: boolean }
  ): Promise<void> => {
    const key = orderDraftKey(order.projectId, order.costId);
    const seq = (pendingDraftSeqRef.current.get(key) || 0) + 1;
    pendingDraftSeqRef.current.set(key, seq);

    setOrderDrafts((prev) => {
      const prevDraft = prev[key];
      const cachedRow = latestOrdersRef.current.get(key) ?? order;
      return {
        ...prev,
        [key]: {
          orderStatus:
            patch.orderStatus !== undefined
              ? patch.orderStatus
              : prevDraft?.orderStatus ?? cachedRow.orderStatus ?? '',
          deliveryDueDate:
            patch.deliveryDueDate !== undefined
              ? patch.deliveryDueDate
              : prevDraft?.deliveryDueDate ?? cachedRow.deliveryDueDate ?? '',
          remindersMuted:
            patch.remindersMuted !== undefined
              ? patch.remindersMuted
              : prevDraft?.remindersMuted ?? Boolean(cachedRow.remindersMuted),
          saving: true,
          error: null,
          conflict: undefined,
        },
      };
    });

    const body: Record<string, any> = {};
    if (patch.orderStatus !== undefined) {
      body.orderStatus = patch.orderStatus === '' ? null : patch.orderStatus;
    }
    if (patch.deliveryDueDate !== undefined) {
      body.deliveryDueDate =
        patch.deliveryDueDate.trim() === '' ? null : patch.deliveryDueDate.trim();
    }
    if (patch.remindersMuted !== undefined) {
      body.remindersMuted = patch.remindersMuted;
    }

    const sendPatch = async (revisionToSend: number) => {
      const res = await fetch(
        `/api/contractors/orders/${encodeURIComponent(order.projectId)}/${encodeURIComponent(order.costId)}`,
        {
          method: 'PATCH',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/json',
            'If-Match': String(revisionToSend),
          },
          body: JSON.stringify(body),
        }
      );
      const data = await res.json().catch(() => ({}));
      return { res, data };
    };

    const parseStructured409 = (data: any) => {
      if (typeof data?.projectRevision !== 'number') return null;
      const hasValues = data?.currentValues && typeof data.currentValues === 'object';
      const hasOrder = data?.currentOrder && typeof data.currentOrder === 'object';
      if (!hasValues && !hasOrder) return null;
      return {
        serverRevision: data.projectRevision as number,
        serverValues: (hasValues ? data.currentValues : data.currentOrder) as Record<
          string,
          unknown
        >,
        serverOrder: hasOrder ? (data.currentOrder as Record<string, any>) : null,
      };
    };

    return writeQueueRef.current.enqueue(order.projectId, async () => {
      const baselineOrder = latestOrdersRef.current.get(key) ?? order;
      const initialRevision =
        options?.forceRevision ??
        projectRevisionsRef.current.get(order.projectId) ??
        baselineOrder.projectRevision ??
        order.projectRevision;

      try {
        let { res, data } = await sendPatch(initialRevision);
        let structuredConflict: ReturnType<typeof parseStructured409> = null;
        let conflictCheck: ReturnType<typeof detectOrderConflict> | null = null;

        if (res.status === 409) {
          structuredConflict = parseStructured409(data);
          if (structuredConflict) {
            applyProjectRevisionOnly(order.projectId, structuredConflict.serverRevision);
            conflictCheck = detectOrderConflict(
              baselineOrder as unknown as Record<string, unknown>,
              body,
              structuredConflict.serverValues
            );
            // Automatyczna pojedyncza ponowna próba, gdy edytowane pola nie zmieniły się na serwerze
            if (!conflictCheck.hasRealConflict && options?.allowAutoRetry !== false) {
              const retried = await sendPatch(structuredConflict.serverRevision);
              res = retried.res;
              data = retried.data;
              if (res.status === 409) {
                structuredConflict = parseStructured409(data);
                if (structuredConflict) {
                  applyProjectRevisionOnly(order.projectId, structuredConflict.serverRevision);
                  conflictCheck = detectOrderConflict(
                    baselineOrder as unknown as Record<string, unknown>,
                    body,
                    structuredConflict.serverValues
                  );
                } else {
                  conflictCheck = null;
                }
              } else {
                structuredConflict = null;
                conflictCheck = null;
              }
            }
          }
        }

        if (!res.ok) {
          if (res.status === 409 && structuredConflict) {
            const conflictingFields = buildConflictDisplayFields(
              body,
              structuredConflict.serverValues,
              (conflictCheck?.conflictingFields || []).map((f) => f.field)
            );
            setOrderDrafts((prev) => {
              const cur = prev[key];
              return {
                ...prev,
                [key]: {
                  orderStatus:
                    cur?.orderStatus ??
                    (patch.orderStatus !== undefined
                      ? patch.orderStatus
                      : baselineOrder.orderStatus ?? ''),
                  deliveryDueDate:
                    cur?.deliveryDueDate ??
                    (patch.deliveryDueDate !== undefined
                      ? patch.deliveryDueDate
                      : baselineOrder.deliveryDueDate ?? ''),
                  remindersMuted:
                    cur?.remindersMuted ??
                    (patch.remindersMuted !== undefined
                      ? patch.remindersMuted
                      : Boolean(baselineOrder.remindersMuted)),
                  saving: pendingDraftSeqRef.current.get(key) !== seq,
                  error: 'Zamówienie zostało zmienione przez inną osobę',
                  conflict: {
                    serverRevision: structuredConflict!.serverRevision,
                    serverOrder: structuredConflict!.serverOrder,
                    serverValues: structuredConflict!.serverValues,
                    conflictingFields,
                    pendingPatch: patch,
                  },
                },
              };
            });
            return;
          }

          const msg =
            typeof data?.error === 'string' && data.error.trim()
              ? data.error
              : 'Nie udało się zapisać zmiany zamówienia.';
          // Zachowaj wpisaną wartość w wierszu i pokaż błąd serwera
          setOrderDrafts((prev) => {
            const cur = prev[key];
            return {
              ...prev,
              [key]: {
                orderStatus:
                  cur?.orderStatus ??
                  (patch.orderStatus !== undefined
                    ? patch.orderStatus
                    : baselineOrder.orderStatus ?? ''),
                deliveryDueDate:
                  cur?.deliveryDueDate ??
                  (patch.deliveryDueDate !== undefined
                    ? patch.deliveryDueDate
                    : baselineOrder.deliveryDueDate ?? ''),
                remindersMuted:
                  cur?.remindersMuted ??
                  (patch.remindersMuted !== undefined
                    ? patch.remindersMuted
                    : Boolean(baselineOrder.remindersMuted)),
                saving: pendingDraftSeqRef.current.get(key) !== seq,
                error: msg,
                conflict: undefined,
              },
            };
          });
          return;
        }

        // Natychmiastowa aktualizacja rewizji i pól z odpowiedzi serwera (także w pozostałych wierszach projektu)
        const nextProjectRevision =
          typeof data?.projectRevision === 'number' ? data.projectRevision : initialRevision;
        const serverOrderFields =
          data?.order && typeof data.order === 'object'
            ? (data.order as Record<string, any>)
            : body;
        applyServerOrderUpdate(
          order.projectId,
          order.costId,
          nextProjectRevision,
          serverOrderFields,
          baselineOrder
        );

        setOrderDrafts((prev) => {
          const isLatestForRow = pendingDraftSeqRef.current.get(key) === seq;
          if (isLatestForRow) {
            const copy = { ...prev };
            delete copy[key];
            return copy;
          }
          const cur = prev[key];
          if (!cur) return prev;
          return {
            ...prev,
            [key]: {
              ...cur,
              error: null,
              conflict: undefined,
            },
          };
        });

        // Odśwież listy w tle dopiero, gdy brak kolejnego zapisu w kolejce dla tego projektu
        if (!writeQueueRef.current.hasQueuedAfterCurrent(order.projectId)) {
          void refreshViewsAfterOrderMutation();
        }
      } catch (err: any) {
        setOrderDrafts((prev) => {
          const cur = prev[key];
          return {
            ...prev,
            [key]: {
              orderStatus:
                cur?.orderStatus ??
                (patch.orderStatus !== undefined
                  ? patch.orderStatus
                  : baselineOrder.orderStatus ?? ''),
              deliveryDueDate:
                cur?.deliveryDueDate ??
                (patch.deliveryDueDate !== undefined
                  ? patch.deliveryDueDate
                  : baselineOrder.deliveryDueDate ?? ''),
              remindersMuted:
                cur?.remindersMuted ??
                (patch.remindersMuted !== undefined
                  ? patch.remindersMuted
                  : Boolean(baselineOrder.remindersMuted)),
              saving: pendingDraftSeqRef.current.get(key) !== seq,
              error: err?.message || 'Błąd połączenia z serwerem.',
              conflict: undefined,
            },
          };
        });
      }
    });
  };

  const resetOrderRowDraft = (projectId: string, costId: string) => {
    const key = orderDraftKey(projectId, costId);
    const existingDraft = orderDrafts[key];
    if (existingDraft?.conflict) {
      applyServerOrderUpdate(
        projectId,
        costId,
        existingDraft.conflict.serverRevision,
        existingDraft.conflict.serverOrder ?? existingDraft.conflict.serverValues
      );
    }
    setOrderDrafts((prev) => {
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
    if (existingDraft?.conflict && !writeQueueRef.current.hasPending(projectId)) {
      void refreshViewsAfterOrderMutation();
    }
  };

  // Filtered feed for "Wg terminów"
  const filteredFeedOrders = useMemo(() => {
    return ordersFeed.filter((o) => {
      if (selectedProjectId && o.projectId !== selectedProjectId) {
        return false;
      }
      if (companyFilter === 'none') {
        if (o.companyId) return false;
      } else if (companyFilter !== 'all') {
        if (o.companyId !== companyFilter) return false;
      }
      if (feedCategoryFilter !== 'all' && !o.contractorCategoryIds.includes(feedCategoryFilter)) {
        return false;
      }
      if (feedContractorFilter !== 'all' && o.contractorId !== feedContractorFilter) {
        return false;
      }
      if (!matchesContractorOrderFilter(o.orderStatus, o.deliveryDueDate, feedStatusFilter, todayIso)) {
        return false;
      }
      return true;
    });
  }, [ordersFeed, selectedProjectId, companyFilter, feedCategoryFilter, feedContractorFilter, feedStatusFilter, todayIso]);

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

  const activeTileFilter: ContractorOrderFilterValue =
    subTab === 'list' ? listOrderFilter : feedStatusFilter;

  const toggleContractorTileFilter = (target: 'open' | 'overdue' | 'due_this_week') => {
    if (subTab === 'list') {
      setListOrderFilter((prev) => (prev === target ? 'all' : target));
    } else {
      setFeedStatusFilter((prev) => (prev === target ? 'all' : target));
    }
  };

  const activeContractorsFiltersCount =
    subTab === 'list'
      ? (searchQuery.trim() ? 1 : 0) +
        (categoryFilter !== 'all' ? 1 : 0) +
        (activeFilter !== 'active' ? 1 : 0) +
        (listOrderFilter !== 'all' ? 1 : 0)
      : (feedCategoryFilter !== 'all' ? 1 : 0) +
        (feedContractorFilter !== 'all' ? 1 : 0) +
        (feedStatusFilter !== 'open' ? 1 : 0);

  return (
    <>
      <ViewShell
        label={
          subTab === 'list'
            ? 'Tabela listy kontrahentów'
            : 'Tabela zamówień kontrahentów według terminów'
        }
        activeFiltersCount={activeContractorsFiltersCount}
        contentClassName="space-y-3 pb-2"
        header={
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 sm:p-4 shadow-xs">
            <div className="flex items-start gap-3">
              <div className="p-2 rounded-xl bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-400 border border-indigo-200 dark:border-indigo-800 shrink-0">
                <Briefcase className="w-5 h-5" aria-hidden="true" />
              </div>
              <div>
                <h2 className="text-base font-bold text-slate-900 dark:text-white">
                  Kontrahenci i podwykonawcy
                </h2>
                <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5 hidden sm:block">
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
        }
        filters={
          <div className="space-y-3">
            {/* Summary Cards */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <button
                type="button"
                data-testid="contractors-tile-open"
                aria-pressed={activeTileFilter === 'open'}
                onClick={() => toggleContractorTileFilter('open')}
                className={`text-left rounded-xl border p-3.5 flex items-center justify-between shadow-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400 ${
                  activeTileFilter === 'open'
                    ? 'border-sky-400 dark:border-sky-600 bg-sky-50/80 dark:bg-sky-950/40 ring-1 ring-sky-400/40 dark:ring-sky-600/40'
                    : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-sky-300 dark:hover:border-sky-700'
                }`}
              >
                <div>
                  <div
                    className={`text-[11px] font-semibold uppercase tracking-wide ${
                      activeTileFilter === 'open'
                        ? 'text-sky-800 dark:text-sky-300'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    Otwarte zamówienia
                  </div>
                  <div
                    className={`text-xl font-bold mt-0.5 tabular-nums ${
                      activeTileFilter === 'open'
                        ? 'text-sky-900 dark:text-sky-200'
                        : 'text-slate-900 dark:text-white'
                    }`}
                  >
                    {globalSummary.openOrdersCount}
                  </div>
                </div>
                <div className="p-2 rounded-xl bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-400">
                  <Briefcase className="w-5 h-5" aria-hidden="true" />
                </div>
              </button>

              <button
                type="button"
                data-testid="contractors-tile-overdue"
                aria-pressed={activeTileFilter === 'overdue'}
                onClick={() => toggleContractorTileFilter('overdue')}
                className={`text-left rounded-xl border p-3.5 flex items-center justify-between shadow-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400 ${
                  activeTileFilter === 'overdue'
                    ? 'border-rose-400 dark:border-rose-600 bg-rose-50/80 dark:bg-rose-950/40 ring-1 ring-rose-400/40 dark:ring-rose-600/40'
                    : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-rose-300 dark:hover:border-rose-800'
                }`}
              >
                <div>
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-rose-700 dark:text-rose-400">
                    Po terminie
                  </div>
                  <div className="text-xl font-bold text-rose-700 dark:text-rose-300 mt-0.5 tabular-nums">
                    {globalSummary.overdueOrdersCount}
                  </div>
                </div>
                <div className="p-2 rounded-xl bg-rose-100 dark:bg-rose-950/70 text-rose-700 dark:text-rose-400">
                  <AlertTriangle className="w-5 h-5" aria-hidden="true" />
                </div>
              </button>

              <button
                type="button"
                data-testid="contractors-tile-due-this-week"
                aria-pressed={activeTileFilter === 'due_this_week'}
                onClick={() => toggleContractorTileFilter('due_this_week')}
                className={`text-left rounded-xl border p-3.5 flex items-center justify-between shadow-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400 ${
                  activeTileFilter === 'due_this_week'
                    ? 'border-amber-400 dark:border-amber-600 bg-amber-50/80 dark:bg-amber-950/40 ring-1 ring-amber-400/40 dark:ring-amber-600/40'
                    : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-amber-300 dark:hover:border-amber-700'
                }`}
              >
                <div>
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-400">
                    W tym tygodniu
                  </div>
                  <div
                    className={`text-xl font-bold mt-0.5 tabular-nums ${
                      activeTileFilter === 'due_this_week'
                        ? 'text-amber-900 dark:text-amber-200'
                        : 'text-slate-900 dark:text-white'
                    }`}
                  >
                    {globalSummary.dueThisWeekOrdersCount}
                  </div>
                </div>
                <div className="p-2 rounded-xl bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-400">
                  <Clock className="w-5 h-5" aria-hidden="true" />
                </div>
              </button>
            </div>

            {subTab === 'list' ? (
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
                    checked={listOrderFilter === 'overdue'}
                    onChange={(e) => setListOrderFilter(e.target.checked ? 'overdue' : 'all')}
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
            ) : (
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
                      setFeedStatusFilter(e.target.value as ContractorOrderFilterValue)
                    }
                    className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white px-2.5 py-1.5"
                  >
                    <option value="open">Tylko otwarte</option>
                    <option value="overdue">Tylko po terminie</option>
                    <option value="due_this_week">W tym tygodniu</option>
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
            )}
          </div>
        }
      >
        {/* SUBTAB 1: LISTA KONTRAHENTÓW */}
        {subTab === 'list' && (
          <>
            {listError && (
              <div
                role="alert"
                className="p-3 rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 text-xs font-medium"
              >
                {listError}
              </div>
            )}

            {/* Contractors Table */}
            <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs">
              <table className="w-full text-left text-xs border-collapse">
                <thead className="sticky top-0 z-10 bg-slate-100 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200">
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
                        {(() => {
                          const msg = buildWorkspaceFilterEmptyMessage({
                            subject: 'kontrahentów',
                            selectedProject,
                            companyFilter,
                            companies,
                          });
                          if (msg) {
                            return (
                              <WorkspaceFilterEmptyState
                                message={msg}
                                onResetFilters={onResetWorkspaceFilters}
                                compact
                              />
                            );
                          }
                          return 'Brak kontrahentów spełniających wybrane kryteria.';
                        })()}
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
                            {c.dueThisWeekOrdersCount > 0 && (
                              <div className="text-[10px] font-semibold text-amber-700 dark:text-amber-400">
                                {c.dueThisWeekOrdersCount} w tym tygodniu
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
            </div>
          </>
        )}

        {/* SUBTAB 2: WG TERMINÓW */}
        {subTab === 'deadlines' && (
          <>
            {feedError && (
              <div
                role="alert"
                className="p-3 rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 text-xs font-medium"
              >
                {feedError}
              </div>
            )}

            <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs">
              <table className="w-full text-left text-xs border-collapse">
                <thead className="sticky top-0 z-10 bg-slate-100 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200">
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
                        {(() => {
                          const msg = buildWorkspaceFilterEmptyMessage({
                            subject: 'zamówień kontrahentów',
                            selectedProject,
                            companyFilter,
                            companies,
                          });
                          if (msg) {
                            return (
                              <WorkspaceFilterEmptyState
                                message={msg}
                                onResetFilters={onResetWorkspaceFilters}
                                compact
                              />
                            );
                          }
                          return 'Brak zamówień dla wybranych filtrów.';
                        })()}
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
                      const currentRemindersMuted =
                        draft?.remindersMuted !== undefined
                          ? draft.remindersMuted
                          : Boolean(order.remindersMuted);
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
                                  aria-busy={Boolean(draft?.saving)}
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
                                  aria-busy={Boolean(draft?.saving)}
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
                                  aria-busy={Boolean(draft?.saving)}
                                  onClick={() =>
                                    void patchOrderInline(order, {
                                      remindersMuted: !currentRemindersMuted,
                                    })
                                  }
                                  className={`inline-flex items-center gap-1 px-2 py-1 rounded border text-[10px] font-semibold transition-colors ${
                                    currentRemindersMuted
                                      ? 'bg-slate-100 dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-400'
                                      : 'bg-sky-50 dark:bg-sky-950/60 border-sky-200 dark:border-sky-800 text-sky-800 dark:text-sky-300'
                                  }`}
                                  title={
                                    currentRemindersMuted
                                      ? 'Kliknij, aby włączyć przypomnienia dla tego zamówienia'
                                      : 'Kliknij, aby wyciszyć przypomnienia dla tego zamówienia'
                                  }
                                >
                                  {currentRemindersMuted ? (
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
                                  <div className="space-y-0.5">
                                    <div className="font-semibold">{draft.error}</div>
                                    {draft.conflict && draft.conflict.conflictingFields.length > 0 && (
                                      <div className="text-[11px] text-rose-900 dark:text-rose-100">
                                        Aktualna wartość na serwerze:{' '}
                                        {draft.conflict.conflictingFields.map((cf, idx) => (
                                          <React.Fragment key={cf.field}>
                                            {idx > 0 ? ', ' : ''}
                                            <span>{cf.label}: </span>
                                            <strong className="font-semibold">{cf.serverDisplay}</strong>
                                          </React.Fragment>
                                        ))}
                                      </div>
                                    )}
                                  </div>
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <button
                                      type="button"
                                      onClick={() => resetOrderRowDraft(order.projectId, order.costId)}
                                      className="px-2 py-0.5 rounded border border-rose-300 dark:border-rose-700 bg-white dark:bg-slate-900 text-rose-800 dark:text-rose-200 font-semibold hover:bg-rose-100/70 dark:hover:bg-rose-900/40"
                                    >
                                      Przywróć wartość z serwera
                                    </button>
                                    {draft.conflict && (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          void patchOrderInline(order, draft.conflict!.pendingPatch, {
                                            forceRevision: draft.conflict!.serverRevision,
                                            allowAutoRetry: false,
                                          })
                                        }
                                        className="px-2 py-0.5 rounded border border-rose-700 bg-rose-700 hover:bg-rose-800 text-white font-semibold"
                                      >
                                        Zapisz moją wartość
                                      </button>
                                    )}
                                  </div>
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
              </div>
          </>
        )}
      </ViewShell>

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
                    <span className="text-slate-300 dark:text-slate-700">|</span>
                    <span className="text-slate-700 dark:text-slate-300">
                      Oferty w przetargach:{' '}
                      <strong className="text-slate-900 dark:text-white">
                        {detail.tenderOffersCount ?? detail.summary.tenderOffersCount ?? 0}
                      </strong>
                    </span>
                  </div>

                  {/* Orders Table */}
                  <div className="space-y-2" data-testid="contractor-orders-section">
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
                                        {(() => {
                                          const hasDate =
                                            hasContractorOrderScheduleDate(order);
                                          const targetView: 'gantt' | 'economy' = hasDate
                                            ? 'gantt'
                                            : 'economy';
                                          const canOpen =
                                            targetView === 'gantt'
                                              ? Boolean(onOpenOrderInGantt)
                                              : Boolean(onOpenOrderInEconomy && canViewEconomy);
                                          const handleNavigateOrder = () => {
                                            if (targetView === 'gantt' && onOpenOrderInGantt) {
                                              onOpenOrderInGantt(order);
                                            } else if (
                                              targetView === 'economy' &&
                                              onOpenOrderInEconomy &&
                                              canViewEconomy
                                            ) {
                                              onOpenOrderInEconomy(order);
                                            } else {
                                              onNotify?.(
                                                'Brak uprawnień do widoku ekonomii projektu dla zamówienia bez dat.',
                                                'info'
                                              );
                                            }
                                          };
                                          const navLabel =
                                            targetView === 'gantt'
                                              ? `Otwórz zamówienie „${order.title}” w harmonogramie`
                                              : `Otwórz zamówienie „${order.title}” w ekonomii projektu`;
                                          return (
                                            <div>
                                              <button
                                                type="button"
                                                data-testid="contractor-order-open-link"
                                                data-cost-id={order.costId}
                                                data-project-id={order.projectId}
                                                data-target-view={targetView}
                                                onClick={handleNavigateOrder}
                                                aria-label={navLabel}
                                                disabled={!canOpen && targetView === 'gantt'}
                                                className="text-left font-semibold text-sky-800 dark:text-sky-300 hover:underline rounded inline-flex items-center gap-1 cursor-pointer disabled:text-slate-900 disabled:dark:text-white disabled:cursor-default disabled:no-underline"
                                              >
                                                <span>{order.title}</span>
                                                {targetView === 'gantt' ? (
                                                  <Calendar
                                                    className="w-3.5 h-3.5 shrink-0 text-orange-700 dark:text-orange-400"
                                                    aria-hidden="true"
                                                  />
                                                ) : (
                                                  <ArrowUpRight
                                                    className="w-3.5 h-3.5 shrink-0 text-sky-700 dark:text-sky-400"
                                                    aria-hidden="true"
                                                  />
                                                )}
                                              </button>
                                              <div className="text-[10px] text-slate-600 dark:text-slate-400 mt-0.5">
                                                {targetView === 'gantt'
                                                  ? 'Harmonogram'
                                                  : 'Ekonomia projektu (brak dat)'}
                                              </div>
                                            </div>
                                          );
                                        })()}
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
                                            aria-busy={Boolean(draft?.saving)}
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
                                            aria-busy={Boolean(draft?.saving)}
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
                                        {order.canEditOrder ? (() => {
                                          const currentRemindersMuted =
                                            draft?.remindersMuted !== undefined
                                              ? draft.remindersMuted
                                              : Boolean(order.remindersMuted);
                                          return (
                                            <button
                                              type="button"
                                              aria-busy={Boolean(draft?.saving)}
                                              onClick={() =>
                                                void patchOrderInline(order, {
                                                  remindersMuted: !currentRemindersMuted,
                                                })
                                              }
                                              className={`inline-flex items-center gap-1 px-2 py-1 rounded border text-[10px] font-semibold ${
                                                currentRemindersMuted
                                                  ? 'bg-slate-100 dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-400'
                                                  : 'bg-sky-50 dark:bg-sky-950/60 border-sky-200 dark:border-sky-800 text-sky-800 dark:text-sky-300'
                                              }`}
                                            >
                                              {currentRemindersMuted ? (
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
                                          );
                                        })() : (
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
                                            <div className="space-y-0.5">
                                              <div className="font-semibold">{draft.error}</div>
                                              {draft.conflict &&
                                                draft.conflict.conflictingFields.length > 0 && (
                                                  <div className="text-[11px] text-rose-900 dark:text-rose-100">
                                                    Aktualna wartość na serwerze:{' '}
                                                    {draft.conflict.conflictingFields.map(
                                                      (cf, idx) => (
                                                        <React.Fragment key={cf.field}>
                                                          {idx > 0 ? ', ' : ''}
                                                          <span>{cf.label}: </span>
                                                          <strong className="font-semibold">
                                                            {cf.serverDisplay}
                                                          </strong>
                                                        </React.Fragment>
                                                      )
                                                    )}
                                                  </div>
                                                )}
                                            </div>
                                            <div className="flex flex-wrap items-center gap-1.5">
                                              <button
                                                type="button"
                                                onClick={() =>
                                                  resetOrderRowDraft(order.projectId, order.costId)
                                                }
                                                className="px-2 py-0.5 rounded border border-rose-300 dark:border-rose-700 bg-white dark:bg-slate-900 text-rose-800 dark:text-rose-200 font-semibold hover:bg-rose-100/70 dark:hover:bg-rose-900/40"
                                              >
                                                Przywróć wartość z serwera
                                              </button>
                                              {draft.conflict && (
                                                <button
                                                  type="button"
                                                  onClick={() =>
                                                    void patchOrderInline(
                                                      order,
                                                      draft.conflict!.pendingPatch,
                                                      {
                                                        forceRevision:
                                                          draft.conflict!.serverRevision,
                                                        allowAutoRetry: false,
                                                      }
                                                    )
                                                  }
                                                  className="px-2 py-0.5 rounded border border-rose-700 bg-rose-700 hover:bg-rose-800 text-white font-semibold"
                                                >
                                                  Zapisz moją wartość
                                                </button>
                                              )}
                                            </div>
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

                  {/* Tender Offers Section */}
                  {(() => {
                    const canViewTenderOffers = canAccessTenders(currentUser);
                    const tenderOffersCount =
                      detail.tenderOffersCount ??
                      detail.summary.tenderOffersCount ??
                      (Array.isArray(detail.tenderOffers) ? detail.tenderOffers.length : 0);
                    const tenderOffersList = Array.isArray(detail.tenderOffers)
                      ? detail.tenderOffers
                      : [];

                    return (
                      <div className="space-y-2" data-testid="contractor-tender-offers-section">
                        <h4 className="font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                          <Gavel className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                          <span>Oferty w przetargach ({tenderOffersCount})</span>
                        </h4>

                        {!canViewTenderOffers ? (
                          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 px-4 py-3 text-slate-700 dark:text-slate-300">
                            Powiązane oferty w przetargach:{' '}
                            <strong className="font-mono text-slate-900 dark:text-white">
                              {tenderOffersCount}
                            </strong>
                            . Szczegóły postępowań wymagają uprawnienia podglądu przetargów.
                          </div>
                        ) : tenderOffersList.length === 0 ? (
                          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-4 text-center text-slate-600 dark:text-slate-400">
                            {tenderOffersCount > 0
                              ? `Liczba powiązanych ofert: ${tenderOffersCount} (brak przetargów widocznych dla bieżącego konta).`
                              : 'Brak ofert tego kontrahenta w przetargach.'}
                          </div>
                        ) : (
                          <div className="rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden bg-white dark:bg-slate-900">
                            <ScrollRegion
                              label="Tabela ofert kontrahenta w przetargach"
                              className="overflow-x-auto"
                            >
                              <table className="w-full text-left text-xs border-collapse">
                                <thead className="bg-slate-50 dark:bg-slate-950/70 border-b border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300">
                                  <tr>
                                    <th className="py-2 px-3 font-semibold">Przetarg</th>
                                    <th className="py-2 px-3 font-semibold">Wycena / składowa</th>
                                    <th className="py-2 px-3 font-semibold text-right whitespace-nowrap">
                                      Kwota
                                    </th>
                                    <th className="py-2 px-3 font-semibold">Status</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                                  {tenderOffersList.map((offer, idx) => {
                                    const rowKey = `${offer.tenderId}-${offer.scopeQuoteId || offer.componentId || idx}-${offer.offerId || idx}`;
                                    const statusLabel =
                                      TENDER_STATUS_LABELS[offer.status as TenderStatus] ||
                                      offer.status;
                                    const statusBadgeClass =
                                      offer.status === 'resolved'
                                        ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-900 dark:text-emerald-200 border-emerald-200 dark:border-emerald-800'
                                        : offer.status === 'cancelled'
                                          ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-900 dark:text-rose-200 border-rose-200 dark:border-rose-800'
                                          : 'bg-amber-50 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border-amber-200 dark:border-amber-800';
                                    return (
                                      <tr
                                        key={rowKey}
                                        data-testid={`contractor-tender-offer-row-${idx}`}
                                        className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40"
                                      >
                                        <td className="py-2 px-3 align-top">
                                          {onOpenTender ? (
                                            <button
                                              type="button"
                                              onClick={() => {
                                                closeContractorDrawer();
                                                onOpenTender(offer.tenderId);
                                              }}
                                              className="font-semibold text-sky-700 dark:text-sky-400 hover:underline text-left"
                                            >
                                              {offer.tenderName}
                                            </button>
                                          ) : (
                                            <span className="font-semibold text-slate-900 dark:text-white">
                                              {offer.tenderName}
                                            </span>
                                          )}
                                          {offer.resolutionDate && (
                                            <div className="text-[10px] font-mono text-slate-600 dark:text-slate-400 mt-0.5">
                                              Rozstrzygnięcie: {offer.resolutionDate}
                                            </div>
                                          )}
                                        </td>
                                        <td className="py-2 px-3 align-top text-slate-800 dark:text-slate-200">
                                          {offer.scopeName || '—'}
                                        </td>
                                        <td className="py-2 px-3 align-top text-right font-mono tabular-nums whitespace-nowrap font-semibold text-slate-900 dark:text-white">
                                          {formatTenderPln(offer.amount)}
                                          {offer.basis && (
                                            <span className="ml-1 text-[10px] font-normal text-slate-600 dark:text-slate-400">
                                              {offer.basis === 'gross' ? 'brutto' : 'netto'}
                                            </span>
                                          )}
                                        </td>
                                        <td className="py-2 px-3 align-top whitespace-nowrap">
                                          <div className="flex flex-wrap items-center gap-1">
                                            <span
                                              className={`inline-flex px-2 py-0.5 rounded border text-[11px] font-semibold ${statusBadgeClass}`}
                                            >
                                              {statusLabel}
                                            </span>
                                            {offer.wonByUs && (
                                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] font-bold bg-sky-100 dark:bg-sky-950/70 text-sky-900 dark:text-sky-200 border-sky-300 dark:border-sky-700">
                                                <Trophy className="w-3 h-3" aria-hidden="true" />
                                                <span>Wygrany</span>
                                              </span>
                                            )}
                                          </div>
                                        </td>
                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                            </ScrollRegion>
                          </div>
                        )}
                      </div>
                    );
                  })()}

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
    </>
  );
};

export default ContractorsView;
