import type {
  Company,
  Project,
  ProjectStatusOption,
  Task,
  TaskStatusOption,
  User,
} from '../types';
import { canViewFinance } from './access';
import { getProjectDisplayName, isProjectStatusClosed, matchesProjectSearch } from './projectMeta';
import { isTaskCancelled, isTaskCompleted, isTaskStatusClosed } from './taskMeta';

export type ProjectStatusGroupFilter =
  | 'all'
  | 'critical'
  | 'blocked'
  | 'in_progress'
  | 'completed';

export type ProjectCompanyFilter = 'all' | 'none' | (string & {});

export interface ProjectFiltersState {
  statusGroup: ProjectStatusGroupFilter;
  exactStatus: string;
  searchQuery: string;
  typeId: string;
  subtypeId: string;
  clientId: string;
  companyFilter: ProjectCompanyFilter;
  officeFilter?: string;
}

export const DEFAULT_PROJECT_FILTERS: ProjectFiltersState = {
  statusGroup: 'all',
  exactStatus: 'all',
  searchQuery: '',
  typeId: 'all',
  subtypeId: 'all',
  clientId: '',
  companyFilter: 'all',
  officeFilter: 'all',
};

export interface ProjectStatusCounts {
  all: number;
  critical: number;
  blocked: number;
  inProgress: number;
  completed: number;
}

export function hasActiveProjectFilters(filters: ProjectFiltersState): boolean {
  return (
    filters.statusGroup !== 'all' ||
    filters.exactStatus !== 'all' ||
    filters.searchQuery.trim() !== '' ||
    filters.typeId !== 'all' ||
    filters.subtypeId !== 'all' ||
    filters.clientId !== '' ||
    filters.companyFilter !== 'all'
  );
}

export function hasActiveSecondaryProjectFilters(filters: ProjectFiltersState): boolean {
  return (
    filters.searchQuery.trim() !== '' ||
    filters.exactStatus !== 'all' ||
    filters.typeId !== 'all' ||
    filters.clientId !== '' ||
    filters.companyFilter !== 'all'
  );
}

export function countActiveProjectFilters(filters: ProjectFiltersState): number {
  return (
    (filters.statusGroup !== 'all' ? 1 : 0) +
    (filters.exactStatus !== 'all' ? 1 : 0) +
    (filters.searchQuery.trim() ? 1 : 0) +
    (filters.typeId !== 'all' ? 1 : 0) +
    (filters.subtypeId !== 'all' ? 1 : 0) +
    (filters.clientId ? 1 : 0) +
    (filters.companyFilter !== 'all' ? 1 : 0)
  );
}

function buildTasksByProjectMap(tasks: readonly Task[]): Map<string, Task[]> {
  const byProject = new Map<string, Task[]>();
  for (const t of tasks) {
    const list = byProject.get(t.projectId);
    if (list) list.push(t);
    else byProject.set(t.projectId, [t]);
  }
  return byProject;
}

function matchesProjectStatusGroup(
  project: Project,
  group: ProjectStatusGroupFilter,
  projectTasks: readonly Task[],
  projectStatuses: readonly ProjectStatusOption[],
  taskStatuses: readonly TaskStatusOption[]
): boolean {
  if (group === 'all') return true;
  if (group === 'critical') {
    return (
      project.priority === 'critical' ||
      projectTasks.some(
        (t) =>
          t.priority === 'critical' &&
          !isTaskStatusClosed(t.status, taskStatuses as TaskStatusOption[]) &&
          !isTaskCancelled(t)
      )
    );
  }
  if (group === 'blocked') {
    return project.status === 'on_hold' || projectTasks.some((t) => t.status === 'blocked');
  }
  if (group === 'in_progress') {
    return project.status === 'active' || projectTasks.some((t) => t.status === 'in_progress');
  }
  // completed
  const nonCancelledTasks = projectTasks.filter((t) => !isTaskCancelled(t));
  return (
    isProjectStatusClosed(project.status, projectStatuses as ProjectStatusOption[]) ||
    (nonCancelledTasks.length > 0 &&
      nonCancelledTasks.every((t) => isTaskCompleted(t, taskStatuses as TaskStatusOption[])))
  );
}

