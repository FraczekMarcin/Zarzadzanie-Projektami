import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProjectSearchCombobox } from '../components/projects/ProjectSearchCombobox';
import type { Company, Contractor, Project, Tender, User } from '../types';
import {
  buildContractorSummaryList,
  createDefaultContractorReminders,
} from '../utils/contractors';
import { buildEconomyRows, filterEconomyRows } from '../utils/economy';
import {
  buildWorkspaceFilterEmptyMessage,
  doesProjectMatchCompanyFilter,
  formatSelectedProjectLabel,
  reconcileProjectAndCompanySelection,
  resolveCompanyFilterChange,
  shouldSelectComboboxOptionOnTab,
} from '../utils/projectFilters';
import { filterTenders } from '../utils/tenders';
import { buildTenderQueryParams, INITIAL_TENDER_FILTERS } from '../utils/tenderUi';

const ADMIN_USER: User = {
  id: 'u-admin',
  name: 'Anna Nowak',
  email: 'anna@example.pl',
  initials: 'AN',
  role: 'admin',
  department: 'Zarząd',
  isApproved: true,
};

const COMP_A: Company = {
  id: 'cmp-a',
  name: 'Alfa Projekt',
  letter: 'A',
  isActive: true,
  vatPayer: true,
};

const COMP_B: Company = {
  id: 'cmp-b',
  name: 'Beta Inżynieria',
  letter: 'B',
  isActive: true,
  vatPayer: true,
};

const COMP_INACTIVE: Company = {
  id: 'cmp-old',
  name: 'Stara Firma',
  letter: 'S',
  isActive: false,
  vatPayer: true,
};

const makeProject = (overrides: Partial<Project> & { id: string; key: string; name: string }): Project => ({
  description: '',
  status: 'active',
  priority: 'normal',
  startDate: '2026-01-10',
  dueDate: '2026-06-30',
  durationDays: 120,
  progress: 0,
  memberIds: [ADMIN_USER.id],
  color: '#0284c7',
  ...overrides,
});

const PROJ_A = makeProject({
  id: 'p-alpha',
  key: '2026/001',
  name: 'Budowa drogi gminnej w Łodzi',
  shortName: 'Droga Łódź',
  companyId: COMP_A.id,
});

const PROJ_B = makeProject({
  id: 'p-beta',
  key: '2026/002',
  name: 'Projekt sieci wodociągowej',
  companyId: COMP_B.id,
});

const PROJ_NONE = makeProject({
  id: 'p-none',
  key: '2026/003',
  name: 'Projekt bez firmy',
});

describe('P176: TAB w wyszukiwarce projektu', () => {
  it('wybiera opcję tylko przy otwartej liście, niepustej frazie, wynikach i bez Shift', () => {
    expect(
      shouldSelectComboboxOptionOnTab({
        isOpen: true,
        shiftKey: false,
        query: 'Alfa',
        optionsCount: 2,
      })
    ).toBe(true);

    // Shift+Tab niczego nie wybiera
    expect(
      shouldSelectComboboxOptionOnTab({
        isOpen: true,
        shiftKey: true,
        query: 'Alfa',
        optionsCount: 2,
      })
    ).toBe(false);

    // Puste pole niczego nie wybiera
    expect(
      shouldSelectComboboxOptionOnTab({
        isOpen: true,
        shiftKey: false,
        query: '   ',
        optionsCount: 2,
      })
    ).toBe(false);

    // Brak wyników niczego nie wybiera
    expect(
      shouldSelectComboboxOptionOnTab({
        isOpen: true,
        shiftKey: false,
        query: 'nieistniejacy',
        optionsCount: 0,
      })
    ).toBe(false);

    // Zamknięta lista niczego nie wybiera
    expect(
      shouldSelectComboboxOptionOnTab({
        isOpen: false,
        shiftKey: false,
        query: 'Alfa',
        optionsCount: 2,
      })
    ).toBe(false);
  });

  it('formatuje etykietę wybranego projektu jako „[numer] nazwa”', () => {
    expect(formatSelectedProjectLabel(PROJ_A)).toBe('[2026/001] Droga Łódź');
    expect(formatSelectedProjectLabel(PROJ_B)).toBe('[2026/002] Projekt sieci wodociągowej');
  });

  it('pokazuje etykietę wybranego projektu i przycisk X nawet przy pustym searchQuery', () => {
    const html = renderToStaticMarkup(
      React.createElement(ProjectSearchCombobox, {
        projects: [PROJ_A, PROJ_B],
        companies: [COMP_A, COMP_B],
        projectStatuses: [],
        companyFilter: 'all',
        selectedProjectId: PROJ_A.id,
        value: '',
        onChange: () => {},
        onSelectProject: () => {},
        currentUser: ADMIN_USER,
      })
    );

    expect(html).toContain('value="[2026/001] Droga Łódź"');
    expect(html).toContain('data-testid="workspace-project-search-clear"');
  });
});

