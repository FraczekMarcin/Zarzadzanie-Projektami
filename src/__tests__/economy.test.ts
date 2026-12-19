import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';
import { createApp, CreateAppOptions } from '../../server.js';
import type { Company, Project, Task, User } from '../types/index.js';
import { canEditFinance, canViewFinance, filterProjectForUser } from '../utils/access.js';
import { parseDeepLink, buildUrlWithoutDeepLinkParams } from '../utils/deepLink.js';
import { computeProjectFinance } from '../utils/finance.js';
import {
  EconomySortField,
  buildEconomyRows,
  buildPaymentTaskPayload,
  computeEconomyTotals,
  computeEconomyTotalsByCompany,
  computeEconomyTypeAggregations,
  computeEconomyTypeByCompanyMatrix,
  computeMarginPercent,
  exportEconomyCsv,
  extractProjectYear,
  filterEconomyRows,
  formatMarginPercent,
  getCompanyMargin,
  getProjectPaymentCandidates,
  getRowMargin,
  getTotalsMargin,
  getUpcomingUnscheduledPayments,
  sanitizeCsvFormula,
  schedulePaymentItemOnServer,
  sortEconomyRows,
} from '../utils/economy.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

interface TestServerContext {
  baseUrl: string;
  dataDir: string;
  close: () => Promise<void>;
}

function extractSessionCookie(res: Response): string {
  const anyHeaders = res.headers as any;
  const setCookies: string[] =
    typeof anyHeaders.getSetCookie === 'function'
      ? anyHeaders.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie') as string]
        : [];
  for (const raw of setCookies) {
    if (/(?:__Host-zp_session|zp_session)=([^;]+)/.test(raw)) {
      return raw.split(';')[0];
    }
  }
  return '';
}

