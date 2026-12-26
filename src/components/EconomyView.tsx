import React, { useState, useMemo, useRef, useEffect, useId, useCallback, Suspense, lazy } from 'react';
import { ScrollRegion } from './ScrollRegion';
import { ViewShell } from './ViewShell';
import type {
  Client,
  Company,
  Contractor,
  CostCategory,
  CostItem,
  PaymentTranche,
  Project,
  QuotationItem,
  Task,
  TaskStatus,
  User,
} from '../types';
import type { FinancePatchSaveResult } from '../hooks/useServerSync';
import type { FormSubmitResult } from '../hooks/useFormSubmit';
import type { FinancialsModalTab } from './ProjectFinancialsModal';
import { canEditFinance } from '../utils/access';
import { can, canUserUseCompanyPermission } from '../utils/permissions';
import {
  CONTRACTOR_ORDER_STATUS_LABELS,
  canViewContractorsModule,
} from '../utils/contractors';
import { createKeyedWriteQueue } from '../utils/projectWriteQueue';
import { computeProjectTypeBreakdown, isPaymentOverdue } from '../utils/finance';
import { calcGrossFromNet } from '../utils/money';
import { getTodayIso } from '../utils/today';
import { getCompanyBadgeColors } from '../utils/colorContrast';
import { useIsDarkTheme } from '../hooks/useIsDarkTheme';
import {
  evaluateProjectDeadline,
  formatWaitingProjectDeadlineText,
  getTodayIsoInTimezone,
} from '../utils/deadlines';
import {
  getOrderedProjectStatuses,
  getProjectDisplayName,
  isProjectStatusClosed,
  normalizeProjectTypes,
  resolveProjectStatus,
} from '../utils/projectMeta';
import { isTaskStatusClosed } from '../utils/taskMeta';
import { ProjectNameLabel, useProjectNameTooltip } from './ProjectNameLabel';
import { ClientCombobox } from './ClientCombobox';
import { useFocusTrap } from '../utils/useFocusTrap';
import { useDismissOnOutsideClick } from '../hooks/useDismissOnOutsideClick';
import { useAppTimezone, useVariables } from '../hooks/useVariables';
import {
  EconomyAmountMode,
  EconomyCompanyFilter,
  EconomySortDirection,
  EconomySortKey,
  ExpectedPaymentBreakdownItem,
  ExpectedPaymentSourceType,
  ExpectedPaymentsTileKind,
  PaymentItemKind,
  PaymentScheduleCandidate,
  buildEconomyRows,
  buildExpectedPaymentsBreakdown,
  buildPaymentTaskPayload,
  buildProjectPatchWithScheduledTask,
  computeEconomyTotals,
  computeEconomyTotalsByCompany,
  computeEconomyTypeAggregations,
  computeEconomyTypeByCompanyMatrix,
  exportEconomyCsv,
  filterEconomyRows,
  formatMarginPercent,
  formatPln,
  formatSignedPln,
  getAvailableEconomyYears,
  getCompanyMargin,
  getRowMargin,
  getTotalsMargin,
  getUpcomingUnscheduledPayments,
  loadEconomyAmountsPref,
  saveEconomyAmountsPref,
  schedulePaymentItemOnServer,
  sortEconomyRows,
} from '../utils/economy';
import { selectVatLimitYearsToShow } from '../utils/vatLimit';
import type { VatLimitUsageWithTendersRow } from '../utils/vatLimitTenders';
import {
  formatVatLimitPercent,
  getVatLimitStatusBadgeKind,
  getVatLimitStatusLabel,
} from '../utils/vatLimitUi';
import { VatLimitBreakdownModal } from './VatLimitBreakdownModal';
import { ExpectedPaymentsBreakdownModal } from './ExpectedPaymentsBreakdownModal';
import { EconomyPaymentsSection } from './EconomyPaymentsSection';
import {
  buildWorkspaceFilterEmptyMessage,
  type ProjectCompanyFilter,
} from '../utils/projectFilters';
import { WorkspaceFilterEmptyState } from './projects/WorkspaceFilterEmptyState';
import type { PaymentEntry, PaymentSourceType } from '../utils/paymentsSummary';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpDown,
  Building2,
  CalendarClock,
  CalendarPlus,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  Edit3,
  ExternalLink,
  Layers,
  Link2,
  ListChecks,
  Lock,
  Search,
  TrendingDown,
  TrendingUp,
  Wallet,
  X,
} from 'lucide-react';

const ProjectFinancialsModal = lazy(() =>
  import('./ProjectFinancialsModal').then((m) => ({ default: m.ProjectFinancialsModal }))
);

const PAGE_SIZE = 50;
const PAYMENT_NOT_FOUND_TEXT = 'Nie znaleziono tej płatności';
const PAYMENT_HIGHLIGHT_DURATION_MS = 4000;

export interface PaymentNavTarget {
  projectId: string;
  paymentId: string;
  sourceType: PaymentSourceType | ExpectedPaymentSourceType;
}

const EconomyRowNameButton: React.FC<{
  project: Project;
  onSelect: () => void;
}> = ({ project, onSelect }) => {
  const nameTooltip = useProjectNameTooltip(project);
  return (
    <span ref={nameTooltip.containerRef} className="relative inline-flex max-w-full items-center">
      <button
        type="button"
        onClick={(e) => {
          nameTooltip.triggerHandlers.onClick?.();
          onSelect();
          e.stopPropagation();
        }}
        {...(nameTooltip.hasTooltip
          ? {
              'aria-describedby': nameTooltip.triggerHandlers['aria-describedby'],
              onMouseEnter: nameTooltip.triggerHandlers.onMouseEnter,
              onMouseLeave: nameTooltip.triggerHandlers.onMouseLeave,
              onFocus: nameTooltip.triggerHandlers.onFocus,
              onBlur: nameTooltip.triggerHandlers.onBlur,
              onPointerDown: nameTooltip.triggerHandlers.onPointerDown,
              onKeyDown: nameTooltip.triggerHandlers.onKeyDown,
            }
          : {})}
        className="font-semibold text-slate-900 dark:text-white hover:text-sky-700 dark:hover:text-sky-300 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-600 dark:focus-visible:ring-sky-400 rounded-xs"
      >
        {nameTooltip.displayName}
      </button>
      {nameTooltip.tooltipNode}
    </span>
  );
};

const QUOTATION_STATUS_LABELS: Record<QuotationItem['status'], string> = {
  draft: 'Szkic',
  sent: 'Wysłana',
  accepted: 'Zaakceptowana',
  rejected: 'Odrzucona',
  invoiced: 'Zafakturowana',
};

const COST_CATEGORY_LABELS: Record<CostCategory, string> = {
  mapa: 'Mapa (MDCP)',
  geologia: 'Geologia',
  uzgodnienia: 'Uzgodnienia',
  podwykonawca: 'Podwykonawca',
  oplaty_urzedowe: 'Opłaty urzędowe',
  inne: 'Inne',
};

interface EconomyViewProps {
  projects: Project[];
  companies?: Company[];
  clients?: Client[];
  onClientCreated?: (client: Client) => void;
  contractors?: Contractor[];
  onContractorCreated?: (contractor: Contractor) => void;
  selectedProjectId?: string | null;
  companyFilter?: ProjectCompanyFilter;
  onCompanyFilterChange?: (next: ProjectCompanyFilter) => void;
  onResetWorkspaceFilters?: () => void;
  onOpenContractor?: (contractorId: string) => void;
  onOpenTender?: (tenderId: string) => void;
  stateRevision?: number;
  tasks: Task[];
  users: User[];
  currentUser: User;
  onUpdateProjectFinance?: (
    projectId: string,
    patch: Partial<Project>,
    expectedRevision?: number
  ) => Promise<FinancePatchSaveResult>;
  onApplyFreshProject?: (freshProject: Project, revision?: number) => void;
  onUpdateProject?: (
    updatedProject: Project
  ) => Promise<FormSubmitResult<Project> | void> | void;
  onTaskCreatedFromEconomy?: (createdTask: Task, revision?: number) => void;
  onUpdateTaskStatus?: (taskId: string, newStatus: TaskStatus) => void | Promise<void>;
  onOpenTask?: (task: Task) => void;
  pendingExternalPaymentNav?: (PaymentNavTarget & { requestId?: number }) | null;
  onConsumePendingExternalPaymentNav?: () => void;
  onNotify?: (message: string, type?: 'success' | 'info' | 'error') => void;
}

