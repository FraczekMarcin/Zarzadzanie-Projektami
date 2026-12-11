import { describe, expect, it } from 'vitest';
import type { Company, Project, TrashEntry, User } from '../types';
import {
  MAX_HEADER_PROJECT_SEARCH_RESULTS,
  selectHeaderProjectSearchResults,
  shouldFocusSearchOnSlashKey,
} from '../utils/headerProjectSearch';

const COMPANIES: Company[] = [
  { id: 'c-a', name: 'Alfa Pracownia', letter: 'A', color: '#1D4ED8', isActive: true, vatPayer: true },
  { id: 'c-b', name: 'Beta Studio', letter: 'B', color: '#047857', isActive: true, vatPayer: true },
];

const ADMIN_USER: User = {
  id: 'usr-admin',
  name: 'Anna Admin',
  email: 'admin@example.pl',
  role: 'admin',
  department: 'Zarząd',
  initials: 'AA',
};

const DEV_USER: User = {
  id: 'usr-dev',
  name: 'Jan Projektant',
  email: 'dev@example.pl',
  role: 'developer',
  department: 'Architektura',
  initials: 'JP',
};

function makeProject(overrides: Partial<Project> & { id: string; key: string; name: string }): Project {
  return {
    companyId: 'c-a',
    description: '',
    priority: 'normal',
    status: 'active',
    startDate: '2026-01-01',
    dueDate: '2026-12-31',
    durationDays: 120,
    progress: 0,
    memberIds: ['usr-admin'],
    color: '#0284c7',
    ...overrides,
  };
}

