import React, { useState, useEffect, useMemo, useRef, useCallback, Suspense, lazy } from 'react';
import { Task, Project, ProjectDeliverable, ActivityLog, Comment, ProjectTemplate, Company, ProjectNumberingSettings, Client, Contractor } from './types';
import { INITIAL_PROJECTS, INITIAL_TASKS, INITIAL_ACTIVITY } from './data/initialData';
import type { SettingsTab } from './components/SettingsModal';
import { useAuthSession, NotificationToast } from './hooks/useAuthSession';
import { useServerSync } from './hooks/useServerSync';
import { useTaskActions } from './hooks/useTaskActions';
import { useDeepLink } from './hooks/useDeepLink';
import { useDismissOnOutsideClick } from './hooks/useDismissOnOutsideClick';
import type { FormSubmitResult } from './hooks/useFormSubmit';
import type { ContractorScheduleItem } from './utils/contractors';
import type { ContractorScheduleSavePayload } from './components/GanttContractorModal';
import { ScrollRegion } from './components/ScrollRegion';
import { TaskCancelModal, TaskRestoreModal } from './components/TaskCancelRestoreModals';
import { TaskRemovalSelector } from './components/TaskRemovalSelector';
import {
  buildTaskRemovalPlan,
  getDefaultSelection,
} from './utils/taskRemovalPlan';
import {
  getShowCancelledTasksPreference,
  setShowCancelledTasksPreference,
} from './utils/taskCancelUi';

// Leniwe ładowanie widoków oraz ciężkich modali/szuflad (optymalizacja początkowego rozmiaru paczki)
const loadLoginGate = () => import('./components/LoginGate').then((m) => ({ default: m.LoginGate }));
const loadGanttChart = () => import('./components/GanttChart').then((m) => ({ default: m.GanttChart }));
const loadCalendarView = () => import('./components/CalendarView').then((m) => ({ default: m.CalendarView }));
const loadTaskListView = () => import('./components/TaskListView').then((m) => ({ default: m.TaskListView }));
const loadTaskTreeView = () => import('./components/TaskTreeView').then((m) => ({ default: m.TaskTreeView }));
const loadKanbanView = () => import('./components/KanbanView').then((m) => ({ default: m.KanbanView }));
const loadProjectsOverview = () => import('./components/ProjectsOverview').then((m) => ({ default: m.ProjectsOverview }));
const loadEconomyView = () => import('./components/EconomyView').then((m) => ({ default: m.EconomyView }));
const loadTendersView = () => import('./components/TendersView').then((m) => ({ default: m.TendersView }));
const loadContractorsView = () => import('./components/ContractorsView').then((m) => ({ default: m.ContractorsView }));
const loadTrashView = () => import('./components/TrashView').then((m) => ({ default: m.TrashView }));
const loadTaskModal = () => import('./components/TaskModal').then((m) => ({ default: m.TaskModal }));
const loadTaskDetailDrawer = () => import('./components/TaskDetailDrawer').then((m) => ({ default: m.TaskDetailDrawer }));
const loadUserAuthModal = () => import('./components/UserAuthModal').then((m) => ({ default: m.UserAuthModal }));
const loadTaskFilterModal = () => import('./components/TaskFilterModal').then((m) => ({ default: m.TaskFilterModal }));
const loadSettingsModal = () => import('./components/SettingsModal').then((m) => ({ default: m.SettingsModal }));
const loadArchiveBackupModal = () => import('./components/ArchiveBackupModal').then((m) => ({ default: m.ArchiveBackupModal }));
const loadDockerDeploymentModal = () => import('./components/DockerDeploymentModal').then((m) => ({ default: m.DockerDeploymentModal }));
const loadGitHubUpdateModal = () => import('./components/GitHubUpdateModal').then((m) => ({ default: m.GitHubUpdateModal }));
const loadGoogleCalendarSyncModal = () => import('./components/GoogleCalendarSyncModal').then((m) => ({ default: m.GoogleCalendarSyncModal }));

const LoginGate = lazy(loadLoginGate);
const GanttChart = lazy(loadGanttChart);
const CalendarView = lazy(loadCalendarView);
const TaskListView = lazy(loadTaskListView);
const TaskTreeView = lazy(loadTaskTreeView);
const KanbanView = lazy(loadKanbanView);
const ProjectsOverview = lazy(loadProjectsOverview);
const EconomyView = lazy(loadEconomyView);
const TendersView = lazy(loadTendersView);
const ContractorsView = lazy(loadContractorsView);
const TrashView = lazy(loadTrashView);
const TaskModal = lazy(loadTaskModal);
const TaskDetailDrawer = lazy(loadTaskDetailDrawer);
const UserAuthModal = lazy(loadUserAuthModal);
const TaskFilterModal = lazy(loadTaskFilterModal);
const SettingsModal = lazy(loadSettingsModal);
const ArchiveBackupModal = lazy(loadArchiveBackupModal);
const DockerDeploymentModal = lazy(loadDockerDeploymentModal);
const GitHubUpdateModal = lazy(loadGitHubUpdateModal);
const GoogleCalendarSyncModal = lazy(loadGoogleCalendarSyncModal);
import { useFocusTrap } from './utils/useFocusTrap';
import { getNextProjectCode } from './utils/projectCode';
import { downloadIcsFile } from './utils/calendar';
import { cleanupLegacyMockBackupStorage } from './utils/backupHelpers';
import { ThemeMode, getThemePreference, setThemePreference, initThemeListener } from './utils/theme';
import { CURRENT_APP_VERSION, GITHUB_REPO_URL } from './data/dockerConfig';
import { isDemoProject } from './utils/demoData';
import { sortTasksByPriorityAndDueDate } from './utils/taskSorting';
import { canViewFinance } from './utils/access';
import { can, canUserUseCompanyPermission } from './utils/permissions';
import { getProjectDisplayName, isProjectStatusClosed } from './utils/projectMeta';
import { isTaskCancelled, isTaskStatusClosed } from './utils/taskMeta';
import { getCompanyBadgeColors } from './utils/colorContrast';
import { useIsDarkTheme } from './hooks/useIsDarkTheme';
import { evaluateProjectDeadline, formatWaitingProjectDeadlineText } from './utils/deadlines';
import { useAppTimezone, useVariables } from './hooks/useVariables';
import {
  computeProgressMap,
  computeProjectProgress,
  DEFAULT_PROGRESS_WEIGHTING,
  ProgressWeighting,
} from './utils/progress';
import { 
  FolderKanban, 
  Calendar as CalendarIcon, 
  ListTodo, 
  LayoutGrid, 
  Briefcase, 
  Wallet,
  Gavel,
  Server, 
  Download, 
  Plus, 
  User as UserIcon, 
  AlertCircle, 
  ChevronDown, 
  Search,
  ExternalLink,
  ShieldCheck,
  CheckCircle2,
  Lock,
  Unlock,
  GitMerge,
  Radio,
  Cloud,
  GitBranch,
  Sparkles,
  X,
  Settings as SettingsIcon,
  Sun,
  Moon,
  Laptop,
  UserCheck,
  LogIn,
  LogOut,
  RefreshCw,
  RotateCcw,
  Info,
  Trash2,
  AlertTriangle,
  Building2
} from 'lucide-react';
import { canAccessTenders } from './utils/tenderUi';
import { canViewContractorsModule } from './utils/contractors';
import { ProjectSearchCombobox } from './components/projects/ProjectSearchCombobox';
import { CompanyFilterButtons } from './components/projects/CompanyFilterButtons';
import { OfficeFilterSelect } from './components/projects/OfficeFilterSelect';
import { doesTaskMatchOfficeFilter } from './utils/offices';
import {
  DEFAULT_PROJECT_FILTERS,
  filterProjects,
  hasActiveProjectFilters,
  reconcileProjectAndCompanySelection,
  resolveCompanyFilterChange,
  type ProjectCompanyFilter,
  type ProjectFiltersState,
} from './utils/projectFilters';
import { resolveHeaderStatusVariants } from './utils/headerStatusIndicators';

type ActiveView = 'gantt' | 'calendar' | 'tasks' | 'tree' | 'kanban' | 'projects' | 'economy' | 'tenders' | 'contractors' | 'trash';

const VIEW_PRELOADERS: Record<ActiveView, () => Promise<unknown>> = {
  gantt: loadGanttChart,
  calendar: loadCalendarView,
  tasks: loadTaskListView,
  tree: loadTaskTreeView,
  kanban: loadKanbanView,
  projects: loadProjectsOverview,
  economy: loadEconomyView,
  tenders: loadTendersView,
  contractors: loadContractorsView,
  trash: loadTrashView,
};

const preloadView = (view: ActiveView) => {
  VIEW_PRELOADERS[view]().catch(() => {});
};

const ViewLoadingFallback: React.FC = () => (
  <div
    role="status"
    aria-live="polite"
    className="flex-1 min-h-0 w-full flex items-center justify-center rounded-xl border border-slate-200/70 dark:border-slate-800/70 bg-white/60 dark:bg-slate-900/60"
  >
    <div className="flex items-center gap-2.5 text-xs font-medium text-slate-600 dark:text-slate-300">
      <RefreshCw className="w-4 h-4 animate-spin text-sky-700 dark:text-sky-400" aria-hidden="true" />
      <span>Ładowanie widoku...</span>
    </div>
  </div>
);

const LoginLoadingFallback: React.FC = () => (
  <main
    id="main-content"
    tabIndex={-1}
    className="min-h-screen bg-slate-900 flex items-center justify-center p-4 focus:outline-none"
  >
    <div role="status" aria-live="polite" className="flex items-center gap-2.5 text-xs font-medium text-slate-300">
      <RefreshCw className="w-4 h-4 animate-spin text-sky-400" aria-hidden="true" />
      <span>Ładowanie panelu logowania...</span>
    </div>
  </main>
);

