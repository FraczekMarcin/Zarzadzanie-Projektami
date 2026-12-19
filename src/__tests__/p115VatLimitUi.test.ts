import { describe, it, expect } from 'vitest';
import type { Company, Project } from '../types/index.js';
import { buildEconomyRows, exportEconomyCsv } from '../utils/economy.js';
import { computeVatLimitSummary } from '../utils/vatLimit.js';
import {
  buildProjectVatLimitInfo,
  buildVatLimitDrafts,
  createSuggestedVatLimitDraft,
  extractProjectFormYear,
  filterVatLimitSummaryRows,
  formatCompanyListVatLimitSummary,
  formatVatLimitPercent,
  getVatLimitStatusBadgeKind,
  getVatLimitStatusLabel,
  hasMatchingExemptCompanyWithLimits,
  shouldShowVisibleProjectsScopeNote,
  sortVatLimitDraftsDesc,
  validateVatLimitDrafts,
} from '../utils/vatLimitUi.js';

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'p-1',
    key: '2026-1_Z',
    companyId: 'c-zw',
    name: 'Projekt ZW',
    description: '',
    priority: 'normal',
    status: 'active',
    startDate: '2026-03-10',
    dueDate: '2026-09-10',
    durationDays: 180,
    progress: 0,
    memberIds: [],
    color: '#1D4ED8',
    ...overrides,
  };
}