export function computeProjectStatusCounts(
  activeProjects: readonly Project[],
  tasks: readonly Task[],
  projectStatuses: readonly ProjectStatusOption[],
  taskStatuses: readonly TaskStatusOption[]
): ProjectStatusCounts {
  const byProject = buildTasksByProjectMap(tasks);
  let critical = 0;
  let blocked = 0;
  let inProgress = 0;
  let completed = 0;

  for (const p of activeProjects) {
    const pTasks = byProject.get(p.id) || [];
    if (matchesProjectStatusGroup(p, 'critical', pTasks, projectStatuses, taskStatuses)) {
      critical += 1;
    }
    if (matchesProjectStatusGroup(p, 'blocked', pTasks, projectStatuses, taskStatuses)) {
      blocked += 1;
    }
    if (matchesProjectStatusGroup(p, 'in_progress', pTasks, projectStatuses, taskStatuses)) {
      inProgress += 1;
    }
    if (matchesProjectStatusGroup(p, 'completed', pTasks, projectStatuses, taskStatuses)) {
      completed += 1;
    }
  }

  return {
    all: activeProjects.length,
    critical,
    blocked,
    inProgress,
    completed,
  };
}

export interface FilterProjectsOptions {
  scope: 'active' | 'archived' | 'all';
  tasks: readonly Task[];
  projectStatuses: readonly ProjectStatusOption[];
  taskStatuses: readonly TaskStatusOption[];
  currentUser: User | null | undefined;
}

export function filterProjects(
  projects: readonly Project[],
  filters: ProjectFiltersState,
  options: FilterProjectsOptions
): Project[] {
  const { scope, tasks, projectStatuses, taskStatuses, currentUser } = options;
  let list =
    scope === 'active'
      ? projects.filter((p) => !p.isArchived)
      : scope === 'archived'
        ? projects.filter((p) => p.isArchived)
        : [...projects];

  if (scope !== 'archived' && filters.statusGroup !== 'all') {
    const byProject = buildTasksByProjectMap(tasks);
    list = list.filter((p) =>
      matchesProjectStatusGroup(
        p,
        filters.statusGroup,
        byProject.get(p.id) || [],
        projectStatuses,
        taskStatuses
      )
    );
  }

  if (filters.exactStatus !== 'all') {
    list = list.filter((p) => p.status === filters.exactStatus);
  }

  if (filters.typeId === 'none') {
    list = list.filter((p) => !p.typeId);
  } else if (filters.typeId !== 'all') {
    list = list.filter((p) => p.typeId === filters.typeId);
    if (filters.subtypeId === 'none') {
      list = list.filter((p) => !p.subtypeId);
    } else if (filters.subtypeId !== 'all') {
      list = list.filter((p) => p.subtypeId === filters.subtypeId);
    }
  }

  if (filters.companyFilter === 'none') {
    list = list.filter((p) => !p.companyId);
  } else if (filters.companyFilter !== 'all') {
    list = list.filter((p) => p.companyId === filters.companyFilter);
  }

  if (filters.clientId) {
    list = list.filter((p) => p.clientId === filters.clientId);
  }

  if (filters.searchQuery.trim()) {
    list = list.filter((p) =>
      matchesProjectSearch(p, filters.searchQuery, {
        includeClientName: Boolean(currentUser && canViewFinance(currentUser, p)),
      })
    );
  }

  return list;
}

export function filterProjectSearchSuggestions(
  projects: readonly Project[],
  query: string,
  options: {
    companyFilter: ProjectCompanyFilter;
    currentUser: User | null | undefined;
  }
): Project[] {
  const { companyFilter, currentUser } = options;
  const trimmed = query.trim();

  const matching = projects.filter((p) => {
    if (!p) return false;
    if (companyFilter === 'none') {
      if (p.companyId) return false;
    } else if (companyFilter !== 'all') {
      if (p.companyId !== companyFilter) return false;
    }
    if (trimmed) {
      return matchesProjectSearch(p, trimmed, {
        includeClientName: Boolean(currentUser && canViewFinance(currentUser, p)),
      });
    }
    return true;
  });

  // Aktywne projekty przed archiwalnymi; w obrębie grupy po numerze (kluczu)
  return matching.sort((a, b) => {
    const archA = a.isArchived ? 1 : 0;
    const archB = b.isArchived ? 1 : 0;
    if (archA !== archB) return archA - archB;
    return (a.key || '').localeCompare(b.key || '', 'pl', { numeric: true, sensitivity: 'base' });
  });
}

export type ComboboxNavKey = 'ArrowDown' | 'ArrowUp' | 'Home' | 'End';

