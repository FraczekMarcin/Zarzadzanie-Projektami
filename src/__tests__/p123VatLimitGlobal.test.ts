import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { createApp, type CreateAppOptions } from '../../server.js';
import type { Company, PaymentTranche, Project, Tender } from '../types/index.js';
import {
  buildUsageFromBreakdownAndLimit,
  computeCompanyRevenueBreakdownByYear,
  computeCompanyRevenueByYear,
  computeProjectedLimitUsage,
  computeVatLimitSummary,
  computeVatLimitUsage,
  getRevenueYearForTranche,
  migrateLegacyCompanyVatLimits,
  selectVatLimitYearsToShow,
} from '../utils/vatLimit.js';
import {
  computeVatLimitUsageWithTenders,
  getTenderRevenueEntries,
  matchActiveTenderForVatLimit,
  MISSING_EXECUTION_DATE_WARNING,
  simulateVatLimit,
} from '../utils/vatLimitTenders.js';
import { buildProjectFromTender, validateTenderWritePayload } from '../utils/tenders.js';
import { analyzeServerImportGraph, findForbiddenUiPackageImports } from './serverImports.test.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ADMIN_PASS = 'Księżyc-Wiosna-2026!X';
const USER_PASS = 'Jastrząb-Chmura-2026!Y';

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
    if (raw.includes('zp_session=')) {
      return raw.split(';')[0];
    }
  }
  return '';
}

async function startServer(overrides: Partial<CreateAppOptions> = {}): Promise<TestServerContext> {
  const dataDir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p123-'));
  const shouldCleanupDir = !overrides.dataDir;
  const instance = await createApp({
    dataDir,
    appSecret: TEST_APP_SECRET,
    port: 0,
    isProduction: true,
    setupToken: '',
    googleSyncDisableTimers: true,
    backupWatchDisableTimers: true,
    diskWatchDisableTimers: true,
    remindersDisableTimers: true,
    weeklySummaryDisableTimers: true,
    trustedDevicesDisableTimers: true,
    ...overrides,
  });

  const httpServer = http.createServer(instance.app);
  await new Promise<void>((resolve) => {
    httpServer.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = httpServer.address();
  if (!addr || typeof addr === 'string') {
    await instance.close();
    throw new Error('Brak portu testowego');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    dataDir,
    close: async () => {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await instance.close();
      if (shouldCleanupDir) {
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    },
  };
}

async function setupAdmin(baseUrl: string) {
  const res = await fetch(`${baseUrl}/api/auth/setup-admin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Administrator P123',
      email: 'admin.p123@pracownia.pl',
      password: ADMIN_PASS,
    }),
  });
  expect(res.status).toBe(200);
  const cookie = extractSessionCookie(res);
  expect(cookie).toContain('zp_session=');
  const data = await res.json();
  return { cookie, user: data.user };
}

async function createUserAndLogin(
  baseUrl: string,
  adminCookie: string,
  user: {
    name: string;
    email: string;
    role: 'project_manager' | 'member' | 'viewer';
    companyIds?: string[];
  }
) {
  const createRes = await fetch(`${baseUrl}/api/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({
      name: user.name,
      email: user.email,
      password: USER_PASS,
      role: user.role,
      ...(user.companyIds ? { companyIds: user.companyIds } : {}),
    }),
  });
  expect(createRes.status).toBe(200);
  const created = await createRes.json();

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: user.email, password: USER_PASS }),
  });
  expect(loginRes.status).toBe(200);
  const cookie = extractSessionCookie(loginRes);
  return { cookie, user: created.user };
}

