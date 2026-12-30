import React, { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import { ScrollRegion } from './ScrollRegion';
import { ViewShell } from './ViewShell';
import { Task, Project, User, Priority, Company } from '../types';
import {
  CheckCircle2,
  AlertTriangle,
  Diamond,
  Bug,
  Sparkles,
  Layers,
  Filter,
  Plus,
  Lock,
  ShieldAlert,
  Briefcase,
  Calendar,
  Ban,
  Truck,
  CreditCard,
  PackageCheck,
  Gavel,
  Pause,
  Play,
  Mail,
  FileText,
  Flag,
  PhoneIncoming,
  PhoneOutgoing,
} from 'lucide-react';
import { isApproachingOfficialDeadline, getBusinessDaysRemaining } from '../utils/businessDays';
import { getTodayIso, parseIsoDate } from '../utils/today';
import { isPolishHoliday } from '../utils/polishHolidays';
import { getProjectDisplayName, hasDistinctShortName } from '../utils/projectMeta';
import { getCompanyBadgeColors } from '../utils/colorContrast';
import { useIsDarkTheme } from '../hooks/useIsDarkTheme';
import { ProjectNameLabel } from './ProjectNameLabel';
import { can, canUserUseCompanyPermission } from '../utils/permissions';
import { useVariables } from '../hooks/useVariables';
import {
  formatWaitingTaskDeadlineText,
  getOrderedTaskStatuses,
  isTaskCancelled,
  isTaskStatusClosed,
} from '../utils/taskMeta';
import {
  formatTaskCancelledDate,
  getShowCancelledTasksPreference,
  setShowCancelledTasksPreference,
} from '../utils/taskCancelUi';
import {
  collectCompletedContractorOrderKeys,
  countGanttCompletedItems,
  filterGanttVisibleContractorItems,
  filterGanttVisibleTasks,
  getContractorOrderKey,
  getShowCompletedTasksPreference,
  setShowCompletedTasksPreference,
} from '../utils/ganttCompletedUi';
import {
  buildGanttReschedulePreview,
  computeDraggedDateRange,
  formatPolishDateRange,
  formatPolishDaysCount,
  pixelsToDeltaDays,
  type GanttDragMode,
} from '../utils/ganttDrag';
import {
  calculateDurationDays,
  diffCalendarDays,
  normalizeDurationDays,
} from '../utils/deadlines';
import {
  computeHorizontalWheelDelta,
  isWheelDebugEnabled,
  type WheelHandlerTrace,
} from '../utils/ganttWheel';
import { GanttWheelDebugOverlay } from './GanttWheelDebugOverlay';
import {
  getContractorOrderLockBarLabel,
  getTaskLockBarLabel,
  isTaskLocked,
  type ContractorOrderScheduleNode,
} from '../utils/taskReschedule';
import { GanttRescheduleModal } from './GanttRescheduleModal';
import {
  GanttContractorModal,
  type ContractorScheduleSavePayload,
} from './GanttContractorModal';
import type { FormSubmitResult } from '../hooks/useFormSubmit';
import {
  canViewContractorsModule,
  type ContractorScheduleItem,
} from '../utils/contractors';
import { formatPln } from '../utils/economy';
import { canAccessTenders } from '../utils/tenderUi';
import type { TenderScheduleItem, TenderScheduleDateKind } from '../utils/tenders';
import {
  buildWorkspaceFilterEmptyMessage,
  type ProjectCompanyFilter,
} from '../utils/projectFilters';
import { WorkspaceFilterEmptyState } from './projects/WorkspaceFilterEmptyState';
import { GanttTaskTooltip, type GanttTooltipAnchor } from './GanttTaskTooltip';
import {
  getEventDeadlineStatus,
  getTaskEventKindLabel,
  groupTaskEventDeadlinesByDate,
  groupTaskEventsByDate,
  isValidEventDate,
} from '../utils/taskEvents';

const TENDER_BLINK_PAUSED_STORAGE_KEY = 'zp_gantt_tender_blink_paused';
const TENDER_SHORT_LABELS: Record<TenderScheduleDateKind, string> = {
  submission: 'Skład.',
  resolution: 'Rozstrz.',
  execution: 'Wyk.',
};

function readTenderBlinkPausedPreference(): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(TENDER_BLINK_PAUSED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function writeTenderBlinkPausedPreference(paused: boolean): void {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(TENDER_BLINK_PAUSED_STORAGE_KEY, paused ? '1' : '0');
    }
  } catch {
    // ignore storage errors
  }
}

const ROW_HEIGHT = 56;
const HEADER_HEIGHT = 64;
const LEFT_COL_WIDTH = 336;

interface GanttChartProps {
  tasks: Task[];
  projects: Project[];
  companies?: Company[];
  users: User[];
  currentUser?: User | null;
  selectedProjectId: string | null;
  companyFilter?: ProjectCompanyFilter;
  onResetWorkspaceFilters?: () => void;
  stateRevision?: number;
  showCancelledTasks?: boolean;
  onToggleShowCancelledTasks?: (show: boolean) => void;
  contractorScheduleItems?: ContractorScheduleItem[];
  onOpenContractor?: (contractorId: string) => void;
  pendingFocusContractorOrder?: { projectId: string; costId: string; requestId: number } | null;
  onConsumePendingFocusContractorOrder?: () => void;
  onOrderNotInGantt?: (projectId: string, costId: string) => void;
  canViewTenders?: boolean;
  tenderScheduleItems?: TenderScheduleItem[];
  onOpenTender?: (tenderId: string) => void;
  onSelectTask: (task: Task) => void;
  onOpenNewTask: () => void;
  onRescheduleTask?: (
    taskId: string,
    startDate: string,
    dueDate: string,
    options?: {
      baseRevision?: number;
      expectedRevisions?: Record<string, number>;
      expectedProjectRevisions?: Record<string, number>;
    }
  ) => Promise<FormSubmitResult<Task>>;
  onSaveContractorSchedule?: (
    item: ContractorScheduleItem,
    payload: ContractorScheduleSavePayload
  ) => Promise<FormSubmitResult<unknown>>;
}

interface ActiveDragSession {
  pointerId: number;
  task: Task;
  mode: GanttDragMode;
  originClientX: number;
  originClientY: number;
  originScrollLeft: number;
  originStartDate: string;
  originDueDate: string;
  dayWidthPx: number;
  hasMovedBeyondThreshold: boolean;
  captureEl: HTMLElement | null;
}

interface DragOverlayState {
  taskId: string;
  mode: GanttDragMode;
  startDate: string;
  dueDate: string;
  durationDays: number;
  cursorX: number;
  cursorY: number;
}

interface PendingRescheduleState {
  task: Task;
  startDate: string;
  dueDate: string;
}

