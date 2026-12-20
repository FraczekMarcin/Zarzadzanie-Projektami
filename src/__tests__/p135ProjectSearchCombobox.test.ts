import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Company, Project, Task, User } from '../types';
import { DEFAULT_PROJECT_STATUSES, matchesProjectSearch, normalizeProjectSearchText } from '../utils/projectMeta';
import { DEFAULT_TASK_STATUSES } from '../utils/taskMeta';
import {
  DEFAULT_PROJECT_FILTERS,
  computeComboboxNextIndex,
  filterProjectSearchSuggestions,
  filterProjects,
} from '../utils/projectFilters';
import { ProjectSearchCombobox } from '../components/projects/ProjectSearchCombobox';
import { CompanyFilterButtons } from '../components/projects/CompanyFilterButtons';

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

const COMPANIES: Company[] = [
  {
    id: 'cmp-b',
    letter: 'B',
    name: 'Studio Beta',
    color: '#0f766e',
    isActive: true,
    vatPayer: false,
  },
  {
    id: 'cmp-a',
    letter: 'A',
    name: 'Pracownia Alfa',
    color: '#0369a1',
    isActive: true,
    vatPayer: true,
  },
  {
    id: 'cmp-off',
    letter: 'Z',
    name: 'Nieaktywna',
    color: '#64748b',
    isActive: false,
    vatPayer: true,
  },
];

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

const PROJECTS: Project[] = [
  {
    ...BASE_PROJECT,
    id: 'p-lodz',
    key: '2026-1_A',
    name: 'Łódź Fabryczna Przebudowa',
    shortName: 'Łódź Centrum',
    companyId: 'cmp-a',
    clientName: 'Urząd Miasta Łodzi',
    status: 'active',
  },
  {
    ...BASE_PROJECT,
    id: 'p-lodz-beta',
    key: '2026-2_B',
    name: 'Łódź Szkoła Podstawowa',
    companyId: 'cmp-b',
    status: 'on_hold',
  },
  {
    ...BASE_PROJECT,
    id: 'p-none',
    key: '2026-3',
    name: 'Pawilon Żórawina',
    status: 'planning',
  },
  {
    ...BASE_PROJECT,
    id: 'p-arch',
    key: '2025-9_A',
    name: 'Łódź Archiwum',
    companyId: 'cmp-a',
    status: 'completed',
    isArchived: true,
  },
];

const TASKS: Task[] = [];