export const EconomyView: React.FC<EconomyViewProps> = ({
  projects,
  companies = [],
  clients = [],
  onClientCreated,
  contractors = [],
  onContractorCreated,
  selectedProjectId = null,
  companyFilter: controlledCompanyFilter,
  onCompanyFilterChange,
  onResetWorkspaceFilters,
  onOpenContractor,
  onOpenTender,
  stateRevision = 0,
  tasks,
  users,
  currentUser,
  onUpdateProjectFinance,
  onApplyFreshProject,
  onUpdateProject,
  onTaskCreatedFromEconomy,
  onUpdateTaskStatus,
  onOpenTask,
  pendingExternalPaymentNav,
  onConsumePendingExternalPaymentNav,
  onNotify,
}) => {
  const { taskTypes, projectStatuses, projectTypes, projectDeadline, taskStatuses } = useVariables();
  const appTimezone = useAppTimezone();
  const isDark = useIsDarkTheme();
  const orderedProjectStatuses = useMemo(
    () => getOrderedProjectStatuses(projectStatuses),
    [projectStatuses]
  );
  const normalizedProjectTypes = useMemo(
    () => normalizeProjectTypes(projectTypes),
    [projectTypes]
  );
  const uidPrefix = useId();
  const todayIso = getTodayIsoInTimezone(appTimezone);

  // Filtry i preferencje (firma zsynchronizowana ze wspólnym stanem P176)
  const [localCompanyFilter, setLocalCompanyFilter] = useState<EconomyCompanyFilter>('all');
  const companyFilter: EconomyCompanyFilter = controlledCompanyFilter ?? localCompanyFilter;
  const setCompanyFilter = useCallback(
    (next: EconomyCompanyFilter) => {
      if (onCompanyFilterChange) onCompanyFilterChange(next);
      else setLocalCompanyFilter(next);
    },
    [onCompanyFilterChange]
  );
  const [clientFilter, setClientFilter] = useState<string>('');
  const [yearFilter, setYearFilter] = useState<number | 'all'>('all');
  const [statusFilter, setStatusFilter] = useState<Project['status'] | 'all'>('all');
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [showArchived, setShowArchived] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [amountMode, setAmountMode] = useState<EconomyAmountMode>(() => loadEconomyAmountsPref());

  // Sortowanie, tryb agregacji i paginacja
  const [sortKey, setSortKey] = useState<EconomySortKey>('key');
  const [sortDir, setSortDir] = useState<EconomySortDirection>('asc');
  const [typeAggMode, setTypeAggMode] = useState<'overall' | 'by_company'>('overall');
  const [currentPage, setCurrentPage] = useState<number>(1);

  // Widok szczegółów projektu
  const [selectedDetailProjectId, setSelectedDetailProjectId] = useState<string | null>(null);
  const detailHeadingRef = useRef<HTMLHeadingElement>(null);
  const [highlightedCostId, setHighlightedCostId] = useState<string | null>(null);
  const [highlightedPaymentTarget, setHighlightedPaymentTarget] =
    useState<PaymentNavTarget | null>(null);
  const [pendingPaymentNav, setPendingPaymentNav] = useState<PaymentNavTarget | null>(null);
  const [paymentNotFoundMessage, setPaymentNotFoundMessage] = useState<string | null>(null);
  const paymentHighlightTimerRef = useRef<number | null>(null);
  const skipNextHeadingFocusRef = useRef<boolean>(false);

  // Modal finansów projektu
  const [financialsModalState, setFinancialsModalState] = useState<{
    projectId: string;
    initialTab: FinancialsModalTab;
  } | null>(null);

  // Modal szczegółów wykorzystania limitu przychodu VAT (P139/P146 — klucz, aby otwarte okno odświeżało się na żywo)
  const [selectedVatLimitDetailKey, setSelectedVatLimitDetailKey] = useState<{
    companyId: string;
    year: number;
  } | null>(null);

  // Modal szczegółów kafli „Oczekiwane wpływy”, „Oczekiwane wydatki”, „Przewidywane płatności” (P163)
  const [expectedModalKind, setExpectedModalKind] = useState<ExpectedPaymentsTileKind | null>(null);

  // Stan operacji asynchronicznych, blokady duplikatów i kolejka zapisów per projectId
  const inFlightKeysRef = useRef<Set<string>>(new Set());
  const projectWriteQueueRef = useRef(createKeyedWriteQueue());
  const projectsRef = useRef<Map<string, Project>>(new Map());
  for (const p of projects) {
    if (!projectWriteQueueRef.current.hasPending(p.id)) {
      projectsRef.current.set(p.id, p);
    } else if (!projectsRef.current.has(p.id)) {
      projectsRef.current.set(p.id, p);
    }
  }
  const [busyItemKey, setBusyItemKey] = useState<string | null>(null);

  // Masowe dodawanie nadchodzących płatności
  const [bulkModalItems, setBulkModalItems] = useState<PaymentScheduleCandidate[] | null>(null);
  const [bulkSelectedKeys, setBulkSelectedKeys] = useState<Set<string>>(new Set());
  const [isBulkSaving, setIsBulkSaving] = useState<boolean>(false);
  const bulkModalRef = useRef<HTMLDivElement>(null);
  const bulkCancelRef = useRef<HTMLButtonElement>(null);

  // Propozycja zamknięcia powiązanego zadania po oznaczeniu płatności jako zapłaconej
  const [closeTaskPromptTasks, setCloseTaskPromptTasks] = useState<Task[] | null>(null);
  const closeTaskModalRef = useRef<HTMLDivElement>(null);

  const {
    backdropProps: bulkBackdropProps,
    flashClassName: bulkFlashClassName,
  } = useDismissOnOutsideClick({
    isOpen: Boolean(bulkModalItems),
    mode: 'form',
    panelRef: bulkModalRef,
    onDismiss: () => {
      if (!isBulkSaving) setBulkModalItems(null);
    },
    disabled: isBulkSaving,
    cancelButtonRef: bulkCancelRef,
  });

  const { backdropProps: closeTaskBackdropProps } = useDismissOnOutsideClick({
    isOpen: Boolean(closeTaskPromptTasks && closeTaskPromptTasks.length > 0),
    mode: 'form',
    panelRef: closeTaskModalRef,
    onDismiss: () => setCloseTaskPromptTasks(null),
  });

  useFocusTrap({
    isOpen: Boolean(bulkModalItems),
    containerRef: bulkModalRef,
    onClose: () => {
      if (!isBulkSaving) setBulkModalItems(null);
    },
    disableEscape: isBulkSaving,
  });

  useFocusTrap({
    isOpen: Boolean(closeTaskPromptTasks && closeTaskPromptTasks.length > 0),
    containerRef: closeTaskModalRef,
    onClose: () => setCloseTaskPromptTasks(null),
  });

  const defaultTaskType = useMemo(() => {
    const def = taskTypes.find((t) => t.isDefault) || taskTypes[0];
    return def?.id || 'rysunek';
  }, [taskTypes]);

  const activeCompanies = useMemo(
    () => companies.filter((c) => c.isActive).sort((a, b) => a.letter.localeCompare(b.letter, 'pl')),
    [companies]
  );

  const tasksById = useMemo(() => {
    const map = new Map<string, Task>();
    for (const t of tasks) {
      if (t && t.id) map.set(t.id, t);
    }
    return map;
  }, [tasks]);

  const usersById = useMemo(() => {
    const map = new Map<string, User>();
    for (const u of users) {
      if (u && u.id) map.set(u.id, u);
    }
    return map;
  }, [users]);

  const baseRows = useMemo(
    () => buildEconomyRows(projects, companies, currentUser, todayIso, projectStatuses, projectTypes),
    [projects, companies, currentUser, todayIso, projectStatuses, projectTypes]
  );

  const visibleProjectIds = useMemo(() => {
    const ids = new Set<string>();
    for (const r of baseRows) {
      ids.add(r.project.id);
    }
    return ids;
  }, [baseRows]);

  const availableYears = useMemo(() => getAvailableEconomyYears(baseRows), [baseRows]);

  const selectedProject = useMemo(
    () => (selectedProjectId ? projects.find((p) => p.id === selectedProjectId) ?? null : null),
    [projects, selectedProjectId]
  );

  const filteredRows = useMemo(
    () =>
      filterEconomyRows(baseRows, {
        companyFilter,
        projectId: selectedProjectId,
        ...(clientFilter ? { clientId: clientFilter } : {}),
        year: yearFilter,
        status: statusFilter,
        ...(typeFilter !== 'all' ? { typeId: typeFilter } : {}),
        showArchived: showArchived || Boolean(selectedProjectId),
        search: searchQuery,
      }),
    [baseRows, companyFilter, selectedProjectId, clientFilter, yearFilter, statusFilter, typeFilter, showArchived, searchQuery]
  );

  const sortedRows = useMemo(
    () => sortEconomyRows(filteredRows, sortKey, sortDir, amountMode),
    [filteredRows, sortKey, sortDir, amountMode]
  );

  const totals = useMemo(() => computeEconomyTotals(filteredRows), [filteredRows]);
  const totalsByCompany = useMemo(
    () => computeEconomyTotalsByCompany(filteredRows, companies, todayIso),
    [filteredRows, companies, todayIso]
  );
  const typeAggregations = useMemo(
    () => computeEconomyTypeAggregations(filteredRows, projectTypes),
    [filteredRows, projectTypes]
  );
  const typeByCompanyMatrix = useMemo(
    () => computeEconomyTypeByCompanyMatrix(filteredRows, companies, projectTypes),
    [filteredRows, companies, projectTypes]
  );

  const expectedPaymentsBreakdown = useMemo(
    () =>
      expectedModalKind
        ? buildExpectedPaymentsBreakdown(filteredRows, expectedModalKind, amountMode)
        : null,
    [filteredRows, expectedModalKind, amountMode]
  );

  const [vatLimitUsageRows, setVatLimitUsageRows] = useState<VatLimitUsageWithTendersRow[]>([]);

  const currentYearForVatLimit = useMemo(() => {
    const yr = Number(todayIso.slice(0, 4));
    return Number.isInteger(yr) && yr >= 1900 && yr <= 2999 ? yr : new Date().getFullYear();
  }, [todayIso]);

  const vatLimitRefreshSignature = useMemo(
    () =>
      `${companies.length}:${companies.filter((c) => c.vatPayer === false).map((c) => c.id).join(',')}:${projects.length}:${todayIso}:${stateRevision}`,
    [companies, projects.length, todayIso, stateRevision]
  );

  const selectedVatLimitDetailRow = useMemo(() => {
    if (!selectedVatLimitDetailKey) return null;
    return (
      vatLimitUsageRows.find(
        (r) =>
          r.companyId === selectedVatLimitDetailKey.companyId &&
          r.year === selectedVatLimitDetailKey.year
      ) || null
    );
  }, [selectedVatLimitDetailKey, vatLimitUsageRows]);

  useEffect(() => {
    const hasExempt = companies.some((c) => c && c.vatPayer === false);
    if (!hasExempt) {
      setVatLimitUsageRows([]);
      return;
    }
    const controller = new AbortController();
    fetch('/api/vat-limits/usage', {
      credentials: 'same-origin',
      signal: controller.signal,
    })
      .then(async (res) => {
        if (controller.signal.aborted) return;
        if (!res.ok) {
          setVatLimitUsageRows([]);
          return;
        }
        const data = await res.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (data && Array.isArray(data.rows)) {
          setVatLimitUsageRows(data.rows as VatLimitUsageWithTendersRow[]);
        } else {
          setVatLimitUsageRows([]);
        }
      })
      .catch((err: any) => {
        if (controller.signal.aborted || err?.name === 'AbortError') return;
        setVatLimitUsageRows([]);
      });
    return () => controller.abort();
  }, [vatLimitRefreshSignature]);

  const companiesById = useMemo(() => {
    const map = new Map<string, Company>();
    for (const c of companies) {
      if (c && c.id) map.set(c.id, c);
    }
    return map;
  }, [companies]);

  const filteredVatLimitRows = useMemo(() => {
    if (companyFilter === 'none') return [];
    const yearsFiltered = selectVatLimitYearsToShow(vatLimitUsageRows, currentYearForVatLimit);
    return yearsFiltered
      .filter((row) => companyFilter === 'all' || row.companyId === companyFilter)
      .sort((a, b) => {
        const cmpName = a.companyName.localeCompare(b.companyName, 'pl');
        if (cmpName !== 0) return cmpName;
        return b.year - a.year;
      });
  }, [vatLimitUsageRows, currentYearForVatLimit, companyFilter]);

  const showVatLimitSummary = filteredVatLimitRows.length > 0;

  const hasGlobalFinanceAccess =
    can(currentUser, 'economy.view') || can(currentUser, 'finance.view');
  const canViewPaymentsSection =
    hasGlobalFinanceAccess ||
    canUserUseCompanyPermission(currentUser, 'economy.view') ||
    canUserUseCompanyPermission(currentUser, 'finance.view');

  const totalPages = Math.max(1, Math.ceil(sortedRows.length / PAGE_SIZE));
  const safePage = Math.min(currentPage, totalPages);

  const paginatedRows = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE;
    return sortedRows.slice(start, start + PAGE_SIZE);
  }, [sortedRows, safePage]);

  useEffect(() => {
    setCurrentPage(1);
  }, [companyFilter, clientFilter, yearFilter, statusFilter, typeFilter, showArchived, searchQuery, sortKey, sortDir]);

  const selectedDetailRow = useMemo(
    () =>
      selectedDetailProjectId
        ? baseRows.find((r) => r.project.id === selectedDetailProjectId) || null
        : null,
    [baseRows, selectedDetailProjectId]
  );

  useEffect(() => {
    return () => {
      if (paymentHighlightTimerRef.current !== null) {
        window.clearTimeout(paymentHighlightTimerRef.current);
        paymentHighlightTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (selectedDetailProjectId && selectedDetailRow) {
      if (skipNextHeadingFocusRef.current) {
        skipNextHeadingFocusRef.current = false;
        return;
      }
      const id = window.requestAnimationFrame(() => {
        detailHeadingRef.current?.focus();
      });
      return () => window.cancelAnimationFrame(id);
    }
  }, [selectedDetailProjectId]);

  useEffect(() => {
    if (!pendingPaymentNav) return;
    if (selectedDetailProjectId !== pendingPaymentNav.projectId) return;

    const target = pendingPaymentNav;
    let innerRafId: number | null = null;
    const outerRafId = window.requestAnimationFrame(() => {
      innerRafId = window.requestAnimationFrame(() => {
        setPendingPaymentNav(null);

        const elementId =
          target.sourceType === 'tranza'
            ? `economy-tranche-${target.paymentId}`
            : target.sourceType === 'wycena'
              ? `economy-quote-${target.paymentId}`
              : `economy-cost-${target.paymentId}`;
        const el = document.getElementById(elementId);

        if (!el) {
          setPaymentNotFoundMessage(PAYMENT_NOT_FOUND_TEXT);
          onNotify?.(PAYMENT_NOT_FOUND_TEXT, 'info');
          detailHeadingRef.current?.focus();
          return;
        }

        setHighlightedPaymentTarget(target);
        const prefersReducedMotion =
          typeof window.matchMedia === 'function' &&
          window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        el.scrollIntoView({
          behavior: prefersReducedMotion ? 'auto' : 'smooth',
          block: 'center',
        });
        el.focus({ preventScroll: true });

        if (paymentHighlightTimerRef.current !== null) {
          window.clearTimeout(paymentHighlightTimerRef.current);
        }
        paymentHighlightTimerRef.current = window.setTimeout(() => {
          setHighlightedPaymentTarget((prev) =>
            prev &&
            prev.projectId === target.projectId &&
            prev.paymentId === target.paymentId &&
            prev.sourceType === target.sourceType
              ? null
              : prev
          );
          paymentHighlightTimerRef.current = null;
        }, PAYMENT_HIGHLIGHT_DURATION_MS);
      });
    });

    return () => {
      window.cancelAnimationFrame(outerRafId);
      if (innerRafId !== null) window.cancelAnimationFrame(innerRafId);
    };
  }, [pendingPaymentNav, selectedDetailProjectId, onNotify]);

  const handleOpenPaymentTarget = (target: PaymentNavTarget) => {
    if (paymentHighlightTimerRef.current !== null) {
      window.clearTimeout(paymentHighlightTimerRef.current);
      paymentHighlightTimerRef.current = null;
    }
    setHighlightedCostId(null);
    setHighlightedPaymentTarget(null);
    setPaymentNotFoundMessage(null);

    const projectExists = baseRows.some((r) => r.project.id === target.projectId);
    if (!projectExists) {
      setPaymentNotFoundMessage(PAYMENT_NOT_FOUND_TEXT);
      onNotify?.(PAYMENT_NOT_FOUND_TEXT, 'info');
      return;
    }

    skipNextHeadingFocusRef.current = true;
    setPendingPaymentNav(target);
    setSelectedDetailProjectId(target.projectId);
  };

  useEffect(() => {
    if (!pendingExternalPaymentNav) return;
    const targetProject = projects.find((p) => p.id === pendingExternalPaymentNav.projectId);
    setCompanyFilter(targetProject?.companyId || 'all');
    setClientFilter('');
    setYearFilter('all');
    setStatusFilter('all');
    setTypeFilter('all');
    setSearchQuery('');
    setShowArchived(Boolean(targetProject?.isArchived));
    setCurrentPage(1);
    handleOpenPaymentTarget({
      projectId: pendingExternalPaymentNav.projectId,
      paymentId: pendingExternalPaymentNav.paymentId,
      sourceType: pendingExternalPaymentNav.sourceType,
    });
    onConsumePendingExternalPaymentNav?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingExternalPaymentNav]);

  const handleOpenPaymentInProject = (payment: PaymentEntry) => {
    handleOpenPaymentTarget({
      projectId: payment.projectId,
      paymentId: payment.paymentId || payment.itemId,
      sourceType: payment.sourceType,
    });
  };

  const handleOpenExpectedPaymentItem = (item: ExpectedPaymentBreakdownItem) => {
    setExpectedModalKind(null);
    handleOpenPaymentTarget({
      projectId: item.projectId,
      paymentId: item.itemId,
      sourceType: item.sourceType,
    });
  };

  const financialsModalProject = useMemo(
    () =>
      financialsModalState
        ? baseRows.find((r) => r.project.id === financialsModalState.projectId)?.project || null
        : null,
    [baseRows, financialsModalState]
  );

  const bulkAllCandidates = useMemo(
    () =>
      getUpcomingUnscheduledPayments(
        filteredRows.map((r) => r.project),
        tasksById,
        currentUser,
        todayIso,
        companies
      ),
    [filteredRows, tasksById, currentUser, todayIso, companies]
  );

  const hasAnyExemptRows = useMemo(
    () => baseRows.some((r) => r.isVatExempt),
    [baseRows]
  );

  const selectedCompany = useMemo(
    () =>
      companyFilter !== 'all' && companyFilter !== 'none'
        ? companies.find((c) => c.id === companyFilter) || null
        : null,
    [companyFilter, companies]
  );

  const handleChangeAmountMode = (mode: EconomyAmountMode) => {
    setAmountMode(mode);
    saveEconomyAmountsPref(mode);
  };

  const handleSort = (key: EconomySortKey) => {
    if (sortKey === key) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir('asc');
    }
  };

  const getAriaSort = (key: EconomySortKey): 'ascending' | 'descending' | 'none' => {
    if (sortKey !== key) return 'none';
    return sortDir === 'asc' ? 'ascending' : 'descending';
  };

  const handleExportCsv = () => {
    const csvContent = exportEconomyCsv(
      sortedRows,
      amountMode,
      projectStatuses,
      projectTypes,
      companies,
      showVatLimitSummary ? filteredVatLimitRows : undefined
    );
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `ekonomia-projekty-${todayIso}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    onNotify?.(`Wyeksportowano ${sortedRows.length} projektów do pliku CSV.`, 'success');
  };

  const handleOpenTaskLink = (task: Task) => {
    onOpenTask?.(task);
  };

  const handleScheduleSingleItem = async (
    project: Project,
    candidate: PaymentScheduleCandidate
  ) => {
    if (!canEditFinance(currentUser, project)) {
      onNotify?.('Edycja finansów: administrator i właściciel projektu', 'error');
      return;
    }

    const itemKey = `${project.id}:${candidate.kind}:${candidate.itemId}`;
    if (inFlightKeysRef.current.has(itemKey)) return;

    const existing = candidate.scheduledTaskId ? tasksById.get(candidate.scheduledTaskId) : undefined;
    if (existing) {
      handleOpenTaskLink(existing);
      return;
    }

    inFlightKeysRef.current.add(itemKey);
    setBusyItemKey(itemKey);
    try {
      await projectWriteQueueRef.current.enqueue(project.id, async () => {
        const latestProject = projectsRef.current.get(project.id) ?? project;
        const res = await schedulePaymentItemOnServer({
          project: latestProject,
          candidate,
          existingTasks: tasks,
          defaultTaskType,
          amountMode,
        });

        if (!res.ok) {
          onNotify?.(
            res.rolledBack
              ? `${res.error || 'Nie udało się zapisać powiązania.'} Utworzone zadanie zostało wycofane.`
              : res.error || 'Nie udało się dodać płatności do harmonogramu.',
            'error'
          );
          return;
        }

        if (res.alreadyScheduled && res.task) {
          handleOpenTaskLink(res.task);
          return;
        }

        if (res.task) {
          onTaskCreatedFromEconomy?.(res.task, res.revision);
        }
        if (res.project) {
          projectsRef.current.set(project.id, res.project);
          onApplyFreshProject?.(res.project, res.revision);
        }
        onNotify?.(`Dodano płatność "${candidate.title}" do harmonogramu.`, 'success');
      });
    } finally {
      inFlightKeysRef.current.delete(itemKey);
      setBusyItemKey(null);
    }
  };

  const openBulkScheduleModal = (targetProjects: Project[]) => {
    const candidates = getUpcomingUnscheduledPayments(
      targetProjects,
      tasksById,
      currentUser,
      todayIso,
      companies
    );
    if (candidates.length === 0) {
      onNotify?.('Brak nadchodzących, nieopłaconych płatności do dodania do harmonogramu.', 'info');
      return;
    }
    setBulkSelectedKeys(
      new Set(candidates.map((c) => `${c.projectId}:${c.kind}:${c.itemId}`))
    );
    setBulkModalItems(candidates);
  };

  const handleConfirmBulkSchedule = async () => {
    if (!bulkModalItems || isBulkSaving) return;
    const chosen = bulkModalItems.filter((c) =>
      bulkSelectedKeys.has(`${c.projectId}:${c.kind}:${c.itemId}`)
    );
    if (chosen.length === 0) {
      setBulkModalItems(null);
      return;
    }

    setIsBulkSaving(true);
    let createdCount = 0;
    let failedCount = 0;

    try {
      // Grupuj po projekcie, aby używać aktualnej rewizji projektu i wykonać jeden PATCH na projekt
      const byProject = new Map<string, PaymentScheduleCandidate[]>();
      for (const item of chosen) {
        const list = byProject.get(item.projectId) || [];
        list.push(item);
        byProject.set(item.projectId, list);
      }

      for (const [projId, items] of byProject.entries()) {
        await projectWriteQueueRef.current.enqueue(projId, async () => {
          const project = projectsRef.current.get(projId) ?? projects.find((p) => p.id === projId);
          if (!project || !canEditFinance(currentUser, project)) {
            failedCount += items.length;
            return;
          }

          const createdPairs: Array<{ item: PaymentScheduleCandidate; task: Task }> = [];
          for (const item of items) {
            if (item.scheduledTaskId && tasksById.has(item.scheduledTaskId)) {
              continue;
            }
            const payload = buildPaymentTaskPayload(project, item, defaultTaskType, amountMode);
            const postRes = await fetch('/api/tasks', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            });
            const postData = await postRes.json().catch(() => ({}));
            if (!postRes.ok || !postData?.task?.id) {
              failedCount += 1;
              continue;
            }
            createdPairs.push({ item, task: postData.task as Task });
          }

          if (createdPairs.length === 0) return;

          const patch = buildProjectPatchWithScheduledTask(
            project,
            createdPairs.map((pair) => ({
              kind: pair.item.kind,
              itemId: pair.item.itemId,
              taskId: pair.task.id,
            }))
          );

          const patchRes = await fetch(`/api/projects/${encodeURIComponent(project.id)}`, {
            method: 'PATCH',
            credentials: 'same-origin',
            headers: {
              'Content-Type': 'application/json',
              'If-Match': String(project.revision || 1),
            },
            body: JSON.stringify(patch),
          });
          const patchData = await patchRes.json().catch(() => ({}));

          if (!patchRes.ok || !patchData?.project) {
            // Cofnij nowo utworzone zadania tego projektu, by uniknąć niespójności
            for (const pair of createdPairs) {
              await fetch(`/api/tasks/${encodeURIComponent(pair.task.id)}`, {
                method: 'DELETE',
                credentials: 'same-origin',
              }).catch(() => {});
            }
            failedCount += createdPairs.length;
          } else {
            const freshProject = patchData.project as Project;
            projectsRef.current.set(projId, freshProject);
            const patchRev =
              typeof patchData.revision === 'number' ? patchData.revision : undefined;
            for (const pair of createdPairs) {
              onTaskCreatedFromEconomy?.(pair.task, patchRev);
            }
            onApplyFreshProject?.(freshProject, patchRev);
            createdCount += createdPairs.length;
          }
        });
      }

      if (createdCount > 0 && failedCount === 0) {
        onNotify?.(`Dodano ${createdCount} płatności do harmonogramu.`, 'success');
      } else if (createdCount > 0) {
        onNotify?.(
          `Dodano ${createdCount} płatności do harmonogramu (${failedCount} nie udało się zapisać).`,
          'info'
        );
      } else if (failedCount > 0) {
        onNotify?.('Nie udało się dodać wybranych płatności do harmonogramu.', 'error');
      }
      setBulkModalItems(null);
    } finally {
      setIsBulkSaving(false);
    }
  };

  const handleMarkItemPaid = async (
    project: Project,
    kind: PaymentItemKind,
    itemId: string
  ) => {
    if (!canEditFinance(currentUser, project) || !onUpdateProjectFinance) return;
    const itemKey = `${project.id}:paid:${kind}:${itemId}`;
    if (inFlightKeysRef.current.has(itemKey)) return;

    inFlightKeysRef.current.add(itemKey);
    setBusyItemKey(itemKey);
    try {
      await projectWriteQueueRef.current.enqueue(project.id, async () => {
        const latestProject = projectsRef.current.get(project.id) ?? project;
        let linkedTaskId: string | undefined;
        const patch: Partial<Project> = {};

        if (kind === 'cost') {
          const target = (latestProject.costs || []).find((c) => c.id === itemId);
          if (!target) return;
          linkedTaskId = target.scheduledTaskId;
          patch.costs = (latestProject.costs || []).map((c: CostItem) =>
            c.id === itemId
              ? { ...c, isPaid: true, status: 'paid', paidAt: c.paidAt || todayIso }
              : c
          );
        } else if (kind === 'tranche') {
          const target = (latestProject.paymentTranches || []).find((t) => t.id === itemId);
          if (!target) return;
          linkedTaskId = target.scheduledTaskId;
          patch.paymentTranches = (latestProject.paymentTranches || []).map((t: PaymentTranche) =>
            t.id === itemId
              ? {
                  ...t,
                  isPaid: true,
                  paidAt: t.paidAt || todayIso,
                  paidAmount: t.paidAmount !== undefined ? t.paidAmount : t.amountNet,
                }
              : t
          );
        } else {
          const target = (latestProject.quotations || []).find((q) => q.id === itemId);
          if (!target) return;
          linkedTaskId = target.scheduledTaskId;
          patch.quotations = (latestProject.quotations || []).map((q: QuotationItem) =>
            q.id === itemId
              ? {
                  ...q,
                  isPaid: true,
                  paidAt: q.paidAt || todayIso,
                  paidAmount: q.paidAmount !== undefined ? q.paidAmount : q.totalNet,
                }
              : q
          );
        }

        const res = await onUpdateProjectFinance(
          latestProject.id,
          patch,
          latestProject.revision || 1
        );
        if (!res.ok) {
          onNotify?.(res.error || 'Nie udało się oznaczyć pozycji jako zapłaconej.', 'error');
          return;
        }
        if (res.project) {
          projectsRef.current.set(latestProject.id, res.project);
        }
        onNotify?.('Pozycja została oznaczona jako zapłacona.', 'success');

        if (linkedTaskId) {
          const linkedTask = tasksById.get(linkedTaskId);
          if (linkedTask && !isTaskStatusClosed(linkedTask.status, taskStatuses)) {
            setCloseTaskPromptTasks([linkedTask]);
          }
        }
      });
    } finally {
      inFlightKeysRef.current.delete(itemKey);
      setBusyItemKey(null);
    }
  };

  const handlePromptCloseTasksFromModal = (linkedTaskIds: string[]) => {
    const openTasks = linkedTaskIds
      .map((id) => tasksById.get(id))
      .filter((t): t is Task => Boolean(t && !isTaskStatusClosed(t.status, taskStatuses)));
    if (openTasks.length > 0) {
      setCloseTaskPromptTasks(openTasks);
    }
  };

  const handleConfirmCloseLinkedTasks = async () => {
    if (!closeTaskPromptTasks || !onUpdateTaskStatus) {
      setCloseTaskPromptTasks(null);
      return;
    }
    const targetTasks = closeTaskPromptTasks;
    setCloseTaskPromptTasks(null);
    for (const task of targetTasks) {
      await onUpdateTaskStatus(task.id, 'done');
    }
    onNotify?.(
      targetTasks.length === 1
        ? `Zamknięto powiązane zadanie [${targetTasks[0].code}].`
        : `Zamknięto ${targetTasks.length} powiązane zadania w harmonogramie.`,
      'success'
    );
  };

  const renderScheduleAction = (
    project: Project,
    canEdit: boolean,
    kind: PaymentItemKind,
    itemId: string,
    title: string,
    amountNet: number,
    amountGross: number,
    dueDate: string | undefined,
    direction: 'wydatek' | 'wpływ',
    isPaid: boolean,
    scheduledTaskId?: string
  ) => {
    const trimmedDate = dueDate?.trim() || '';
    const linkedTask = scheduledTaskId ? tasksById.get(scheduledTaskId) : undefined;
    const modalTab: FinancialsModalTab =
      kind === 'cost' ? 'costs' : kind === 'milestone' ? 'milestones' : 'quotations';
    const busyKey = `${project.id}:${kind}:${itemId}`;
    const isBusy = busyItemKey === busyKey;

    if (linkedTask) {
      return (
        <a
          href={`?task=${encodeURIComponent(linkedTask.id)}`}
          onClick={(e) => {
            e.preventDefault();
            handleOpenTaskLink(linkedTask);
          }}
          className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-semibold bg-emerald-50 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800 hover:bg-emerald-100 dark:hover:bg-emerald-900/60 transition-colors"
          title={`Otwórz zadanie [${linkedTask.code}] ${linkedTask.title}`}
        >
          <CheckCircle2 className="w-3 h-3 shrink-0" aria-hidden="true" />
          <span>W harmonogramie</span>
          <ExternalLink className="w-3 h-3 shrink-0" aria-hidden="true" />
        </a>
      );
    }

    if (!trimmedDate) {
      if (!canEdit) {
        return (
          <span className="text-[11px] text-slate-600 dark:text-slate-400">Brak terminu</span>
        );
      }
      return (
        <button
          type="button"
          onClick={() => setFinancialsModalState({ projectId: project.id, initialTab: modalTab })}
          className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-300 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors"
        >
          <CalendarClock className="w-3 h-3 shrink-0" aria-hidden="true" />
          <span>Ustaw termin</span>
        </button>
      );
    }

    if (!canEdit) {
      return null;
    }

    return (
      <button
        type="button"
        disabled={isBusy}
        onClick={() =>
          handleScheduleSingleItem(project, {
            projectId: project.id,
            projectKey: project.key,
            projectName: getProjectDisplayName(project),
            kind,
            itemId,
            title,
            amountNet,
            amountGross,
            dueDate: trimmedDate,
            direction,
            isPaid,
            scheduledTaskId,
          })
        }
        className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-semibold bg-sky-700 hover:bg-sky-800 disabled:opacity-60 text-white transition-colors"
      >
        <CalendarPlus className="w-3 h-3 shrink-0" aria-hidden="true" />
        <span>{isBusy ? 'Dodawanie...' : 'Dodaj do harmonogramu'}</span>
      </button>
    );
  };

  // --- WIDOK SZCZEGÓŁÓW PROJEKTU ---
  if (selectedDetailRow) {
    const project = selectedDetailRow.project;
    const canEdit = canEditFinance(currentUser, project);
    const vatRate = project.projectVatRate !== undefined ? Number(project.projectVatRate) : 23;
    const summary = selectedDetailRow.summary;
    const owner = project.ownerId ? usersById.get(project.ownerId) : undefined;

    const valProject =
      amountMode === 'gross' ? summary.effectiveRevenueGross : summary.effectiveRevenueNet;
    const valCosts = amountMode === 'gross' ? summary.totalCostsGross : summary.economicTotalCosts;
    const valBalance = amountMode === 'gross' ? summary.profitGross : summary.profitNet;
    const valInflow =
      amountMode === 'gross' ? summary.expectedInflowGross : summary.expectedInflowNet;
    const valOutflow =
      amountMode === 'gross' ? summary.expectedOutflowGross : summary.economicExpectedOutflow;
    const valForecast =
      amountMode === 'gross'
        ? selectedDetailRow.expectedBalanceGross
        : selectedDetailRow.expectedBalanceNet;

    const baseContractAmount =
      amountMode === 'gross' ? summary.baseProjectValueGross : summary.baseProjectValueNet;
    const isBasePaid =
      project.isBaseContractPaid !== undefined
        ? Boolean(project.isBaseContractPaid)
        : isProjectStatusClosed(project.status, projectStatuses);

    const tranches = project.paymentTranches || [];
    const milestones = project.milestones || [];
    const milestonesById = new Map(milestones.map((m) => [m.id, m]));
    const typeBreakdown = computeProjectTypeBreakdown(
      project,
      selectedDetailRow.company,
      projectTypes
    );
    const quotations = project.quotations || [];
    const selectedRevenueQuotes = quotations.filter(
      (q) => q.isSelected !== false && q.type !== 'koszt'
    );
    const selectedCostQuotes = quotations.filter(
      (q) => q.isSelected !== false && q.type === 'koszt'
    );
    const costs = project.costs || [];
    const costsById = new Map(costs.map((c) => [c.id, c]));

    const resolveItemTypeLabel = (tId?: string, sId?: string) => {
      if (!tId) return null;
      const tOpt = normalizedProjectTypes.find((item) => item.id === tId);
      const tLbl = tOpt?.label || tId;
      const sOpt = sId && tOpt ? tOpt.subtypes.find((sub) => sub.id === sId) : undefined;
      const sLbl = sOpt?.label || sId;
      return sLbl ? `${tLbl} / ${sLbl}` : tLbl;
    };

    const upcomingForProject = canEdit
      ? getUpcomingUnscheduledPayments([project], tasksById, currentUser, todayIso, companies)
      : [];

    return (
      <section aria-labelledby={`${uidPrefix}-detail-heading`} className="flex-1 min-h-0 flex flex-col">
        <ViewShell
          label={`Szczegóły finansowe projektu ${project.key}`}
          contentClassName="space-y-4 pb-2"
          header={
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 sm:p-4 shadow-xs flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-3 min-w-0">
                <button
                  type="button"
                  onClick={() => {
                    if (paymentHighlightTimerRef.current !== null) {
                      window.clearTimeout(paymentHighlightTimerRef.current);
                      paymentHighlightTimerRef.current = null;
                    }
                    setSelectedDetailProjectId(null);
                    setHighlightedCostId(null);
                    setHighlightedPaymentTarget(null);
                    setPendingPaymentNav(null);
                    setPaymentNotFoundMessage(null);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700 transition-colors"
                >
                  <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Powrót do listy</span>
                </button>

                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    {selectedDetailRow.company && (
                      <span
                        style={getCompanyBadgeColors(selectedDetailRow.company, isDark ? 'dark' : 'light')}
                        className="font-mono text-[11px] font-bold px-2 py-0.5 rounded border"
                      >
                        {selectedDetailRow.company.letter} - {selectedDetailRow.company.name}
                      </span>
                    )}
                    {summary.isVatExempt && (
                      <span className="text-[11px] font-semibold px-2 py-0.5 rounded bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
                        Zwolniona z VAT
                      </span>
                    )}
                    {(() => {
                      const statusMeta = resolveProjectStatus(project.status, projectStatuses);
                      return (
                        <span className={`text-xs px-2 py-0.5 rounded border font-medium ${statusMeta.badgeClass}`}>
                          {statusMeta.label}
                        </span>
                      );
                    })()}
                    {project.isArchived && (
                      <span className="text-xs px-2 py-0.5 rounded bg-purple-100 dark:bg-purple-950/60 text-purple-800 dark:text-purple-200 font-semibold">
                        Archiwalny
                      </span>
                    )}
                  </div>
                  <h2
                    id={`${uidPrefix}-detail-heading`}
                    ref={detailHeadingRef}
                    tabIndex={-1}
                    className="text-base sm:text-lg font-bold text-slate-900 dark:text-white mt-1 focus:outline-none"
                  >
                    [{project.key}] <ProjectNameLabel project={project} />
                  </h2>
                  <p className="text-xs text-slate-600 dark:text-slate-400">
                    Zamawiający: <strong className="text-slate-800 dark:text-slate-200">{selectedDetailRow.clientNameDisplay}</strong>
                    {owner ? ` · Właściciel: ${owner.name}` : ''}
                    {project.status === 'waiting' ? (
                      <span className="text-purple-800 dark:text-purple-300 font-medium">
                        {' · '}{formatWaitingProjectDeadlineText(project.durationDays)}
                      </span>
                    ) : (
                      project.dueDate &&
                      (() => {
                        const detailDeadline = evaluateProjectDeadline(project.dueDate, projectDeadline, {
                          isClosed: isProjectStatusClosed(project.status, projectStatuses),
                          isWaiting: false,
                          isArchived: project.isArchived,
                          todayIso,
                          timezone: appTimezone,
                        });
                        return (
                          <span
                            className={
                              detailDeadline.isRed
                                ? 'text-rose-700 dark:text-rose-400 font-semibold'
                                : ''
                            }
                          >
                            {' · '}Termin projektu:{' '}
                            <span className="font-mono font-bold">{project.dueDate}</span>
                            {detailDeadline.showCounter && detailDeadline.text
                              ? ` (${detailDeadline.text})`
                              : ''}
                          </span>
                        );
                      })()
                    )}
                    {summary.isVatExempt && summary.vatExemptionBasis
                      ? ` · Podstawa zwolnienia: ${summary.vatExemptionBasis}`
                      : ''}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {/* Przełącznik netto/brutto */}
                <div
                  role="group"
                  aria-label="Tryb kwot"
                  className="inline-flex items-center rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 p-0.5"
                >
                  <button
                    type="button"
                    aria-pressed={amountMode === 'net'}
                    onClick={() => handleChangeAmountMode('net')}
                    className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-colors ${
                      amountMode === 'net'
                        ? 'bg-sky-700 text-white shadow-2xs'
                        : 'text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                    }`}
                  >
                    Netto
                  </button>
                  <button
                    type="button"
                    aria-pressed={amountMode === 'gross'}
                    onClick={() => handleChangeAmountMode('gross')}
                    className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-colors ${
                      amountMode === 'gross'
                        ? 'bg-sky-700 text-white shadow-2xs'
                        : 'text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                    }`}
                  >
                    Brutto
                  </button>
                </div>

                {canEdit ? (
                  <>
                    <button
                      type="button"
                      onClick={() => openBulkScheduleModal([project])}
                      disabled={upcomingForProject.length === 0}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-900 dark:bg-slate-700 dark:hover:bg-slate-600 disabled:opacity-50 text-white transition-colors"
                    >
                      <CalendarPlus className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>
                        Dodaj wszystkie nadchodzące płatności do harmonogramu ({upcomingForProject.length})
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setFinancialsModalState({ projectId: project.id, initialTab: 'quotations' })
                      }
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-sky-700 hover:bg-sky-800 text-white transition-colors shadow-2xs"
                    >
                      <Edit3 className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Edytuj finanse</span>
                    </button>
                  </>
                ) : (
                  <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700">
                    <Lock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>Edycja finansów: administrator i właściciel projektu</span>
                  </div>
                )}
              </div>
            </div>
          }
        >
        {paymentNotFoundMessage && (
          <div
            role="status"
            data-testid="economy-payment-not-found"
            className="flex items-center justify-between gap-3 rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/60 px-3.5 py-2.5 text-xs font-medium text-amber-900 dark:text-amber-100"
          >
            <span className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>{paymentNotFoundMessage}</span>
            </span>
            <button
              type="button"
              onClick={() => setPaymentNotFoundMessage(null)}
              aria-label="Zamknij komunikat"
              className="p-1 rounded hover:bg-amber-100 dark:hover:bg-amber-900/60 text-amber-900 dark:text-amber-100 focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        )}
        {/* 6 kart podsumowania */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 shadow-2xs">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400">
              Wartość projektu ({summary.isVatExempt ? 'ZW' : amountMode === 'gross' ? 'brutto' : 'netto'})
            </div>
            <div className="text-lg font-bold text-slate-900 dark:text-white mt-1 tabular-nums">
              {selectedDetailRow.hasProjectValue ? (
                formatPln(valProject)
              ) : (
                <span className="text-sm font-normal italic text-slate-500 dark:text-slate-400">
                  brak wartości
                </span>
              )}
            </div>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 shadow-2xs">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400">
              Koszty ({summary.isVatExempt ? 'brutto, VAT nieodliczalny' : amountMode === 'gross' ? 'brutto' : 'netto'})
            </div>
            <div className="text-lg font-bold text-slate-900 dark:text-white mt-1 tabular-nums">
              {formatPln(valCosts)}
            </div>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 shadow-2xs">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400">
              Bilans ({summary.isVatExempt ? 'przychód ZW − koszty brutto' : amountMode === 'gross' ? 'brutto' : 'netto'})
            </div>
            <div
              className={`text-lg font-bold mt-1 tabular-nums flex items-center gap-1.5 ${
                valBalance >= 0
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : 'text-rose-700 dark:text-rose-400'
              }`}
            >
              {valBalance >= 0 ? (
                <TrendingUp className="w-4 h-4 shrink-0" aria-hidden="true" />
              ) : (
                <TrendingDown className="w-4 h-4 shrink-0" aria-hidden="true" />
              )}
              <span>{formatSignedPln(valBalance)}</span>
            </div>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 shadow-2xs">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400">
              Oczekiwane wpływy
            </div>
            <div className="text-lg font-bold text-emerald-700 dark:text-emerald-400 mt-1 tabular-nums">
              +{formatPln(valInflow)}
            </div>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 shadow-2xs">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400">
              Oczekiwane wydatki
            </div>
            <div className="text-lg font-bold text-rose-700 dark:text-rose-400 mt-1 tabular-nums">
              -{formatPln(valOutflow)}
            </div>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 shadow-2xs">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400">
              Bilans prognozowany
            </div>
            <div
              className={`text-lg font-bold mt-1 tabular-nums flex items-center gap-1.5 ${
                valForecast >= 0
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : 'text-rose-700 dark:text-rose-400'
              }`}
            >
              {valForecast >= 0 ? (
                <TrendingUp className="w-4 h-4 shrink-0" aria-hidden="true" />
              ) : (
                <TrendingDown className="w-4 h-4 shrink-0" aria-hidden="true" />
              )}
              <span>{formatSignedPln(valForecast)}</span>
            </div>
          </div>
        </div>

        {/* Odbiory częściowe i podział wg rodzajów / podrodzajów */}
        {(milestones.length > 0 || typeBreakdown.byType.length > 0) && (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-xs space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-2.5">
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  <ListChecks className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                  <span>Odbiory częściowe i rozliczenie wg rodzajów / podrodzajów</span>
                </h3>
                <p className="text-[11px] text-slate-600 dark:text-slate-400">
                  Zestawienie elementów odbiorowych, wpłat i kosztów bezpośrednich przypisanych do rodzajów oraz podrodzajów prac.
                </p>
              </div>
              {canEdit && (
                <button
                  type="button"
                  onClick={() =>
                    setFinancialsModalState({ projectId: project.id, initialTab: 'milestones' })
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700 transition-colors"
                >
                  <Edit3 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Zarządzaj odbiorami</span>
                </button>
              )}
            </div>

            {summary.milestonesMatchWarning && (
              <div
                role="status"
                className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/50 border border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200 text-[11px] flex items-center gap-2"
              >
                <AlertTriangle className="w-4 h-4 text-amber-700 dark:text-amber-400 shrink-0" aria-hidden="true" />
                <span>
                  Ostrzeżenie: suma odbiorów częściowych ({formatPln(summary.milestonesTotalNet)}) różni się od wartości bazowej projektu ({formatPln(summary.baseProjectValueNet)}).
                </span>
              </div>
            )}

            {typeBreakdown.milestoneSummaries.length > 0 && (
              <div className="space-y-2">
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                  Elementy odbiorów częściowych ({typeBreakdown.milestoneSummaries.length})
                </h4>
                <ScrollRegion
                  label="Tabela elementów odbiorów częściowych"
                  className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-x-auto"
                >
                  <table className="w-full text-left text-xs">
                    <thead className="sticky top-0 z-10 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border-b border-slate-200 dark:border-slate-700">
                      <tr>
                        <th scope="col" className="py-2 px-3 font-semibold">Element</th>
                        <th scope="col" className="py-2 px-3 font-semibold">Rodzaj / Podrodzaj</th>
                        <th scope="col" className="py-2 px-3 font-semibold text-right">Wartość</th>
                        <th scope="col" className="py-2 px-3 font-semibold">Planowany odbiór</th>
                        <th scope="col" className="py-2 px-3 font-semibold">Odebrano</th>
                        <th scope="col" className="py-2 px-3 font-semibold text-right">Zapłacono</th>
                        <th scope="col" className="py-2 px-3 font-semibold text-right">Do zapłaty</th>
                        <th scope="col" className="py-2 px-3 font-semibold">Harmonogram</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                      {typeBreakdown.milestoneSummaries.map((ms) => {
                        const m = ms.milestone;
                        const label = resolveItemTypeLabel(m.typeId, m.subtypeId) || 'Bez rodzaju';
                        const valDisp =
                          summary.isVatExempt || amountMode === 'net' ? ms.valueNet : ms.valueGross;
                        const paidDisp =
                          summary.isVatExempt || amountMode === 'net' ? ms.paidNet : ms.paidGross;
                        const remDisp =
                          summary.isVatExempt || amountMode === 'net' ? ms.remainingNet : ms.remainingGross;
                        return (
                          <tr key={m.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                            <td className="py-2 px-3 font-semibold text-slate-900 dark:text-white">
                              {m.name}
                            </td>
                            <td className="py-2 px-3 text-slate-700 dark:text-slate-300">
                              {label}
                            </td>
                            <td className="py-2 px-3 text-right tabular-nums font-bold text-slate-900 dark:text-white">
                              {formatPln(valDisp)}
                            </td>
                            <td className="py-2 px-3 font-mono text-[11px] text-slate-700 dark:text-slate-300">
                              {m.plannedAcceptanceDate || '—'}
                            </td>
                            <td className="py-2 px-3">
                              <span
                                className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                                  m.isAccepted
                                    ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-200'
                                    : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                                }`}
                              >
                                {m.isAccepted
                                  ? `Tak${m.acceptedAt ? ` (${m.acceptedAt})` : ''}`
                                  : 'Oczekuje'}
                              </span>
                            </td>
                            <td className="py-2 px-3 text-right tabular-nums font-semibold text-emerald-700 dark:text-emerald-400">
                              {formatPln(paidDisp)}
                            </td>
                            <td className="py-2 px-3 text-right tabular-nums font-semibold text-amber-700 dark:text-amber-400">
                              {formatPln(remDisp)}
                            </td>
                            <td className="py-2 px-3">
                              {renderScheduleAction(
                                project,
                                canEdit,
                                'milestone',
                                m.id,
                                m.name,
                                ms.valueNet,
                                ms.valueGross,
                                m.plannedAcceptanceDate,
                                'wpływ',
                                Boolean(m.isAccepted),
                                m.scheduledTaskId
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </ScrollRegion>
              </div>
            )}

            {typeBreakdown.byType.length > 0 && (
              <div className="space-y-2">
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                  Zestawienie wg rodzaju i podrodzaju ({amountMode === 'gross' && !summary.isVatExempt ? 'brutto' : 'netto'})
                </h4>
                <ScrollRegion
                  label="Tabela rozliczenia według rodzaju i podrodzaju"
                  className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-x-auto"
                >
                  <table className="w-full text-left text-xs">
                    <thead className="sticky top-0 z-10 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border-b border-slate-200 dark:border-slate-700">
                      <tr>
                        <th scope="col" className="py-2 px-3 font-semibold">Rodzaj / Podrodzaj (Elementy)</th>
                        <th scope="col" className="py-2 px-3 font-semibold text-right">Wartość</th>
                        <th scope="col" className="py-2 px-3 font-semibold text-right">Odebrano</th>
                        <th scope="col" className="py-2 px-3 font-semibold text-right">Zapłacono</th>
                        <th scope="col" className="py-2 px-3 font-semibold text-right">Do zapłaty</th>
                        <th scope="col" className="py-2 px-3 font-semibold text-right">Koszty tego rodzaju</th>
                        <th scope="col" className="py-2 px-3 font-semibold text-right">Bilans</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                      {typeBreakdown.byType.map((typeRow) => {
                        const isGross = amountMode === 'gross' && !summary.isVatExempt;
                        const valT = isGross ? typeRow.valueGross : typeRow.valueNet;
                        const accT = isGross ? typeRow.acceptedGross : typeRow.acceptedNet;
                        const paidT = isGross ? typeRow.paidGross : typeRow.paidNet;
                        const remT = isGross ? typeRow.remainingGross : typeRow.remainingNet;
                        const costT = isGross
                          ? typeRow.costsGross
                          : summary.isVatExempt
                            ? typeRow.costsEconomic
                            : typeRow.costsNet;
                        const balT = isGross ? typeRow.balanceGross : typeRow.balanceNet;
                        const showSubtypes =
                          typeRow.subtypes.length > 1 ||
                          (typeRow.subtypes.length === 1 && Boolean(typeRow.subtypes[0].subtypeId));

                        return (
                          <React.Fragment key={typeRow.typeKey}>
                            <tr className="bg-slate-50/70 dark:bg-slate-800/40 font-semibold">
                              <td className="py-2 px-3 text-slate-900 dark:text-white">
                                <div>{typeRow.typeLabel}</div>
                                {typeRow.elementNames.length > 0 && (
                                  <div className="text-[10px] font-normal text-slate-600 dark:text-slate-400">
                                    {typeRow.elementNames.join(', ')}
                                  </div>
                                )}
                              </td>
                              <td className="py-2 px-3 text-right tabular-nums text-slate-900 dark:text-slate-100">{formatPln(valT)}</td>
                              <td className="py-2 px-3 text-right tabular-nums text-slate-900 dark:text-slate-100">{formatPln(accT)}</td>
                              <td className="py-2 px-3 text-right tabular-nums text-emerald-700 dark:text-emerald-400">
                                {formatPln(paidT)}
                              </td>
                              <td className="py-2 px-3 text-right tabular-nums text-amber-700 dark:text-amber-400">
                                {formatPln(remT)}
                              </td>
                              <td className="py-2 px-3 text-right tabular-nums text-rose-700 dark:text-rose-400">
                                {formatPln(costT)}
                              </td>
                              <td
                                className={`py-2 px-3 text-right tabular-nums font-bold ${
                                  balT >= 0
                                    ? 'text-emerald-700 dark:text-emerald-400'
                                    : 'text-rose-700 dark:text-rose-400'
                                }`}
                              >
                                {formatSignedPln(balT)}
                              </td>
                            </tr>
                            {showSubtypes &&
                              typeRow.subtypes.map((subRow) => {
                                const valS = isGross ? subRow.valueGross : subRow.valueNet;
                                const accS = isGross ? subRow.acceptedGross : subRow.acceptedNet;
                                const paidS = isGross ? subRow.paidGross : subRow.paidNet;
                                const remS = isGross ? subRow.remainingGross : subRow.remainingNet;
                                const costS = isGross
                                  ? subRow.costsGross
                                  : summary.isVatExempt
                                    ? subRow.costsEconomic
                                    : subRow.costsNet;
                                const balS = isGross ? subRow.balanceGross : subRow.balanceNet;
                                return (
                                  <tr key={subRow.key} className="hover:bg-slate-50 dark:hover:bg-slate-800/30">
                                    <td className="py-1.5 pl-7 pr-3 text-slate-700 dark:text-slate-300">
                                      <div>↳ {subRow.subtypeLabel || 'Bez podrodzaju'}</div>
                                      {subRow.elementNames.length > 0 && (
                                        <div className="text-[10px] text-slate-600 dark:text-slate-400">
                                          {subRow.elementNames.join(', ')}
                                        </div>
                                      )}
                                    </td>
                                    <td className="py-1.5 px-3 text-right tabular-nums text-slate-800 dark:text-slate-200">{formatPln(valS)}</td>
                                    <td className="py-1.5 px-3 text-right tabular-nums text-slate-800 dark:text-slate-200">{formatPln(accS)}</td>
                                    <td className="py-1.5 px-3 text-right tabular-nums text-emerald-700 dark:text-emerald-400">
                                      {formatPln(paidS)}
                                    </td>
                                    <td className="py-1.5 px-3 text-right tabular-nums text-amber-700 dark:text-amber-400">
                                      {formatPln(remS)}
                                    </td>
                                    <td className="py-1.5 px-3 text-right tabular-nums text-rose-700 dark:text-rose-400">
                                      {formatPln(costS)}
                                    </td>
                                    <td
                                      className={`py-1.5 px-3 text-right tabular-nums font-semibold ${
                                        balS >= 0
                                          ? 'text-emerald-700 dark:text-emerald-400'
                                          : 'text-rose-700 dark:text-rose-400'
                                      }`}
                                    >
                                      {formatSignedPln(balS)}
                                    </td>
                                  </tr>
                                );
                              })}
                          </React.Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </ScrollRegion>
              </div>
            )}
          </div>
        )}

        {/* Dwie listy: Przychody oraz Koszty */}
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          {/* PRZYCHODY */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-xs space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2.5">
              <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <TrendingUp className="w-4 h-4 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
                <span>Przychody</span>
              </h3>
              <div className="text-right">
                <span className="text-xs font-bold text-slate-800 dark:text-slate-200 tabular-nums block">
                  Razem: {formatPln(valProject)}
                </span>
                {summary.skippedTranchesCount > 0 && (
                  <span className="text-[11px] font-medium text-amber-800 dark:text-amber-300 tabular-nums block">
                    Pominięte transze: −
                    {formatPln(
                      amountMode === 'gross'
                        ? summary.skippedTranchesGross
                        : summary.skippedTranchesNet
                    )}{' '}
                    ({summary.skippedTranchesCount})
                  </span>
                )}
              </div>
            </div>

            {/* Wartość umowy */}
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 p-3 space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-bold text-slate-900 dark:text-white">
                  Wartość umowy (umowa bazowa)
                </span>
                <span className="text-xs font-bold text-slate-900 dark:text-white tabular-nums">
                  {formatPln(baseContractAmount)}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-600 dark:text-slate-400">
                <span>
                  Status:{' '}
                  <strong className="text-slate-800 dark:text-slate-200">
                    {isBasePaid ? 'Opłacona' : 'Nierozliczona'}
                  </strong>
                </span>
                <span>Termin płatności: Brak osobnego terminu</span>
                <span>
                  Zapłacono:{' '}
                  <strong className={isBasePaid ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-800 dark:text-slate-200'}>
                    {isBasePaid ? 'Tak' : 'Nie'}
                  </strong>
                </span>
              </div>
            </div>

            {/* Transze płatności */}
            <div className="space-y-2">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                Transze płatności ({tranches.length})
              </h4>
              {tranches.length === 0 ? (
                <p className="text-xs text-slate-600 dark:text-slate-400 py-2">
                  Brak zdefiniowanych transz płatności.
                </p>
              ) : (
                <ul className="space-y-2">
                  {tranches.map((t) => {
                    const amountGross = summary.isVatExempt
                      ? t.amountNet || 0
                      : t.amountGross !== undefined
                        ? t.amountGross
                        : calcGrossFromNet(t.amountNet || 0, vatRate);
                    const displayAmount = summary.isVatExempt
                      ? t.amountNet || 0
                      : amountMode === 'gross'
                        ? amountGross
                        : t.amountNet || 0;
                    const linkedMs = t.milestoneId ? milestonesById.get(t.milestoneId) : undefined;
                    const effectiveDueDate =
                      t.dueDate?.trim() || linkedMs?.plannedAcceptanceDate?.trim() || '';
                    const overdue = isPaymentOverdue(effectiveDueDate, t.isPaid, todayIso, t.isSkipped);
                    const isPaymentHighlighted =
                      highlightedPaymentTarget?.projectId === project.id &&
                      highlightedPaymentTarget?.sourceType === 'tranza' &&
                      highlightedPaymentTarget?.paymentId === t.id;
                    return (
                      <li
                        key={t.id}
                        id={`economy-tranche-${t.id}`}
                        data-testid={`economy-detail-tranche-${t.id}`}
                        data-selected-payment={isPaymentHighlighted ? 'true' : undefined}
                        tabIndex={-1}
                        className={`rounded-lg border p-3 space-y-2 focus:outline-none motion-safe:transition-colors motion-reduce:transition-none ${
                          isPaymentHighlighted
                            ? 'border-sky-600 dark:border-sky-400 ring-2 ring-sky-600 dark:ring-sky-400 bg-sky-50/70 dark:bg-sky-950/40'
                            : t.isSkipped
                              ? 'border-slate-200 dark:border-slate-700 bg-slate-100/80 dark:bg-slate-800/70'
                              : 'border-slate-200 dark:border-slate-800'
                        }`}
                      >
                        {isPaymentHighlighted && (
                          <span className="sr-only">Wybrana płatność</span>
                        )}
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span
                                className={`text-xs font-bold ${
                                  t.isSkipped
                                    ? 'line-through text-slate-600 dark:text-slate-400'
                                    : 'text-slate-900 dark:text-white'
                                }`}
                              >
                                {t.title}
                              </span>
                              {t.isSkipped && (
                                <span className="px-1.5 py-0.5 rounded bg-slate-200 dark:bg-slate-700 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-600 text-[10px] font-bold">
                                  Pominięta
                                </span>
                              )}
                              {linkedMs && (
                                <span className="inline-block px-1.5 py-0.5 rounded bg-sky-100 dark:bg-sky-950/60 text-sky-800 dark:text-sky-200 text-[10px] font-semibold">
                                  Odbiór: {linkedMs.name}
                                </span>
                              )}
                            </div>
                            {t.isSkipped && (t.skipReason || t.skippedAt) && (
                              <div className="mt-1 text-[11px] text-slate-700 dark:text-slate-300">
                                {t.skipReason ? `Powód: ${t.skipReason}` : 'Transza pominięta'}
                                {t.skippedAt
                                  ? ` · ${new Date(t.skippedAt).toLocaleDateString('pl-PL')}`
                                  : ''}
                              </div>
                            )}
                            <div className="flex flex-wrap items-center gap-2 mt-1 text-[11px] text-slate-600 dark:text-slate-400">
                              <span>
                                Status:{' '}
                                <strong className="text-slate-800 dark:text-slate-200">
                                  {t.isSkipped
                                    ? 'Pominięta'
                                    : t.isPaid
                                      ? 'Zapłacona'
                                      : overdue
                                        ? 'Po terminie'
                                        : 'Planowana'}
                                </strong>
                              </span>
                              <span>
                                Termin płatności:{' '}
                                <strong className="font-mono text-slate-800 dark:text-slate-200">
                                  {effectiveDueDate || 'Brak'}
                                </strong>
                                {!t.dueDate && linkedMs?.plannedAcceptanceDate ? ' (wg odbioru)' : ''}
                              </span>
                              {!t.isSkipped && (
                                <span>
                                  Zapłacono:{' '}
                                  <strong className={t.isPaid ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-800 dark:text-slate-200'}>
                                    {t.isPaid ? `Tak${t.paidAt ? ` (${t.paidAt})` : ''}` : 'Nie'}
                                  </strong>
                                </span>
                              )}
                              {overdue && (
                                <span className="px-1.5 py-0.5 rounded bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 font-semibold">
                                  Po terminie
                                </span>
                              )}
                            </div>
                          </div>
                          <span
                            className={`text-xs font-bold tabular-nums shrink-0 ${
                              t.isSkipped
                                ? 'line-through text-slate-600 dark:text-slate-400'
                                : 'text-slate-900 dark:text-white'
                            }`}
                          >
                            {formatPln(displayAmount)}
                          </span>
                        </div>
                        {!t.isSkipped && (
                          <div className="flex flex-wrap items-center gap-2">
                            {renderScheduleAction(
                              project,
                              canEdit,
                              'tranche',
                              t.id,
                              t.title,
                              t.amountNet || 0,
                              amountGross,
                              effectiveDueDate || undefined,
                              'wpływ',
                              Boolean(t.isPaid),
                              t.scheduledTaskId
                            )}
                            {canEdit && !t.isPaid && (
                              <button
                                type="button"
                                disabled={busyItemKey === `${project.id}:paid:tranche:${t.id}`}
                                onClick={() => handleMarkItemPaid(project, 'tranche', t.id)}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-semibold bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white transition-colors"
                              >
                                <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                                <span>Oznacz jako zapłacone</span>
                              </button>
                            )}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            {/* Wybrane wyceny przychodowe */}
            <div className="space-y-2">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                Wybrane wyceny przychodowe ({selectedRevenueQuotes.length})
              </h4>
              {selectedRevenueQuotes.length === 0 ? (
                <p className="text-xs text-slate-600 dark:text-slate-400 py-2">
                  Brak wybranych wycen przychodowych.
                </p>
              ) : (
                <ul className="space-y-2">
                  {selectedRevenueQuotes.map((q) => {
                    const amountGross = summary.isVatExempt
                      ? q.totalNet || 0
                      : q.totalGross !== undefined
                        ? q.totalGross
                        : calcGrossFromNet(q.totalNet || 0, q.vatRate ?? vatRate);
                    const displayAmount = summary.isVatExempt
                      ? q.totalNet || 0
                      : amountMode === 'gross'
                        ? amountGross
                        : q.totalNet || 0;
                    const overdue = isPaymentOverdue(q.dueDate, q.isPaid, todayIso);
                    const isPaymentHighlighted =
                      highlightedPaymentTarget?.projectId === project.id &&
                      highlightedPaymentTarget?.sourceType === 'wycena' &&
                      highlightedPaymentTarget?.paymentId === q.id;
                    return (
                      <li
                        key={q.id}
                        id={`economy-quote-${q.id}`}
                        data-testid={`economy-detail-quote-${q.id}`}
                        data-selected-payment={isPaymentHighlighted ? 'true' : undefined}
                        tabIndex={-1}
                        className={`rounded-lg border p-3 space-y-2 focus:outline-none motion-safe:transition-colors motion-reduce:transition-none ${
                          isPaymentHighlighted
                            ? 'border-sky-600 dark:border-sky-400 ring-2 ring-sky-600 dark:ring-sky-400 bg-sky-50/70 dark:bg-sky-950/40'
                            : 'border-slate-200 dark:border-slate-800'
                        }`}
                      >
                        {isPaymentHighlighted && (
                          <span className="sr-only">Wybrana płatność</span>
                        )}
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0">
                            <span className="text-xs font-bold text-slate-900 dark:text-white">
                              {q.title}
                            </span>
                            <div className="flex flex-wrap items-center gap-2 mt-1 text-[11px] text-slate-600 dark:text-slate-400">
                              <span>
                                Status:{' '}
                                <strong className="text-slate-800 dark:text-slate-200">
                                  {QUOTATION_STATUS_LABELS[q.status] || q.status}
                                </strong>
                              </span>
                              <span>
                                Termin płatności:{' '}
                                <strong className="font-mono text-slate-800 dark:text-slate-200">
                                  {q.dueDate || 'Brak'}
                                </strong>
                              </span>
                              <span>
                                Zapłacono:{' '}
                                <strong className={q.isPaid ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-800 dark:text-slate-200'}>
                                  {q.isPaid ? `Tak${q.paidAt ? ` (${q.paidAt})` : ''}` : 'Nie'}
                                </strong>
                              </span>
                              {overdue && (
                                <span className="px-1.5 py-0.5 rounded bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 font-semibold">
                                  Po terminie
                                </span>
                              )}
                            </div>
                          </div>
                          <span className="text-xs font-bold text-slate-900 dark:text-white tabular-nums shrink-0">
                            {formatPln(displayAmount)}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {renderScheduleAction(
                            project,
                            canEdit,
                            'quotation',
                            q.id,
                            q.title,
                            q.totalNet || 0,
                            amountGross,
                            q.dueDate,
                            'wpływ',
                            Boolean(q.isPaid),
                            q.scheduledTaskId
                          )}
                          {canEdit && !q.isPaid && (
                            <button
                              type="button"
                              disabled={busyItemKey === `${project.id}:paid:quotation:${q.id}`}
                              onClick={() => handleMarkItemPaid(project, 'quotation', q.id)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-semibold bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white transition-colors"
                            >
                              <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                              <span>Oznacz jako zapłacone</span>
                            </button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>

          {/* KOSZTY */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-xs space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2.5">
              <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <TrendingDown className="w-4 h-4 text-rose-700 dark:text-rose-400" aria-hidden="true" />
                <span>Koszty</span>
              </h3>
              <span className="text-xs font-bold text-slate-800 dark:text-slate-200 tabular-nums">
                Razem: {formatPln(valCosts)}
              </span>
            </div>

            {/* Pozycje kosztów */}
            <div className="space-y-2">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                Pozycje kosztów ({costs.length})
              </h4>
              {costs.length === 0 ? (
                <p className="text-xs text-slate-600 dark:text-slate-400 py-2">
                  Brak zarejestrowanych pozycji kosztów.
                </p>
              ) : (
                <ul className="space-y-2">
                  {costs.map((c) => {
                    const amountGross =
                      c.amountGross !== undefined
                        ? c.amountGross
                        : calcGrossFromNet(c.amountNet || 0, c.vatRate ?? vatRate);
                    const displayAmount = summary.isVatExempt
                      ? amountGross
                      : amountMode === 'gross'
                        ? amountGross
                        : c.amountNet || 0;
                    const paid = Boolean(c.isPaid || c.status === 'paid');
                    const statusLabel = paid
                      ? 'Zapłacony'
                      : c.status === 'incurred'
                        ? 'Poniesiony'
                        : 'Planowany';
                    const overdue = isPaymentOverdue(c.dueDate, paid, todayIso);
                    const isPaymentHighlighted =
                      highlightedPaymentTarget?.projectId === project.id &&
                      (highlightedPaymentTarget?.sourceType === 'koszt' ||
                        highlightedPaymentTarget?.sourceType === 'zamowienie') &&
                      highlightedPaymentTarget?.paymentId === c.id;
                    const isHighlighted = highlightedCostId === c.id || isPaymentHighlighted;
                    return (
                      <li
                        key={c.id}
                        id={`economy-cost-${c.id}`}
                        data-testid={`economy-detail-cost-${c.id}`}
                        data-selected-payment={isPaymentHighlighted ? 'true' : undefined}
                        tabIndex={-1}
                        className={`rounded-lg border p-3 space-y-2 focus:outline-none motion-safe:transition-colors motion-reduce:transition-none ${
                          isPaymentHighlighted
                            ? 'border-sky-600 dark:border-sky-400 ring-2 ring-sky-600 dark:ring-sky-400 bg-sky-50/70 dark:bg-sky-950/40'
                            : isHighlighted
                              ? 'border-sky-600 bg-sky-50/70 dark:bg-sky-950/40'
                              : 'border-slate-200 dark:border-slate-800'
                        }`}
                      >
                        {isPaymentHighlighted && (
                          <span className="sr-only">Wybrana płatność</span>
                        )}
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0">
                            <span className="text-xs font-bold text-slate-900 dark:text-white">
                              {c.title}
                            </span>
                            <div className="flex flex-wrap items-center gap-2 mt-1 text-[11px] text-slate-600 dark:text-slate-400">
                              <span>
                                Kategoria: {COST_CATEGORY_LABELS[c.category] || c.category}
                              </span>
                              {(() => {
                                const typeTxt = resolveItemTypeLabel(c.typeId, c.subtypeId);
                                return typeTxt ? <span>Rodzaj: {typeTxt}</span> : null;
                              })()}
                              {(() => {
                                const resolvedContractorName =
                                  c.contractorName ||
                                  (c.contractorId
                                    ? contractors.find((ct) => ct.id === c.contractorId)?.name
                                    : undefined) ||
                                  '';
                                if (!resolvedContractorName) return null;
                                if (
                                  c.contractorId &&
                                  onOpenContractor &&
                                  canViewContractorsModule(currentUser)
                                ) {
                                  return (
                                    <button
                                      type="button"
                                      onClick={() => onOpenContractor(c.contractorId!)}
                                      className="inline-flex items-center gap-1 text-sky-700 dark:text-sky-300 hover:underline font-medium"
                                      title="Otwórz kartę kontrahenta"
                                    >
                                      <span>Wykonawca: {resolvedContractorName}</span>
                                      <ExternalLink className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
                                    </button>
                                  );
                                }
                                return <span>Wykonawca: {resolvedContractorName}</span>;
                              })()}
                              {c.orderStatus && (
                                <span className="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950/60 text-indigo-800 dark:text-indigo-200 border border-indigo-200 dark:border-indigo-800 font-medium">
                                  Zlecenie: {CONTRACTOR_ORDER_STATUS_LABELS[c.orderStatus] || c.orderStatus}
                                </span>
                              )}
                              <span
                                className={`px-1.5 py-0.5 rounded font-semibold ${
                                  paid
                                    ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-200'
                                    : c.status === 'incurred'
                                      ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200'
                                      : 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200'
                                }`}
                              >
                                {statusLabel}
                              </span>
                              <span>
                                Termin płatności:{' '}
                                <strong className="font-mono text-slate-800 dark:text-slate-200">
                                  {c.dueDate || 'Brak'}
                                </strong>
                              </span>
                              {c.deliveryDueDate && (() => {
                                const delEval = evaluateProjectDeadline(c.deliveryDueDate, projectDeadline, {
                                  isClosed: c.orderStatus === 'delivered' || c.orderStatus === 'accepted',
                                  timezone: appTimezone,
                                });
                                return (
                                  <span
                                    className={
                                      delEval.isRed
                                        ? 'text-rose-700 dark:text-rose-300 font-semibold'
                                        : 'text-slate-600 dark:text-slate-300'
                                    }
                                  >
                                    Wykonanie:{' '}
                                    <strong className="font-mono">{c.deliveryDueDate}</strong>
                                    {delEval.showCounter && delEval.text ? ` (${delEval.text})` : ''}
                                  </span>
                                );
                              })()}
                              {overdue && (
                                <span className="px-1.5 py-0.5 rounded bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 font-semibold">
                                  Po terminie
                                </span>
                              )}
                            </div>
                          </div>
                          <span className="text-xs font-bold text-slate-900 dark:text-white tabular-nums shrink-0">
                            {formatPln(displayAmount)}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {renderScheduleAction(
                            project,
                            canEdit,
                            'cost',
                            c.id,
                            c.title,
                            c.amountNet || 0,
                            amountGross,
                            c.dueDate,
                            'wydatek',
                            paid,
                            c.scheduledTaskId
                          )}
                          {canEdit && !paid && (
                            <button
                              type="button"
                              disabled={busyItemKey === `${project.id}:paid:cost:${c.id}`}
                              onClick={() => handleMarkItemPaid(project, 'cost', c.id)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-semibold bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white transition-colors"
                            >
                              <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                              <span>Oznacz jako zapłacone</span>
                            </button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            {/* Wyceny kosztowe */}
            <div className="space-y-2">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                Wyceny kosztowe ({selectedCostQuotes.length})
              </h4>
              {selectedCostQuotes.length === 0 ? (
                <p className="text-xs text-slate-600 dark:text-slate-400 py-2">
                  Brak wycen kosztowych.
                </p>
              ) : (
                <ul className="space-y-2">
                  {selectedCostQuotes.map((q) => {
                    const linkedCost = q.linkedCostId ? costsById.get(q.linkedCostId) : undefined;
                    const amountGross =
                      q.totalGross !== undefined
                        ? q.totalGross
                        : calcGrossFromNet(q.totalNet || 0, q.vatRate ?? vatRate);
                    const displayAmount = summary.isVatExempt
                      ? amountGross
                      : amountMode === 'gross'
                        ? amountGross
                        : q.totalNet || 0;
                    const overdue = isPaymentOverdue(q.dueDate, q.isPaid, todayIso);
                    const isPaymentHighlighted =
                      highlightedPaymentTarget?.projectId === project.id &&
                      highlightedPaymentTarget?.sourceType === 'wycena' &&
                      highlightedPaymentTarget?.paymentId === q.id;
                    return (
                      <li
                        key={q.id}
                        id={`economy-quote-${q.id}`}
                        data-testid={`economy-detail-quote-${q.id}`}
                        data-selected-payment={isPaymentHighlighted ? 'true' : undefined}
                        tabIndex={-1}
                        className={`rounded-lg border p-3 space-y-2 focus:outline-none motion-safe:transition-colors motion-reduce:transition-none ${
                          isPaymentHighlighted
                            ? 'border-sky-600 dark:border-sky-400 ring-2 ring-sky-600 dark:ring-sky-400 bg-sky-50/70 dark:bg-sky-950/40'
                            : 'border-slate-200 dark:border-slate-800'
                        }`}
                      >
                        {isPaymentHighlighted && (
                          <span className="sr-only">Wybrana płatność</span>
                        )}
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-xs font-bold text-slate-900 dark:text-white">
                                {q.title}
                              </span>
                              {(q.isChosenOffer || q.linkedCostId) && (
                                <span className="px-1.5 py-0.5 rounded text-[11px] font-semibold bg-indigo-100 dark:bg-indigo-950/60 text-indigo-800 dark:text-indigo-200 border border-indigo-200 dark:border-indigo-800">
                                  Wybrana oferta
                                </span>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-2 mt-1 text-[11px] text-slate-600 dark:text-slate-400">
                              {q.companyName && <span>Oferent: {q.companyName}</span>}
                              <span>
                                Termin płatności:{' '}
                                <strong className="font-mono text-slate-800 dark:text-slate-200">
                                  {q.dueDate || 'Brak'}
                                </strong>
                              </span>
                              {overdue && !q.linkedCostId && (
                                <span className="px-1.5 py-0.5 rounded bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 font-semibold">
                                  Po terminie
                                </span>
                              )}
                            </div>
                          </div>
                          <span className="text-xs font-bold text-slate-900 dark:text-white tabular-nums shrink-0">
                            {formatPln(displayAmount)}
                          </span>
                        </div>

                        {q.linkedCostId ? (
                          <div className="flex flex-wrap items-center gap-2 text-[11px]">
                            <button
                              type="button"
                              onClick={() => {
                                setHighlightedCostId(q.linkedCostId!);
                                const el = document.getElementById(`economy-cost-${q.linkedCostId}`);
                                el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                              }}
                              className="inline-flex items-center gap-1 text-sky-700 dark:text-sky-400 hover:underline font-semibold"
                            >
                              <Link2 className="w-3 h-3" aria-hidden="true" />
                              <span>
                                Powiązany koszt: {linkedCost ? linkedCost.title : q.linkedCostId}
                              </span>
                            </button>
                          </div>
                        ) : (
                          <div className="flex flex-wrap items-center gap-2">
                            {renderScheduleAction(
                              project,
                              canEdit,
                              'quotation',
                              q.id,
                              q.title,
                              q.totalNet || 0,
                              amountGross,
                              q.dueDate,
                              'wydatek',
                              Boolean(q.isPaid),
                              q.scheduledTaskId
                            )}
                            {canEdit && !q.isPaid && (
                              <button
                                type="button"
                                disabled={busyItemKey === `${project.id}:paid:quotation:${q.id}`}
                                onClick={() => handleMarkItemPaid(project, 'quotation', q.id)}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-semibold bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white transition-colors"
                              >
                                <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                                <span>Oznacz jako zapłacone</span>
                              </button>
                            )}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        </div>
        </ViewShell>

        {/* Modale współdzielone */}
        {renderModals()}
      </section>
    );
  }

  function renderModals() {
    return (
      <>
        {/* Modal masowego dodawania nadchodzących płatności */}
        {bulkModalItems && (
          <div
            className="fixed inset-0 z-60 bg-black/60 backdrop-blur-2xs flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${uidPrefix}-bulk-title`}
            {...bulkBackdropProps}
          >
            <div
              ref={bulkModalRef}
              className={`bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 max-w-2xl w-full shadow-2xl space-y-4 max-h-[85vh] flex flex-col ${bulkFlashClassName}`}
            >
              <div className="flex items-center justify-between gap-3">
                <h3
                  id={`${uidPrefix}-bulk-title`}
                  className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2"
                >
                  <CalendarPlus className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                  <span>Dodaj wszystkie nadchodzące płatności do harmonogramu</span>
                </h3>
                <button
                  type="button"
                  disabled={isBulkSaving}
                  onClick={() => setBulkModalItems(null)}
                  aria-label="Zamknij okno masowego dodawania płatności"
                  className="p-1 rounded text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>

              <p className="text-xs text-slate-600 dark:text-slate-300">
                Poniżej znajduje się lista nieopłaconych płatności z nadchodzącym terminem, które nie są jeszcze powiązane z zadaniem w harmonogramie.
              </p>

              <ScrollRegion
                label="Lista płatności do dodania do harmonogramu"
                className="overflow-y-auto border border-slate-200 dark:border-slate-800 rounded-lg divide-y divide-slate-200 dark:divide-slate-800"
              >
                {bulkModalItems.map((item) => {
                  const key = `${item.projectId}:${item.kind}:${item.itemId}`;
                  const checked = bulkSelectedKeys.has(key);
                  const displayAmount =
                    amountMode === 'gross' ? item.amountGross : item.amountNet;
                  return (
                    <label
                      key={key}
                      className="flex items-center justify-between gap-3 px-3 py-2.5 text-xs cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50"
                    >
                      <span className="flex items-center gap-2.5 min-w-0">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            setBulkSelectedKeys((prev) => {
                              const next = new Set(prev);
                              if (e.target.checked) next.add(key);
                              else next.delete(key);
                              return next;
                            });
                          }}
                          className="rounded border-slate-300 dark:border-slate-600"
                        />
                        <span className="min-w-0">
                          <strong className="text-slate-900 dark:text-white block truncate">
                            [{item.projectKey}] {item.title}
                          </strong>
                          <span className="text-[11px] text-slate-600 dark:text-slate-400">
                            Termin: {item.dueDate} · Typ: {item.direction}
                          </span>
                        </span>
                      </span>
                      <span className="font-bold text-slate-900 dark:text-white tabular-nums shrink-0">
                        {formatPln(displayAmount)}
                      </span>
                    </label>
                  );
                })}
              </ScrollRegion>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  ref={bulkCancelRef}
                  type="button"
                  disabled={isBulkSaving}
                  onClick={() => setBulkModalItems(null)}
                  className="px-3 py-1.5 rounded text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  Anuluj
                </button>
                <button
                  type="button"
                  disabled={isBulkSaving || bulkSelectedKeys.size === 0}
                  onClick={handleConfirmBulkSchedule}
                  className="px-4 py-1.5 rounded bg-sky-700 hover:bg-sky-800 disabled:opacity-60 text-white text-xs font-semibold shadow-2xs"
                >
                  {isBulkSaving
                    ? 'Dodawanie...'
                    : `Potwierdź i dodaj (${bulkSelectedKeys.size})`}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Modal propozycji zamknięcia powiązanego zadania po zapłacie */}
        {closeTaskPromptTasks && closeTaskPromptTasks.length > 0 && (
          <div
            className="fixed inset-0 z-60 bg-black/60 backdrop-blur-2xs flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${uidPrefix}-close-task-title`}
            {...closeTaskBackdropProps}
          >
            <div
              ref={closeTaskModalRef}
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 max-w-md w-full shadow-2xl space-y-3"
            >
              <div className="flex items-center gap-2 text-emerald-700 dark:text-emerald-400">
                <CheckCircle2 className="w-5 h-5 shrink-0" aria-hidden="true" />
                <h3
                  id={`${uidPrefix}-close-task-title`}
                  className="text-sm font-bold text-slate-900 dark:text-white"
                >
                  Zamknąć powiązane zadanie w harmonogramie?
                </h3>
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                Pozycja została oznaczona jako zapłacona. Czy ustawić status powiązanego zadania na{' '}
                <strong>Zakończone (done)</strong>?
              </p>
              <ul className="text-xs bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg p-2.5 space-y-1">
                {closeTaskPromptTasks.map((t) => (
                  <li key={t.id} className="font-medium text-slate-900 dark:text-white">
                    [{t.code}] {t.title}
                  </li>
                ))}
              </ul>
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setCloseTaskPromptTasks(null)}
                  className="px-3 py-1.5 rounded text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  Zostaw otwarte
                </button>
                <button
                  type="button"
                  onClick={handleConfirmCloseLinkedTasks}
                  className="px-3.5 py-1.5 rounded bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold shadow-2xs"
                >
                  Tak, zamknij zadanie
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Modal edycji finansów (ProjectFinancialsModal) */}
        {financialsModalState && financialsModalProject && (
          <Suspense fallback={null}>
            <ProjectFinancialsModal
              isOpen={true}
              onClose={() => setFinancialsModalState(null)}
              project={financialsModalProject}
              companies={companies}
              clients={clients}
              onClientCreated={onClientCreated}
              contractors={contractors}
              onContractorCreated={onContractorCreated}
              tasks={tasks}
              currentUser={currentUser}
              isAdmin={currentUser.role === 'admin'}
              initialTab={financialsModalState.initialTab}
              onSaveFinancePatch={onUpdateProjectFinance}
              onRefreshProject={(fresh) => {
                onApplyFreshProject?.(fresh);
              }}
              onTaskCreated={onTaskCreatedFromEconomy}
              onOpenTask={onOpenTask}
              onSaveProject={async (updated) => {
                if (!onUpdateProject) {
                  setFinancialsModalState(null);
                  return { ok: true };
                }
                const res = await onUpdateProject(updated);
                if (!res || res.ok) {
                  setFinancialsModalState(null);
                }
                return res;
              }}
              onItemsMarkedPaid={handlePromptCloseTasksFromModal}
            />
          </Suspense>
        )}

        {/* Modal szczegółów kafli „Oczekiwane wpływy”, „Oczekiwane wydatki”, „Przewidywane płatności” (P163) */}
        <ExpectedPaymentsBreakdownModal
          breakdown={expectedPaymentsBreakdown}
          onClose={() => setExpectedModalKind(null)}
          onSelectItem={handleOpenExpectedPaymentItem}
        />

        {/* Modal pozycji składających się na wiersz limitu przychodu VAT (P139/P146) */}
        <VatLimitBreakdownModal
          row={selectedVatLimitDetailRow}
          company={
            selectedVatLimitDetailRow
              ? companiesById.get(selectedVatLimitDetailRow.companyId)
              : undefined
          }
          visibleProjectIds={visibleProjectIds}
          onClose={() => setSelectedVatLimitDetailKey(null)}
          onSelectProject={(projectId) => {
            setSelectedVatLimitDetailKey(null);
            setSelectedDetailProjectId(projectId);
          }}
          onSelectTender={
            onOpenTender
              ? async (tenderId) => {
                  const res = await fetch(`/api/tenders/${encodeURIComponent(tenderId)}`, {
                    credentials: 'same-origin',
                  });
                  if (!res.ok) {
                    return false;
                  }
                  const data = await res.json().catch(() => null);
                  if (!data?.tender) {
                    return false;
                  }
                  onOpenTender(tenderId);
                  return true;
                }
              : undefined
          }
        />
      </>
    );
  }

  const visibleStart = sortedRows.length === 0 ? 0 : (safePage - 1) * PAGE_SIZE + 1;
  const visibleEnd = Math.min(sortedRows.length, safePage * PAGE_SIZE);

  const activeEconomyFiltersCount =
    (companyFilter !== 'all' ? 1 : 0) +
    (yearFilter !== 'all' ? 1 : 0) +
    (statusFilter !== 'all' ? 1 : 0) +
    (typeFilter !== 'all' ? 1 : 0) +
    (clientFilter ? 1 : 0) +
    (searchQuery.trim() ? 1 : 0) +
    (showArchived ? 1 : 0);

  return (
    <section aria-labelledby={`${uidPrefix}-heading`} className="flex-1 min-h-0 flex flex-col">
      <ViewShell
        label="Tabela zestawienia ekonomicznego projektów"
        activeFiltersCount={activeEconomyFiltersCount}
        contentClassName="space-y-4"
        header={
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 sm:p-4 shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2
                  id={`${uidPrefix}-heading`}
                  className="text-base sm:text-lg font-bold text-slate-900 dark:text-white flex items-center gap-2"
                >
                  <Wallet className="w-5 h-5 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                  <span>Ekonomia i finanse firm</span>
                </h2>
                <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5 hidden sm:block">
                  Zestawienie przychodów, kosztów, bilansu oraz nadchodzących płatności w podziale na firmy.
                  {(hasAnyExemptRows || selectedCompany?.vatPayer === false) && (
                    <span className="block text-[11px] text-amber-800 dark:text-amber-300 mt-0.5">
                      Przełącznik Netto/Brutto dotyczy wyłącznie projektów płatników VAT.
                    </span>
                  )}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {/* Przełącznik Netto / Brutto */}
                <div
                  role="group"
                  aria-label="Tryb wyświetlania kwot"
                  className="inline-flex items-center rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 p-0.5"
                >
                  <button
                    type="button"
                    aria-pressed={amountMode === 'net'}
                    onClick={() => handleChangeAmountMode('net')}
                    className={`px-3 py-1 rounded-md text-xs font-semibold transition-colors ${
                      amountMode === 'net'
                        ? 'bg-sky-700 text-white shadow-2xs'
                        : 'text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                    }`}
                  >
                    Netto
                  </button>
                  <button
                    type="button"
                    aria-pressed={amountMode === 'gross'}
                    onClick={() => handleChangeAmountMode('gross')}
                    className={`px-3 py-1 rounded-md text-xs font-semibold transition-colors ${
                      amountMode === 'gross'
                        ? 'bg-sky-700 text-white shadow-2xs'
                        : 'text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                    }`}
                  >
                    Brutto
                  </button>
                </div>

                {bulkAllCandidates.length > 0 && (
                  <button
                    type="button"
                    onClick={() => openBulkScheduleModal(filteredRows.map((r) => r.project))}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-900 dark:bg-slate-700 dark:hover:bg-slate-600 text-white transition-colors"
                  >
                    <CalendarPlus className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>
                      Dodaj wszystkie nadchodzące płatności do harmonogramu ({bulkAllCandidates.length})
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={handleExportCsv}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700 transition-colors"
                >
                  <Download className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Eksportuj CSV</span>
                </button>
              </div>
            </div>
            {paymentNotFoundMessage && (
              <div
                role="status"
                data-testid="economy-payment-not-found"
                className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/60 px-3.5 py-2.5 text-xs font-medium text-amber-900 dark:text-amber-100"
              >
                <span className="flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>{paymentNotFoundMessage}</span>
                </span>
                <button
                  type="button"
                  onClick={() => setPaymentNotFoundMessage(null)}
                  aria-label="Zamknij komunikat"
                  className="p-1 rounded hover:bg-amber-100 dark:hover:bg-amber-900/60 text-amber-900 dark:text-amber-100 focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>
            )}
          </div>
        }
        filters={
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 shadow-xs space-y-3">
            {/* Przełącznik firm (zakładki) */}
            <div
              role="tablist"
              aria-label="Podział projektów według firmy"
              className="flex flex-wrap items-center gap-1.5 border-b border-slate-200 dark:border-slate-800 pb-2.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={companyFilter === 'all'}
                onClick={() => setCompanyFilter('all')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                  companyFilter === 'all'
                    ? 'bg-sky-700 text-white shadow-2xs'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                }`}
              >
                <Building2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Wszystkie</span>
              </button>

              {activeCompanies.map((comp) => (
                <button
                  key={comp.id}
                  type="button"
                  role="tab"
                  aria-selected={companyFilter === comp.id}
                  onClick={() => setCompanyFilter(comp.id)}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                    companyFilter === comp.id
                      ? 'bg-sky-700 text-white shadow-2xs'
                      : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                  }`}
                >
                  <span>
                    {comp.letter} - {comp.name}
                  </span>
                  {comp.vatPayer === false && (
                    <span
                      className={`px-1.5 py-0.2 rounded text-[10px] font-semibold ${
                        companyFilter === comp.id
                          ? 'bg-amber-400/25 text-amber-100 border border-amber-200/40'
                          : 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800'
                      }`}
                    >
                      Zwolniona z VAT
                    </span>
                  )}
                </button>
              ))}

              <button
                type="button"
                role="tab"
                aria-selected={companyFilter === 'none'}
                onClick={() => setCompanyFilter('none')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                  companyFilter === 'none'
                    ? 'bg-sky-700 text-white shadow-2xs'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                }`}
              >
                <span>Bez firmy</span>
              </button>
            </div>

            {/* Filtry: rok, status, archiwum, szukaj */}
            <div className="flex flex-wrap items-end gap-3 text-xs">
              <div className="flex flex-col gap-1">
                <label
                  htmlFor={`${uidPrefix}-filter-year`}
                  className="text-[11px] font-semibold text-slate-700 dark:text-slate-300"
                >
                  Rok
                </label>
                <select
                  id={`${uidPrefix}-filter-year`}
                  value={yearFilter === 'all' ? 'all' : String(yearFilter)}
                  onChange={(e) =>
                    setYearFilter(e.target.value === 'all' ? 'all' : Number(e.target.value))
                  }
                  className="bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                >
                  <option value="all">Wszystkie lata</option>
                  {availableYears.map((yr) => (
                    <option key={yr} value={String(yr)}>
                      {yr}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex flex-col gap-1">
                <label
                  htmlFor={`${uidPrefix}-filter-status`}
                  className="text-[11px] font-semibold text-slate-700 dark:text-slate-300"
                >
                  Status projektu
                </label>
                <select
                  id={`${uidPrefix}-filter-status`}
                  value={statusFilter}
                  onChange={(e) =>
                    setStatusFilter((e.target.value as Project['status'] | 'all') || 'all')
                  }
                  className="bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                >
                  <option value="all">Wszystkie statusy</option>
                  {orderedProjectStatuses.map((st) => (
                    <option key={st.id} value={st.id}>
                      {st.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex flex-col gap-1">
                <label
                  htmlFor={`${uidPrefix}-filter-type`}
                  className="text-[11px] font-semibold text-slate-700 dark:text-slate-300"
                >
                  Rodzaj projektu
                </label>
                <select
                  id={`${uidPrefix}-filter-type`}
                  value={typeFilter}
                  onChange={(e) => setTypeFilter(e.target.value || 'all')}
                  className="bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                >
                  <option value="all">Wszystkie rodzaje</option>
                  {normalizedProjectTypes.map((pt) => (
                    <option key={pt.id} value={pt.id}>
                      {pt.label}
                    </option>
                  ))}
                  <option value="__unassigned">Bez rodzaju</option>
                </select>
              </div>

              {clients.length > 0 && (
                <div className="min-w-[210px] max-w-[260px]">
                  <ClientCombobox
                    id={`${uidPrefix}-filter-client`}
                    label="Zamawiający"
                    clients={clients}
                    value={clientFilter}
                    kindFilter="all"
                    activeOnly={false}
                    allowClear
                    allLabel="Wszyscy zamawiający"
                    placeholder="Wszyscy zamawiający..."
                    compact
                    onChange={(cid) => setClientFilter(cid)}
                  />
                </div>
              )}

              <div className="flex flex-col gap-1 flex-1 min-w-[200px]">
                <label
                  htmlFor={`${uidPrefix}-filter-search`}
                  className="text-[11px] font-semibold text-slate-700 dark:text-slate-300"
                >
                  Szukaj (numer lub nazwa)
                </label>
                <div className="relative">
                  <Search
                    className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2"
                    aria-hidden="true"
                  />
                  <input
                    id={`${uidPrefix}-filter-search`}
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Np. 2026-1_A lub Hala..."
                    className="w-full bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg pl-8 pr-3 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>

              <label className="inline-flex items-center gap-2 py-1.5 px-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 text-xs font-medium text-slate-800 dark:text-slate-200 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={showArchived}
                  onChange={(e) => setShowArchived(e.target.checked)}
                  className="rounded border-slate-300 dark:border-slate-600"
                />
                <span>Pokaż zarchiwizowane</span>
              </label>
            </div>
          </div>
        }
        footer={
          sortedRows.length > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs text-slate-700 dark:text-slate-300">
              <span>
                Wyświetlanie <strong>{visibleStart}–{visibleEnd}</strong> z{' '}
                <strong>{sortedRows.length}</strong> projektów (po {PAGE_SIZE} na stronę)
              </span>

              {totalPages > 1 && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={safePage <= 1}
                    onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 font-semibold"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Poprzednia</span>
                  </button>
                  <span className="font-mono font-semibold">
                    Strona {safePage} / {totalPages}
                  </span>
                  <button
                    type="button"
                    disabled={safePage >= totalPages}
                    onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 font-semibold"
                  >
                    <span>Następna</span>
                    <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>
          ) : undefined
        }
      >
        {/* Tabela listy projektów */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xs">
          <table className="w-full text-left border-collapse text-xs">
            <caption className="sr-only">
              Zestawienie ekonomiczne projektów ({amountMode === 'gross' ? 'kwoty brutto' : 'kwoty netto'}), wiersze: {filteredRows.length}
            </caption>
            <thead className="sticky top-0 z-10 bg-slate-100 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200">
              <tr>
                <th scope="col" aria-sort={getAriaSort('key')} className="px-3 py-2.5 whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => handleSort('key')}
                    className="inline-flex items-center gap-1 font-bold hover:text-sky-700 dark:hover:text-sky-400"
                  >
                    <span>Numer</span>
                    <ArrowUpDown className="w-3 h-3" aria-hidden="true" />
                  </button>
                </th>
                <th scope="col" aria-sort={getAriaSort('name')} className="px-3 py-2.5 whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => handleSort('name')}
                    className="inline-flex items-center gap-1 font-bold hover:text-sky-700 dark:hover:text-sky-400"
                  >
                    <span>Nazwa</span>
                    <ArrowUpDown className="w-3 h-3" aria-hidden="true" />
                  </button>
                </th>
                <th scope="col" aria-sort={getAriaSort('clientName')} className="px-3 py-2.5 whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => handleSort('clientName')}
                    className="inline-flex items-center gap-1 font-bold hover:text-sky-700 dark:hover:text-sky-400"
                  >
                    <span>Zamawiający</span>
                    <ArrowUpDown className="w-3 h-3" aria-hidden="true" />
                  </button>
                </th>
                <th scope="col" aria-sort={getAriaSort('type')} className="px-3 py-2.5 whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => handleSort('type')}
                    className="inline-flex items-center gap-1 font-bold hover:text-sky-700 dark:hover:text-sky-400"
                  >
                    <span>Rodzaj</span>
                    <ArrowUpDown className="w-3 h-3" aria-hidden="true" />
                  </button>
                </th>
                <th scope="col" aria-sort={getAriaSort('value')} className="px-3 py-2.5 whitespace-nowrap text-right">
                  <button
                    type="button"
                    onClick={() => handleSort('value')}
                    className="inline-flex items-center justify-end gap-1 font-bold hover:text-sky-700 dark:hover:text-sky-400 w-full"
                  >
                    <span>Wartość projektu</span>
                    <ArrowUpDown className="w-3 h-3" aria-hidden="true" />
                  </button>
                </th>
                <th scope="col" aria-sort={getAriaSort('costs')} className="px-3 py-2.5 whitespace-nowrap text-right">
                  <button
                    type="button"
                    onClick={() => handleSort('costs')}
                    className="inline-flex items-center justify-end gap-1 font-bold hover:text-sky-700 dark:hover:text-sky-400 w-full"
                  >
                    <span>Koszty</span>
                    <ArrowUpDown className="w-3 h-3" aria-hidden="true" />
                  </button>
                </th>
                <th scope="col" aria-sort={getAriaSort('balance')} className="px-3 py-2.5 whitespace-nowrap text-right">
                  <button
                    type="button"
                    onClick={() => handleSort('balance')}
                    className="inline-flex items-center justify-end gap-1 font-bold hover:text-sky-700 dark:hover:text-sky-400 w-full"
                  >
                    <span>Bilans</span>
                    <ArrowUpDown className="w-3 h-3" aria-hidden="true" />
                  </button>
                </th>
                <th
                  scope="col"
                  aria-sort={getAriaSort('margin')}
                  title="Marża = bilans ÷ wartość projektu"
                  className="px-3 py-2.5 whitespace-nowrap text-right"
                >
                  <button
                    type="button"
                    onClick={() => handleSort('margin')}
                    className="inline-flex items-center justify-end gap-1 font-bold hover:text-sky-700 dark:hover:text-sky-400 w-full"
                  >
                    <span>
                      Marża
                      <span className="sr-only"> (= bilans ÷ wartość projektu)</span>
                    </span>
                    <ArrowUpDown className="w-3 h-3" aria-hidden="true" />
                  </button>
                </th>
                <th scope="col" aria-sort={getAriaSort('expectedBalance')} className="px-3 py-2.5 whitespace-nowrap text-right">
                  <button
                    type="button"
                    onClick={() => handleSort('expectedBalance')}
                    className="inline-flex items-center justify-end gap-1 font-bold hover:text-sky-700 dark:hover:text-sky-400 w-full"
                  >
                    <span>Przewidywane płatności</span>
                    <ArrowUpDown className="w-3 h-3" aria-hidden="true" />
                  </button>
                </th>
                <th scope="col" aria-sort={getAriaSort('nextPaymentDate')} className="px-3 py-2.5 whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => handleSort('nextPaymentDate')}
                    className="inline-flex items-center gap-1 font-bold hover:text-sky-700 dark:hover:text-sky-400"
                  >
                    <span>Najbliższy termin płatności</span>
                    <ArrowUpDown className="w-3 h-3" aria-hidden="true" />
                  </button>
                </th>
              </tr>
            </thead>

            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
              {paginatedRows.length === 0 ? (
                <tr>
                  <td colSpan={10} className="px-4 py-8 text-center text-xs text-slate-600 dark:text-slate-400">
                    {(() => {
                      const filterEmptyMsg = buildWorkspaceFilterEmptyMessage({
                        subject: 'projektów',
                        selectedProject,
                        companyFilter,
                        companies,
                      });
                      if (filterEmptyMsg) {
                        return (
                          <WorkspaceFilterEmptyState
                            message={filterEmptyMsg}
                            onResetFilters={() => {
                              setClientFilter('');
                              setYearFilter('all');
                              setStatusFilter('all');
                              setTypeFilter('all');
                              setSearchQuery('');
                              if (onResetWorkspaceFilters) onResetWorkspaceFilters();
                              else setCompanyFilter('all');
                            }}
                            compact
                          />
                        );
                      }
                      return 'Brak projektów spełniających wybrane kryteria filtrowania.';
                    })()}
                  </td>
                </tr>
              ) : (
                paginatedRows.map((row) => {
                  const val = amountMode === 'gross' ? row.valueGross : row.valueNet;
                  const cost = amountMode === 'gross' ? row.costsGross : row.costsNet;
                  const balance = amountMode === 'gross' ? row.balanceGross : row.balanceNet;
                  const expInflow =
                    amountMode === 'gross' ? row.expectedInflowGross : row.expectedInflowNet;
                  const expOutflow =
                    amountMode === 'gross' ? row.expectedOutflowGross : row.expectedOutflowNet;
                  const expBalance =
                    amountMode === 'gross' ? row.expectedBalanceGross : row.expectedBalanceNet;
                  const breakdownTitle = `wpływy: ${formatPln(expInflow)}, wydatki: ${formatPln(expOutflow)}`;

                  return (
                    <tr
                      key={row.project.id}
                      data-testid={`economy-project-row-${row.project.id}`}
                      onClick={(e) => {
                        const target = e.target as HTMLElement | null;
                        if (target && target.closest('button, a, input, select')) return;
                        setSelectedDetailProjectId(row.project.id);
                      }}
                      className="hover:bg-sky-50/50 dark:hover:bg-slate-800/60 cursor-pointer transition-colors"
                    >
                      <td className="px-3 py-2.5 font-mono whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          {row.company && (
                            <span
                              style={getCompanyBadgeColors(row.company, isDark ? 'dark' : 'light')}
                              title={row.company.name}
                              className="text-[11px] font-bold px-1.5 py-0.5 rounded border"
                            >
                              {row.company.letter}
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={() => setSelectedDetailProjectId(row.project.id)}
                            className="font-bold text-sky-800 dark:text-sky-300 hover:underline text-left"
                          >
                            {row.project.key}
                          </button>
                        </div>
                      </td>
                      <td className="px-3 py-2.5 min-w-[180px]">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <EconomyRowNameButton
                            project={row.project}
                            onSelect={() => setSelectedDetailProjectId(row.project.id)}
                          />
                          {row.isVatExempt && (
                            <span
                              title={row.company?.vatExemptionBasis || 'Firma zwolniona z VAT'}
                              className="text-[11px] px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800 font-semibold"
                            >
                              Zwolniona z VAT
                            </span>
                          )}
                          {row.summary.skippedTranchesCount > 0 && (
                            <span
                              title={`Pominięte transze (${row.summary.skippedTranchesCount})`}
                              className="text-[11px] px-1.5 py-0.5 rounded bg-slate-200 dark:bg-slate-700 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-600 font-semibold"
                            >
                              Pominięte
                            </span>
                          )}
                          {row.project.isArchived && (
                            <span className="text-[11px] px-1.5 py-0.5 rounded bg-purple-100 dark:bg-purple-950/60 text-purple-800 dark:text-purple-200 font-semibold">
                              Archiwum
                            </span>
                          )}
                        </div>
                        {row.project.status === 'waiting' ? (
                          <div className="text-[10px] font-medium mt-0.5 text-purple-800 dark:text-purple-300">
                            {formatWaitingProjectDeadlineText(row.project.durationDays)}
                          </div>
                        ) : (
                          row.project.dueDate &&
                          (() => {
                            const rowDeadline = evaluateProjectDeadline(row.project.dueDate, projectDeadline, {
                              isClosed: isProjectStatusClosed(row.project.status, projectStatuses),
                              isWaiting: false,
                              isArchived: row.project.isArchived,
                              todayIso,
                              timezone: appTimezone,
                            });
                            return (
                              <div
                                className={`text-[10px] font-mono mt-0.5 inline-flex items-center gap-1 ${
                                  rowDeadline.isRed
                                    ? 'text-rose-700 dark:text-rose-400 font-semibold'
                                    : 'text-slate-600 dark:text-slate-400'
                                }`}
                              >
                                {rowDeadline.isRed && (
                                  <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" />
                                )}
                                <span>Termin: {row.project.dueDate}</span>
                                {rowDeadline.showCounter && rowDeadline.text && (
                                  <span data-testid="project-deadline-counter" className="font-sans">
                                    ({rowDeadline.text})
                                  </span>
                                )}
                              </div>
                            );
                          })()
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-slate-700 dark:text-slate-300">
                        {row.clientNameDisplay}
                      </td>
                      <td className="px-3 py-2.5 text-slate-700 dark:text-slate-300">
                        <div className="font-medium text-slate-800 dark:text-slate-200">
                          {row.typeLabel}
                        </div>
                        {row.subtypeLabel && (
                          <div className="text-[10px] text-slate-600 dark:text-slate-400">
                            {row.subtypeLabel}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                        {row.hasProjectValue ? (
                          formatPln(val)
                        ) : (
                          <span className="text-slate-500 dark:text-slate-400 italic font-normal">
                            brak wartości
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                        <div>{formatPln(cost)}</div>
                        {row.isVatExempt && row.nominalCostsNet !== row.costsGross && (
                          <div className="text-[10px] text-slate-600 dark:text-slate-400">
                            brutto (netto: {formatPln(row.nominalCostsNet)})
                          </div>
                        )}
                      </td>
                      <td
                        className={`px-3 py-2.5 text-right tabular-nums font-bold whitespace-nowrap ${
                          balance >= 0
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-rose-700 dark:text-rose-400'
                        }`}
                      >
                        <span className="inline-flex items-center justify-end gap-1">
                          {balance >= 0 ? (
                            <TrendingUp className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                          ) : (
                            <TrendingDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                          )}
                          <span>{formatSignedPln(balance)}</span>
                        </span>
                      </td>
                      {(() => {
                        const rowMargin = getRowMargin(row, amountMode);
                        if (rowMargin === null) {
                          return (
                            <td className="px-3 py-2.5 text-right tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap">
                              <span aria-label="Brak marży: wartość projektu wynosi zero">—</span>
                            </td>
                          );
                        }
                        const isNegative = rowMargin < 0;
                        return (
                          <td
                            className={`px-3 py-2.5 text-right tabular-nums font-bold whitespace-nowrap ${
                              isNegative
                                ? 'text-rose-700 dark:text-rose-400'
                                : 'text-emerald-700 dark:text-emerald-400'
                            }`}
                          >
                            <span className="inline-flex items-center justify-end gap-1">
                              {isNegative ? (
                                <TrendingDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                              ) : (
                                <TrendingUp className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                              )}
                              <span>{formatMarginPercent(rowMargin)}</span>
                            </span>
                          </td>
                        );
                      })()}
                      <td
                        title={breakdownTitle}
                        className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap"
                      >
                        <div
                          className={`font-bold ${
                            expBalance >= 0
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : 'text-rose-700 dark:text-rose-400'
                          }`}
                        >
                          {formatSignedPln(expBalance)}
                        </div>
                        <div className="text-[11px] text-slate-600 dark:text-slate-400">
                          wpływy: {formatPln(expInflow)} · wydatki: {formatPln(expOutflow)}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap font-mono text-slate-800 dark:text-slate-200">
                        {row.nextPaymentDate ? (
                          <div className="flex items-center gap-1.5">
                            <span>{row.nextPaymentDate}</span>
                            {row.isNextPaymentOverdue && (
                              <span className="font-sans text-[11px] px-1.5 py-0.5 rounded bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 font-semibold">
                                Po terminie
                              </span>
                            )}
                          </div>
                        ) : (
                          <span>—</span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>

            {filteredRows.length > 0 && (
              <tfoot className="sticky bottom-0 z-10 bg-slate-100 dark:bg-slate-800 border-t-2 border-slate-300 dark:border-slate-700 font-bold text-slate-900 dark:text-white">
                <tr data-testid="economy-projects-total-row">
                  <th scope="row" colSpan={4} className="px-3 py-3 text-left">
                    Suma dla bieżącego filtra ({totals.count}{' '}
                    {totals.count === 1 ? 'projekt' : totals.count < 5 ? 'projekty' : 'projektów'})
                  </th>
                  <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">
                    {formatPln(amountMode === 'gross' ? totals.valueGross : totals.valueNet)}
                  </td>
                  <td className="px-3 py-3 text-right tabular-nums whitespace-nowrap">
                    {formatPln(amountMode === 'gross' ? totals.costsGross : totals.costsNet)}
                  </td>
                  <td
                    className={`px-3 py-3 text-right tabular-nums whitespace-nowrap ${
                      (amountMode === 'gross' ? totals.balanceGross : totals.balanceNet) >= 0
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : 'text-rose-700 dark:text-rose-400'
                    }`}
                  >
                    {formatSignedPln(
                      amountMode === 'gross' ? totals.balanceGross : totals.balanceNet
                    )}
                  </td>
                  {(() => {
                    const totalMargin = getTotalsMargin(totals, amountMode);
                    if (totalMargin === null) {
                      return (
                        <td className="px-3 py-3 text-right tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap">
                          <span aria-label="Brak marży: wartość projektu wynosi zero">—</span>
                        </td>
                      );
                    }
                    const isNegative = totalMargin < 0;
                    return (
                      <td
                        className={`px-3 py-3 text-right tabular-nums whitespace-nowrap ${
                          isNegative
                            ? 'text-rose-700 dark:text-rose-400'
                            : 'text-emerald-700 dark:text-emerald-400'
                        }`}
                      >
                        <span className="inline-flex items-center justify-end gap-1">
                          {isNegative ? (
                            <TrendingDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                          ) : (
                            <TrendingUp className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                          )}
                          <span>{formatMarginPercent(totalMargin)}</span>
                        </span>
                      </td>
                    );
                  })()}
                  <td
                    title={`wpływy: ${formatPln(amountMode === 'gross' ? totals.expectedInflowGross : totals.expectedInflowNet)}, wydatki: ${formatPln(amountMode === 'gross' ? totals.expectedOutflowGross : totals.expectedOutflowNet)}`}
                    className="px-3 py-3 text-right tabular-nums whitespace-nowrap"
                  >
                    <div
                      className={
                        (amountMode === 'gross'
                          ? totals.expectedBalanceGross
                          : totals.expectedBalanceNet) >= 0
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : 'text-rose-700 dark:text-rose-400'
                      }
                    >
                      {formatSignedPln(
                        amountMode === 'gross'
                          ? totals.expectedBalanceGross
                          : totals.expectedBalanceNet
                      )}
                    </div>
                    <div className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                      wpływy:{' '}
                      {formatPln(
                        amountMode === 'gross'
                          ? totals.expectedInflowGross
                          : totals.expectedInflowNet
                      )}{' '}
                      · wydatki:{' '}
                      {formatPln(
                        amountMode === 'gross'
                          ? totals.expectedOutflowGross
                          : totals.expectedOutflowNet
                      )}
                    </div>
                  </td>
                  <td className="px-3 py-3" />
                </tr>
              </tfoot>
            )}
          </table>
        </div>

      {/* Karty podsumowania dla bieżącego filtra */}
      {(() => {
        const kpiVal = amountMode === 'gross' ? totals.valueGross : totals.valueNet;
        const kpiCost = amountMode === 'gross' ? totals.costsGross : totals.costsNet;
        const kpiBal = amountMode === 'gross' ? totals.balanceGross : totals.balanceNet;
        const kpiInflow =
          amountMode === 'gross' ? totals.expectedInflowGross : totals.expectedInflowNet;
        const kpiOutflow =
          amountMode === 'gross' ? totals.expectedOutflowGross : totals.expectedOutflowNet;
        const kpiExpBal =
          amountMode === 'gross' ? totals.expectedBalanceGross : totals.expectedBalanceNet;
        const projectWord =
          totals.count === 1 ? 'projekt' : totals.count >= 2 && totals.count <= 4 ? 'projekty' : 'projektów';

        return (
          <section aria-label="Karty podsumowania ekonomicznego" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3">
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 shadow-xs">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                Wartość projektów
              </div>
              <div className="text-base font-bold tabular-nums text-slate-900 dark:text-white mt-1">
                {formatPln(kpiVal)}
              </div>
              <div className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
                {totals.count} {projectWord}
              </div>
            </div>

            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 shadow-xs">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                Koszty
              </div>
              <div className="text-base font-bold tabular-nums text-slate-900 dark:text-white mt-1">
                {formatPln(kpiCost)}
              </div>
              <div className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
                {amountMode === 'gross' ? 'Brutto / ZW brutto' : 'Netto / ZW brutto'}
              </div>
            </div>

            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 shadow-xs">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                Bilans
              </div>
              <div
                className={`text-base font-bold tabular-nums mt-1 ${
                  kpiBal >= 0
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : 'text-rose-700 dark:text-rose-400'
                }`}
              >
                {formatSignedPln(kpiBal)}
              </div>
              <div className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
                Wartość − koszty
              </div>
            </div>

            <button
              type="button"
              data-testid="economy-kpi-expected-inflow"
              onClick={() => setExpectedModalKind('inflow')}
              className="w-full text-left bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 shadow-xs hover:border-sky-400 dark:hover:border-sky-600 hover:bg-slate-50/80 dark:hover:bg-slate-800/60 focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400 motion-safe:transition-colors motion-reduce:transition-none cursor-pointer group"
              aria-label={`Oczekiwane wpływy: ${formatPln(kpiInflow)}. Kliknij, aby zobaczyć listę pozycji.`}
            >
              <div className="flex items-center justify-between gap-1 text-[11px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400 group-hover:text-sky-700 dark:group-hover:text-sky-300">
                <span>Oczekiwane wpływy</span>
                <ChevronRight className="w-3.5 h-3.5 shrink-0 opacity-70" aria-hidden="true" />
              </div>
              <div className="text-base font-bold tabular-nums text-emerald-700 dark:text-emerald-400 mt-1">
                {formatPln(kpiInflow)}
              </div>
              <div className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
                Zaplanowane należności
              </div>
            </button>

            <button
              type="button"
              data-testid="economy-kpi-expected-outflow"
              onClick={() => setExpectedModalKind('outflow')}
              className="w-full text-left bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 shadow-xs hover:border-sky-400 dark:hover:border-sky-600 hover:bg-slate-50/80 dark:hover:bg-slate-800/60 focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400 motion-safe:transition-colors motion-reduce:transition-none cursor-pointer group"
              aria-label={`Oczekiwane wydatki: ${formatPln(kpiOutflow)}. Kliknij, aby zobaczyć listę pozycji.`}
            >
              <div className="flex items-center justify-between gap-1 text-[11px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400 group-hover:text-sky-700 dark:group-hover:text-sky-300">
                <span>Oczekiwane wydatki</span>
                <ChevronRight className="w-3.5 h-3.5 shrink-0 opacity-70" aria-hidden="true" />
              </div>
              <div className="text-base font-bold tabular-nums text-rose-700 dark:text-rose-400 mt-1">
                {formatPln(kpiOutflow)}
              </div>
              <div className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
                Nieopłacone zobowiązania
              </div>
            </button>

            <button
              type="button"
              data-testid="economy-kpi-expected-balance"
              onClick={() => setExpectedModalKind('both')}
              className="w-full text-left bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 shadow-xs hover:border-sky-400 dark:hover:border-sky-600 hover:bg-slate-50/80 dark:hover:bg-slate-800/60 focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400 motion-safe:transition-colors motion-reduce:transition-none cursor-pointer group"
              aria-label={`Przewidywane płatności: ${formatSignedPln(kpiExpBal)}. Kliknij, aby zobaczyć listę pozycji.`}
            >
              <div className="flex items-center justify-between gap-1 text-[11px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400 group-hover:text-sky-700 dark:group-hover:text-sky-300">
                <span>Przewidywane płatności</span>
                <ChevronRight className="w-3.5 h-3.5 shrink-0 opacity-70" aria-hidden="true" />
              </div>
              <div
                className={`text-base font-bold tabular-nums mt-1 ${
                  kpiExpBal >= 0
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : 'text-rose-700 dark:text-rose-400'
                }`}
              >
                {formatSignedPln(kpiExpBal)}
              </div>
              <div className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
                {totalsByCompany.total.nextPaymentDate
                  ? `Najbliższy termin: ${totalsByCompany.total.nextPaymentDate}`
                  : 'Brak zaplanowanych terminów'}
              </div>
            </button>
          </section>
        );
      })()}

      {/* Podsumowanie wg firm (widoczne w zakładce Wszystkie) */}
      {companyFilter === 'all' && (
        <section
          aria-labelledby={`${uidPrefix}-company-summary-heading`}
          data-testid="economy-company-summary"
          className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-xs space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3
              id={`${uidPrefix}-company-summary-heading`}
              className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200 flex items-center gap-1.5"
            >
              <Building2 className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400" aria-hidden="true" />
              <span>Podsumowanie wg firm</span>
            </h3>
            <span className="text-[11px] text-slate-600 dark:text-slate-400">
              Kliknij wiersz firmy, aby zawęzić widok ·{' '}
              {amountMode === 'gross' ? 'kwoty brutto (ZW bez VAT)' : 'kwoty netto (ZW bez VAT)'}
            </span>
          </div>

          {totalsByCompany.groups.length === 0 ? (
            <p className="text-xs text-slate-600 dark:text-slate-400 py-2">
              Brak projektów do podsumowania według firm dla bieżących filtrów.
            </p>
          ) : (
            <ScrollRegion
              label="Tabela podsumowania ekonomicznego według firm"
              className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg"
            >
              <table className="w-full text-left border-collapse text-xs">
                <thead className="bg-slate-50 dark:bg-slate-800/80 text-slate-700 dark:text-slate-300 border-b border-slate-200 dark:border-slate-700">
                  <tr>
                    <th scope="col" className="px-3 py-2 font-semibold">Firma</th>
                    <th scope="col" className="px-3 py-2 font-semibold text-right">Projekty</th>
                    <th scope="col" className="px-3 py-2 font-semibold text-right">Wartość</th>
                    <th scope="col" className="px-3 py-2 font-semibold text-right">Koszty</th>
                    <th scope="col" className="px-3 py-2 font-semibold text-right">Bilans</th>
                    <th
                      scope="col"
                      title="Marża = bilans ÷ wartość projektu"
                      className="px-3 py-2 font-semibold text-right whitespace-nowrap"
                    >
                      Marża
                      <span className="sr-only"> (= bilans ÷ wartość projektu)</span>
                    </th>
                    <th scope="col" className="px-3 py-2 font-semibold text-right">Przewidywane płatności</th>
                    <th scope="col" className="px-3 py-2 font-semibold">Podstawa liczenia</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {totalsByCompany.groups.map((group) => {
                    const val = amountMode === 'gross' ? group.valueGross : group.valueNet;
                    const cost = amountMode === 'gross' ? group.costsGross : group.costsNet;
                    const bal = amountMode === 'gross' ? group.balanceGross : group.balanceNet;
                    const inflow =
                      amountMode === 'gross' ? group.expectedInflowGross : group.expectedInflowNet;
                    const outflow =
                      amountMode === 'gross' ? group.expectedOutflowGross : group.expectedOutflowNet;
                    const expBal =
                      amountMode === 'gross' ? group.expectedBalanceGross : group.expectedBalanceNet;
                    const basisSummary = group.isVatExempt
                      ? group.vatExemptionBasis
                        ? `Przychód ZW, koszt brutto — ${group.vatExemptionBasis}`
                        : 'Przychód ZW, koszt brutto (VAT nieodliczalny)'
                      : amountMode === 'gross'
                        ? 'Przychód i koszt brutto'
                        : 'Przychód i koszt netto';

                    return (
                      <tr
                        key={group.companyId || '__none'}
                        data-testid={`economy-company-row-${group.filterValue}`}
                        onClick={(e) => {
                          const target = e.target as HTMLElement | null;
                          if (target && target.closest('button, a, input, select')) return;
                          setCompanyFilter(group.filterValue);
                        }}
                        className="hover:bg-sky-50/60 dark:hover:bg-slate-800/60 cursor-pointer transition-colors"
                      >
                        <td className="px-3 py-2.5 min-w-[200px]">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {group.company && (
                              <span
                                style={getCompanyBadgeColors(group.company, isDark ? 'dark' : 'light')}
                                className="text-[11px] font-bold px-1.5 py-0.5 rounded border shrink-0"
                              >
                                {group.company.letter}
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={() => setCompanyFilter(group.filterValue)}
                              className="font-semibold text-slate-900 dark:text-white hover:text-sky-700 dark:hover:text-sky-300 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-600 dark:focus-visible:ring-sky-400 rounded-xs"
                            >
                              {group.companyName}
                            </button>
                            {group.isVatExempt && (
                              <span
                                title={group.vatExemptionBasis || 'Firma zwolniona z VAT'}
                                className="text-[11px] px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800 font-semibold"
                              >
                                Zwolniona z VAT
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-slate-700 dark:text-slate-300 font-medium whitespace-nowrap">
                          {group.count}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                          {formatPln(val)}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                          <div>{formatPln(cost)}</div>
                          {group.isVatExempt && group.nominalCostsNet !== group.costsGross && (
                            <div className="text-[10px] text-slate-600 dark:text-slate-400">
                              brutto (netto: {formatPln(group.nominalCostsNet)})
                            </div>
                          )}
                        </td>
                        <td
                          className={`px-3 py-2.5 text-right tabular-nums font-bold whitespace-nowrap ${
                            bal >= 0
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : 'text-rose-700 dark:text-rose-400'
                          }`}
                        >
                          {formatSignedPln(bal)}
                        </td>
                        {(() => {
                          const groupMargin = getCompanyMargin(group, amountMode);
                          if (groupMargin === null) {
                            return (
                              <td className="px-3 py-2.5 text-right tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap">
                                <span aria-label="Brak marży: wartość projektu wynosi zero">—</span>
                              </td>
                            );
                          }
                          const isNegative = groupMargin < 0;
                          return (
                            <td
                              className={`px-3 py-2.5 text-right tabular-nums font-bold whitespace-nowrap ${
                                isNegative
                                  ? 'text-rose-700 dark:text-rose-400'
                                  : 'text-emerald-700 dark:text-emerald-400'
                              }`}
                            >
                              <span className="inline-flex items-center justify-end gap-1">
                                {isNegative ? (
                                  <TrendingDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                                ) : (
                                  <TrendingUp className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                                )}
                                <span>{formatMarginPercent(groupMargin)}</span>
                              </span>
                            </td>
                          );
                        })()}
                        <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
                          <div
                            className={`font-bold ${
                              expBal >= 0
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : 'text-rose-700 dark:text-rose-400'
                            }`}
                          >
                            {formatSignedPln(expBal)}
                          </div>
                          <div className="text-[11px] text-slate-600 dark:text-slate-400">
                            wpływy: {formatPln(inflow)} · wydatki: {formatPln(outflow)}
                          </div>
                          {group.nextPaymentDate && (
                            <div className="text-[10px] font-mono text-slate-600 dark:text-slate-400 mt-0.5 inline-flex items-center justify-end gap-1">
                              <span>Termin: {group.nextPaymentDate}</span>
                              {group.isNextPaymentOverdue && (
                                <span className="font-sans px-1 py-0.2 rounded bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 font-semibold">
                                  Po terminie
                                </span>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-[11px] text-slate-700 dark:text-slate-300 min-w-[180px]">
                          {basisSummary}
                        </td>
                      </tr>
                    );
                  })}

                  <tr
                    data-testid="economy-company-summary-total"
                    className="bg-slate-100 dark:bg-slate-800 border-t-2 border-slate-300 dark:border-slate-700 font-bold text-slate-900 dark:text-white"
                  >
                    <th scope="row" className="px-3 py-2.5 text-left">
                      Razem
                    </th>
                    <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
                      {totalsByCompany.total.count}
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
                      {formatPln(
                        amountMode === 'gross'
                          ? totalsByCompany.total.valueGross
                          : totalsByCompany.total.valueNet
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
                      {formatPln(
                        amountMode === 'gross'
                          ? totalsByCompany.total.costsGross
                          : totalsByCompany.total.costsNet
                      )}
                    </td>
                    <td
                      className={`px-3 py-2.5 text-right tabular-nums whitespace-nowrap ${
                        (amountMode === 'gross'
                          ? totalsByCompany.total.balanceGross
                          : totalsByCompany.total.balanceNet) >= 0
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : 'text-rose-700 dark:text-rose-400'
                      }`}
                    >
                      {formatSignedPln(
                        amountMode === 'gross'
                          ? totalsByCompany.total.balanceGross
                          : totalsByCompany.total.balanceNet
                      )}
                    </td>
                    {(() => {
                      const grandMargin = getCompanyMargin(totalsByCompany.total, amountMode);
                      if (grandMargin === null) {
                        return (
                          <td className="px-3 py-2.5 text-right tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap">
                            <span aria-label="Brak marży: wartość projektu wynosi zero">—</span>
                          </td>
                        );
                      }
                      const isNegative = grandMargin < 0;
                      return (
                        <td
                          className={`px-3 py-2.5 text-right tabular-nums whitespace-nowrap ${
                            isNegative
                              ? 'text-rose-700 dark:text-rose-400'
                              : 'text-emerald-700 dark:text-emerald-400'
                          }`}
                        >
                          <span className="inline-flex items-center justify-end gap-1">
                            {isNegative ? (
                              <TrendingDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                            ) : (
                              <TrendingUp className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                            )}
                            <span>{formatMarginPercent(grandMargin)}</span>
                          </span>
                        </td>
                      );
                    })()}
                    <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
                      <div
                        className={
                          (amountMode === 'gross'
                            ? totalsByCompany.total.expectedBalanceGross
                            : totalsByCompany.total.expectedBalanceNet) >= 0
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-rose-700 dark:text-rose-400'
                        }
                      >
                        {formatSignedPln(
                          amountMode === 'gross'
                            ? totalsByCompany.total.expectedBalanceGross
                            : totalsByCompany.total.expectedBalanceNet
                        )}
                      </div>
                      <div className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                        wpływy:{' '}
                        {formatPln(
                          amountMode === 'gross'
                            ? totalsByCompany.total.expectedInflowGross
                            : totalsByCompany.total.expectedInflowNet
                        )}{' '}
                        · wydatki:{' '}
                        {formatPln(
                          amountMode === 'gross'
                            ? totalsByCompany.total.expectedOutflowGross
                            : totalsByCompany.total.expectedOutflowNet
                        )}
                      </div>
                      {totalsByCompany.total.nextPaymentDate && (
                        <div className="text-[10px] font-mono font-normal text-slate-600 dark:text-slate-300 mt-0.5">
                          Najbliższy termin: {totalsByCompany.total.nextPaymentDate}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-[11px] font-medium text-slate-700 dark:text-slate-300">
                      {totalsByCompany.total.calculationBasis}
                    </td>
                  </tr>
                </tbody>
              </table>
            </ScrollRegion>
          )}

          <p className="text-[11px] text-slate-600 dark:text-slate-400">
            <strong>Podstawa liczenia:</strong> wiersz <strong>Razem</strong> sumuje wartości ekonomiczne poszczególnych firm bez podwójnego liczenia — dla płatników VAT w trybie{' '}
            {amountMode === 'gross' ? 'brutto' : 'netto'}, a dla firm zwolnionych z VAT z przychodem ZW (bez VAT) i kosztem brutto (VAT nieodliczalny).
          </p>
        </section>
      )}

      {/* Wykorzystanie limitu przychodu firm zwolnionych z VAT (P124) */}
      {showVatLimitSummary && (
        <section
          aria-labelledby={`${uidPrefix}-vat-limit-heading`}
          data-testid="economy-vat-limit-summary"
          className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-xs space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3
              id={`${uidPrefix}-vat-limit-heading`}
              className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200 flex items-center gap-1.5"
            >
              <Wallet className="w-3.5 h-3.5 text-amber-700 dark:text-amber-400" aria-hidden="true" />
              <span>Wykorzystanie limitu przychodu</span>
            </h3>
            <span className="text-[11px] text-slate-600 dark:text-slate-400">
              Globalne limity firm zwolnionych z VAT (wg terminu płatności + aktywne przetargi)
            </span>
          </div>

          <ScrollRegion
            label="Tabela wykorzystania limitu przychodu firm zwolnionych z VAT"
            className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg"
          >
            <table className="w-full text-left border-collapse text-xs">
              <thead className="bg-slate-50 dark:bg-slate-800/80 text-slate-700 dark:text-slate-300 border-b border-slate-200 dark:border-slate-700">
                <tr>
                  <th scope="col" className="px-3 py-2 font-semibold">Firma</th>
                  <th scope="col" className="px-3 py-2 font-semibold text-right">Rok</th>
                  <th scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">Limit</th>
                  <th scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">Zafakturowane</th>
                  <th scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">Przewidywane</th>
                  <th scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">Przetargi</th>
                  <th scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">Wykorzystano razem</th>
                  <th scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">Pozostało</th>
                  <th scope="col" className="px-3 py-2 font-semibold text-right min-w-[120px]">%</th>
                  <th scope="col" className="px-3 py-2 font-semibold">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {filteredVatLimitRows.map((vRow) => {
                  const companyObj = companiesById.get(vRow.companyId);
                  const badgeKind = getVatLimitStatusBadgeKind(vRow);
                  const statusLabel = getVatLimitStatusLabel(vRow);
                  const pctText = formatVatLimitPercent(vRow.percent);
                  const barPercent =
                    vRow.percent !== null && Number.isFinite(vRow.percent)
                      ? Math.max(0, Math.min(100, vRow.percent))
                      : 0;
                  const barColorClass =
                    badgeKind === 'exceeded'
                      ? 'bg-rose-600 dark:bg-rose-500'
                      : badgeKind === 'warning'
                        ? 'bg-amber-600 dark:bg-amber-500'
                        : 'bg-emerald-600 dark:bg-emerald-500';
                  const badgeClass =
                    badgeKind === 'exceeded'
                      ? 'bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 border-rose-300 dark:border-rose-800'
                      : badgeKind === 'warning'
                        ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border-amber-300 dark:border-amber-800'
                        : 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-200 border-emerald-300 dark:border-emerald-800';

                  return (
                    <tr
                      key={`${vRow.companyId}-${vRow.year}`}
                      data-testid={`economy-vat-limit-row-${vRow.companyId}-${vRow.year}`}
                      onClick={() =>
                        setSelectedVatLimitDetailKey({ companyId: vRow.companyId, year: vRow.year })
                      }
                      className="cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                    >
                      <td className="px-3 py-2.5 min-w-[160px]">
                        <button
                          type="button"
                          data-testid={`economy-vat-limit-row-btn-${vRow.companyId}-${vRow.year}`}
                          aria-label={`Pokaż pozycje limitu: ${vRow.companyName} (${vRow.year})`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedVatLimitDetailKey({
                              companyId: vRow.companyId,
                              year: vRow.year,
                            });
                          }}
                          className="group flex items-center gap-1.5 text-left rounded-xs focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400"
                        >
                          <span
                            style={
                              companyObj
                                ? getCompanyBadgeColors(companyObj, isDark ? 'dark' : 'light')
                                : undefined
                            }
                            className="text-[11px] font-bold px-1.5 py-0.5 rounded border shrink-0"
                          >
                            {vRow.companyLetter}
                          </span>
                          <span className="font-semibold text-slate-900 dark:text-white group-hover:underline">
                            {vRow.companyName}
                          </span>
                        </button>
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono font-semibold text-slate-800 dark:text-slate-200 whitespace-nowrap">
                        {vRow.year}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                        {formatPln(vRow.limitPln)}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                        {formatPln(vRow.invoicedPln)}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                        {formatPln(vRow.plannedPln)}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                        {formatPln(vRow.tendersPln)}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap">
                        {formatPln(vRow.usedPln)}
                      </td>
                      <td
                        className={`px-3 py-2.5 text-right tabular-nums font-bold whitespace-nowrap ${
                          vRow.exceeded
                            ? 'text-rose-700 dark:text-rose-400'
                            : 'text-emerald-700 dark:text-emerald-400'
                        }`}
                      >
                        {formatPln(vRow.remainingPln)}
                      </td>
                      <td className="px-3 py-2.5 min-w-[120px]">
                        <div className="flex items-center gap-2">
                          <div
                            role="progressbar"
                            aria-label={`Wykorzystanie limitu przychodu ${vRow.companyName} za rok ${vRow.year}`}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={Math.round(barPercent)}
                            aria-valuetext={pctText}
                            className="flex-1 h-2 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden"
                          >
                            <div
                              style={{ width: `${barPercent}%` }}
                              className={`h-full rounded-full ${barColorClass}`}
                            />
                          </div>
                          <span className="font-mono text-[11px] font-bold text-slate-800 dark:text-slate-200 tabular-nums shrink-0 min-w-[44px] text-right">
                            {pctText}
                          </span>
                        </div>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <span
                          className={`inline-block px-2 py-0.5 rounded border text-[11px] font-semibold ${badgeClass}`}
                        >
                          {statusLabel}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </ScrollRegion>
        </section>
      )}

      {/* Sekcja Płatności: nadchodzące (z zaległymi), wykonane i zestawienie (P141) */}
      {canViewPaymentsSection && (
        <EconomyPaymentsSection
          companies={companies}
          projects={projects}
          todayIso={todayIso}
          selectedProjectId={selectedProjectId}
          companyFilter={companyFilter}
          onCompanyFilterChange={setCompanyFilter}
          onResetWorkspaceFilters={onResetWorkspaceFilters}
          canViewUnassignedCompany={hasGlobalFinanceAccess}
          stateRevision={stateRevision}
          onNotify={onNotify}
          onSelectPayment={handleOpenPaymentInProject}
        />
      )}

      {/* Agregacja wg rodzaju dla bieżącego filtra */}
      {typeAggregations.length > 0 && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-xs space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
              <Layers className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400" aria-hidden="true" />
              <span>Agregacja wg rodzaju (bieżący filtr)</span>
            </h3>
            <div className="flex items-center gap-2">
              {companyFilter === 'all' && typeByCompanyMatrix.columns.length > 0 && (
                <button
                  type="button"
                  aria-pressed={typeAggMode === 'by_company'}
                  onClick={() =>
                    setTypeAggMode((prev) => (prev === 'by_company' ? 'overall' : 'by_company'))
                  }
                  className={`px-2.5 py-1 rounded-md text-[11px] font-semibold border transition-colors ${
                    typeAggMode === 'by_company'
                      ? 'bg-sky-700 text-white border-sky-700 shadow-2xs'
                      : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700'
                  }`}
                >
                  Wg firm
                </button>
              )}
              <span className="text-[11px] text-slate-600 dark:text-slate-400">
                {amountMode === 'gross' ? 'kwoty brutto (ZW bez VAT)' : 'kwoty netto (ZW bez VAT)'}
              </span>
            </div>
          </div>

          {companyFilter === 'all' &&
          typeAggMode === 'by_company' &&
          typeByCompanyMatrix.columns.length > 0 ? (
            <ScrollRegion
              label="Macierz podsumowania finansowego według rodzajów i firm"
              className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg"
            >
              <table className="w-full text-left border-collapse text-xs" data-testid="economy-type-company-matrix">
                <thead className="bg-slate-50 dark:bg-slate-800/80 text-slate-700 dark:text-slate-300 border-b border-slate-200 dark:border-slate-700">
                  <tr>
                    <th scope="col" className="px-3 py-2 font-semibold">Rodzaj</th>
                    {typeByCompanyMatrix.columns.map((col) => (
                      <th key={col.companyKey} scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">
                        <span className="inline-flex items-center justify-end gap-1">
                          {col.company && (
                            <span
                              style={getCompanyBadgeColors(col.company, isDark ? 'dark' : 'light')}
                              className="text-[10px] font-bold px-1 py-0.2 rounded border"
                            >
                              {col.company.letter}
                            </span>
                          )}
                          <span>{col.name}</span>
                          {col.isVatExempt && (
                            <span className="text-[10px] px-1 py-0.2 rounded bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
                              ZW
                            </span>
                          )}
                        </span>
                      </th>
                    ))}
                    <th scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">
                      Razem
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {typeByCompanyMatrix.rows.map((mRow) => {
                    const rowTotVal =
                      amountMode === 'gross' ? mRow.total.valueGross : mRow.total.valueNet;
                    const rowTotCost =
                      amountMode === 'gross' ? mRow.total.costsGross : mRow.total.costsNet;
                    const rowTotBal =
                      amountMode === 'gross' ? mRow.total.balanceGross : mRow.total.balanceNet;
                    return (
                      <tr key={mRow.typeKey} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="px-3 py-2 font-semibold text-slate-900 dark:text-white whitespace-nowrap">
                          {mRow.typeLabel}
                        </td>
                        {typeByCompanyMatrix.columns.map((col) => {
                          const cell = mRow.cells[col.companyKey];
                          if (!cell || cell.count === 0) {
                            return (
                              <td
                                key={col.companyKey}
                                className="px-3 py-2 text-right tabular-nums text-slate-500 dark:text-slate-400"
                              >
                                —
                              </td>
                            );
                          }
                          const val = amountMode === 'gross' ? cell.valueGross : cell.valueNet;
                          const cost = amountMode === 'gross' ? cell.costsGross : cell.costsNet;
                          const bal = amountMode === 'gross' ? cell.balanceGross : cell.balanceNet;
                          return (
                            <td
                              key={col.companyKey}
                              title={`Projekty: ${cell.count}, wartość: ${formatPln(val)}, koszty: ${formatPln(cost)}`}
                              className="px-3 py-2 text-right tabular-nums whitespace-nowrap"
                            >
                              <div
                                className={`font-bold ${
                                  bal >= 0
                                    ? 'text-emerald-700 dark:text-emerald-400'
                                    : 'text-rose-700 dark:text-rose-400'
                                }`}
                              >
                                {formatSignedPln(bal)}
                              </div>
                              <div className="text-[10px] text-slate-600 dark:text-slate-400">
                                {cell.count} proj. · {formatPln(val)}
                              </div>
                            </td>
                          );
                        })}
                        <td
                          title={`Projekty: ${mRow.total.count}, wartość: ${formatPln(rowTotVal)}, koszty: ${formatPln(rowTotCost)}`}
                          className="px-3 py-2 text-right tabular-nums whitespace-nowrap bg-slate-50/70 dark:bg-slate-800/30"
                        >
                          <div
                            className={`font-bold ${
                              rowTotBal >= 0
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : 'text-rose-700 dark:text-rose-400'
                            }`}
                          >
                            {formatSignedPln(rowTotBal)}
                          </div>
                          <div className="text-[10px] text-slate-600 dark:text-slate-400">
                            {mRow.total.count} proj. · {formatPln(rowTotVal)}
                          </div>
                        </td>
                      </tr>
                    );
                  })}

                  <tr className="bg-slate-100 dark:bg-slate-800 border-t-2 border-slate-300 dark:border-slate-700 font-bold text-slate-900 dark:text-white">
                    <th scope="row" className="px-3 py-2 text-left">
                      Razem
                    </th>
                    {typeByCompanyMatrix.columns.map((col) => {
                      const colTot = typeByCompanyMatrix.columnTotals[col.companyKey];
                      const val = amountMode === 'gross' ? colTot.valueGross : colTot.valueNet;
                      const bal = amountMode === 'gross' ? colTot.balanceGross : colTot.balanceNet;
                      return (
                        <td key={col.companyKey} className="px-3 py-2 text-right tabular-nums whitespace-nowrap">
                          <div
                            className={
                              bal >= 0
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : 'text-rose-700 dark:text-rose-400'
                            }
                          >
                            {formatSignedPln(bal)}
                          </div>
                          <div className="text-[10px] font-medium text-slate-600 dark:text-slate-300">
                            {colTot.count} proj. · {formatPln(val)}
                          </div>
                        </td>
                      );
                    })}
                    <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">
                      <div
                        className={
                          (amountMode === 'gross'
                            ? typeByCompanyMatrix.grandTotal.balanceGross
                            : typeByCompanyMatrix.grandTotal.balanceNet) >= 0
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-rose-700 dark:text-rose-400'
                        }
                      >
                        {formatSignedPln(
                          amountMode === 'gross'
                            ? typeByCompanyMatrix.grandTotal.balanceGross
                            : typeByCompanyMatrix.grandTotal.balanceNet
                        )}
                      </div>
                      <div className="text-[10px] font-medium text-slate-600 dark:text-slate-300">
                        {typeByCompanyMatrix.grandTotal.count} proj. ·{' '}
                        {formatPln(
                          amountMode === 'gross'
                            ? typeByCompanyMatrix.grandTotal.valueGross
                            : typeByCompanyMatrix.grandTotal.valueNet
                        )}
                      </div>
                    </td>
                  </tr>
                </tbody>
              </table>
            </ScrollRegion>
          ) : (
            <ScrollRegion
              label="Tabela podsumowania finansowego według rodzajów"
              className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg"
            >
              <table className="w-full text-left border-collapse text-xs">
                <thead className="bg-slate-50 dark:bg-slate-800/80 text-slate-700 dark:text-slate-300 border-b border-slate-200 dark:border-slate-700">
                  <tr>
                    <th scope="col" className="px-3 py-2 font-semibold">Rodzaj</th>
                    <th scope="col" className="px-3 py-2 font-semibold text-right">Projekty</th>
                    <th scope="col" className="px-3 py-2 font-semibold text-right">Wartość</th>
                    <th scope="col" className="px-3 py-2 font-semibold text-right">Koszty</th>
                    <th scope="col" className="px-3 py-2 font-semibold text-right">Bilans</th>
                    <th scope="col" className="px-3 py-2 font-semibold text-right">Przewidywane płatności</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {typeAggregations.map((agg) => {
                    const v = amountMode === 'gross' ? agg.valueGross : agg.valueNet;
                    const c = amountMode === 'gross' ? agg.costsGross : agg.costsNet;
                    const b = amountMode === 'gross' ? agg.balanceGross : agg.balanceNet;
                    const exp =
                      amountMode === 'gross' ? agg.expectedBalanceGross : agg.expectedBalanceNet;
                    return (
                      <tr key={agg.typeKey} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="px-3 py-2 font-semibold text-slate-900 dark:text-white">
                          {agg.typeLabel}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums text-slate-700 dark:text-slate-300">
                          {agg.count}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums text-slate-900 dark:text-slate-100">
                          {formatPln(v)}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums text-slate-900 dark:text-slate-100">
                          {formatPln(c)}
                        </td>
                        <td
                          className={`px-3 py-2 text-right tabular-nums font-bold ${
                            b >= 0
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : 'text-rose-700 dark:text-rose-400'
                          }`}
                        >
                          {formatSignedPln(b)}
                        </td>
                        <td
                          className={`px-3 py-2 text-right tabular-nums font-semibold ${
                            exp >= 0
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : 'text-rose-700 dark:text-rose-400'
                          }`}
                        >
                          {formatSignedPln(exp)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </ScrollRegion>
          )}
        </div>
      )}

      {/* Przypis podstawy wyliczeń */}
      <p className="text-[11px] text-slate-600 dark:text-slate-400 px-1 pb-2">
        <strong>Podstawa wyliczeń:</strong> dla firm będących płatnikami VAT przychody i koszty wyliczane są w kwotach{' '}
        {amountMode === 'gross' ? 'brutto' : 'netto'} zgodnie z wybranym trybem. Dla firm oznaczonych jako{' '}
        <strong>Zwolniona z VAT</strong> przychody liczone są bez VAT (stawka ZW, brutto = netto), a koszty i bilans według kwoty brutto (VAT nieodliczalny).
      </p>

      </ViewShell>

      {renderModals()}
    </section>
  );
};
