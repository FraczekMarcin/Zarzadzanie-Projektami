import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { createApp, type CreateAppOptions } from '../../server.js';
import type { Company, PaymentTranche, Project, User } from '../types/index.js';
import {
  VAT_LIMIT_MAX_PLN,
  VAT_LIMIT_MAX_YEARS,
  computeCompanyRevenueByYear,
  computeProjectedLimitUsage,
  computeVatLimitSummary,
  computeVatLimitUsage,
  getRevenueYearForTranche,
  sanitizeVatExemptionLimits,
  validateVatExemptionLimits,
} from '../utils/vatLimit.js';
import { normalizeStateStructure } from '../utils/stateStore.js';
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
  const dataDir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p113-'));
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
      name: 'Administrator Główny',
      email: 'admin.vat@pracownia.pl',
      password: ADMIN_PASS,
    }),
  });
  expect(res.status).toBe(200);
  const data = await res.json();
  return { cookie: extractSessionCookie(res), user: data.user as User };
}

async function createAndLoginUser(
  baseUrl: string,
  adminCookie: string,
  params: { name: string; email: string; role: 'project_manager' | 'developer' | 'viewer' }
) {
  const createRes = await fetch(`${baseUrl}/api/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({
      name: params.name,
      email: params.email,
      role: params.role,
      password: USER_PASS,
    }),
  });
  expect(createRes.status).toBe(200);
  const created = await createRes.json();

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: params.email, password: USER_PASS }),
  });
  expect(loginRes.status).toBe(200);
  return { cookie: extractSessionCookie(loginRes), user: created.user as User };
}

function makeBaseProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'p-1',
    key: '2026-1_A',
    companyId: 'c-zw',
    name: 'Projekt testowy',
    description: '',
    priority: 'normal',
    status: 'active',
    startDate: '2026-02-10',
    dueDate: '2026-11-30',
    durationDays: 290,
    progress: 0,
    memberIds: [],
    color: '#1D4ED8',
    ...overrides,
  };
}

describe('Zadanie P113 – roczny limit przychodu firmy zwolnionej z VAT', () => {
  let ctx: TestServerContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('1. Walidacja limitów: typy, zakresy lat i kwot, grosze, duplikaty lat, maks. 30 lat i nieznane klucze', () => {
    // Poprawne dane brzegowe (sortowanie po roku)
    const okRes = validateVatExemptionLimits([
      { year: 2100, limitPln: VAT_LIMIT_MAX_PLN },
      { year: 2000, limitPln: 0.01 },
      { year: 2026, limitPln: 200000.5 },
    ]);
    expect(okRes.valid).toBe(true);
    expect(okRes.limits).toEqual([
      { year: 2000, limitPln: 0.01 },
      { year: 2026, limitPln: 200000.5 },
      { year: 2100, limitPln: 999999999.99 },
    ]);

    // Pusta tablica -> poprawna (oznacza brak limitów)
    expect(validateVatExemptionLimits([])).toEqual({ valid: true, limits: [] });

    // Dokładnie 30 lat -> OK; 31 lat -> błąd
    const thirty = Array.from({ length: VAT_LIMIT_MAX_YEARS }, (_, idx) => ({
      year: 2001 + idx,
      limitPln: 200000,
    }));
    expect(validateVatExemptionLimits(thirty).valid).toBe(true);
    const thirtyOne = [...thirty, { year: 2035, limitPln: 200000 }];
    const overMaxRes = validateVatExemptionLimits(thirtyOne);
    expect(overMaxRes.valid).toBe(false);
    expect(overMaxRes.error).toContain('30');

    // Złe typy
    expect(validateVatExemptionLimits(null).valid).toBe(false);
    expect(validateVatExemptionLimits('2026').valid).toBe(false);
    expect(validateVatExemptionLimits([null]).valid).toBe(false);
    expect(validateVatExemptionLimits([{ year: '2026', limitPln: 200000 }]).valid).toBe(false);
    expect(validateVatExemptionLimits([{ year: 2026.5, limitPln: 200000 }]).valid).toBe(false);
    expect(validateVatExemptionLimits([{ year: 2026, limitPln: '200000' }]).valid).toBe(false);
    expect(validateVatExemptionLimits([{ year: 2026, limitPln: Number.NaN }]).valid).toBe(false);

    // Nieznane klucze w pozycji limitu
    const extraKeyRes = validateVatExemptionLimits([
      { year: 2026, limitPln: 200000, note: 'extra' },
    ]);
    expect(extraKeyRes.valid).toBe(false);
    expect(extraKeyRes.error).toContain('note');

    // Duplikat roku
    const dupRes = validateVatExemptionLimits([
      { year: 2026, limitPln: 200000 },
      { year: 2026, limitPln: 240000 },
    ]);
    expect(dupRes.valid).toBe(false);
    expect(dupRes.error).toContain('2026');

    // Zakresy lat (poza 2000–2100)
    expect(validateVatExemptionLimits([{ year: 1999, limitPln: 200000 }]).valid).toBe(false);
    expect(validateVatExemptionLimits([{ year: 2101, limitPln: 200000 }]).valid).toBe(false);

    // Zakresy kwot i grosze (>2 miejsca po przecinku)
    expect(validateVatExemptionLimits([{ year: 2026, limitPln: 0 }]).valid).toBe(false);
    expect(validateVatExemptionLimits([{ year: 2026, limitPln: -500 }]).valid).toBe(false);
    expect(validateVatExemptionLimits([{ year: 2026, limitPln: 1_000_000_000 }]).valid).toBe(false);
    expect(validateVatExemptionLimits([{ year: 2026, limitPln: 200000.123 }]).valid).toBe(false);
    expect(validateVatExemptionLimits([{ year: 2026, limitPln: 0.001 }]).valid).toBe(false);
    expect(validateVatExemptionLimits([{ year: 2026, limitPln: 200000.12 }]).valid).toBe(true);

    // Sanitizacja przy imporcie odrzuca niepoprawne wpisy i duplikaty, ale zachowuje poprawne
    expect(
      sanitizeVatExemptionLimits([
        { year: 1999, limitPln: 100 },
        { year: 2026, limitPln: 240000.55 },
        { year: 2026, limitPln: 100 },
        { year: 2025, limitPln: 200000.123 },
        { year: 2024, limitPln: 200000 },
      ])
    ).toEqual([
      { year: 2024, limitPln: 200000 },
      { year: 2026, limitPln: 240000.55 },
    ]);
    expect(sanitizeVatExemptionLimits([])).toBeUndefined();
  });

  it('2. Przypisanie przychodu do roku, granica 31.12/01.01, brak transz, transze pominięte, bez demo/kosza i z archiwum', () => {
    const companyZw: Company = {
      id: 'c-zw',
      name: 'Pracownia ZW',
      letter: 'Z',
      isActive: true,
      vatPayer: false,
      vatExemptionBasis: 'art. 113 ust. 1',
      vatExemptionLimits: [
        { year: 2025, limitPln: 200000 },
        { year: 2026, limitPln: 240000 },
      ],
    };

    // getRevenueYearForTranche: paidAt > dueDate > rok projektu; pominięta -> null; granica roku 31.12 / 01.01
    const baseProj = makeBaseProject({ key: '2024-5_Z', startDate: '2024-05-01' });
    expect(
      getRevenueYearForTranche(
        { id: 't1', title: 'R1', amountNet: 1000, amountGross: 1000, dueDate: '2026-01-01', paidAt: '2025-12-31', isPaid: true },
        baseProj
      )
    ).toBe(2025);
    expect(
      getRevenueYearForTranche(
        { id: 't2', title: 'R2', amountNet: 1000, amountGross: 1000, dueDate: '2026-01-01', isPaid: false },
        baseProj
      )
    ).toBe(2026);
    expect(
      getRevenueYearForTranche(
        { id: 't3', title: 'R3', amountNet: 1000, amountGross: 1000, isPaid: false },
        baseProj
      )
    ).toBe(2024);
    expect(
      getRevenueYearForTranche(
        { id: 't4', title: 'R4', amountNet: 1000, amountGross: 1000, dueDate: '2026-06-01', paidAt: '2026-05-01', isPaid: false, isSkipped: true },
        baseProj
      )
    ).toBeNull();

    // Projekt z transzami: NIE liczy podwójnie projectValue ani quotations; pominięte transze wyłączone
    const projWithTranches = makeBaseProject({
      id: 'p-tranches',
      key: '2025-1_Z',
      projectValue: 999999, // nie powinno być liczone osobno, bo są transze!
      projectValueGross: 999999,
      paymentTranches: [
        { id: 'a1', title: 'Koniec roku', amountNet: 50000.1, amountGross: 50000.1, dueDate: '2026-01-15', paidAt: '2025-12-31', isPaid: true },
        { id: 'a2', title: 'Nowy rok', amountNet: 60000.2, amountGross: 60000.2, dueDate: '2026-01-01', isPaid: false },
        { id: 'a3', title: 'Pominięta', amountNet: 80000, amountGross: 80000, dueDate: '2026-03-01', isPaid: false, isSkipped: true },
        { id: 'a4', title: 'Fallback roku projektu', amountNet: 10000.05, amountGross: 10000.05, isPaid: false },
      ] satisfies PaymentTranche[],
    });

    // Projekt bez transz (nawet zarchiwizowany -> WLICZANY), ze starym VAT 23% w polach -> w ZW liczone netto (= brutto ZW)
    const projArchivedNoTranches = makeBaseProject({
      id: 'p-arch',
      key: '2026-2_Z',
      isArchived: true,
      projectValue: 40000.15,
      projectValueGross: 49200.18,
      projectVatRate: 23,
      quotations: [
        {
          id: 'q1',
          title: 'Aneks',
          type: 'przychod',
          isSelected: true,
          quantity: 1,
          unit: 'kpl',
          unitPriceNet: 5000,
          vatRate: 23,
          totalNet: 5000,
          totalGross: 6150,
          status: 'accepted',
        },
      ],
    });

    // Projekt DEMO -> WYKLUCZONY
    const projDemo = makeBaseProject({
      id: 'p-demo',
      key: '2026-99_Z',
      isDemo: true,
      projectValue: 500000,
      projectValueGross: 500000,
    });

    // Obiekt oznaczony jako w koszu -> WYKLUCZONY
    const projTrash = makeBaseProject({
      id: 'p-trash',
      key: '2026-88_Z',
      projectValue: 300000,
      projectValueGross: 300000,
    });
    (projTrash as any).inTrash = true;

    // Projekt innej firmy -> WYKLUCZONY
    const projOtherCompany = makeBaseProject({
      id: 'p-other',
      key: '2026-1_A',
      companyId: 'c-other',
      projectValue: 250000,
      projectValueGross: 250000,
    });

    const revByYear = computeCompanyRevenueByYear(
      [projWithTranches, projArchivedNoTranches, projDemo, projTrash, projOtherCompany],
      companyZw
    );

    expect(revByYear).toEqual({
      2025: 60000.15, // 50000.10 (paidAt 2025-12-31) + 10000.05 (fallback key 2025)
      2026: 105000.35, // 60000.20 (dueDate 2026-01-01) + 40000.15 + 5000 (archived)
    });
  });

  it('3. computeVatLimitUsage, computeProjectedLimitUsage, computeVatLimitSummary oraz ignorowanie limitów dla płatnika VAT', () => {
    const companyZw: Company = {
      id: 'c-zw',
      name: 'Pracownia ZW',
      letter: 'Z',
      isActive: true,
      vatPayer: false,
      vatExemptionLimits: [
        { year: 2025, limitPln: 200000 },
        { year: 2026, limitPln: 240000 },
        { year: 2027, limitPln: 240000 },
      ],
    };

    const projects: Project[] = [
      // 2025: równo na limicie (200 000 zł)
      makeBaseProject({
        id: 'p-2025',
        key: '2025-1_Z',
        projectValue: 200000,
        projectValueGross: 200000,
      }),
      // 2026: 180 000 + 80 000 = 260 000 (przekroczenie 240 000)
      makeBaseProject({
        id: 'p-2026-a',
        key: '2026-1_Z',
        projectValue: 180000,
        projectValueGross: 180000,
      }),
      makeBaseProject({
        id: 'p-2026-b',
        key: '2026-2_Z',
        projectValue: 80000,
        projectValueGross: 80000,
      }),
      // 2023: przychód bez skonfigurowanego limitu (100 000)
      makeBaseProject({
        id: 'p-2023',
        key: '2023-1_Z',
        projectValue: 100000,
        projectValueGross: 100000,
      }),
    ];

    // Równo na limicie -> remaining 0, percent 100, exceeded false
    const usage2025 = computeVatLimitUsage(projects, companyZw, 2025);
    expect(usage2025).toEqual({
      year: 2025,
      limitPln: 200000,
      usedPln: 200000,
      remainingPln: 0,
      percent: 100,
      exceeded: false,
    });

    // Przekroczenie -> remaining ujemne, exceeded true, percent zaokrąglony do 0.1
    const usage2026 = computeVatLimitUsage(projects, companyZw, 2026);
    expect(usage2026).toEqual({
      year: 2026,
      limitPln: 240000,
      usedPln: 260000,
      remainingPln: -20000,
      percent: 108.3,
      exceeded: true,
    });

    // Brak limitu dla 2023 -> limitPln/remainingPln/percent null, exceeded false
    const usage2023 = computeVatLimitUsage(projects, companyZw, 2023);
    expect(usage2023).toEqual({
      year: 2023,
      limitPln: null,
      usedPln: 100000,
      remainingPln: null,
      percent: null,
      exceeded: false,
    });

    // Rok z limitem (2027), bez przychodu
    const usage2027 = computeVatLimitUsage(projects, companyZw, 2027);
    expect(usage2027).toEqual({
      year: 2027,
      limitPln: 240000,
      usedPln: 0,
      remainingPln: 240000,
      percent: 0,
      exceeded: false,
    });

    // computeProjectedLimitUsage: nowy projekt w 2027 (250 000 > 240 000) -> willExceed: true, shortfallPln: 10 000
    const projNewExceed = computeProjectedLimitUsage(projects, companyZw, 2027, 250000);
    expect(projNewExceed).toEqual({
      year: 2027,
      limitPln: 240000,
      baseUsedPln: 0,
      addedRevenuePln: 250000,
      usedPln: 250000,
      remainingPln: -10000,
      percent: 104.2,
      exceeded: true,
      willExceed: true,
      shortfallPln: 10000,
    });

    // computeProjectedLimitUsage: edycja istniejącego projektu p-2026-b (80 000 -> 50 000 => 180 000 + 50 000 = 230 000 <= 240 000)
    const projEditOk = computeProjectedLimitUsage(projects, companyZw, 2026, 50000, 'p-2026-b');
    expect(projEditOk).toEqual({
      year: 2026,
      limitPln: 240000,
      baseUsedPln: 180000,
      addedRevenuePln: 50000,
      usedPln: 230000,
      remainingPln: 10000,
      percent: 95.8,
      exceeded: false,
      willExceed: false,
      shortfallPln: 0,
    });

    // Płatnik VAT z zachowanymi limitami ignoruje limity w usage, projected oraz summary
    const companyVat: Company = {
      ...companyZw,
      id: 'c-vat',
      name: 'Biuro VAT',
      letter: 'V',
      vatPayer: true,
    };
    const vatProject = makeBaseProject({
      id: 'p-vat',
      companyId: 'c-vat',
      key: '2026-1_V',
      projectValue: 500000,
      projectValueGross: 615000,
    });
    expect(computeVatLimitUsage([vatProject], companyVat, 2026)).toEqual({
      year: 2026,
      limitPln: null,
      usedPln: 500000,
      remainingPln: null,
      percent: null,
      exceeded: false,
    });
    expect(computeProjectedLimitUsage([vatProject], companyVat, 2026, 100000)).toMatchObject({
      limitPln: null,
      willExceed: false,
      exceeded: false,
      shortfallPln: 0,
    });

    // computeVatLimitSummary: tylko firmy zwolnione, lata z limitem lub z przychodem
    const summary = computeVatLimitSummary([...projects, vatProject], [companyZw, companyVat]);
    expect(summary.map((r) => [r.companyId, r.year, r.limitPln, r.usedPln, r.exceeded])).toEqual([
      ['c-zw', 2023, null, 100000, false],
      ['c-zw', 2025, 200000, 200000, false],
      ['c-zw', 2026, 240000, 260000, true],
      ['c-zw', 2027, 240000, 0, false],
    ]);
  });

  it('4. Integracja API: POST/PUT/PATCH/GET /api/companies, nieznane klucze, uprawnienia, zmiana na VAT, audyt, stare dane i import POST /api/state', async () => {
    // Stare dane bez pola vatExemptionLimits działają w normalizeStateStructure
    const migratedLegacy = normalizeStateStructure({
      revision: 1,
      companies: [{ id: 'old-zw', name: 'Stara ZW', letter: 'S', isActive: true, vatPayer: false }],
      projects: [],
      tasks: [],
      comments: [],
      users: [],
      activityLogs: [],
    });
    expect(migratedLegacy.companies?.[0]?.vatExemptionLimits).toBeUndefined();

    ctx = await startServer();
    const { baseUrl } = ctx;
    const admin = await setupAdmin(baseUrl);
    const pm = await createAndLoginUser(baseUrl, admin.cookie, {
      name: 'PM Kierownik',
      email: 'pm.vat@pracownia.pl',
      role: 'project_manager',
    });
    const devOwner = await createAndLoginUser(baseUrl, admin.cookie, {
      name: 'Dev Właściciel',
      email: 'dev.owner.vat@pracownia.pl',
      role: 'developer',
    });
    const devOther = await createAndLoginUser(baseUrl, admin.cookie, {
      name: 'Dev Obcy',
      email: 'dev.other.vat@pracownia.pl',
      role: 'developer',
    });
    const viewer = await createAndLoginUser(baseUrl, admin.cookie, {
      name: 'Obserwator',
      email: 'viewer.vat@pracownia.pl',
      role: 'viewer',
    });

    // Walidacja błędów na POST /api/companies
    const unknownTopKeyRes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({ name: 'Test', letter: 'A', unknownField: 123 }),
    });
    expect(unknownTopKeyRes.status).toBe(400);

    const unknownLimitKeyRes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        name: 'Test',
        letter: 'A',
        vatPayer: false,
        vatExemptionLimits: [{ year: 2026, limitPln: 240000, extra: true }],
      }),
    });
    expect(unknownLimitKeyRes.status).toBe(400);

    const dupYearRes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        name: 'Test',
        letter: 'A',
        vatPayer: false,
        vatExemptionLimits: [
          { year: 2026, limitPln: 200000 },
          { year: 2026, limitPln: 240000 },
        ],
      }),
    });
    expect(dupYearRes.status).toBe(400);

    // Poprawne utworzenie firmy z limitami (admin)
    const createRes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        name: 'Pracownia Mała ZW',
        letter: 'Z',
        nip: '525-000-11-22',
        address: 'ul. Projektowa 7',
        vatPayer: false,
        vatExemptionBasis: 'art. 113 ust. 1 ustawy o VAT',
        vatExemptionLimits: [
          { year: 2026, limitPln: 240000 },
          { year: 2025, limitPln: 200000 },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const createdCompany = (await createRes.json()).company as Company;
    expect(createdCompany.vatExemptionLimits).toEqual([
      { year: 2025, limitPln: 200000 },
      { year: 2026, limitPln: 240000 },
    ]);

    // Projekt przypisany do devOwner (aby zweryfikować RBAC dla właściciela projektu vs obcego)
    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        name: 'Projekt DevOwner',
        companyId: createdCompany.id,
        ownerId: devOwner.user.id,
      }),
    });
    expect(projRes.status).toBe(201);

    // Uprawnienia zapisu: tylko admin (PM / devOwner / devOther / viewer -> 403)
    for (const cookie of [pm.cookie, devOwner.cookie, devOther.cookie, viewer.cookie]) {
      const putDeny = await fetch(`${baseUrl}/api/companies/${createdCompany.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ vatExemptionLimits: [{ year: 2026, limitPln: 100 }] }),
      });
      expect(putDeny.status).toBe(403);
    }

    // RBAC GET /api/companies:
    // - admin i PM widzą wszystko łącznie z vatExemptionLimits
    const pmComp = (
      await (await fetch(`${baseUrl}/api/companies`, { headers: { Cookie: pm.cookie } })).json()
    ).companies.find((c: Company) => c.id === createdCompany.id);
    expect(pmComp.vatExemptionLimits).toEqual([
      { year: 2025, limitPln: 200000 },
      { year: 2026, limitPln: 240000 },
    ]);

    // - devOwner (właściciel projektu w firmie) widzi vatPayer, vatExemptionBasis i vatExemptionLimits (bez nip/address)
    const ownerComp = (
      await (await fetch(`${baseUrl}/api/companies`, { headers: { Cookie: devOwner.cookie } })).json()
    ).companies.find((c: Company) => c.id === createdCompany.id);
    expect(ownerComp.vatExemptionLimits).toEqual([
      { year: 2025, limitPln: 200000 },
      { year: 2026, limitPln: 240000 },
    ]);
    expect(ownerComp.nip).toBeUndefined();
    expect(ownerComp.address).toBeUndefined();

    // - devOther i viewer NIE widzą vatExemptionLimits
    for (const restrictedCookie of [devOther.cookie, viewer.cookie]) {
      const restrictedComp = (
        await (await fetch(`${baseUrl}/api/companies`, { headers: { Cookie: restrictedCookie } })).json()
      ).companies.find((c: Company) => c.id === createdCompany.id);
      expect(restrictedComp.vatExemptionLimits).toBeUndefined();
      expect(restrictedComp.vatPayer).toBeUndefined();
      expect(restrictedComp.nip).toBeUndefined();
    }

    // PUT /api/companies/:id: odrzuca nieznane klucze i błędne typy; zapisuje poprawną aktualizację
    const badPutKeyRes = await fetch(`${baseUrl}/api/companies/${createdCompany.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({ vatExemptionLimits: [{ year: 2026, limitPln: 240000 }], foo: 'bar' }),
    });
    expect(badPutKeyRes.status).toBe(400);

    const putUpdateRes = await fetch(`${baseUrl}/api/companies/${createdCompany.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        vatExemptionLimits: [
          { year: 2025, limitPln: 200000 },
          { year: 2026, limitPln: 240000.5 },
          { year: 2027, limitPln: 250000 },
        ],
      }),
    });
    expect(putUpdateRes.status).toBe(200);
    const updatedCompany = (await putUpdateRes.json()).company as Company;
    expect(updatedCompany.vatExemptionLimits).toEqual([
      { year: 2025, limitPln: 200000 },
      { year: 2026, limitPln: 240000.5 },
      { year: 2027, limitPln: 250000 },
    ]);

    // Zmiana na płatnika VAT (vatPayer: true) ZACHOWUJE limity (nie kasuje)
    const switchVatRes = await fetch(`${baseUrl}/api/companies/${createdCompany.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({ vatPayer: true }),
    });
    expect(switchVatRes.status).toBe(200);
    const switchedCompany = (await switchVatRes.json()).company as Company;
    expect(switchedCompany.vatPayer).toBe(true);
    expect(switchedCompany.vatExemptionLimits).toEqual([
      { year: 2025, limitPln: 200000 },
      { year: 2026, limitPln: 240000.5 },
      { year: 2027, limitPln: 250000 },
    ]);

    // Dziennik audytu odnotowuje zmianę limitów
    const secEvents = (
      await (await fetch(`${baseUrl}/api/security/events`, { headers: { Cookie: admin.cookie } })).json()
    ).events as Array<{ type: string; details?: Record<string, unknown> }>;
    const limitsAuditEvent = secEvents.find(
      (ev) => ev.type === 'company_updated' && ev.details?.vatExemptionLimitsChanged === true
    );
    expect(limitsAuditEvent).toBeDefined();
    expect(limitsAuditEvent?.details?.vatExemptionLimitsCount).toBe(3);

    // Import POST /api/state zachowuje i sanitizuje vatExemptionLimits oraz obsługuje stare firmy bez pola
    const stateRev = (
      await (await fetch(`${baseUrl}/api/state`, { headers: { Cookie: admin.cookie } })).json()
    ).state.revision;
    const importRes = await fetch(`${baseUrl}/api/state`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'If-Match': String(stateRev),
      },
      body: JSON.stringify({
        companies: [
          {
            id: 'imp-zw',
            name: 'Importowana ZW',
            letter: 'A',
            isActive: true,
            vatPayer: false,
            vatExemptionLimits: [
              { year: 2026, limitPln: 240000 },
              { year: 1995, limitPln: 1000 }, // poza zakresem -> odfiltrowany przy imporcie
            ],
          },
          {
            id: 'imp-legacy',
            name: 'Importowana Stara',
            letter: 'B',
            isActive: true,
          },
        ],
        projects: [],
        tasks: [],
      }),
    });
    expect(importRes.status).toBe(200);

    const importedCompanies = (
      await (await fetch(`${baseUrl}/api/companies`, { headers: { Cookie: admin.cookie } })).json()
    ).companies as Company[];
    const impZw = importedCompanies.find((c) => c.id === 'imp-zw')!;
    const impLegacy = importedCompanies.find((c) => c.id === 'imp-legacy')!;
    expect(impZw.vatExemptionLimits).toEqual([{ year: 2026, limitPln: 240000 }]);
    expect(impLegacy.vatExemptionLimits).toBeUndefined();
    expect(impLegacy.vatPayer).toBe(true);
  });

  it('5. serverImports: src/utils/vatLimit.ts znajduje się w grafie serwera i nie importuje react/react-dom/lucide-react', () => {
    const analysis = analyzeServerImportGraph();
    expect(analysis.sharedUtilsFiles).toContain('src/utils/vatLimit.ts');
    expect(analysis.violations).toEqual([]);

    const vatLimitPath = path.resolve(__dirname, '../utils/vatLimit.ts');
    const uiViolations = findForbiddenUiPackageImports([vatLimitPath]);
    expect(uiViolations).toEqual([]);
  });
});
