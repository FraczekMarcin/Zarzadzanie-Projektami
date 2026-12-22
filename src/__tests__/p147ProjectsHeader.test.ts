import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProjectFiltersBar } from '../components/projects/ProjectFiltersBar';
import { DEFAULT_PROJECT_FILTERS } from '../utils/projectFilters';
import { DEFAULT_PROJECT_STATUSES, DEFAULT_PROJECT_TYPES } from '../utils/projectMeta';

describe('P147 – zakładka Projekty bez wiersza katalogu, przycisk w wierszu filtrów', () => {
  const baseProps = {
    idPrefix: 'projects',
    filters: DEFAULT_PROJECT_FILTERS,
    onChange: () => {},
    statusCounts: { all: 3, critical: 1, blocked: 0, inProgress: 1, completed: 1 },
    projectStatuses: DEFAULT_PROJECT_STATUSES,
    projectTypes: DEFAULT_PROJECT_TYPES,
    clients: [],
    showClientFilter: false,
    showSearch: false,
    sort: {
      sortKey: null,
      sortDir: 'asc' as const,
      onChange: () => {},
    },
  };

  it('renderuje actionsSlot wewnątrz paska filtrów po kontrolce sortowania z wyrównaniem do prawej', () => {
    const html = renderToStaticMarkup(
      React.createElement(ProjectFiltersBar, {
        ...baseProps,
        actionsSlot: React.createElement(
          'button',
          { type: 'button', 'data-testid': 'projects-create-btn' },
          'Zarejestruj nowy projekt'
        ),
      })
    );

    expect(html).toContain('data-testid="projects-filters-bar"');
    expect(html).toContain('data-testid="projects-create-btn"');
    expect(html).toContain('sm:ml-auto');
    expect(html).toContain('Zarejestruj nowy projekt');

    const sortIndex = html.indexOf('id="projects-sort-select"');
    const actionIndex = html.indexOf('data-testid="projects-create-btn"');
    expect(sortIndex).toBeGreaterThan(-1);
    expect(actionIndex).toBeGreaterThan(sortIndex);
  });

  it('nie renderuje pustego kontenera akcji bez przekazanego actionsSlot', () => {
    const html = renderToStaticMarkup(React.createElement(ProjectFiltersBar, baseProps));
    expect(html).toContain('data-testid="projects-filters-bar"');
    expect(html).not.toContain('sm:ml-auto');
  });

  it('ProjectsOverview usuwa nagłówek katalogu i przekazuje przyciski akcji przez actionsSlot', () => {
    const source = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/ProjectsOverview.tsx'),
      'utf8'
    );

    expect(source).not.toContain('Katalog Tematów i Projektów Pracowni');
    expect(source).not.toContain(
      'Zarządzaj tematami projektowymi, zamawiającymi, wycenami ofertowymi oraz kosztorysem branżowym.'
    );

    const actionsSlotIdx = source.indexOf('actionsSlot={');
    const createBtnIdx = source.indexOf('data-testid="projects-create-btn"');
    const deleteDemoIdx = source.indexOf('data-testid="projects-delete-demo-btn"');

    expect(actionsSlotIdx).toBeGreaterThan(-1);
    expect(deleteDemoIdx).toBeGreaterThan(actionsSlotIdx);
    expect(createBtnIdx).toBeGreaterThan(deleteDemoIdx);
    expect(source).toContain('Usuń tematy demo ({demoProjectsCount})');
    expect(source).toContain('Zarejestruj nowy projekt');
    expect(source).toContain('disabled={!canCreateProject}');
    expect(source).toContain('Brak uprawnienia: projects.create. Poproś administratora.');
  });
});
