import React, { useState, useMemo } from 'react';
import { ViewShell } from './ViewShell';
import { Task, Project, User, Priority, TaskStatus, Company } from '../types';
import { generateGoogleCalendarUrl } from '../utils/calendar';
import { 
  Search, 
  Calendar, 
  ExternalLink, 
  CheckCircle2, 
  Clock, 
  AlertTriangle, 
  Diamond, 
  Bug, 
  Sparkles, 
  Layers, 
  Trash2, 
  Edit3, 
  Plus,
  ArrowUpDown,
  Filter,
  Lock,
  RotateCcw,
  ShieldAlert,
  Ban
} from 'lucide-react';
import { isApproachingOfficialDeadline, getBusinessDaysRemaining } from '../utils/businessDays';
import { getTodayIso } from '../utils/today';
import { getCompanyBadgeColors } from '../utils/colorContrast';
import { useIsDarkTheme } from '../hooks/useIsDarkTheme';
import { ProjectNameLabel } from './ProjectNameLabel';
import { canCancelTask, canDeleteTasks, canRestoreCancelledTask } from '../utils/access';
import {
  formatTaskCancelledDate,
  getShowCancelledTasksPreference,
  setShowCancelledTasksPreference,
} from '../utils/taskCancelUi';
import { can, canUserUseCompanyPermission } from '../utils/permissions';
import { useVariables } from '../hooks/useVariables';
import { matchesTaskOfficeSearch } from '../utils/offices';
import {
  formatWaitingTaskDeadlineText,
  getOrderedTaskStatuses,
  getTaskStatusMeta,
  isTaskCancelled,
  isTaskCompleted,
  isTaskStatusClosed,
} from '../utils/taskMeta';
import {
  buildWorkspaceFilterEmptyMessage,
  type ProjectCompanyFilter,
} from '../utils/projectFilters';
import { WorkspaceFilterEmptyState } from './projects/WorkspaceFilterEmptyState';

interface TaskListViewProps {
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
  onSelectTask: (task: Task) => void;
  onOpenNewTask: () => void;
  onDeleteTask: (taskId: string) => void;
  onCancelTask?: (taskId: string) => void;
  onRestoreTask?: (taskId: string) => void;
  onUpdateStatus: (taskId: string, newStatus: TaskStatus) => void;
}