describe('headerProjectSearch — czysta funkcja wyboru projektów do wyszukiwarki w nagłówku', () => {
  it('ogranicza liczbę wyników maksymalnie do 8 projektów (limit 8)', () => {
    const twelveProjects: Project[] = Array.from({ length: 12 }, (_, idx) =>
      makeProject({
        id: `p-${idx + 1}`,
        key: `2026-${idx + 1}_A`,
        name: `Projekt Biurowy ${idx + 1}`,
        memberIds: ['usr-admin', 'usr-dev'],
      })
    );

    const results = selectHeaderProjectSearchResults(twelveProjects, 'Projekt', DEV_USER, {
      companies: COMPANIES,
    });

    expect(MAX_HEADER_PROJECT_SEARCH_RESULTS).toBe(8);
    expect(results).toHaveLength(8);
    expect(results.map((r) => r.project.id)).toEqual([
      'p-1',
      'p-2',
      'p-3',
      'p-4',
      'p-5',
      'p-6',
      'p-7',
      'p-8',
    ]);
  });

  it('przestrzega uprawnień dostępu do projektów (canAccessProject)', () => {
    const projects: Project[] = [
      makeProject({
        id: 'p-member',
        key: '2026-1_A',
        name: 'Hala Sportowa',
        shortName: 'HS-1',
        ownerId: 'usr-admin',
        memberIds: ['usr-admin', 'usr-dev'],
      }),
      makeProject({
        id: 'p-owner',
        key: '2026-2_A',
        name: 'Hala Widowiskowa',
        ownerId: 'usr-dev',
        memberIds: ['usr-admin'],
      }),
      makeProject({
        id: 'p-secret',
        key: '2026-3_B',
        companyId: 'c-b',
        name: 'Hala Tajna',
        ownerId: 'usr-admin',
        memberIds: ['usr-admin'],
      }),
    ];

    const devResults = selectHeaderProjectSearchResults(projects, 'Hala', DEV_USER, {
      companies: COMPANIES,
    });
    expect(devResults.map((r) => r.project.id)).toEqual(['p-member', 'p-owner']);

    const adminResults = selectHeaderProjectSearchResults(projects, 'Hala', ADMIN_USER, {
      companies: COMPANIES,
    });
    expect(adminResults.map((r) => r.project.id)).toEqual(['p-member', 'p-owner', 'p-secret']);
    expect(selectHeaderProjectSearchResults(projects, 'Hala', null)).toEqual([]);
  });

  it('wyklucza projekty przeniesione do kosza (trashedProjectIds, trash i flagi usunięcia)', () => {
    const flaggedDeletedProject = {
      ...makeProject({
        id: 'p-deleted-flag',
        key: '2026-4_A',
        name: 'Centrum Z Flagą',
        memberIds: ['usr-admin'],
      }),
      isDeleted: true,
    };
    const projects: Array<Project & { isDeleted?: boolean; deletedAt?: string }> = [
      makeProject({
        id: 'p-active',
        key: '2026-1_A',
        name: 'Centrum Handlowe Północ',
        memberIds: ['usr-admin'],
      }),
      makeProject({
        id: 'p-trash-id',
        key: '2026-2_A',
        name: 'Centrum Usunięte ID',
        memberIds: ['usr-admin'],
      }),
      makeProject({
        id: 'p-trash-entry',
        key: '2026-3_A',
        name: 'Centrum w Koszu',
        memberIds: ['usr-admin'],
      }),
      flaggedDeletedProject,
    ];

    const trashEntries: TrashEntry[] = [
      {
        id: 'tr-1',
        type: 'project',
        deletedAt: '2026-05-01T10:00:00Z',
        deletedBy: 'usr-admin',
        deletedByName: 'Anna Admin',
        expiresAt: '2026-05-31T10:00:00Z',
        projectId: 'p-trash-entry',
        title: 'Centrum w Koszu',
        code: '2026-3_A',
        payload: {
          project: projects[2],
          tasks: [],
          comments: [],
        },
      },
    ];

    const results = selectHeaderProjectSearchResults(projects, 'Centrum', ADMIN_USER, {
      companies: COMPANIES,
      trashedProjectIds: ['p-trash-id'],
      trash: trashEntries,
    });

    expect(results.map((r) => r.project.id)).toEqual(['p-active']);
  });

  it('oznacza projekty zarchiwizowane flagą isArchived i dołącza dane firmy', () => {
    const projects: Project[] = [
      makeProject({
        id: 'p-live',
        key: '2026-1_A',
        companyId: 'c-a',
        name: 'Szpital Miejski — Etap 1',
        shortName: 'Szpital E1',
        isArchived: false,
      }),
      makeProject({
        id: 'p-arch',
        key: '2025-9_B',
        companyId: 'c-b',
        name: 'Szpital Miejski — Archiwum',
        shortName: 'Szpital E0',
        isArchived: true,
      }),
    ];

    // Wyszukiwanie po nazwie, nazwie skróconej oraz kodzie (bez clientName)
    const byShortName = selectHeaderProjectSearchResults(projects, 'E0', ADMIN_USER, {
      companies: COMPANIES,
    });
    expect(byShortName).toHaveLength(1);
    expect(byShortName[0].project.id).toBe('p-arch');
    expect(byShortName[0].isArchived).toBe(true);
    expect(byShortName[0].displayName).toBe('Szpital E0');
    expect(byShortName[0].code).toBe('2025-9_B');
    expect(byShortName[0].companyLetter).toBe('B');
    expect(byShortName[0].companyColor).toBe('#047857');

    const byCode = selectHeaderProjectSearchResults(projects, '2026-1_A', ADMIN_USER, {
      companies: COMPANIES,
    });
    expect(byCode).toHaveLength(1);
    expect(byCode[0].isArchived).toBe(false);
    expect(byCode[0].companyLetter).toBe('A');
  });

  it('nie dopasowuje nazwy klienta (tylko nazwa, nazwa skrócona i kod)', () => {
    const projects: Project[] = [
      makeProject({
        id: 'p-1',
        key: '2026-1_A',
        name: 'Budynek Mieszkalny',
        clientName: 'Tajny Klient XYZ',
      }),
    ];

    const results = selectHeaderProjectSearchResults(projects, 'Tajny Klient', ADMIN_USER);
    expect(results).toEqual([]);
  });

  it('poprawnie rozpoznaje kiedy skrót "/" może ustawić fokus w polu wyszukiwania', () => {
    expect(shouldFocusSearchOnSlashKey({ key: '/', target: { tagName: 'BODY' } })).toBe(true);
    expect(shouldFocusSearchOnSlashKey({ key: '/', target: { tagName: 'BUTTON' } })).toBe(true);
    expect(shouldFocusSearchOnSlashKey({ key: '/', target: { tagName: 'INPUT' } })).toBe(false);
    expect(shouldFocusSearchOnSlashKey({ key: '/', target: { tagName: 'TEXTAREA' } })).toBe(false);
    expect(shouldFocusSearchOnSlashKey({ key: '/', target: { tagName: 'SELECT' } })).toBe(false);
    expect(
      shouldFocusSearchOnSlashKey({ key: '/', target: { tagName: 'DIV', isContentEditable: true } })
    ).toBe(false);
    expect(
      shouldFocusSearchOnSlashKey(
        { key: '/', target: { tagName: 'BODY' } },
        { openDialogCount: 1 }
      )
    ).toBe(false);
    expect(
      shouldFocusSearchOnSlashKey({ key: '/', ctrlKey: true, target: { tagName: 'BODY' } })
    ).toBe(false);
  });
});