export default function App() {
  const [projects, setProjects] = useState<Project[]>(INITIAL_PROJECTS);

  const [tasks, setTasks] = useState<Task[]>(INITIAL_TASKS);
  const [progressWeighting, setProgressWeighting] = useState<ProgressWeighting>(
    DEFAULT_PROGRESS_WEIGHTING
  );

  const progressMap = useMemo(
    () => computeProgressMap(tasks, { weighting: progressWeighting }),
    [tasks, progressWeighting]
  );

  const tasksWithProgress = useMemo(
    () =>
      tasks.map((t) => {
        const computed = progressMap.get(t.id);
        return computed !== undefined && computed !== t.progress
          ? { ...t, progress: computed }
          : t;
      }),
    [tasks, progressMap]
  );

  // Universal task sorting: Priority (critical -> high -> normal -> low), then due date
  const sortedTasks = useMemo(
    () => sortTasksByPriorityAndDueDate(tasksWithProgress),
    [tasksWithProgress]
  );

  const projectsWithProgress = useMemo(() => {
    const byProject = new Map<string, Task[]>();
    for (const t of tasksWithProgress) {
      const list = byProject.get(t.projectId);
      if (list) list.push(t);
      else byProject.set(t.projectId, [t]);
    }
    return projects.map((p) => {
      const computed = computeProjectProgress(byProject.get(p.id) || [], {
        weighting: progressWeighting,
      });
      return computed !== p.progress ? { ...p, progress: computed } : p;
    });
  }, [projects, tasksWithProgress, progressWeighting]);

  const [activityLogs, setActivityLogs] = useState<ActivityLog[]>(INITIAL_ACTIVITY);

  const [comments, setComments] = useState<Comment[]>([]);
  const [clients, setClients] = useState<Client[]>([]);
  const [contractors, setContractors] = useState<Contractor[]>([]);
  const [companies, setCompanies] = useState<Company[]>([]);
  const [projectNumbering, setProjectNumbering] = useState<ProjectNumberingSettings>({ scope: 'year' });

  const handleClientCreated = (created: Client) => {
    setClients((prev) => (prev.some((c) => c.id === created.id) ? prev : [...prev, created]));
  };

  const handleContractorCreated = (created: Contractor) => {
    setContractors((prev) => (prev.some((c) => c.id === created.id) ? prev : [...prev, created]));
  };

  // UI state
  const [activeView, setActiveView] = useState<ActiveView>('gantt');
  const [viewResetKey, setViewResetKey] = useState(0);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [projectFilters, setProjectFilters] = useState<ProjectFiltersState>(DEFAULT_PROJECT_FILTERS);
  const [notificationToast, setNotificationToast] = useState<NotificationToast | null>(null);

  // Modals & Drawers
  const [isTaskModalOpen, setIsTaskModalOpen] = useState(false);
  const [editingTask, setEditingTask] = useState<Task | null>(null);
  const editingTaskRef = useRef<Task | null>(null);
  editingTaskRef.current = editingTask;
  const [defaultTaskDate, setDefaultTaskDate] = useState<string | undefined>(undefined);
  const [defaultParentId, setDefaultParentId] = useState<string | undefined>(undefined);
  const [selectedTaskDetail, setSelectedTaskDetail] = useState<Task | null>(null);
  const [dependencyEventsModal, setDependencyEventsModal] = useState<{
    title: string;
    events: string[];
  } | null>(null);
  const dependencyEventsModalRef = useRef<HTMLDivElement>(null);
  const [isDockerModalOpen, setIsDockerModalOpen] = useState(false);
  const [isUserModalOpen, setIsUserModalOpen] = useState(false);
  const [isCalendarSyncModalOpen, setIsCalendarSyncModalOpen] = useState(false);
  const [isArchiveModalOpen, setIsArchiveModalOpen] = useState(false);
  const [isTaskFilterModalOpen, setIsTaskFilterModalOpen] = useState(false);
  const [taskFilterModalType, setTaskFilterModalType] = useState<'blocked' | 'critical'>('blocked');
  const [isGitHubModalOpen, setIsGitHubModalOpen] = useState(false);
  const [hasDismissedUpdateBanner, setHasDismissedUpdateBanner] = useState(false);
  const [hasUpdateAvailable, setHasUpdateAvailable] = useState<boolean>(() => {
    return localStorage.getItem('oph_update_available') === 'true';
  });

  // Settings & Theme State
  const [isSettingsModalOpen, setIsSettingsModalOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('theme');
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => getThemePreference());
  const [showCancelledTasks, setShowCancelledTasks] = useState<boolean>(() =>
    getShowCancelledTasksPreference()
  );
  const handleToggleShowCancelledTasks = useCallback((next: boolean) => {
    setShowCancelledTasks(next);
    setShowCancelledTasksPreference(next);
  }, []);
  const isDarkTheme = useIsDarkTheme();
  const { projectStatuses, projectTypes, projectDeadline, taskStatuses, offices } = useVariables();
  const appTimezone = useAppTimezone();
  const [serverBackupStatus, setServerBackupStatus] = useState<{
    active: boolean;
    lastBackup: { filename: string; timestamp: string; ageHours: number; size: number } | null;
    maxAgeHours: number;
    message?: string;
  } | null>(null);
  const [isBackupActive, setIsBackupActive] = useState<boolean>(false);
  const [systemDiskStatus, setSystemDiskStatus] = useState<{
    freeBytes: number;
    totalBytes: number;
    freePercent: number;
    level: 'ok' | 'warn' | 'critical';
  } | null>(null);
  const [trashRetentionDays, setTrashRetentionDays] = useState<number>(30);
  const [pendingDetailProjectId, setPendingDetailProjectId] = useState<string | null>(null);
  const [pendingTenderDetailId, setPendingTenderDetailId] = useState<string | null>(null);
  const [pendingContractorDetailId, setPendingContractorDetailId] = useState<string | null>(null);
  const [pendingGanttContractorOrder, setPendingGanttContractorOrder] = useState<{
    projectId: string;
    costId: string;
    requestId: number;
  } | null>(null);
  const [pendingEconomyPaymentNav, setPendingEconomyPaymentNav] = useState<{
    projectId: string;
    paymentId: string;
    sourceType: 'koszt';
    requestId: number;
  } | null>(null);
  const [tendersUpcoming7dCount, setTendersUpcoming7dCount] = useState<number>(0);
  const [smtpConfigured, setSmtpConfigured] = useState<boolean | null>(null);
  const [isSmtpBannerDismissed, setIsSmtpBannerDismissed] = useState<boolean>(() => {
    try {
      const raw = localStorage.getItem('zp_smtp_banner_dismissed_until');
      if (!raw) return false;
      const until = Number(raw);
      if (Number.isFinite(until) && until > Date.now()) {
        return true;
      }
      localStorage.removeItem('zp_smtp_banner_dismissed_until');
    } catch {}
    return false;
  });

  const [backupMigrationBannerVersion, setBackupMigrationBannerVersion] = useState(0);

  const closeEventSourceRef = useRef<() => void>(() => {});
  const logActivityRef = useRef<(action: string, taskId?: string, details?: string) => void>(() => {});
  const taskDeleteModalRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);

  const scrollActiveViewToTop = useCallback(() => {
    if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
    }
    const mainEl = mainRef.current;
    if (mainEl) {
      mainEl.scrollTop = 0;
      mainEl.scrollLeft = 0;
      const scrollContainers = mainEl.querySelectorAll<HTMLElement>(
        '[data-scroll-region="true"], .overflow-auto, .overflow-y-auto, .overflow-x-auto'
      );
      scrollContainers.forEach((el) => {
        el.scrollTop = 0;
        el.scrollLeft = 0;
      });
    }
  }, []);

  const handleNavSelect = useCallback(
    (targetView: ActiveView) => {
      if (targetView !== activeView) {
        setActiveView(targetView);
        return;
      }

      // Ponowne kliknięcie aktywnej pozycji menu: przywróć układ startowy widoku
      setSelectedProjectId(null);
      setProjectFilters({ ...DEFAULT_PROJECT_FILTERS });
      setPendingDetailProjectId(null);
      setPendingTenderDetailId(null);
      setPendingContractorDetailId(null);
      setPendingGanttContractorOrder(null);
      setPendingEconomyPaymentNav(null);
      setSelectedTaskDetail(null);
      setDependencyEventsModal(null);
      setIsTaskFilterModalOpen(false);
      setViewResetKey((prev) => prev + 1);

      scrollActiveViewToTop();
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => scrollActiveViewToTop());
      }
    },
    [activeView, scrollActiveViewToTop]
  );

  // Initialize theme listener and clean legacy mock backup localStorage keys on mount
  useEffect(() => {
    cleanupLegacyMockBackupStorage();
    const cleanup = initThemeListener((isDark) => {
      setThemeMode(getThemePreference());
    });
    return cleanup;
  }, []);

  const {
    isAuthenticated,
    setIsAuthenticated,
    setupRequired,
    users,
    setUsers,
    currentUser,
    setCurrentUser,
    refreshUsersList,
    handleLoginSuccess,
    handleLogout,
    handleRegisterUser,
    handleApproveUser,
    handleRejectUser,
    handleAddUser,
    handleDeleteUser,
    handleDeleteDemoUsers,
    handleUpdateUserPassword,
  } = useAuthSession({
    setProjects,
    setClients,
    setContractors,
    setCompanies,
    setProjectNumbering,
    setProgressWeighting,
    setTasks,
    setActivityLogs,
    setComments,
    setNotificationToast,
    setIsUserModalOpen,
    closeEventSourceRef,
    logActivityRef,
  });

  const canViewEconomy = useMemo(
    () =>
      can(currentUser, 'economy.view') ||
      canUserUseCompanyPermission(currentUser, 'economy.view') ||
      projects.some((p) => can(currentUser, 'economy.view', p) || canViewFinance(currentUser, p)),
    [projects, currentUser]
  );

  const canViewTenders = useMemo(
    () => canAccessTenders(currentUser),
    [currentUser]
  );

  const canViewContractors = useMemo(
    () => canViewContractorsModule(currentUser),
    [currentUser]
  );

  const canViewTrash = useMemo(() => {
    if (!currentUser || !currentUser.role) return false;
    if (can(currentUser, 'trash.manage') || canUserUseCompanyPermission(currentUser, 'trash.manage')) {
      return true;
    }
    const denials = new Set(currentUser.permissionDenials || []);
    if (denials.has('trash.manage')) return false;
    return currentUser.role !== 'viewer';
  }, [currentUser]);

  const canCreateAnyTask = useMemo(
    () =>
      can(currentUser, 'tasks.edit') ||
      canUserUseCompanyPermission(currentUser, 'tasks.edit') ||
      projects.some((p) => can(currentUser, 'tasks.edit', p)),
    [currentUser, projects]
  );

  // Natychmiastowe ładowanie domyślnego widoku po zalogowaniu oraz doładowanie pozostałych w bezczynności
  useEffect(() => {
    if (!isAuthenticated) return;

    preloadView('gantt');

    const preloadRemainingViews = () => {
      preloadView('tasks');
      preloadView('kanban');
      preloadView('projects');
      preloadView('calendar');
      preloadView('tree');
      if (canViewTrash) {
        preloadView('trash');
      }
      if (canViewEconomy) {
        preloadView('economy');
      }
      if (canViewTenders) {
        preloadView('tenders');
      }
      if (canViewContractors) {
        preloadView('contractors');
      }
      loadTaskDetailDrawer().catch(() => {});
      loadTaskModal().catch(() => {});
    };

    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };

    if (typeof win.requestIdleCallback === 'function') {
      const idleId = win.requestIdleCallback(preloadRemainingViews, { timeout: 2000 });
      return () => {
        if (typeof win.cancelIdleCallback === 'function') {
          win.cancelIdleCallback(idleId);
        }
      };
    }

    const timerId = window.setTimeout(preloadRemainingViews, 1500);
    return () => window.clearTimeout(timerId);
  }, [isAuthenticated, canViewEconomy, canViewTenders, canViewContractors]);

  const refreshUpcomingTendersCount = useCallback(async () => {
    if (!isAuthenticated || !canViewTenders) {
      setTendersUpcoming7dCount(0);
      return;
    }
    try {
      const res = await fetch('/api/tenders/upcoming', { credentials: 'same-origin' });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      if (data && typeof data.badgeCount7d === 'number') {
        setTendersUpcoming7dCount(data.badgeCount7d);
      }
    } catch {}
  }, [isAuthenticated, canViewTenders]);

  useEffect(() => {
    refreshUpcomingTendersCount();
  }, [refreshUpcomingTendersCount]);

  // Automatyczna weryfikacja aktualizacji przez serwerowy endpoint /api/system/check-update (wyłącznie po zalogowaniu)
  useEffect(() => {
    if (!isAuthenticated) return;
    try {
      const lastCheck = localStorage.getItem('oph_last_daily_update_check');
      const now = Date.now();
      const sixHoursMs = 6 * 60 * 60 * 1000;
      if (!lastCheck || now - Number(lastCheck) >= sixHoursMs) {
        localStorage.setItem('oph_last_daily_update_check', String(now));
        fetch('/api/system/check-update', { credentials: 'same-origin' })
          .then((res) => (res.ok ? res.json() : null))
          .then((data) => {
            if (data?.hasUpdate) {
              setHasUpdateAvailable(true);
              localStorage.setItem('oph_update_available', 'true');
            }
          })
          .catch(() => {});
      }
    } catch {}
  }, [isAuthenticated]);

  const isBackupMigrationBannerDismissed = useMemo(() => {
    if (!currentUser || currentUser.role !== 'admin') return true;
    try {
      const storageKey = `zp_backup_mock_migration_notice_v1_${currentUser.id}`;
      return localStorage.getItem(storageKey) === '1';
    } catch {
      return false;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentUser, backupMigrationBannerVersion]);

  const dismissBackupMigrationBanner = useCallback(() => {
    if (!currentUser) return;
    try {
      localStorage.setItem(`zp_backup_mock_migration_notice_v1_${currentUser.id}`, '1');
    } catch {}
    setBackupMigrationBannerVersion((v) => v + 1);
  }, [currentUser]);

  const fetchBackupStatus = useCallback(async () => {
    if (!isAuthenticated) return;
    try {
      const res = await fetch('/api/backup/status', { credentials: 'same-origin' });
      if (res.ok) {
        const data = await res.json();
        setServerBackupStatus(data);
        setIsBackupActive(Boolean(data.active));
      } else {
        setIsBackupActive(false);
      }
    } catch {
      setIsBackupActive(false);
    }
  }, [isAuthenticated]);

  // Odpytuj endpoint /api/backup/status - co 5 minut, pomijaj gdy document.hidden
  useEffect(() => {
    if (!isAuthenticated) return;
    const poll = () => {
      if (document.hidden) return;
      void fetchBackupStatus();
    };
    poll();
    const interval = setInterval(poll, 300000); // 5 minut (300 000 ms)
    return () => {
      clearInterval(interval);
    };
  }, [isAuthenticated, fetchBackupStatus]);

  const {
    hasLoadedState,
    stateRevision,
    applyRevision,
    fetchFreshState,
    createProjectOnServer,
    patchProjectOnServer,
    patchProjectFinanceOnServer,
    patchProjectDeliverableProgressOnServer,
    deleteProjectOnServer,
    createActivityOnServer,
  } = useServerSync({
    isAuthenticated,
    setIsAuthenticated,
    editingTaskRef,
    closeEventSourceRef,
    setUsers,
    setProjects,
    setClients,
    setContractors,
    setCompanies,
    setProjectNumbering,
    setProgressWeighting,
    setTasks,
    setActivityLogs,
    setComments,
    setSelectedProjectId,
    setNotificationToast,
    onPermissionsRefresh: async () => {
      try {
        const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
        if (!res.ok) return;
        const data = await res.json();
        if (data?.authenticated && data.user) {
          setCurrentUser(data.user);
        }
      } catch {}
    },
  });


  // Pobierz konfigurację retencji kosza po zalogowaniu i po zamknięciu ustawień
  useEffect(() => {
    if (!isAuthenticated) return;
    let mounted = true;
    fetch('/api/trash', { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (mounted && data && typeof data.retentionDays === 'number' && data.retentionDays > 0) {
          setTrashRetentionDays(data.retentionDays);
        }
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, [isAuthenticated, isSettingsModalOpen]);

  // Dla administratora sprawdź czy poczta SMTP jest skonfigurowana (odśwież po zamknięciu ustawień)
  useEffect(() => {
    if (!isAuthenticated || currentUser?.role !== 'admin') {
      setSmtpConfigured(null);
      return;
    }
    let mounted = true;
    fetch('/api/admin/settings', { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!mounted || !data?.smtp) return;
        setSmtpConfigured(Boolean(data.smtp.configured));
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, [isAuthenticated, currentUser?.role, isSettingsModalOpen]);

  // Dla administratora monitoruj status dysku serwera przez /api/admin/system (co 5 min, pomijaj gdy document.hidden)
  useEffect(() => {
    if (!isAuthenticated || currentUser?.role !== 'admin') {
      setSystemDiskStatus(null);
      return;
    }
    let mounted = true;
    const fetchSystemDisk = async () => {
      if (document.hidden) return;
      try {
        const res = await fetch('/api/admin/system', { credentials: 'same-origin' });
        if (!res.ok) return;
        const data = await res.json().catch(() => null);
        if (mounted && data) {
          setSystemDiskStatus(data.disk ?? null);
        }
      } catch {}
    };
    fetchSystemDisk();
    const interval = setInterval(fetchSystemDisk, 300000);
    return () => {
      mounted = false;
      clearInterval(interval);
    };
  }, [isAuthenticated, currentUser?.role, isSettingsModalOpen]);

  // Toast auto-dismiss (domyślnie 5s, np. 8s dla „Cofnij”)
  useEffect(() => {
    if (notificationToast) {
      const duration = notificationToast.durationMs ?? 5000;
      const timer = setTimeout(() => setNotificationToast(null), duration);
      return () => clearTimeout(timer);
    }
  }, [notificationToast]);

  // Activity logger helper
  const logActivity = (action: string, taskId?: string, details?: string) => {
    const validProject =
      (selectedProjectId ? projects.find((p) => p.id === selectedProjectId && !isDemoProject(p)) : undefined) ||
      projects.find((p) => !isDemoProject(p));

    const newLog: ActivityLog = {
      id: `act-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      projectId: validProject?.id || selectedProjectId || projects[0]?.id || 'prj-1',
      taskId,
      userId: currentUser.id,
      action,
      timestamp: new Date().toISOString(),
      details,
    };
    setActivityLogs((prev) => [newLog, ...prev]);
    if (validProject) {
      createActivityOnServer(newLog);
    }
  };
  logActivityRef.current = logActivity;

  const {
    createTaskOnServer,
    saveTaskPatchToServer,
    restoreFromTrashById,
    processDependencyRules,
    recentlyUnblockedTaskIds,
    handleSelectTask,
    handleSaveTask,
    handleDeleteTask,
    taskToDelete,
    setTaskToDelete,
    deleteTaskError,
    isDeletingTask,
    confirmDeleteTask,
    handleRequestCancelTask,
    taskToCancel,
    setTaskToCancel,
    cancelTaskError,
    clearCancelTaskError,
    isCancellingTask,
    confirmCancelTask,
    handleRequestRestoreTask,
    taskToRestore,
    setTaskToRestore,
    restoreTaskError,
    isRestoringTask,
    confirmRestoreTask,
    handleUpdateStatus,
    handleUpdateProgress,
    handleUpdateTaskFields,
    handleReparentTask,
    rescheduleTaskOnServer,
    handleAddComment,
    handleAddTaskEvent,
    handleUpdateTaskEvent,
    handleDeleteTaskEvent,
    handleSetTaskPriorityCritical,
    handleUndoTaskChange,
  } = useTaskActions({
    tasks,
    setTasks,
    projects,
    setProjects,
    currentUser,
    progressWeighting,
    editingTask,
    setEditingTask,
    selectedTaskDetail,
    setSelectedTaskDetail,
    setComments,
    setActivityLogs,
    setIsAuthenticated,
    setNotificationToast,
    applyRevision,
    fetchFreshState,
    logActivity,
    onOpenDependencyDetails: (details) => setDependencyEventsModal(details),
  });

  const handleSaveContractorSchedule = useCallback(
    async (
      item: ContractorScheduleItem,
      payload: ContractorScheduleSavePayload
    ): Promise<FormSubmitResult<unknown>> => {
      try {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (typeof payload.expectedRevision === 'number') {
          headers['If-Match'] = String(payload.expectedRevision);
        }
        const res = await fetch(
          `/api/contractors/schedule/${encodeURIComponent(item.projectId)}/${encodeURIComponent(item.costId)}`,
          {
            method: 'PATCH',
            credentials: 'same-origin',
            headers,
            body: JSON.stringify(payload),
          }
        );
        if (res.status === 401) {
          setIsAuthenticated(false);
          return { ok: false, status: 401, error: 'Sesja wygasła. Zaloguj się ponownie.' };
        }
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          return {
            ok: false,
            status: res.status,
            error: data?.error || 'Nie udało się zapisać terminu zamówienia na serwerze.',
            field: data?.field,
          };
        }
        if (data?.project && data.project.id) {
          setProjects((prev) =>
            prev.map((p) => (p.id === data.project.id ? data.project : p))
          );
        }
        if (Array.isArray(data?.affectedTasks) && data.affectedTasks.length > 0) {
          const taskMap = new Map<string, Task>();
          for (const at of data.affectedTasks) {
            if (at && at.id) taskMap.set(at.id, at);
          }
          setTasks((prev) => prev.map((t) => taskMap.get(t.id) || t));
        }
        if (typeof data?.revision === 'number') {
          applyRevision(data.revision);
        }
        setNotificationToast({
          message: `Zapisano termin zamówienia „${item.title}”.`,
          type: 'success',
        });
        return { ok: true, status: res.status, data };
      } catch (err: any) {
        return {
          ok: false,
          error: err?.message || 'Błąd połączenia podczas zapisywania terminu zamówienia.',
        };
      }
    },
    [applyRevision, setIsAuthenticated, setNotificationToast, setProjects, setTasks]
  );

  const [deleteSelectedIds, setDeleteSelectedIds] = useState<string[]>([]);

  const deleteRemovalPlan = useMemo(() => {
    if (!taskToDelete) return null;
    const targetProject = projects.find((p) => p.id === taskToDelete.projectId) || null;
    return buildTaskRemovalPlan(tasks, taskToDelete.id, 'delete', currentUser, {
      project: targetProject,
      taskStatuses,
    });
  }, [taskToDelete, tasks, currentUser, projects, taskStatuses]);

  const hasDeleteSelector = Boolean(deleteRemovalPlan && deleteRemovalPlan.items.length > 1);

  useEffect(() => {
    if (taskToDelete && deleteRemovalPlan) {
      setDeleteSelectedIds(getDefaultSelection(deleteRemovalPlan));
    } else {
      setDeleteSelectedIds([]);
    }
    // Inicjalizuj zaznaczenie wyłącznie przy otwarciu okna dla nowego zadania
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskToDelete?.id]);

  const { backdropProps: deleteTaskBackdropProps } = useDismissOnOutsideClick({
    isOpen: Boolean(taskToDelete),
    mode: 'form',
    panelRef: taskDeleteModalRef,
    onDismiss: () => {
      if (!isDeletingTask) setTaskToDelete(null);
    },
  });

  useFocusTrap({
    isOpen: Boolean(taskToDelete),
    containerRef: taskDeleteModalRef,
    onClose: () => {
      if (!isDeletingTask) setTaskToDelete(null);
    },
    disableEscape: isDeletingTask,
  });

  const { backdropProps: dependencyEventsBackdropProps } = useDismissOnOutsideClick({
    isOpen: Boolean(dependencyEventsModal),
    mode: 'dismiss',
    panelRef: dependencyEventsModalRef,
    onDismiss: () => setDependencyEventsModal(null),
  });

  useFocusTrap({
    isOpen: Boolean(dependencyEventsModal),
    containerRef: dependencyEventsModalRef,
    onClose: () => setDependencyEventsModal(null),
  });

  useEffect(() => {
    if (hasLoadedState && activeView === 'economy' && !canViewEconomy) {
      setActiveView('gantt');
    }
    if (hasLoadedState && activeView === 'tenders' && !canViewTenders) {
      setActiveView('gantt');
    }
    if (hasLoadedState && activeView === 'contractors' && !canViewContractors) {
      setActiveView('gantt');
    }
    if (hasLoadedState && activeView === 'trash' && !canViewTrash) {
      setActiveView('gantt');
    }
  }, [hasLoadedState, activeView, canViewEconomy, canViewTenders, canViewContractors, canViewTrash]);

  useDeepLink({
    isAuthenticated,
    hasLoadedState,
    tasks: tasksWithProgress,
    projects: projectsWithProgress,
    onOpenTask: handleSelectTask,
    onOpenProject: (project) => {
      setSelectedProjectId(project.id);
      setActiveView('projects');
      setPendingDetailProjectId(project.id);
    },
    onOpenEconomy: () => {
      if (canViewEconomy) {
        setActiveView('economy');
      } else {
        setNotificationToast({
          message: 'Brak uprawnienia: economy.view. Poproś administratora.',
          type: 'error',
        });
      }
    },
    onOpenTenders: (tenderId) => {
      if (canViewTenders) {
        setActiveView('tenders');
        if (tenderId) {
          setPendingTenderDetailId(tenderId);
        }
      } else {
        setNotificationToast({
          message: 'Brak uprawnienia: tenders.view. Poproś administratora.',
          type: 'error',
        });
      }
    },
    onOpenContractors: (contractorId) => {
      if (canViewContractors) {
        setActiveView('contractors');
        if (contractorId) {
          setPendingContractorDetailId(contractorId);
        }
      } else {
        setNotificationToast({
          message: 'Brak uprawnienia: contractors.view. Poproś administratora.',
          type: 'error',
        });
      }
    },
    onNotifyMissing: (message) => {
      setNotificationToast({ message, type: 'error' });
    },
  });

  const handleAddProject = async (
    newProjData: Omit<Project, 'id' | 'key'> & {
      key?: string;
      templateId?: string;
      templateTaskKeys?: string[];
      creationSource?: 'form';
    },
    selectedTemplate?: ProjectTemplate
  ): Promise<FormSubmitResult<{ project: Project; tasks?: Task[] }>> => {
    const trimmedKey = newProjData.key ? newProjData.key.trim().toUpperCase() : '';
    const tempId = `prj-${Date.now()}`;
    const previewKey =
      trimmedKey ||
      getNextProjectCode(
        projects,
        [],
        companies,
        newProjData.companyId,
        new Date().getFullYear(),
        projectNumbering.scope
      );

    const payload: Omit<Project, 'id' | 'key'> & {
      id?: string;
      key?: string;
      templateId?: string;
      templateTaskKeys?: string[];
      creationSource?: 'form';
    } = {
      ...newProjData,
      id: tempId,
      ...(trimmedKey ? { key: trimmedKey } : {}),
    };

    const result = await createProjectOnServer(payload);
    if (!result.ok || !result.project) {
      return {
        ok: false,
        status: result.status,
        error: result.error || 'Nie udało się zapisać nowego projektu na serwerze.',
        field: result.field,
      };
    }

    const finalProject: Project = {
      ...result.project,
      key: result.project.key || previewKey,
    };
    setSelectedProjectId(finalProject.id);

    const createdTasksCount = Array.isArray(result.tasks) ? result.tasks.length : 0;
    if (selectedTemplate || newProjData.templateId) {
      await fetchFreshState(false);
      setNotificationToast({
        message: `Utworzono projekt [${finalProject.key}] z ${createdTasksCount} zadaniami z szablonu "${selectedTemplate?.name || newProjData.templateId}"!`,
        type: 'success',
      });
    } else {
      logActivity(`${currentUser.name} zarejestrował nowy projekt [${finalProject.key}]: ${finalProject.name} (Czas: ${finalProject.durationDays} dni)`);
      setNotificationToast({
        message: `Utworzono projekt [${finalProject.key}]: ${getProjectDisplayName(finalProject)}`,
        type: 'success',
      });
    }
    return {
      ok: true,
      status: result.status,
      data: { project: finalProject, ...(result.tasks ? { tasks: result.tasks } : {}) },
    };
  };

  const handleUpdateProject = async (updatedProject: Project): Promise<FormSubmitResult<Project>> => {
    const existing = projects.find((p) => p.id === updatedProject.id);
    const patchPayload: Partial<Project> = { ...updatedProject };
    if (existing) {
      if (patchPayload.key === existing.key) delete patchPayload.key;
      if (patchPayload.ownerId === existing.ownerId) delete patchPayload.ownerId;
      if (patchPayload.companyId === existing.companyId) delete patchPayload.companyId;
      if (
        Array.isArray(patchPayload.memberIds) &&
        Array.isArray(existing.memberIds) &&
        patchPayload.memberIds.length === existing.memberIds.length &&
        patchPayload.memberIds.every((id, idx) => id === existing.memberIds[idx])
      ) {
        delete patchPayload.memberIds;
      }
      if (patchPayload.isArchived === existing.isArchived) delete patchPayload.isArchived;
      if (
        existing.status === 'waiting' &&
        updatedProject.status === 'active' &&
        updatedProject.startDate === existing.startDate &&
        updatedProject.dueDate === existing.dueDate
      ) {
        delete patchPayload.startDate;
        delete patchPayload.dueDate;
      }
    }
    const result = await patchProjectOnServer(
      updatedProject.id,
      patchPayload,
      updatedProject.revision || 1
    );
    if (!result.ok) {
      return {
        ok: false,
        status: result.status,
        error: result.error || 'Nie udało się zapisać zmian projektu na serwerze.',
        field: result.field,
      };
    }
    const saved = result.project || updatedProject;
    logActivity(`${currentUser.name} zaktualizował projekt [${saved.key}]: ${saved.name}`);
    return { ok: true, status: result.status, data: saved };
  };

  const handleUpdateProjectDeliverables = async (
    projectId: string,
    deliverables: ProjectDeliverable[],
    expectedRevision?: number
  ): Promise<FormSubmitResult<Project>> => {
    const result = await patchProjectOnServer(
      projectId,
      { deliverables },
      expectedRevision || 1
    );
    if (!result.ok) {
      return {
        ok: false,
        status: result.status,
        error: result.error || 'Nie udało się zapisać elementów do odbioru na serwerze.',
        field: result.field,
      };
    }
    return {
      ok: true,
      status: result.status,
      ...(result.project ? { data: result.project } : {}),
    };
  };

  const handleQuickProjectDeliverableProgress = async (
    projectId: string,
    deliverableId: string,
    doneCopies: number,
    subitemId?: string,
    expectedRevision?: number
  ): Promise<FormSubmitResult<Project>> => {
    return await patchProjectDeliverableProgressOnServer(
      projectId,
      deliverableId,
      {
        doneCopies,
        ...(subitemId !== undefined ? { subitemId } : {}),
      },
      expectedRevision || 1
    );
  };

  const handleUpdateProjectFinance = async (
    projectId: string,
    patch: Partial<Project>,
    expectedRevision?: number
  ) => {
    const result = await patchProjectFinanceOnServer(projectId, patch, expectedRevision);
    if (result.ok && result.project) {
      logActivity(`${currentUser.name} zaktualizował finanse projektu [${result.project.key}]: ${result.project.name}`);
    }
    return result;
  };

  const handleApplyFreshProject = (freshProject: Project, revision?: number) => {
    if (typeof revision === 'number') {
      applyRevision(revision);
    }
    setProjects((prev) => prev.map((p) => (p.id === freshProject.id ? freshProject : p)));
  };

  const handleTaskCreatedFromEconomy = (createdTask: Task, revision?: number) => {
    if (typeof revision === 'number') {
      applyRevision(revision);
    }
    setTasks((prev) =>
      prev.some((t) => t.id === createdTask.id)
        ? prev.map((t) => (t.id === createdTask.id ? createdTask : t))
        : [...prev, createdTask]
    );
    logActivity(
      `${currentUser.name} dodał płatność do harmonogramu jako zadanie [${createdTask.code}]: ${createdTask.title}`,
      createdTask.id
    );
  };

  const handleProjectCreatedFromTender = async ({
    project,
    tasks: createdTasksFromServer,
    revision,
  }: {
    project: Project;
    tasks?: Task[];
    revision?: number;
  }) => {
    if (typeof revision === 'number') {
      applyRevision(revision);
    }
    setProjects((prev) =>
      prev.some((p) => p.id === project.id)
        ? prev.map((p) => (p.id === project.id ? project : p))
        : [...prev, project]
    );
    if (Array.isArray(createdTasksFromServer) && createdTasksFromServer.length > 0) {
      const createdIds = new Set(createdTasksFromServer.map((t) => t.id));
      setTasks((prev) => [...createdTasksFromServer, ...prev.filter((t) => !createdIds.has(t.id))]);
      await fetchFreshState(false);
    }
    setSelectedProjectId(project.id);

    if (Array.isArray(createdTasksFromServer) && createdTasksFromServer.length > 0) {
      setNotificationToast({
        message: `Utworzono projekt [${project.key}] z przetargu (${createdTasksFromServer.length} zadań z szablonu).`,
        type: 'success',
      });
    } else {
      logActivity(`${currentUser.name} utworzył projekt [${project.key}] z wygranego przetargu: ${project.name}`);
    }
  };

  const handleDeleteProject = async (projectId: string) => {
    setProjects((prev) => prev.filter((p) => p.id !== projectId));
    setTasks((prev) => prev.filter((t) => t.projectId !== projectId));
    if (selectedProjectId === projectId) {
      setSelectedProjectId(null);
    }
    const result = await deleteProjectOnServer(projectId);
    if (result.ok) {
      setNotificationToast({
        message: 'Przeniesiono do kosza',
        type: 'info',
        durationMs: 8000,
        action: result.trashId
          ? {
              label: 'Cofnij',
              onClick: () => restoreFromTrashById(result.trashId!),
            }
          : undefined,
      });
    }
  };

  const handleNavigateToTaskAndProject = (projectId: string, task: Task) => {
    setSelectedProjectId(projectId);
    setActiveView('tasks');
    handleSelectTask(task);
  };

  // Delete all demo data (projects and their tasks)
  const handleDeleteAllDemoData = () => {
    const demoProjectIds = projects.filter(isDemoProject).map((p) => p.id);
    setProjects((prev) => prev.filter((p) => !isDemoProject(p)));
    setTasks((prev) => prev.filter((t) => !demoProjectIds.includes(t.projectId)));
    if (selectedProjectId && demoProjectIds.includes(selectedProjectId)) {
      setSelectedProjectId(null);
    }
    logActivity('Wyczyszczono wszystkie tematy i zadania demonstracyjne');
    setNotificationToast({
      message: 'Usunięto wszystkie tematy demonstracyjne. Baza projektów jest czysta.',
      type: 'success',
    });
  };

  // Quick theme toggle
  const toggleThemeQuick = () => {
    const isDark = document.documentElement.classList.contains('dark');
    const newMode: ThemeMode = isDark ? 'light' : 'dark';
    setThemePreference(newMode);
    setThemeMode(newMode);
  };

  // Open modal handlers
  const handleOpenNewTask = (dateStr?: string, parentTaskId?: string, projectId?: string) => {
    const targetProject = projectId
      ? projects.find((p) => p.id === projectId)
      : selectedProjectId
        ? projects.find((p) => p.id === selectedProjectId)
        : null;
    const allowed = targetProject
      ? can(currentUser, 'tasks.edit', targetProject)
      : canCreateAnyTask;
    if (!allowed) {
      setNotificationToast({
        message: 'Brak uprawnienia: tasks.edit. Poproś administratora.',
        type: 'error',
      });
      return;
    }
    setEditingTask(null);
    setDefaultTaskDate(dateStr);
    setDefaultParentId(parentTaskId);
    if (projectId) {
      setSelectedProjectId(projectId);
    }
    setIsTaskModalOpen(true);
  };

  const handleOpenEditTask = (task: Task) => {
    setEditingTask(task);
    setIsTaskModalOpen(true);
  };

  // Shared project & company filter handlers (P176)
  const handleSelectWorkspaceProject = useCallback((projectId: string | null) => {
    setSelectedProjectId(projectId);
    setProjectFilters((prev) => (prev.searchQuery ? { ...prev, searchQuery: '' } : prev));
  }, []);

  const handleCompanyFilterChange = useCallback(
    (nextCompany: ProjectCompanyFilter) => {
      const resolved = resolveCompanyFilterChange(
        nextCompany,
        selectedProjectId,
        projectsWithProgress
      );
      setSelectedProjectId(resolved.selectedProjectId);
      setProjectFilters((prev) => ({ ...prev, companyFilter: resolved.companyFilter }));
    },
    [selectedProjectId, projectsWithProgress]
  );

  const handleOfficeFilterChange = useCallback((nextOfficeId: string) => {
    setProjectFilters((prev) => ({ ...prev, officeFilter: nextOfficeId || 'all' }));
  }, []);

  const handleProjectFiltersChange = useCallback(
    (nextFilters: ProjectFiltersState) => {
      if (nextFilters.companyFilter !== projectFilters.companyFilter) {
        const resolved = resolveCompanyFilterChange(
          nextFilters.companyFilter,
          selectedProjectId,
          projectsWithProgress
        );
        setSelectedProjectId(resolved.selectedProjectId);
        setProjectFilters({ ...nextFilters, companyFilter: resolved.companyFilter });
      } else {
        setProjectFilters(nextFilters);
      }
    },
    [projectFilters.companyFilter, selectedProjectId, projectsWithProgress]
  );

  const handleResetWorkspaceFilters = useCallback(() => {
    setSelectedProjectId(null);
    setProjectFilters({ ...DEFAULT_PROJECT_FILTERS });
  }, []);

  // Auto-clean deleted or inaccessible selected project / company (P176)
  useEffect(() => {
    if (!hasLoadedState) return;
    const reconciled = reconcileProjectAndCompanySelection(
      selectedProjectId,
      projectFilters.companyFilter,
      projectsWithProgress,
      companies
    );
    if (!reconciled.changed) return;
    if (reconciled.selectedProjectId !== selectedProjectId) {
      setSelectedProjectId(reconciled.selectedProjectId);
    }
    if (reconciled.companyFilter !== projectFilters.companyFilter) {
      setProjectFilters((prev) => ({ ...prev, companyFilter: reconciled.companyFilter }));
    }
  }, [hasLoadedState, selectedProjectId, projectFilters.companyFilter, projectsWithProgress, companies]);

  const activeOfficeFilter = projectFilters.officeFilter || 'all';
  useEffect(() => {
    if (!hasLoadedState || activeOfficeFilter === 'all') return;
    if (!offices.some((o) => o.id === activeOfficeFilter)) {
      setProjectFilters((prev) => ({ ...prev, officeFilter: 'all' }));
    }
  }, [hasLoadedState, activeOfficeFilter, offices]);

  // Shared project filters across workspace toolbar & all views
  const hasFiltersActive = hasActiveProjectFilters(projectFilters);

  const filteredProjectsForViews = useMemo(() => {
    if (!hasFiltersActive) return projectsWithProgress;
    return filterProjects(projectsWithProgress, projectFilters, {
      scope: 'all',
      tasks: sortedTasks,
      projectStatuses,
      taskStatuses,
      currentUser,
    });
  }, [hasFiltersActive, projectsWithProgress, projectFilters, sortedTasks, projectStatuses, taskStatuses, currentUser]);

  const filteredTasksForViews = useMemo(() => {
    let base = sortedTasks;
    if (hasFiltersActive) {
      const allowedIds = new Set(filteredProjectsForViews.map((p) => p.id));
      base = base.filter((t) => allowedIds.has(t.projectId));
    }
    if (activeOfficeFilter !== 'all') {
      base = base.filter((t) => doesTaskMatchOfficeFilter(t, activeOfficeFilter));
    }
    return base;
  }, [hasFiltersActive, sortedTasks, filteredProjectsForViews, activeOfficeFilter]);

  // Selected project info & Pending users
  const activeProject = projectsWithProgress.find((p) => p.id === selectedProjectId);
  const activeTasks = filteredTasksForViews.filter((t) =>
    !selectedProjectId ? true : t.projectId === selectedProjectId
  );
  const activeTaskDetail = useMemo(() => {
    if (!selectedTaskDetail) return null;
    return tasksWithProgress.find((t) => t.id === selectedTaskDetail.id) ?? selectedTaskDetail;
  }, [selectedTaskDetail, tasksWithProgress]);
  const criticalTasksCount = activeTasks.filter(
    (t) =>
      t.priority === 'critical' &&
      !isTaskStatusClosed(t.status, taskStatuses) &&
      !isTaskCancelled(t)
  ).length;
  const blockedTasksCount = activeTasks.filter((t) => t.status === 'blocked').length;
  const pendingUsersCount = users.filter((u) => u.isApproved === false).length;

  // Gate: If user is not authenticated, show full-screen LoginGate
  if (!isAuthenticated) {
    return (
      <Suspense fallback={<LoginLoadingFallback />}>
        <LoginGate
          users={users}
          setupRequired={setupRequired !== null ? setupRequired : undefined}
          onLogin={handleLoginSuccess}
          onRegister={handleRegisterUser}
          onUpdateUserPassword={handleUpdateUserPassword}
          onRefreshUsers={refreshUsersList}
        />
      </Suspense>
    );
  }

  return (
    <div
      data-workspace-shell="true"
      className="fixed inset-0 overflow-hidden bg-slate-50 dark:bg-slate-950 flex flex-col text-slate-900 dark:text-slate-100"
    >
      {/* Dynamic Toast Notification for Auto-Unlock, Hierarchy Completion & Errors */}
      {notificationToast && (
        <div
          data-testid="notification-toast"
          role={notificationToast.type === 'error' ? 'alert' : 'status'}
          aria-live={notificationToast.type === 'error' ? 'assertive' : 'polite'}
          className={`fixed top-16 right-6 z-[55] bg-slate-900 text-white px-4 py-3 rounded-lg shadow-xl border max-w-md animate-in slide-in-from-top-4 flex items-start gap-2.5 text-xs ${
            notificationToast.type === 'error'
              ? 'border-rose-600'
              : notificationToast.type === 'info'
              ? 'border-sky-600'
              : 'border-slate-700'
          }`}
        >
          {notificationToast.type === 'error' ? (
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" aria-hidden="true" />
          ) : notificationToast.type === 'info' ? (
            <Info className="w-4 h-4 text-sky-400 shrink-0 mt-0.5" aria-hidden="true" />
          ) : (
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" aria-hidden="true" />
          )}
          <div className="flex-1">
            <span
              className={`font-bold block ${
                notificationToast.type === 'error'
                  ? 'text-rose-300'
                  : notificationToast.type === 'info'
                  ? 'text-sky-300'
                  : 'text-emerald-300'
              }`}
            >
              {notificationToast.type === 'error'
                ? 'Błąd operacji'
                : notificationToast.type === 'info'
                ? 'Informacja systemowa'
                : 'Automatyczna aktualizacja zależności'}
            </span>
            <p className="mt-0.5 leading-relaxed text-slate-200">{notificationToast.message}</p>
            {notificationToast.action && (
              <div className="mt-2">
                <button
                  type="button"
                  onClick={() => {
                    const fn = notificationToast.action?.onClick;
                    setNotificationToast(null);
                    fn?.();
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-sky-700 hover:bg-sky-800 text-white font-semibold text-xs transition-colors"
                >
                  {notificationToast.action.icon === 'details' ? (
                    <Info className="w-3 h-3" aria-hidden="true" />
                  ) : notificationToast.action.icon !== 'none' ? (
                    <RotateCcw className="w-3 h-3" aria-hidden="true" />
                  ) : null}
                  <span>{notificationToast.action.label}</span>
                </button>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => setNotificationToast(null)}
            aria-label="Zamknij powiadomienie"
            className="text-slate-300 hover:text-white p-0.5 rounded"
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>
      )}

      {/* 1. TOP BAR CONTRACT */}
      <header className="shrink-0 flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-3 sm:px-4 2xl:px-6 py-2 sm:py-2.5 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 relative z-30 shadow-xs">
        {/* Zone 1: Brand title wordmark */}
        <div className="flex items-center gap-2.5 shrink-0">
          <div className="w-8 h-8 rounded-lg bg-sky-700 dark:bg-sky-700 text-white flex items-center justify-center font-bold text-sm shadow-xs" aria-hidden="true">
            ZP
          </div>
          <div className="flex flex-col">
            <span className="text-sm font-bold tracking-tight text-slate-900 dark:text-white whitespace-nowrap leading-tight">
              Zarządzanie Projektami
            </span>
            <span className="text-[10px] text-slate-600 dark:text-slate-400 font-mono">
              {CURRENT_APP_VERSION}
            </span>
          </div>
        </div>

        {/* Zone 2: Navigation Links */}
        <nav aria-label="Główna nawigacja" className="hidden lg:flex order-3 w-full 2xl:order-none 2xl:w-auto flex-wrap items-center gap-x-4 gap-y-1 2xl:gap-x-5 text-xs font-semibold text-slate-600 dark:text-slate-400">
          <button
            type="button"
            onClick={() => handleNavSelect('gantt')}
            onMouseEnter={() => preloadView('gantt')}
            onFocus={() => preloadView('gantt')}
            aria-current={activeView === 'gantt' ? 'page' : undefined}
            className={`flex items-center gap-1.5 transition-colors whitespace-nowrap py-1 ${
              activeView === 'gantt'
                ? 'text-sky-700 dark:text-sky-400 border-b-2 border-sky-700 dark:border-sky-400 font-bold'
                : 'hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <FolderKanban className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Harmonogram Gantta</span>
          </button>

          <button
            type="button"
            onClick={() => handleNavSelect('calendar')}
            onMouseEnter={() => preloadView('calendar')}
            onFocus={() => preloadView('calendar')}
            aria-current={activeView === 'calendar' ? 'page' : undefined}
            className={`flex items-center gap-1.5 transition-colors whitespace-nowrap py-1 ${
              activeView === 'calendar'
                ? 'text-sky-700 dark:text-sky-400 border-b-2 border-sky-700 dark:border-sky-400 font-bold'
                : 'hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <CalendarIcon className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Terminarz</span>
          </button>

          <button
            type="button"
            onClick={() => handleNavSelect('tasks')}
            onMouseEnter={() => preloadView('tasks')}
            onFocus={() => preloadView('tasks')}
            aria-current={activeView === 'tasks' ? 'page' : undefined}
            className={`flex items-center gap-1.5 transition-colors whitespace-nowrap py-1 ${
              activeView === 'tasks'
                ? 'text-sky-700 dark:text-sky-400 border-b-2 border-sky-700 dark:border-sky-400 font-bold'
                : 'hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <ListTodo className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Zadania</span>
          </button>

          <button
            type="button"
            onClick={() => handleNavSelect('tree')}
            onMouseEnter={() => preloadView('tree')}
            onFocus={() => preloadView('tree')}
            aria-current={activeView === 'tree' ? 'page' : undefined}
            className={`flex items-center gap-1.5 transition-colors whitespace-nowrap py-1 ${
              activeView === 'tree'
                ? 'text-sky-700 dark:text-sky-400 border-b-2 border-sky-700 dark:border-sky-400 font-bold'
                : 'hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <GitMerge className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Drzewo zadań</span>
          </button>

          <button
            type="button"
            onClick={() => handleNavSelect('kanban')}
            onMouseEnter={() => preloadView('kanban')}
            onFocus={() => preloadView('kanban')}
            aria-current={activeView === 'kanban' ? 'page' : undefined}
            className={`flex items-center gap-1.5 transition-colors whitespace-nowrap py-1 ${
              activeView === 'kanban'
                ? 'text-sky-700 dark:text-sky-400 border-b-2 border-sky-700 dark:border-sky-400 font-bold'
                : 'hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <LayoutGrid className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Tablica Kanban</span>
          </button>

          <button
            type="button"
            onClick={() => handleNavSelect('projects')}
            onMouseEnter={() => preloadView('projects')}
            onFocus={() => preloadView('projects')}
            aria-current={activeView === 'projects' ? 'page' : undefined}
            className={`flex items-center gap-1.5 transition-colors whitespace-nowrap py-1 ${
              activeView === 'projects'
                ? 'text-sky-700 dark:text-sky-400 border-b-2 border-sky-700 dark:border-sky-400 font-bold'
                : 'hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <Briefcase className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Projekty</span>
          </button>

          {canViewEconomy && (
            <button
              type="button"
              onClick={() => handleNavSelect('economy')}
              onMouseEnter={() => preloadView('economy')}
              onFocus={() => preloadView('economy')}
              aria-current={activeView === 'economy' ? 'page' : undefined}
              className={`flex items-center gap-1.5 transition-colors whitespace-nowrap py-1 ${
                activeView === 'economy'
                  ? 'text-sky-700 dark:text-sky-400 border-b-2 border-sky-700 dark:border-sky-400 font-bold'
                  : 'hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              <Wallet className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Ekonomia</span>
            </button>
          )}

          {canViewTenders && (
            <button
              type="button"
              onClick={() => handleNavSelect('tenders')}
              onMouseEnter={() => preloadView('tenders')}
              onFocus={() => preloadView('tenders')}
              aria-current={activeView === 'tenders' ? 'page' : undefined}
              className={`flex items-center gap-1.5 transition-colors whitespace-nowrap py-1 ${
                activeView === 'tenders'
                  ? 'text-sky-700 dark:text-sky-400 border-b-2 border-sky-700 dark:border-sky-400 font-bold'
                  : 'hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              <Gavel className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Przetargi</span>
              {tendersUpcoming7dCount > 0 && (
                <span
                  data-testid="tenders-nav-badge"
                  aria-label={`${tendersUpcoming7dCount} przetargów z terminem do 7 dni`}
                  className="ml-0.5 inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full bg-rose-700 text-white text-[10px] font-bold leading-none tabular-nums"
                >
                  {tendersUpcoming7dCount}
                </span>
              )}
            </button>
          )}

          {canViewContractors && (
            <button
              type="button"
              onClick={() => handleNavSelect('contractors')}
              onMouseEnter={() => preloadView('contractors')}
              onFocus={() => preloadView('contractors')}
              aria-current={activeView === 'contractors' ? 'page' : undefined}
              className={`flex items-center gap-1.5 transition-colors whitespace-nowrap py-1 ${
                activeView === 'contractors'
                  ? 'text-sky-700 dark:text-sky-400 border-b-2 border-sky-700 dark:border-sky-400 font-bold'
                  : 'hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              <Building2 className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Kontrahenci</span>
            </button>
          )}

          {canViewTrash && (
            <button
              type="button"
              onClick={() => handleNavSelect('trash')}
              onMouseEnter={() => preloadView('trash')}
              onFocus={() => preloadView('trash')}
              aria-current={activeView === 'trash' ? 'page' : undefined}
              className={`flex items-center gap-1.5 transition-colors whitespace-nowrap py-1 ${
                activeView === 'trash'
                  ? 'text-sky-700 dark:text-sky-400 border-b-2 border-sky-700 dark:border-sky-400 font-bold'
                  : 'hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Kosz</span>
            </button>
          )}
        </nav>

        {/* Zone 3: Primary Actions & User Auth */}
        <div className="flex items-center gap-2 shrink-0">
          {(() => {
            const maxAgeHours = serverBackupStatus?.maxAgeHours ?? 36;
            const isAdminStale = !isBackupActive && currentUser?.role === 'admin';
            const adminStaleLabel = isAdminStale
              ? serverBackupStatus?.lastBackup
                ? `Brak świeżej kopii zapasowej (ostatnia: ${serverBackupStatus.lastBackup.ageHours} h temu)`
                : 'Brak świeżej kopii zapasowej (ostatnia: brak)'
              : null;
            const backupVariants = resolveHeaderStatusVariants({
              isBackupActive,
              hasUpdateAvailable,
            });
            const isBackupCompact = backupVariants.backup === 'compact';
            const isVersionCompact = backupVariants.version === 'compact';
            const activeBackupDetail = serverBackupStatus?.lastBackup
              ? `${serverBackupStatus.lastBackup.ageHours}h temu, ${serverBackupStatus.lastBackup.filename}`
              : `w ciągu ${maxAgeHours}h`;

            return (
              <>
                {/* Symbol archiwizacji: kompaktowa zielona ikona gdy kopia <= maxAgeHours, pełny czerwony przycisk gdy brak lub przeterminowana */}
                <button
                  type="button"
                  onClick={() => {
                    if (currentUser?.role === 'admin') {
                      setSettingsTab('backup');
                      setIsSettingsModalOpen(true);
                    } else {
                      setIsArchiveModalOpen(true);
                    }
                  }}
                  aria-label={
                    isBackupActive
                      ? `Kopia zapasowa na serwerze: Aktywna (ostatnia: ${activeBackupDetail})`
                      : adminStaleLabel || `Uwaga: Brak aktualnej kopii zapasowej na serwerze poniżej ${maxAgeHours} godzin`
                  }
                  className={
                    isBackupCompact
                      ? 'relative flex items-center justify-center w-8 h-8 rounded transition-all border shrink-0 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800 hover:bg-emerald-100'
                      : 'flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1.5 rounded transition-all whitespace-nowrap border bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-300 border-rose-400 dark:border-rose-800 hover:bg-rose-100 animate-pulse'
                  }
                  title={
                    isBackupActive
                      ? `Kopia zapasowa na serwerze: Aktywna (ostatnia: ${activeBackupDetail})`
                      : serverBackupStatus?.lastBackup
                      ? `UWAGA! Ostatnia kopia na serwerze ma ${serverBackupStatus.lastBackup.ageHours}h (przekroczono limit ${maxAgeHours}h)! Kliknij, aby sprawdzić.`
                      : `UWAGA! Brak aktualnej kopii zapasowej na serwerze (w ciągu ostatnich ${maxAgeHours}h)! Kliknij, aby skonfigurować.`
                  }
                >
                  {isBackupCompact ? (
                    <>
                      <Cloud className="w-4 h-4 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
                      <span className="sr-only">Kopia: Aktywna</span>
                      <span aria-hidden="true" className="w-2 h-2 rounded-full bg-emerald-500 absolute top-1 right-1" />
                    </>
                  ) : (
                    <>
                      <Cloud className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400" aria-hidden="true" />
                      <span className="hidden sm:inline">
                        {adminStaleLabel || 'Kopia: Brak (<36h)'}
                      </span>
                      <span className="sr-only sm:hidden">
                        {adminStaleLabel || 'Uwaga: Kopia brak lub przeterminowana'}
                      </span>
                      <span aria-hidden="true" className="w-2 h-2 rounded-full bg-rose-500 animate-ping" />
                    </>
                  )}
                </button>

                {/* Przycisk bieżącej wersji: kompaktowa zielona ikona gdy aktualna, pełny czerwony przycisk gdy nowa wersja */}
                <button
                  type="button"
                  onClick={() => {
                    setSettingsTab('update');
                    setIsSettingsModalOpen(true);
                  }}
                  aria-label={
                    hasUpdateAvailable
                      ? `Wersja ${CURRENT_APP_VERSION}: Dostępna nowa aktualizacja`
                      : `Wersja ${CURRENT_APP_VERSION}: System aktualny`
                  }
                  className={
                    isVersionCompact
                      ? 'relative flex items-center justify-center w-8 h-8 rounded transition-all border cursor-pointer shrink-0 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800 hover:bg-emerald-100'
                      : 'flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1.5 rounded transition-all whitespace-nowrap border cursor-pointer bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-300 border-rose-400 dark:border-rose-800 hover:bg-rose-100 animate-pulse'
                  }
                  title={
                    hasUpdateAvailable
                      ? `Dostępna jest nowa wersja oprogramowania! Kliknij, aby sprawdzić i zaktualizować (Obecnie: ${CURRENT_APP_VERSION})`
                      : `Wersja oprogramowania: ${CURRENT_APP_VERSION} (Wersja aktualna)`
                  }
                >
                  {isVersionCompact ? (
                    <>
                      <GitBranch className="w-4 h-4 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
                      <span className="sr-only">{CURRENT_APP_VERSION} (Aktualna wersja)</span>
                      <span aria-hidden="true" className="w-2 h-2 rounded-full bg-emerald-500 absolute top-1 right-1" />
                    </>
                  ) : (
                    <>
                      <GitBranch className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400" aria-hidden="true" />
                      <span className="font-mono">{CURRENT_APP_VERSION}</span>
                      <span className="sr-only"> (Dostępna aktualizacja)</span>
                      <span aria-hidden="true" className="w-2 h-2 rounded-full bg-rose-500 animate-ping" />
                    </>
                  )}
                </button>
              </>
            );
          })()}

          {/* Menu Ustawień - Symbol Zębatki ⚙️ */}
          <button
            type="button"
            onClick={() => {
              setSettingsTab('theme');
              setIsSettingsModalOpen(true);
            }}
            onMouseEnter={() => {
              loadSettingsModal().catch(() => {});
            }}
            onFocus={() => {
              loadSettingsModal().catch(() => {});
            }}
            aria-label="Ustawienia systemu"
            className="flex items-center gap-1.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 text-xs font-semibold px-2.5 py-1.5 rounded transition-colors whitespace-nowrap border border-slate-200 dark:border-slate-700"
            title="Ustawienia systemu: Motyw ciemny/jasny, Aktualizacje, Wdrożenie Docker, Użytkownicy i Kopie"
          >
            <SettingsIcon className="w-3.5 h-3.5 text-slate-700 dark:text-slate-300" aria-hidden="true" />
            <span className="hidden md:inline">Ustawienia</span>
          </button>

          {/* Quick Theme Switch (Sun / Moon) */}
          <button
            type="button"
            onClick={toggleThemeQuick}
            aria-label={
              themeMode === 'dark' || document.documentElement.classList.contains('dark')
                ? 'Przełącz na motyw jasny'
                : 'Przełącz na motyw ciemny'
            }
            className="p-1.5 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 rounded border border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
            title="Przełącz motyw (Jasny / Ciemny)"
          >
            {themeMode === 'dark' || document.documentElement.classList.contains('dark') ? (
              <Sun className="w-3.5 h-3.5 text-amber-400" aria-hidden="true" />
            ) : (
              <Moon className="w-3.5 h-3.5 text-slate-700" aria-hidden="true" />
            )}
          </button>

          {/* User Switcher / Current User Badge (Wymaga logowania) */}
          <button
            type="button"
            onClick={() => setIsUserModalOpen(true)}
            onMouseEnter={() => {
              loadUserAuthModal().catch(() => {});
            }}
            onFocus={() => {
              loadUserAuthModal().catch(() => {});
            }}
            aria-label={`Konto użytkownika: ${currentUser?.name || 'Zaloguj się'}, kliknij aby otworzyć panel konta`}
            className="flex items-center gap-2 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 px-2.5 py-1 rounded-md transition-colors text-left"
            title="Kliknij, aby przełączyć użytkownika (wymaga hasła) lub wylogować"
          >
            <div className="w-6 h-6 rounded-full bg-slate-900 dark:bg-sky-700 text-white font-bold text-[11px] flex items-center justify-center shrink-0" aria-hidden="true">
              {currentUser?.initials || '??'}
            </div>
            <div className="hidden xl:flex flex-col">
              <span className="text-xs font-bold text-slate-800 dark:text-slate-200 leading-tight">
                {currentUser?.name || 'Zaloguj się'}
              </span>
              <span className="text-[10px] text-slate-600 dark:text-slate-400 uppercase font-medium">
                {currentUser?.role || 'Brak sesji'}
              </span>
            </div>
            <ChevronDown className="w-3 h-3 text-slate-600 dark:text-slate-400" aria-hidden="true" />
          </button>

          {/* Pending Users Notification Badge for Administrator */}
          {pendingUsersCount > 0 && currentUser?.role === 'admin' && (
            <button
              type="button"
              onClick={() => {
                setSettingsTab('users');
                setIsSettingsModalOpen(true);
              }}
              className="flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1.5 rounded transition-all whitespace-nowrap bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200 border border-amber-300 dark:border-amber-700 hover:bg-amber-100 dark:hover:bg-amber-900/40 animate-pulse"
              title="Nowi użytkownicy oczekują na zatwierdzenie przez Administratora"
            >
              <UserCheck className="w-3.5 h-3.5 text-amber-700 dark:text-amber-400" aria-hidden="true" />
              <span>Oczekujące ({pendingUsersCount})</span>
            </button>
          )}

          {/* Low Server Disk Warning Badge for Administrator */}
          {currentUser?.role === 'admin' &&
            (systemDiskStatus?.level === 'warn' || systemDiskStatus?.level === 'critical') && (
              <button
                type="button"
                onClick={() => {
                  setSettingsTab('access');
                  setIsSettingsModalOpen(true);
                }}
                aria-label="Mało miejsca na dysku serwera"
                title={`Mało miejsca na dysku serwera (wolne ${systemDiskStatus.freePercent}%). Kliknij, aby sprawdzić szczegóły.`}
                className="flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1.5 rounded transition-colors whitespace-nowrap border bg-rose-50 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 border-rose-400 dark:border-rose-700 hover:bg-rose-100 dark:hover:bg-rose-900/60"
              >
                <AlertTriangle className="w-3.5 h-3.5 text-rose-700 dark:text-rose-300 animate-pulse motion-reduce:animate-none shrink-0" aria-hidden="true" />
                <span>Mało miejsca na dysku serwera</span>
              </button>
            )}

          {/* Dedykowany Przycisk Wylogowania - powrót do ekranu logowania */}
          <button
            type="button"
            onClick={handleLogout}
            aria-label="Wyloguj się z systemu"
            className="flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1.5 rounded transition-all whitespace-nowrap bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 border border-rose-300 dark:border-rose-800 hover:bg-rose-100 dark:hover:bg-rose-900/40 cursor-pointer shadow-2xs"
            title="Wyloguj się z systemu i przejdź do ekranu logowania"
          >
            <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Wyloguj</span>
          </button>
        </div>
      </header>

      {/* 2. SUB-HEADER WORKSPACE TOOLBAR */}
      <div
        data-testid="workspace-toolbar"
        className="shrink-0 relative z-[45] bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-3 sm:px-6 py-2 flex flex-wrap items-start xl:items-center justify-between gap-2 sm:gap-3 text-xs transition-colors"
      >
        {/* Left: Project search combobox, company buttons & selected project summary */}
        <div className="flex flex-col gap-1.5 min-w-0 flex-1 max-w-full">
          <div
            data-testid="workspace-projects-filters-bar"
            className="flex flex-wrap items-center gap-2 min-w-0 max-w-full"
          >
            <ProjectSearchCombobox
              id="workspace-projects-search-input"
              projects={projectsWithProgress}
              companies={companies}
              projectStatuses={projectStatuses}
              companyFilter={projectFilters.companyFilter}
              selectedProjectId={selectedProjectId}
              value={projectFilters.searchQuery}
              onChange={(nextQuery) =>
                setProjectFilters((prev) => ({ ...prev, searchQuery: nextQuery }))
              }
              onSelectProject={(project) => handleSelectWorkspaceProject(project.id)}
              onClearSelection={() => setSelectedProjectId(null)}
              currentUser={currentUser}
              isDarkTheme={isDarkTheme}
              compact
            />

            <CompanyFilterButtons
              companies={companies}
              value={projectFilters.companyFilter}
              onChange={handleCompanyFilterChange}
            />

            {(activeView === 'gantt' ||
              activeView === 'calendar' ||
              activeView === 'tasks' ||
              activeView === 'tree' ||
              activeView === 'kanban') && (
              <OfficeFilterSelect
                offices={offices}
                value={activeOfficeFilter}
                onChange={handleOfficeFilterChange}
              />
            )}
          </div>

          {activeProject && (
            <div
              data-testid="workspace-active-project"
              className="flex flex-wrap items-center gap-x-2 gap-y-1 text-slate-600 dark:text-slate-400 min-w-0"
            >
              <span className="inline-flex items-center gap-1.5 bg-sky-50 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-800 text-sky-900 dark:text-sky-200 px-2 py-0.5 rounded text-[11px] font-semibold max-w-full">
                {(() => {
                  const activeComp = activeProject.companyId
                    ? companies.find((c) => c.id === activeProject.companyId)
                    : undefined;
                  return activeComp ? (
                    <span
                      style={getCompanyBadgeColors(activeComp, isDarkTheme ? 'dark' : 'light')}
                      title={activeComp.name}
                      className="font-mono text-[10px] font-bold px-1 rounded border shrink-0"
                    >
                      {activeComp.letter}
                    </span>
                  ) : null;
                })()}
                <span className="truncate">
                  [{activeProject.key}] {getProjectDisplayName(activeProject)}
                </span>
                <button
                  type="button"
                  data-testid="workspace-clear-project"
                  onClick={() => handleSelectWorkspaceProject(null)}
                  aria-label="Wyczyść wybór projektu i pokaż wszystkie projekty"
                  title="Pokaż wszystkie projekty"
                  className="ml-0.5 p-0.5 rounded hover:bg-sky-200/70 dark:hover:bg-sky-900/70 text-sky-800 dark:text-sky-200 transition-colors shrink-0"
                >
                  <X className="w-3 h-3" aria-hidden="true" />
                </button>
              </span>

              <div className="hidden md:inline-flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
                <span>Czas trwania: <strong className="text-slate-800 dark:text-slate-200 font-mono">{activeProject.durationDays ?? 30} dni</strong></span>
                <span aria-hidden="true">·</span>
                {(() => {
                  if (activeProject.status === 'waiting') {
                    return (
                      <span
                        data-testid="project-waiting-deadline"
                        className="font-medium text-purple-800 dark:text-purple-300"
                      >
                        {formatWaitingProjectDeadlineText(activeProject.durationDays)}
                      </span>
                    );
                  }
                  const headerDeadline = evaluateProjectDeadline(activeProject.dueDate, projectDeadline, {
                    isClosed: isProjectStatusClosed(activeProject.status, projectStatuses),
                    isWaiting: false,
                    isArchived: activeProject.isArchived,
                    timezone: appTimezone,
                  });
                  return (
                    <span className="inline-flex items-center gap-1">
                      <span>Termin:</span>
                      <strong
                        className={`font-mono inline-flex items-center gap-1 ${
                          headerDeadline.isRed
                            ? 'text-rose-700 dark:text-rose-400'
                            : 'text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        {headerDeadline.isRed && (
                          <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" />
                        )}
                        <span>{activeProject.dueDate}</span>
                      </strong>
                      {headerDeadline.showCounter && headerDeadline.text && (
                        <span
                          data-testid="project-deadline-counter"
                          className={
                            headerDeadline.isRed
                              ? 'text-rose-700 dark:text-rose-400 font-semibold'
                              : 'text-slate-600 dark:text-slate-400'
                          }
                        >
                          ({headerDeadline.text})
                        </span>
                      )}
                    </span>
                  );
                })()}
                <span aria-hidden="true">·</span>
                <span>Postęp: <strong className="text-slate-700 dark:text-slate-300 font-mono">{activeProject.progress}%</strong></span>
              </div>
            </div>
          )}
        </div>

        {/* Right: Interactive Quick stats & New Task */}
        <div className="flex flex-wrap items-center gap-2.5 shrink-0 max-w-full">
          {/* Clickable Blocked Tasks Badge */}
          {blockedTasksCount > 0 && (
            <button
              type="button"
              onClick={() => {
                setTaskFilterModalType('blocked');
                setIsTaskFilterModalOpen(true);
              }}
              className="flex items-center gap-1.5 text-amber-900 dark:text-amber-200 font-bold text-xs bg-amber-50 dark:bg-amber-950/40 hover:bg-amber-100 dark:hover:bg-amber-950/60 px-2.5 py-1 rounded border border-amber-300 dark:border-amber-800 transition-all cursor-pointer shadow-2xs hover:scale-102"
              title="Kliknij, aby wyświetlić listę zablokowanych zadań i przejść do konkretnego projektu"
            >
              <Lock className="w-3.5 h-3.5 text-amber-700 dark:text-amber-400" aria-hidden="true" />
              <span>{blockedTasksCount} zablokowanych</span>
            </button>
          )}

          {/* Clickable Critical Tasks Badge */}
          {criticalTasksCount > 0 && (
            <button
              type="button"
              onClick={() => {
                setTaskFilterModalType('critical');
                setIsTaskFilterModalOpen(true);
              }}
              className="flex items-center gap-1.5 text-rose-800 dark:text-rose-200 font-bold text-xs bg-rose-50 dark:bg-rose-950/40 hover:bg-rose-100 dark:hover:bg-rose-950/60 px-2.5 py-1 rounded border border-rose-300 dark:border-rose-800 transition-all cursor-pointer shadow-2xs hover:scale-102"
              title="Kliknij, aby wyświetlić listę krytycznych zadań i przejść do konkretnego projektu"
            >
              <AlertCircle className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400" aria-hidden="true" />
              <span>{criticalTasksCount} krytycznych</span>
            </button>
          )}

          {/* Mobile view switch buttons */}
          <div role="group" aria-label="Widoki aplikacji" className="flex flex-wrap lg:hidden items-center gap-1 bg-slate-100 dark:bg-slate-800 p-0.5 rounded border border-slate-200 dark:border-slate-700">
            <button
              type="button"
              aria-pressed={activeView === 'gantt'}
              onClick={() => handleNavSelect('gantt')}
              onMouseEnter={() => preloadView('gantt')}
              onFocus={() => preloadView('gantt')}
              className={`px-2 py-1 text-[11px] font-medium rounded ${
                activeView === 'gantt' ? 'bg-white dark:bg-slate-700 shadow-xs font-bold text-sky-700 dark:text-sky-300' : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              Gantt
            </button>
            <button
              type="button"
              aria-pressed={activeView === 'calendar'}
              onClick={() => handleNavSelect('calendar')}
              onMouseEnter={() => preloadView('calendar')}
              onFocus={() => preloadView('calendar')}
              className={`px-2 py-1 text-[11px] font-medium rounded ${
                activeView === 'calendar' ? 'bg-white dark:bg-slate-700 shadow-xs font-bold text-sky-700 dark:text-sky-300' : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              Terminarz
            </button>
            <button
              type="button"
              aria-pressed={activeView === 'tasks'}
              onClick={() => handleNavSelect('tasks')}
              onMouseEnter={() => preloadView('tasks')}
              onFocus={() => preloadView('tasks')}
              className={`px-2 py-1 text-[11px] font-medium rounded ${
                activeView === 'tasks' ? 'bg-white dark:bg-slate-700 shadow-xs font-bold text-sky-700 dark:text-sky-300' : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              Zadania
            </button>
            <button
              type="button"
              aria-pressed={activeView === 'tree'}
              onClick={() => handleNavSelect('tree')}
              onMouseEnter={() => preloadView('tree')}
              onFocus={() => preloadView('tree')}
              className={`px-2 py-1 text-[11px] font-medium rounded ${
                activeView === 'tree' ? 'bg-white dark:bg-slate-700 shadow-xs font-bold text-sky-700 dark:text-sky-300' : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              Drzewo
            </button>
            <button
              type="button"
              aria-pressed={activeView === 'kanban'}
              onClick={() => handleNavSelect('kanban')}
              onMouseEnter={() => preloadView('kanban')}
              onFocus={() => preloadView('kanban')}
              className={`px-2 py-1 text-[11px] font-medium rounded ${
                activeView === 'kanban' ? 'bg-white dark:bg-slate-700 shadow-xs font-bold text-sky-700 dark:text-sky-300' : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              Kanban
            </button>
            {canViewEconomy && (
              <button
                type="button"
                aria-pressed={activeView === 'economy'}
                onClick={() => handleNavSelect('economy')}
                onMouseEnter={() => preloadView('economy')}
                onFocus={() => preloadView('economy')}
                className={`px-2 py-1 text-[11px] font-medium rounded ${
                  activeView === 'economy' ? 'bg-white dark:bg-slate-700 shadow-xs font-bold text-sky-700 dark:text-sky-300' : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                Ekonomia
              </button>
            )}
            {canViewTenders && (
              <button
                type="button"
                aria-pressed={activeView === 'tenders'}
                onClick={() => handleNavSelect('tenders')}
                onMouseEnter={() => preloadView('tenders')}
                onFocus={() => preloadView('tenders')}
                className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded ${
                  activeView === 'tenders' ? 'bg-white dark:bg-slate-700 shadow-xs font-bold text-sky-700 dark:text-sky-300' : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                <span>Przetargi</span>
                {tendersUpcoming7dCount > 0 && (
                  <span
                    data-testid="tenders-nav-badge-mobile"
                    aria-label={`${tendersUpcoming7dCount} przetargów z terminem do 7 dni`}
                    className="inline-flex items-center justify-center min-w-[15px] h-3.5 px-1 rounded-full bg-rose-700 text-white text-[9px] font-bold leading-none tabular-nums"
                  >
                    {tendersUpcoming7dCount}
                  </span>
                )}
              </button>
            )}
            {canViewContractors && (
              <button
                type="button"
                aria-pressed={activeView === 'contractors'}
                onClick={() => handleNavSelect('contractors')}
                onMouseEnter={() => preloadView('contractors')}
                onFocus={() => preloadView('contractors')}
                className={`px-2 py-1 text-[11px] font-medium rounded ${
                  activeView === 'contractors' ? 'bg-white dark:bg-slate-700 shadow-xs font-bold text-sky-700 dark:text-sky-300' : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                Kontrahenci
              </button>
            )}
            {canViewTrash && (
              <button
                type="button"
                aria-pressed={activeView === 'trash'}
                onClick={() => handleNavSelect('trash')}
                onMouseEnter={() => preloadView('trash')}
                onFocus={() => preloadView('trash')}
                className={`px-2 py-1 text-[11px] font-medium rounded ${
                  activeView === 'trash' ? 'bg-white dark:bg-slate-700 shadow-xs font-bold text-sky-700 dark:text-sky-300' : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                Kosz
              </button>
            )}
          </div>

          <button
            type="button"
            disabled={!canCreateAnyTask}
            title={
              !canCreateAnyTask
                ? 'Brak uprawnienia: tasks.edit. Poproś administratora.'
                : undefined
            }
            onClick={() => handleOpenNewTask()}
            onMouseEnter={() => {
              loadTaskModal().catch(() => {});
            }}
            onFocus={() => {
              loadTaskModal().catch(() => {});
            }}
            className="flex items-center gap-1 bg-slate-900 dark:bg-sky-700 hover:bg-slate-800 dark:hover:bg-sky-600 disabled:bg-slate-300 dark:disabled:bg-slate-800 text-white disabled:text-slate-600 dark:disabled:text-slate-400 disabled:cursor-not-allowed text-xs font-medium px-3.5 py-1.5 rounded transition-colors shadow-xs"
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Nowe zadanie</span>
          </button>
        </div>
      </div>

      {/* 3. MAIN WORKSPACE VIEWPORT (ciemny motyw obejmuje cały obszar roboczy) */}
      <main ref={mainRef} id="main-content" tabIndex={-1} className="flex-1 min-h-0 flex flex-col overflow-hidden py-2.5 sm:py-3 px-2 sm:px-3 lg:px-4 w-full max-w-none bg-slate-50/50 dark:bg-slate-950 transition-colors focus:outline-none">
        {currentUser?.role === 'admin' && !isBackupMigrationBannerDismissed && (
          <div
            role="region"
            aria-label="Informacja o zmianach w systemie kopii zapasowych"
            className="shrink-0 mb-3 px-4 py-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/50 border border-amber-300 dark:border-amber-800 text-amber-950 dark:text-amber-100 text-xs flex flex-wrap items-center justify-between gap-3 shadow-2xs"
          >
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle className="w-4 h-4 text-amber-800 dark:text-amber-300 shrink-0" aria-hidden="true" />
              <span>
                Dotychczasowe komunikaty o wysyłce na FTP lub NAS w aplikacji były symulacją. Skonfiguruj prawdziwe cele w Ustawienia &gt; Kopie zapasowe.
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  dismissBackupMigrationBanner();
                  setSettingsTab('backup');
                  setIsSettingsModalOpen(true);
                }}
                className="px-3 py-1 rounded bg-amber-800 hover:bg-amber-900 text-white font-semibold transition-colors"
              >
                Przejdź do kopii zapasowych
              </button>
              <button
                type="button"
                onClick={dismissBackupMigrationBanner}
                aria-label="Zamknij informację o migracji kopii zapasowych"
                className="p-1 rounded text-amber-900 dark:text-amber-200 hover:bg-amber-200/60 dark:hover:bg-amber-900/60 transition-colors"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          </div>
        )}

        {currentUser?.role === 'admin' && smtpConfigured === false && !isSmtpBannerDismissed && (
          <div
            role="region"
            aria-label="Podpowiedź konfiguracji poczty SMTP"
            className="shrink-0 mb-3 px-4 py-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 text-amber-950 dark:text-amber-100 text-xs flex flex-wrap items-center justify-between gap-3 shadow-2xs"
          >
            <div className="flex items-center gap-2 min-w-0">
              <AlertCircle className="w-4 h-4 text-amber-700 dark:text-amber-400 shrink-0" aria-hidden="true" />
              <span>
                Poczta nie jest skonfigurowana. Przypomnienia i odzyskiwanie hasła nie działają. Skonfiguruj ją w Ustawienia &gt; Poczta (SMTP).
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  setSettingsTab('smtp');
                  setIsSettingsModalOpen(true);
                }}
                className="px-3 py-1 rounded bg-amber-700 hover:bg-amber-600 text-white font-semibold transition-colors"
              >
                Skonfiguruj pocztę SMTP
              </button>
              <button
                type="button"
                onClick={() => {
                  try {
                    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
                    localStorage.setItem('zp_smtp_banner_dismissed_until', String(Date.now() + sevenDaysMs));
                  } catch {}
                  setIsSmtpBannerDismissed(true);
                }}
                aria-label="Zamknij podpowiedź o konfiguracji poczty na 7 dni"
                className="p-1 rounded text-amber-800 dark:text-amber-200 hover:bg-amber-200/60 dark:hover:bg-amber-900/60 transition-colors"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          </div>
        )}

        <Suspense fallback={<ViewLoadingFallback />}>
          {activeView === 'gantt' && (
            <GanttChart
              key={`gantt-${viewResetKey}`}
              tasks={filteredTasksForViews}
              projects={filteredProjectsForViews}
              companies={companies}
              users={users}
              currentUser={currentUser}
              selectedProjectId={selectedProjectId}
              companyFilter={projectFilters.companyFilter}
              onResetWorkspaceFilters={handleResetWorkspaceFilters}
              stateRevision={stateRevision}
              showCancelledTasks={showCancelledTasks}
              onToggleShowCancelledTasks={handleToggleShowCancelledTasks}
              onOpenContractor={
                canViewContractors
                  ? (contractorId) => {
                      setPendingContractorDetailId(contractorId);
                      setActiveView('contractors');
                    }
                  : undefined
              }
              pendingFocusContractorOrder={pendingGanttContractorOrder}
              onConsumePendingFocusContractorOrder={() => setPendingGanttContractorOrder(null)}
              onOrderNotInGantt={(projectId, costId) => {
                if (canViewEconomy) {
                  const targetProj = projectsWithProgress.find((p) => p.id === projectId);
                  setSelectedProjectId(targetProj ? targetProj.id : null);
                  setProjectFilters({
                    ...DEFAULT_PROJECT_FILTERS,
                    companyFilter: targetProj?.companyId ? targetProj.companyId : 'all',
                  });
                  setPendingEconomyPaymentNav({
                    projectId,
                    paymentId: costId,
                    sourceType: 'koszt',
                    requestId: Date.now(),
                  });
                  setActiveView('economy');
                } else {
                  setNotificationToast({
                    message: 'Pozycja zamówienia nie jest widoczna na osi czasu i wymaga dostępu do ekonomii projektu.',
                    type: 'info',
                  });
                }
              }}
              canViewTenders={canViewTenders}
              onOpenTender={
                canViewTenders
                  ? (tenderId) => {
                      setPendingTenderDetailId(tenderId);
                      setActiveView('tenders');
                    }
                  : undefined
              }
              onSelectTask={handleSelectTask}
              onOpenNewTask={() => handleOpenNewTask()}
              onRescheduleTask={rescheduleTaskOnServer}
              onSaveContractorSchedule={handleSaveContractorSchedule}
            />
          )}

          {activeView === 'calendar' && (
            <CalendarView
              key={`calendar-${viewResetKey}`}
              tasks={filteredTasksForViews}
              projects={filteredProjectsForViews}
              companies={companies}
              users={users}
              currentUser={currentUser}
              selectedProjectId={selectedProjectId}
              companyFilter={projectFilters.companyFilter}
              onResetWorkspaceFilters={handleResetWorkspaceFilters}
              showCancelledTasks={showCancelledTasks}
              onToggleShowCancelledTasks={handleToggleShowCancelledTasks}
              onSelectTask={handleSelectTask}
              onOpenNewTaskWithDate={(dateStr) => handleOpenNewTask(dateStr)}
            />
          )}

          {activeView === 'tasks' && (
            <TaskListView
              key={`tasks-${viewResetKey}`}
              tasks={filteredTasksForViews}
              projects={filteredProjectsForViews}
              companies={companies}
              users={users}
              currentUser={currentUser}
              selectedProjectId={selectedProjectId}
              companyFilter={projectFilters.companyFilter}
              onResetWorkspaceFilters={handleResetWorkspaceFilters}
              showCancelledTasks={showCancelledTasks}
              onToggleShowCancelledTasks={handleToggleShowCancelledTasks}
              onSelectTask={handleSelectTask}
              onOpenNewTask={() => handleOpenNewTask()}
              onDeleteTask={handleDeleteTask}
              onCancelTask={handleRequestCancelTask}
              onRestoreTask={handleRequestRestoreTask}
              onUpdateStatus={handleUpdateStatus}
            />
          )}

          {activeView === 'tree' && (
            <TaskTreeView
              key={`tree-${viewResetKey}`}
              tasks={filteredTasksForViews}
              projects={filteredProjectsForViews}
              companies={companies}
              users={users}
              currentUser={currentUser}
              selectedProjectId={selectedProjectId}
              companyFilter={projectFilters.companyFilter}
              onResetWorkspaceFilters={handleResetWorkspaceFilters}
              showCancelledTasks={showCancelledTasks}
              onToggleShowCancelledTasks={handleToggleShowCancelledTasks}
              onSelectProject={(projId) => handleSelectWorkspaceProject(projId)}
              onSelectTask={handleSelectTask}
              onAddTask={(projId, parentTaskId) => handleOpenNewTask(undefined, parentTaskId, projId)}
              onUpdateTaskStatus={handleUpdateStatus}
              onReparentTask={handleReparentTask}
            />
          )}

          {activeView === 'kanban' && (
            <KanbanView
              key={`kanban-${viewResetKey}`}
              tasks={filteredTasksForViews}
              projects={filteredProjectsForViews}
              companies={companies}
              users={users}
              currentUser={currentUser}
              selectedProjectId={selectedProjectId}
              companyFilter={projectFilters.companyFilter}
              onResetWorkspaceFilters={handleResetWorkspaceFilters}
              showCancelledTasks={showCancelledTasks}
              onToggleShowCancelledTasks={handleToggleShowCancelledTasks}
              recentlyUnblockedTaskIds={recentlyUnblockedTaskIds}
              onSelectTask={handleSelectTask}
              onOpenNewTask={() => handleOpenNewTask()}
              onUpdateStatus={handleUpdateStatus}
            />
          )}

          {activeView === 'projects' && (
            <ProjectsOverview
              key={`projects-${viewResetKey}`}
              projects={projectsWithProgress}
              companies={companies}
              clients={clients}
              onClientCreated={handleClientCreated}
              contractors={contractors}
              onContractorCreated={handleContractorCreated}
              projectNumbering={projectNumbering}
              tasks={sortedTasks}
              users={users}
              currentUser={currentUser}
              selectedProjectId={selectedProjectId}
              projectFilters={projectFilters}
              onProjectFiltersChange={handleProjectFiltersChange}
              onResetWorkspaceFilters={handleResetWorkspaceFilters}
              onSelectProject={(projId) => {
                handleSelectWorkspaceProject(projId);
                setActiveView('gantt');
              }}
              onAddProject={handleAddProject}
              onUpdateProject={handleUpdateProject}
              onUpdateProjectDeliverables={handleUpdateProjectDeliverables}
              onQuickProjectDeliverableProgress={handleQuickProjectDeliverableProgress}
              onUpdateProjectFinance={handleUpdateProjectFinance}
              onApplyFreshProject={handleApplyFreshProject}
              onDeleteProject={handleDeleteProject}
              onDeleteAllDemoData={handleDeleteAllDemoData}
              trashRetentionDays={trashRetentionDays}
              pendingDetailProjectId={pendingDetailProjectId}
              onConsumePendingDetailProject={() => setPendingDetailProjectId(null)}
            />
          )}

          {activeView === 'economy' && canViewEconomy && (
            <EconomyView
              key={`economy-${viewResetKey}`}
              projects={projectsWithProgress}
              companies={companies}
              clients={clients}
              onClientCreated={handleClientCreated}
              contractors={contractors}
              onContractorCreated={handleContractorCreated}
              selectedProjectId={selectedProjectId}
              companyFilter={projectFilters.companyFilter}
              onCompanyFilterChange={handleCompanyFilterChange}
              onResetWorkspaceFilters={handleResetWorkspaceFilters}
              onOpenContractor={(contractorId) => {
                if (canViewContractors) {
                  setPendingContractorDetailId(contractorId);
                  setActiveView('contractors');
                }
              }}
              onOpenTender={
                canViewTenders
                  ? (tenderId) => {
                      setPendingTenderDetailId(tenderId);
                      setActiveView('tenders');
                    }
                  : undefined
              }
              stateRevision={stateRevision}
              tasks={sortedTasks}
              users={users}
              currentUser={currentUser}
              onUpdateProjectFinance={handleUpdateProjectFinance}
              onApplyFreshProject={handleApplyFreshProject}
              onUpdateProject={handleUpdateProject}
              onTaskCreatedFromEconomy={handleTaskCreatedFromEconomy}
              onUpdateTaskStatus={(taskId, newStatus) =>
                handleUpdateStatus(taskId, newStatus, true)
              }
              onOpenTask={handleSelectTask}
              pendingExternalPaymentNav={pendingEconomyPaymentNav}
              onConsumePendingExternalPaymentNav={() => setPendingEconomyPaymentNav(null)}
              onNotify={(msg, type = 'info') =>
                setNotificationToast({ message: msg, type })
              }
            />
          )}

          {activeView === 'tenders' && canViewTenders && (
            <TendersView
              key={`tenders-${viewResetKey}`}
              companies={companies}
              clients={clients}
              onClientCreated={handleClientCreated}
              contractors={contractors}
              onContractorCreated={handleContractorCreated}
              projects={projectsWithProgress}
              currentUser={currentUser}
              companyFilter={projectFilters.companyFilter}
              onResetWorkspaceFilters={handleResetWorkspaceFilters}
              stateRevision={stateRevision}
              pendingDetailTenderId={pendingTenderDetailId}
              onConsumePendingDetailTender={() => setPendingTenderDetailId(null)}
              onTendersChanged={(revision) => {
                if (typeof revision === 'number') {
                  applyRevision(revision);
                }
                refreshUpcomingTendersCount();
              }}
              onProjectCreated={handleProjectCreatedFromTender}
              onOpenProject={(projectId) => {
                handleSelectWorkspaceProject(projectId);
                setActiveView('projects');
                setPendingDetailProjectId(projectId);
              }}
              onNotify={(msg, type = 'info', action) =>
                setNotificationToast({
                  message: msg,
                  type,
                  ...(action ? { action } : {}),
                })
              }
            />
          )}

          {activeView === 'contractors' && canViewContractors && (
            <ContractorsView
              key={`contractors-${viewResetKey}`}
              currentUser={currentUser}
              companies={companies}
              projects={projectsWithProgress}
              selectedProjectId={selectedProjectId}
              companyFilter={projectFilters.companyFilter}
              onResetWorkspaceFilters={handleResetWorkspaceFilters}
              stateRevision={stateRevision}
              onRefreshState={() => fetchFreshState(false)}
              pendingContractorId={pendingContractorDetailId}
              onConsumePendingContractor={() => setPendingContractorDetailId(null)}
              onOpenSettingsTab={() => {
                setSettingsTab('contractors');
                setIsSettingsModalOpen(true);
              }}
              onOpenTender={
                canViewTenders
                  ? (tenderId) => {
                      setPendingTenderDetailId(tenderId);
                      setActiveView('tenders');
                    }
                  : undefined
              }
              canViewEconomy={canViewEconomy}
              onOpenOrderInGantt={(order) => {
                const targetProj = projectsWithProgress.find((p) => p.id === order.projectId);
                setSelectedProjectId(targetProj ? targetProj.id : null);
                setProjectFilters({
                  ...DEFAULT_PROJECT_FILTERS,
                  companyFilter: targetProj?.companyId ? targetProj.companyId : 'all',
                });
                setPendingGanttContractorOrder({
                  projectId: order.projectId,
                  costId: order.costId,
                  requestId: Date.now(),
                });
                setActiveView('gantt');
              }}
              onOpenOrderInEconomy={(order) => {
                const targetProj = projectsWithProgress.find((p) => p.id === order.projectId);
                setSelectedProjectId(targetProj ? targetProj.id : null);
                setProjectFilters({
                  ...DEFAULT_PROJECT_FILTERS,
                  companyFilter: targetProj?.companyId ? targetProj.companyId : 'all',
                });
                setPendingEconomyPaymentNav({
                  projectId: order.projectId,
                  paymentId: order.costId,
                  sourceType: 'koszt',
                  requestId: Date.now(),
                });
                setActiveView('economy');
              }}
              onNotify={(msg, type = 'info') =>
                setNotificationToast({ message: msg, type })
              }
            />
          )}

          {activeView === 'trash' && canViewTrash && (
            <TrashView
              key={`trash-${viewResetKey}`}
              currentUser={currentUser}
              onRestored={() => fetchFreshState(false)}
              onRetentionDaysLoaded={(days) => setTrashRetentionDays(days)}
              onNotify={(msg, type = 'info') =>
                setNotificationToast({ message: msg, type })
              }
            />
          )}
        </Suspense>
      </main>

      {/* 4. MODALS & DRAWERS */}
      {isTaskModalOpen && (
        <Suspense fallback={null}>
          <TaskModal
            isOpen={isTaskModalOpen}
            onClose={() => {
              setIsTaskModalOpen(false);
              setEditingTask(null);
            }}
            onSave={handleSaveTask}
            projects={projectsWithProgress}
            users={users}
            allTasks={sortedTasks}
            defaultProjectId={selectedProjectId}
            defaultDate={defaultTaskDate}
            defaultParentId={defaultParentId}
            initialTask={editingTask}
          />
        </Suspense>
      )}

      {activeTaskDetail && (
        <Suspense fallback={null}>
          <TaskDetailDrawer
            task={activeTaskDetail}
            projects={projectsWithProgress}
            users={users}
            allTasks={sortedTasks}
            currentUser={currentUser}
            progressWeighting={progressWeighting}
            onClose={() => setSelectedTaskDetail(null)}
            onEdit={(task) => {
              setSelectedTaskDetail(null);
              handleOpenEditTask(task);
            }}
            onDeleteTask={handleDeleteTask}
            onCancelTask={handleRequestCancelTask}
            onRestoreTask={handleRequestRestoreTask}
            onUpdateStatus={handleUpdateStatus}
            onUpdateProgress={handleUpdateProgress}
            onUpdateTaskFields={handleUpdateTaskFields}
            onAddComment={handleAddComment}
            onAddTaskEvent={handleAddTaskEvent}
            onUpdateTaskEvent={handleUpdateTaskEvent}
            onDeleteTaskEvent={handleDeleteTaskEvent}
            onSetTaskPriorityCritical={handleSetTaskPriorityCritical}
            onUndoTaskChange={handleUndoTaskChange}
            comments={comments}
            activityLogs={activityLogs}
            onNavigateToTask={handleSelectTask}
          />
        </Suspense>
      )}

      {isCalendarSyncModalOpen && (
        <Suspense fallback={null}>
          <GoogleCalendarSyncModal
            isOpen={isCalendarSyncModalOpen}
            onClose={() => setIsCalendarSyncModalOpen(false)}
            currentUser={currentUser}
            users={users}
            tasks={sortedTasks}
            projects={projectsWithProgress}
            onSwitchUser={(user) => {
              setCurrentUser(user);
              logActivity(`${user.name} przełączył profil synchronizacji`);
            }}
          />
        </Suspense>
      )}

      {isDockerModalOpen && (
        <Suspense fallback={null}>
          <DockerDeploymentModal
            isOpen={isDockerModalOpen}
            onClose={() => setIsDockerModalOpen(false)}
          />
        </Suspense>
      )}

      {isUserModalOpen && (
        <Suspense fallback={null}>
          <UserAuthModal
            isOpen={isUserModalOpen}
            onClose={() => setIsUserModalOpen(false)}
            currentUser={currentUser}
            users={users}
            onSwitchUser={(user) => {
              setCurrentUser(user);
              logActivity(`${user.name} zalogował się do systemu`);
            }}
            onAddUser={handleAddUser}
            onDeleteUser={handleDeleteUser}
            onDeleteDemoUsers={handleDeleteDemoUsers}
            onUpdateUserPassword={handleUpdateUserPassword}
            onUserUpdated={(updated) => {
              if (currentUser) {
                const next = { ...currentUser, ...updated };
                setCurrentUser(next);
                setUsers((prev) => prev.map((u) => (u.id === next.id ? { ...u, ...updated } : u)));
              }
            }}
            onLogout={handleLogout}
            activityLogs={activityLogs}
            onOpenTemplateManager={() => {
              setIsUserModalOpen(false);
              if (can(currentUser, 'templates.manage')) {
                setSettingsTab('templates');
                setIsSettingsModalOpen(true);
              } else {
                setNotificationToast({
                  message: 'Brak uprawnienia: templates.manage. Poproś administratora.',
                  type: 'info',
                });
              }
            }}
          />
        </Suspense>
      )}

      {/* Settings Modal (Symbol zębatki ⚙️: Motyw, Zmienne VAT & Inwestorzy, Aktualizacje, Docker, Użytkownicy, Archiwizacja) */}
      {isSettingsModalOpen && (
        <Suspense fallback={null}>
          <SettingsModal
            isOpen={isSettingsModalOpen}
            onClose={() => setIsSettingsModalOpen(false)}
            users={users}
            projects={projectsWithProgress}
            tasks={sortedTasks}
            companies={companies}
            clients={clients}
            contractors={contractors}
            projectNumbering={projectNumbering}
            onRefreshState={() => fetchFreshState(false)}
            currentUser={currentUser}
            hasUpdateAvailable={hasUpdateAvailable}
            onToggleUpdateSimulation={(val) => {
              setHasUpdateAvailable(val);
              localStorage.setItem('oph_update_available', String(val));
            }}
            onDeleteDemoUsers={handleDeleteDemoUsers}
            onDeleteAllDemoData={handleDeleteAllDemoData}
            onOpenUserModal={() => setIsUserModalOpen(true)}
            onOpenArchiveModal={() => setIsArchiveModalOpen(true)}
            onOpenCalendarSyncModal={() => setIsCalendarSyncModalOpen(true)}
            onApproveUser={handleApproveUser}
            onRejectUser={handleRejectUser}
            onUserUpdated={(updated) => {
              if (currentUser) {
                const next = { ...currentUser, ...updated };
                setCurrentUser(next);
                setUsers((prev) => prev.map((u) => (u.id === next.id ? { ...u, ...updated } : u)));
              }
            }}
            onRefreshUsers={refreshUsersList}
            onUpdateUserPassword={handleUpdateUserPassword}
            initialTab={settingsTab}
            isBackupActive={isBackupActive}
            onRefreshBackupStatus={fetchBackupStatus}
            appTimezone={appTimezone}
          />
        </Suspense>
      )}

      {/* Task Filter Modal for Clickable Blocked & Critical Badges */}
      {isTaskFilterModalOpen && (
        <Suspense fallback={null}>
          <TaskFilterModal
            isOpen={isTaskFilterModalOpen}
            onClose={() => setIsTaskFilterModalOpen(false)}
            activeFilter={taskFilterModalType}
            onChangeFilter={(f) => setTaskFilterModalType(f)}
            tasks={sortedTasks}
            projects={projectsWithProgress}
            users={users}
            onNavigateToTaskAndProject={handleNavigateToTaskAndProject}
          />
        </Suspense>
      )}

      {/* Eksport danych widocznych dla mnie (CSV/JSON) */}
      {isArchiveModalOpen && (
        <Suspense fallback={null}>
          <ArchiveBackupModal
            isOpen={isArchiveModalOpen}
            onClose={() => setIsArchiveModalOpen(false)}
            projects={projectsWithProgress}
            tasks={tasksWithProgress}
            users={users}
            comments={comments}
          />
        </Suspense>
      )}

      {/* GitHub Version Update Checker & Simulation Modal */}
      {isGitHubModalOpen && (
        <Suspense fallback={null}>
          <GitHubUpdateModal
            isOpen={isGitHubModalOpen}
            onClose={() => setIsGitHubModalOpen(false)}
            currentVersion={CURRENT_APP_VERSION}
            latestVersion={CURRENT_APP_VERSION}
            onUpdateCompleted={() => {
              setNotificationToast({
                message: `Aplikacja zaktualizowana do wersji ${CURRENT_APP_VERSION} (GitHub). Wszystkie dane w pliku bazy app_state.json zostały zachowane!`,
                type: 'success',
              });
              setHasDismissedUpdateBanner(true);
            }}
          />
        </Suspense>
      )}

      {/* Accessible Task Delete Confirmation Modal */}
      {taskToDelete && (() => {
        const isCancelledTask = isTaskCancelled(taskToDelete);
        const deleteSelectedCount = deleteSelectedIds.length;

        return (
          <div
            className="fixed inset-0 z-60 bg-black/60 backdrop-blur-2xs flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-task-modal-title"
            data-testid="delete-task-modal"
            {...deleteTaskBackdropProps}
          >
            <div
              ref={taskDeleteModalRef}
              tabIndex={0}
              className={`bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 ${
                hasDeleteSelector ? 'max-w-2xl' : 'max-w-md'
              } w-full max-h-[90vh] overflow-y-auto shadow-2xl space-y-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500`}
            >
              <div className="flex items-center gap-2.5 text-rose-700 dark:text-rose-400">
                <AlertTriangle className="w-5 h-5 shrink-0" aria-hidden="true" />
                <h3 id="delete-task-modal-title" className="text-sm font-bold text-slate-900 dark:text-white">
                  Usuń zadanie
                </h3>
              </div>
              <p className="text-xs text-slate-700 dark:text-slate-200 leading-relaxed">
                {hasDeleteSelector ? (
                  <>
                    Wybierz zadania do usunięcia dla{' '}
                    <strong>[{taskToDelete.code}] {taskToDelete.title}</strong>. Wybrane zadania trafią do kosza na {trashRetentionDays} dni i będzie można je przywrócić.
                  </>
                ) : (
                  <>
                    Czy na pewno chcesz usunąć zadanie <strong>[{taskToDelete.code}] {taskToDelete.title}</strong>? Zadanie trafi do kosza na {trashRetentionDays} dni i będzie można je przywrócić.
                  </>
                )}
              </p>

              {isCancelledTask && (
                <div className="p-2.5 rounded-lg bg-slate-100 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-200">
                  To zadanie jest anulowane; po usunięciu trafi do kosza.
                </div>
              )}

              {hasDeleteSelector && deleteRemovalPlan && (
                <TaskRemovalSelector
                  plan={deleteRemovalPlan}
                  selectedIds={deleteSelectedIds}
                  onChange={setDeleteSelectedIds}
                  users={users}
                  taskStatuses={taskStatuses}
                  disabled={isDeletingTask}
                />
              )}

              {deleteTaskError && (
                <div
                  role="alert"
                  className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-200 flex items-start gap-2"
                >
                  <AlertCircle className="w-4 h-4 text-rose-700 dark:text-rose-300 shrink-0 mt-0.5" aria-hidden="true" />
                  <span>{deleteTaskError}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={isDeletingTask}
                  onClick={() => setTaskToDelete(null)}
                  className="px-3 py-1.5 rounded text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
                >
                  {hasDeleteSelector ? 'Zamknij' : 'Anuluj'}
                </button>
                <button
                  type="button"
                  disabled={isDeletingTask || (hasDeleteSelector && deleteSelectedCount === 0)}
                  onClick={() =>
                    hasDeleteSelector
                      ? void confirmDeleteTask(deleteSelectedIds)
                      : void confirmDeleteTask()
                  }
                  className="px-3.5 py-1.5 rounded bg-rose-700 hover:bg-rose-600 disabled:opacity-50 text-white text-xs font-semibold shadow-xs"
                >
                  {isDeletingTask
                    ? 'Usuwanie...'
                    : hasDeleteSelector
                      ? `Usuń zaznaczone (${deleteSelectedCount})`
                      : 'Usuń'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      <TaskCancelModal
        task={taskToCancel}
        allTasks={tasks}
        currentUser={currentUser}
        project={taskToCancel ? projects.find((p) => p.id === taskToCancel.projectId) || null : null}
        users={users}
        taskStatuses={taskStatuses}
        isSubmitting={isCancellingTask}
        error={cancelTaskError}
        onClearError={clearCancelTaskError}
        onClose={() => {
          if (!isCancellingTask) setTaskToCancel(null);
        }}
        onConfirm={confirmCancelTask}
      />

      <TaskRestoreModal
        task={taskToRestore}
        allTasks={tasks}
        isSubmitting={isRestoringTask}
        error={restoreTaskError}
        onClose={() => {
          if (!isRestoringTask) setTaskToRestore(null);
        }}
        onConfirm={confirmRestoreTask}
      />

      {/* Grupa A: Dependency Events Details Modal */}
      {dependencyEventsModal && (
        <div
          className="fixed inset-0 z-60 bg-slate-900/60 dark:bg-slate-950/75 backdrop-blur-2xs flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="dependency-events-modal-title"
          data-testid="dependency-events-modal"
          {...dependencyEventsBackdropProps}
        >
          <div
            ref={dependencyEventsModalRef}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 max-w-lg w-full shadow-2xl space-y-3"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-emerald-700 dark:text-emerald-400">
                <CheckCircle2 className="w-5 h-5 shrink-0" aria-hidden="true" />
                <h3
                  id="dependency-events-modal-title"
                  className="text-sm font-bold text-slate-900 dark:text-white"
                >
                  {dependencyEventsModal.title}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setDependencyEventsModal(null)}
                aria-label="Zamknij szczegóły zmian zależności"
                className="p-1 rounded text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
            <ScrollRegion label="Lista zmian zależności" className="max-h-72 overflow-y-auto pr-1">
              <ul className="space-y-1.5">
                {dependencyEventsModal.events.map((evt, idx) => (
                  <li
                    key={idx}
                    className="text-xs text-slate-800 dark:text-slate-200 bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 rounded-md px-3 py-2 leading-relaxed"
                  >
                    {evt}
                  </li>
                ))}
              </ul>
            </ScrollRegion>
            <div className="flex justify-end pt-1">
              <button
                type="button"
                onClick={() => setDependencyEventsModal(null)}
                className="px-3.5 py-1.5 rounded bg-slate-900 dark:bg-sky-700 hover:bg-slate-800 dark:hover:bg-sky-600 text-white text-xs font-semibold shadow-xs transition-colors"
              >
                Zamknij
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
