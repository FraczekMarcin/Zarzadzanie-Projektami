import React, { useState, useMemo, useRef, useEffect } from 'react';
import { ScrollRegion } from './ScrollRegion';
import { ViewShell } from './ViewShell';
import { Task, Project, User, TaskStatus, Priority, Company } from '../types';
import { generateGoogleCalendarUrl } from '../utils/calendar';
import { useMenuDismiss } from '../hooks/useDismissOnOutsideClick';
import { 
  Plus, 
  Calendar, 
  Clock, 
  CheckCircle2, 
  AlertCircle, 
  Diamond, 
  Bug, 
  Sparkles, 
  Layers, 
  ArrowRight,
  ArrowLeft,
  Lock,
  ShieldAlert,
  RotateCcw,
  Check,
  ChevronDown,
  FileText,
  Ban
} from 'lucide-react';
import { isApproachingOfficialDeadline, getBusinessDaysRemaining } from '../utils/businessDays';
import { getTodayIso } from '../utils/today';
import { getCompanyBadgeColors } from '../utils/colorContrast';
import { useIsDarkTheme } from '../hooks/useIsDarkTheme';
import { ProjectNameLabel } from './ProjectNameLabel';
import { can, canUserUseCompanyPermission } from '../utils/permissions';
import { useVariables } from '../hooks/useVariables';
import {
  formatWaitingTaskDeadlineText,
  getOrderedTaskStatuses,
  getSelectableTaskStatuses,
  getTaskStatusBorderClass,
  getTaskStatusMeta,
  isTaskCancelled,
  isTaskCompleted,
  isTaskStatusClosed,
} from '../utils/taskMeta';

import {
  formatTaskCancelledDate,
  getShowCancelledTasksPreference,
  setShowCancelledTasksPreference,
} from '../utils/taskCancelUi';
import {
  buildWorkspaceFilterEmptyMessage,
  type ProjectCompanyFilter,
} from '../utils/projectFilters';
import { WorkspaceFilterEmptyState } from './projects/WorkspaceFilterEmptyState';

interface KanbanViewProps {
  tasks: Task[];
  projects: Project[];
  companies?: Company[];
  users: User[];
  currentUser?: User | null;
  selectedProjectId: string | null;
  companyFilter?: ProjectCompanyFilter;
  onResetWorkspaceFilters?: () => void;
  showCancelledTasks?: boolean;
  onToggleShowCancelledTasks?: (show: boolean) => void;
  recentlyUnblockedTaskIds?: Set<string>;
  onSelectTask: (task: Task) => void;
  onOpenNewTask: () => void;
  onUpdateStatus: (taskId: string, newStatus: TaskStatus) => void;
}