export const GanttChart: React.FC<GanttChartProps> = ({
  tasks,
  projects,
  companies = [],
  users,
  currentUser,
  selectedProjectId,
  companyFilter = 'all',
  onResetWorkspaceFilters,
  stateRevision = 0,
  showCancelledTasks,
  onToggleShowCancelledTasks,
  contractorScheduleItems: contractorScheduleItemsProp,
  onOpenContractor,
  pendingFocusContractorOrder,
  onConsumePendingFocusContractorOrder,
  onOrderNotInGantt,
  canViewTenders: canViewTendersProp,
  tenderScheduleItems: tenderScheduleItemsProp,
  onOpenTender,
  onSelectTask,
  onOpenNewTask,
  onRescheduleTask,
  onSaveContractorSchedule,
}) => {
  const isDark = useIsDarkTheme();
  const { taskStatuses: rawTaskStatuses } = useVariables();
  const orderedStatuses = useMemo(
    () => getOrderedTaskStatuses(rawTaskStatuses),
    [rawTaskStatuses]
  );
  const [priorityFilter, setPriorityFilter] = useState<Priority | 'all'>('all');
  const [zoomLevel, setZoomLevel] = useState<'days' | 'weeks'>('days');
  const [showContractorItems, setShowContractorItems] = useState<boolean>(true);
  const [fetchedContractorItems, setFetchedContractorItems] = useState<ContractorScheduleItem[]>([]);
  const [contractorScheduleLoaded, setContractorScheduleLoaded] = useState<boolean>(
    () => contractorScheduleItemsProp !== undefined
  );
  const [highlightedContractorItemId, setHighlightedContractorItemId] = useState<string | null>(
    null
  );
  const contractorHighlightTimerRef = useRef<number | null>(null);
  const [taskTooltip, setTaskTooltip] = useState<{
    taskId: string;
    anchorRect: GanttTooltipAnchor;
  } | null>(null);
  const taskTooltipId = 'gantt-active-task-tooltip';
  const showTaskTooltip = useCallback((taskId: string, el: HTMLElement | null) => {
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setTaskTooltip({
      taskId,
      anchorRect: {
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
      },
    });
  }, []);
  const hideTaskTooltip = useCallback((taskId?: string) => {
    setTaskTooltip((prev) => {
      if (!prev) return null;
      if (taskId && prev.taskId !== taskId) return prev;
      return null;
    });
  }, []);
  const [fetchedTenderItems, setFetchedTenderItems] = useState<TenderScheduleItem[]>([]);
  const [tenderBlinkPaused, setTenderBlinkPaused] = useState<boolean>(() =>
    readTenderBlinkPausedPreference()
  );
  const handleToggleTenderBlink = useCallback(() => {
    setTenderBlinkPaused((prev) => {
      const next = !prev;
      writeTenderBlinkPausedPreference(next);
      return next;
    });
  }, []);
  const [localShowCancelled, setLocalShowCancelled] = useState<boolean>(() =>
    getShowCancelledTasksPreference()
  );
  const effectiveShowCancelled =
    showCancelledTasks !== undefined ? showCancelledTasks : localShowCancelled;
  const handleToggleCancelled = (next: boolean) => {
    if (onToggleShowCancelledTasks) {
      onToggleShowCancelledTasks(next);
    } else {
      setLocalShowCancelled(next);
      setShowCancelledTasksPreference(next);
    }
  };
  const [showCompletedTasks, setShowCompletedTasks] = useState<boolean>(() =>
    getShowCompletedTasksPreference()
  );
  const handleToggleCompleted = useCallback((next: boolean) => {
    setShowCompletedTasks(next);
    setShowCompletedTasksPreference(next);
  }, []);

  const canCreateTask = useMemo(() => {
    if (!currentUser) return true;
    const selectedProj = selectedProjectId
      ? projects.find((p) => p.id === selectedProjectId)
      : undefined;
    if (selectedProj) {
      return can(currentUser, 'tasks.edit', selectedProj);
    }
    return (
      can(currentUser, 'tasks.edit') ||
      canUserUseCompanyPermission(currentUser, 'tasks.edit') ||
      projects.some((p) => can(currentUser, 'tasks.edit', p))
    );
  }, [currentUser, projects, selectedProjectId]);

  const cancelledCount = useMemo(
    () =>
      tasks.filter(
        (t) => (!selectedProjectId || t.projectId === selectedProjectId) && isTaskCancelled(t)
      ).length,
    [tasks, selectedProjectId]
  );

  // Filter tasks based on selected project, priority, cancelled, and completed toggles
  const filteredTasks = useMemo(
    () =>
      filterGanttVisibleTasks(tasks, {
        selectedProjectId,
        priorityFilter,
        showCancelledTasks: effectiveShowCancelled,
        showCompletedTasks,
        taskStatuses: rawTaskStatuses,
      }),
    [
      tasks,
      selectedProjectId,
      priorityFilter,
      effectiveShowCancelled,
      showCompletedTasks,
      rawTaskStatuses,
    ]
  );

  const canViewContractors = useMemo(
    () => Boolean(contractorScheduleItemsProp !== undefined || canViewContractorsModule(currentUser)),
    [contractorScheduleItemsProp, currentUser]
  );

  const projectRevisionDigest = useMemo(
    () =>
      projects
        .map((p) => `${p.id}:${p.revision ?? 0}`)
        .sort()
        .join(','),
    [projects]
  );

  useEffect(() => {
    if (contractorScheduleItemsProp !== undefined) {
      setContractorScheduleLoaded(true);
      return;
    }
    if (!currentUser || !canViewContractorsModule(currentUser)) {
      setFetchedContractorItems([]);
      setContractorScheduleLoaded(true);
      return;
    }
    setContractorScheduleLoaded(false);
    const controller = new AbortController();
    const qs = selectedProjectId ? `?projectId=${encodeURIComponent(selectedProjectId)}` : '';
    fetch(`/api/contractors/schedule${qs}`, {
      credentials: 'same-origin',
      signal: controller.signal,
    })
      .then(async (res) => {
        if (controller.signal.aborted) return;
        if (!res.ok) {
          setFetchedContractorItems([]);
          setContractorScheduleLoaded(true);
          return;
        }
        const data = await res.json().catch(() => null);
        if (controller.signal.aborted) return;
        setFetchedContractorItems(Array.isArray(data?.items) ? data.items : []);
        setContractorScheduleLoaded(true);
      })
      .catch((err: any) => {
        if (controller.signal.aborted || err?.name === 'AbortError') return;
        setFetchedContractorItems([]);
        setContractorScheduleLoaded(true);
      });
    return () => controller.abort();
  }, [contractorScheduleItemsProp, currentUser, selectedProjectId, stateRevision, projectRevisionDigest]);

  const allContractorItems = contractorScheduleItemsProp ?? fetchedContractorItems;

  const effectiveCanViewTenders = useMemo(() => {
    if (tenderScheduleItemsProp !== undefined) return true;
    if (canViewTendersProp !== undefined) return canViewTendersProp;
    return canAccessTenders(currentUser);
  }, [tenderScheduleItemsProp, canViewTendersProp, currentUser]);

  useEffect(() => {
    if (tenderScheduleItemsProp !== undefined) return;
    if (!currentUser || !effectiveCanViewTenders) {
      setFetchedTenderItems([]);
      return;
    }
    const controller = new AbortController();
    fetch('/api/tenders/schedule', {
      credentials: 'same-origin',
      signal: controller.signal,
    })
      .then(async (res) => {
        if (controller.signal.aborted) return;
        if (!res.ok) {
          setFetchedTenderItems([]);
          return;
        }
        const data = await res.json().catch(() => null);
        if (controller.signal.aborted) return;
        setFetchedTenderItems(Array.isArray(data?.items) ? data.items : []);
      })
      .catch((err: any) => {
        if (controller.signal.aborted || err?.name === 'AbortError') return;
        setFetchedTenderItems([]);
      });
    return () => controller.abort();
  }, [tenderScheduleItemsProp, currentUser, effectiveCanViewTenders, stateRevision]);

  const visibleTenderItems = useMemo(
    () => (effectiveCanViewTenders ? tenderScheduleItemsProp ?? fetchedTenderItems : []),
    [effectiveCanViewTenders, tenderScheduleItemsProp, fetchedTenderItems]
  );

  const orderScheduleNodes = useMemo<ContractorOrderScheduleNode[]>(() => {
    const byCostId = new Map<string, ContractorOrderScheduleNode>();
    for (const ci of allContractorItems) {
      if (!ci || !ci.costId || byCostId.has(ci.costId)) continue;
      byCostId.set(ci.costId, {
        costId: ci.costId,
        projectId: ci.projectId,
        title: ci.title,
        contractorName: ci.contractorName,
        ...(ci.orderStatus ? { orderStatus: ci.orderStatus } : {}),
        ...(ci.isPaid !== undefined ? { isPaid: ci.isPaid } : {}),
        ...(ci.orderedAt ? { orderedAt: ci.orderedAt } : {}),
        ...(ci.deliveryDueDate ? { deliveryDueDate: ci.deliveryDueDate } : {}),
        ...(ci.blockingTaskIds && ci.blockingTaskIds.length > 0
          ? { blockingTaskIds: ci.blockingTaskIds }
          : {}),
      });
    }
    return Array.from(byCostId.values());
  }, [allContractorItems]);

  const projectRevisionsById = useMemo<Record<string, number>>(() => {
    const map: Record<string, number> = {};
    for (const p of projects) {
      if (p && p.id && typeof p.revision === 'number') {
        map[p.id] = p.revision;
      }
    }
    return map;
  }, [projects]);

  const visibleProjectIds = useMemo(
    () => new Set(projects.map((p) => p.id)),
    [projects]
  );

  const scopedContractorItems = useMemo(() => {
    return allContractorItems.filter((item) => {
      if (selectedProjectId && item.projectId !== selectedProjectId) return false;
      if (!visibleProjectIds.has(item.projectId)) return false;
      return true;
    });
  }, [allContractorItems, selectedProjectId, visibleProjectIds]);

  const completedContractorOrderKeys = useMemo(
    () => collectCompletedContractorOrderKeys(allContractorItems),
    [allContractorItems]
  );

  const completedCounts = useMemo(
    () =>
      countGanttCompletedItems({
        tasks,
        contractorItems: scopedContractorItems,
        selectedProjectId,
        canViewContractors,
        taskStatuses: rawTaskStatuses,
      }),
    [tasks, scopedContractorItems, selectedProjectId, canViewContractors, rawTaskStatuses]
  );

  const visibleContractorItems = useMemo(
    () =>
      filterGanttVisibleContractorItems(scopedContractorItems, {
        showContractorItems,
        priorityFilter,
        showCompletedTasks,
        completedOrderKeys: completedContractorOrderKeys,
      }),
    [
      scopedContractorItems,
      showContractorItems,
      priorityFilter,
      showCompletedTasks,
      completedContractorOrderKeys,
    ]
  );

  const contractorItemsByProject = useMemo(() => {
    const map = new Map<string, ContractorScheduleItem[]>();
    for (const item of visibleContractorItems) {
      const list = map.get(item.projectId);
      if (list) list.push(item);
      else map.set(item.projectId, [item]);
    }
    return map;
  }, [visibleContractorItems]);

  const ganttRows = useMemo(() => {
    type GanttRowEntry =
      | { kind: 'task'; task: Task }
      | { kind: 'contractor'; item: ContractorScheduleItem };
    const rows: GanttRowEntry[] = [];
    const lastTaskIndexByProject = new Map<string, number>();
    filteredTasks.forEach((task, idx) => {
      lastTaskIndexByProject.set(task.projectId, idx);
    });
    const insertedProjects = new Set<string>();
    filteredTasks.forEach((task, idx) => {
      rows.push({ kind: 'task', task });
      if (lastTaskIndexByProject.get(task.projectId) === idx) {
        const cItems = contractorItemsByProject.get(task.projectId);
        if (cItems && cItems.length > 0) {
          insertedProjects.add(task.projectId);
          for (const item of cItems) {
            rows.push({ kind: 'contractor', item });
          }
        }
      }
    });
    // Projekty bez zadań w bieżącym filtrze (np. gdy priorityFilter === 'all' i są same zamówienia)
    for (const [projectId, cItems] of contractorItemsByProject.entries()) {
      if (insertedProjects.has(projectId)) continue;
      for (const item of cItems) {
        rows.push({ kind: 'contractor', item });
      }
    }
    return rows;
  }, [filteredTasks, contractorItemsByProject]);

  const todayStr = getTodayIso();
  const todayDate = useMemo(() => parseIsoDate(todayStr), [todayStr]);

  // Determine timeline boundary dates
  const { minDate, maxDate, totalDays, daysList, monthsList } = useMemo(() => {
    let earliest = new Date(todayDate.getTime());
    let latest = new Date(todayDate.getTime());

    filteredTasks.forEach((t) => {
      if (t.startDate) {
        const s = parseIsoDate(t.startDate);
        if (s < earliest) earliest = s;
        if (s > latest) latest = s;
      }
      if (t.dueDate) {
        const e = parseIsoDate(t.dueDate);
        if (e < earliest) earliest = e;
        if (e > latest) latest = e;
      }
      if (Array.isArray(t.events)) {
        t.events.forEach((ev) => {
          if (ev && isValidEventDate(ev.date)) {
            const evDate = parseIsoDate(ev.date);
            if (evDate < earliest) earliest = evDate;
            if (evDate > latest) latest = evDate;
          }
          if (ev && isValidEventDate(ev.dueDate)) {
            const dueDt = parseIsoDate(ev.dueDate);
            if (dueDt < earliest) earliest = dueDt;
            if (dueDt > latest) latest = dueDt;
          }
        });
      }
    });

    visibleContractorItems.forEach((ci) => {
      if (ci.startDate) {
        const s = parseIsoDate(ci.startDate);
        if (s < earliest) earliest = s;
        if (s > latest) latest = s;
      }
      if (ci.dueDate) {
        const e = parseIsoDate(ci.dueDate);
        if (e < earliest) earliest = e;
        if (e > latest) latest = e;
      }
    });

    const maxTenderHorizonMs = 180 * 24 * 60 * 60 * 1000;
    visibleTenderItems.forEach((ti) => {
      ti.dates.forEach((m) => {
        const d = parseIsoDate(m.date);
        if (Math.abs(d.getTime() - todayDate.getTime()) <= maxTenderHorizonMs) {
          if (d < earliest) earliest = d;
          if (d > latest) latest = d;
        }
      });
    });

    // min: początek miesiąca przed najwcześniejszą datą lub dziś
    const minD = new Date(earliest.getFullYear(), earliest.getMonth() - 1, 1);

    // max: koniec miesiąca po najpóźniejszej dacie
    const maxD = new Date(latest.getFullYear(), latest.getMonth() + 2, 0);

    const days: { date: Date; dateStr: string; dayNum: number; dayName: string; isWeekend: boolean; isHoliday?: boolean }[] = [];
    const monthsMap = new Map<string, { label: string; daysCount: number }>();

    const cur = new Date(minD.getFullYear(), minD.getMonth(), minD.getDate(), 12, 0, 0);
    const endTarget = new Date(maxD.getFullYear(), maxD.getMonth(), maxD.getDate(), 12, 0, 0);

    while (cur <= endTarget) {
      const year = cur.getFullYear();
      const month = String(cur.getMonth() + 1).padStart(2, '0');
      const day = String(cur.getDate()).padStart(2, '0');
      const dateStr = `${year}-${month}-${day}`;
      const dayOfWeek = cur.getDay();

      const dayNames = ['Nd', 'Pn', 'Wt', 'Śr', 'Cz', 'Pt', 'So'];
      const isHoliday = isPolishHoliday(cur);
      days.push({
        date: new Date(cur),
        dateStr,
        dayNum: cur.getDate(),
        dayName: dayNames[dayOfWeek],
        isWeekend: dayOfWeek === 0 || dayOfWeek === 6,
        isHoliday,
      });

      const monthKey = `${year}-${month}`;
      const monthPolishNames = [
        'Styczeń', 'Luty', 'Marzec', 'Kwiecień', 'Maj', 'Czerwiec',
        'Lipiec', 'Sierpień', 'Wrzesień', 'Październik', 'Listopad', 'Grudzień'
      ];
      const monthLabel = `${monthPolishNames[cur.getMonth()]} ${year}`;

      if (!monthsMap.has(monthKey)) {
        monthsMap.set(monthKey, { label: monthLabel, daysCount: 1 });
      } else {
        const item = monthsMap.get(monthKey)!;
        item.daysCount += 1;
      }

      cur.setDate(cur.getDate() + 1);
    }

    return {
      minDate: minD,
      maxDate: maxD,
      totalDays: days.length,
      daysList: days,
      monthsList: Array.from(monthsMap.values()),
    };
  }, [filteredTasks, visibleContractorItems, visibleTenderItems, todayDate]);

  const todayIdx = daysList.findIndex((d) => d.dateStr === todayStr);
  const todayOffsetDays = todayIdx !== -1 ? todayIdx : Math.floor(
    (todayDate.getTime() - minDate.getTime()) / (1000 * 60 * 60 * 24)
  );
  const todayPercent = totalDays > 0 ? (todayOffsetDays / totalDays) * 100 : 0;

  const todayPolishMonthsShort = [
    'sty', 'lut', 'mar', 'kwi', 'maj', 'cze',
    'lip', 'sie', 'wrz', 'paź', 'lis', 'gru'
  ];
  const todayLabel = `Dziś (${todayDate.getDate()} ${todayPolishMonthsShort[todayDate.getMonth()]})`;

  const dayColWidth = zoomLevel === 'days' ? 38 : 22;
  const chartWidthPx = Math.max(860, totalDays * dayColWidth);

  const ganttRootRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const todayLineRef = useRef<HTMLDivElement>(null);
  const wheelHandlerTracesRef = useRef<WeakMap<Event, WheelHandlerTrace>>(new WeakMap());
  const debugWheelEnabled = useMemo(() => {
    if (typeof window === 'undefined') return false;
    return isWheelDebugEnabled(window.location.search);
  }, []);

  const scrollTimelineToDate = useCallback(
    (dateStr: string, behavior: ScrollBehavior = 'smooth') => {
      const container = scrollContainerRef.current;
      if (!container || totalDays <= 0) return;
      const idx = daysList.findIndex((d) => d.dateStr === dateStr);
      const offsetDays =
        idx !== -1
          ? idx
          : Math.floor(
              (parseIsoDate(dateStr).getTime() - minDate.getTime()) / (1000 * 60 * 60 * 24)
            );
      const clampedOffset = Math.max(0, Math.min(totalDays, offsetDays));
      const targetPx = (clampedOffset / totalDays) * chartWidthPx;
      const timelineViewportWidth = Math.max(100, container.clientWidth - LEFT_COL_WIDTH);
      const targetScroll = Math.max(0, targetPx - timelineViewportWidth / 2);
      container.scrollTo({ left: targetScroll, behavior });
    },
    [chartWidthPx, daysList, minDate, totalDays]
  );

  const hasActivePendingFocus = Boolean(pendingFocusContractorOrder);
  const skipAutoScrollTodayRef = useRef<boolean>(hasActivePendingFocus);

  useEffect(() => {
    if (skipAutoScrollTodayRef.current || pendingFocusContractorOrder) return;
    const timer = setTimeout(() => {
      scrollTimelineToDate(todayStr, 'auto');
    }, 60);
    return () => clearTimeout(timer);
  }, [scrollTimelineToDate, todayStr, pendingFocusContractorOrder]);

  useEffect(() => {
    if (!pendingFocusContractorOrder) return;
    skipAutoScrollTodayRef.current = true;
    setShowContractorItems(true);
    setPriorityFilter('all');
    if (!contractorScheduleLoaded) return;

    const { projectId, costId } = pendingFocusContractorOrder;
    const isTargetCompleted = scopedContractorItems.some(
      (item) =>
        item.projectId === projectId &&
        item.costId === costId &&
        completedContractorOrderKeys.has(getContractorOrderKey(item))
    );
    if (isTargetCompleted && !showCompletedTasks) {
      handleToggleCompleted(true);
      return;
    }

    const matches = visibleContractorItems.filter(
      (item) => item.projectId === projectId && item.costId === costId
    );
    if (matches.length === 0) {
      // Jeśli filtr priorytetu lub toggle właśnie się przełącza, daj jeszcze jeden render
      if (!showContractorItems || priorityFilter !== 'all' || (isTargetCompleted && !showCompletedTasks)) {
        return;
      }
      onConsumePendingFocusContractorOrder?.();
      onOrderNotInGantt?.(projectId, costId);
      return;
    }

    const preferred =
      matches.find((m) => m.kind === 'execution') ||
      matches.find((m) => m.kind === 'completed') ||
      matches.find((m) => m.kind === 'delivered') ||
      matches[0];

    let innerRafId: number | null = null;
    const outerRafId = window.requestAnimationFrame(() => {
      innerRafId = window.requestAnimationFrame(() => {
        setHighlightedContractorItemId(preferred.id);
        const prefersReducedMotion =
          typeof window.matchMedia === 'function' &&
          window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        const behavior: ScrollBehavior = prefersReducedMotion ? 'auto' : 'smooth';

        const container = scrollContainerRef.current;
        const rowEl = ganttRootRef.current?.querySelector<HTMLElement>(
          `[data-testid="gantt-contractor-row"][data-contractor-item-id="${preferred.id.replace(/["\\]/g, '\\$&')}"]`
        );
        if (container && totalDays > 0) {
          const idx = daysList.findIndex((d) => d.dateStr === preferred.startDate);
          const offsetDays =
            idx !== -1
              ? idx
              : Math.floor(
                  (parseIsoDate(preferred.startDate).getTime() - minDate.getTime()) /
                    (1000 * 60 * 60 * 24)
                );
          const clampedOffset = Math.max(0, Math.min(totalDays, offsetDays));
          const targetPx = (clampedOffset / totalDays) * chartWidthPx;
          const timelineViewportWidth = Math.max(100, container.clientWidth - LEFT_COL_WIDTH);
          const targetLeft = Math.max(0, targetPx - timelineViewportWidth / 2);

          let targetTop = container.scrollTop;
          if (rowEl) {
            const containerRect = container.getBoundingClientRect();
            const rowRect = rowEl.getBoundingClientRect();
            const relTop = rowRect.top - containerRect.top + container.scrollTop;
            const visibleH = Math.max(ROW_HEIGHT, container.clientHeight - HEADER_HEIGHT);
            targetTop = Math.max(0, relTop - HEADER_HEIGHT - (visibleH - rowRect.height) / 2);
          }
          container.scrollTo({ left: targetLeft, top: targetTop, behavior });
        } else if (rowEl) {
          rowEl.scrollIntoView({ behavior, block: 'center' });
        }

        if (rowEl) {
          const focusBtn = rowEl.querySelector<HTMLButtonElement>('button');
          focusBtn?.focus({ preventScroll: true });
        }

        if (contractorHighlightTimerRef.current !== null) {
          window.clearTimeout(contractorHighlightTimerRef.current);
        }
        contractorHighlightTimerRef.current = window.setTimeout(() => {
          setHighlightedContractorItemId((prev) => (prev === preferred.id ? null : prev));
          contractorHighlightTimerRef.current = null;
        }, 4000);

        onConsumePendingFocusContractorOrder?.();
      });
    });

    return () => {
      window.cancelAnimationFrame(outerRafId);
      if (innerRafId !== null) window.cancelAnimationFrame(innerRafId);
    };
  }, [
    pendingFocusContractorOrder,
    contractorScheduleLoaded,
    scopedContractorItems,
    completedContractorOrderKeys,
    visibleContractorItems,
    showContractorItems,
    showCompletedTasks,
    handleToggleCompleted,
    priorityFilter,
    daysList,
    minDate,
    totalDays,
    chartWidthPx,
    onConsumePendingFocusContractorOrder,
    onOrderNotInGantt,
  ]);

  useEffect(() => {
    return () => {
      if (contractorHighlightTimerRef.current !== null) {
        window.clearTimeout(contractorHighlightTimerRef.current);
      }
    };
  }, []);

  const handleContainerKeyDown: React.KeyboardEventHandler<HTMLDivElement> = (e) => {
    const container = scrollContainerRef.current;
    if (!container || e.target !== e.currentTarget) return;

    const pageStep = Math.max(ROW_HEIGHT, container.clientHeight - HEADER_HEIGHT - ROW_HEIGHT);
    const horizontalStep = Math.max(60, dayColWidth * 3);

    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        container.scrollTop += ROW_HEIGHT;
        break;
      case 'ArrowUp':
        e.preventDefault();
        container.scrollTop -= ROW_HEIGHT;
        break;
      case 'ArrowRight':
        e.preventDefault();
        container.scrollLeft += horizontalStep;
        break;
      case 'ArrowLeft':
        e.preventDefault();
        container.scrollLeft -= horizontalStep;
        break;
      case 'PageDown':
        e.preventDefault();
        container.scrollTop += pageStep;
        break;
      case 'PageUp':
        e.preventDefault();
        container.scrollTop -= pageStep;
        break;
      case 'Home':
        e.preventDefault();
        container.scrollTop = 0;
        break;
      case 'End':
        e.preventDefault();
        container.scrollTop = container.scrollHeight;
        break;
      default:
        break;
    }
  };

  const dragSessionRef = useRef<ActiveDragSession | null>(null);
  const dragRafRef = useRef<number | null>(null);
  const pendingPointerRef = useRef<{ clientX: number; clientY: number } | null>(null);
  const suppressClickTaskIdRef = useRef<string | null>(null);
  const [dragOverlay, setDragOverlay] = useState<DragOverlayState | null>(null);
  const [pendingReschedule, setPendingReschedule] = useState<PendingRescheduleState | null>(null);

  const contractorDragSessionRef = useRef<{
    pointerId: number;
    item: ContractorScheduleItem;
    mode: GanttDragMode;
    originClientX: number;
    originScrollLeft: number;
    originStartDate: string;
    originDueDate: string;
    dayWidthPx: number;
    hasMovedBeyondThreshold: boolean;
    captureEl: HTMLElement | null;
  } | null>(null);
  const contractorDragRafRef = useRef<number | null>(null);
  const contractorPendingPointerRef = useRef<{ clientX: number; clientY: number } | null>(null);
  const suppressClickContractorIdRef = useRef<string | null>(null);
  const [contractorDragOverlay, setContractorDragOverlay] = useState<{
    itemId: string;
    mode: GanttDragMode;
    startDate: string;
    dueDate: string;
    durationDays: number;
    cursorX: number;
    cursorY: number;
  } | null>(null);
  const [pendingContractorEdit, setPendingContractorEdit] = useState<{
    item: ContractorScheduleItem;
    initialDates?: {
      orderedAt?: string;
      deliveryDueDate?: string;
      deliveredAt?: string;
      dueDate?: string;
    } | null;
    isFromDrag: boolean;
  } | null>(null);

  const cancelPendingRaf = useCallback(() => {
    if (dragRafRef.current !== null) {
      window.cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = null;
    }
    pendingPointerRef.current = null;
  }, []);

  const releaseCapture = useCallback((session: ActiveDragSession | null) => {
    if (!session?.captureEl) return;
    try {
      if (
        typeof session.captureEl.hasPointerCapture === 'function' &&
        session.captureEl.hasPointerCapture(session.pointerId)
      ) {
        session.captureEl.releasePointerCapture(session.pointerId);
      }
    } catch {
      // Ignore synthetic pointer capture release errors
    }
  }, []);

  const cancelActiveDrag = useCallback(() => {
    cancelPendingRaf();
    const session = dragSessionRef.current;
    dragSessionRef.current = null;
    releaseCapture(session);
    setDragOverlay(null);
  }, [cancelPendingRaf, releaseCapture]);

  useEffect(() => {
    return () => {
      cancelPendingRaf();
      releaseCapture(dragSessionRef.current);
      dragSessionRef.current = null;
    };
  }, [cancelPendingRaf, releaseCapture]);

  const cancelContractorDrag = useCallback(() => {
    if (contractorDragRafRef.current !== null) {
      window.cancelAnimationFrame(contractorDragRafRef.current);
      contractorDragRafRef.current = null;
    }
    contractorPendingPointerRef.current = null;
    const session = contractorDragSessionRef.current;
    contractorDragSessionRef.current = null;
    if (session?.captureEl) {
      try {
        if (
          typeof session.captureEl.hasPointerCapture === 'function' &&
          session.captureEl.hasPointerCapture(session.pointerId)
        ) {
          session.captureEl.releasePointerCapture(session.pointerId);
        }
      } catch {
        // Ignore synthetic capture release errors
      }
    }
    setContractorDragOverlay(null);
  }, []);

  useEffect(() => {
    if (!dragOverlay && !contractorDragOverlay) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (dragOverlay) cancelActiveDrag();
        if (contractorDragOverlay) cancelContractorDrag();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [dragOverlay, contractorDragOverlay, cancelActiveDrag, cancelContractorDrag]);

  // Jeden nie-pasywny listener kółka na głównym elemencie wykresu Gantta (P131, P134, P144)
  const wheelRemainderXRef = useRef<number>(0);
  useEffect(() => {
    const rootEl = ganttRootRef.current;
    if (!rootEl) return;

    const recordTrace = (event: WheelEvent, trace: WheelHandlerTrace) => {
      if (debugWheelEnabled) {
        wheelHandlerTracesRef.current.set(event, trace);
      }
    };

    const handleWheel = (e: WheelEvent) => {
      const container = scrollContainerRef.current;
      if (!container) return;

      const beforeLeft = container.scrollLeft;
      const maxScrollLeft = Math.max(0, container.scrollWidth - container.clientWidth);
      const legacyEvent = e as WheelEvent & { wheelDeltaX?: number; axis?: number };
      const result = computeHorizontalWheelDelta({
        deltaX: e.deltaX,
        deltaY: e.deltaY,
        deltaMode: e.deltaMode,
        shiftKey: e.shiftKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        wheelDeltaX: legacyEvent.wheelDeltaX,
        axis: legacyEvent.axis,
        detail: e.detail,
        lineHeightPx: 16,
        pageSizePx: container.clientWidth,
        scrollLeft: beforeLeft,
        scrollWidth: container.scrollWidth,
        clientWidth: container.clientWidth,
      });

      if (!result.shouldPreventDefault) {
        wheelRemainderXRef.current = 0;
        let reason = 'pionowe / brak ruchu';
        if (e.ctrlKey || e.metaKey) {
          reason = 'zoom (ctrl/meta)';
        } else if (maxScrollLeft <= 0) {
          reason = 'brak przepełnienia poziomego';
        } else if (
          e.deltaX !== 0 ||
          (legacyEvent.wheelDeltaX !== undefined && legacyEvent.wheelDeltaX !== 0) ||
          (legacyEvent.axis === 1 && e.detail !== 0) ||
          (e.shiftKey && e.deltaY !== 0)
        ) {
          reason = 'na krawędzi osi czasu';
        }
        recordTrace(e, {
          handled: false,
          reason,
          beforeScrollLeft: beforeLeft,
          afterScrollLeft: container.scrollLeft,
          deltaLeft: 0,
        });
        return;
      }

      const combinedDeltaX =
        Math.sign(result.deltaLeft) === Math.sign(wheelRemainderXRef.current)
          ? result.deltaLeft + wheelRemainderXRef.current
          : result.deltaLeft;
      const stepLeft = Math.trunc(combinedDeltaX);
      if (stepLeft === 0) {
        wheelRemainderXRef.current = combinedDeltaX;
        recordTrace(e, {
          handled: true,
          reason: 'akumulacja ułamkowa',
          beforeScrollLeft: beforeLeft,
          afterScrollLeft: container.scrollLeft,
          deltaLeft: 0,
        });
        return;
      }

      wheelRemainderXRef.current = combinedDeltaX - stepLeft;
      const targetLeft = Math.max(0, Math.min(maxScrollLeft, beforeLeft + stepLeft));
      if (targetLeft === beforeLeft) {
        wheelRemainderXRef.current = 0;
        recordTrace(e, {
          handled: false,
          reason: 'na krawędzi osi czasu',
          beforeScrollLeft: beforeLeft,
          afterScrollLeft: container.scrollLeft,
          deltaLeft: 0,
        });
        return;
      }

      if (e.cancelable) e.preventDefault();
      container.scrollLeft = targetLeft;
      if (result.verticalDeltaPx !== 0) {
        container.scrollTop += result.verticalDeltaPx;
      }
      recordTrace(e, {
        handled: true,
        reason: e.shiftKey && e.deltaX === 0 ? 'Shift+deltaY' : 'poziome deltaX',
        beforeScrollLeft: beforeLeft,
        afterScrollLeft: container.scrollLeft,
        deltaLeft: targetLeft - beforeLeft,
      });
    };

    rootEl.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      wheelRemainderXRef.current = 0;
      rootEl.removeEventListener('wheel', handleWheel);
    };
  }, [debugWheelEnabled]);

  const handleBarPointerDown = useCallback(
    (e: React.PointerEvent<HTMLElement>, task: Task, mode: GanttDragMode) => {
      if (
        e.button !== 0 ||
        pendingReschedule ||
        isTaskCancelled(task) ||
        isTaskLocked(task, orderedStatuses) !== null
      ) {
        return;
      }
      e.stopPropagation();
      const target = e.currentTarget;
      const cellEl = target.closest('[data-testid="gantt-timeline-cell"]') as HTMLElement | null;
      const measuredCellWidth = cellEl ? cellEl.getBoundingClientRect().width : 0;
      const effectiveDayWidthPx =
        totalDays > 0 && measuredCellWidth > 0 ? measuredCellWidth / totalDays : dayColWidth;

      try {
        if (typeof target.setPointerCapture === 'function') {
          target.setPointerCapture(e.pointerId);
        }
      } catch {
        // Ignore synthetic pointer capture errors
      }

      const originStart = task.startDate;
      const originDue = task.dueDate;
      const originDuration = calculateDurationDays(originStart, originDue);

      dragSessionRef.current = {
        pointerId: e.pointerId,
        task,
        mode,
        originClientX: e.clientX,
        originClientY: e.clientY,
        originScrollLeft: scrollContainerRef.current?.scrollLeft ?? 0,
        originStartDate: originStart,
        originDueDate: originDue,
        dayWidthPx: effectiveDayWidthPx,
        hasMovedBeyondThreshold: false,
        captureEl: target,
      };

      setDragOverlay({
        taskId: task.id,
        mode,
        startDate: originStart,
        dueDate: originDue,
        durationDays: originDuration,
        cursorX: e.clientX,
        cursorY: e.clientY,
      });
    },
    [dayColWidth, orderedStatuses, pendingReschedule, totalDays]
  );

  const handleBarPointerMove = useCallback((e: React.PointerEvent<HTMLElement>) => {
    const session = dragSessionRef.current;
    if (!session || session.pointerId !== e.pointerId) return;
    e.stopPropagation();

    const currentScrollLeft = scrollContainerRef.current?.scrollLeft ?? session.originScrollLeft;
    const deltaPx = e.clientX - session.originClientX + (currentScrollLeft - session.originScrollLeft);
    if (Math.abs(deltaPx) >= 4) {
      session.hasMovedBeyondThreshold = true;
    }

    pendingPointerRef.current = { clientX: e.clientX, clientY: e.clientY };
    if (dragRafRef.current !== null) return;

    dragRafRef.current = window.requestAnimationFrame(() => {
      dragRafRef.current = null;
      const active = dragSessionRef.current;
      const latest = pendingPointerRef.current;
      pendingPointerRef.current = null;
      if (!active || !latest) return;

      const latestScrollLeft = scrollContainerRef.current?.scrollLeft ?? active.originScrollLeft;
      const totalDeltaPx =
        latest.clientX - active.originClientX + (latestScrollLeft - active.originScrollLeft);
      const deltaDays = pixelsToDeltaDays(totalDeltaPx, active.dayWidthPx);
      const range = computeDraggedDateRange(
        active.originStartDate,
        active.originDueDate,
        active.mode,
        deltaDays
      );

      setDragOverlay({
        taskId: active.task.id,
        mode: active.mode,
        startDate: range.startDate,
        dueDate: range.dueDate,
        durationDays: range.durationDays,
        cursorX: latest.clientX,
        cursorY: latest.clientY,
      });
    });
  }, []);

  const handleBarPointerUp = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      const session = dragSessionRef.current;
      if (!session || session.pointerId !== e.pointerId) return;
      e.stopPropagation();
      cancelPendingRaf();
      dragSessionRef.current = null;
      releaseCapture(session);

      const currentScrollLeft = scrollContainerRef.current?.scrollLeft ?? session.originScrollLeft;
      const deltaPx =
        e.clientX - session.originClientX + (currentScrollLeft - session.originScrollLeft);
      if (Math.abs(deltaPx) >= 4) {
        session.hasMovedBeyondThreshold = true;
      }

      const deltaDays = pixelsToDeltaDays(deltaPx, session.dayWidthPx);
      const range = computeDraggedDateRange(
        session.originStartDate,
        session.originDueDate,
        session.mode,
        deltaDays
      );

      setDragOverlay(null);

      if (session.hasMovedBeyondThreshold) {
        suppressClickTaskIdRef.current = session.task.id;
        window.setTimeout(() => {
          if (suppressClickTaskIdRef.current === session.task.id) {
            suppressClickTaskIdRef.current = null;
          }
        }, 0);
      }

      // Zmiana 0 dni nie otwiera okna
      if (
        range.startDate === session.originStartDate &&
        range.dueDate === session.originDueDate
      ) {
        return;
      }

      setPendingReschedule({
        task: session.task,
        startDate: range.startDate,
        dueDate: range.dueDate,
      });
    },
    [cancelPendingRaf, releaseCapture]
  );

  const handleBarPointerCancel = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      const session = dragSessionRef.current;
      if (!session || session.pointerId !== e.pointerId) return;
      cancelActiveDrag();
    },
    [cancelActiveDrag]
  );

  const handleContractorPointerDown = useCallback(
    (
      e: React.PointerEvent<HTMLElement>,
      item: ContractorScheduleItem,
      mode: GanttDragMode
    ) => {
      if (e.button !== 0 || pendingReschedule || pendingContractorEdit) return;
      if (
        item.isLocked ||
        item.kind === 'completed' ||
        item.kind === 'paid' ||
        !onSaveContractorSchedule
      ) {
        return;
      }
      e.stopPropagation();
      const target = e.currentTarget;
      const cellEl = target.closest('[data-testid="gantt-timeline-cell"]') as HTMLElement | null;
      const effectiveDayWidthPx =
        cellEl && totalDays > 0 ? cellEl.getBoundingClientRect().width / totalDays : dayColWidth;
      try {
        if (typeof target.setPointerCapture === 'function') {
          target.setPointerCapture(e.pointerId);
        }
      } catch {
        // Ignore synthetic pointer capture errors
      }
      const originStart = item.startDate;
      const originDue = item.isPoint ? item.startDate : item.dueDate;
      const originDuration = calculateDurationDays(originStart, originDue);
      contractorDragSessionRef.current = {
        pointerId: e.pointerId,
        item,
        mode,
        originClientX: e.clientX,
        originScrollLeft: scrollContainerRef.current?.scrollLeft ?? 0,
        originStartDate: originStart,
        originDueDate: originDue,
        dayWidthPx: effectiveDayWidthPx,
        hasMovedBeyondThreshold: false,
        captureEl: target,
      };
      setContractorDragOverlay({
        itemId: item.id,
        mode,
        startDate: originStart,
        dueDate: originDue,
        durationDays: originDuration,
        cursorX: e.clientX,
        cursorY: e.clientY,
      });
    },
    [dayColWidth, onSaveContractorSchedule, pendingContractorEdit, pendingReschedule, totalDays]
  );

  const handleContractorPointerMove = useCallback((e: React.PointerEvent<HTMLElement>) => {
    const session = contractorDragSessionRef.current;
    if (!session || session.pointerId !== e.pointerId) return;
    e.stopPropagation();
    const currentScrollLeft = scrollContainerRef.current?.scrollLeft ?? session.originScrollLeft;
    const deltaPx = e.clientX - session.originClientX + (currentScrollLeft - session.originScrollLeft);
    if (Math.abs(deltaPx) >= 4) {
      session.hasMovedBeyondThreshold = true;
    }
    contractorPendingPointerRef.current = { clientX: e.clientX, clientY: e.clientY };
    if (contractorDragRafRef.current !== null) return;
    contractorDragRafRef.current = window.requestAnimationFrame(() => {
      contractorDragRafRef.current = null;
      const active = contractorDragSessionRef.current;
      const latest = contractorPendingPointerRef.current;
      contractorPendingPointerRef.current = null;
      if (!active || !latest) return;
      const latestScrollLeft = scrollContainerRef.current?.scrollLeft ?? active.originScrollLeft;
      const totalDeltaPx =
        latest.clientX - active.originClientX + (latestScrollLeft - active.originScrollLeft);
      const deltaDays = pixelsToDeltaDays(totalDeltaPx, active.dayWidthPx);
      const range = computeDraggedDateRange(
        active.originStartDate,
        active.originDueDate,
        active.mode,
        deltaDays
      );
      setContractorDragOverlay({
        itemId: active.item.id,
        mode: active.mode,
        startDate: range.startDate,
        dueDate: range.dueDate,
        durationDays: range.durationDays,
        cursorX: latest.clientX,
        cursorY: latest.clientY,
      });
    });
  }, []);

  const handleContractorPointerUp = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      const session = contractorDragSessionRef.current;
      if (!session || session.pointerId !== e.pointerId) return;
      e.stopPropagation();
      const currentScrollLeft = scrollContainerRef.current?.scrollLeft ?? session.originScrollLeft;
      const deltaPx =
        e.clientX - session.originClientX + (currentScrollLeft - session.originScrollLeft);
      if (Math.abs(deltaPx) >= 4) {
        session.hasMovedBeyondThreshold = true;
      }
      const deltaDays = pixelsToDeltaDays(deltaPx, session.dayWidthPx);
      const range = computeDraggedDateRange(
        session.originStartDate,
        session.originDueDate,
        session.mode,
        deltaDays
      );
      cancelContractorDrag();

      if (session.hasMovedBeyondThreshold) {
        suppressClickContractorIdRef.current = session.item.id;
        window.setTimeout(() => {
          if (suppressClickContractorIdRef.current === session.item.id) {
            suppressClickContractorIdRef.current = null;
          }
        }, 0);
      }

      if (
        range.startDate === session.originStartDate &&
        range.dueDate === session.originDueDate
      ) {
        return;
      }

      const item = session.item;
      let initialDates: {
        orderedAt?: string;
        deliveryDueDate?: string;
        deliveredAt?: string;
        dueDate?: string;
      } = {};
      if (item.kind === 'execution') {
        if (item.missingDate === 'orderedAt') {
          initialDates = { deliveryDueDate: range.dueDate };
        } else if (item.missingDate === 'deliveryDueDate') {
          initialDates = { orderedAt: range.startDate };
        } else {
          initialDates = { orderedAt: range.startDate, deliveryDueDate: range.dueDate };
        }
      } else if (item.kind === 'delivered') {
        initialDates = { deliveredAt: range.startDate };
      } else if (item.kind === 'payment_due' || item.kind === 'quotation_due') {
        initialDates = { dueDate: range.startDate };
      }

      setPendingContractorEdit({ item, initialDates, isFromDrag: true });
    },
    [cancelContractorDrag]
  );

  const handleContractorPointerCancel = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      const session = contractorDragSessionRef.current;
      if (!session || session.pointerId !== e.pointerId) return;
      cancelContractorDrag();
    },
    [cancelContractorDrag]
  );

  const handleAcceptReschedule = useCallback(
    async (
      taskId: string,
      startDate: string,
      dueDate: string,
      expectedRevisions: Record<string, number>,
      expectedProjectRevisions?: Record<string, number>
    ): Promise<FormSubmitResult<Task>> => {
      if (!onRescheduleTask) {
        return { ok: false, error: 'Zapis terminów nie jest dostępny.' };
      }
      const targetTask = tasks.find((t) => t.id === taskId);
      return onRescheduleTask(taskId, startDate, dueDate, {
        baseRevision: targetTask?.revision,
        expectedRevisions,
        ...(expectedProjectRevisions ? { expectedProjectRevisions } : {}),
      });
    },
    [onRescheduleTask, tasks]
  );

  const activePreviewSource = dragOverlay
    ? {
        taskId: dragOverlay.taskId,
        startDate: dragOverlay.startDate,
        dueDate: dragOverlay.dueDate,
      }
    : pendingReschedule
      ? {
          taskId: pendingReschedule.task.id,
          startDate: pendingReschedule.startDate,
          dueDate: pendingReschedule.dueDate,
        }
      : null;

  const activePreview = useMemo(() => {
    if (!activePreviewSource) return null;
    return buildGanttReschedulePreview(
      tasks,
      activePreviewSource.taskId,
      activePreviewSource.startDate,
      activePreviewSource.dueDate,
      orderedStatuses,
      orderScheduleNodes
    );
  }, [activePreviewSource, tasks, orderedStatuses, orderScheduleNodes]);

  const isDragging = Boolean(dragOverlay || contractorDragOverlay);

  useEffect(() => {
    if (isDragging) {
      setTaskTooltip(null);
    }
  }, [isDragging]);

  useEffect(() => {
    if (!taskTooltip) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setTaskTooltip(null);
      }
    };
    const handleScrollOrResize = () => {
      setTaskTooltip(null);
    };
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleScrollOrResize);
    window.addEventListener('scroll', handleScrollOrResize, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleScrollOrResize);
      window.removeEventListener('scroll', handleScrollOrResize, true);
    };
  }, [taskTooltip]);

  const handleTaskItemFocus = (e: React.FocusEvent<HTMLElement>) => {
    const el = e.currentTarget;
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  };

  const getPriorityBadge = (priority: Priority) => {
    switch (priority) {
      case 'critical':
        return <span className="text-red-700 dark:text-red-400 font-semibold text-xs">Krytyczny</span>;
      case 'high':
        return <span className="text-amber-700 dark:text-amber-400 font-medium text-xs">Wysoki</span>;
      case 'normal':
        return <span className="text-blue-700 dark:text-blue-400 font-medium text-xs">Normalny</span>;
      case 'low':
        return <span className="text-slate-600 dark:text-slate-400 text-xs">Niski</span>;
    }
  };

  const getTypeIcon = (type: string) => {
    switch (type) {
      case 'milestone':
        return <Diamond className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 fill-amber-500" aria-hidden="true" />;
      case 'bug':
        return <Bug className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400" aria-hidden="true" />;
      case 'feature':
        return <Sparkles className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" aria-hidden="true" />;
      case 'phase':
        return <Layers className="w-3.5 h-3.5 text-slate-700 dark:text-slate-300" aria-hidden="true" />;
      default:
        return <CheckCircle2 className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400" aria-hidden="true" />;
    }
  };

  return (
    <ViewShell
      rootRef={ganttRootRef}
      testId="gantt-root"
      label="Harmonogram Gantta"
      contentMode="custom"
      activeFiltersCount={
        (priorityFilter !== 'all' ? 1 : 0) +
        (!effectiveShowCancelled ? 1 : 0) +
        (!showCompletedTasks ? 1 : 0)
      }
      className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg shadow-sm overflow-hidden transition-colors !gap-0"
      headerClassName="p-3 sm:p-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/70"
      header={
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2 sm:gap-3">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 uppercase tracking-wider">
                Harmonogram Gantta & Drzewo Zależności
              </span>
              <span className="text-slate-500 dark:text-slate-400" aria-hidden="true">·</span>
              <span className="text-xs text-slate-600 dark:text-slate-400 font-mono tabular-nums">{filteredTasks.length} zadań</span>
              {visibleContractorItems.length > 0 && (
                <>
                  <span className="text-slate-500 dark:text-slate-400" aria-hidden="true">·</span>
                  <span className="text-xs text-orange-800 dark:text-orange-300 font-mono tabular-nums">
                    {visibleContractorItems.length} terminów kontrahentów
                  </span>
                </>
              )}
            </div>

            <div className="hidden sm:flex items-center gap-1 ml-2 bg-slate-200/70 dark:bg-slate-800 p-0.5 rounded-md">
              <button
                type="button"
                onClick={() => setZoomLevel('days')}
                aria-pressed={zoomLevel === 'days'}
                className={`px-2.5 py-1 text-xs font-medium rounded transition-colors ${
                  zoomLevel === 'days' ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-sm' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                Widok dni
              </button>
              <button
                type="button"
                onClick={() => setZoomLevel('weeks')}
                aria-pressed={zoomLevel === 'weeks'}
                className={`px-2.5 py-1 text-xs font-medium rounded transition-colors ${
                  zoomLevel === 'weeks' ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-sm' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                Widok kompaktowy
              </button>
            </div>

            <button
              type="button"
              onClick={() => scrollTimelineToDate(todayStr, 'smooth')}
              aria-label="Przewiń harmonogram do dzisiejszej daty"
              className="flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
            >
              <Calendar className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400" aria-hidden="true" />
              <span>Dziś</span>
            </button>
          </div>

          <button
            type="button"
            disabled={!canCreateTask}
            title={
              !canCreateTask
                ? 'Brak uprawnienia: tasks.edit. Poproś administratora.'
                : undefined
            }
            onClick={() => {
              if (!canCreateTask) return;
              onOpenNewTask();
            }}
            className="flex items-center gap-1.5 bg-slate-900 dark:bg-sky-700 hover:bg-slate-800 dark:hover:bg-sky-600 disabled:bg-slate-300 dark:disabled:bg-slate-800 text-white disabled:text-slate-600 dark:disabled:text-slate-400 disabled:cursor-not-allowed text-xs font-medium px-3 py-1.5 rounded transition-colors shrink-0"
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Nowe zadanie</span>
          </button>
        </div>
      }
      filters={
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-slate-700 dark:text-slate-300">
          <div className="flex items-center gap-1.5">
            <Filter className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" aria-hidden="true" />
            <label htmlFor="gantt-priority-filter">Priorytet:</label>
            <select
              id="gantt-priority-filter"
              value={priorityFilter}
              onChange={(e) => setPriorityFilter(e.target.value as Priority | 'all')}
              className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded px-2 py-1 text-xs text-slate-800 dark:text-slate-200 focus:outline-none focus:ring-1 focus:ring-sky-500"
            >
              <option value="all">Wszystkie priorytety</option>
              <option value="critical">Tylko krytyczne (P1)</option>
              <option value="high">Wysoki priorytet (P2)</option>
              <option value="normal">Normalny (P3 - Domyślny)</option>
              <option value="low">Niski priorytet (P4)</option>
            </select>
          </div>
          <div className="flex flex-wrap items-center gap-4">
            {canViewContractors && (
              <label className="inline-flex items-center gap-1.5 text-xs text-orange-900 dark:text-orange-200 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={showContractorItems}
                  onChange={(e) => setShowContractorItems(e.target.checked)}
                  data-testid="toggle-show-contractor-items"
                  className="rounded border-orange-400 dark:border-orange-600 text-orange-700 focus:ring-orange-600"
                />
                <span>Pokaż terminy kontrahentów ({scopedContractorItems.length})</span>
              </label>
            )}
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-700 dark:text-slate-200 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={showCompletedTasks}
                onChange={(e) => handleToggleCompleted(e.target.checked)}
                data-testid="toggle-show-completed-tasks"
                className="rounded border-slate-300 dark:border-slate-600 text-sky-600 focus:ring-sky-500"
              />
              <span>Pokaż zakończone ({completedCounts.totalCount})</span>
            </label>
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-700 dark:text-slate-200 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={effectiveShowCancelled}
                onChange={(e) => handleToggleCancelled(e.target.checked)}
                data-testid="toggle-show-cancelled-tasks"
                className="rounded border-slate-300 dark:border-slate-600 text-sky-600 focus:ring-sky-500"
              />
              <span>Pokaż anulowane ({cancelledCount})</span>
            </label>
          </div>
        </div>
      }
      footer={
        <div
          data-testid="gantt-legend"
          className="p-2.5 sm:p-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/70 flex flex-wrap items-center justify-between text-xs text-slate-600 dark:text-slate-400 gap-2 sm:gap-3"
        >
          <div className="flex items-center gap-3 sm:gap-4 flex-wrap">
            <div className="flex items-center gap-1.5">
              <span className="w-3.5 h-3 rounded bg-sky-700 inline-block" aria-hidden="true" />
              <span className="dark:text-slate-300">W toku / Realizacja</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-3.5 h-3 rounded bg-emerald-700 inline-block" aria-hidden="true" />
              <span className="dark:text-slate-300">Ukończone</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-4 h-3.5 rounded task-blocked-style inline-block border border-slate-300 dark:border-slate-700" aria-hidden="true" />
              <span className="font-semibold text-rose-800 dark:text-rose-400">Zablokowane</span>
            </div>
            <div className="flex items-center gap-1.5">
              <svg width="16" height="14" className="rounded border border-slate-400 dark:border-slate-600 shrink-0" aria-hidden="true">
                <rect
                  width="16"
                  height="14"
                  fill={isDark ? 'url(#gantt-cancelled-hatch-dark)' : 'url(#gantt-cancelled-hatch-light)'}
                />
              </svg>
              <span className="text-slate-700 dark:text-slate-300 font-medium">Anulowane</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-3.5 h-3 rounded bg-rose-100 dark:bg-rose-950/60 border border-rose-400 dark:border-rose-800 animate-official-deadline inline-block" aria-hidden="true" />
              <span className="font-semibold text-rose-700 dark:text-rose-400">Termin urzędowy (alarm ≤ 3 dni robocze)</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span
                className="w-4 h-4 rounded bg-orange-700 border border-orange-800 dark:border-orange-300 inline-flex items-center justify-center shrink-0"
                aria-hidden="true"
              >
                <FileText className="w-2.5 h-2.5 text-white" aria-hidden="true" />
              </span>
              <span className="text-orange-950 dark:text-orange-200 font-medium">
                Wydarzenie (np. pismo, e-mail, telefon)
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <span
                className="w-4 h-4 rounded-full bg-amber-700 border border-amber-800 dark:border-amber-300 inline-flex items-center justify-center shrink-0"
                aria-hidden="true"
              >
                <Flag className="w-2.5 h-2.5 text-white" aria-hidden="true" />
              </span>
              <span className="text-amber-950 dark:text-amber-200 font-medium">
                Termin uzupełnienia
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <span
                className="w-4 h-4 rounded-full bg-rose-700 border border-rose-800 dark:border-rose-300 inline-flex items-center justify-center shrink-0"
                aria-hidden="true"
              >
                <Flag className="w-2.5 h-2.5 text-white" aria-hidden="true" />
              </span>
              <span className="text-rose-900 dark:text-rose-200 font-medium">
                Po terminie uzupełnienia
              </span>
            </div>
            {canViewContractors && (
              <>
                <div className="flex items-center gap-1.5">
                  <span
                    className="w-4 h-3 rounded-md bg-orange-700 border border-orange-800 dark:border-orange-500 inline-block shrink-0"
                    aria-hidden="true"
                  />
                  <span className="text-orange-950 dark:text-orange-200 font-medium">
                    Czas opracowania
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span
                    className="w-3.5 h-3.5 rounded-full bg-orange-700 border border-white dark:border-slate-900 ring-2 ring-orange-300 dark:ring-orange-600 inline-block shrink-0"
                    aria-hidden="true"
                  />
                  <span className="text-orange-950 dark:text-orange-200 font-medium">
                    Termin płatności
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span
                    className="w-3 h-3 rotate-45 bg-orange-50 dark:bg-orange-950 border-2 border-dashed border-orange-700 dark:border-orange-400 ring-1 ring-orange-300 dark:ring-orange-700 inline-block mx-0.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span className="text-orange-950 dark:text-orange-200 font-medium">
                    Zamówienie zakończone
                  </span>
                </div>
              </>
            )}
            {effectiveCanViewTenders && (
              <div className="flex items-center gap-2 flex-wrap">
                <div className="flex items-center gap-1.5">
                  <span className="w-3.5 h-3 rounded-sm tender-neon-marker tender-neon-marker-submission inline-block shrink-0" aria-hidden="true" />
                  <span className="text-fuchsia-950 dark:text-fuchsia-200 font-medium">
                    Przetargi: składanie ofert
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="w-3.5 h-3 rounded-sm tender-neon-marker tender-neon-marker-resolution inline-block shrink-0" aria-hidden="true" />
                  <span className="text-violet-950 dark:text-violet-200 font-medium">
                    Rozstrzygnięcie
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="w-3.5 h-3 rounded-sm tender-neon-marker tender-neon-marker-execution inline-block shrink-0" aria-hidden="true" />
                  <span className="text-cyan-950 dark:text-cyan-200 font-medium">
                    Planowane wykonanie
                  </span>
                </div>
              </div>
            )}
          </div>

          <div className="text-slate-600 dark:text-slate-400 text-[11px] hidden lg:block">
            Ukończenie zadań blokujących automatycznie odblokuje kolejne etapy i przeliczy ich terminy w dniach.
          </div>
        </div>
      }
    >
      {/* Main Unified Gantt Scroll Container (single vertical + horizontal scroll) */}
      <ScrollRegion
        ref={scrollContainerRef}
        label="Harmonogram Gantta"
        data-testid="gantt-scroll-container"
        onKeyDown={handleContainerKeyDown}
        className="flex-1 min-h-0 overflow-auto relative select-none"
      >
        <svg width="0" height="0" className="absolute pointer-events-none" aria-hidden="true">
          <defs>
            <pattern
              id="gantt-cancelled-hatch-light"
              width="8"
              height="8"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <rect width="8" height="8" fill="#f1f5f9" />
              <line x1="0" y1="0" x2="0" y2="8" stroke="#cbd5e1" strokeWidth="3" />
            </pattern>
            <pattern
              id="gantt-cancelled-hatch-dark"
              width="8"
              height="8"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <rect width="8" height="8" fill="#1e293b" />
              <line x1="0" y1="0" x2="0" y2="8" stroke="#334155" strokeWidth="3" />
            </pattern>
          </defs>
        </svg>
        <div
          style={{ minWidth: LEFT_COL_WIDTH + chartWidthPx }}
          className="relative flex flex-col"
        >
          {/* Sticky Top Header Row */}
          <div
            style={{ height: HEADER_HEIGHT }}
            className="sticky top-0 z-30 flex border-b border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-800 shrink-0"
          >
            {/* Top-left corner: sticky top-0 + left-0 with highest z-index and solid background */}
            <div
              data-testid="gantt-list-header"
              style={{ width: LEFT_COL_WIDTH, minWidth: LEFT_COL_WIDTH }}
              className="shrink-0 sticky top-0 left-0 z-40 h-full border-r border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-800 px-4 flex items-center justify-between text-xs font-semibold text-slate-700 dark:text-slate-200 shadow-[2px_0_5px_rgba(0,0,0,0.04)]"
            >
              <span>Zadania</span>
              <span className="text-slate-600 dark:text-slate-400 font-normal">Czas · Priorytet</span>
            </div>

            {/* Right Timeline Header: Months & Days */}
            <div
              data-testid="gantt-timeline-header"
              style={{ minWidth: chartWidthPx }}
              className="flex-1 h-full bg-slate-100 dark:bg-slate-800"
            >
              {/* Months Row */}
              <div className="flex h-8 border-b border-slate-200 dark:border-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200">
                {monthsList.map((m, idx) => (
                  <div
                    key={idx}
                    style={{ width: `${(m.daysCount / totalDays) * 100}%` }}
                    className="px-3 border-r border-slate-200 dark:border-slate-700 flex items-center truncate"
                  >
                    {m.label}
                  </div>
                ))}
              </div>

              {/* Days Row */}
              <div className="flex h-8 text-[10px] font-mono tabular-nums text-slate-600 dark:text-slate-400">
                {daysList.map((d, idx) => (
                  <div
                    key={idx}
                    style={{ width: `${(1 / totalDays) * 100}%` }}
                    className={`border-r border-slate-200 dark:border-slate-700 flex flex-col items-center justify-center shrink-0 ${
                      d.isWeekend || d.isHoliday
                        ? 'bg-slate-200/60 dark:bg-slate-900/60 text-slate-600 dark:text-slate-400'
                        : ''
                    } ${
                      d.dateStr === todayStr
                        ? 'bg-amber-100 dark:bg-amber-950 text-amber-900 dark:text-amber-200 font-bold'
                        : ''
                    }`}
                    title={d.isHoliday ? `Święto ustawowe (${d.dateStr})` : undefined}
                  >
                    <span>{d.dayNum}</span>
                    <span className="text-[8px] font-sans uppercase text-slate-600 dark:text-slate-400">
                      {d.dayName}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Body: Today overlay + Synchronized Task Rows */}
          <div className="relative divide-y divide-slate-100 dark:divide-slate-800">
            {/* Today indicator vertical line positioned over the timeline area */}
            {todayOffsetDays >= 0 && todayOffsetDays <= totalDays && (
              <div
                style={{ left: LEFT_COL_WIDTH, right: 0 }}
                className="absolute top-0 bottom-0 pointer-events-none z-10"
              >
                <div
                  ref={todayLineRef}
                  className="absolute top-0 bottom-0 pointer-events-none flex flex-col items-center"
                  style={{ left: `${todayPercent}%` }}
                >
                  <div className="bg-red-700 text-white text-[9px] font-bold px-1.5 py-0.5 mt-0.5 rounded shadow-sm whitespace-nowrap">
                    {todayLabel}
                  </div>
                  <div className="w-[1.5px] flex-1 bg-red-500/80" />
                </div>
              </div>
            )}

            {effectiveCanViewTenders && visibleTenderItems.length > 0 && (
              <section
                aria-label="Przetargi"
                data-testid="gantt-tenders-section"
                className="relative z-10 border-b-2 border-fuchsia-700 dark:border-fuchsia-400"
              >
                {/* Section Header Strip */}
                <div className="flex tender-neon-section-header">
                  <div
                    style={{ width: LEFT_COL_WIDTH, minWidth: LEFT_COL_WIDTH }}
                    className="shrink-0 sticky left-0 z-20 px-3 py-1.5 flex items-center justify-between gap-2 border-r border-fuchsia-700/40 dark:border-fuchsia-400/50 tender-neon-section-header shadow-[2px_0_5px_rgba(0,0,0,0.04)]"
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <Gavel className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                      <h3 className="text-xs font-extrabold uppercase tracking-wide truncate">
                        Przetargi ({visibleTenderItems.length})
                      </h3>
                    </div>
                    <button
                      type="button"
                      data-testid="toggle-tender-blink"
                      aria-pressed={tenderBlinkPaused}
                      onClick={handleToggleTenderBlink}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-bold shrink-0 cursor-pointer transition-colors bg-white text-fuchsia-950 border-fuchsia-700 hover:bg-fuchsia-100 dark:bg-fuchsia-950 dark:text-fuchsia-50 dark:border-fuchsia-300 dark:hover:bg-fuchsia-900"
                    >
                      {tenderBlinkPaused ? (
                        <Play className="w-2.5 h-2.5" aria-hidden="true" />
                      ) : (
                        <Pause className="w-2.5 h-2.5" aria-hidden="true" />
                      )}
                      <span>{tenderBlinkPaused ? 'Wznów mruganie' : 'Zatrzymaj mruganie'}</span>
                    </button>
                  </div>
                  <div
                    style={{ minWidth: chartWidthPx }}
                    className="flex-1 flex items-center px-3 text-[11px] font-semibold"
                  >
                    <span>Trwające przetargi — kliknij, aby otworzyć szczegóły</span>
                  </div>
                </div>

                {/* Tender Rows */}
                <div className="divide-y divide-fuchsia-400/50 dark:divide-fuchsia-500/40">
                  {visibleTenderItems.map((tender) => {
                    const rowHeightPx = Math.max(58, tender.dates.length * 24 + 14);
                    const positionedDates = tender.dates.map((m) => {
                      const exactIdx = daysList.findIndex((d) => d.dateStr === m.date);
                      const rawOffset =
                        exactIdx !== -1
                          ? exactIdx
                          : Math.floor(
                              (parseIsoDate(m.date).getTime() - minDate.getTime()) /
                                (1000 * 60 * 60 * 24)
                            );
                      const isBeforeRange = rawOffset < 0;
                      const isAfterRange = rawOffset >= totalDays;
                      const clampedOffset = Math.max(0, Math.min(Math.max(0, totalDays - 1), rawOffset));
                      const pct = totalDays > 0 ? (clampedOffset / totalDays) * 100 : 0;
                      return {
                        ...m,
                        pct,
                        isBeforeRange,
                        isAfterRange,
                      };
                    });
                    const minPct =
                      positionedDates.length > 1
                        ? Math.min(...positionedDates.map((d) => d.pct))
                        : null;
                    const maxPct =
                      positionedDates.length > 1
                        ? Math.max(...positionedDates.map((d) => d.pct))
                        : null;
                    const tenderAriaSummary = [
                      `Przetarg: ${tender.name}`,
                      `Tryb: ${tender.participationLabel}`,
                      ...tender.dates.map((d) => `${d.label}: ${d.date}`),
                    ].join(', ');
                    const rowBlinkClass = tenderBlinkPaused
                      ? 'tender-neon-row'
                      : 'tender-neon-row tender-neon-row-blink';
                    const stickyBlinkClass = tenderBlinkPaused
                      ? 'tender-neon-sticky-cell'
                      : 'tender-neon-sticky-cell tender-neon-sticky-cell-blink';
                    const markerBlinkClass = tenderBlinkPaused ? '' : 'tender-neon-marker-blink';

                    return (
                      <div
                        key={tender.id}
                        data-testid="gantt-tender-row"
                        data-tender-id={tender.id}
                        data-participation={tender.participation}
                        style={{ minHeight: rowHeightPx }}
                        className={`flex ${rowBlinkClass}`}
                      >
                        <div
                          style={{ width: LEFT_COL_WIDTH, minWidth: LEFT_COL_WIDTH }}
                          className={`shrink-0 sticky left-0 z-20 border-r border-fuchsia-700/35 dark:border-fuchsia-400/40 px-3 py-1.5 flex items-center shadow-[2px_0_5px_rgba(0,0,0,0.04)] ${stickyBlinkClass}`}
                        >
                          <button
                            type="button"
                            onClick={() => onOpenTender?.(tender.id)}
                            aria-label={`${tenderAriaSummary}. Otwórz szczegóły przetargu`}
                            className="w-full text-left flex flex-col gap-1 cursor-pointer rounded px-1 py-0.5 hover:bg-fuchsia-200/60 dark:hover:bg-fuchsia-900/60 transition-colors"
                          >
                            <div className="flex items-center justify-between gap-2 min-w-0">
                              <span className="text-xs font-bold text-fuchsia-950 dark:text-fuchsia-50 truncate">
                                {tender.name}
                              </span>
                              <span
                                className={`shrink-0 px-1.5 py-0.5 rounded text-[10px] font-bold border ${
                                  tender.participation === 'watching'
                                    ? 'bg-cyan-50 text-cyan-950 border-cyan-700 dark:bg-cyan-950 dark:text-cyan-100 dark:border-cyan-400'
                                    : 'bg-fuchsia-700 text-white border-fuchsia-900 dark:bg-fuchsia-300 dark:text-fuchsia-950 dark:border-fuchsia-100'
                                }`}
                              >
                                {tender.participationLabel}
                              </span>
                            </div>
                            {tender.dates.length > 0 ? (
                              <div className="flex flex-wrap gap-x-2.5 gap-y-0.5 text-[10px] font-mono tabular-nums text-fuchsia-900 dark:text-fuchsia-100">
                                {tender.dates.map((m) => (
                                  <span key={m.kind}>
                                    <span className="font-sans font-semibold">{TENDER_SHORT_LABELS[m.kind]}:</span>{' '}
                                    {m.date}
                                  </span>
                                ))}
                              </div>
                            ) : (
                              <span className="text-[10px] text-fuchsia-900 dark:text-fuchsia-100 italic">
                                Brak terminów
                              </span>
                            )}
                          </button>
                        </div>

                        <div
                          style={{ minWidth: chartWidthPx, minHeight: rowHeightPx }}
                          className="flex-1 relative"
                        >
                          {/* Subtle weekend background columns */}
                          <div className="absolute inset-0 flex pointer-events-none">
                            {daysList.map((d, idx) => (
                              <div
                                key={idx}
                                style={{ width: `${(1 / totalDays) * 100}%` }}
                                className={`border-r border-fuchsia-400/25 dark:border-fuchsia-400/15 h-full shrink-0 ${
                                  d.isWeekend || d.isHoliday
                                    ? 'bg-fuchsia-200/25 dark:bg-fuchsia-950/30'
                                    : ''
                                }`}
                              />
                            ))}
                          </div>

                          {/* Dashed connector between earliest and latest milestone */}
                          {minPct !== null && maxPct !== null && maxPct > minPct && (
                            <div
                              aria-hidden="true"
                              style={{
                                left: `${minPct}%`,
                                width: `${maxPct - minPct}%`,
                                top: '50%',
                              }}
                              className="absolute border-t-2 border-dashed border-fuchsia-700/60 dark:border-fuchsia-300/60 pointer-events-none"
                            />
                          )}

                          {/* Milestones on separate vertical sub-tracks so labels never collide */}
                          {positionedDates.map((m, mIdx) => {
                            const alignRight = m.pct > 82;
                            return (
                              <button
                                key={`${tender.id}-${m.kind}`}
                                type="button"
                                data-testid="gantt-tender-marker"
                                data-tender-id={tender.id}
                                data-kind={m.kind}
                                data-date={m.date}
                                aria-label={`${tender.name} (${tender.participationLabel}) — ${m.label}: ${m.date}. Otwórz szczegóły przetargu`}
                                onClick={() => onOpenTender?.(tender.id)}
                                style={{
                                  left: `${m.pct}%`,
                                  top: 6 + mIdx * 24,
                                  ...(alignRight ? { transform: 'translateX(-100%)' } : {}),
                                }}
                                className={`absolute z-10 h-[20px] px-2 rounded-sm flex items-center gap-1 text-[10px] font-bold whitespace-nowrap cursor-pointer tender-neon-marker tender-neon-marker-${m.kind} ${markerBlinkClass}`}
                              >
                                {m.isBeforeRange && <span aria-hidden="true">←</span>}
                                <span className="inline-block w-1.5 h-1.5 rounded-full bg-current shrink-0" aria-hidden="true" />
                                <span>{m.label}</span>
                                <span className="font-mono tabular-nums font-semibold">
                                  {m.date.slice(5)}
                                </span>
                                {m.isAfterRange && <span aria-hidden="true">→</span>}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {ganttRows.length === 0 ? (
              <div className="flex">
                <div
                  style={{ width: LEFT_COL_WIDTH, minWidth: LEFT_COL_WIDTH }}
                  className="shrink-0 sticky left-0 z-20 p-6 text-center text-xs text-slate-600 dark:text-slate-400 border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900"
                >
                  {(() => {
                    const selectedProj = selectedProjectId
                      ? projects.find((p) => p.id === selectedProjectId) ?? null
                      : null;
                    const msg = buildWorkspaceFilterEmptyMessage({
                      subject: 'zadań',
                      selectedProject: selectedProj,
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
                    return 'Brak zadań w wybranym filtrze.';
                  })()}
                </div>
                <div style={{ minWidth: chartWidthPx }} className="flex-1 p-8" />
              </div>
            ) : (
              ganttRows.map((entry) => {
                if (entry.kind === 'contractor') {
                  const ci = entry.item;
                  const cProject = projects.find((p) => p.id === ci.projectId);
                  const cComp = cProject?.companyId
                    ? companies.find((c) => c.id === cProject.companyId)
                    : undefined;
                  const isContractorLocked = Boolean(
                    ci.isLocked || ci.kind === 'completed' || ci.kind === 'paid'
                  );
                  const isContractorEditableKind =
                    ci.kind === 'execution' ||
                    ci.kind === 'delivered' ||
                    ci.kind === 'payment_due' ||
                    ci.kind === 'quotation_due';
                  const hasContractorEditPermission =
                    ci.kind === 'payment_due' || ci.kind === 'quotation_due'
                      ? ci.canEditPayment !== false
                      : ci.kind === 'execution' || ci.kind === 'delivered'
                        ? ci.canEditExecution !== false
                        : false;
                  const ciCanDrag = Boolean(
                    onSaveContractorSchedule &&
                      isContractorEditableKind &&
                      !isContractorLocked &&
                      hasContractorEditPermission
                  );
                  const contractorLockLabel = ci.lockReason
                    ? getContractorOrderLockBarLabel(ci.lockReason)
                    : ci.kind === 'completed'
                      ? getContractorOrderLockBarLabel('zakonczone')
                      : ci.kind === 'paid'
                        ? getContractorOrderLockBarLabel('oplacone')
                        : null;
                  const isSelfDraggedContractor = contractorDragOverlay?.itemId === ci.id;
                  const orderCascadePreview =
                    ci.kind === 'execution'
                      ? activePreview?.orderChangesById.get(ci.costId)
                      : undefined;
                  const displayStartDate = isSelfDraggedContractor
                    ? contractorDragOverlay.startDate
                    : orderCascadePreview
                      ? orderCascadePreview.orderedAt || orderCascadePreview.deliveryDueDate || ci.startDate
                      : ci.startDate;
                  const displayDueDate = isSelfDraggedContractor
                    ? contractorDragOverlay.dueDate
                    : orderCascadePreview
                      ? orderCascadePreview.deliveryDueDate || orderCascadePreview.orderedAt || ci.dueDate
                      : ci.dueDate;

                  const sIdx = daysList.findIndex((d) => d.dateStr === displayStartDate);
                  const eIdx = daysList.findIndex((d) => d.dateStr === displayDueDate);
                  const startOffset =
                    sIdx !== -1
                      ? sIdx
                      : Math.max(
                          0,
                          Math.floor(
                            (parseIsoDate(displayStartDate).getTime() - minDate.getTime()) /
                              (1000 * 60 * 60 * 24)
                          )
                        );
                  const barSpanDays =
                    !ci.isPoint && eIdx !== -1 && eIdx >= startOffset
                      ? eIdx - startOffset + 1
                      : !ci.isPoint
                        ? Math.max(
                            1,
                            (diffCalendarDays(displayDueDate, displayStartDate) ?? 0) + 1
                          )
                        : 1;
                  const durationDays = ci.isPoint
                    ? 0
                    : calculateDurationDays(displayStartDate, displayDueDate);
                  const leftPercent = totalDays > 0 ? Math.max(0, (startOffset / totalDays) * 100) : 0;
                  const widthPercent =
                    totalDays > 0 ? Math.min(100 - leftPercent, (barSpanDays / totalDays) * 100) : 0;
                  const amountText =
                    ci.hasFinanceView && typeof ci.amountNet === 'number'
                      ? formatPln(ci.amountNet)
                      : null;
                  const dateSourceNote =
                    ci.kind === 'completed'
                      ? ci.dateSource === 'deliveredAt'
                        ? 'data dostarczenia'
                        : 'data zapłaty'
                      : undefined;
                  const itemAriaLabel = [
                    `${ci.label}: ${ci.title}`,
                    `Kontrahent: ${ci.contractorName}`,
                    `Projekt: ${ci.projectKey}`,
                    ci.isPoint ? `Data: ${displayStartDate}` : `Zakres: ${displayStartDate}–${displayDueDate}`,
                    dateSourceNote ? `(${dateSourceNote})` : '',
                    ci.missingDate === 'orderedAt'
                      ? '(brak daty zamówienia)'
                      : ci.missingDate === 'deliveryDueDate'
                        ? '(brak terminu dostawy)'
                        : '',
                    contractorLockLabel ? `(${contractorLockLabel})` : '',
                    amountText ? `Kwota netto: ${amountText}` : '',
                  ]
                    .filter(Boolean)
                    .join(', ');
                  const handleActivateContractor = () => {
                    if (suppressClickContractorIdRef.current === ci.id) {
                      suppressClickContractorIdRef.current = null;
                      return;
                    }
                    if (onSaveContractorSchedule) {
                      setPendingContractorEdit({ item: ci, initialDates: null, isFromDrag: false });
                    } else if (onOpenContractor) {
                      onOpenContractor(ci.contractorId);
                    }
                  };
                  const canActivateContractor = Boolean(onSaveContractorSchedule || onOpenContractor);
                  const ItemIcon =
                    ci.kind === 'completed'
                      ? PackageCheck
                      : ci.kind === 'payment_due' || ci.kind === 'quotation_due' || ci.kind === 'paid'
                        ? CreditCard
                        : Truck;
                  const itemTitleText = contractorLockLabel
                    ? `${itemAriaLabel} — ${contractorLockLabel}`
                    : itemAriaLabel;

                  const isContractorHighlighted = highlightedContractorItemId === ci.id;
                  return (
                    <div
                      key={ci.id}
                      data-testid="gantt-contractor-row"
                      data-contractor-item-id={ci.id}
                      data-contractor-kind={ci.kind}
                      data-project-id={ci.projectId}
                      data-cost-id={ci.costId}
                      data-highlighted={isContractorHighlighted ? 'true' : undefined}
                      data-locked={isContractorLocked ? ci.lockReason ?? ci.kind : undefined}
                      style={{ height: ROW_HEIGHT }}
                      className={`flex transition-colors group relative ${
                        isContractorHighlighted
                          ? 'bg-orange-100/90 dark:bg-orange-950/60 ring-2 ring-inset ring-orange-600 dark:ring-orange-400 z-10'
                          : 'bg-orange-50/40 dark:bg-orange-950/20 hover:bg-orange-50/80 dark:hover:bg-orange-950/35'
                      }`}
                    >
                      {isContractorHighlighted && (
                        <span className="sr-only">Wybrane zamówienie</span>
                      )}
                      <div
                        style={{ width: LEFT_COL_WIDTH, minWidth: LEFT_COL_WIDTH }}
                        className={`shrink-0 sticky left-0 z-20 h-full border-r border-orange-200 dark:border-orange-900/70 shadow-[2px_0_5px_rgba(0,0,0,0.03)] ${
                          isContractorHighlighted
                            ? 'bg-orange-100 dark:bg-orange-950'
                            : 'bg-orange-50/90 dark:bg-slate-900'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={handleActivateContractor}
                          disabled={!canActivateContractor}
                          aria-label={itemAriaLabel}
                          title={itemTitleText}
                          style={{ scrollMarginTop: HEADER_HEIGHT, scrollMarginBottom: 8 }}
                          onFocus={handleTaskItemFocus}
                          className={`w-full h-full px-3 pl-5 text-left flex items-center justify-between transition-colors ${
                            canActivateContractor
                              ? 'cursor-pointer hover:bg-orange-100/80 dark:hover:bg-orange-950/50'
                              : 'cursor-default'
                          }`}
                        >
                          <div className="flex flex-col justify-center min-w-0 pr-2 flex-1">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <ItemIcon
                                className="w-3.5 h-3.5 text-orange-700 dark:text-orange-400 shrink-0"
                                aria-hidden="true"
                              />
                              <span className="text-[10px] font-bold uppercase tracking-tight px-1 rounded border border-orange-300 dark:border-orange-700 bg-orange-100 dark:bg-orange-950/80 text-orange-950 dark:text-orange-100 shrink-0">
                                {ci.label}
                              </span>
                              <span
                                className="text-xs font-medium truncate text-slate-900 dark:text-slate-100"
                                title={ci.title}
                              >
                                {ci.title}
                              </span>
                              {ci.isOverdue && (
                                <span className="inline-flex items-center gap-0.5 text-[10px] font-bold px-1 rounded border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/70 text-rose-800 dark:text-rose-200 shrink-0">
                                  Po terminie
                                </span>
                              )}
                              {isContractorLocked && (
                                <Lock
                                  className="w-3 h-3 text-slate-600 dark:text-slate-400 shrink-0"
                                  aria-hidden="true"
                                />
                              )}
                            </div>
                            <div className="text-[10px] text-orange-950 dark:text-orange-200 truncate pl-5 flex items-center gap-1">
                              <span className="font-semibold truncate max-w-[120px]">
                                {ci.contractorName}
                              </span>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono font-semibold">{ci.projectKey}</span>
                              {cComp && (
                                <span
                                  style={getCompanyBadgeColors(cComp, isDark ? 'dark' : 'light')}
                                  title={cComp.name}
                                  className="font-mono text-[9px] font-bold px-1 py-0.2 rounded border shrink-0"
                                >
                                  {cComp.letter}
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="flex flex-col items-end justify-center shrink-0 text-[10px] font-mono tabular-nums text-orange-950 dark:text-orange-200">
                            {!ci.isPoint ? (
                              <span>{durationDays}d</span>
                            ) : (
                              <span>{displayStartDate.slice(5)}</span>
                            )}
                            {amountText && (
                              <span className="font-semibold whitespace-nowrap">{amountText}</span>
                            )}
                          </div>
                        </button>
                      </div>

                      <div
                        data-testid="gantt-timeline-cell"
                        style={{ minWidth: chartWidthPx }}
                        className="flex-1 h-full relative flex items-center"
                      >
                        {ci.isDiamond ? (
                          <button
                            type="button"
                            data-testid="gantt-contractor-diamond"
                            data-contractor-item-id={ci.id}
                            data-kind={ci.kind}
                            data-date-source={ci.dateSource}
                            data-start-date={displayStartDate}
                            data-due-date={displayDueDate}
                            data-locked={isContractorLocked ? ci.lockReason ?? ci.kind : undefined}
                            data-draggable="false"
                            aria-disabled={isContractorLocked ? 'true' : undefined}
                            style={{ left: `${leftPercent}%` }}
                            onClick={handleActivateContractor}
                            disabled={!canActivateContractor}
                            aria-label={itemAriaLabel}
                            title={itemTitleText}
                            className={`absolute z-10 -ml-3 flex items-center group/bar ${
                              isContractorLocked
                                ? 'cursor-not-allowed'
                                : canActivateContractor
                                  ? 'cursor-pointer'
                                  : 'cursor-default'
                            }`}
                          >
                            <div className="w-6 h-6 rotate-45 shadow-sm bg-orange-50 dark:bg-orange-950 border-2 border-dashed border-orange-700 dark:border-orange-400 ring-2 ring-orange-300 dark:ring-orange-700 flex items-center justify-center">
                              <PackageCheck
                                className="w-3.5 h-3.5 text-orange-800 dark:text-orange-200 -rotate-45"
                                aria-hidden="true"
                              />
                            </div>
                            <span className="ml-2 text-xs font-semibold px-1.5 py-0.5 rounded border border-dashed border-orange-600 dark:border-orange-400 bg-orange-50 dark:bg-orange-950 text-orange-950 dark:text-orange-100 whitespace-nowrap shadow-xs inline-flex items-center gap-1">
                              <span>Zamówienie zakończone</span>
                              <span aria-hidden="true">·</span>
                              <span className="font-medium">{ci.contractorName}</span>
                              {amountText && (
                                <span className="font-mono text-[10px]">({amountText})</span>
                              )}
                            </span>
                          </button>
                        ) : ci.isPoint ? (
                          <button
                            type="button"
                            data-testid="gantt-contractor-point"
                            data-contractor-item-id={ci.id}
                            data-kind={ci.kind}
                            data-missing-date={ci.missingDate}
                            data-start-date={displayStartDate}
                            data-due-date={displayDueDate}
                            data-locked={isContractorLocked ? ci.lockReason ?? ci.kind : undefined}
                            data-draggable={ciCanDrag ? 'true' : 'false'}
                            aria-disabled={isContractorLocked ? 'true' : undefined}
                            style={{ left: `${leftPercent}%` }}
                            onPointerDown={
                              ciCanDrag ? (e) => handleContractorPointerDown(e, ci, 'move') : undefined
                            }
                            onPointerMove={ciCanDrag ? handleContractorPointerMove : undefined}
                            onPointerUp={ciCanDrag ? handleContractorPointerUp : undefined}
                            onPointerCancel={ciCanDrag ? handleContractorPointerCancel : undefined}
                            onClick={handleActivateContractor}
                            disabled={!canActivateContractor}
                            aria-label={itemAriaLabel}
                            title={itemTitleText}
                            className={`absolute z-10 -ml-2 flex items-center group/bar ${
                              ciCanDrag
                                ? 'cursor-grab active:cursor-grabbing touch-none'
                                : isContractorLocked
                                  ? 'cursor-not-allowed'
                                  : canActivateContractor
                                    ? 'cursor-pointer'
                                    : 'cursor-default'
                            } ${orderCascadePreview ? 'ring-2 ring-orange-400 rounded-full' : ''}`}
                          >
                            <span
                              aria-hidden="true"
                              className={`w-4 h-4 rounded-full border-2 border-white dark:border-slate-900 shrink-0 ${
                                ci.isOverdue
                                  ? 'bg-orange-800 ring-2 ring-rose-500'
                                  : 'bg-orange-700 ring-2 ring-orange-300 dark:ring-orange-600'
                              }`}
                            />
                            <span className="ml-2 text-xs font-medium px-1.5 py-0.5 rounded border border-orange-300 dark:border-orange-700 bg-orange-50 dark:bg-orange-950 text-orange-950 dark:text-orange-100 whitespace-nowrap shadow-xs inline-flex items-center gap-1">
                              <span className="font-semibold">{ci.label}:</span>
                              <span>{ci.contractorName}</span>
                              <span className="opacity-85">— {ci.title}</span>
                              {amountText && (
                                <span className="font-mono text-[10px]">({amountText})</span>
                              )}
                            </span>
                          </button>
                        ) : (
                          <div
                            data-contractor-bar-wrapper={ci.id}
                            data-reschedule-preview={orderCascadePreview ? 'blocked_order' : undefined}
                            style={{
                              left: `${leftPercent}%`,
                              width: `${Math.max(2.2, widthPercent)}%`,
                            }}
                            className={`absolute h-9 rounded-md ${
                              isDragging || orderCascadePreview ? 'transition-none' : 'transition-all'
                            } ${orderCascadePreview ? 'z-20' : ''}`}
                          >
                            <button
                              type="button"
                              data-testid="gantt-contractor-bar"
                              data-contractor-item-id={ci.id}
                              data-kind={ci.kind}
                              data-start-date={displayStartDate}
                              data-due-date={displayDueDate}
                              data-duration-days={String(durationDays)}
                              data-locked={isContractorLocked ? ci.lockReason ?? ci.kind : undefined}
                              data-draggable={ciCanDrag ? 'true' : 'false'}
                              aria-disabled={isContractorLocked ? 'true' : undefined}
                              onPointerDown={
                                ciCanDrag ? (e) => handleContractorPointerDown(e, ci, 'move') : undefined
                              }
                              onPointerMove={ciCanDrag ? handleContractorPointerMove : undefined}
                              onPointerUp={ciCanDrag ? handleContractorPointerUp : undefined}
                              onPointerCancel={ciCanDrag ? handleContractorPointerCancel : undefined}
                              onClick={handleActivateContractor}
                              disabled={!canActivateContractor}
                              aria-label={itemAriaLabel}
                              title={itemTitleText}
                              className={`relative w-full h-full rounded-md border shadow-xs flex items-center overflow-hidden text-left text-[11px] font-medium px-2.5 text-white ${
                                ci.isOverdue
                                  ? 'bg-orange-800 border-rose-500 ring-2 ring-rose-500/70'
                                  : 'bg-orange-700 hover:bg-orange-800 border-orange-800 dark:border-orange-500'
                              } ${
                                orderCascadePreview ? 'ring-2 ring-orange-400' : ''
                              } ${
                                ciCanDrag
                                  ? isSelfDraggedContractor && contractorDragOverlay?.mode === 'move'
                                    ? 'cursor-grabbing touch-none'
                                    : 'cursor-grab active:cursor-grabbing touch-none'
                                  : isContractorLocked
                                    ? 'cursor-not-allowed'
                                    : canActivateContractor
                                      ? 'cursor-pointer'
                                      : 'cursor-default'
                              }`}
                            >
                              <div className="flex items-center justify-between w-full min-w-0 gap-1.5 pointer-events-none">
                                <div className="flex flex-col min-w-0 leading-tight">
                                  <span className="truncate font-semibold text-[11px]">
                                    {ci.contractorName} — {ci.title}
                                  </span>
                                  <span className="truncate text-[9px] font-mono opacity-95">
                                    [{ci.projectKey}] {ci.label}
                                    {amountText ? ` · ${amountText}` : ''}
                                  </span>
                                </div>
                                <span className="font-mono tabular-nums text-[10px] shrink-0">
                                  {durationDays}d
                                </span>
                              </div>
                            </button>
                            {ciCanDrag && (
                              <>
                                <div
                                  data-testid={`gantt-contractor-handle-left-${ci.id}`}
                                  aria-hidden="true"
                                  onPointerDown={(e) =>
                                    handleContractorPointerDown(e, ci, 'resize-start')
                                  }
                                  onPointerMove={handleContractorPointerMove}
                                  onPointerUp={handleContractorPointerUp}
                                  onPointerCancel={handleContractorPointerCancel}
                                  className="absolute left-0 top-0 bottom-0 w-2 cursor-ew-resize touch-none z-20 rounded-l-md hover:bg-white/30"
                                />
                                <div
                                  data-testid={`gantt-contractor-handle-right-${ci.id}`}
                                  aria-hidden="true"
                                  onPointerDown={(e) =>
                                    handleContractorPointerDown(e, ci, 'resize-end')
                                  }
                                  onPointerMove={handleContractorPointerMove}
                                  onPointerUp={handleContractorPointerUp}
                                  onPointerCancel={handleContractorPointerCancel}
                                  className="absolute right-0 top-0 bottom-0 w-2 cursor-ew-resize touch-none z-20 rounded-r-md hover:bg-white/30"
                                />
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                }

                const task = entry.task;
                const assignee = users.find((u) => u.id === task.assigneeId);
                const taskProject = projects.find((p) => p.id === task.projectId);
                const isWaiting = task.status === 'waiting';
                const isCancelled = isTaskCancelled(task);
                const isClosed = isTaskStatusClosed(task.status, orderedStatuses);
                const lockReason = isTaskLocked(task, orderedStatuses);
                const isLocked = lockReason !== null;
                const lockBarLabel = lockReason ? getTaskLockBarLabel(lockReason) : null;
                const isBlocked = !isCancelled && task.status === 'blocked';
                const canEditTask =
                  currentUser === null
                    ? false
                    : currentUser === undefined
                      ? true
                      : can(currentUser, 'tasks.edit', { type: 'task', task, project: taskProject });
                const isOverdue =
                  !isWaiting &&
                  !isClosed &&
                  !isCancelled &&
                  task.dueDate < todayStr;
                const isOfficialWarning =
                  !isCancelled && isApproachingOfficialDeadline(task, undefined, orderedStatuses);
                const businessDaysRemaining = getBusinessDaysRemaining(task.dueDate);

                const previewChange = activePreview?.changesById.get(task.id);
                const displayStartDate = previewChange ? previewChange.startDate : task.startDate;
                const displayDueDate = previewChange ? previewChange.dueDate : task.dueDate;

                const sIdx = daysList.findIndex((d) => d.dateStr === displayStartDate);
                const eIdx = daysList.findIndex((d) => d.dateStr === displayDueDate);
                const startOffset =
                  sIdx !== -1
                    ? sIdx
                    : Math.max(
                        0,
                        Math.floor(
                          (parseIsoDate(displayStartDate).getTime() - minDate.getTime()) /
                            (1000 * 60 * 60 * 24)
                        )
                      );
                const barSpanDays =
                  eIdx !== -1 && eIdx >= startOffset
                    ? eIdx - startOffset + 1
                    : Math.max(
                        1,
                        (diffCalendarDays(displayDueDate, displayStartDate) ??
                          normalizeDurationDays(task.durationDays, 0)) + 1
                      );
                const durationDays = calculateDurationDays(displayStartDate, displayDueDate);

                const leftPercent = totalDays > 0 ? Math.max(0, (startOffset / totalDays) * 100) : 0;
                const widthPercent =
                  totalDays > 0 ? Math.min(100 - leftPercent, (barSpanDays / totalDays) * 100) : 0;
                const isMilestone = task.type === 'milestone';
                const canDrag = !isMilestone && !isCancelled && !isLocked && canEditTask;
                const isDraggedSelf = dragOverlay?.taskId === task.id;
                const previewRingClass =
                  previewChange?.reason === 'self'
                    ? 'ring-2 ring-sky-500 border-sky-400 z-20'
                    : previewChange?.reason === 'subtask'
                      ? 'ring-2 ring-amber-500 border-amber-400 z-20'
                      : previewChange?.reason === 'successor'
                        ? 'ring-2 ring-emerald-500 border-emerald-400 z-20'
                        : '';

                return (
                  <div
                    key={task.id}
                    data-testid="gantt-row"
                    data-task-id={task.id}
                    data-cancelled={isCancelled ? 'true' : undefined}
                    style={{ height: ROW_HEIGHT }}
                    className={`flex transition-colors group relative ${
                      isCancelled
                        ? 'bg-slate-100/70 dark:bg-slate-900/60 hover:bg-slate-200/50 dark:hover:bg-slate-800/70'
                        : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                    }`}
                  >
                    {/* Left Sticky Column Cell */}
                    <div
                      style={{ width: LEFT_COL_WIDTH, minWidth: LEFT_COL_WIDTH }}
                      className="shrink-0 sticky left-0 z-20 h-full border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-[2px_0_5px_rgba(0,0,0,0.03)]"
                    >
                      <div
                        role="button"
                        tabIndex={0}
                        data-testid="gantt-task-cell"
                        style={{ scrollMarginTop: HEADER_HEIGHT, scrollMarginBottom: 8 }}
                        onMouseEnter={(e) => showTaskTooltip(task.id, e.currentTarget)}
                        onMouseLeave={() => hideTaskTooltip(task.id)}
                        onFocus={(e) => {
                          handleTaskItemFocus(e);
                          showTaskTooltip(task.id, e.currentTarget);
                        }}
                        onBlur={() => hideTaskTooltip(task.id)}
                        onClick={() => {
                          hideTaskTooltip(task.id);
                          onSelectTask(task);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            hideTaskTooltip(task.id);
                            onSelectTask(task);
                          }
                        }}
                        aria-describedby={taskTooltip?.taskId === task.id ? taskTooltipId : undefined}
                        aria-label={`Zadanie ${task.code}: ${task.title}`}
                        className={`w-full h-full px-3 flex items-center justify-between cursor-pointer transition-colors ${
                          isCancelled
                            ? 'bg-slate-100/90 dark:bg-slate-800/80 text-slate-700 dark:text-slate-200 group-hover:bg-slate-200/80 dark:group-hover:bg-slate-800'
                            : isBlocked
                              ? 'task-blocked-style'
                              : 'bg-white dark:bg-slate-900 group-hover:bg-sky-50 dark:group-hover:bg-slate-800'
                        } ${isOfficialWarning ? 'animate-official-deadline' : ''}`}
                      >
                        <div className="flex flex-col justify-center min-w-0 pr-2 flex-1">
                          <div className="flex items-center gap-1.5 min-w-0">
                            {task.parentId && (
                              <span
                                className="text-slate-600 dark:text-slate-400 ml-1"
                                aria-hidden="true"
                              >
                                ↳
                              </span>
                            )}
                            <span className="shrink-0">
                              {isCancelled ? (
                                <Ban className="w-3.5 h-3.5 text-slate-600 dark:text-slate-300" aria-hidden="true" />
                              ) : (
                                getTypeIcon(task.type)
                              )}
                            </span>
                            <span className="font-mono text-xs text-slate-700 dark:text-slate-300 tabular-nums shrink-0">
                              {task.code}
                            </span>
                            <span
                              className={`text-xs font-medium truncate ${
                                isCancelled
                                  ? 'line-through text-slate-700 dark:text-slate-200'
                                  : isBlocked
                                    ? 'text-slate-800 dark:text-slate-200 font-semibold'
                                    : 'text-slate-800 dark:text-slate-200'
                              }`}
                              title={task.title}
                            >
                              {task.title}
                            </span>
                            {isCancelled && (
                              <span className="inline-flex items-center gap-0.5 text-[10px] font-semibold px-1 rounded border border-slate-300 dark:border-slate-600 bg-slate-200 dark:bg-slate-700 text-slate-800 dark:text-slate-100 shrink-0">
                                <Ban className="w-2.5 h-2.5" aria-hidden="true" />
                                <span>Anulowane</span>
                              </span>
                            )}
                            {isOverdue && (
                              <span
                                className="inline-flex items-center gap-0.5 text-[10px] font-bold px-1 rounded border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 shrink-0"
                                title="Zadanie przeterminowane!"
                              >
                                <AlertTriangle
                                  className="w-2.5 h-2.5 text-rose-700 dark:text-rose-400"
                                  aria-hidden="true"
                                />
                                <span>Po terminie</span>
                              </span>
                            )}
                            {task.isOfficialDeadline && (
                              <span
                                className={`inline-flex items-center gap-0.5 text-[10px] font-bold px-1 rounded border shrink-0 ${
                                  isCancelled
                                    ? 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200 border-slate-300 dark:border-slate-600'
                                    : isOfficialWarning
                                      ? 'bg-rose-100 text-rose-800 border-rose-300 animate-pulse'
                                      : 'bg-indigo-50 text-indigo-700 border-indigo-200'
                                }`}
                                title={
                                  isWaiting || isClosed || isCancelled
                                    ? 'Termin urzędowy'
                                    : `Termin urzędowy. Dni robocze: ${businessDaysRemaining}`
                                }
                              >
                                <ShieldAlert
                                  className={`w-2.5 h-2.5 ${
                                    isCancelled
                                      ? 'text-slate-600 dark:text-slate-300'
                                      : 'text-rose-700 dark:text-rose-400'
                                  }`}
                                  aria-hidden="true"
                                />
                                <span>{isWaiting || isClosed || isCancelled ? 'Urz.' : `${businessDaysRemaining}d`}</span>
                              </span>
                            )}
                            {isBlocked && (
                              <span title="Zadanie zablokowane (wymaga ukończenia poprzedników)">
                                <Lock
                                  className="w-3 h-3 text-rose-700 dark:text-rose-400 shrink-0"
                                  aria-hidden="true"
                                />
                              </span>
                            )}
                          </div>
                          {taskProject && (
                            <div className="text-[10px] text-slate-600 dark:text-slate-400 truncate pl-5 flex items-center gap-1">
                              <span className="font-mono text-sky-700 dark:text-sky-400 font-semibold">
                                {taskProject.key}
                              </span>
                              {(() => {
                                const comp = taskProject.companyId
                                  ? companies.find((c) => c.id === taskProject.companyId)
                                  : undefined;
                                return comp ? (
                                  <span
                                    style={getCompanyBadgeColors(comp, isDark ? 'dark' : 'light')}
                                    title={comp.name}
                                    className="font-mono text-[9px] font-bold px-1 py-0.2 rounded border shrink-0"
                                  >
                                    {comp.letter}
                                  </span>
                                ) : null;
                              })()}
                              <span aria-hidden="true">·</span>
                              <ProjectNameLabel
                                project={taskProject}
                                focusable={false}
                                className="truncate"
                              />
                            </div>
                          )}
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          {isCancelled ? (
                            <span className="text-[10px] font-medium text-slate-700 dark:text-slate-300 whitespace-nowrap">
                              Anulowano {formatTaskCancelledDate(task)}
                            </span>
                          ) : (
                            <>
                              <span className="font-mono tabular-nums text-[11px] text-slate-700 dark:text-slate-300">
                                {normalizeDurationDays(task.durationDays, 0)}d
                              </span>
                              {getPriorityBadge(task.priority)}
                            </>
                          )}
                          {assignee && (
                            <div
                              className="w-5 h-5 rounded-full bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200 text-[10px] font-bold flex items-center justify-center"
                              title={assignee.name}
                            >
                              {assignee.initials}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Right Timeline Cell */}
                    <div
                      data-testid="gantt-timeline-cell"
                      style={{ minWidth: chartWidthPx }}
                      className="flex-1 h-full relative flex items-center"
                    >
                      {/* Task Bar / Milestone marker */}
                      {isMilestone ? (
                        <div
                          role="button"
                          tabIndex={0}
                          data-testid="gantt-task-bar"
                          data-task-id={task.id}
                          data-cancelled={isCancelled ? 'true' : undefined}
                          data-start-date={task.startDate}
                          data-due-date={task.dueDate}
                          data-duration-days={String(normalizeDurationDays(task.durationDays, 0))}
                          style={{ left: `${leftPercent}%` }}
                          className={`absolute z-10 -ml-3 flex items-center cursor-pointer group/bar ${
                            isOfficialWarning ? 'animate-official-deadline rounded' : ''
                          }`}
                          onMouseEnter={(e) => showTaskTooltip(task.id, e.currentTarget)}
                          onMouseLeave={() => hideTaskTooltip(task.id)}
                          onFocus={(e) => showTaskTooltip(task.id, e.currentTarget)}
                          onBlur={() => hideTaskTooltip(task.id)}
                          onClick={() => {
                            hideTaskTooltip(task.id);
                            onSelectTask(task);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              hideTaskTooltip(task.id);
                              onSelectTask(task);
                            }
                          }}
                          aria-describedby={taskTooltip?.taskId === task.id ? taskTooltipId : undefined}
                          aria-disabled={isLocked || isCancelled ? 'true' : undefined}
                          data-locked={lockReason ?? undefined}
                          title={
                            isCancelled
                              ? `Anulowano ${formatTaskCancelledDate(task)}`
                              : lockBarLabel ?? undefined
                          }
                          aria-label={
                            lockBarLabel
                              ? `Kamień milowy ${task.code}: ${task.title} (${lockBarLabel})`
                              : `Kamień milowy ${task.code}: ${task.title}`
                          }
                        >
                          <div
                            className={`w-6 h-6 rotate-45 shadow-sm border flex items-center justify-center hover:scale-110 transition-transform ${
                              isCancelled
                                ? 'bg-slate-300 dark:bg-slate-700 border-slate-400 dark:border-slate-500'
                                : isBlocked
                                  ? 'task-blocked-style border-rose-400'
                                  : isOverdue
                                    ? 'bg-rose-700 border-rose-800 ring-2 ring-rose-400'
                                    : 'bg-amber-700 border-amber-800'
                            }`}
                          >
                            {isCancelled ? (
                              <Ban className="w-3.5 h-3.5 text-slate-800 dark:text-slate-100 -rotate-45" aria-hidden="true" />
                            ) : (
                              <Diamond className="w-3.5 h-3.5 text-white -rotate-45" aria-hidden="true" />
                            )}
                          </div>
                          <span
                            className={`ml-2 text-xs font-semibold px-1.5 py-0.5 rounded border whitespace-nowrap shadow-xs inline-flex items-center gap-1 ${
                              isCancelled
                                ? 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100 border-slate-300 dark:border-slate-600'
                                : isBlocked
                                  ? 'task-blocked-style text-slate-800 border-slate-300'
                                  : isOverdue
                                    ? 'bg-rose-50 text-rose-900 border-rose-300 font-bold'
                                    : 'bg-amber-50/90 text-amber-900 border-amber-200'
                            }`}
                          >
                            {isCancelled && (
                              <span className="inline-flex items-center gap-0.5 text-[10px] font-bold">
                                <Ban className="w-3 h-3" aria-hidden="true" />
                                <span>Anulowane:</span>
                              </span>
                            )}
                            <span className={isCancelled ? 'line-through' : ''}>{task.title}</span>{' '}
                            {isOverdue && (
                              <span className="text-rose-700 font-bold ml-1">(Po terminie)</span>
                            )}{' '}
                            {taskProject && (
                              <span className="opacity-85 font-normal text-[10px]">
                                [{taskProject.key}: {getProjectDisplayName(taskProject)}]
                              </span>
                            )}
                          </span>
                        </div>
                      ) : (
                        <div
                          data-testid={`gantt-bar-${task.id}`}
                          data-task-id={task.id}
                          data-reschedule-preview={previewChange?.reason}
                          style={{
                            left: `${leftPercent}%`,
                            width: `${Math.max(2.2, widthPercent)}%`,
                          }}
                          className={`absolute h-9 rounded-md ${
                            isDragging || previewChange ? 'transition-none' : 'transition-all'
                          } ${previewChange ? 'z-20' : ''}`}
                        >
                          <div
                            role="button"
                            tabIndex={0}
                            data-testid="gantt-task-bar"
                            data-task-id={task.id}
                            data-cancelled={isCancelled ? 'true' : undefined}
                            data-locked={lockReason ?? undefined}
                            data-start-date={displayStartDate}
                            data-due-date={displayDueDate}
                            data-duration-days={String(durationDays)}
                            data-draggable={canDrag ? 'true' : 'false'}
                            aria-disabled={isLocked || isCancelled ? 'true' : undefined}
                            onPointerDown={
                              canDrag
                                ? (e) => handleBarPointerDown(e, task, 'move')
                                : undefined
                            }
                            onPointerMove={canDrag ? handleBarPointerMove : undefined}
                            onPointerUp={canDrag ? handleBarPointerUp : undefined}
                            onPointerCancel={canDrag ? handleBarPointerCancel : undefined}
                            onMouseEnter={(e) => {
                              if (!isDragging) showTaskTooltip(task.id, e.currentTarget);
                            }}
                            onMouseLeave={() => hideTaskTooltip(task.id)}
                            onFocus={(e) => {
                              if (!isDragging) showTaskTooltip(task.id, e.currentTarget);
                            }}
                            onBlur={() => hideTaskTooltip(task.id)}
                            onClick={() => {
                              if (suppressClickTaskIdRef.current === task.id) {
                                suppressClickTaskIdRef.current = null;
                                return;
                              }
                              hideTaskTooltip(task.id);
                              onSelectTask(task);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                hideTaskTooltip(task.id);
                                onSelectTask(task);
                              }
                            }}
                            aria-describedby={taskTooltip?.taskId === task.id ? taskTooltipId : undefined}
                            aria-label={
                              lockBarLabel
                                ? `Pasek zadania ${task.code}: ${task.title} (${lockBarLabel})`
                                : `Pasek zadania ${task.code}: ${task.title}`
                            }
                            title={
                              isCancelled
                                ? `Anulowano ${formatTaskCancelledDate(task)}`
                                : lockBarLabel
                                  ? lockBarLabel
                                  : isWaiting
                                    ? formatWaitingTaskDeadlineText(task.durationDays)
                                    : undefined
                            }
                            className={`relative w-full h-full rounded-md ${
                              canDrag
                                ? isDraggedSelf && dragOverlay?.mode === 'move'
                                  ? 'cursor-grabbing touch-none'
                                  : 'cursor-grab active:cursor-grabbing touch-none'
                                : isLocked
                                  ? 'cursor-not-allowed'
                                  : 'cursor-pointer'
                            } ${
                              isDragging || previewChange ? 'transition-none' : 'transition-all'
                            } hover:ring-2 hover:ring-sky-400 shadow-xs flex items-center overflow-hidden border text-[11px] font-medium group/bar ${
                              isCancelled
                                ? 'border-slate-400 dark:border-slate-600 text-slate-900 dark:text-slate-100 bg-slate-100 dark:bg-slate-800'
                                : isBlocked
                                  ? 'task-blocked-style border-slate-400 !text-slate-800'
                                  : isOverdue
                                    ? 'border-rose-500 ring-2 ring-rose-500/80 bg-slate-800 text-white'
                                    : isWaiting
                                      ? 'border-purple-400 bg-purple-800 text-white'
                                      : 'border-slate-300/80 bg-slate-700 text-white'
                            } ${previewRingClass} ${isOfficialWarning && !previewChange ? 'animate-official-deadline' : ''}`}
                          >
                            {isCancelled && (
                              <svg
                                aria-hidden="true"
                                className="absolute inset-0 w-full h-full pointer-events-none"
                              >
                                <rect
                                  width="100%"
                                  height="100%"
                                  fill={
                                    isDark
                                      ? 'url(#gantt-cancelled-hatch-dark)'
                                      : 'url(#gantt-cancelled-hatch-light)'
                                  }
                                />
                              </svg>
                            )}

                            {/* Completed Progress fill (if not blocked and not cancelled) */}
                            {!isBlocked && !isCancelled && (
                              <div
                                style={{ width: `${task.progress}%` }}
                                className={`h-full absolute left-0 top-0 ${
                                  isDragging || previewChange ? 'transition-none' : 'transition-all'
                                } ${
                                  isClosed
                                    ? 'bg-emerald-700'
                                    : isWaiting
                                      ? 'bg-purple-700'
                                      : isOverdue
                                        ? 'bg-rose-700'
                                        : task.priority === 'critical'
                                          ? 'bg-rose-700'
                                          : 'bg-sky-700'
                                }`}
                              />
                            )}

                            {/* Content inside bar with project name */}
                            <div
                              className={`relative z-10 ${
                                canDrag ? 'px-2.5' : 'px-2'
                              } flex items-center justify-between w-full min-w-0 pointer-events-none`}
                            >
                              <div className="flex flex-col min-w-0 leading-tight">
                                <div className="flex items-center gap-1 min-w-0">
                                  {isCancelled && (
                                    <>
                                      <Ban className="w-3 h-3 text-slate-800 dark:text-slate-100 shrink-0" aria-hidden="true" />
                                      <span className="text-[9px] font-bold uppercase tracking-tight bg-slate-200/90 dark:bg-slate-700/90 text-slate-900 dark:text-slate-100 px-1 rounded shrink-0">
                                        Anulowane
                                      </span>
                                    </>
                                  )}
                                  {isBlocked && (
                                    <Lock className="w-3 h-3 text-rose-700 shrink-0" aria-hidden="true" />
                                  )}
                                  {task.isOfficialDeadline && !isCancelled && (
                                    <ShieldAlert
                                      className="w-3 h-3 text-rose-200 shrink-0"
                                      aria-hidden="true"
                                    />
                                  )}
                                  {isOverdue && (
                                    <span
                                      className="bg-rose-700 text-white text-[9px] font-bold px-1 rounded shrink-0 mr-1"
                                      title="Zadanie przeterminowane!"
                                    >
                                      Po terminie
                                    </span>
                                  )}
                                  <span
                                    className={`truncate font-semibold text-[11px] ${
                                      isCancelled
                                        ? 'line-through text-slate-900 dark:text-slate-100'
                                        : 'drop-shadow-xs'
                                    }`}
                                  >
                                    {task.title}
                                  </span>
                                </div>
                                {taskProject && (
                                  <span
                                    className={`truncate text-[9px] font-mono ${
                                      isCancelled
                                        ? 'text-slate-700 dark:text-slate-300'
                                        : isBlocked
                                          ? 'text-slate-800'
                                          : 'opacity-95 drop-shadow-xs text-white'
                                    }`}
                                  >
                                    [{taskProject.key}] {getProjectDisplayName(taskProject)}
                                  </span>
                                )}
                              </div>
                              <span
                                className={`font-mono tabular-nums text-[10px] ml-1.5 shrink-0 self-center ${
                                  isCancelled ? 'text-slate-800 dark:text-slate-200' : 'opacity-95'
                                }`}
                              >
                                {durationDays}d
                              </span>
                            </div>
                          </div>

                          {canDrag && (
                            <>
                              <div
                                data-testid={`gantt-handle-left-${task.id}`}
                                aria-hidden="true"
                                onPointerDown={(e) => handleBarPointerDown(e, task, 'resize-start')}
                                onPointerMove={handleBarPointerMove}
                                onPointerUp={handleBarPointerUp}
                                onPointerCancel={handleBarPointerCancel}
                                className="absolute left-0 top-0 bottom-0 w-2 cursor-ew-resize touch-none z-20 rounded-l-md hover:bg-white/30"
                              />
                              <div
                                data-testid={`gantt-handle-right-${task.id}`}
                                aria-hidden="true"
                                onPointerDown={(e) => handleBarPointerDown(e, task, 'resize-end')}
                                onPointerMove={handleBarPointerMove}
                                onPointerUp={handleBarPointerUp}
                                onPointerCancel={handleBarPointerCancel}
                                className="absolute right-0 top-0 bottom-0 w-2 cursor-ew-resize touch-none z-20 rounded-r-md hover:bg-white/30"
                              />
                            </>
                          )}
                        </div>
                      )}

                      {/* Znaczniki wydarzeń zadania (np. pisma, uzupełnienia, telefony) — nieprzeciągalne */}
                      {Array.isArray(task.events) &&
                        task.events.length > 0 &&
                        groupTaskEventsByDate(task.events).map((group) => {
                          const evIdx = daysList.findIndex((d) => d.dateStr === group.date);
                          const evOffset =
                            evIdx !== -1
                              ? evIdx
                              : Math.max(
                                  0,
                                  Math.floor(
                                    (parseIsoDate(group.date).getTime() - minDate.getTime()) /
                                      (1000 * 60 * 60 * 24)
                                  )
                                );
                          const evLeftPercent =
                            totalDays > 0
                              ? Math.min(99.5, Math.max(0.5, ((evOffset + 0.5) / totalDays) * 100))
                              : 0;
                          const firstEv = group.events[0];
                          const isIncomingPhone = firstEv.kind === 'telefon_przychodzacy';
                          const isOutgoingPhone = firstEv.kind === 'telefon_wychodzacy';
                          const isEmail = firstEv.kind === 'email';
                          const markerAriaLabel =
                            group.events.length > 1
                              ? `Wydarzenia (${group.events.length}) w dniu ${group.date} dla zadania ${task.code}: ${firstEv.title}`
                              : `Wydarzenie (${getTaskEventKindLabel(firstEv.kind)}) w dniu ${group.date} dla zadania ${task.code}: ${firstEv.title}`;

                          const markerColorClass = isIncomingPhone
                            ? 'bg-sky-700 hover:bg-sky-800 ring-sky-800/70 dark:ring-sky-300/70'
                            : isOutgoingPhone
                              ? 'bg-indigo-700 hover:bg-indigo-800 ring-indigo-800/70 dark:ring-indigo-300/70'
                              : isEmail
                                ? 'bg-emerald-700 hover:bg-emerald-800 ring-emerald-800/70 dark:ring-emerald-300/70'
                                : 'bg-orange-700 hover:bg-orange-800 ring-orange-800/70 dark:ring-orange-300/70';

                          return (
                            <button
                              key={`${task.id}-ev-${group.date}`}
                              type="button"
                              data-testid="gantt-task-event-marker"
                              data-task-id={task.id}
                              data-event-date={group.date}
                              data-event-kind={firstEv.kind}
                              data-event-count={String(group.events.length)}
                              data-draggable="false"
                              draggable={false}
                              aria-label={markerAriaLabel}
                              aria-describedby={
                                taskTooltip?.taskId === task.id ? taskTooltipId : undefined
                              }
                              style={{ left: `${evLeftPercent}%` }}
                              onPointerDown={(e) => {
                                e.stopPropagation();
                              }}
                              onPointerMove={(e) => {
                                e.stopPropagation();
                              }}
                              onPointerUp={(e) => {
                                e.stopPropagation();
                              }}
                              onMouseEnter={(e) => {
                                if (!isDragging) showTaskTooltip(task.id, e.currentTarget);
                              }}
                              onMouseLeave={() => hideTaskTooltip(task.id)}
                              onFocus={(e) => {
                                if (!isDragging) showTaskTooltip(task.id, e.currentTarget);
                              }}
                              onBlur={() => hideTaskTooltip(task.id)}
                              onClick={(e) => {
                                e.stopPropagation();
                                hideTaskTooltip(task.id);
                                onSelectTask(task);
                              }}
                              className={`absolute z-30 -translate-x-1/2 top-1/2 -translate-y-1/2 w-6 h-5 rounded ${markerColorClass} text-white border-2 border-white dark:border-slate-900 ring-1 shadow-md flex items-center justify-center cursor-pointer focus:outline-none focus:ring-2 focus:ring-sky-500 transition-transform hover:scale-110`}
                            >
                              {isIncomingPhone ? (
                                <PhoneIncoming className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                              ) : isOutgoingPhone ? (
                                <PhoneOutgoing className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                              ) : isEmail ? (
                                <Mail className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                              ) : (
                                <FileText className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                              )}
                              {group.events.length > 1 && (
                                <span
                                  aria-hidden="true"
                                  className="absolute -top-2 -right-2 min-w-[14px] h-[14px] px-0.5 rounded-full bg-slate-900 dark:bg-orange-100 text-white dark:text-slate-900 text-[9px] font-bold leading-[14px] text-center border border-white dark:border-slate-900"
                                >
                                  {group.events.length}
                                </span>
                              )}
                            </button>
                          );
                        })}

                      {/* Znaczniki terminów uzupełnienia (oddzielne od daty otrzymania, ikona flagi, nieprzeciągalne) */}
                      {Array.isArray(task.events) &&
                        task.events.length > 0 &&
                        groupTaskEventDeadlinesByDate(task.events).map((group) => {
                          const dueIdx = daysList.findIndex((d) => d.dateStr === group.date);
                          const dueOffset =
                            dueIdx !== -1
                              ? dueIdx
                              : Math.max(
                                  0,
                                  Math.floor(
                                    (parseIsoDate(group.date).getTime() - minDate.getTime()) /
                                      (1000 * 60 * 60 * 24)
                                  )
                                );
                          const dueLeftPercent =
                            totalDays > 0
                              ? Math.min(99.5, Math.max(0.5, ((dueOffset + 0.5) / totalDays) * 100))
                              : 0;
                          const firstEv = group.events[0];
                          const deadlineStatus = getEventDeadlineStatus(group.date, todayStr);
                          const statusPart = deadlineStatus.label ? ` (${deadlineStatus.label})` : '';
                          const deadlineAriaLabel =
                            group.events.length > 1
                              ? `Terminy uzupełnienia (${group.events.length}) w dniu ${group.date}${statusPart} dla zadania ${task.code}: ${firstEv.title}`
                              : `Termin uzupełnienia w dniu ${group.date}${statusPart} dla zadania ${task.code}: ${firstEv.title}`;
                          const deadlineColorClass = deadlineStatus.isOverdue
                            ? 'bg-rose-700 hover:bg-rose-800 ring-rose-800/70 dark:ring-rose-300/70'
                            : 'bg-amber-700 hover:bg-amber-800 ring-amber-800/70 dark:ring-amber-300/70';

                          return (
                            <button
                              key={`${task.id}-ev-due-${group.date}`}
                              type="button"
                              data-testid="gantt-task-event-deadline-marker"
                              data-task-id={task.id}
                              data-event-due-date={group.date}
                              data-overdue={deadlineStatus.isOverdue ? 'true' : 'false'}
                              data-event-count={String(group.events.length)}
                              data-draggable="false"
                              draggable={false}
                              aria-label={deadlineAriaLabel}
                              title={deadlineAriaLabel}
                              aria-describedby={
                                taskTooltip?.taskId === task.id ? taskTooltipId : undefined
                              }
                              style={{ left: `${dueLeftPercent}%` }}
                              onPointerDown={(e) => {
                                e.stopPropagation();
                              }}
                              onPointerMove={(e) => {
                                e.stopPropagation();
                              }}
                              onPointerUp={(e) => {
                                e.stopPropagation();
                              }}
                              onMouseEnter={(e) => {
                                if (!isDragging) showTaskTooltip(task.id, e.currentTarget);
                              }}
                              onMouseLeave={() => hideTaskTooltip(task.id)}
                              onFocus={(e) => {
                                if (!isDragging) showTaskTooltip(task.id, e.currentTarget);
                              }}
                              onBlur={() => hideTaskTooltip(task.id)}
                              onClick={(e) => {
                                e.stopPropagation();
                                hideTaskTooltip(task.id);
                                onSelectTask(task);
                              }}
                              className={`absolute z-30 -translate-x-1/2 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full ${deadlineColorClass} text-white border-2 border-white dark:border-slate-900 ring-1 shadow-md flex items-center justify-center cursor-pointer focus:outline-none focus:ring-2 focus:ring-sky-500 transition-transform hover:scale-110`}
                            >
                              <Flag className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                              {group.events.length > 1 && (
                                <span
                                  aria-hidden="true"
                                  className="absolute -top-2 -right-2 min-w-[14px] h-[14px] px-0.5 rounded-full bg-slate-900 dark:bg-amber-100 text-white dark:text-slate-900 text-[9px] font-bold leading-[14px] text-center border border-white dark:border-slate-900"
                                >
                                  {group.events.length}
                                </span>
                              )}
                            </button>
                          );
                        })}

                      {/* Project name information on hover (ukryte, gdy aktywna bogata chmurka zadania) */}
                      {taskProject && !isDragging && taskTooltip?.taskId !== task.id && (
                        <div
                          style={{ left: `${leftPercent + widthPercent}%` }}
                          className="absolute ml-2 hidden group-hover:flex items-center gap-1.5 z-20 pointer-events-none"
                        >
                          <div className="flex items-center gap-1.5 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 px-2 py-0.5 rounded text-[11px] shadow-md transition-colors whitespace-nowrap font-medium">
                            <Briefcase
                              className="w-3 h-3 text-sky-700 dark:text-sky-400 shrink-0"
                              aria-hidden="true"
                            />
                            <span className="font-mono text-sky-700 dark:text-sky-300 font-bold">
                              [{taskProject.key}]
                            </span>
                            <span className="truncate max-w-[200px]">
                              {getProjectDisplayName(taskProject)}
                            </span>
                            {hasDistinctShortName(taskProject) && (
                              <span className="text-[10px] text-slate-600 dark:text-slate-300">
                                ({taskProject.name})
                              </span>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </ScrollRegion>

      {taskTooltip && !isDragging && (() => {
        const hoveredTask = filteredTasks.find((t) => t.id === taskTooltip.taskId);
        if (!hoveredTask) return null;
        const hoveredProject = projects.find((p) => p.id === hoveredTask.projectId);
        const hoveredLockReason = isTaskLocked(hoveredTask, orderedStatuses);
        const hoveredLockLabel = hoveredLockReason ? getTaskLockBarLabel(hoveredLockReason) : null;
        return (
          <GanttTaskTooltip
            task={hoveredTask}
            project={hoveredProject}
            taskStatuses={orderedStatuses}
            lockLabel={hoveredLockLabel}
            anchorRect={taskTooltip.anchorRect}
            tooltipId={taskTooltipId}
          />
        );
      })()}

      {(dragOverlay || contractorDragOverlay) && (
        <div
          data-testid="gantt-drag-tooltip"
          style={{
            left: (dragOverlay ?? contractorDragOverlay)!.cursorX + 14,
            top: Math.max(8, (dragOverlay ?? contractorDragOverlay)!.cursorY - 38),
          }}
          className="fixed z-50 pointer-events-none rounded-md border border-slate-700 bg-slate-900 text-white px-2.5 py-1 text-[11px] font-mono tabular-nums shadow-lg whitespace-nowrap"
        >
          {formatPolishDateRange(
            (dragOverlay ?? contractorDragOverlay)!.startDate,
            (dragOverlay ?? contractorDragOverlay)!.dueDate
          )}{' '}
          · {formatPolishDaysCount((dragOverlay ?? contractorDragOverlay)!.durationDays)}
        </div>
      )}

      <GanttRescheduleModal
        task={pendingReschedule?.task ?? null}
        allTasks={tasks}
        taskStatuses={orderedStatuses}
        orders={orderScheduleNodes}
        projectRevisionsById={projectRevisionsById}
        startDate={pendingReschedule?.startDate ?? ''}
        dueDate={pendingReschedule?.dueDate ?? ''}
        onDatesChange={(nextStart, nextDue) =>
          setPendingReschedule((prev) =>
            prev ? { ...prev, startDate: nextStart, dueDate: nextDue } : prev
          )
        }
        onCancel={() => setPendingReschedule(null)}
        onAccept={handleAcceptReschedule}
      />

      <GanttContractorModal
        item={pendingContractorEdit?.item ?? null}
        projectTasks={tasks}
        initialDates={pendingContractorEdit?.initialDates ?? null}
        isFromDrag={Boolean(pendingContractorEdit?.isFromDrag)}
        onCancel={() => setPendingContractorEdit(null)}
        onOpenContractor={onOpenContractor}
        onSave={async (item, payload) => {
          if (!onSaveContractorSchedule) {
            return { ok: false, error: 'Zapis terminu zamówienia nie jest dostępny.' };
          }
          return onSaveContractorSchedule(item, payload);
        }}
      />

      {debugWheelEnabled && (
        <GanttWheelDebugOverlay
          rootRef={ganttRootRef}
          scrollContainerRef={scrollContainerRef}
          handlerTracesRef={wheelHandlerTracesRef}
        />
      )}
    </ViewShell>
  );
};