describe('P176: reguły spójności i czyszczenia firmy oraz projektu', () => {
  it('dopasowuje projekt do filtra firmy (all / none / id)', () => {
    expect(doesProjectMatchCompanyFilter(PROJ_A, 'all')).toBe(true);
    expect(doesProjectMatchCompanyFilter(PROJ_A, COMP_A.id)).toBe(true);
    expect(doesProjectMatchCompanyFilter(PROJ_A, COMP_B.id)).toBe(false);
    expect(doesProjectMatchCompanyFilter(PROJ_A, 'none')).toBe(false);
    expect(doesProjectMatchCompanyFilter(PROJ_NONE, 'none')).toBe(true);
  });

  it('„Wszystkie” czyści firmę i projekt; obca firma czyści projekt; zgodna firma zachowuje projekt', () => {
    // „Wszystkie” czyści firmę i projekt
    expect(resolveCompanyFilterChange('all', PROJ_A.id, [PROJ_A, PROJ_B, PROJ_NONE])).toEqual({
      companyFilter: 'all',
      selectedProjectId: null,
    });

    // Wybór tej samej firmy zachowuje projekt
    expect(resolveCompanyFilterChange(COMP_A.id, PROJ_A.id, [PROJ_A, PROJ_B, PROJ_NONE])).toEqual({
      companyFilter: COMP_A.id,
      selectedProjectId: PROJ_A.id,
    });

    // Wybór innej firmy czyści projekt
    expect(resolveCompanyFilterChange(COMP_B.id, PROJ_A.id, [PROJ_A, PROJ_B, PROJ_NONE])).toEqual({
      companyFilter: COMP_B.id,
      selectedProjectId: null,
    });

    // „Bez firmy” czyści projekt przypisany do firmy i zachowuje projekt bez firmy
    expect(resolveCompanyFilterChange('none', PROJ_A.id, [PROJ_A, PROJ_B, PROJ_NONE])).toEqual({
      companyFilter: 'none',
      selectedProjectId: null,
    });
    expect(resolveCompanyFilterChange('none', PROJ_NONE.id, [PROJ_A, PROJ_B, PROJ_NONE])).toEqual({
      companyFilter: 'none',
      selectedProjectId: PROJ_NONE.id,
    });
  });

  it('automatycznie czyści usunięty lub nieaktywny projekt albo firmę', () => {
    expect(
      reconcileProjectAndCompanySelection('p-deleted', 'all', [PROJ_A], [COMP_A, COMP_B])
    ).toEqual({
      selectedProjectId: null,
      companyFilter: 'all',
      changed: true,
    });

    expect(
      reconcileProjectAndCompanySelection(PROJ_A.id, COMP_INACTIVE.id, [PROJ_A], [COMP_A, COMP_INACTIVE])
    ).toEqual({
      selectedProjectId: PROJ_A.id,
      companyFilter: 'all',
      changed: true,
    });

    expect(
      reconcileProjectAndCompanySelection(PROJ_A.id, COMP_A.id, [PROJ_A], [COMP_A, COMP_B])
    ).toEqual({
      selectedProjectId: PROJ_A.id,
      companyFilter: COMP_A.id,
      changed: false,
    });

    expect(
      reconcileProjectAndCompanySelection(PROJ_A.id, COMP_B.id, [PROJ_A], [COMP_A, COMP_B])
    ).toEqual({
      selectedProjectId: null,
      companyFilter: COMP_B.id,
      changed: true,
    });
  });

  it('buduje komunikat pustego widoku z nazwą projektu lub firmy', () => {
    expect(
      buildWorkspaceFilterEmptyMessage({
        subject: 'zadań',
        selectedProject: PROJ_A,
        companyFilter: 'all',
        companies: [COMP_A, COMP_B],
      })
    ).toContain('[2026/001] Droga Łódź');

    expect(
      buildWorkspaceFilterEmptyMessage({
        subject: 'przetargów',
        companyFilter: COMP_B.id,
        companies: [COMP_A, COMP_B],
      })
    ).toContain('Beta Inżynieria');

    expect(
      buildWorkspaceFilterEmptyMessage({
        subject: 'płatności',
        companyFilter: 'none',
        companies: [COMP_A, COMP_B],
      })
    ).toContain('Bez firmy');

    expect(
      buildWorkspaceFilterEmptyMessage({
        subject: 'zadań',
        companyFilter: 'all',
        companies: [COMP_A, COMP_B],
      })
    ).toBeNull();
  });
});