function makeCompany(overrides: Partial<Company> = {}): Company {
  return {
    id: overrides.id ?? 'comp-zw',
    name: overrides.name ?? 'Firma Zwolniona',
    letter: overrides.letter ?? 'Z',
    isActive: overrides.isActive ?? true,
    vatPayer: overrides.vatPayer ?? false,
    ...(overrides.vatExemptionBasis ? { vatExemptionBasis: overrides.vatExemptionBasis } : {}),
    ...(overrides.vatExemptionLimits ? { vatExemptionLimits: overrides.vatExemptionLimits } : {}),
  };
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: overrides.id ?? 'proj-1',
    key: overrides.key ?? '2026-Z_1',
    companyId: overrides.companyId ?? 'comp-zw',
    name: overrides.name ?? 'Projekt Testowy',
    description: '',
    priority: 'medium',
    status: 'active',
    startDate: overrides.startDate ?? '2026-01-10',
    dueDate: overrides.dueDate ?? '2026-06-30',
    durationDays: 100,
    progress: 0,
    ownerId: overrides.ownerId ?? 'u-1',
    memberIds: overrides.memberIds ?? ['u-1'],
    color: '#3b82f6',
    ...overrides,
  };
}

function makeTender(overrides: Partial<Tender> = {}): Tender {
  return {
    id: overrides.id ?? 'tender-1',
    name: overrides.name ?? 'Przetarg Testowy',
    contractingAuthority: overrides.contractingAuthority ?? 'Gmina Testowa',
    resolutionDate: overrides.resolutionDate ?? '2026-05-10',
    status: overrides.status ?? 'announced',
    priceBasis: overrides.priceBasis ?? 'net',
    bidders: overrides.bidders ?? [
      { id: 'b-1', name: 'Nasza Firma', price: 50000, isOurs: true, companyId: 'comp-zw' },
    ],
    createdAt: '2026-05-01T10:00:00.000Z',
    createdBy: 'u-1',
    updatedAt: '2026-05-01T10:00:00.000Z',
    revision: 1,
    ...overrides,
  };
}

