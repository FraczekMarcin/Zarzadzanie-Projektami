import { describe, expect, it } from 'vitest';
import type { Project, Task, User } from '../types';
import {
  DEFAULT_PROJECT_STATUSES,
  DEFAULT_PROJECT_TYPES,
} from '../utils/projectMeta';
import { DEFAULT_TASK_STATUSES } from '../utils/taskMeta';
import {
  DEFAULT_PROJECT_FILTERS,
  computeProjectStatusCounts,
  countActiveProjectFilters,
  filterProjects,
  hasActiveProjectFilters,
  hasActiveSecondaryProjectFilters,
} from '../utils/projectFilters';

const ADMIN_USER: User = {
  id: 'u-admin',
  name: 'Admin',
  email: 'admin@pracownia.pl',
  initials: 'AD',
  role: 'admin',
  department: 'Zarząd',
  isApproved: true,
};

const DEV_USER: User = {
  id: 'u-dev',
  name: 'Architekt',
  email: 'arch@pracownia.pl',
  initials: 'AR',
  role: 'developer',
  department: 'Architektura',
  isApproved: true,
};

const BASE_PROJECT: Project = {
  id: 'p-1',
  key: '2026-1_A',
  name: 'Projekt Bazowy',
  description: '',
  color: '#0369a1',
  status: 'active',
  priority: 'normal',
  ownerId: 'u-admin',
  startDate: '2026-01-01',
  dueDate: '2026-06-30',
  durationDays: 180,
  progress: 0,
  memberIds: [],
};