export function computeComboboxNextIndex(
  currentIndex: number,
  total: number,
  key: ComboboxNavKey
): number {
  if (total <= 0) return -1;
  if (key === 'Home') return 0;
  if (key === 'End') return total - 1;
  if (currentIndex < 0 || currentIndex >= total) {
    return key === 'ArrowDown' ? 0 : total - 1;
  }
  if (key === 'ArrowDown') {
    return (currentIndex + 1) % total;
  }
  return (currentIndex - 1 + total) % total;
}

export function formatSelectedProjectLabel(
  project: Pick<Project, 'key' | 'name' | 'shortName'>
): string {
  return `[${project.key}] ${getProjectDisplayName(project)}`;
}

export function shouldSelectComboboxOptionOnTab(params: {
  isOpen: boolean;
  shiftKey: boolean;
  query: string;
  optionsCount: number;
}): boolean {
  return (
    params.isOpen &&
    !params.shiftKey &&
    params.query.trim().length > 0 &&
    params.optionsCount > 0
  );
}

export function doesProjectMatchCompanyFilter(
  project: Pick<Project, 'companyId'>,
  companyFilter: ProjectCompanyFilter
): boolean {
  if (companyFilter === 'all') return true;
  if (companyFilter === 'none') return !project.companyId;
  return project.companyId === companyFilter;
}

export function resolveCompanyFilterChange(
  nextCompany: ProjectCompanyFilter,
  selectedProjectId: string | null,
  projects: readonly Project[]
): { companyFilter: ProjectCompanyFilter; selectedProjectId: string | null } {
  if (nextCompany === 'all') {
    return { companyFilter: 'all', selectedProjectId: null };
  }
  if (!selectedProjectId) {
    return { companyFilter: nextCompany, selectedProjectId: null };
  }
  const selected = projects.find((p) => p && p.id === selectedProjectId);
  if (!selected || !doesProjectMatchCompanyFilter(selected, nextCompany)) {
    return { companyFilter: nextCompany, selectedProjectId: null };
  }
  return { companyFilter: nextCompany, selectedProjectId };
}

export function reconcileProjectAndCompanySelection(
  selectedProjectId: string | null,
  companyFilter: ProjectCompanyFilter,
  projects: readonly Project[],
  companies: readonly Company[]
): {
  selectedProjectId: string | null;
  companyFilter: ProjectCompanyFilter;
  changed: boolean;
} {
  let nextCompany: ProjectCompanyFilter = companyFilter;
  if (companyFilter !== 'all' && companyFilter !== 'none') {
    const compExists = companies.some(
      (c) => c && c.id === companyFilter && c.isActive !== false
    );
    if (!compExists) {
      nextCompany = 'all';
    }
  }

  let nextProjectId: string | null = selectedProjectId;
  if (selectedProjectId) {
    const proj = projects.find((p) => p && p.id === selectedProjectId);
    if (!proj || !doesProjectMatchCompanyFilter(proj, nextCompany)) {
      nextProjectId = null;
    }
  }

  return {
    selectedProjectId: nextProjectId,
    companyFilter: nextCompany,
    changed: nextProjectId !== selectedProjectId || nextCompany !== companyFilter,
  };
}

export function resolveCompanyFilterLabel(
  companyFilter: ProjectCompanyFilter,
  companies: readonly Company[]
): string | null {
  if (companyFilter === 'all') return null;
  if (companyFilter === 'none') return 'Bez firmy';
  const comp = companies.find((c) => c && c.id === companyFilter);
  return comp ? comp.name : null;
}

export function buildWorkspaceFilterEmptyMessage(params: {
  subject: string;
  selectedProject?: Project | null;
  companyFilter: ProjectCompanyFilter;
  companies: readonly Company[];
}): string | null {
  const { subject, selectedProject, companyFilter, companies } = params;
  const companyLabel = resolveCompanyFilterLabel(companyFilter, companies);

  if (selectedProject && companyFilter !== 'all') {
    const projLabel = formatSelectedProjectLabel(selectedProject);
    const compPart =
      companyFilter === 'none'
        ? 'Bez firmy'
        : companyLabel || 'wybrana firma';
    return `Brak ${subject} dla projektu „${projLabel}” (firma: ${compPart}).`;
  }
  if (selectedProject) {
    return `Brak ${subject} dla projektu „${formatSelectedProjectLabel(selectedProject)}”.`;
  }
  if (companyFilter === 'none') {
    return `Brak ${subject} dla opcji „Bez firmy”.`;
  }
  if (companyFilter !== 'all') {
    return `Brak ${subject} dla firmy „${companyLabel || 'wybrana firma'}”.`;
  }
  return null;
}