describe('P176: filtrowanie widoków Ekonomia, Przetargi, Kontrahenci', () => {
  it('filterEconomyRows zawęża wyniki do wybranego projektu', () => {
    const rows = buildEconomyRows(
      [PROJ_A, PROJ_B],
      [COMP_A, COMP_B],
      ADMIN_USER,
      '2026-05-01'
    );
    const filtered = filterEconomyRows(rows, {
      companyFilter: 'all',
      projectId: PROJ_B.id,
      year: 'all',
      status: 'all',
      showArchived: false,
      search: '',
    });
    expect(filtered.map((r) => r.project.id)).toEqual([PROJ_B.id]);
  });

  it('filterTenders i buildTenderQueryParams obsługują filtr firmy', () => {
    const tenders: Tender[] = [
      {
        id: 't-1',
        name: 'Przetarg A',
        contractingAuthority: 'Gmina A',
        resolutionDate: '2026-04-01',
        status: 'resolved',
        companyId: COMP_A.id,
        priceBasis: 'net',
        bidders: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        createdBy: ADMIN_USER.id,
        revision: 1,
      },
      {
        id: 't-2',
        name: 'Przetarg bez firmy',
        contractingAuthority: 'Gmina B',
        resolutionDate: '2026-04-02',
        status: 'announced',
        priceBasis: 'net',
        bidders: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        createdBy: ADMIN_USER.id,
        revision: 1,
      },
    ];

    expect(filterTenders(tenders, { companyId: COMP_A.id }).map((t) => t.id)).toEqual(['t-1']);
    expect(filterTenders(tenders, { companyId: 'none' }).map((t) => t.id)).toEqual(['t-2']);

    const paramsWithCompany = buildTenderQueryParams(
      { ...INITIAL_TENDER_FILTERS, companyId: COMP_A.id },
      'resolutionDate',
      'desc',
      1,
      25
    );
    expect(paramsWithCompany.get('companyId')).toBe(COMP_A.id);

    const paramsAll = buildTenderQueryParams(
      { ...INITIAL_TENDER_FILTERS, companyId: 'all' },
      'resolutionDate',
      'desc',
      1,
      25
    );
    expect(paramsAll.has('companyId')).toBe(false);
  });

  it('buildContractorSummaryList wylicza projectIds, companyIds i hasUnassignedCompanyOrder', () => {
    const contractor: Contractor = {
      id: 'ctr-1',
      name: 'Geodeta Test',
      categoryIds: ['cat-geo'],
      isActive: true,
      reminders: createDefaultContractorReminders(),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const projWithCost: Project = {
      ...PROJ_A,
      costs: [
        {
          id: 'cost-1',
          projectId: PROJ_A.id,
          title: 'Pomiar',
          category: 'mapa',
          amountNet: 1000,
          amountGross: 1230,
          vatRate: 23,
          date: '2026-04-01',
          status: 'planned',
          contractorId: contractor.id,
        },
      ],
    };
    const projNoneWithCost: Project = {
      ...PROJ_NONE,
      costs: [
        {
          id: 'cost-2',
          projectId: PROJ_NONE.id,
          title: 'Operat',
          category: 'geologia',
          amountNet: 500,
          amountGross: 615,
          vatRate: 23,
          date: '2026-04-02',
          status: 'planned',
          contractorId: contractor.id,
        },
      ],
    };

    const summary = buildContractorSummaryList(
      { contractors: [contractor], projects: [projWithCost, projNoneWithCost] },
      ADMIN_USER,
      undefined,
      '2026-05-01'
    );
    expect(summary).toHaveLength(1);
    expect(summary[0].projectIds).toEqual([PROJ_A.id, PROJ_NONE.id]);
    expect(summary[0].companyIds).toEqual([COMP_A.id]);
    expect(summary[0].hasUnassignedCompanyOrder).toBe(true);
  });
});
