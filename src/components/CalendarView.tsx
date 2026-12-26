import React, { useState, useMemo } from 'react';
import { ViewShell } from './ViewShell';
import { Task, Project, User, Company } from '../types';
import { generateGoogleCalendarUrl, downloadIcsFile } from '../utils/calendar';
import { 
  ChevronLeft, 
  ChevronRight, 
  Calendar as CalendarIcon, 
  Download, 
  ExternalLink, 
  Plus, 
  Diamond, 
  AlertCircle,
  Lock,
  ShieldAlert,
  Ban
} from 'lucide-react';
import { isApproachingOfficialDeadline, getBusinessDaysRemaining } from '../utils/businessDays';
import { getTodayIso } from '../utils/today';
import { isPolishHoliday } from '../utils/polishHolidays';
import { getProjectDisplayName } from '../utils/projectMeta';
import { getCompanyBadgeColors } from '../utils/colorContrast';
import { useIsDarkTheme } from '../hooks/useIsDarkTheme';
import { ProjectNameLabel } from './ProjectNameLabel';
import { can, canUserUseCompanyPermission } from '../utils/permissions';
import { useVariables } from '../hooks/useVariables';
import {
  getOrderedTaskStatuses,
  getTaskStatusMeta,
  isTaskCancelled,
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

interface CalendarViewProps {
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
  onOpenNewTaskWithDate: (dateStr: string) => void;
}

const MONTH_NAMES_PL = [
  'Styczeń', 'Luty', 'Marzec', 'Kwiecień', 'Maj', 'Czerwiec',
  'Lipiec', 'Sierpień', 'Wrzesień', 'Październik', 'Listopad', 'Grudzień'
];

const DAY_NAMES_PL = ['Poniedziałek', 'Wtorek', 'Środa', 'Czwartek', 'Piątek', 'Sobota', 'Niedziela'];

export const CalendarView: React.FC<CalendarViewProps> = ({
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
  onOpenNewTaskWithDate,
}) => {
  const isDark = useIsDarkTheme();
  const { taskStatuses: rawTaskStatuses } = useVariables();
  const orderedStatuses = useMemo(
    () => getOrderedTaskStatuses(rawTaskStatuses),
    [rawTaskStatuses]
  );
  // Current calendar view date: start from current month
  const [currentDate, setCurrentDate] = useState<Date>(() => new Date());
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

  const activeProject = useMemo(() => {
    return projects.find((p) => p.id === selectedProjectId);
  }, [projects, selectedProjectId]);

  const canCreateTask = useMemo(() => {
    if (!currentUser) return true;
    if (activeProject) {
      return can(currentUser, 'tasks.edit', activeProject);
    }
    return (
      can(currentUser, 'tasks.edit') ||
      canUserUseCompanyPermission(currentUser, 'tasks.edit') ||
      projects.some((p) => can(currentUser, 'tasks.edit', p))
    );
  }, [currentUser, activeProject, projects]);

  const cancelledCount = useMemo(
    () =>
      tasks.filter(
        (t) => (!selectedProjectId || t.projectId === selectedProjectId) && isTaskCancelled(t)
      ).length,
    [tasks, selectedProjectId]
  );

  const filteredTasks = useMemo(() => {
    return tasks.filter((t) => {
      if (selectedProjectId && t.projectId !== selectedProjectId) return false;
      if (!effectiveShowCancelled && isTaskCancelled(t)) return false;
      return true;
    });
  }, [tasks, selectedProjectId, effectiveShowCancelled]);

  const year = currentDate.getFullYear();
  const month = currentDate.getMonth();

  // Navigation
  const prevMonth = () => {
    setCurrentDate(new Date(year, month - 1, 1));
  };

  const nextMonth = () => {
    setCurrentDate(new Date(year, month + 1, 1));
  };

  const setToday = () => {
    setCurrentDate(new Date());
  };

  // Calendar cells generation (Monday to Sunday)
  const calendarDays = useMemo(() => {
    const firstDay = new Date(year, month, 1);
    const lastDay = new Date(year, month + 1, 0);

    // Monday is 0, Sunday is 6
    let startingDayOfWeek = firstDay.getDay() - 1;
    if (startingDayOfWeek === -1) startingDayOfWeek = 6;

    const days = [];

    // Previous month padding
    const prevMonthLastDay = new Date(year, month, 0).getDate();
    for (let i = startingDayOfWeek - 1; i >= 0; i--) {
      const dayNum = prevMonthLastDay - i;
      const prevDate = new Date(year, month - 1, dayNum);
      const mStr = String(prevDate.getMonth() + 1).padStart(2, '0');
      const dStr = String(dayNum).padStart(2, '0');
      days.push({
        dateStr: `${prevDate.getFullYear()}-${mStr}-${dStr}`,
        dayNum,
        isCurrentMonth: false,
        date: prevDate,
      });
    }

    // Current month days
    for (let i = 1; i <= lastDay.getDate(); i++) {
      const mStr = String(month + 1).padStart(2, '0');
      const dStr = String(i).padStart(2, '0');
      days.push({
        dateStr: `${year}-${mStr}-${dStr}`,
        dayNum: i,
        isCurrentMonth: true,
        date: new Date(year, month, i),
      });
    }

    // Next month padding to fill complete weeks
    const remainingDays = 42 - days.length;
    for (let i = 1; i <= remainingDays; i++) {
      const nextDate = new Date(year, month + 1, i);
      const mStr = String(nextDate.getMonth() + 1).padStart(2, '0');
      const dStr = String(i).padStart(2, '0');
      days.push({
        dateStr: `${nextDate.getFullYear()}-${mStr}-${dStr}`,
        dayNum: i,
        isCurrentMonth: false,
        date: nextDate,
      });
    }

    return days;
  }, [year, month]);

  const todayStr = getTodayIso();

  const handleExportAllToIcs = () => {
    const pName = activeProject ? getProjectDisplayName(activeProject) : 'Wszystkie Projekty';
    downloadIcsFile(filteredTasks, `terminarz-${year}-${month + 1}.ics`, pName);
  };

  return (
    <ViewShell
      label="Siatka terminarza"
      activeFiltersCount={!effectiveShowCancelled ? 1 : 0}
      contentClassName="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg shadow-sm"
      header={
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg shadow-xs flex flex-wrap items-center justify-between gap-3 p-3 sm:px-4">
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-2">
              <CalendarIcon className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                {MONTH_NAMES_PL[month]} {year}
              </h2>
            </div>

            <div className="flex items-center gap-1 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md shadow-xs p-0.5">
              <button
                type="button"
                onClick={prevMonth}
                className="p-1 hover:bg-slate-100 dark:hover:bg-slate-700 rounded text-slate-600 dark:text-slate-300 transition-colors"
                title="Poprzedni miesiąc"
                aria-label="Poprzedni miesiąc"
              >
                <ChevronLeft className="w-4 h-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={setToday}
                className="px-2.5 py-0.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 rounded transition-colors"
              >
                Bieżący
              </button>
              <button
                type="button"
                onClick={nextMonth}
                className="p-1 hover:bg-slate-100 dark:hover:bg-slate-700 rounded text-slate-600 dark:text-slate-300 transition-colors"
                title="Następny miesiąc"
                aria-label="Następny miesiąc"
              >
                <ChevronRight className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          </div>

          {/* Action Buttons: Export to Google Calendar / .ics */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleExportAllToIcs}
              className="flex items-center gap-1.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600 text-slate-700 dark:text-slate-200 text-xs font-medium px-3 py-1.5 rounded shadow-xs hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors"
              title="Pobierz plik terminarza .ics kompatybilny z Google Calendar, Outlook i Apple Calendar"
            >
              <Download className="w-3.5 h-3.5 text-slate-600 dark:text-slate-400" aria-hidden="true" />
              <span>Pobierz terminarz (.ics)</span>
            </button>

            <a
              href="https://calendar.google.com/calendar/r/settings/export"
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-1.5 bg-sky-700 hover:bg-sky-600 text-white text-xs font-medium px-3 py-1.5 rounded shadow-xs transition-colors"
              title="Otwórz ustawienia importu Google Calendar"
            >
              <CalendarIcon className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Importuj w Google Calendar</span>
              <ExternalLink className="w-3 h-3 opacity-85" aria-hidden="true" />
            </a>
          </div>
        </div>
      }
      filters={
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg px-3 sm:px-4 py-2 flex flex-wrap items-center justify-end gap-2 text-xs">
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
      }
    >
      {filteredTasks.length === 0 && (() => {
        const msg = buildWorkspaceFilterEmptyMessage({
          subject: 'zadań',
          selectedProject: activeProject ?? null,
          companyFilter,
          companies,
        });
        if (!msg) return null;
        return (
          <div className="bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800">
            <WorkspaceFilterEmptyState
              message={msg}
              onResetFilters={onResetWorkspaceFilters}
              compact
            />
          </div>
        );
      })()}

      {/* Weekdays Header */}
      <div className="sticky top-0 z-10 grid grid-cols-7 border-b border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-800 text-xs font-semibold text-slate-600 dark:text-slate-300">
        {DAY_NAMES_PL.map((name) => (
          <div key={name} className="py-2.5 px-3 border-r border-slate-200 dark:border-slate-700 last:border-r-0 text-center sm:text-left">
            <span className="hidden sm:inline">{name}</span>
            <span className="sm:hidden">{name.slice(0, 2)}</span>
          </div>
        ))}
      </div>

      {/* Calendar Grid */}
      <div className="grid grid-cols-7 divide-x divide-y divide-slate-200 dark:divide-slate-800 bg-slate-200/50 dark:bg-slate-800/50">
        {calendarDays.map((day) => {
          // Tasks due on this day or spanning this day
          const dayTasks = filteredTasks.filter(
            (t) => t.dueDate === day.dateStr || (t.startDate <= day.dateStr && t.dueDate >= day.dateStr)
          );

          const isToday = day.dateStr === todayStr;
          const isHoliday = isPolishHoliday(day.dateStr);

          return (
            <div
              key={day.dateStr}
              onClick={() => {
                if (!canCreateTask) return;
                onOpenNewTaskWithDate(day.dateStr);
              }}
              className={`min-h-[130px] p-2 relative group flex flex-col justify-between transition-colors ${
                !day.isCurrentMonth
                  ? 'bg-slate-50/60 dark:bg-slate-950/60 text-slate-600 dark:text-slate-400'
                  : isHoliday
                  ? 'bg-rose-50/30 dark:bg-rose-950/20 text-slate-800 dark:text-slate-200'
                  : 'bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200'
              } ${isToday ? 'ring-2 ring-inset ring-sky-500 bg-sky-50/20 dark:bg-sky-950/40' : 'hover:bg-slate-50/80 dark:hover:bg-slate-800/60'}`}
            >
              {/* Day Number Header */}
              <div className="flex items-center justify-between mb-1.5">
                <div className="flex items-center gap-1">
                  <span
                    className={`text-xs font-mono tabular-nums ${
                      isToday
                        ? 'bg-sky-700 text-white font-bold w-5 h-5 rounded-full flex items-center justify-center'
                        : isHoliday
                        ? 'text-rose-700 dark:text-rose-400 font-bold'
                        : day.isCurrentMonth
                        ? 'text-slate-700 dark:text-slate-200 font-semibold'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                    title={isHoliday ? 'Święto ustawowo wolne od pracy' : undefined}
                  >
                    {day.dayNum}
                  </span>
                  {isHoliday && day.isCurrentMonth && (
                    <span className="text-[9px] font-sans font-semibold text-rose-700 dark:text-rose-400">
                      Święto
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  disabled={!canCreateTask}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!canCreateTask) return;
                    onOpenNewTaskWithDate(day.dateStr);
                  }}
                  className="opacity-0 group-hover:opacity-100 focus:opacity-100 focus-within:opacity-100 disabled:opacity-40 disabled:cursor-not-allowed text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white p-0.5 rounded transition-opacity"
                  title={
                    canCreateTask
                      ? `Dodaj zadanie na dzień ${day.dateStr}`
                      : 'Brak uprawnienia: tasks.edit. Poproś administratora.'
                  }
                  aria-label={`Dodaj zadanie na dzień ${day.dateStr}`}
                >
                  <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>

              {/* Tasks on this day */}
              <div className="space-y-1 flex-1 overflow-y-auto max-h-[85px]">
                {dayTasks.map((task) => {
                  const isWaiting = task.status === 'waiting';
                  const isCancelled = isTaskCancelled(task);
                  const isClosed = isTaskStatusClosed(task.status, orderedStatuses);
                  const statusMeta = getTaskStatusMeta(task.status, orderedStatuses);
                  const isOverdue =
                    !isWaiting &&
                    !isClosed &&
                    !isCancelled &&
                    task.dueDate < todayStr;
                  const isMilestone = task.type === 'milestone';

                  const isBlocked = !isCancelled && task.status === 'blocked';
                  const isOfficialWarning =
                    !isCancelled && isApproachingOfficialDeadline(task, undefined, orderedStatuses);
                  const businessDaysRemaining = getBusinessDaysRemaining(task.dueDate);

                  let badgeColor = 'bg-slate-100 text-slate-800 border-slate-200 dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700';
                  if (isCancelled) {
                    badgeColor =
                      'bg-slate-200/90 text-slate-800 border-slate-300 dark:bg-slate-800 dark:text-slate-200 dark:border-slate-600';
                  } else if (isBlocked) {
                    badgeColor = 'task-blocked-style border-slate-300';
                  } else if (isOverdue) {
                    badgeColor = 'bg-rose-50/90 text-rose-900 border-rose-300 dark:bg-rose-950/60 dark:text-rose-200 dark:border-rose-800';
                  } else if (isWaiting) {
                    badgeColor = 'bg-purple-50 text-purple-900 border-purple-200 dark:bg-purple-950/50 dark:text-purple-200 dark:border-purple-800';
                  } else if (isClosed) {
                    badgeColor = 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-200 dark:border-emerald-800';
                  } else if (task.priority === 'critical') {
                    badgeColor = 'bg-rose-50 text-rose-800 border-rose-200';
                  } else if (task.priority === 'high') {
                    badgeColor = 'bg-amber-50 text-amber-900 border-amber-200';
                  }

                  const taskProj = projects.find((p) => p.id === task.projectId);

                  return (
                    <div
                      key={task.id}
                      role="button"
                      tabIndex={0}
                      data-cancelled={isCancelled ? 'true' : undefined}
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectTask(task);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          e.stopPropagation();
                          onSelectTask(task);
                        }
                      }}
                      aria-label={`Zadanie ${task.code}: ${task.title}`}
                      className={`text-[11px] p-1.5 rounded border leading-tight cursor-pointer transition-all hover:scale-[1.01] ${badgeColor} ${
                        isMilestone ? 'font-semibold' : ''
                      } ${isOfficialWarning ? 'animate-official-deadline' : ''}`}
                      title={`${task.code} - ${task.title} [${taskProj ? getProjectDisplayName(taskProj) : ''}] (${statusMeta.label})${
                        isCancelled
                          ? ` [Anulowano ${formatTaskCancelledDate(task)}]`
                          : isOverdue
                            ? ' [PRZETERMINOWANE]'
                            : ''
                      }${
                        task.isOfficialDeadline && !isWaiting && !isClosed && !isCancelled
                          ? ` [Termin urzędowy: pozostało ${businessDaysRemaining} dni roboczych]`
                          : task.isOfficialDeadline
                            ? ' [Termin urzędowy]'
                            : ''
                      }`}
                    >
                      <div className="flex items-center gap-1 truncate">
                        {isCancelled ? (
                          <Ban className="w-2.5 h-2.5 text-slate-700 dark:text-slate-300 shrink-0" aria-hidden="true" />
                        ) : (
                          <>
                            {isMilestone && <Diamond className="w-2.5 h-2.5 text-amber-700 fill-amber-500 shrink-0" aria-hidden="true" />}
                            {isBlocked && <Lock className="w-2.5 h-2.5 text-rose-700 shrink-0" aria-hidden="true" />}
                            {task.isOfficialDeadline && (
                              <ShieldAlert className={`w-2.5 h-2.5 shrink-0 ${isOfficialWarning ? 'text-rose-700 animate-pulse' : 'text-indigo-700'}`} aria-hidden="true" />
                            )}
                            {isOverdue && (
                              <span title="Termin przekroczony!">
                                <AlertCircle className="w-2.5 h-2.5 text-rose-700 shrink-0" aria-hidden="true" />
                              </span>
                            )}
                          </>
                        )}
                        <span className="font-mono text-[9px] opacity-85 shrink-0">{task.code}</span>
                        <span className={`truncate font-semibold ${isCancelled ? 'line-through' : ''}`}>
                          {task.title}
                        </span>
                        {isCancelled && (
                          <span className="text-[9px] font-semibold px-1 rounded bg-slate-300/80 dark:bg-slate-700 text-slate-800 dark:text-slate-100 shrink-0">
                            Anulowane
                          </span>
                        )}
                      </div>
                      {taskProj && (
                        <div className="text-[9px] font-mono opacity-95 truncate mt-0.5 text-sky-700 dark:text-sky-300 font-medium flex items-center gap-1">
                          <span>[{taskProj.key}]</span>
                          {(() => {
                            const comp = taskProj.companyId
                              ? companies.find((c) => c.id === taskProj.companyId)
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
                          <ProjectNameLabel project={taskProj} focusable={false} className="truncate" />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Day footer count */}
              {dayTasks.length > 3 && (
                <div className="text-[10px] text-slate-600 dark:text-slate-400 font-mono mt-1 text-right">
                  +{dayTasks.length - 3} więcej
                </div>
              )}
            </div>
          );
        })}
      </div>
    </ViewShell>
  );
};