const BASE_TASK: Task = {
  id: 't-1',
  projectId: 'p-1',
  code: 'T-1',
  title: 'Zadanie testowe',
  description: '',
  type: 'task',
  status: 'to_do',
  priority: 'normal',
  startDate: '2026-01-05',
  dueDate: '2026-01-10',
  durationDays: 6,
  progress: 0,
  reporterId: 'u-admin',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('P133 projectFilters — wspólna czysta logika filtrów projektów', () => {
  const projects: Project[] = [
    {
      ...BASE_PROJECT,
      id: 'p-crit',
      key: '2026-1_A',
      name: 'Szpital Wojewódzki',
      shortName: 'SW',
      status: 'active',
      priority: 'critical',
      typeId: 'projekt_budowlany',
      subtypeId: 'architektura',
      clientId: 'cli-1',
      clientName: 'Tajny Zamawiający Alfa',
      memberIds: ['u-dev'],
    },
    {
      ...BASE_PROJECT,
      id: 'p-blocked',
      key: '2026-2_A',
      name: 'Hala Logistyczna',
      status: 'on_hold',
      priority: 'normal',
      typeId: 'projekt_budowlany',
      subtypeId: 'konstrukcja',
      clientId: 'cli-2',
      clientName: 'Inwestor Beta',
    },
    {
      ...BASE_PROJECT,
      id: 'p-done',
      key: '2026-3_A',
      name: 'Pawilon Wystawowy',
      status: 'completed',
      priority: 'normal',
    },
    {
      ...BASE_PROJECT,
      id: 'p-arch',
      key: '2025-9_A',
      name: 'Archiwalna Willa',
      status: 'completed',
      isArchived: true,
    },
  ];

  const tasks: Task[] = [
    { ...BASE_TASK, id: 't-1', projectId: 'p-crit', status: 'in_progress' },
    { ...BASE_TASK, id: 't-2', projectId: 'p-blocked', status: 'blocked' },
    { ...BASE_TASK, id: 't-3', projectId: 'p-done', status: 'done', progress: 100 },
  ];

  it('wylicza liczniki kategorii wyłącznie dla aktywnych projektów', () => {
    const counts = computeProjectStatusCounts(
      projects.filter((p) => !p.isArchived),
      tasks,
      DEFAULT_PROJECT_STATUSES,
      DEFAULT_TASK_STATUSES
    );
    expect(counts).toEqual({
      all: 3,
      critical: 1,
      blocked: 1,
      inProgress: 1,
      completed: 1,
    });
  });

  it('filtruje po zakresie active / archived / all oraz po grupie stanu', () => {
    expect(
      filterProjects(projects, DEFAULT_PROJECT_FILTERS, {
        scope: 'active',
        tasks,
        projectStatuses: DEFAULT_PROJECT_STATUSES,
        taskStatuses: DEFAULT_TASK_STATUSES,
        currentUser: ADMIN_USER,
      }).map((p) => p.id)
    ).toEqual(['p-crit', 'p-blocked', 'p-done']);

    expect(
      filterProjects(projects, DEFAULT_PROJECT_FILTERS, {
        scope: 'archived',
        tasks,
        projectStatuses: DEFAULT_PROJECT_STATUSES,
        taskStatuses: DEFAULT_TASK_STATUSES,
        currentUser: ADMIN_USER,
      }).map((p) => p.id)
    ).toEqual(['p-arch']);

    expect(
      filterProjects(
        projects,
        { ...DEFAULT_PROJECT_FILTERS, statusGroup: 'blocked' },
        {
          scope: 'all',
          tasks,
          projectStatuses: DEFAULT_PROJECT_STATUSES,
          taskStatuses: DEFAULT_TASK_STATUSES,
          currentUser: ADMIN_USER,
        }
      ).map((p) => p.id)
    ).toEqual(['p-blocked']);
  });

  it('filtruje kaskadowo po rodzaju, podrodzaju, dokładnym stanie i zamawiającym', () => {
    const byType = filterProjects(
      projects,
      { ...DEFAULT_PROJECT_FILTERS, typeId: 'projekt_budowlany', subtypeId: 'architektura' },
      {
        scope: 'active',
        tasks,
        projectStatuses: DEFAULT_PROJECT_STATUSES,
        taskStatuses: DEFAULT_TASK_STATUSES,
        currentUser: ADMIN_USER,
      }
    );
    expect(byType.map((p) => p.id)).toEqual(['p-crit']);

    const withoutType = filterProjects(
      projects,
      { ...DEFAULT_PROJECT_FILTERS, typeId: 'none' },
      {
        scope: 'active',
        tasks,
        projectStatuses: DEFAULT_PROJECT_STATUSES,
        taskStatuses: DEFAULT_TASK_STATUSES,
        currentUser: ADMIN_USER,
      }
    );
    expect(withoutType.map((p) => p.id)).toEqual(['p-done']);

    const byClient = filterProjects(
      projects,
      { ...DEFAULT_PROJECT_FILTERS, clientId: 'cli-2' },
      {
        scope: 'active',
        tasks,
        projectStatuses: DEFAULT_PROJECT_STATUSES,
        taskStatuses: DEFAULT_TASK_STATUSES,
        currentUser: ADMIN_USER,
      }
    );
    expect(byClient.map((p) => p.id)).toEqual(['p-blocked']);
  });

  it('uwzględnia RBAC przy wyszukiwaniu po nazwie zamawiającego', () => {
    expect(DEFAULT_PROJECT_TYPES.length).toBeGreaterThan(0);

    const adminMatches = filterProjects(
      projects,
      { ...DEFAULT_PROJECT_FILTERS, searchQuery: 'Tajny Zamawiający' },
      {
        scope: 'active',
        tasks,
        projectStatuses: DEFAULT_PROJECT_STATUSES,
        taskStatuses: DEFAULT_TASK_STATUSES,
        currentUser: ADMIN_USER,
      }
    );
    expect(adminMatches.map((p) => p.id)).toEqual(['p-crit']);

    const devMatches = filterProjects(
      projects,
      { ...DEFAULT_PROJECT_FILTERS, searchQuery: 'Tajny Zamawiający' },
      {
        scope: 'active',
        tasks,
        projectStatuses: DEFAULT_PROJECT_STATUSES,
        taskStatuses: DEFAULT_TASK_STATUSES,
        currentUser: DEV_USER,
      }
    );
    expect(devMatches).toEqual([]);
  });

  it('poprawnie raportuje aktywne filtry i ich liczbę', () => {
    expect(hasActiveProjectFilters(DEFAULT_PROJECT_FILTERS)).toBe(false);
    expect(hasActiveSecondaryProjectFilters(DEFAULT_PROJECT_FILTERS)).toBe(false);
    expect(countActiveProjectFilters(DEFAULT_PROJECT_FILTERS)).toBe(0);

    const onlyGroup = { ...DEFAULT_PROJECT_FILTERS, statusGroup: 'critical' as const };
    expect(hasActiveProjectFilters(onlyGroup)).toBe(true);
    expect(hasActiveSecondaryProjectFilters(onlyGroup)).toBe(false);
    expect(countActiveProjectFilters(onlyGroup)).toBe(1);

    const combined = {
      ...DEFAULT_PROJECT_FILTERS,
      statusGroup: 'blocked' as const,
      exactStatus: 'on_hold',
      searchQuery: 'Hala',
      typeId: 'projekt_budowlany',
      subtypeId: 'konstrukcja',
      clientId: 'cli-2',
      companyFilter: 'cmp-a',
    };
    expect(countActiveProjectFilters(combined)).toBe(7);
    expect(hasActiveSecondaryProjectFilters(combined)).toBe(true);
  });
});