async function startTestServer(overrides: Partial<CreateAppOptions> = {}): Promise<TestServerContext> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-economy-test-'));
  const instance = await createApp({
    dataDir,
    appSecret: TEST_APP_SECRET,
    port: 0,
    isProduction: true,
    allowSelfRegistration: true,
    setupToken: '',
    ...overrides,
  });

  const httpServer = http.createServer(instance.app);
  await new Promise<void>((resolve) => {
    httpServer.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = httpServer.address();
  if (!addr || typeof addr === 'string') {
    await instance.close();
    throw new Error('Nie udało się odczytać portu serwera testowego');
  }

  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    dataDir,
    close: async () => {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await instance.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

async function setupAdmin(baseUrl: string) {
  const res = await fetch(`${baseUrl}/api/auth/setup-admin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Admin Ekonomia',
      email: 'admin.ekonomia@pracownia.pl',
      password: 'Katedra-Finanse-2026!',
    }),
  });
  expect(res.status).toBe(200);
  const data = await res.json();
  return { user: data.user as User, cookie: extractSessionCookie(res) };
}

const ADMIN_USER: User = {
  id: 'usr-admin',
  name: 'Admin',
  email: 'admin@pracownia.pl',
  department: 'Zarząd',
  role: 'admin',
  initials: 'AD',
};
const PM_USER: User = {
  id: 'usr-pm',
  name: 'Kierownik',
  email: 'pm@pracownia.pl',
  department: 'Architektura',
  role: 'project_manager',
  initials: 'KI',
};
const DEV_USER: User = {
  id: 'usr-dev',
  name: 'Projektant',
  email: 'dev@pracownia.pl',
  department: 'Konstrukcja',
  role: 'developer',
  initials: 'PR',
};
const VIEWER_USER: User = {
  id: 'usr-view',
  name: 'Podgląd',
  email: 'viewer@pracownia.pl',
  department: 'Gość',
  role: 'viewer',
  initials: 'PO',
};

const COMPANIES: Company[] = [
  { id: 'cmp-a', name: 'Alfa Studio', letter: 'A', isActive: true, vatPayer: true },
  { id: 'cmp-b', name: 'Beta Projekt', letter: 'B', isActive: true, vatPayer: true },
];

const SAMPLE_PROJECTS: Project[] = [
  {
    id: 'prj-1',
    key: '2026-1_A',
    name: 'Biurowiec Alfa',
    companyId: 'cmp-a',
    ownerId: 'usr-dev',
    memberIds: ['usr-dev'],
    clientName: 'Inwestor Alfa Sp. z o.o.',
    description: '',
    priority: 'normal',
    status: 'active',
    startDate: '2026-01-10',
    dueDate: '2026-12-31',
    durationDays: 355,
    progress: 30,
    color: '#0284c7',
    projectValue: 10000,
    projectVatRate: 23,
    isBaseContractPaid: false,
    costs: [
      {
        id: 'cost-1',
        projectId: 'prj-1',
        title: 'Mapa MDCP',
        amountNet: 2000,
        amountGross: 2460,
        category: 'mapa',
        date: '2026-04-01',
        status: 'planned',
        isPaid: false,
        dueDate: '2026-05-15',
      },
    ],
    paymentTranches: [
      {
        id: 'tr-1',
        title: 'Transza 1',
        amountNet: 4000,
        amountGross: 4920,
        dueDate: '2026-06-01',
        isPaid: false,
      },
    ],
    quotations: [],
  },
  {
    id: 'prj-2',
    key: '2025-4_B',
    name: 'Hala Beta',
    companyId: 'cmp-b',
    ownerId: 'usr-pm',
    memberIds: ['usr-pm'],
    clientName: 'Beta Logistic',
    description: '',
    priority: 'normal',
    status: 'completed',
    startDate: '2025-03-01',
    dueDate: '2025-11-30',
    durationDays: 274,
    progress: 100,
    color: '#10b981',
    isArchived: true,
    projectValue: 5000,
    projectVatRate: 23,
    isBaseContractPaid: true,
    costs: [
      {
        id: 'cost-2',
        projectId: 'prj-2',
        title: 'Ekspertyza',
        amountNet: 6500,
        amountGross: 7995,
        category: 'inne',
        date: '2025-07-01',
        status: 'paid',
        isPaid: true,
        dueDate: '2025-08-01',
      },
    ],
    quotations: [],
  },
  {
    id: 'prj-3',
    key: 'PRO-NO-CMP',
    name: 'Projekt bez firmy',
    ownerId: 'usr-pm',
    memberIds: [],
    clientName: 'Klient Indywidualny',
    description: '',
    priority: 'normal',
    status: 'planning',
    startDate: '2026-02-15',
    dueDate: '2026-09-01',
    durationDays: 198,
    progress: 10,
    color: '#6366f1',
    projectValue: 3000,
    projectVatRate: 23,
    costs: [],
    quotations: [],
  },
];

describe('Ekonomia — testy jednostkowe', () => {
  it('uprawnienia canViewFinance vs canEditFinance oraz filtrowanie API projektu', () => {
    const ownedByDev = SAMPLE_PROJECTS[0];
    const notOwnedByDev = SAMPLE_PROJECTS[1];

    expect(canViewFinance(ADMIN_USER, notOwnedByDev)).toBe(true);
    expect(canViewFinance(PM_USER, notOwnedByDev)).toBe(true);
    expect(canViewFinance(DEV_USER, ownedByDev)).toBe(true);
    expect(canViewFinance(DEV_USER, notOwnedByDev)).toBe(false);
    expect(canViewFinance(VIEWER_USER, ownedByDev)).toBe(false);

    expect(canEditFinance(DEV_USER, ownedByDev)).toBe(true);
    expect(canEditFinance(DEV_USER, notOwnedByDev)).toBe(false);
    expect(canEditFinance(PM_USER, ownedByDev)).toBe(false);
    expect(canEditFinance(PM_USER, notOwnedByDev)).toBe(true);
    expect(canEditFinance(ADMIN_USER, ownedByDev)).toBe(true);

    const filteredForOwnerDev = filterProjectForUser(ownedByDev, DEV_USER);
    expect(filteredForOwnerDev.projectValue).toBe(10000);
    expect(filteredForOwnerDev.costs).toHaveLength(1);

    const filteredForOtherDev = filterProjectForUser(notOwnedByDev, DEV_USER);
    expect(filteredForOtherDev.projectValue).toBeUndefined();
    expect(filteredForOtherDev.costs).toBeUndefined();
  });

  it('obsługuje deep link ?view=economy oraz czyszczenie parametrów URL', () => {
    expect(parseDeepLink('?view=economy')).toEqual({ type: 'view', id: 'economy' });
    expect(parseDeepLink('?task=t-1&view=economy')).toEqual({ type: 'task', id: 't-1' });
    expect(buildUrlWithoutDeepLinkParams('https://example.pl/app/?view=economy&foo=1')).toBe('/app/?foo=1');
  });

  it('wyciąga rok z numeru RRRR-X_L lub z startDate', () => {
    expect(extractProjectYear({ key: '2026-1_A', startDate: '2024-01-01' })).toBe(2026);
    expect(extractProjectYear({ key: 'PRO-1', startDate: '2025-07-12' })).toBe(2025);
    expect(extractProjectYear({ key: 'PRO-1', startDate: '' })).toBeNull();
  });

  it('filtruje według firm (Wszystkie, firma, Bez firmy), roku, archiwum i wyszukiwania oraz wylicza sumy netto/brutto', () => {
    const allRows = buildEconomyRows(SAMPLE_PROJECTS, COMPANIES, ADMIN_USER, '2026-05-01');
    expect(allRows).toHaveLength(3);

    const activeOnly = filterEconomyRows(allRows, {
      companyFilter: 'all',
      year: 'all',
      status: 'all',
      showArchived: false,
      search: '',
    });
    expect(activeOnly.map((r) => r.project.id)).toEqual(['prj-1', 'prj-3']);

    const compBArchived = filterEconomyRows(allRows, {
      companyFilter: 'cmp-b',
      year: 2025,
      status: 'all',
      showArchived: true,
      search: 'hala',
    });
    expect(compBArchived.map((r) => r.project.id)).toEqual(['prj-2']);
    expect(compBArchived[0].balanceNet).toBe(-1500);
    expect(compBArchived[0].balanceGross).toBe(-1845);

    const noCompany = filterEconomyRows(allRows, {
      companyFilter: 'none',
      year: 'all',
      status: 'all',
      showArchived: true,
      search: '',
    });
    expect(noCompany.map((r) => r.project.id)).toEqual(['prj-3']);

    const totals = computeEconomyTotals(filterEconomyRows(allRows, {
      companyFilter: 'all',
      year: 'all',
      status: 'all',
      showArchived: true,
      search: '',
    }));
    expect(totals.count).toBe(3);
    expect(totals.valueNet).toBe(18000);
    expect(totals.valueGross).toBe(22140);
    expect(totals.costsNet).toBe(8500);
    expect(totals.costsGross).toBe(10455);
    expect(totals.balanceNet).toBe(9500);
    expect(totals.balanceGross).toBe(11685);
  });

  it('sortuje projekty po kolumnach w trybie netto i brutto', () => {
    const rows = buildEconomyRows(SAMPLE_PROJECTS, COMPANIES, ADMIN_USER, '2026-05-01');
    const byBalanceAsc = sortEconomyRows(rows, 'balance', 'asc', 'net');
    expect(byBalanceAsc.map((r) => r.project.id)).toEqual(['prj-2', 'prj-3', 'prj-1']);

    const byValueDesc = sortEconomyRows(rows, 'value', 'desc', 'gross');
    expect(byValueDesc.map((r) => r.project.id)).toEqual(['prj-1', 'prj-2', 'prj-3']);
  });

  it('eksportuje CSV z BOM, średnikiem, przecinkiem dziesiętnym i ochroną formuł (= + - @)', () => {
    expect(sanitizeCsvFormula('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(sanitizeCsvFormula('+100')).toBe("'+100");
    expect(sanitizeCsvFormula('-500,00')).toBe("'-500,00");
    expect(sanitizeCsvFormula('@cmd')).toBe("'@cmd");

    const customProject: Project = {
      ...SAMPLE_PROJECTS[1],
      name: '=cmd|calc',
      clientName: '+Inwestor; Test',
    };
    const rows = buildEconomyRows([customProject], COMPANIES, ADMIN_USER, '2026-05-01');
    const csv = exportEconomyCsv(rows, 'net');

    expect(csv.startsWith('\uFEFF')).toBe(true);
    const lines = csv.slice(1).split('\r\n');
    expect(lines[0]).toContain('Numer;Nazwa;Firma;Zamawiający;Wartość projektu (netto)');
    expect(lines[1]).toContain("'=cmd|calc");
    expect(lines[1]).toContain('"\'+Inwestor; Test"');
    expect(lines[1]).toContain("'-1500,00");
  });

  it('wybiera nadchodzące nieopłacone i niepowiązane płatności dla uprawnionych projektów', () => {
    const upcoming = getUpcomingUnscheduledPayments(
      SAMPLE_PROJECTS,
      new Map<string, Task>(),
      ADMIN_USER,
      '2026-05-01'
    );
    expect(upcoming.map((u) => u.itemId)).toEqual(['cost-1', 'tr-1']);

    const upcomingForDevOwner = getUpcomingUnscheduledPayments(
      SAMPLE_PROJECTS,
      new Map<string, Task>(),
      DEV_USER,
      '2026-05-01'
    );
    expect(upcomingForDevOwner.map((u) => u.itemId)).toEqual(['cost-1', 'tr-1']);

    const upcomingForViewer = getUpcomingUnscheduledPayments(
      SAMPLE_PROJECTS,
      new Map<string, Task>(),
      VIEWER_USER,
      '2026-05-01'
    );
    expect(upcomingForViewer).toEqual([]);
  });

  it('łączy w widoku Wszystkie firmę VAT (netto/brutto) i firmę zwolnioną z VAT (przychód ZW, koszt ekonomiczny brutto)', () => {
    const mixedCompanies: Company[] = [
      { id: 'cmp-vat', name: 'Alfa VAT', letter: 'A', isActive: true, vatPayer: true },
      {
        id: 'cmp-zw',
        name: 'Beta Zwolniona',
        letter: 'B',
        isActive: true,
        vatPayer: false,
        vatExemptionBasis: 'art. 113 ust. 1 ustawy o VAT',
      },
    ];
    const mixedProjects: Project[] = [
      {
        ...SAMPLE_PROJECTS[0],
        id: 'p-vat',
        key: '2026-1_A',
        companyId: 'cmp-vat',
        projectValue: 10000,
        projectVatRate: 23,
        costs: [
          {
            id: 'c-vat',
            projectId: 'p-vat',
            title: 'Koszt VAT',
            amountNet: 2000,
            amountGross: 2460,
            vatRate: 23,
            category: 'mapa',
            date: '2026-04-01',
            dueDate: '2026-06-15',
            status: 'planned',
            isPaid: false,
          },
        ],
        paymentTranches: [],
        quotations: [],
      },
      {
        ...SAMPLE_PROJECTS[0],
        id: 'p-zw',
        key: '2026-2_B',
        name: 'Projekt Zwolniony',
        companyId: 'cmp-zw',
        projectValue: 10000,
        projectValueGross: 12300, // historyczna wartość sprzed zmiany statusu firmy
        projectVatRate: 23,
        costs: [
          {
            id: 'c-zw',
            projectId: 'p-zw',
            title: 'Faktura kosztowa 23%',
            amountNet: 2000,
            amountGross: 2460,
            vatRate: 23,
            category: 'geologia',
            date: '2026-04-01',
            dueDate: '2026-06-20',
            status: 'planned',
            isPaid: false,
          },
        ],
        paymentTranches: [
          {
            id: 'tr-zw',
            title: 'Transza ZW',
            amountNet: 5000,
            amountGross: 6150,
            dueDate: '2026-06-10',
            isPaid: false,
          },
        ],
        quotations: [],
      },
    ];

    const rows = buildEconomyRows(mixedProjects, mixedCompanies, ADMIN_USER, '2026-05-01');
    expect(rows).toHaveLength(2);

    const vatRow = rows.find((r) => r.project.id === 'p-vat')!;
    const zwRow = rows.find((r) => r.project.id === 'p-zw')!;

    expect(vatRow.isVatExempt).toBe(false);
    expect(vatRow.valueNet).toBe(10000);
    expect(vatRow.valueGross).toBe(12300);
    expect(vatRow.costsNet).toBe(2000);
    expect(vatRow.costsGross).toBe(2460);
    expect(vatRow.balanceNet).toBe(8000);
    expect(vatRow.balanceGross).toBe(9840);

    // Firma zwolniona: przychód bez VAT (ZW), koszt ekonomiczny = brutto (2460), nominał zachowany
    expect(zwRow.isVatExempt).toBe(true);
    expect(zwRow.valueNet).toBe(10000);
    expect(zwRow.valueGross).toBe(10000);
    expect(zwRow.costsNet).toBe(2460);
    expect(zwRow.costsGross).toBe(2460);
    expect(zwRow.nominalCostsNet).toBe(2000);
    expect(zwRow.nominalCostsGross).toBe(2460);
    expect(zwRow.balanceNet).toBe(7540);
    expect(zwRow.balanceGross).toBe(7540);
    expect(zwRow.expectedOutflowNet).toBe(2460);
    expect(zwRow.expectedOutflowGross).toBe(2460);

    // Sumy w widoku "Wszystkie": przychody (10000+10000 netto, 12300+10000 brutto) i koszty (2000+2460 netto/ekon., 2460+2460 brutto)
    const totals = computeEconomyTotals(rows);
    expect(totals.valueNet).toBe(20000);
    expect(totals.valueGross).toBe(22300);
    expect(totals.costsNet).toBe(4460);
    expect(totals.costsGross).toBe(4920);
    expect(totals.balanceNet).toBe(15540);
    expect(totals.balanceGross).toBe(17380);

    // Nadchodzące płatności uwzględniają koszt ekonomiczny brutto i wpływ ZW
    const upcoming = getUpcomingUnscheduledPayments(
      mixedProjects,
      new Map<string, Task>(),
      ADMIN_USER,
      '2026-05-01',
      mixedCompanies
    );
    const upcomingCostZw = upcoming.find((u) => u.itemId === 'c-zw')!;
    const upcomingTrancheZw = upcoming.find((u) => u.itemId === 'tr-zw')!;
    expect(upcomingCostZw.amountNet).toBe(2460);
    expect(upcomingCostZw.amountGross).toBe(2460);
    expect(upcomingTrancheZw.amountNet).toBe(5000);
    expect(upcomingTrancheZw.amountGross).toBe(5000);

    // Eksport CSV zawiera kolumny Status VAT firmy oraz Podstawa wyliczeń
    const csv = exportEconomyCsv(rows, 'net');
    const lines = csv.slice(1).split('\r\n');
    expect(lines[0]).toContain(';Status VAT firmy;Podstawa wyliczeń');
    expect(lines[1]).toContain(';Płatnik VAT;Przychód i koszt netto');
    expect(lines[2]).toContain(
      ';Zwolniona z VAT;Przychód ZW, koszt brutto (VAT nieodliczalny) — art. 113 ust. 1 ustawy o VAT'
    );
  });

  it('P76: projekt bez ustawionej wartości (undefined/null) ma hasProjectValue = false i sumuje się jako 0', () => {
    const noValueProject: Project = {
      ...SAMPLE_PROJECTS[2],
      id: 'prj-no-val',
      key: '2026-9_A',
      name: 'Projekt bez wartości',
      projectValue: undefined,
      projectValueGross: undefined,
      quotations: [],
      costs: [
        {
          id: 'c-nv-1',
          projectId: 'prj-no-val',
          title: 'Koszt początkowy',
          amountNet: 500,
          amountGross: 615,
          category: 'inne',
          date: '2026-04-01',
          status: 'planned',
          isPaid: false,
        },
      ],
    };

    const rows = buildEconomyRows([noValueProject, SAMPLE_PROJECTS[0]], COMPANIES, ADMIN_USER, '2026-05-01');
    const nvRow = rows.find((r) => r.project.id === 'prj-no-val')!;
    expect(nvRow.hasProjectValue).toBe(false);
    expect(nvRow.valueNet).toBe(0);
    expect(nvRow.valueGross).toBe(0);

    const totals = computeEconomyTotals(rows);
    expect(totals.valueNet).toBe(10000);
    expect(totals.valueGross).toBe(12300);
    expect(totals.costsNet).toBe(2500);
  });

  it('P76: computeProjectFinance traktuje niestandardowy stan końcowy (isClosed: true) jako opłacony fallback umowy bazowej', () => {
    const cancelledProject: Project = {
      ...SAMPLE_PROJECTS[0],
      status: 'cancelled',
      isBaseContractPaid: undefined,
      projectValue: 10000,
      paymentTranches: [],
      quotations: [],
      costs: [],
    };
    const statuses = [
      { id: 'active', label: 'Aktywny', color: 'emerald' as const, order: 1, isDefault: true, isClosed: false },
      { id: 'cancelled', label: 'Anulowany', color: 'rose' as const, order: 2, isDefault: false, isClosed: true },
    ];

    const closedSummary = computeProjectFinance(cancelledProject, { projectStatuses: statuses });
    expect(closedSummary.paidRevenueNet).toBe(10000);
    expect(closedSummary.unpaidRevenueNet).toBe(0);

    const fallbackSummary = computeProjectFinance(cancelledProject);
    expect(fallbackSummary.paidRevenueNet).toBe(0);
    expect(fallbackSummary.unpaidRevenueNet).toBe(10000);
  });
});

describe('Ekonomia — testy integracyjne API i synchronizacji z harmonogramem', () => {
  let ctx: TestServerContext | null = null;

  beforeEach(() => {
    ctx = null;
  });

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('dodaje płatność do harmonogramu (1 POST + 1 PATCH), zapisuje scheduledTaskId i zapobiega duplikatom', async () => {
    ctx = await startTestServer();
    const { user: admin, cookie: adminCookie } = await setupAdmin(ctx.baseUrl);

    const createProjRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        key: '2026-1_A',
        name: 'Projekt Harmonogram Płatności',
        ownerId: admin.id,
        projectValue: 12000,
        projectVatRate: 23,
        costs: [
          {
            id: 'cost-sched-1',
            title: 'Geologia gruntu',
            amountNet: 1500,
            amountGross: 1845,
            category: 'geologia',
            status: 'planned',
            isPaid: false,
            dueDate: '2026-07-15',
          },
        ],
      }),
    });
    expect(createProjRes.status).toBe(201);
    const createdProjJson = await createProjRes.json();
    const project = createdProjJson.project as Project;

    const candidates = getUpcomingUnscheduledPayments([project], new Map(), admin, '2026-01-01');
    expect(candidates).toHaveLength(1);

    const firstSchedule = await schedulePaymentItemOnServer({
      project,
      candidate: candidates[0],
      existingTasks: [],
      defaultTaskType: 'rysunek',
      amountMode: 'net',
      baseUrl: ctx.baseUrl,
      headers: { Cookie: adminCookie },
    });

    expect(firstSchedule.ok).toBe(true);
    expect(firstSchedule.alreadyScheduled).toBeUndefined();
    expect(firstSchedule.task).toBeDefined();
    expect(firstSchedule.task!.title).toBe('Płatność: Geologia gruntu (1 500,00 zł, wydatek)');
    expect(firstSchedule.task!.startDate).toBe('2026-07-15');
    expect(firstSchedule.task!.dueDate).toBe('2026-07-15');
    expect(firstSchedule.task!.assigneeId).toBe(admin.id);
    expect(firstSchedule.task!.tags).toEqual(['płatność']);
    expect(firstSchedule.task!.costIds).toEqual(['cost-sched-1']);
    expect(firstSchedule.project?.costs?.[0]?.scheduledTaskId).toBe(firstSchedule.task!.id);

    // Ponowne wywołanie nie tworzy duplikatu
    const updatedProject = firstSchedule.project!;
    const createdTask = firstSchedule.task!;
    const secondSchedule = await schedulePaymentItemOnServer({
      project: updatedProject,
      candidate: { ...candidates[0], scheduledTaskId: createdTask.id },
      existingTasks: [createdTask],
      defaultTaskType: 'rysunek',
      amountMode: 'net',
      baseUrl: ctx.baseUrl,
      headers: { Cookie: adminCookie },
    });
    expect(secondSchedule.ok).toBe(true);
    expect(secondSchedule.alreadyScheduled).toBe(true);

    const stateRes = await fetch(`${ctx.baseUrl}/api/state`, {
      headers: { Cookie: adminCookie },
    });
    expect(stateRes.status).toBe(200);
    const stateData = await stateRes.json();
    const matchingTasks = (stateData.state.tasks as Task[]).filter((t) =>
      t.title.includes('Geologia gruntu')
    );
    expect(matchingTasks).toHaveLength(1);
  });

  it('wycofuje nowo utworzone zadanie (rollback DELETE), jeśli PATCH projektu nie powiedzie się (np. 409)', async () => {
    ctx = await startTestServer();
    const { user: admin, cookie: adminCookie } = await setupAdmin(ctx.baseUrl);

    const createProjRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        key: '2026-2_A',
        name: 'Projekt Rollback',
        ownerId: admin.id,
        costs: [
          {
            id: 'cost-rb-1',
            projectId: 'tmp',
            title: 'Usługa rollback',
            amountNet: 800,
            amountGross: 984,
            category: 'inne',
            date: '2026-08-01',
            status: 'planned',
            isPaid: false,
            dueDate: '2026-08-20',
          },
        ],
      }),
    });
    expect(createProjRes.status).toBe(201);
    const project = (await createProjRes.json()).project as Project;

    // Podbij rewizję projektu na serwerze, zostawiając stary numer rewizji w przekazanym obiekcie
    const bumpRes = await fetch(`${ctx.baseUrl}/api/projects/${encodeURIComponent(project.id)}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'If-Match': String(project.revision || 1),
        Cookie: adminCookie,
      },
      body: JSON.stringify({ description: 'Zmiana rewizji przed kolizją' }),
    });
    expect(bumpRes.status).toBe(200);

    const candidates = getUpcomingUnscheduledPayments([project], new Map(), admin, '2026-01-01');
    const staleResult = await schedulePaymentItemOnServer({
      project,
      candidate: candidates[0],
      existingTasks: [],
      defaultTaskType: 'rysunek',
      amountMode: 'net',
      baseUrl: ctx.baseUrl,
      headers: { Cookie: adminCookie },
    });

    expect(staleResult.ok).toBe(false);
    expect(staleResult.rolledBack).toBe(true);

    // W bazie nie powinno pozostać osierocone zadanie
    const stateRes = await fetch(`${ctx.baseUrl}/api/state`, {
      headers: { Cookie: adminCookie },
    });
    const stateData = await stateRes.json();
    expect((stateData.state.tasks as Task[]).some((t) => t.title.includes('Usługa rollback'))).toBe(false);
  });

  it('egzekwuje RBAC w /api/state i PATCH finansów dla właściciela (developer) vs obcego użytkownika', async () => {
    ctx = await startTestServer();
    const { cookie: adminCookie } = await setupAdmin(ctx.baseUrl);

    const createDevOwner = await fetch(`${ctx.baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Developer Właściciel',
        email: 'dev.owner@pracownia.pl',
        role: 'developer',
        password: 'Projekt-Stalowy-2026!',
      }),
    });
    const devOwner = (await createDevOwner.json()).user as User;

    const createDevOther = await fetch(`${ctx.baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Developer Obcy',
        email: 'dev.other@pracownia.pl',
        role: 'developer',
        password: 'Projekt-Stalowy-2026!',
      }),
    });
    expect(createDevOther.status).toBe(200);
    const devOther = (await createDevOther.json()).user as User;

    const projRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        key: '2026-1_A',
        name: 'Projekt Właściciela',
        ownerId: devOwner.id,
        memberIds: [devOwner.id, devOther.id],
        projectValue: 15000,
        costs: [
          {
            id: 'c1',
            projectId: 'tmp',
            title: 'Koszt tajny',
            amountNet: 2500,
            amountGross: 3075,
            category: 'inne',
            date: '2026-05-01',
            status: 'planned',
          },
        ],
      }),
    });
    expect(projRes.status).toBe(201);
    const createdProj = (await projRes.json()).project as Project;

    const loginOther = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'dev.other@pracownia.pl', password: 'Projekt-Stalowy-2026!' }),
    });
    const otherCookie = extractSessionCookie(loginOther);

    const otherState = await (
      await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: otherCookie } })
    ).json();
    const otherProj = (otherState.state.projects as Project[]).find((p) => p.id === createdProj.id)!;
    expect(otherProj).toBeDefined();
    expect(otherProj.projectValue).toBeUndefined();
    expect(otherProj.costs).toBeUndefined();

    const loginOwner = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'dev.owner@pracownia.pl', password: 'Projekt-Stalowy-2026!' }),
    });
    const ownerCookie = extractSessionCookie(loginOwner);

    const ownerState = await (
      await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: ownerCookie } })
    ).json();
    const ownerProj = (ownerState.state.projects as Project[]).find((p) => p.id === createdProj.id)!;
    expect(ownerProj.projectValue).toBe(15000);
    expect(ownerProj.costs).toHaveLength(1);

    // Obcy developer (nie-właściciel) nie może modyfikować finansów przez PATCH -> 403
    const forbiddenOtherPatch = await fetch(`${ctx.baseUrl}/api/projects/${encodeURIComponent(createdProj.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: otherCookie },
      body: JSON.stringify({ projectValue: 99999 }),
    });
    expect(forbiddenOtherPatch.status).toBe(403);

    // Właściciel z rolą developer może modyfikować finanse swojego projektu -> 200
    const ownerPatchRes = await fetch(`${ctx.baseUrl}/api/projects/${encodeURIComponent(createdProj.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
      body: JSON.stringify({ projectValue: 18500 }),
    });
    expect(ownerPatchRes.status).toBe(200);
    const ownerPatchJson = await ownerPatchRes.json();
    expect(ownerPatchJson.project.projectValue).toBe(18500);
  });

  it('P83: filtruje i sortuje wg rodzaju projektu, liczy agregacje wg rodzajów i eksportuje Rodzaj/Podrodzaj do CSV', () => {
    const projectTypes = [
      {
        id: 'pt-drogi',
        label: 'Drogi',
        color: 'sky' as const,
        order: 1,
        isActive: true,
        subtypes: [{ id: 'st-mapa', label: 'Mapa MDCP', order: 1, isActive: true }],
      },
      {
        id: 'pt-kubatura',
        label: 'Kubatura',
        color: 'emerald' as const,
        order: 2,
        isActive: true,
        subtypes: [],
      },
    ];

    const adminUser = { id: 'u-adm', role: 'admin' as const };
    const p1: Project = {
      id: 'p1',
      key: '2026-1_A',
      name: 'Obwodnica',
      description: '',
      priority: 'normal',
      status: 'active',
      typeId: 'pt-drogi',
      subtypeId: 'st-mapa',
      startDate: '2026-01-01',
      dueDate: '2026-12-01',
      durationDays: 300,
      progress: 0,
      memberIds: ['u-adm'],
      color: '#0284c7',
      projectValue: 10000,
      projectVatRate: 23,
    };
    const p2: Project = {
      ...p1,
      id: 'p2',
      key: '2026-2_A',
      name: 'Szkoła',
      typeId: 'pt-kubatura',
      subtypeId: undefined,
      projectValue: 20000,
    };
    const p3: Project = {
      ...p1,
      id: 'p3',
      key: '2026-3_A',
      name: 'Bez rodzaju',
      typeId: undefined,
      subtypeId: undefined,
      projectValue: 5000,
    };

    const rows = buildEconomyRows([p2, p3, p1], [], adminUser, '2026-05-01', null, projectTypes);
    expect(rows.find((r) => r.project.id === 'p1')?.typeLabel).toBe('Drogi');
    expect(rows.find((r) => r.project.id === 'p1')?.subtypeLabel).toBe('Mapa MDCP');
    expect(rows.find((r) => r.project.id === 'p3')?.typeLabel).toBe('Bez rodzaju');

    const sortedByType = sortEconomyRows(rows, 'type', 'asc', 'net');
    expect(sortedByType.map((r) => r.project.id)).toEqual(['p3', 'p1', 'p2']);

    const onlyDrogi = filterEconomyRows(rows, {
      companyFilter: 'all',
      typeId: 'pt-drogi',
      year: 'all',
      status: 'all',
      showArchived: false,
      search: '',
    });
    expect(onlyDrogi.map((r) => r.project.id)).toEqual(['p1']);

    const onlyUnassigned = filterEconomyRows(rows, {
      companyFilter: 'all',
      typeId: '__unassigned',
      year: 'all',
      status: 'all',
      showArchived: false,
      search: '',
    });
    expect(onlyUnassigned.map((r) => r.project.id)).toEqual(['p3']);

    const aggs = computeEconomyTypeAggregations(rows, projectTypes);
    expect(aggs).toHaveLength(3);
    expect(aggs.find((a) => a.typeId === 'pt-drogi')?.valueNet).toBe(10000);
    expect(aggs.find((a) => a.typeId === 'pt-kubatura')?.valueNet).toBe(20000);
    expect(aggs.find((a) => a.typeKey === '__unassigned')?.valueNet).toBe(5000);

    const csv = exportEconomyCsv([sortedByType[1]], 'net', null, projectTypes);
    expect(csv).toContain(';Rodzaj;Podrodzaj;');
    expect(csv).toContain(';Drogi;Mapa MDCP;');
  });

  it('P83: planuje odbiór częściowy w harmonogramie (kind: milestone) i używa fallbacku terminu z odbioru dla transzy', async () => {
    ctx = await startTestServer();
    const { user: admin, cookie: adminCookie } = await setupAdmin(ctx.baseUrl);

    const createProjRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        key: '2026-10_A',
        name: 'Projekt Odbiorowy',
        ownerId: admin.id,
        projectValue: 8000,
        projectVatRate: 23,
        milestones: [
          {
            id: 'ms-sched-1',
            name: 'Projekt wykonawczy',
            amountNet: 8000,
            amountGross: 9840,
            plannedAcceptanceDate: '2026-09-10',
            isAccepted: false,
            source: 'manual',
          },
        ],
        paymentTranches: [
          {
            id: 'tr-linked-1',
            title: 'Płatność po odbiorze PW',
            amountNet: 8000,
            amountGross: 9840,
            isPaid: false,
            milestoneId: 'ms-sched-1',
          },
        ],
      }),
    });
    expect(createProjRes.status).toBe(201);
    const project = (await createProjRes.json()).project as Project;

    const candidates = getProjectPaymentCandidates(project, new Map());
    const trancheCandidate = candidates.find((c) => c.kind === 'tranche' && c.itemId === 'tr-linked-1');
    const msCandidate = candidates.find((c) => c.kind === 'milestone' && c.itemId === 'ms-sched-1');
    expect(trancheCandidate?.dueDate).toBe('2026-09-10');
    expect(msCandidate).toBeDefined();

    const previewPayload = buildPaymentTaskPayload(project, msCandidate!, 'rysunek', 'net');
    expect(previewPayload.title).toBe('Odbiór: Projekt wykonawczy (8 000,00 zł)');
    expect(previewPayload.tags).toEqual(['odbiór']);

    const schedRes = await schedulePaymentItemOnServer({
      project,
      candidate: msCandidate!,
      existingTasks: [],
      defaultTaskType: 'rysunek',
      amountMode: 'net',
      baseUrl: ctx.baseUrl,
      headers: { Cookie: adminCookie },
    });
    expect(schedRes.ok).toBe(true);
    expect(schedRes.task?.tags).toEqual(['odbiór']);
    expect(schedRes.project?.milestones?.[0]?.scheduledTaskId).toBe(schedRes.task?.id);
  });

  it('P95: computeEconomyTotalsByCompany agreguje firmy VAT, zwolnione z VAT oraz grupę Bez firmy bez podwójnego liczenia', () => {
    const compVat: Company = {
      id: 'cmp-a',
      name: 'Alfa VAT',
      letter: 'A',
      isActive: true,
      vatPayer: true,
    };
    const compZw: Company = {
      id: 'cmp-b',
      name: 'Beta Zwolniona',
      letter: 'B',
      isActive: true,
      vatPayer: false,
      vatExemptionBasis: 'art. 113 ust. 1 ustawy o VAT',
    };

    const projVat: Project = {
      ...SAMPLE_PROJECTS[0],
      id: 'p95-vat',
      key: '2026-1_A',
      name: 'Projekt VAT',
      companyId: compVat.id,
      projectValue: 10000.1,
      projectVatRate: 23,
      costs: [
        {
          id: 'c95-vat',
          projectId: 'p95-vat',
          title: 'Koszt VAT',
          amountNet: 2000.2,
          amountGross: 2460.25,
          vatRate: 23,
          category: 'geologia',
          date: '2026-04-01',
          dueDate: '2026-06-15',
          status: 'planned',
          isPaid: false,
        },
      ],
      paymentTranches: [
        {
          id: 'tr95-vat',
          title: 'Transza VAT',
          amountNet: 4000,
          amountGross: 4920,
          dueDate: '2026-06-05',
          isPaid: false,
        },
      ],
      quotations: [],
    };

    const projZw: Project = {
      ...SAMPLE_PROJECTS[0],
      id: 'p95-zw',
      key: '2026-2_B',
      name: 'Projekt ZW',
      companyId: compZw.id,
      projectValue: 8000.2,
      projectValueGross: 9840.25, // historyczna kwota zignorowana dla firmy ZW
      projectVatRate: 23,
      costs: [
        {
          id: 'c95-zw',
          projectId: 'p95-zw',
          title: 'Koszt ZW',
          amountNet: 1000,
          amountGross: 1230,
          vatRate: 23,
          category: 'mapa',
          date: '2026-04-01',
          dueDate: '2026-04-20', // zaległy przed 2026-05-01
          status: 'planned',
          isPaid: false,
        },
      ],
      paymentTranches: [],
      quotations: [],
    };

    const projNone: Project = {
      ...SAMPLE_PROJECTS[2],
      id: 'p95-none',
      key: '2025-1',
      name: 'Bez firmy test',
      companyId: undefined,
      projectValue: 5000,
      projectVatRate: 23,
      costs: [],
      paymentTranches: [],
      quotations: [],
    };

    const rows = buildEconomyRows(
      [projNone, projZw, projVat],
      [compZw, compVat],
      ADMIN_USER,
      '2026-05-01'
    );

    const byCompany = computeEconomyTotalsByCompany(rows, [compZw, compVat], '2026-05-01');
    expect(byCompany.groups.map((g) => g.filterValue)).toEqual(['cmp-a', 'cmp-b', 'none']);

    const grpVat = byCompany.groups[0];
    expect(grpVat.count).toBe(1);
    expect(grpVat.vatPayer).toBe(true);
    expect(grpVat.isVatExempt).toBe(false);
    expect(grpVat.vatStatusLabel).toBe('Płatnik VAT');
    expect(grpVat.valueNet).toBe(10000.1);
    expect(grpVat.costsNet).toBe(2000.2);
    expect(grpVat.balanceNet).toBe(7999.9);
    expect(grpVat.nextPaymentDate).toBe('2026-06-05');
    expect(grpVat.isNextPaymentOverdue).toBe(false);

    const grpZw = byCompany.groups[1];
    expect(grpZw.count).toBe(1);
    expect(grpZw.vatPayer).toBe(false);
    expect(grpZw.isVatExempt).toBe(true);
    expect(grpZw.vatStatusLabel).toBe('Zwolniona z VAT');
    expect(grpZw.vatExemptionBasis).toBe('art. 113 ust. 1 ustawy o VAT');
    expect(grpZw.calculationBasis).toContain('Przychód ZW');
    // Przychód ZW (gross = net), koszt ekonomiczny = brutto (1230)
    expect(grpZw.valueNet).toBe(8000.2);
    expect(grpZw.valueGross).toBe(8000.2);
    expect(grpZw.costsNet).toBe(1230);
    expect(grpZw.costsGross).toBe(1230);
    expect(grpZw.nominalCostsNet).toBe(1000);
    expect(grpZw.balanceNet).toBe(6770.2);
    expect(grpZw.nextPaymentDate).toBe('2026-04-20');
    expect(grpZw.isNextPaymentOverdue).toBe(true);

    const grpNone = byCompany.groups[2];
    expect(grpNone.companyId).toBeNull();
    expect(grpNone.companyName).toBe('Bez firmy');
    expect(grpNone.valueNet).toBe(5000);

    // Suma całkowita = suma grup (bez podwójnego liczenia i błędów float)
    expect(byCompany.total.count).toBe(3);
    expect(byCompany.total.valueNet).toBe(23000.3);
    expect(byCompany.total.costsNet).toBe(3230.2);
    expect(byCompany.total.balanceNet).toBe(19770.1);
    expect(byCompany.total.nextPaymentDate).toBe('2026-06-05');
    expect(byCompany.total.hasVatExemptCompanies).toBe(true);
    expect(byCompany.total.hasVatPayerCompanies).toBe(true);

    // Filtrowanie po roku usuwa niepasujące firmy z podsumowania
    const rows2026 = filterEconomyRows(rows, {
      companyFilter: 'all',
      year: 2026,
      status: 'all',
      showArchived: false,
      search: '',
    });
    const byCompany2026 = computeEconomyTotalsByCompany(rows2026, [compZw, compVat], '2026-05-01');
    expect(byCompany2026.groups.map((g) => g.filterValue)).toEqual(['cmp-a', 'cmp-b']);
    expect(byCompany2026.total.count).toBe(2);
    expect(byCompany2026.total.valueNet).toBe(18000.3);
  });

  it('P95: computeEconomyTypeByCompanyMatrix i exportEconomyCsv obsługują macierz rodzaj x firma oraz sekcję Podsumowanie wg firm z ochroną CSV', () => {
    const projectTypes = [
      { id: 'pt-drogi', label: 'Drogi', color: 'sky' as const, order: 1, isActive: true, subtypes: [] },
      { id: 'pt-kuba', label: 'Kubatura', color: 'emerald' as const, order: 2, isActive: true, subtypes: [] },
    ];
    const compFormula: Company = {
      id: 'cmp-f',
      name: 'Studio Normal',
      letter: '=A',
      isActive: true,
      vatPayer: true,
    };
    const compZw: Company = {
      id: 'cmp-zw2',
      name: 'Gamma ZW',
      letter: 'G',
      isActive: true,
      vatPayer: false,
    };

    const p1: Project = {
      ...SAMPLE_PROJECTS[0],
      id: 'pm-1',
      key: '2026-1_A',
      companyId: compFormula.id,
      typeId: 'pt-drogi',
      projectValue: 10000,
      projectVatRate: 23,
      costs: [],
      paymentTranches: [],
      quotations: [],
    };
    const p2: Project = {
      ...SAMPLE_PROJECTS[0],
      id: 'pm-2',
      key: '2026-2_G',
      companyId: compZw.id,
      typeId: 'pt-drogi',
      projectValue: 6000,
      projectVatRate: 23,
      costs: [
        {
          id: 'cm-2',
          projectId: 'pm-2',
          title: 'Koszt ZW',
          amountNet: 1000,
          amountGross: 1230,
          vatRate: 23,
          category: 'inne',
          date: '2026-04-01',
          status: 'planned',
          isPaid: false,
        },
      ],
      paymentTranches: [],
      quotations: [],
    };
    const p3: Project = {
      ...SAMPLE_PROJECTS[0],
      id: 'pm-3',
      key: '2026-3',
      companyId: undefined,
      typeId: undefined,
      projectValue: 3000,
      projectVatRate: 23,
      costs: [],
      paymentTranches: [],
      quotations: [],
    };

    const rows = buildEconomyRows([p1, p2, p3], [compFormula, compZw], ADMIN_USER, '2026-05-01', null, projectTypes);
    const matrix = computeEconomyTypeByCompanyMatrix(rows, [compFormula, compZw], projectTypes);

    expect(matrix.columns.map((c) => c.companyKey)).toEqual(['cmp-f', 'cmp-zw2', '__none']);
    expect(matrix.rows.map((r) => r.typeKey)).toEqual(['pt-drogi', '__unassigned']);

    const drogiRow = matrix.rows[0];
    expect(drogiRow.cells['cmp-f'].valueNet).toBe(10000);
    expect(drogiRow.cells['cmp-zw2'].valueGross).toBe(6000); // ZW
    expect(drogiRow.cells['cmp-zw2'].costsNet).toBe(1230); // koszt ekonomiczny brutto
    expect(drogiRow.cells['cmp-zw2'].balanceNet).toBe(4770);
    expect(drogiRow.total.count).toBe(2);
    expect(drogiRow.total.valueNet).toBe(16000);
    expect(drogiRow.total.balanceNet).toBe(14770);

    expect(matrix.columnTotals['__none'].valueNet).toBe(3000);
    expect(matrix.grandTotal.count).toBe(3);
    expect(matrix.grandTotal.valueNet).toBe(19000);
    expect(matrix.grandTotal.balanceNet).toBe(17770);

    const csv = exportEconomyCsv(rows, 'net', null, projectTypes, [compFormula, compZw]);
    const lines = csv.slice(1).split('\r\n');
    const summaryHeadingIdx = lines.indexOf('Podsumowanie wg firm');
    expect(summaryHeadingIdx).toBeGreaterThan(2);
    expect(lines[summaryHeadingIdx + 1]).toContain('Firma;Liczba projektów;Wartość projektów (netto)');
    // Ochrona formuły na nazwie firmy zaczynającej się od '='
    const summaryLines = lines.slice(summaryHeadingIdx + 2);
    expect(summaryLines.some((l) => l.startsWith("'=A - Studio Normal;1;10000,00;"))).toBe(true);
    expect(summaryLines.some((l) => l.startsWith('G - Gamma ZW;1;6000,00;1230,00;4770,00;'))).toBe(true);
    expect(summaryLines.some((l) => l.startsWith('Bez firmy;1;3000,00;'))).toBe(true);
    expect(summaryLines[summaryLines.length - 1]).toMatch(/^Razem;3;19000,00;1230,00;17770,00;/);
  });

  it('P121: computeMarginPercent obsługuje dodatnie, ujemne, zero, wartość <= 0, nieliczby, grosze i duże kwoty', () => {
    expect(computeMarginPercent(2340, 10000)).toBe(23.4);
    expect(computeMarginPercent(-520, 10000)).toBe(-5.2);
    expect(computeMarginPercent(0, 10000)).toBe(0);
    expect(Object.is(computeMarginPercent(-0, 10000), 0)).toBe(true);
    expect(Object.is(computeMarginPercent(-0.01, 1000), 0)).toBe(true);

    // Zaokrąglanie połówkowe (0.05 -> 0.1 oraz -0.05 -> -0.1) bez błędów zmiennoprzecinkowych
    expect(computeMarginPercent(5, 10000)).toBe(0.1);
    expect(computeMarginPercent(-5, 10000)).toBe(-0.1);
    expect(computeMarginPercent(4, 10000)).toBe(0);
    expect(computeMarginPercent(0.1 + 0.2, 1)).toBe(30);

    // Bardzo duże kwoty
    expect(computeMarginPercent(250_000_000_000, 1_000_000_000_000)).toBe(25);

    // Wartość <= 0 lub wartości niefinityczne -> null
    expect(computeMarginPercent(500, 0)).toBeNull();
    expect(computeMarginPercent(0, 0)).toBeNull();
    expect(computeMarginPercent(500, -100)).toBeNull();
    expect(computeMarginPercent(Number.NaN, 1000)).toBeNull();
    expect(computeMarginPercent(1000, Number.POSITIVE_INFINITY)).toBeNull();
    expect(computeMarginPercent(Number.NEGATIVE_INFINITY, 1000)).toBeNull();

    // Formatowanie
    expect(formatMarginPercent(23.4)).toBe('23,4 %');
    expect(formatMarginPercent(0)).toBe('0,0 %');
    expect(formatMarginPercent(-5.2)).toBe('−5,2 %');
    expect(formatMarginPercent(null)).toBe('—');
  });

  it('P121: marża w trybie netto/brutto, firma zwolniona z VAT (ZW), sortowanie z null na końcu, suma ważona i CSV', () => {
    const vatComp: Company = {
      id: 'cmp-m-vat',
      letter: 'A',
      name: 'Biuro VAT',
      color: 'blue',
      isActive: true,
      vatPayer: true,
    };
    const zwComp: Company = {
      id: 'cmp-m-zw',
      letter: 'B',
      name: 'Pracownia ZW',
      color: 'emerald',
      isActive: true,
      vatPayer: false,
      vatExemptionBasis: 'art. 113 ust. 1',
    };

    const pHighMargin: Project = {
      ...SAMPLE_PROJECTS[0],
      id: 'pm-1',
      key: '2026-1_A',
      name: 'Projekt Zyskowny',
      companyId: 'cmp-m-vat',
      projectValue: 10000, // gross 12300
      projectVatRate: 23,
      costs: [
        {
          id: 'cm-1',
          projectId: 'pm-1',
          title: 'Koszt bez VAT',
          category: 'inne',
          amountNet: 2000,
          amountGross: 2000,
          vatRate: 0,
          status: 'paid',
          isPaid: true,
          date: '2026-04-01',
        },
      ],
      paymentTranches: [],
      quotations: [],
    };
    const pNegativeMargin: Project = {
      ...SAMPLE_PROJECTS[0],
      id: 'pm-2',
      key: '2026-2_A',
      name: 'Projekt Stratny',
      companyId: 'cmp-m-vat',
      projectValue: 4000, // gross 4920
      projectVatRate: 23,
      costs: [
        {
          id: 'cm-2',
          projectId: 'pm-2',
          title: 'Koszt przewyższający',
          category: 'inne',
          amountNet: 5000,
          amountGross: 5000,
          vatRate: 0,
          status: 'paid',
          isPaid: true,
          date: '2026-04-02',
        },
      ],
      paymentTranches: [],
      quotations: [],
    };
    const pZw: Project = {
      ...SAMPLE_PROJECTS[0],
      id: 'pm-3',
      key: '2026-3_B',
      name: 'Projekt ZW',
      companyId: 'cmp-m-zw',
      projectValue: 6000,
      projectVatRate: 23,
      costs: [
        {
          id: 'cm-3',
          projectId: 'pm-3',
          title: 'Koszt z VAT 23%',
          category: 'podwykonawca',
          amountNet: 1000,
          amountGross: 1230,
          vatRate: 23, // ZW liczy koszt brutto = 1230
          status: 'paid',
          isPaid: true,
          date: '2026-04-03',
        },
      ],
      paymentTranches: [],
      quotations: [],
    };
    const pZeroVal: Project = {
      ...SAMPLE_PROJECTS[0],
      id: 'pm-4',
      key: '2026-4_B',
      name: 'Projekt Zerowy',
      companyId: 'cmp-m-zw',
      projectValue: 0,
      projectVatRate: 23,
      costs: [
        {
          id: 'cm-4',
          projectId: 'pm-4',
          title: 'Koszt bez przychodu',
          category: 'inne',
          amountNet: 500,
          amountGross: 500,
          vatRate: 0,
          status: 'paid',
          isPaid: true,
          date: '2026-04-04',
        },
      ],
      paymentTranches: [],
      quotations: [],
    };

    const rows = buildEconomyRows(
      [pHighMargin, pNegativeMargin, pZw, pZeroVal],
      [vatComp, zwComp],
      ADMIN_USER,
      '2026-05-01'
    );

    const r1 = rows.find((r) => r.project.id === 'pm-1')!;
    const r2 = rows.find((r) => r.project.id === 'pm-2')!;
    const r3 = rows.find((r) => r.project.id === 'pm-3')!;
    const r4 = rows.find((r) => r.project.id === 'pm-4')!;

    expect(getRowMargin(r1, 'net')).toBe(80);
    expect(getRowMargin(r1, 'gross')).toBe(83.7);
    expect(getRowMargin(r2, 'net')).toBe(-25);
    expect(getRowMargin(r2, 'gross')).toBe(-1.6);
    expect(r3.isVatExempt).toBe(true);
    expect(r3.valueNet).toBe(6000);
    expect(r3.valueGross).toBe(6000);
    expect(r3.costsNet).toBe(1230);
    expect(r3.costsGross).toBe(1230);
    expect(getRowMargin(r3, 'net')).toBe(79.5);
    expect(getRowMargin(r3, 'gross')).toBe(79.5);
    expect(getRowMargin(r4, 'net')).toBeNull();
    expect(getRowMargin(r4, 'gross')).toBeNull();

    // Suma łączna = suma(bilans) / suma(wartość), NIE średnia arytmetyczna marż wierszy
    const totals = computeEconomyTotals(rows);
    expect(getTotalsMargin(totals, 'net')).toBe(56.4); // 11270 / 20000 * 100 = 56.35 -> 56.4
    expect(getTotalsMargin(totals, 'gross')).toBe(62.4); // 14490 / 23220 * 100 = 62.36... -> 62.4

    const byCompany = computeEconomyTotalsByCompany(rows, [vatComp, zwComp]);
    const compAGroup = byCompany.groups.find((g) => g.companyId === 'cmp-m-vat')!;
    const compBGroup = byCompany.groups.find((g) => g.companyId === 'cmp-m-zw')!;
    // Firma A: (8000 - 1000) / (10000 + 4000) = 7000 / 14000 = 50% (średnia arytm. byłaby (80 - 25)/2 = 27.5%)
    expect(getCompanyMargin(compAGroup, 'net')).toBe(50);
    expect(getCompanyMargin(compAGroup, 'gross')).toBe(59.3); // 10220 / 17220 = 59.349 -> 59.3
    expect(getCompanyMargin(compBGroup, 'net')).toBe(71.2); // 4270 / 6000 = 71.166 -> 71.2
    expect(getCompanyMargin(byCompany.total, 'net')).toBe(56.4);
    expect(getCompanyMargin(byCompany.total, 'gross')).toBe(62.4);

    // Sortowanie asc/desc: wartości null zawsze na końcu
    const marginField: EconomySortField = 'margin';
    const sortedAsc = sortEconomyRows(rows, marginField, 'asc', 'net');
    expect(sortedAsc.map((r) => r.project.id)).toEqual(['pm-2', 'pm-3', 'pm-1', 'pm-4']);

    const sortedDesc = sortEconomyRows(rows, marginField, 'desc', 'net');
    expect(sortedDesc.map((r) => r.project.id)).toEqual(['pm-1', 'pm-3', 'pm-2', 'pm-4']);

    // Eksport CSV zawiera kolumnę 'Marża (%)' tuż za 'Bilans (...)' w projektach i w Podsumowaniu wg firm
    const csvNet = exportEconomyCsv(rows, 'net', null, null, [vatComp, zwComp]);
    const lines = csvNet.slice(1).split('\r\n');
    const projHeaders = lines[0].split(';');
    const balIdx = projHeaders.indexOf('Bilans (netto)');
    expect(balIdx).toBeGreaterThan(-1);
    expect(projHeaders[balIdx + 1]).toBe('Marża (%)');

    const rowNeg = lines.find((l) => l.startsWith('2026-2_A;'))!.split(';');
    expect(rowNeg[balIdx]).toBe("'-1000,00");
    expect(rowNeg[balIdx + 1]).toBe("'-25,0");

    const rowZero = lines.find((l) => l.startsWith('2026-4_B;'))!.split(';');
    expect(rowZero[balIdx + 1]).toBe('');

    const sumIdx = lines.indexOf('Podsumowanie wg firm');
    const sumHeaders = lines[sumIdx + 1].split(';');
    const sumBalIdx = sumHeaders.indexOf('Bilans (netto)');
    expect(sumBalIdx).toBeGreaterThan(-1);
    expect(sumHeaders[sumBalIdx + 1]).toBe('Marża (%)');

    const compALine = lines.find((l) => l.startsWith('A - Biuro VAT;'))!.split(';');
    expect(compALine[sumBalIdx + 1]).toBe('50,0');
    const razemLine = lines.find((l) => l.startsWith('Razem;'))!.split(';');
    expect(razemLine[sumBalIdx + 1]).toBe('56,4');
  });
});