describe('P135: normalizacja diakrytyków, filtrowanie firm i nawigacja comboboxa', () => {
  it('normalizuje wielkość liter i polskie znaki diakrytyczne (np. lodz -> Łódź)', () => {
    expect(normalizeProjectSearchText('Łódź Fabryczna')).toBe('lodz fabryczna');
    expect(normalizeProjectSearchText('Żórawina Ćma Źródlana')).toBe('zorawina cma zrodlana');
    expect(matchesProjectSearch(PROJECTS[0], 'lodz')).toBe(true);
    expect(matchesProjectSearch(PROJECTS[0], 'LODZ FABRYCZNA')).toBe(true);
    expect(matchesProjectSearch(PROJECTS[2], 'zorawina')).toBe(true);
    expect(matchesProjectSearch(PROJECTS[0], '2026-1_a')).toBe(true);
    expect(matchesProjectSearch(PROJECTS[0], 'nieistnieje')).toBe(false);
  });

  it('filtruje łącznie (AND) po firmie (all, id, none) i wyszukiwarce bez rozróżniania diakrytyków', () => {
    const allLodz = filterProjects(
      PROJECTS,
      { ...DEFAULT_PROJECT_FILTERS, searchQuery: 'lodz', companyFilter: 'all' },
      {
        scope: 'active',
        tasks: TASKS,
        projectStatuses: DEFAULT_PROJECT_STATUSES,
        taskStatuses: DEFAULT_TASK_STATUSES,
        currentUser: ADMIN_USER,
      }
    );
    expect(allLodz.map((p) => p.id)).toEqual(['p-lodz', 'p-lodz-beta']);

    const cmpALodz = filterProjects(
      PROJECTS,
      { ...DEFAULT_PROJECT_FILTERS, searchQuery: 'lodz', companyFilter: 'cmp-a' },
      {
        scope: 'active',
        tasks: TASKS,
        projectStatuses: DEFAULT_PROJECT_STATUSES,
        taskStatuses: DEFAULT_TASK_STATUSES,
        currentUser: ADMIN_USER,
      }
    );
    expect(cmpALodz.map((p) => p.id)).toEqual(['p-lodz']);

    const noneCompany = filterProjects(
      PROJECTS,
      { ...DEFAULT_PROJECT_FILTERS, companyFilter: 'none' },
      {
        scope: 'active',
        tasks: TASKS,
        projectStatuses: DEFAULT_PROJECT_STATUSES,
        taskStatuses: DEFAULT_TASK_STATUSES,
        currentUser: ADMIN_USER,
      }
    );
    expect(noneCompany.map((p) => p.id)).toEqual(['p-none']);

    const noneAndLodz = filterProjects(
      PROJECTS,
      { ...DEFAULT_PROJECT_FILTERS, searchQuery: 'lodz', companyFilter: 'none' },
      {
        scope: 'active',
        tasks: TASKS,
        projectStatuses: DEFAULT_PROJECT_STATUSES,
        taskStatuses: DEFAULT_TASK_STATUSES,
        currentUser: ADMIN_USER,
      }
    );
    expect(noneAndLodz).toEqual([]);
  });

  it('zwraca podpowiedzi comboboxa z uwzględnieniem firmy, RBAC i kolejności (aktywne przed archiwalnymi)', () => {
    const adminSuggestions = filterProjectSearchSuggestions(PROJECTS, 'lodz', {
      companyFilter: 'cmp-a',
      currentUser: ADMIN_USER,
    });
    expect(adminSuggestions.map((p) => p.id)).toEqual(['p-lodz', 'p-arch']);

    const devClientQuery = filterProjectSearchSuggestions(PROJECTS, 'urzad miasta', {
      companyFilter: 'all',
      currentUser: DEV_USER,
    });
    expect(devClientQuery).toEqual([]);

    const adminClientQuery = filterProjectSearchSuggestions(PROJECTS, 'urzad miasta', {
      companyFilter: 'all',
      currentUser: ADMIN_USER,
    });
    expect(adminClientQuery.map((p) => p.id)).toEqual(['p-lodz']);
  });

  it('obsługuje klawisze nawigacji comboboxa (ArrowDown, ArrowUp, Home, End)', () => {
    expect(computeComboboxNextIndex(0, 0, 'ArrowDown')).toBe(-1);
    expect(computeComboboxNextIndex(-1, 3, 'ArrowDown')).toBe(0);
    expect(computeComboboxNextIndex(-1, 3, 'ArrowUp')).toBe(2);
    expect(computeComboboxNextIndex(0, 3, 'ArrowDown')).toBe(1);
    expect(computeComboboxNextIndex(2, 3, 'ArrowDown')).toBe(0);
    expect(computeComboboxNextIndex(0, 3, 'ArrowUp')).toBe(2);
    expect(computeComboboxNextIndex(1, 5, 'Home')).toBe(0);
    expect(computeComboboxNextIndex(1, 5, 'End')).toBe(4);
  });

  it('renderuje poprawny wzorzec ARIA combobox dla ProjectSearchCombobox i przycisk czyszczenia', () => {
    const emptyMarkup = renderToStaticMarkup(
      React.createElement(ProjectSearchCombobox, {
        projects: PROJECTS,
        companies: COMPANIES,
        projectStatuses: DEFAULT_PROJECT_STATUSES,
        companyFilter: 'all',
        selectedProjectId: null,
        value: '',
        onChange: () => {},
        onSelectProject: () => {},
        currentUser: ADMIN_USER,
      })
    );
    expect(emptyMarkup).toContain('role="combobox"');
    expect(emptyMarkup).toContain('aria-expanded="false"');
    expect(emptyMarkup).toContain('aria-autocomplete="list"');
    expect(emptyMarkup).toContain('aria-controls=');
    expect(emptyMarkup).not.toContain('workspace-project-search-clear');

    const filledMarkup = renderToStaticMarkup(
      React.createElement(ProjectSearchCombobox, {
        projects: PROJECTS,
        companies: COMPANIES,
        projectStatuses: DEFAULT_PROJECT_STATUSES,
        companyFilter: 'all',
        selectedProjectId: 'p-lodz',
        value: 'lodz',
        onChange: () => {},
        onSelectProject: () => {},
        currentUser: ADMIN_USER,
      })
    );
    expect(filledMarkup).toContain('workspace-project-search-clear');
    expect(filledMarkup).toContain('Wyczyść wyszukiwanie projektu');
  });

  it('renderuje przyciski firm z role="group", aria-pressed, opcją Wszystkie, Bez firmy i statusem VAT', () => {
    const markup = renderToStaticMarkup(
      React.createElement(CompanyFilterButtons, {
        companies: COMPANIES,
        value: 'cmp-b',
        onChange: () => {},
      })
    );
    expect(markup).toContain('role="group"');
    expect(markup).toContain('data-testid="workspace-company-filter"');
    expect(markup).toContain('data-testid="workspace-company-filter-all"');
    expect(markup).toContain('data-testid="workspace-company-filter-cmp-a"');
    expect(markup).toContain('data-testid="workspace-company-filter-cmp-b"');
    expect(markup).toContain('data-testid="workspace-company-filter-none"');
    expect(markup).not.toContain('workspace-company-filter-cmp-off');
    expect(markup).toContain('Zwolniona z VAT');
    expect(markup).toContain('aria-pressed="true"');
    expect(markup).toContain('aria-pressed="false"');
    expect(markup).toContain('(aktywny filtr)');
    // Kolejność wg litery firmy: A przed B
    expect(markup.indexOf('A - Pracownia Alfa')).toBeLessThan(markup.indexOf('B - Studio Beta'));
  });
});