describe('Zadanie P115 – pomocnicze funkcje interfejsu limitów VAT', () => {
  it('1. Drafty limitów: budowanie, sortowanie malejące, sugestia kolejnego roku i kwoty oraz walidacja pól', () => {
    const drafts = buildVatLimitDrafts(
      [
        { year: 2024, limitPln: 200000 },
        { year: 2026, limitPln: 240000.5 },
      ],
      'test'
    );
    expect(drafts.map((d) => [d.yearInput, d.limitInput])).toEqual([
      ['2026', '240000.50'],
      ['2024', '200000'],
    ]);

    const emptySuggested = createSuggestedVatLimitDraft([], 2026, 'u1');
    expect(emptySuggested).toEqual({ uid: 'u1', yearInput: '2026', limitInput: '' });

    const nextSuggested = createSuggestedVatLimitDraft(drafts, 2026, 'u2');
    expect(nextSuggested).toEqual({ uid: 'u2', yearInput: '2027', limitInput: '240000.50' });

    const sorted = sortVatLimitDraftsDesc([
      { uid: 'a', yearInput: '2023', limitInput: '100' },
      { uid: 'b', yearInput: '2027', limitInput: '200' },
    ]);
    expect(sorted.map((r) => r.uid)).toEqual(['b', 'a']);

    // Poprawna walidacja z przecinkiem i spacjami grupowania -> sort rosnący dla API
    const ok = validateVatLimitDrafts([
      { uid: 'r2', yearInput: '2027', limitInput: '250 000,75' },
      { uid: 'r1', yearInput: '2026', limitInput: '240000.50' },
    ]);
    expect(ok.valid).toBe(true);
    expect(ok.limits).toEqual([
      { year: 2026, limitPln: 240000.5 },
      { year: 2027, limitPln: 250000.75 },
    ]);

    // Błędy: duplikat roku, >2 miejsca po przecinku, zakres lat
    const invalid = validateVatLimitDrafts([
      { uid: 'd1', yearInput: '2026', limitInput: '200000' },
      { uid: 'd2', yearInput: '2026', limitInput: '100.123' },
      { uid: 'd3', yearInput: '1995', limitInput: '0' },
    ]);
    expect(invalid.valid).toBe(false);
    expect(invalid.rowErrors.d1?.yearError).toContain('2026');
    expect(invalid.rowErrors.d2?.yearError).toContain('2026');
    expect(invalid.rowErrors.d2?.limitError).toContain('2 miejsca');
    expect(invalid.rowErrors.d3?.yearError).toContain('2000–2100');
    expect(invalid.rowErrors.d3?.limitError).toContain('większa od 0');
  });

  it('2. Podsumowanie w liście firm, rok formularza, widoczność użytkownika i projekcja limitu w formularzu projektu', () => {
    const companyZw: Company = {
      id: 'c-zw',
      name: 'Pracownia ZW',
      letter: 'Z',
      isActive: true,
      vatPayer: false,
      vatExemptionLimits: [{ year: 2026, limitPln: 200000 }],
    };
    const companyVat: Company = {
      ...companyZw,
      id: 'c-vat',
      vatPayer: true,
    };

    const existingProjects = [
      makeProject({ id: 'p-1', companyId: 'c-zw', projectValue: 50000, projectValueGross: 50000 }),
      makeProject({ id: 'p-2', companyId: 'c-zw', projectValue: 30000, projectValueGross: 30000 }),
    ];

    const globalLimits = [{ year: 2026, limitPln: 200000 }];

    expect(formatCompanyListVatLimitSummary(existingProjects, companyZw, 2026, globalLimits)).toBe(
      'Limit 2026: 200 000,00 zł, wykorzystano 40%'
    );
    expect(formatCompanyListVatLimitSummary(existingProjects, companyZw, 2025, globalLimits)).toBe(
      'Limit 2025: Brak limitu'
    );
    expect(formatCompanyListVatLimitSummary(existingProjects, companyVat, 2026, globalLimits)).toBeNull();

    expect(extractProjectFormYear('2027-01-15', 2026)).toBe(2027);
    expect(extractProjectFormYear('', 2026)).toBe(2026);

    expect(shouldShowVisibleProjectsScopeNote({ id: 'u1', role: 'admin' })).toBe(false);
    expect(shouldShowVisibleProjectsScopeNote({ id: 'u2', role: 'project_manager' })).toBe(false);
    expect(shouldShowVisibleProjectsScopeNote({ id: 'u3', role: 'developer' })).toBe(true);

    // Nowy projekt 160 000 zł przy wykorzystaniu 80 000 zł -> przekroczenie o 40 000 zł
    const infoExceed = buildProjectVatLimitInfo({
      projects: existingProjects,
      company: companyZw,
      startDate: '2026-05-01',
      fallbackYear: 2026,
      projectValueNet: 160000,
      globalLimits,
    });
    expect(infoExceed?.hasLimit).toBe(true);
    expect(infoExceed?.mainMessage).toBe(
      'Limit przychodu 2026: 200 000,00 zł, wykorzystano 80 000,00 zł, pozostało 120 000,00 zł'
    );
    expect(infoExceed?.projectedMessage).toContain('pozostało -40 000,00 zł');
    expect(infoExceed?.warningMessage).toBe('Przekroczenie limitu o 40 000,00 zł');
    expect(infoExceed?.willExceed).toBe(true);

    // Edycja p-2 (30 000 -> 100 000) z excludeProjectId: 50 000 + 100 000 = 150 000 <= 200 000 (brak ostrzeżenia)
    const infoEdit = buildProjectVatLimitInfo({
      projects: existingProjects,
      company: companyZw,
      startDate: '2026-05-01',
      fallbackYear: 2026,
      projectValueNet: 100000,
      excludeProjectId: 'p-2',
      globalLimits,
    });
    expect(infoEdit?.willExceed).toBe(false);
    expect(infoEdit?.warningMessage).toBeNull();
    expect(infoEdit?.projectedMessage).toBe('Po doliczeniu projektu: pozostało 50 000,00 zł (75% limitu)');

    // Brak limitu na rok 2025
    const infoNoLimit = buildProjectVatLimitInfo({
      projects: existingProjects,
      company: companyZw,
      startDate: '2025-05-01',
      fallbackYear: 2026,
      projectValueNet: 10000,
      globalLimits,
    });
    expect(infoNoLimit?.hasLimit).toBe(false);
    expect(infoNoLimit?.mainMessage).toBe(
      'Brak zdefiniowanego limitu na 2025 – ustaw w Ustawienia → Firmy'
    );

    // Płatnik VAT -> null
    expect(
      buildProjectVatLimitInfo({
        projects: existingProjects,
        company: companyVat,
        startDate: '2026-05-01',
        fallbackYear: 2026,
        projectValueNet: 10000,
        globalLimits,
      })
    ).toBeNull();
  });

  it('3. Statusy, filtry tabeli limitów i eksport do CSV z sanitizeCsvFormula', () => {
    expect(formatVatLimitPercent(85.44)).toBe('85,4%');
    expect(getVatLimitStatusBadgeKind({ limitPln: 200000, percent: 80, exceeded: false })).toBe('ok');
    expect(getVatLimitStatusBadgeKind({ limitPln: 200000, percent: 80.1, exceeded: false })).toBe('warning');
    expect(getVatLimitStatusLabel({ limitPln: 200000, percent: 85, exceeded: false })).toBe('Powyżej 80%');
    expect(getVatLimitStatusLabel({ limitPln: 200000, percent: 105, exceeded: true })).toBe('Przekroczony');
    expect(getVatLimitStatusLabel({ limitPln: null, percent: null, exceeded: false })).toBe('Brak limitu');

    const formulaCompany: Company = {
      id: 'c-eq',
      name: '=SUM(A1)',
      letter: 'A',
      isActive: true,
      vatPayer: false,
      vatExemptionLimits: [{ year: 2026, limitPln: 200000 }],
    };
    const otherExemptNoLimits: Company = {
      id: 'c-nolim',
      name: 'Bez Limitu',
      letter: 'B',
      isActive: true,
      vatPayer: false,
    };

    const globalLimits = [{ year: 2026, limitPln: 200000 }];
    expect(hasMatchingExemptCompanyWithLimits([formulaCompany, otherExemptNoLimits], 'all', globalLimits)).toBe(true);
    expect(hasMatchingExemptCompanyWithLimits([formulaCompany, otherExemptNoLimits], 'c-nolim', globalLimits)).toBe(true);
    expect(hasMatchingExemptCompanyWithLimits([formulaCompany, otherExemptNoLimits], 'all', [])).toBe(false);
    expect(hasMatchingExemptCompanyWithLimits([formulaCompany, otherExemptNoLimits], 'none', globalLimits)).toBe(false);

    const projects = [
      makeProject({
        id: 'p-eq',
        companyId: 'c-eq',
        key: '2026-1_A',
        projectValue: 170000,
        projectValueGross: 170000,
      }),
      makeProject({
        id: 'p-nl',
        companyId: 'c-nolim',
        key: '2025-1_B',
        startDate: '2025-05-01',
        projectValue: 10000,
        projectValueGross: 10000,
      }),
    ];

    const summary = computeVatLimitSummary(projects, [formulaCompany, otherExemptNoLimits], globalLimits);
    expect(filterVatLimitSummaryRows(summary, 'all', 2026)).toHaveLength(2);
    expect(filterVatLimitSummaryRows(summary, 'c-eq', 'all')).toHaveLength(1);

    const economyRows = buildEconomyRows(projects, [formulaCompany, otherExemptNoLimits], {
      id: 'adm',
      role: 'admin',
    });
    const csv = exportEconomyCsv(
      economyRows,
      'net',
      null,
      null,
      [formulaCompany, otherExemptNoLimits],
      summary
    );

    expect(csv).toContain('Wykorzystanie limitu przychodu');
    expect(csv).toContain('A - =SUM(A1)');
    // Nazwa firmy zaczynająca się od 'A - =SUM(A1)' nie ma '=' na początku, ale sprawdźmy także przypadek firmy z pustą literą/prefiksem '=':
    const csvSanitized = exportEconomyCsv(economyRows, 'net', null, null, null, [
      {
        ...summary[0],
        companyLetter: '',
        companyName: '=HYPERLINK("http://evil")',
      },
    ]);
    expect(csvSanitized).toContain("'=HYPERLINK(");
    expect(csv).toContain('Powyżej 80%');
  });
});