export const TaskListView: React.FC<TaskListViewProps> = ({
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
  onSelectTask,
  onOpenNewTask,
  onDeleteTask,
  onCancelTask,
  onRestoreTask,
  onUpdateStatus,
}) => {
  const isDark = useIsDarkTheme();
  const { taskStatuses: rawTaskStatuses, offices } = useVariables();
  const orderedStatuses = useMemo(
    () => getOrderedTaskStatuses(rawTaskStatuses),
    [rawTaskStatuses]
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [viewFilter, setViewFilter] = useState<'active' | 'completed' | 'all'>('active');
  const [statusFilter, setStatusFilter] = useState<TaskStatus | 'all'>('all');
  const [priorityFilter, setPriorityFilter] = useState<Priority | 'all'>('all');
  const [sortBy, setSortBy] = useState<'dueDate' | 'priority' | 'progress' | 'code' | 'durationDays'>('priority');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');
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

  // Counts
  const projectTasks = useMemo(() => {
    return tasks.filter((t) => !selectedProjectId || t.projectId === selectedProjectId);
  }, [tasks, selectedProjectId]);

  const activeCount = useMemo(
    () =>
      projectTasks.filter(
        (t) => !isTaskStatusClosed(t.status, orderedStatuses) && !isTaskCancelled(t)
      ).length,
    [projectTasks, orderedStatuses]
  );
  const completedCount = useMemo(
    () => projectTasks.filter((t) => isTaskCompleted(t, orderedStatuses)).length,
    [projectTasks, orderedStatuses]
  );
  const cancelledCount = useMemo(
    () => projectTasks.filter((t) => isTaskCancelled(t)).length,
    [projectTasks]
  );

  // Filter tasks
  const filteredTasks = useMemo(() => {
    return projectTasks
      .filter((t) => {
        const closed = isTaskStatusClosed(t.status, orderedStatuses);
        const completed = isTaskCompleted(t, orderedStatuses);
        const cancelled = isTaskCancelled(t);
        if (viewFilter === 'completed' && !completed) return false;
        if (cancelled && !effectiveShowCancelled) return false;
        if (viewFilter === 'active' && ((closed && !cancelled) || (!effectiveShowCancelled && cancelled))) {
          return false;
        }

        if (statusFilter !== 'all' && t.status !== statusFilter) return false;
        if (priorityFilter !== 'all' && t.priority !== priorityFilter) return false;
        if (searchQuery.trim()) {
          const q = searchQuery.toLowerCase();
          const matchesTitle = t.title.toLowerCase().includes(q);
          const matchesCode = t.code.toLowerCase().includes(q);
          const matchesDesc = t.description?.toLowerCase().includes(q);
          const matchesOffice = matchesTaskOfficeSearch(t, searchQuery, offices);
          if (!matchesTitle && !matchesCode && !matchesDesc && !matchesOffice) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const weights: Record<Priority, number> = { critical: 4, high: 3, normal: 2, low: 1 };

        if (sortBy === 'priority') {
          const pA = weights[a.priority] || 0;
          const pB = weights[b.priority] || 0;
          if (pA !== pB) {
            return sortOrder === 'asc' ? pA - pB : pB - pA;
          }
          // Secondary sort: due date ascending
          const dueA = a.dueDate || '9999-99-99';
          const dueB = b.dueDate || '9999-99-99';
          return dueA.localeCompare(dueB);
        }

        let valA: any = a[sortBy];
        let valB: any = b[sortBy];

        if (valA < valB) return sortOrder === 'asc' ? -1 : 1;
        if (valA > valB) return sortOrder === 'asc' ? 1 : -1;

        // Fallback: priority descending, then due date
        const pA = weights[a.priority] || 0;
        const pB = weights[b.priority] || 0;
        if (pA !== pB) return pB - pA;
        return (a.dueDate || '').localeCompare(b.dueDate || '');
      });
  }, [projectTasks, viewFilter, statusFilter, priorityFilter, searchQuery, sortBy, sortOrder, orderedStatuses, effectiveShowCancelled]);

  const toggleSort = (field: 'dueDate' | 'priority' | 'progress' | 'code' | 'durationDays') => {
    if (sortBy === field) {
      setSortOrder(sortOrder === 'asc' ? 'desc' : 'asc');
    } else {
      setSortBy(field);
      setSortOrder(field === 'priority' ? 'desc' : 'asc');
    }
  };

  const getTypeIcon = (type: string) => {
    switch (type) {
      case 'milestone':
        return <Diamond className="w-4 h-4 text-amber-600 dark:text-amber-400 fill-amber-500" aria-hidden="true" />;
      case 'bug':
        return <Bug className="w-4 h-4 text-rose-600 dark:text-rose-400" aria-hidden="true" />;
      case 'feature':
        return <Sparkles className="w-4 h-4 text-indigo-600 dark:text-indigo-400" aria-hidden="true" />;
      case 'phase':
        return <Layers className="w-4 h-4 text-slate-700 dark:text-slate-300" aria-hidden="true" />;
      default:
        return <CheckCircle2 className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />;
    }
  };

  const getTypeLabel = (type: string) => {
    switch (type) {
      case 'milestone':
        return 'Kamień milowy';
      case 'bug':
        return 'Błąd';
      case 'feature':
        return 'Funkcjonalność';
      case 'phase':
        return 'Etap';
      default:
        return 'Zadanie';
    }
  };

  const getPriorityStyle = (priority: Priority) => {
    switch (priority) {
      case 'critical':
        return { label: 'Krytyczny', color: 'text-rose-700 dark:text-rose-400 font-semibold' };
      case 'high':
        return { label: 'Wysoki', color: 'text-amber-700 dark:text-amber-400 font-medium' };
      case 'normal':
        return { label: 'Normalny', color: 'text-blue-700 dark:text-blue-400 font-medium' };
      case 'low':
        return { label: 'Niski', color: 'text-slate-600 dark:text-slate-400' };
    }
  };

  const getStatusBadge = (status: TaskStatus) => {
    const meta = getTaskStatusMeta(status, orderedStatuses);
    if (isTaskCancelled(status)) {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold border bg-slate-200 dark:bg-slate-700 text-slate-800 dark:text-slate-100 border-slate-300 dark:border-slate-600">
          <Ban className="w-3 h-3 shrink-0" aria-hidden="true" />
          <span>{meta.label}</span>
        </span>
      );
    }
    return (
      <span className={`px-2 py-0.5 rounded text-[11px] font-medium border ${meta.badgeClass}`}>
        {meta.label}
      </span>
    );
  };

  const activeFiltersCount =
    (viewFilter !== 'active' ? 1 : 0) +
    (statusFilter !== 'all' ? 1 : 0) +
    (priorityFilter !== 'all' ? 1 : 0) +
    (!effectiveShowCancelled ? 1 : 0) +
    (searchQuery.trim() ? 1 : 0);

  return (
    <ViewShell
      label="Tabela listy zadań"
      activeFiltersCount={activeFiltersCount}
      contentClassName="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg shadow-xs"
      header={
        <div className="p-2.5 sm:p-3 border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-slate-900 shadow-xs flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 text-xs">
            <button
              type="button"
              onClick={() => setViewFilter('active')}
              aria-pressed={viewFilter === 'active'}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded font-semibold transition-colors ${
                viewFilter === 'active'
                  ? 'bg-sky-700 text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800'
              }`}
            >
              <span>Aktywne zadania</span>
              <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono ${
                viewFilter === 'active' ? 'bg-sky-800 text-white' : 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-300'
              }`}>
                {activeCount}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setViewFilter('completed')}
              aria-pressed={viewFilter === 'completed'}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded font-semibold transition-colors ${
                viewFilter === 'completed'
                  ? 'bg-emerald-700 text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800'
              }`}
            >
              <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Wyróżnik: Ukończone</span>
              <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono ${
                viewFilter === 'completed' ? 'bg-emerald-800 text-white' : 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300'
              }`}>
                {completedCount}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setViewFilter('all')}
              aria-pressed={viewFilter === 'all'}
              className={`px-2.5 py-1.5 rounded text-xs transition-colors ${
                viewFilter === 'all'
                  ? 'bg-slate-800 text-white font-semibold'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800'
              }`}
            >
              Wszystkie ({projectTasks.length})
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
            className="flex items-center gap-1.5 bg-slate-900 dark:bg-sky-700 hover:bg-slate-800 dark:hover:bg-sky-600 disabled:bg-slate-300 dark:disabled:bg-slate-800 text-white disabled:text-slate-600 dark:disabled:text-slate-400 disabled:cursor-not-allowed text-xs font-medium px-3.5 py-1.5 rounded transition-colors shadow-xs shrink-0"
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Nowe zadanie</span>
          </button>
        </div>
      }
      filters={
        <div className="p-2.5 sm:px-3 border border-slate-200 dark:border-slate-800 rounded-lg bg-slate-50 dark:bg-slate-900 flex flex-wrap items-center justify-between gap-2.5">
          {/* Search Input */}
          <div className="relative min-w-[200px] flex-1 max-w-sm">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-400" aria-hidden="true" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Szukaj zadania lub kodu..."
              aria-label="Szukaj zadania lub kodu"
              className="w-full bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded pl-8 pr-3 py-1.5 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-sky-500"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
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

            {/* Status Filter */}
            {viewFilter === 'all' && (
              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as TaskStatus | 'all')}
                aria-label="Filtruj według statusu"
                className="bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded px-2.5 py-1.5 text-xs text-slate-700 dark:text-slate-200"
              >
                <option value="all">Wszystkie statusy</option>
                {orderedStatuses.map((st) => (
                  <option key={st.id} value={st.id}>
                    {st.label}
                  </option>
                ))}
              </select>
            )}

            {/* Priority Filter */}
            <select
              value={priorityFilter}
              onChange={(e) => setPriorityFilter(e.target.value as Priority | 'all')}
              aria-label="Filtruj według priorytetu"
              className="bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded px-2.5 py-1.5 text-xs text-slate-700 dark:text-slate-200"
            >
              <option value="all">Wszystkie priorytety</option>
              <option value="critical">Krytyczny (P1)</option>
              <option value="high">Wysoki (P2)</option>
              <option value="normal">Normalny (P3)</option>
              <option value="low">Niski (P4)</option>
            </select>
          </div>
        </div>
      }
    >
      {/* High Density Table */}
      <table className="w-full text-left border-collapse">
        <thead className="sticky top-0 z-10 bg-slate-100 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700 text-[11px] font-semibold text-slate-600 dark:text-slate-300 uppercase tracking-wider">
          <tr>
            <th scope="col" className="py-3 px-4 w-12 text-center">Typ</th>
              <th
                scope="col"
                aria-sort={sortBy === 'code' ? (sortOrder === 'asc' ? 'ascending' : 'descending') : 'none'}
                className="py-3 px-3 w-24"
              >
                <button
                  type="button"
                  onClick={() => toggleSort('code')}
                  className="flex items-center gap-1 hover:text-slate-900 dark:hover:text-white transition-colors uppercase"
                >
                  <span>Kod</span>
                  <ArrowUpDown className="w-3 h-3 opacity-70" aria-hidden="true" />
                </button>
              </th>
              <th scope="col" className="py-3 px-4 min-w-[220px]">Tytuł zadania</th>
              <th
                scope="col"
                aria-sort={sortBy === 'priority' ? (sortOrder === 'asc' ? 'ascending' : 'descending') : 'none'}
                className="py-3 px-3 w-28"
              >
                <button
                  type="button"
                  onClick={() => toggleSort('priority')}
                  className="flex items-center gap-1 hover:text-slate-900 dark:hover:text-white transition-colors uppercase"
                >
                  <span>Priorytet</span>
                  <ArrowUpDown className="w-3 h-3 opacity-70" aria-hidden="true" />
                </button>
              </th>
              <th scope="col" className="py-3 px-3 w-36">Status</th>
              <th
                scope="col"
                aria-sort={sortBy === 'durationDays' ? (sortOrder === 'asc' ? 'ascending' : 'descending') : 'none'}
                className="py-3 px-3 w-24"
              >
                <button
                  type="button"
                  onClick={() => toggleSort('durationDays')}
                  className="flex items-center gap-1 hover:text-slate-900 dark:hover:text-white transition-colors uppercase"
                >
                  <span>Czas (dni)</span>
                  <ArrowUpDown className="w-3 h-3 opacity-70" aria-hidden="true" />
                </button>
              </th>
              <th scope="col" className="py-3 px-3 w-36">Przypisany</th>
              <th
                scope="col"
                aria-sort={sortBy === 'dueDate' ? (sortOrder === 'asc' ? 'ascending' : 'descending') : 'none'}
                className="py-3 px-3 w-28"
              >
                <button
                  type="button"
                  onClick={() => toggleSort('dueDate')}
                  className="flex items-center gap-1 hover:text-slate-900 dark:hover:text-white transition-colors uppercase"
                >
                  <span>Termin</span>
                  <ArrowUpDown className="w-3 h-3 opacity-70" aria-hidden="true" />
                </button>
              </th>
              <th
                scope="col"
                aria-sort={sortBy === 'progress' ? (sortOrder === 'asc' ? 'ascending' : 'descending') : 'none'}
                className="py-3 px-3 w-28 text-right"
              >
                <button
                  type="button"
                  onClick={() => toggleSort('progress')}
                  className="flex items-center justify-end gap-1 w-full hover:text-slate-900 dark:hover:text-white transition-colors uppercase"
                >
                  <span>Postęp</span>
                  <ArrowUpDown className="w-3 h-3 opacity-70" aria-hidden="true" />
                </button>
              </th>
              <th scope="col" className="py-3 px-4 text-right w-36">Akcje</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
            {filteredTasks.length === 0 ? (
              <tr>
                <td colSpan={10} className="py-12 text-center text-slate-600 dark:text-slate-400">
                  {(() => {
                    const selectedProj = selectedProjectId
                      ? projects.find((p) => p.id === selectedProjectId) ?? null
                      : null;
                    const msg = buildWorkspaceFilterEmptyMessage({
                      subject: viewFilter === 'completed' ? 'ukończonych zadań' : 'zadań',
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
                    return viewFilter === 'completed'
                      ? 'Brak ukończonych zadań w tym widoku.'
                      : 'Brak aktywnych zadań spełniających kryteria wyszukiwania.';
                  })()}
                </td>
              </tr>
            ) : (
              filteredTasks.map((task) => {
                const assignee = users.find((u) => u.id === task.assigneeId);
                const project = projects.find((p) => p.id === task.projectId);
                const priorityMeta = getPriorityStyle(task.priority);
                const isWaiting = task.status === 'waiting';
                const isCancelled = isTaskCancelled(task);
                const isCompleted = isTaskCompleted(task, orderedStatuses);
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

                return (
                  <tr
                    key={task.id}
                    data-testid="task-list-row"
                    data-task-id={task.id}
                    data-cancelled={isCancelled ? 'true' : undefined}
                    onClick={() => onSelectTask(task)}
                    className={`cursor-pointer transition-colors ${
                      isCancelled
                        ? 'bg-slate-100/80 dark:bg-slate-800/70 text-slate-700 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800'
                        : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'
                    } ${isBlocked ? 'task-blocked-style' : ''} ${
                      isOfficialWarning ? 'animate-official-deadline' : ''
                    }`}
                  >
                    <td className="py-2.5 px-4 text-center">
                      <div className="flex items-center justify-center">
                        {isCancelled ? (
                          <Ban className="w-4 h-4 text-slate-600 dark:text-slate-300" aria-hidden="true" />
                        ) : (
                          getTypeIcon(task.type)
                        )}
                        <span className="sr-only">{getTypeLabel(task.type)}</span>
                      </div>
                    </td>

                    <td className="py-2.5 px-3 font-mono font-semibold text-slate-700 dark:text-slate-300">
                      {task.code}
                    </td>

                    <td className="py-2.5 px-4 font-medium text-slate-900 dark:text-white">
                      <div className="flex items-center gap-2 flex-wrap">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectTask(task);
                          }}
                          className={`text-left hover:underline focus:underline ${
                            isCancelled
                              ? 'line-through text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                              : 'hover:text-sky-700 dark:hover:text-sky-400'
                          }`}
                        >
                          {task.title}
                        </button>
                        {task.isOfficialDeadline && (
                          <span
                            className={`text-[10px] font-bold px-1.5 py-0.2 rounded border ${
                              isCancelled
                                ? 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200 border-slate-300 dark:border-slate-600'
                                : isOfficialWarning
                                  ? 'bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 border-rose-300 dark:border-rose-800'
                                  : 'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800'
                            }`}
                            title={
                              isWaiting || isClosed || isCancelled
                                ? 'Termin urzędowy'
                                : `Termin urzędowy. Pozostało ${businessDaysRemaining} dni roboczych`
                            }
                          >
                            {isWaiting || isClosed || isCancelled
                              ? 'Urzędowy'
                              : `Urzędowy (${businessDaysRemaining}d)`}
                          </span>
                        )}
                        {isBlocked && (
                          <span className="text-[10px] font-bold bg-rose-100 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 px-1 py-0.2 rounded flex items-center gap-0.5">
                            <Lock className="w-2.5 h-2.5" aria-hidden="true" />
                            <span>Blokada</span>
                          </span>
                        )}
                        {isOverdue && (
                          <span className="text-[10px] font-bold bg-rose-100 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 px-1.5 py-0.5 rounded border border-rose-300 dark:border-rose-800 flex items-center gap-0.5" title="Zadanie przeterminowane!">
                            <AlertTriangle className="w-2.5 h-2.5" aria-hidden="true" />
                            <span>Po terminie</span>
                          </span>
                        )}
                      </div>
                      {project && (
                        <div className="text-[11px] text-slate-600 dark:text-slate-400 flex items-center gap-1.5">
                          <span className="font-mono font-semibold">{project.key}</span>
                          {(() => {
                            const comp = project.companyId
                              ? companies.find((c) => c.id === project.companyId)
                              : undefined;
                            return comp ? (
                              <span
                                style={getCompanyBadgeColors(comp, isDark ? 'dark' : 'light')}
                                title={comp.name}
                                className="font-mono text-[10px] font-bold px-1 rounded border"
                              >
                                {comp.letter}
                              </span>
                            ) : null;
                          })()}
                          <span>·</span>
                          <ProjectNameLabel
                            project={project}
                            stopClickPropagationOnTouch
                            className="truncate"
                          />
                        </div>
                      )}
                    </td>

                    <td className={`py-2.5 px-3 ${priorityMeta.color}`}>
                      {priorityMeta.label}
                    </td>

                    <td className="py-2.5 px-3">
                      {getStatusBadge(task.status)}
                    </td>

                    <td className="py-2.5 px-3 font-mono text-slate-700 dark:text-slate-300 font-bold">
                      {task.durationDays ?? 0} dni
                    </td>

                    <td className="py-2.5 px-3 text-slate-600 dark:text-slate-400">
                      {assignee ? (
                        <div className="flex items-center gap-1.5">
                          <div className="w-5 h-5 rounded-full bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-300 text-[10px] font-bold flex items-center justify-center">
                            {assignee.initials}
                          </div>
                          <span className="truncate max-w-[100px]">{assignee.name}</span>
                        </div>
                      ) : (
                        <span className="text-slate-600 dark:text-slate-400 italic">Nieprzypisane</span>
                      )}
                    </td>

                    <td className={`py-2.5 px-3 font-mono ${isOverdue ? 'text-rose-700 dark:text-rose-400 font-bold' : 'text-slate-700 dark:text-slate-300'}`}>
                      {isCancelled ? (
                        <span className="text-[11px] font-sans font-medium text-slate-700 dark:text-slate-300">
                          Anulowano {formatTaskCancelledDate(task)}
                        </span>
                      ) : isWaiting ? (
                        <span
                          data-testid="task-waiting-deadline"
                          className="text-[11px] font-sans font-medium text-purple-700 dark:text-purple-300"
                        >
                          {formatWaitingTaskDeadlineText(task.durationDays)}
                        </span>
                      ) : (
                        <div className="flex items-center gap-1.5">
                          <span>{task.dueDate}</span>
                          {isOverdue && (
                            <span className="text-[9px] font-sans font-bold text-rose-700 dark:text-rose-400">(!)</span>
                          )}
                        </div>
                      )}
                    </td>

                    <td className="py-2.5 px-3 text-right">
                      <div className="flex items-center justify-end gap-2">
                        <span className="font-mono text-slate-700 dark:text-slate-300">{task.progress}%</span>
                        <div className="w-12 bg-slate-200 dark:bg-slate-700 rounded-full h-1.5 overflow-hidden">
                          <div
                            style={{ width: `${task.progress}%` }}
                            className={`h-full ${
                              isCancelled
                                ? 'bg-slate-400 dark:bg-slate-500'
                                : isCompleted
                                  ? 'bg-emerald-500'
                                  : isBlocked
                                    ? 'bg-rose-500'
                                    : isWaiting
                                      ? 'bg-purple-500'
                                      : 'bg-sky-500'
                            }`}
                          />
                        </div>
                      </div>
                    </td>

                    <td className="py-2.5 px-4 text-right">
                      {(() => {
                        const canEditRowTask = currentUser
                          ? can(currentUser, 'tasks.edit', { type: 'task', task, project })
                          : true;
                        const missingTaskPermMsg = 'Brak uprawnienia: tasks.edit. Poproś administratora.';
                        const showCancelAction = Boolean(
                          onCancelTask &&
                            !isCompleted &&
                            !isCancelled &&
                            canCancelTask(currentUser, task, project)
                        );
                        const showRestoreAction = Boolean(
                          onRestoreTask &&
                            isCancelled &&
                            canRestoreCancelledTask(currentUser, task, project)
                        );
                        return (
                          <div className="flex items-center justify-end gap-1.5" onClick={(e) => e.stopPropagation()}>
                            {!isCancelled &&
                              (isClosed ? (
                                <button
                                  type="button"
                                  disabled={!canEditRowTask}
                                  onClick={() => {
                                    if (!canEditRowTask) return;
                                    onUpdateStatus(task.id, 'in_progress');
                                  }}
                                  className="p-1 text-sky-700 dark:text-sky-400 hover:bg-sky-50 dark:hover:bg-sky-950/40 disabled:opacity-40 disabled:cursor-not-allowed rounded transition-colors"
                                  title={canEditRowTask ? 'Przywróć zadanie do aktywnych' : missingTaskPermMsg}
                                  aria-label={`Przywróć zadanie ${task.code} do aktywnych`}
                                >
                                  <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  disabled={!canEditRowTask}
                                  onClick={() => {
                                    if (!canEditRowTask) return;
                                    onUpdateStatus(task.id, 'done');
                                  }}
                                  className="p-1 text-slate-600 dark:text-slate-400 hover:text-emerald-700 dark:hover:text-emerald-400 disabled:opacity-40 disabled:cursor-not-allowed rounded transition-colors"
                                  title={canEditRowTask ? 'Oznacz jako ukończone' : missingTaskPermMsg}
                                  aria-label={`Oznacz zadanie ${task.code} jako ukończone`}
                                >
                                  <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                                </button>
                              ))}

                            {showCancelAction && (
                              <button
                                type="button"
                                onClick={() => onCancelTask?.(task.id)}
                                className="p-1 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-200/70 dark:hover:bg-slate-700/70 rounded transition-colors"
                                title="Anuluj zadanie"
                                aria-label={`Anuluj zadanie ${task.code}`}
                              >
                                <Ban className="w-3.5 h-3.5" aria-hidden="true" />
                              </button>
                            )}

                            {showRestoreAction && (
                              <button
                                type="button"
                                onClick={() => onRestoreTask?.(task.id)}
                                className="p-1 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100/80 dark:hover:bg-emerald-950/60 rounded transition-colors"
                                title="Przywróć zadanie"
                                aria-label={`Przywróć zadanie ${task.code}`}
                              >
                                <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                              </button>
                            )}

                            {!isCancelled && (
                              <a
                                href={gCalUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="p-1 text-slate-600 dark:text-slate-400 hover:text-sky-700 dark:hover:text-sky-400 rounded transition-colors"
                                title="Eksportuj do Google Calendar"
                                aria-label={`Eksportuj zadanie ${task.code} do Google Calendar`}
                              >
                                <Calendar className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                              </a>
                            )}

                            {canDeleteTasks(currentUser) && (
                              <button
                                type="button"
                                onClick={() => onDeleteTask(task.id)}
                                className="p-1 text-slate-600 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-400 rounded transition-colors"
                                title="Usuń zadanie"
                                aria-label={`Usuń zadanie ${task.code}`}
                              >
                                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                              </button>
                            )}
                          </div>
                        );
                      })()}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
    </ViewShell>
  );
};