export const KanbanView: React.FC<KanbanViewProps> = ({
  tasks,
  projects,
  companies = [],
  users,
  currentUser,
  selectedProjectId,
  companyFilter = 'all',
  onResetWorkspaceFilters,
  showCancelledTasks,
  onToggleShowCancelledTasks,
  recentlyUnblockedTaskIds,
  onSelectTask,
  onOpenNewTask,
  onUpdateStatus,
}) => {
  const isDark = useIsDarkTheme();
  const { taskStatuses: rawTaskStatuses } = useVariables();
  const orderedStatuses = useMemo(
    () => getOrderedTaskStatuses(rawTaskStatuses),
    [rawTaskStatuses]
  );

  const selectableStatuses = useMemo(
    () => getSelectableTaskStatuses(orderedStatuses),
    [orderedStatuses]
  );

  const allColumns = useMemo(
    () =>
      selectableStatuses.map((s) => ({
        id: s.id as TaskStatus,
        label: s.label,
        headerColor: getTaskStatusBorderClass(s.color),
        isCompletedCol: Boolean(s.isClosed),
      })),
    [selectableStatuses]
  );

  const flowStatusOrder = useMemo(
    () => selectableStatuses.filter((s) => s.id !== 'blocked').map((s) => s.id as TaskStatus),
    [selectableStatuses]
  );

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
  // Mode: 'active' (completed tasks removed from board), 'completed' (view dedicated to closed tasks), 'all_columns'
  const [viewTab, setViewTab] = useState<'active' | 'completed'>('active');
  const [showDoneColumnOnBoard, setShowDoneColumnOnBoard] = useState(false);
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

  // Accessible move menu state & screen reader live announcements
  const [openMoveMenuTaskId, setOpenMoveMenuTaskId] = useState<string | null>(null);
  const [highlightedOptionIdx, setHighlightedOptionIdx] = useState<number>(0);
  const [liveAnnouncement, setLiveAnnouncement] = useState<string>('');
  const [moveErrorBanner, setMoveErrorBanner] = useState<string | null>(null);

  const menuTriggerRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const menuContainerRef = useRef<HTMLDivElement | null>(null);
  const menuOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const prevStatusMapRef = useRef<Map<string, TaskStatus> | null>(null);
  const [localUnblockedIds, setLocalUnblockedIds] = useState<Set<string>>(() => new Set());
  const localUnblockTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(() => {
    const prevMap = prevStatusMapRef.current;
    const nextMap = new Map<string, TaskStatus>();
    const newlyUnlocked: string[] = [];
    for (const t of tasks) {
      nextMap.set(t.id, t.status);
      if (prevMap) {
        const oldStatus = prevMap.get(t.id);
        if (oldStatus === 'blocked' && t.status !== 'blocked') {
          newlyUnlocked.push(t.id);
        }
      }
    }
    prevStatusMapRef.current = nextMap;

    if (newlyUnlocked.length > 0) {
      setLocalUnblockedIds((prev) => {
        const next = new Set(prev);
        for (const id of newlyUnlocked) next.add(id);
        return next;
      });
      for (const id of newlyUnlocked) {
        const oldTimer = localUnblockTimersRef.current.get(id);
        if (oldTimer) clearTimeout(oldTimer);
        const timer = setTimeout(() => {
          localUnblockTimersRef.current.delete(id);
          setLocalUnblockedIds((prev) => {
            if (!prev.has(id)) return prev;
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
        }, 900);
        localUnblockTimersRef.current.set(id, timer);
      }
    }
  }, [tasks]);

  useEffect(() => {
    const timersMap = localUnblockTimersRef.current;
    return () => {
      for (const timer of timersMap.values()) clearTimeout(timer);
      timersMap.clear();
    };
  }, []);

  useMenuDismiss({
    isOpen: Boolean(openMoveMenuTaskId),
    menuRef: menuContainerRef,
    triggerRef: () =>
      openMoveMenuTaskId ? menuTriggerRefs.current[openMoveMenuTaskId] || null : null,
    onClose: () => setOpenMoveMenuTaskId(null),
  });

  const projectTasks = useMemo(() => {
    return tasks.filter((t) => {
      if (selectedProjectId && t.projectId !== selectedProjectId) return false;
      return true;
    });
  }, [tasks, selectedProjectId]);

  const activeTasks = useMemo(
    () =>
      projectTasks.filter(
        (t) => !isTaskStatusClosed(t.status, orderedStatuses) && !isTaskCancelled(t)
      ),
    [projectTasks, orderedStatuses]
  );
  const completedTasks = useMemo(
    () => projectTasks.filter((t) => isTaskCompleted(t, orderedStatuses)),
    [projectTasks, orderedStatuses]
  );
  const cancelledTasks = useMemo(
    () => projectTasks.filter((t) => isTaskCancelled(t)),
    [projectTasks]
  );

  // Which columns to display on the board
  const activeColumns = useMemo(() => {
    const baseCols = showDoneColumnOnBoard
      ? allColumns
      : allColumns.filter((c) => !c.isCompletedCol);
    if (!effectiveShowCancelled) {
      return baseCols;
    }
    const cancelledMeta = getTaskStatusMeta('cancelled', orderedStatuses);
    return [
      ...baseCols,
      {
        id: 'cancelled' as TaskStatus,
        label: cancelledMeta.label,
        headerColor: 'border-slate-400 dark:border-slate-600',
        isCompletedCol: true,
        isCancelledCol: true,
      },
    ];
  }, [showDoneColumnOnBoard, allColumns, effectiveShowCancelled, orderedStatuses]);

  const getTypeIcon = (type: string) => {
    switch (type) {
      case 'rysunek':
        return <Layers className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" aria-hidden="true" />;
      case 'opis':
        return <FileText className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />;
      case 'uzgodnienia':
        return <Diamond className="w-3.5 h-3.5 text-purple-600 dark:text-purple-400 fill-purple-500/20" aria-hidden="true" />;
      case 'urzad':
        return <Clock className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" aria-hidden="true" />;
      case 'milestone':
        return <Diamond className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 fill-amber-500" aria-hidden="true" />;
      case 'bug':
        return <Bug className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400" aria-hidden="true" />;
      case 'feature':
        return <Sparkles className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" aria-hidden="true" />;
      case 'phase':
        return <Layers className="w-3.5 h-3.5 text-slate-700 dark:text-slate-300" aria-hidden="true" />;
      default:
        return <CheckCircle2 className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" aria-hidden="true" />;
    }
  };

  const getPriorityLabel = (priority: Priority) => {
    switch (priority) {
      case 'critical':
        return <span className="text-rose-700 dark:text-rose-400 font-semibold text-[11px]">Krytyczny</span>;
      case 'high':
        return <span className="text-amber-700 dark:text-amber-400 font-medium text-[11px]">Wysoki</span>;
      case 'normal':
        return <span className="text-blue-700 dark:text-blue-400 font-medium text-[11px]">Normalny</span>;
      case 'low':
        return <span className="text-slate-600 dark:text-slate-400 text-[11px]">Niski</span>;
    }
  };

  const getNextStatus = (current: TaskStatus): TaskStatus | null => {
    const idx = flowStatusOrder.indexOf(current);
    if (idx >= 0 && idx < flowStatusOrder.length - 1) return flowStatusOrder[idx + 1];
    return null;
  };

  const getPrevStatus = (current: TaskStatus): TaskStatus | null => {
    const idx = flowStatusOrder.indexOf(current);
    if (idx > 0) return flowStatusOrder[idx - 1];
    return null;
  };

  const announceStatusMove = (task: Task, targetStatus: TaskStatus) => {
    const colLabel = getTaskStatusMeta(targetStatus, orderedStatuses).label;
    setLiveAnnouncement(`Zadanie ${task.title} przeniesiono do ${colLabel}`);
  };

  const handleMoveStatus = (task: Task, targetStatus: TaskStatus): boolean => {
    if (isTaskCancelled(task) || isTaskCancelled(targetStatus)) return false;
    const blockerIds = task.blockingTaskIds || task.dependencies || [];
    const unfinishedBlockers = tasks.filter(
      (t) => blockerIds.includes(t.id) && !isTaskStatusClosed(t.status, orderedStatuses)
    );

    if (
      unfinishedBlockers.length > 0 &&
      (targetStatus === 'in_progress' || isTaskStatusClosed(targetStatus, orderedStatuses))
    ) {
      setMoveErrorBanner(
        `Nie można przesunąć zadania „${task.title}”. Jest ono zablokowane przez ${unfinishedBlockers.length} niezakończone zadania.`
      );
      return false;
    }

    setMoveErrorBanner(null);
    onUpdateStatus(task.id, targetStatus);
    announceStatusMove(task, targetStatus);
    return true;
  };

  const handleRevertCompleted = (task: Task) => {
    onUpdateStatus(task.id, 'in_progress');
    announceStatusMove(task, 'in_progress');
  };

  const openMoveMenu = (taskId: string) => {
    setOpenMoveMenuTaskId(taskId);
    setHighlightedOptionIdx(0);
    window.requestAnimationFrame(() => {
      menuOptionRefs.current[0]?.focus({ preventScroll: true });
    });
  };

  const closeMoveMenu = (taskId: string, restoreFocus = true) => {
    setOpenMoveMenuTaskId(null);
    if (restoreFocus) {
      window.requestAnimationFrame(() => {
        menuTriggerRefs.current[taskId]?.focus({ preventScroll: true });
      });
    }
  };

  return (
    <ViewShell
      label={viewTab === 'completed' ? 'Lista ukończonych zadań' : 'Tablica Kanban'}
      contentMode={viewTab === 'active' ? 'custom' : 'scroll'}
      activeFiltersCount={
        (viewTab === 'active' && showDoneColumnOnBoard ? 1 : 0) +
        (viewTab === 'active' && !effectiveShowCancelled ? 1 : 0)
      }
      contentClassName={
        viewTab === 'completed'
          ? 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-4 sm:p-6 space-y-4'
          : ''
      }
      header={
        <div className="space-y-2">
          {/* Screen reader polite live region for task status moves */}
          <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
            {liveAnnouncement}
          </div>

          {/* Inline assertive error banner when blocked task cannot be moved */}
          {moveErrorBanner && (
            <div
              role="alert"
              aria-live="assertive"
              className="flex items-center justify-between gap-3 px-4 py-2.5 rounded-lg border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 text-xs font-medium"
            >
              <div className="flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 text-rose-700 dark:text-rose-400" aria-hidden="true" />
                <span>{moveErrorBanner}</span>
              </div>
              <button
                type="button"
                onClick={() => setMoveErrorBanner(null)}
                className="text-rose-700 dark:text-rose-300 hover:underline font-semibold shrink-0"
              >
                Zamknij
              </button>
            </div>
          )}

          {/* Top filter bar: Aktywne vs Wyróżnik Ukończone */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-2.5 px-3 sm:px-4 flex flex-wrap items-center justify-between gap-2.5 shadow-xs">
            <div className="flex flex-wrap items-center gap-2 text-xs" role="tablist" aria-label="Widok zadań Kanban">
              <button
                type="button"
                role="tab"
                aria-selected={viewTab === 'active'}
                onClick={() => setViewTab('active')}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md font-semibold transition-colors ${
                  viewTab === 'active'
                    ? 'bg-sky-700 text-white shadow-xs'
                    : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <span>Aktywne zadania</span>
                <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono ${
                  viewTab === 'active' ? 'bg-sky-800 text-white' : 'bg-slate-200 dark:bg-slate-700 text-slate-800 dark:text-slate-200'
                }`}>
                  {activeTasks.length}
                </span>
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={viewTab === 'completed'}
                onClick={() => setViewTab('completed')}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md font-semibold transition-colors ${
                  viewTab === 'completed'
                    ? 'bg-emerald-700 text-white shadow-xs'
                    : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Wyróżnik: Ukończone</span>
                <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono ${
                  viewTab === 'completed' ? 'bg-emerald-700 text-white' : 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300'
                }`}>
                  {completedTasks.length}
                </span>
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
              className="flex items-center gap-1.5 bg-slate-900 dark:bg-sky-700 hover:bg-slate-800 dark:hover:bg-sky-800 disabled:bg-slate-300 dark:disabled:bg-slate-800 text-white disabled:text-slate-600 dark:disabled:text-slate-400 disabled:cursor-not-allowed text-xs font-medium px-3 py-1.5 rounded transition-colors shadow-xs shrink-0"
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Nowe zadanie</span>
            </button>
          </div>
        </div>
      }
      filters={
        viewTab === 'active' ? (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg px-3 sm:px-4 py-2 flex flex-wrap items-center justify-between gap-3 text-xs">
            <label className="flex items-center gap-2 cursor-pointer text-slate-700 dark:text-slate-300 select-none">
              <input
                type="checkbox"
                checked={showDoneColumnOnBoard}
                onChange={(e) => setShowDoneColumnOnBoard(e.target.checked)}
                className="rounded border-slate-300 text-sky-600 focus:ring-sky-500"
              />
              <span>Pokaż stany zamknięte („Ukończone”) na tablicy</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer text-slate-700 dark:text-slate-200 select-none">
              <input
                type="checkbox"
                checked={effectiveShowCancelled}
                onChange={(e) => handleToggleCancelled(e.target.checked)}
                data-testid="toggle-show-cancelled-tasks"
                className="rounded border-slate-300 dark:border-slate-600 text-sky-600 focus:ring-sky-500"
              />
              <span>Pokaż anulowane ({cancelledTasks.length})</span>
            </label>
          </div>
        ) : undefined
      }
    >
      {projectTasks.length === 0 && (() => {
        const selectedProj = selectedProjectId
          ? projects.find((p) => p.id === selectedProjectId) ?? null
          : null;
        const msg = buildWorkspaceFilterEmptyMessage({
          subject: 'zadań',
          selectedProject: selectedProj,
          companyFilter,
          companies,
        });
        if (!msg) return null;
        return (
          <div className="mb-3 rounded-xl border border-dashed border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900">
            <WorkspaceFilterEmptyState
              message={msg}
              onResetFilters={onResetWorkspaceFilters}
              compact
            />
          </div>
        );
      })()}

      {/* VIEW TAB 1: KANBAN BOARD FOR ACTIVE TASKS */}
      {viewTab === 'active' && (
        <ScrollRegion
          label="Tablica Kanban"
          data-testid="kanban-board-scroll"
          className={`flex-1 min-h-0 overflow-y-auto ${
            activeColumns.length > 5 ? 'md:overflow-x-auto md:overflow-y-hidden' : 'md:overflow-hidden'
          }`}
        >
          <div
            className={
              activeColumns.length > 5
                ? 'flex flex-col md:flex-row gap-4 md:h-full md:min-h-0 md:w-max md:min-w-full'
                : `grid grid-cols-1 md:grid-cols-2 md:auto-rows-fr ${
                    activeColumns.length === 5 ? 'lg:grid-cols-5' : 'lg:grid-cols-4'
                  } gap-4 md:h-full md:min-h-0`
            }
          >
            {activeColumns.map((col) => {
              const colTasks = projectTasks.filter((t) => t.status === col.id);
              const isCancelledCol = col.id === 'cancelled';

              return (
                <section
                  key={col.id}
                  data-testid={`kanban-column-${col.id}`}
                  aria-label={`Kolumna ${col.label} (${colTasks.length})`}
                  className={`border rounded-lg p-3 flex flex-col md:h-full md:min-h-0 ${
                    isCancelledCol
                      ? 'bg-slate-200/60 dark:bg-slate-900/75 border-slate-300 dark:border-slate-700'
                      : 'bg-slate-100/70 dark:bg-slate-800/40 border-slate-200/90 dark:border-slate-800'
                  } ${activeColumns.length > 5 ? 'md:w-[270px] md:shrink-0' : ''}`}
                >
                  {/* Column Header */}
                  <div className={`shrink-0 flex items-center justify-between pb-2 mb-2 border-b-2 ${col.headerColor}`}>
                  <div className="flex items-center gap-2">
                    {isCancelledCol && (
                      <Ban className="w-3.5 h-3.5 text-slate-700 dark:text-slate-300 shrink-0" aria-hidden="true" />
                    )}
                    <h3 className="text-xs font-bold text-slate-800 dark:text-slate-200">{col.label}</h3>
                    <span className="text-xs text-slate-700 dark:text-slate-300 font-mono tabular-nums bg-slate-200 dark:bg-slate-700 px-1.5 py-0.2 rounded-full">
                      {colTasks.length}
                    </span>
                  </div>
                  {isCancelledCol && (
                    <span className="text-[10px] font-medium text-slate-600 dark:text-slate-400">
                      Tylko do odczytu
                    </span>
                  )}

                  {col.id === 'to_do' && (
                    <button
                      type="button"
                      disabled={!canCreateTask}
                      onClick={() => {
                        if (!canCreateTask) return;
                        onOpenNewTask();
                      }}
                      className="text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white disabled:opacity-40 disabled:cursor-not-allowed p-0.5 rounded transition-colors"
                      title={
                        canCreateTask
                          ? 'Dodaj zadanie'
                          : 'Brak uprawnienia: tasks.edit. Poproś administratora.'
                      }
                      aria-label="Dodaj nowe zadanie"
                    >
                      <Plus className="w-4 h-4" aria-hidden="true" />
                    </button>
                  )}
                </div>

                {/* Cards in column */}
                <ScrollRegion
                  label={`Karty zadań w kolumnie: ${col.label}`}
                  data-testid={`kanban-col-scroll-${col.id}`}
                  className="space-y-2.5 md:flex-1 md:min-h-0 md:overflow-y-auto pr-0.5"
                >
                  {colTasks.length === 0 ? (
                    <div className="py-8 text-center text-xs text-slate-600 dark:text-slate-400">
                      Brak zadań w tej kolumnie
                    </div>
                  ) : (
                    colTasks.map((task) => {
                      const assignee = users.find((u) => u.id === task.assigneeId);
                      const project = projects.find((p) => p.id === task.projectId);
                      const isWaiting = task.status === 'waiting';
                      const isCancelled = isTaskCancelled(task);
                      const isClosed = isTaskStatusClosed(task.status, orderedStatuses);
                      const isOverdue =
                        !isWaiting &&
                        !isClosed &&
                        !isCancelled &&
                        task.dueDate < getTodayIso();
                      const isBlocked = !isCancelled && task.status === 'blocked';
                      const isOfficialWarning =
                        !isCancelled &&
                        isApproachingOfficialDeadline(task, undefined, orderedStatuses);
                      const businessDaysRemaining = getBusinessDaysRemaining(task.dueDate);
                      const gCalUrl = generateGoogleCalendarUrl(task, project);

                      const nextSt = isCancelled ? null : getNextStatus(task.status);
                      const prevSt = isCancelled ? null : getPrevStatus(task.status);
                      const isMenuOpen = !isCancelled && openMoveMenuTaskId === task.id;
                      const moveTargetColumns = allColumns.filter((c) => c.id !== task.status);
                      const isRecentlyUnblocked =
                        !isCancelled &&
                        (Boolean(recentlyUnblockedTaskIds?.has(task.id)) ||
                          localUnblockedIds.has(task.id));

                      return (
                        <article
                          key={task.id}
                          data-testid="kanban-card"
                          data-task-id={task.id}
                          data-cancelled={isCancelled ? 'true' : undefined}
                          data-unblocked-highlight={isRecentlyUnblocked ? 'true' : undefined}
                          aria-label={`Zadanie ${task.code}: ${task.title}`}
                          onClick={(e) => {
                            const target = e.target as HTMLElement | null;
                            if (target && target.closest('button, a, input, select, [role="menu"]')) return;
                            onSelectTask(task);
                          }}
                          className={`rounded-md p-3 shadow-xs hover:shadow-sm cursor-pointer transition-all group relative border ${
                            isCancelled
                              ? 'bg-slate-100/90 dark:bg-slate-800/80 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                              : isBlocked
                                ? 'task-blocked-style border-slate-300 dark:border-slate-700'
                                : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                          } ${isOfficialWarning ? 'animate-official-deadline' : ''} ${
                            isRecentlyUnblocked ? 'kanban-unblocked-highlight' : ''
                          }`}
                        >
                          {/* Top metadata */}
                          <div className="flex items-center justify-between gap-1 mb-1.5">
                            <div className="flex items-center gap-1.5">
                              {isCancelled ? (
                                <Ban className="w-3.5 h-3.5 text-slate-600 dark:text-slate-300" aria-hidden="true" />
                              ) : (
                                getTypeIcon(task.type)
                              )}
                              <span className="font-mono text-[11px] text-slate-700 dark:text-slate-300 tabular-nums font-semibold">
                                {task.code}
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5">
                              {isCancelled && (
                                <span className="text-slate-800 dark:text-slate-100 bg-slate-200 dark:bg-slate-700 px-1.5 py-0.5 rounded border border-slate-300 dark:border-slate-600 font-semibold inline-flex items-center gap-1 text-[10px]">
                                  <Ban className="w-2.5 h-2.5" aria-hidden="true" />
                                  <span>Anulowane</span>
                                </span>
                              )}
                              {isBlocked && (
                                <span className="text-rose-700 dark:text-rose-300 bg-rose-100 dark:bg-rose-950/60 p-0.5 rounded border border-rose-300 dark:border-rose-800 font-bold flex items-center gap-0.5 text-[10px]">
                                  <Lock className="w-2.5 h-2.5" aria-hidden="true" />
                                  <span>Zablokowane</span>
                                </span>
                              )}
                              {!isCancelled && getPriorityLabel(task.priority)}
                            </div>
                          </div>

                          {/* Official Deadline Alert Badge */}
                          {task.isOfficialDeadline && (
                            <div
                              className={`mb-2 flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold border ${
                                isCancelled
                                  ? 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200 border-slate-300 dark:border-slate-600'
                                  : isOfficialWarning
                                    ? 'bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 border-rose-300 dark:border-rose-800 shadow-xs'
                                    : 'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800'
                              }`}
                              title={
                                isWaiting || isClosed || isCancelled
                                  ? 'Termin urzędowy'
                                  : `Termin urzędowy. Pozostało dni roboczych: ${businessDaysRemaining}`
                              }
                            >
                              <ShieldAlert
                                className={`w-3 h-3 ${
                                  isCancelled
                                    ? 'text-slate-600 dark:text-slate-300'
                                    : isOfficialWarning
                                      ? 'text-rose-700 dark:text-rose-400 animate-bounce'
                                      : 'text-indigo-700 dark:text-indigo-300'
                                }`}
                                aria-hidden="true"
                              />
                              <span>
                                {isWaiting || isClosed || isCancelled
                                  ? 'Termin urzędowy'
                                  : `Termin urzędowy (${businessDaysRemaining} dni rob.)`}
                              </span>
                            </div>
                          )}

                          {/* Project Name */}
                          {project && (
                            <div
                              className={`text-[10px] font-mono font-semibold truncate mb-1 flex items-center gap-1 ${
                                isCancelled
                                  ? 'text-slate-700 dark:text-slate-300'
                                  : 'text-sky-700 dark:text-sky-400'
                              }`}
                            >
                              <span>[{project.key}]</span>
                              {(() => {
                                const comp = project.companyId
                                  ? companies.find((c) => c.id === project.companyId)
                                  : undefined;
                                return comp ? (
                                  <span
                                    style={getCompanyBadgeColors(comp, isDark ? 'dark' : 'light')}
                                    title={comp.name}
                                    className="font-mono text-[9px] font-bold px-1 rounded border shrink-0"
                                  >
                                    {comp.letter}
                                  </span>
                                ) : null;
                              })()}
                              <ProjectNameLabel project={project} focusable={false} className="truncate" />
                            </div>
                          )}

                          {/* Title */}
                          <h4 className="mb-2">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onSelectTask(task);
                              }}
                              aria-label={`Zadanie ${task.code}: ${task.title}`}
                              className={`w-full text-left text-xs font-semibold line-clamp-2 transition-colors rounded-xs focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-600 dark:focus-visible:ring-sky-400 cursor-pointer ${
                                isCancelled
                                  ? 'line-through text-slate-700 dark:text-slate-200 hover:text-slate-900 dark:hover:text-white'
                                  : 'text-slate-900 dark:text-white group-hover:text-sky-700 dark:group-hover:text-sky-400 hover:text-sky-700 dark:hover:text-sky-400'
                              }`}
                            >
                              {task.title}
                            </button>
                          </h4>

                          {/* Progress bar */}
                          <div className="w-full bg-slate-200 dark:bg-slate-700 rounded-full h-1.5 overflow-hidden mb-2.5">
                            <div
                              style={{ width: `${task.progress}%` }}
                              className={`h-full ${
                                isCancelled
                                  ? 'bg-slate-400 dark:bg-slate-500'
                                  : isClosed
                                    ? 'bg-emerald-500'
                                    : isBlocked
                                      ? 'bg-rose-500'
                                      : isWaiting
                                        ? 'bg-purple-500'
                                        : task.priority === 'critical'
                                          ? 'bg-rose-500'
                                          : 'bg-sky-500'
                              }`}
                            />
                          </div>

                          {/* Bottom Footer: Duration in days, Dates, Google Calendar link, Assignee */}
                          <div className="flex items-center justify-between text-[11px] text-slate-700 dark:text-slate-300 pt-1 border-t border-slate-200/70 dark:border-slate-700/70">
                            <div className="flex items-center gap-1">
                              {isCancelled ? (
                                <>
                                  <Ban className="w-3 h-3 text-slate-600 dark:text-slate-300" aria-hidden="true" />
                                  <span className="font-medium text-slate-700 dark:text-slate-200">
                                    Anulowano {formatTaskCancelledDate(task)}
                                  </span>
                                </>
                              ) : isWaiting ? (
                                <>
                                  <Clock className="w-3 h-3 text-slate-600 dark:text-slate-400" aria-hidden="true" />
                                  <span
                                    data-testid="task-waiting-deadline"
                                    className="text-[11px] font-medium text-purple-700 dark:text-purple-300"
                                  >
                                    {formatWaitingTaskDeadlineText(task.durationDays)}
                                  </span>
                                </>
                              ) : (
                                <>
                                  <Clock className="w-3 h-3 text-slate-600 dark:text-slate-400" aria-hidden="true" />
                                  <span className="font-mono tabular-nums font-semibold text-slate-700 dark:text-slate-300">
                                    {task.durationDays ?? 0}d
                                  </span>
                                  <span className="text-slate-600 dark:text-slate-400" aria-hidden="true">·</span>
                                  <span className={`font-mono tabular-nums ${isOverdue ? 'text-rose-700 dark:text-rose-400 font-bold' : ''}`}>
                                    {task.dueDate.slice(5)}
                                  </span>
                                  {isOverdue && (
                                    <span title="Termin minął!">
                                      <AlertCircle className="w-3 h-3 text-rose-700 dark:text-rose-400 ml-0.5" aria-hidden="true" />
                                      <span className="sr-only">Po terminie</span>
                                    </span>
                                  )}
                                </>
                              )}
                            </div>

                            <div className="flex items-center gap-2">
                              {!isCancelled && (
                                <a
                                  href={gCalUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  onClick={(e) => e.stopPropagation()}
                                  className="text-slate-600 dark:text-slate-400 hover:text-sky-700 dark:hover:text-sky-400 p-0.5 rounded transition-colors"
                                  title="Dodaj do Kalendarza Google"
                                  aria-label={`Dodaj zadanie ${task.title} do Kalendarza Google`}
                                >
                                  <Calendar className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                                </a>
                              )}

                              {assignee && (
                                <div
                                  className="w-5 h-5 rounded-full bg-slate-200 dark:bg-slate-700 text-slate-800 dark:text-slate-200 text-[10px] font-bold flex items-center justify-center shrink-0"
                                  title={assignee.name}
                                  aria-label={`Przypisany: ${assignee.name}`}
                                >
                                  {assignee.initials}
                                </div>
                              )}
                            </div>
                          </div>

                          {/* Quick Move Buttons & Accessible "Przenieś do…" Menu (disabled/hidden for cancelled) */}
                          {!isCancelled && (
                          <div
                            className={`mt-2 pt-1.5 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-1 text-[10px] text-slate-600 dark:text-slate-400 transition-opacity relative ${
                              isMenuOpen ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'
                            }`}
                            onClick={(e) => e.stopPropagation()}
                          >
                            {prevSt ? (
                              <button
                                type="button"
                                onClick={() => {
                                  const ok = handleMoveStatus(task, prevSt);
                                  if (ok) closeMoveMenu(task.id, false);
                                }}
                                className="flex items-center gap-0.5 hover:text-slate-900 dark:hover:text-slate-200 p-0.5 rounded"
                                title="Cofnij status"
                              >
                                <ArrowLeft className="w-3 h-3" aria-hidden="true" />
                                <span>Cofnij</span>
                              </button>
                            ) : (
                              <div />
                            )}

                            {/* Keyboard accessible status menu button */}
                            <div className="relative">
                              <button
                                ref={(el) => {
                                  menuTriggerRefs.current[task.id] = el;
                                }}
                                type="button"
                                aria-haspopup="menu"
                                aria-expanded={isMenuOpen}
                                aria-controls={isMenuOpen ? `kanban-move-menu-${task.id}` : undefined}
                                onClick={() => {
                                  if (isMenuOpen) {
                                    closeMoveMenu(task.id, false);
                                  } else {
                                    openMoveMenu(task.id);
                                  }
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    openMoveMenu(task.id);
                                  }
                                }}
                                className="flex items-center gap-0.5 px-1.5 py-0.5 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 font-semibold"
                              >
                                <span>Przenieś do…</span>
                                <ChevronDown className="w-3 h-3" aria-hidden="true" />
                              </button>

                              {isMenuOpen && (
                                <div
                                  ref={menuContainerRef}
                                  id={`kanban-move-menu-${task.id}`}
                                  role="menu"
                                  aria-label={`Przenieś zadanie ${task.title} do statusu`}
                                  className="absolute right-0 bottom-full mb-1 z-30 w-44 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl py-1"
                                  onKeyDown={(e) => {
                                    if (e.key === 'Escape') {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      closeMoveMenu(task.id, true);
                                    } else if (e.key === 'ArrowDown') {
                                      e.preventDefault();
                                      const nextIdx = (highlightedOptionIdx + 1) % moveTargetColumns.length;
                                      setHighlightedOptionIdx(nextIdx);
                                      menuOptionRefs.current[nextIdx]?.focus({ preventScroll: true });
                                    } else if (e.key === 'ArrowUp') {
                                      e.preventDefault();
                                      const prevIdx = (highlightedOptionIdx - 1 + moveTargetColumns.length) % moveTargetColumns.length;
                                      setHighlightedOptionIdx(prevIdx);
                                      menuOptionRefs.current[prevIdx]?.focus({ preventScroll: true });
                                    } else if (e.key === 'Home') {
                                      e.preventDefault();
                                      setHighlightedOptionIdx(0);
                                      menuOptionRefs.current[0]?.focus({ preventScroll: true });
                                    } else if (e.key === 'End') {
                                      e.preventDefault();
                                      const lastIdx = moveTargetColumns.length - 1;
                                      setHighlightedOptionIdx(lastIdx);
                                      menuOptionRefs.current[lastIdx]?.focus({ preventScroll: true });
                                    } else if (e.key === 'Tab') {
                                      setOpenMoveMenuTaskId(null);
                                    }
                                  }}
                                >
                                  {moveTargetColumns.map((targetCol, optIdx) => (
                                    <button
                                      key={targetCol.id}
                                      ref={(el) => {
                                        menuOptionRefs.current[optIdx] = el;
                                      }}
                                      type="button"
                                      role="menuitem"
                                      onFocus={() => setHighlightedOptionIdx(optIdx)}
                                      onClick={() => {
                                        handleMoveStatus(task, targetCol.id);
                                        setOpenMoveMenuTaskId(null);
                                        window.requestAnimationFrame(() => {
                                          menuTriggerRefs.current[task.id]?.focus({ preventScroll: true });
                                        });
                                      }}
                                      className={`w-full text-left px-3 py-1.5 text-xs flex items-center justify-between transition-colors ${
                                        highlightedOptionIdx === optIdx
                                          ? 'bg-sky-50 dark:bg-sky-950/60 text-sky-800 dark:text-sky-200 font-semibold'
                                          : 'text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                                      }`}
                                    >
                                      <span>{targetCol.label}</span>
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>

                            {nextSt && (
                              <button
                                type="button"
                                onClick={() => handleMoveStatus(task, nextSt)}
                                className="flex items-center gap-0.5 hover:text-slate-900 dark:hover:text-white font-medium text-sky-700 dark:text-sky-400 p-0.5 rounded"
                                title="Przesuń dalej"
                              >
                                <span>Dalej</span>
                                <ArrowRight className="w-3 h-3" aria-hidden="true" />
                              </button>
                            )}
                          </div>
                          )}
                        </article>
                      );
                    })
                  )}
                </ScrollRegion>
              </section>
            );
          })}
          </div>
        </ScrollRegion>
      )}

      {/* VIEW TAB 2: DEDICATED COMPLETED TASKS (WYRÓŻNIK: UKOŃCZONE) */}
      {viewTab === 'completed' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
                <span>Wyróżnik Zadań Ukończonych</span>
                <span className="text-xs px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 font-mono font-bold">
                  {completedTasks.length} pozycji
                </span>
              </h3>
              <p className="text-xs text-slate-600 dark:text-slate-400">
                Ukończone zadania zostały przeniesione z podstawowego widoku, aby zapewnić czystość i czytelność aktynej tablicy.
              </p>
            </div>
          </div>

          {completedTasks.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-600 dark:text-slate-400 space-y-2">
              <CheckCircle2 className="w-8 h-8 text-slate-600 dark:text-slate-400 mx-auto" aria-hidden="true" />
              <p>Brak ukończonych zadań w tym widoku.</p>
            </div>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
              {completedTasks.map((task) => {
                const assignee = users.find((u) => u.id === task.assigneeId);
                const project = projects.find((p) => p.id === task.projectId);

                return (
                  <div
                    key={task.id}
                    className="p-4 hover:bg-slate-50 dark:hover:bg-slate-800/50 flex items-center justify-between gap-4 transition-colors"
                  >
                    <div className="flex items-center gap-3">
                      <div className="w-8 h-8 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 flex items-center justify-center shrink-0">
                        <Check className="w-4 h-4" aria-hidden="true" />
                      </div>
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-xs font-bold text-slate-600 dark:text-slate-400">
                            {task.code}
                          </span>
                          <button
                            type="button"
                            onClick={() => onSelectTask(task)}
                            className="text-left text-xs font-bold text-slate-900 dark:text-white hover:text-sky-700 dark:hover:text-sky-400 cursor-pointer"
                          >
                            {task.title}
                          </button>
                          {project && (
                            <span className="text-[10px] text-sky-800 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/40 px-2 py-0.5 rounded border border-sky-200 dark:border-sky-800">
                              <ProjectNameLabel project={project} className="max-w-[220px] truncate" />
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-600 dark:text-slate-400 flex items-center gap-3 mt-1">
                          <span>Termin: {task.dueDate}</span>
                          <span>Czas: {task.durationDays} dni</span>
                          {assignee && <span>Wykonawca: {assignee.name}</span>}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleRevertCompleted(task)}
                        className="flex items-center gap-1.5 px-3 py-1.5 text-xs text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/50 hover:bg-sky-100 dark:hover:bg-sky-900/50 border border-sky-200 dark:border-sky-800 rounded font-medium transition-colors"
                      >
                        <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Przywróć do aktywnych</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => onSelectTask(task)}
                        className="px-2.5 py-1.5 text-xs text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded transition-colors"
                      >
                        Szczegóły
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </ViewShell>
  );
};