describe('P123: globalne limity VAT, termin płatności i przetargi', () => {
  const servers: TestServerContext[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const ctx = servers.pop();
      if (ctx) await ctx.close();
    }
  });

  it('migracja jednorazowa per-firma -> globalny wybiera maksimum dla roku i nie usuwa starych pól', () => {
    const state: any = {
      companies: [
        makeCompany({
          id: 'c1',
          vatExemptionLimits: [
            { year: 2025, limitPln: 200000 },
            { year: 2026, limitPln: 240000 },
          ],
        }),
        makeCompany({
          id: 'c2',
          vatExemptionLimits: [
            { year: 2025, limitPln: 220000 },
            { year: 2027, limitPln: 250000 },
          ],
        }),
      ],
      serverSettings: {},
    };

    const res = migrateLegacyCompanyVatLimits(state);
    expect(res.changed).toBe(true);
    expect(res.limits).toEqual([
      { year: 2025, limitPln: 220000 },
      { year: 2026, limitPln: 240000 },
      { year: 2027, limitPln: 250000 },
    ]);
    expect(state.serverSettings.vatExemptionLimits).toEqual(res.limits);
    // Pola legacy na firmach pozostają nienaruszone
    expect(state.companies[0].vatExemptionLimits).toHaveLength(2);
    expect(state.companies[1].vatExemptionLimits).toHaveLength(2);

    // Ponowne uruchomienie nie nadpisuje
    const second = migrateLegacyCompanyVatLimits(state);
    expect(second.changed).toBe(false);

    // Jawnie pusta tablica [] nie uruchamia ponownej migracji
    state.serverSettings.vatExemptionLimits = [];
    const cleared = migrateLegacyCompanyVatLimits(state);
    expect(cleared.changed).toBe(false);
    expect(cleared.limits).toEqual([]);
  });

  it('reguła przypisania roku i podziału zafakturowane/planowane (bez użycia paidAt)', () => {
    const company = makeCompany({ id: 'comp-zw', vatPayer: false });
    const today = '2026-06-15';

    // paidAt w 2027 NIE zmienia roku — decyduje dueDate transzy (2026-12-31)
    const trancheBoundaryPaid: PaymentTranche = {
      id: 't1',
      title: 'Transza 1',
      amountNet: 10000,
      amountGross: 10000,
      dueDate: '2026-12-31',
      isPaid: true,
      paidAt: '2027-01-05',
      paidAmount: 9500,
    };
    const trancheNextYear: PaymentTranche = {
      id: 't2',
      title: 'Transza 2',
      amountNet: 15000,
      amountGross: 15000,
      dueDate: '2027-01-01',
      isPaid: false,
    };
    const trancheNoDueDate: PaymentTranche = {
      id: 't3',
      title: 'Transza bez terminu',
      amountNet: 5000,
      amountGross: 5000,
      isPaid: false,
    };
    const trancheOverdue: PaymentTranche = {
      id: 't4',
      title: 'Zaległa',
      amountNet: 3000,
      amountGross: 3000,
      dueDate: '2026-06-15',
      isPaid: false,
    };
    const trancheSkipped: PaymentTranche = {
      id: 't5',
      title: 'Pominięta',
      amountNet: 99999,
      amountGross: 99999,
      dueDate: '2026-06-01',
      isPaid: false,
      isSkipped: true,
    };

    const projWithTranches = makeProject({
      id: 'p-tranches',
      key: '2025-Z_1',
      startDate: '2025-02-01',
      dueDate: '2028-03-01',
      projectValue: 999999, // ignorowane, bo projekt ma transze
      paymentTranches: [
        trancheBoundaryPaid,
        trancheNextYear,
        trancheNoDueDate,
        trancheOverdue,
        trancheSkipped,
      ],
    });

    expect(getRevenueYearForTranche(trancheBoundaryPaid, projWithTranches)).toBe(2026);
    expect(getRevenueYearForTranche(trancheNextYear, projWithTranches)).toBe(2027);
    expect(getRevenueYearForTranche(trancheNoDueDate, projWithTranches)).toBe(2028);
    expect(getRevenueYearForTranche(trancheSkipped, projWithTranches)).toBeNull();

    // Projekt bez transz: rok z project.dueDate, fallback do extractProjectYear
    const projNoTranchesPastDue = makeProject({
      id: 'p-no-tranches-1',
      key: '2025-Z_2',
      dueDate: '2026-05-01',
      projectValue: 20000,
      isArchived: true, // archiwum jest wliczane
    });
    const projNoTranchesNoDue = makeProject({
      id: 'p-no-tranches-2',
      key: '2026-Z_3',
      dueDate: '',
      startDate: '2026-08-01',
      projectValue: 7000,
    });
    const projDemo = makeProject({
      id: 'p-demo',
      isDemo: true,
      dueDate: '2026-04-01',
      projectValue: 50000,
    });
    const projTrash = {
      ...makeProject({ id: 'p-trash', dueDate: '2026-04-01', projectValue: 50000 }),
      inTrash: true,
    } as Project;
    const projOtherCompany = makeProject({
      id: 'p-other',
      companyId: 'comp-other',
      dueDate: '2026-04-01',
      projectValue: 50000,
    });

    const breakdown = computeCompanyRevenueBreakdownByYear(
      [
        projWithTranches,
        projNoTranchesPastDue,
        projNoTranchesNoDue,
        projDemo,
        projTrash,
        projOtherCompany,
      ],
      company,
      today
    );

    expect(breakdown[2026]).toEqual({
      invoicedPln: 32500, // 9500 (paidAmount) + 3000 (dueDate == today) + 20000 (archived, dueDate <= today)
      plannedPln: 7000, // bez dueDate
      totalPln: 39500,
    });
    expect(breakdown[2027]).toEqual({
      invoicedPln: 0,
      plannedPln: 15000,
      totalPln: 15000,
    });
    expect(breakdown[2028]).toEqual({
      invoicedPln: 0,
      plannedPln: 5000,
      totalPln: 5000,
    });

    expect(computeCompanyRevenueByYear([projWithTranches], company, today)).toEqual({
      2026: 12500,
      2027: 15000,
      2028: 5000,
    });
  });

  it('ignoruje firmy VAT oraz lata bez globalnego limitu; ignoruje legacy company.vatExemptionLimits', () => {
    const exempt = makeCompany({
      id: 'c-zw',
      vatPayer: false,
      vatExemptionLimits: [{ year: 2025, limitPln: 999999 }], // musi być zignorowane
    });
    const payer = makeCompany({
      id: 'c-vat',
      vatPayer: true,
    });
    const proj = makeProject({
      id: 'p1',
      companyId: 'c-zw',
      dueDate: '2026-05-01',
      projectValue: 100000,
    });
    const projPayer = makeProject({
      id: 'p2',
      companyId: 'c-vat',
      dueDate: '2026-05-01',
      projectValue: 300000,
    });
    const globalLimits = [{ year: 2026, limitPln: 240000 }];

    const summary = computeVatLimitSummary([proj, projPayer], [exempt, payer], globalLimits, '2026-06-01');
    expect(summary).toHaveLength(1);
    expect(summary[0].companyId).toBe('c-zw');
    expect(summary[0].year).toBe(2026);
    expect(summary[0].limitPln).toBe(240000);
    expect(summary[0].invoicedPln).toBe(100000);
    expect(summary[0].plannedPln).toBe(0);
    expect(summary[0].usedPln).toBe(100000);
    expect(summary[0].remainingPln).toBe(140000);

    // Bez globalnego limitu na 2025 -> limitPln null nawet jeśli firma ma legacy pole
    const usage2025 = computeVatLimitUsage([proj], exempt, 2025, globalLimits, '2026-06-01');
    expect(usage2025.limitPln).toBeNull();
    expect(usage2025.exceeded).toBe(false);

    const projected = computeProjectedLimitUsage(
      [proj],
      exempt,
      2026,
      160000,
      undefined,
      globalLimits,
      '2026-06-01'
    );
    expect(projected.willExceed).toBe(true);
    expect(projected.shortfallPln).toBe(20000);
  });

  it('selectVatLimitYearsToShow zachowuje rok poprzedni, bieżący oraz przyszłe tylko z planem/przetargami', () => {
    const rows = [
      { ...buildUsageFromBreakdownAndLimit(2024, 100, 0, 200000), tendersPln: 0 },
      { ...buildUsageFromBreakdownAndLimit(2025, 100, 0, 200000), tendersPln: 0 },
      { ...buildUsageFromBreakdownAndLimit(2026, 0, 0, 240000), tendersPln: 0 },
      { ...buildUsageFromBreakdownAndLimit(2027, 0, 0, 240000), tendersPln: 0 },
      { ...buildUsageFromBreakdownAndLimit(2028, 0, 1000, 240000), tendersPln: 0 },
      { ...buildUsageFromBreakdownAndLimit(2029, 0, 0, 240000), tendersPln: 500 },
      { ...buildUsageFromBreakdownAndLimit(2025, 0, 0, null), tendersPln: 0 },
    ];
    const selected = selectVatLimitYearsToShow(rows, 2026);
    expect(selected.map((r) => `${r.year}:${r.limitPln}`)).toEqual([
      '2025:200000',
      '2026:240000',
      '2028:240000',
      '2029:240000',
    ]);
  });

  it('przetargi: plannedPayments, reszta w executionDate, ostrzeżenie, brak podwójnego liczenia i symulacja', () => {
    const exempt = makeCompany({ id: 'c-zw', vatPayer: false });
    const payer = makeCompany({ id: 'c-vat', vatPayer: true });
    const vatRates = [{ id: 'v23', value: 23, label: '23%', name: '23%', rate: 23, isDefault: true, isSystem: true }];

    const tenderWithSchedule = makeTender({
      id: 't-sched',
      status: 'announced',
      executionDate: '2027-02-15',
      plannedPayments: [{ id: 'pp1', title: 'Zaliczka', amount: 20000, dueDate: '2026-10-01' }],
      bidders: [{ id: 'b1', name: 'ZW', price: 50000, isOurs: true, companyId: 'c-zw' }],
    });
    const revSched = getTenderRevenueEntries(tenderWithSchedule, [exempt, payer], vatRates);
    expect(revSched.warnings).toEqual([]);
    expect(revSched.entries).toEqual([
      { date: '2026-10-01', amountNet: 20000 },
      { date: '2027-02-15', amountNet: 30000 },
    ]);

    const tenderNoExecDate = makeTender({
      id: 't-no-exec',
      status: 'resolved',
      winnerBidderId: 'b1',
      resolutionDate: '2026-09-20',
      bidders: [{ id: 'b1', name: 'ZW', price: 40000, isOurs: true, companyId: 'c-zw' }],
    });
    const revNoExec = getTenderRevenueEntries(tenderNoExecDate, [exempt, payer], vatRates);
    expect(revNoExec.warnings).toEqual([MISSING_EXECUTION_DATE_WARNING]);
    expect(revNoExec.entries).toEqual([{ date: '2026-09-20', amountNet: 40000 }]);

    // Płatnik VAT z priceBasis: gross -> przeliczenie na netto
    const tenderPayerGross = makeTender({
      id: 't-vat',
      status: 'announced',
      priceBasis: 'gross',
      executionDate: '2026-11-01',
      bidders: [{ id: 'b1', name: 'VAT', price: 12300, isOurs: true, companyId: 'c-vat' }],
    });
    expect(getTenderRevenueEntries(tenderPayerGross, [exempt, payer], vatRates).entries).toEqual([
      { date: '2026-11-01', amountNet: 10000 },
    ]);

    // Wykluczenia: linkedProjectId, cancelled, przegrany, zdyskwalifikowany
    const tenderLinked = makeTender({ id: 't-linked', linkedProjectId: 'p-1' });
    const tenderCancelled = makeTender({ id: 't-cancel', status: 'cancelled' });
    const tenderLost = makeTender({
      id: 't-lost',
      status: 'resolved',
      winnerBidderId: 'b-other',
      bidders: [
        { id: 'b-1', name: 'ZW', price: 50000, isOurs: true, companyId: 'c-zw' },
        { id: 'b-other', name: 'Obcy', price: 49000, isOurs: false },
      ],
    });
    const tenderDisq = makeTender({
      id: 't-disq',
      status: 'announced',
      bidders: [{ id: 'b-1', name: 'ZW', price: 50000, isOurs: true, companyId: 'c-zw', isDisqualified: true }],
    });

    expect(matchActiveTenderForVatLimit(tenderLinked, [exempt]).active).toBe(false);
    expect(matchActiveTenderForVatLimit(tenderCancelled, [exempt]).active).toBe(false);
    expect(matchActiveTenderForVatLimit(tenderLost, [exempt]).active).toBe(false);
    expect(matchActiveTenderForVatLimit(tenderDisq, [exempt]).active).toBe(false);

    const existingProject = makeProject({
      id: 'p-exist',
      companyId: 'c-zw',
      dueDate: '2026-04-01',
      projectValue: 180000,
    });
    const limits = [{ year: 2026, limitPln: 240000 }];

    const sim = simulateVatLimit({
      companyId: 'c-zw',
      extraEntries: [{ date: '2026-11-10', amountNet: 15000 }],
      todayIso: '2026-06-15',
      projects: [existingProject],
      tenders: [tenderWithSchedule, tenderNoExecDate, tenderLinked, tenderCancelled, tenderLost, tenderDisq],
      companies: [exempt, payer],
      limits,
      vatRates,
    });

    const row2026 = sim.find((r) => r.year === 2026)!;
    expect(row2026.invoicedPln).toBe(180000);
    expect(row2026.plannedPln).toBe(0);
    expect(row2026.tendersPln).toBe(60000); // 20000 (t-sched) + 40000 (t-no-exec)
    expect(row2026.extraPln).toBe(15000);
    expect(row2026.remainingBefore).toBe(0);
    expect(row2026.remainingAfter).toBe(-15000);
    expect(row2026.willExceed).toBe(true);
    expect(row2026.shortfallPln).toBe(15000);
    expect(row2026.warnings).toContain(MISSING_EXECUTION_DATE_WARNING);

    // Wykluczenie projektu i przetargu
    const simExcluded = simulateVatLimit({
      companyId: 'c-zw',
      extraEntries: [{ date: '2026-11-10', amountNet: 10000 }],
      excludeProjectId: 'p-exist',
      excludeTenderId: 't-no-exec',
      todayIso: '2026-06-15',
      projects: [existingProject],
      tenders: [tenderWithSchedule, tenderNoExecDate],
      companies: [exempt, payer],
      limits,
      vatRates,
    });
    const rowEx2026 = simExcluded.find((r) => r.year === 2026)!;
    expect(rowEx2026.invoicedPln).toBe(0);
    expect(rowEx2026.tendersPln).toBe(20000);
    expect(rowEx2026.willExceed).toBe(false);
    expect(rowEx2026.shortfallPln).toBe(0);

    const usageRows = computeVatLimitUsageWithTenders({
      projects: [existingProject],
      tenders: [tenderWithSchedule, tenderNoExecDate],
      companies: [exempt, payer],
      limits,
      vatRates,
      todayIso: '2026-06-15',
    });
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0].usedPln).toBe(240000);
    expect(usageRows[0].tendersPln).toBe(60000);
    expect(usageRows[0].exceeded).toBe(false);
  });

  it('walidacja i kopiowanie executionDate oraz plannedPayments z przetargu do projektu', () => {
    const exempt = makeCompany({ id: 'c-zw', vatPayer: false });
    const payer = makeCompany({ id: 'c-vat', vatPayer: true });
    const vatRates = [{ id: 'v23', value: 23, label: '23%', name: '23%', rate: 23, isDefault: true, isSystem: true }];

    const invalidSum = validateTenderWritePayload(
      {
        name: 'Za duża suma płatności',
        contractingAuthority: 'Gmina X',
        resolutionDate: '2026-06-01',
        executionDate: '2026-12-01',
        status: 'announced',
        priceBasis: 'net',
        bidders: [{ id: 'b1', name: 'Nasza', price: 1000, isOurs: true, companyId: 'c-zw' }],
        plannedPayments: [
          { id: 'pp1', title: 'R1', amount: 600, dueDate: '2026-08-01' },
          { id: 'pp2', title: 'R2', amount: 401, dueDate: '2026-09-01' },
        ],
      },
      { mode: 'create', callerId: 'u-1', companies: [exempt, payer] }
    );
    expect(invalidSum.ok).toBe(false);
    expect(invalidSum.field).toBe('plannedPayments');

    const validRes = validateTenderWritePayload(
      {
        name: 'Poprawny harmonogram',
        contractingAuthority: 'Gmina X',
        resolutionDate: '2026-06-01',
        executionDate: '2026-12-15',
        status: 'resolved',
        winnerBidderId: 'b1',
        priceBasis: 'gross',
        bidders: [{ id: 'b1', name: 'Nasza', price: 12300, isOurs: true, companyId: 'c-vat' }],
        plannedPayments: [{ id: 'pp1', title: 'Etap 1', amount: 6150, dueDate: '2026-09-01' }],
      },
      { mode: 'create', callerId: 'u-1', companies: [exempt, payer] }
    );
    expect(validRes.ok).toBe(true);
    const tender = validRes.tender!;

    const builtPayer = buildProjectFromTender({
      tender,
      body: { startDate: '2026-07-01' },
      projects: [],
      trashedProjects: [],
      companies: [exempt, payer],
      callerId: 'u-1',
      vatRates,
    });
    expect(builtPayer.ok).toBe(true);
    if (builtPayer.ok) {
      expect(builtPayer.project.dueDate).toBe('2026-12-15');
      expect(builtPayer.project.paymentTranches).toHaveLength(2);
      expect(builtPayer.project.paymentTranches![0]).toMatchObject({
        title: 'Etap 1',
        amountNet: 5000,
        amountGross: 6150,
        dueDate: '2026-09-01',
        isPaid: false,
      });
      expect(builtPayer.project.paymentTranches![1]).toMatchObject({
        title: 'Pozostała kwota',
        amountNet: 5000,
        amountGross: 6150,
        dueDate: '2026-12-15',
        isPaid: false,
      });
    }

    // Firma zwolniona z VAT + jawne body.dueDate ma priorytet nad executionDate
    const exemptTender: Tender = {
      ...tender,
      priceBasis: 'net',
      bidders: [{ id: 'b1', name: 'Nasza ZW', price: 10000, isOurs: true, companyId: 'c-zw' }],
      plannedPayments: [{ id: 'pp1', title: 'Zaliczka', amount: 4000, dueDate: '2026-09-01' }],
    };
    const builtExempt = buildProjectFromTender({
      tender: exemptTender,
      body: { startDate: '2026-07-01', dueDate: '2027-01-31' },
      projects: [],
      trashedProjects: [],
      companies: [exempt, payer],
      callerId: 'u-1',
      vatRates,
    });
    expect(builtExempt.ok).toBe(true);
    if (builtExempt.ok) {
      expect(builtExempt.project.dueDate).toBe('2027-01-31');
      expect(builtExempt.project.paymentTranches).toHaveLength(2);
      expect(builtExempt.project.paymentTranches![1]).toMatchObject({
        title: 'Pozostała kwota',
        amountNet: 6000,
        amountGross: 6000,
        dueDate: '2026-12-15',
      });
    }
  });

  it('trasy /api/vat-limits, /simulate, /usage: uprawnienia, If-Match, audyt, ignorowanie pola firmy i zachowanie przy imporcie', async () => {
    const ctx = await startServer();
    servers.push(ctx);
    const { cookie: adminCookie } = await setupAdmin(ctx.baseUrl);

    // Utworzenie firmy zwolnionej z VAT — vatExemptionLimits w payloadzie jest akceptowane, ale ignorowane
    const compRes = await fetch(`${ctx.baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Biuro Zwolnione',
        letter: 'Z',
        vatPayer: false,
        vatExemptionLimits: [{ year: 2026, limitPln: 111111 }],
      }),
    });
    expect(compRes.status).toBe(201);
    const compData = await compRes.json();
    expect(compData.company.vatExemptionLimits).toBeUndefined();
    const companyId = compData.company.id as string;

    const pm = await createUserAndLogin(ctx.baseUrl, adminCookie, {
      name: 'Kierownik',
      email: 'pm.p123@pracownia.pl',
      role: 'project_manager',
    });
    const viewer = await createUserAndLogin(ctx.baseUrl, adminCookie, {
      name: 'Obserwator',
      email: 'viewer.p123@pracownia.pl',
      role: 'viewer',
    });

    // GET /api/state nie zawiera serverSettings
    const stateRes = await fetch(`${ctx.baseUrl}/api/state`, {
      headers: { Cookie: adminCookie },
    });
    const stateJson = await stateRes.json();
    expect(stateJson.state.serverSettings).toBeUndefined();

    // PUT /api/vat-limits: PM -> 403
    const pmPutRes = await fetch(`${ctx.baseUrl}/api/vat-limits`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: pm.cookie },
      body: JSON.stringify({ limits: [{ year: 2026, limitPln: 240000 }] }),
    });
    expect(pmPutRes.status).toBe(403);

    // PUT /api/vat-limits: Admin OK + sprawdzenie If-Match
    const getBefore = await fetch(`${ctx.baseUrl}/api/vat-limits`, {
      headers: { Cookie: adminCookie },
    });
    expect(getBefore.status).toBe(200);
    const beforeData = await getBefore.json();

    const adminPutRes = await fetch(`${ctx.baseUrl}/api/vat-limits`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': String(beforeData.revision),
      },
      body: JSON.stringify({ limits: [{ year: 2026, limitPln: 240000 }] }),
    });
    expect(adminPutRes.status).toBe(200);
    const putData = await adminPutRes.json();
    expect(putData.limits).toEqual([{ year: 2026, limitPln: 240000 }]);

    // Konflikt wersji 409
    const conflictRes = await fetch(`${ctx.baseUrl}/api/vat-limits`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': String(beforeData.revision),
      },
      body: JSON.stringify({ limits: [{ year: 2026, limitPln: 250000 }] }),
    });
    expect(conflictRes.status).toBe(409);

    // Audit log zawiera vat_limits_changed
    const logRes = await fetch(`${ctx.baseUrl}/api/security/events`, {
      headers: { Cookie: adminCookie },
    });
    if (logRes.ok) {
      const logJson = await logRes.json();
      const events = Array.isArray(logJson.events) ? logJson.events : [];
      expect(events.some((e: any) => e.type === 'vat_limits_changed')).toBe(true);
    }

    // Utworzenie projektu i przetargu po stronie serwera
    const projRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Limitowy',
        companyId,
        startDate: '2026-01-10',
        dueDate: '2026-06-01',
        projectValue: 100000,
      }),
    });
    expect(projRes.status).toBe(201);

    const tenderRes = await fetch(`${ctx.baseUrl}/api/tenders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Przetarg Limitowy',
        contractingAuthority: 'Gmina Test',
        resolutionDate: '2026-05-01',
        executionDate: '2026-10-01',
        status: 'announced',
        priceBasis: 'net',
        bidders: [{ id: 'b1', name: 'Biuro ZW', price: 90000, isOurs: true, companyId }],
      }),
    });
    expect(tenderRes.status).toBe(201);

    // Symulacja: viewer -> 403, pm -> 200 (na pełnym stanie serwera)
    const viewerSim = await fetch(`${ctx.baseUrl}/api/vat-limits/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: viewer.cookie },
      body: JSON.stringify({
        companyId,
        entries: [{ date: '2026-11-01', amountNet: 60000 }],
      }),
    });
    expect(viewerSim.status).toBe(403);

    const pmSim = await fetch(`${ctx.baseUrl}/api/vat-limits/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: pm.cookie },
      body: JSON.stringify({
        companyId,
        entries: [{ date: '2026-11-01', amountNet: 60000 }],
      }),
    });
    expect(pmSim.status).toBe(200);
    const simData = await pmSim.json();
    const row2026 = simData.rows.find((r: any) => r.year === 2026);
    expect(row2026.limitPln).toBe(240000);
    expect(row2026.tendersPln).toBe(90000);
    expect(row2026.extraPln).toBe(60000);
    expect(row2026.willExceed).toBe(true);
    expect(row2026.shortfallPln).toBe(10000);

    // GET /api/vat-limits/usage
    const viewerUsage = await fetch(`${ctx.baseUrl}/api/vat-limits/usage`, {
      headers: { Cookie: viewer.cookie },
    });
    expect(viewerUsage.status).toBe(403);

    const pmUsage = await fetch(`${ctx.baseUrl}/api/vat-limits/usage?companyId=${companyId}`, {
      headers: { Cookie: pm.cookie },
    });
    expect(pmUsage.status).toBe(200);
    const usageData = await pmUsage.json();
    expect(usageData.rows).toHaveLength(1);
    expect(usageData.rows[0].companyId).toBe(companyId);
    expect(usageData.rows[0].tendersPln).toBe(90000);
    expect(usageData.rows[0].usedPln).toBe(190000);

    // POST /api/state zachowuje serverSettings.vatExemptionLimits
    const curStateRes = await fetch(`${ctx.baseUrl}/api/state`, {
      headers: { Cookie: adminCookie },
    });
    const curState = (await curStateRes.json()).state;
    const importRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': String(curState.revision),
      },
      body: JSON.stringify({
        ...curState,
        serverSettings: { vatExemptionLimits: [{ year: 2026, limitPln: 999 }] },
      }),
    });
    expect(importRes.status).toBe(200);

    const afterImportLimits = await fetch(`${ctx.baseUrl}/api/vat-limits`, {
      headers: { Cookie: adminCookie },
    });
    expect((await afterImportLimits.json()).limits).toEqual([{ year: 2026, limitPln: 240000 }]);
  });

  it('serverImports: pliki osiągalne z serwera nie importują React ani paczek UI', () => {
    const analysis = analyzeServerImportGraph();
    expect(analysis.violations).toEqual([]);
    const vatLimitFiles = [
      path.resolve(__dirname, '../utils/vatLimit.ts'),
      path.resolve(__dirname, '../utils/vatLimitTenders.ts'),
      path.resolve(__dirname, '../server/routes/vatLimits.ts'),
      path.resolve(__dirname, '../utils/tenders.ts'),
    ];
    expect(findForbiddenUiPackageImports(vatLimitFiles)).toEqual([]);
  });
});
