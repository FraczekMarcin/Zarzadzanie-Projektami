import { describe, it, expect, afterEach } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { createApp, type CreateAppOptions } from '../../server.js';
import type { Company, Project, Tender, VatExemptionLimit } from '../types/index.js';
import { addMoney } from '../utils/money.js';
import {
  computeCompanyRevenueBreakdownByYear,
  computeCompanyRevenueDetailsByYear,
} from '../utils/vatLimit.js';
import {
  computeVatLimitUsageWithTenders,
  type VatLimitUsageWithTendersRow,
} from '../utils/vatLimitTenders.js';
import { VatLimitBreakdownModal } from '../components/VatLimitBreakdownModal.js';

const TEST_APP_SECRET = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
const ADMIN_PASS = 'Jesien-Krakow-2026!Z';
const USER_PASS = 'Wiosna-Gdansk-2026!Q';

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
  const dataDir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p139-'));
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
      name: 'Administrator P139',
      email: 'admin.p139@pracownia.pl',
      password: ADMIN_PASS,
    }),
  });
  expect(res.status).toBe(200);
  return extractSessionCookie(res);
}

async function createAndLoginUser(
  baseUrl: string,
  adminCookie: string,
  params: {
    name: string;
    email: string;
    role: string;
    companyIds?: string[];
    permissionGrants?: string[];
  }
) {
  const createRes = await fetch(`${baseUrl}/api/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({
      name: params.name,
      email: params.email,
      password: USER_PASS,
      role: params.role,
    }),
  });
  expect(createRes.status).toBe(200);
  const created = await createRes.json();
  const userId = created.user.id as string;

  if (params.companyIds || params.permissionGrants) {
    const accessRes = await fetch(`${baseUrl}/api/admin/users/${userId}/access`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        ...(params.companyIds ? { companyIds: params.companyIds } : {}),
        ...(params.permissionGrants ? { permissionGrants: params.permissionGrants } : {}),
      }),
    });
    expect(accessRes.status).toBe(200);
  }

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: params.email, password: USER_PASS }),
  });
  expect(loginRes.status).toBe(200);
  return { userId, cookie: extractSessionCookie(loginRes) };
}

function makeCompany(overrides: Partial<Company> = {}): Company {
  return {
    id: overrides.id ?? 'comp-zw',
    name: overrides.name ?? 'Studio Zwolnione',
    letter: overrides.letter ?? 'Z',
    isActive: overrides.isActive ?? true,
    vatPayer: overrides.vatPayer ?? false,
    ...overrides,
  };
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: overrides.id ?? 'proj-1',
    key: overrides.key ?? 'Z-01/26',
    name: overrides.name ?? 'Projekt Testowy',
    companyId: overrides.companyId ?? 'comp-zw',
    status: overrides.status ?? 'active',
    dueDate: overrides.dueDate ?? '2026-06-15',
    startDate: overrides.startDate ?? '2026-01-10',
    ...overrides,
  } as Project;
}

function makeTender(overrides: Partial<Tender> = {}): Tender {
  return {
    id: overrides.id ?? 't-1',
    name: overrides.name ?? 'Przetarg Testowy',
    contractingAuthority: overrides.contractingAuthority ?? 'Gmina Testowa',
    resolutionDate: overrides.resolutionDate ?? '2026-05-01',
    executionDate: overrides.executionDate ?? '2026-10-01',
    status: overrides.status ?? 'announced',
    priceBasis: overrides.priceBasis ?? 'net',
    bidders: overrides.bidders ?? [{ id: 'b-1', name: 'Nasza', price: 45_000, isOurs: true }],
    createdAt: '2026-04-01T10:00:00.000Z',
    createdBy: 'u-1',
    updatedAt: '2026-04-01T10:00:00.000Z',
    revision: 1,
    ...overrides,
  };
}

describe('P139: rozbicie pozycji wykorzystania limitu przychodu VAT', () => {
  const servers: TestServerContext[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const ctx = servers.pop();
      if (ctx) await ctx.close();
    }
  });

  it('jednostkowo: suma items jest równa wartości wiersza i uwzględnia identyczne reguły co tabela', () => {
    const compZw = makeCompany({ id: 'c-zw', name: 'Pracownia ZW', letter: 'Z', vatPayer: false });
    const compOther = makeCompany({ id: 'c-other', name: 'Inna ZW', letter: 'I', vatPayer: false });
    const companies = [compZw, compOther];
    const limits: VatExemptionLimit[] = [{ year: 2026, limitPln: 200_000 }];
    const todayIso = '2026-06-01';

    const pTranches = makeProject({
      id: 'p-tr',
      key: 'Z-01/26',
      name: 'Budowa Szkoły',
      companyId: 'c-zw',
      paymentTranches: [
        {
          id: 'tr-1',
          title: 'I rata opłacona',
          amountNet: 30_000.1,
          amountGross: 30_000.1,
          dueDate: '2026-03-10',
          isPaid: true,
          paidAmount: 30_000.15,
        },
        {
          id: 'tr-2',
          title: 'II rata planowana',
          amountNet: 40_000.2,
          amountGross: 40_000.2,
          dueDate: '2026-09-15',
          isPaid: false,
        },
        {
          id: 'tr-skip',
          title: 'III rata pominięta',
          amountNet: 50_000,
          amountGross: 50_000,
          dueDate: '2026-10-01',
          isPaid: false,
          isSkipped: true,
        },
      ],
    });

    const pArchived = makeProject({
      id: 'p-arch',
      key: 'Z-02/26',
      name: 'Projekt Archiwalny',
      companyId: 'c-zw',
      isArchived: true,
      dueDate: '2026-04-20',
      projectValue: 10_000.05,
    });

    const pDemo = makeProject({
      id: 'p-demo',
      key: 'DEMO',
      name: 'Projekt Demo',
      companyId: 'c-zw',
      isDemo: true,
      dueDate: '2026-05-01',
      projectValue: 99_000,
    });

    const pTrashed = makeProject({
      id: 'p-trash',
      key: 'TRASH',
      name: 'Projekt w Koszu',
      companyId: 'c-zw',
      dueDate: '2026-05-01',
      projectValue: 88_000,
      inTrash: true,
    } as any);

    const pOtherComp = makeProject({
      id: 'p-other',
      key: 'I-01/26',
      name: 'Inna Firma',
      companyId: 'c-other',
      dueDate: '2026-05-01',
      projectValue: 77_000,
    });

    const tBidding = makeTender({
      id: 't-bid',
      referenceNumber: 'ZP/2026/10',
      name: 'Konkurs Park',
      companyId: 'c-zw',
      participation: 'bidding',
      plannedPayments: [
        { id: 'pp-1', title: 'Etap 1', dueDate: '2026-08-01', amount: 20_000.03 },
        { id: 'pp-2', title: 'Etap 2', dueDate: '2026-11-01', amount: 15_000.07 },
      ],
      bidders: [{ id: 'b1', name: 'Nasza', price: 35_000.1, isOurs: true }],
    });

    const tWatching = makeTender({
      id: 't-watch',
      name: 'Przetarg Obserwowany',
      companyId: 'c-zw',
      participation: 'watching',
      bidders: [{ id: 'b1', name: 'Nasza', price: 120_000, isOurs: true }],
    });

    const tNoCompany = makeTender({
      id: 't-nocomp',
      name: 'Przetarg Bez Firmy',
      companyId: undefined,
      participation: 'bidding',
      bidders: [{ id: 'b1', name: 'Nasza', price: 60_000, isOurs: true }],
    });

    const tLinked = makeTender({
      id: 't-linked',
      name: 'Przetarg Przekonwertowany',
      companyId: 'c-zw',
      participation: 'bidding',
      linkedProjectId: 'p-tr',
      bidders: [{ id: 'b1', name: 'Nasza', price: 50_000, isOurs: true }],
    });

    const tCancelled = makeTender({
      id: 't-cancel',
      name: 'Przetarg Unieważniony',
      companyId: 'c-zw',
      participation: 'bidding',
      status: 'cancelled',
      bidders: [{ id: 'b1', name: 'Nasza', price: 50_000, isOurs: true }],
    });

    const projects = [pTranches, pArchived, pDemo, pTrashed, pOtherComp];
    const tenders = [tBidding, tWatching, tNoCompany, tLinked, tCancelled];

    // Jedno źródło prawdy: breakdown bez items daje identyczne sumy co details
    const details = computeCompanyRevenueDetailsByYear(projects, compZw, todayIso);
    const breakdown = computeCompanyRevenueBreakdownByYear(projects, compZw, todayIso);
    expect(breakdown[2026].invoicedPln).toBe(details[2026].invoicedPln);
    expect(breakdown[2026].plannedPln).toBe(details[2026].plannedPln);
    expect(breakdown[2026].totalPln).toBe(details[2026].totalPln);

    const rows = computeVatLimitUsageWithTenders({
      projects,
      tenders,
      companies,
      limits,
      todayIso,
    });
    const zwRow = rows.find((r) => r.companyId === 'c-zw' && r.year === 2026);
    expect(zwRow).toBeDefined();

    // Dokładne kwoty (grosze)
    expect(zwRow!.invoicedPln).toBe(40_000.2); // 30000.15 + 10000.05
    expect(zwRow!.plannedPln).toBe(40_000.2); // tr-2 (tr-skip wykluczona)
    expect(zwRow!.tendersPln).toBe(35_000.1); // 20000.03 + 15000.07 (watching/nocomp/linked/cancelled wykluczone)
    expect(zwRow!.usedPln).toBe(115_000.5);

    // Zgodność sumy rozbicia z wierszem
    expect(zwRow!.itemsTotal.invoicedPln).toBe(zwRow!.invoicedPln);
    expect(zwRow!.itemsTotal.plannedPln).toBe(addMoney(zwRow!.plannedPln, zwRow!.tendersPln));
    expect(zwRow!.itemsTotal.totalPln).toBe(zwRow!.usedPln);

    // Pozycje: 2 projekty (p-tr zagregowany do 1 wiersza, p-arch) + 1 przetarg (t-bid zagregowany do 1 wiersza)
    expect(zwRow!.items.map((i) => `${i.type}:${i.id}`)).toEqual([
      'projekt:p-tr',
      'projekt:p-arch',
      'przetarg:t-bid',
    ]);
    expect(zwRow!.items[0]).toEqual({
      type: 'projekt',
      id: 'p-tr',
      number: 'Z-01/26',
      name: 'Budowa Szkoły',
      invoicedPln: 30_000.15,
      plannedPln: 40_000.2,
      totalPln: 70_000.35,
    });
    expect(zwRow!.items[2]).toEqual({
      type: 'przetarg',
      id: 't-bid',
      number: 'ZP/2026/10',
      name: 'Konkurs Park',
      status: 'trwajacy',
      invoicedPln: 0,
      plannedPln: 35_000.1,
      totalPln: 35_000.1,
    });
  });

  it('SSR modala grupy A: projekty klikalne, przetargi z badge „Przetarg” bez nawigacji, brak Zapisz/Anuluj', () => {
    const sampleRow: VatLimitUsageWithTendersRow = {
      companyId: 'c-zw',
      companyName: 'Pracownia ZW',
      companyLetter: 'Z',
      year: 2026,
      limitPln: 200_000,
      invoicedPln: 40_000,
      plannedPln: 30_000,
      tendersPln: 25_000,
      usedPln: 95_000,
      remainingPln: 105_000,
      percent: 47.5,
      exceeded: false,
      items: [
        {
          type: 'projekt',
          id: 'p-open',
          number: 'Z-01/26',
          name: 'Otwieralny Projekt',
          invoicedPln: 40_000,
          plannedPln: 20_000,
          totalPln: 60_000,
        },
        {
          type: 'projekt',
          id: 'p-hidden',
          number: 'Z-02/26',
          name: 'Projekt Bez Dostępu',
          invoicedPln: 0,
          plannedPln: 10_000,
          totalPln: 10_000,
        },
        {
          type: 'przetarg',
          id: 't-1',
          number: 'ZP/2026/05',
          name: 'Przetarg Miejski',
          invoicedPln: 0,
          plannedPln: 25_000,
          totalPln: 25_000,
        },
      ],
      itemsTotal: {
        invoicedPln: 40_000,
        plannedPln: 55_000,
        totalPln: 95_000,
      },
    };

    const html = renderToStaticMarkup(
      React.createElement(VatLimitBreakdownModal, {
        row: sampleRow,
        visibleProjectIds: new Set(['p-open']),
        onClose: () => {},
        onSelectProject: () => {},
      })
    );

    expect(html).toContain('role="dialog"');
    expect(html).toContain('data-testid="vat-limit-breakdown-modal"');
    expect(html).toContain('data-testid="vat-limit-breakdown-open-project-p-open"');
    expect(html).not.toContain('data-testid="vat-limit-breakdown-open-project-p-hidden"');
    expect(html).toContain('data-testid="vat-limit-breakdown-tender-badge-t-1"');
    expect(html).toContain('Przetarg');
    expect(html).not.toContain('vat-limit-breakdown-open-project-t-1');
    // Grupa A — brak Zapisz/Anuluj
    expect(html).not.toContain('>Zapisz<');
    expect(html).not.toContain('>Anuluj<');
    expect(html).toContain('>Zamknij<');
    // Suma
    expect(html).toContain('data-testid="vat-limit-breakdown-summary"');
    expect(html).toContain('Suma pozycji (3)');
  });

  it('API GET /api/vat-limits/usage: zwraca items i itemsTotal, wyklucza watching/bez firmy/pominięte transze i egzekwuje uprawnienia', async () => {
    const ctx = await startServer();
    servers.push(ctx);
    const adminCookie = await setupAdmin(ctx.baseUrl);

    // Dwie firmy zwolnione z VAT
    const compARes = await fetch(`${ctx.baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Firma Alfa ZW', letter: 'A', vatPayer: false }),
    });
    expect(compARes.status).toBe(201);
    const compAId = (await compARes.json()).company.id as string;

    const compBRes = await fetch(`${ctx.baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Firma Beta ZW', letter: 'B', vatPayer: false }),
    });
    expect(compBRes.status).toBe(201);
    const compBId = (await compBRes.json()).company.id as string;

    // Limit globalny na 2026
    const limitsGet = await fetch(`${ctx.baseUrl}/api/vat-limits`, {
      headers: { Cookie: adminCookie },
    });
    const rev = (await limitsGet.json()).revision as number;
    const limitsPut = await fetch(`${ctx.baseUrl}/api/vat-limits`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': String(rev),
      },
      body: JSON.stringify({ limits: [{ year: 2026, limitPln: 200_000 }] }),
    });
    expect(limitsPut.status).toBe(200);

    // Projekt z transzą aktywną i pominiętą w Firmie A
    const projRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Alfa',
        companyId: compAId,
        startDate: '2026-01-05',
        dueDate: '2026-06-30',
        projectValue: 120_000,
        paymentTranches: [
          {
            id: 'tr-active',
            title: 'Aktywna',
            amountNet: 50_000,
            amountGross: 50_000,
            dueDate: '2026-04-01',
            isPaid: true,
            paidAmount: 50_000,
          },
          {
            id: 'tr-skipped',
            title: 'Pominięta',
            amountNet: 70_000,
            amountGross: 70_000,
            dueDate: '2026-10-01',
            isPaid: false,
            isSkipped: true,
          },
        ],
      }),
    });
    expect(projRes.status).toBe(201);
    const projAId = (await projRes.json()).project.id as string;

    // Projekt w Firmie B
    const projBRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Beta',
        companyId: compBId,
        startDate: '2026-01-05',
        dueDate: '2026-09-01',
        projectValue: 30_000,
      }),
    });
    expect(projBRes.status).toBe(201);

    // Przetarg bidding w Firmie A -> WCHODZI
    const tBidRes = await fetch(`${ctx.baseUrl}/api/tenders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Przetarg Startujemy',
        referenceNumber: 'ZP/A/1',
        contractingAuthority: 'Gmina A',
        resolutionDate: '2026-05-01',
        executionDate: '2026-11-01',
        status: 'announced',
        priceBasis: 'net',
        companyId: compAId,
        participation: 'bidding',
        bidders: [{ id: 'b1', name: 'Firma A', price: 40_000, isOurs: true }],
      }),
    });
    expect(tBidRes.status).toBe(201);
    const tBidId = (await tBidRes.json()).tender.id as string;

    // Przetarg watching w Firmie A -> NIE WCHODZI
    const tWatchRes = await fetch(`${ctx.baseUrl}/api/tenders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Przetarg Obserwujemy',
        contractingAuthority: 'Gmina W',
        resolutionDate: '2026-05-01',
        executionDate: '2026-11-01',
        status: 'announced',
        priceBasis: 'net',
        companyId: compAId,
        participation: 'watching',
        bidders: [{ id: 'b1', name: 'Firma A', price: 80_000, isOurs: true }],
      }),
    });
    expect(tWatchRes.status).toBe(201);

    // Przetarg bez firmy -> NIE WCHODZI
    const tNoCompRes = await fetch(`${ctx.baseUrl}/api/tenders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Przetarg Bez Firmy',
        contractingAuthority: 'Gmina X',
        resolutionDate: '2026-05-01',
        executionDate: '2026-11-01',
        status: 'announced',
        priceBasis: 'net',
        participation: 'bidding',
        bidders: [{ id: 'b1', name: 'Nasza', price: 55_000, isOurs: true }],
      }),
    });
    expect(tNoCompRes.status).toBe(201);

    // Użytkownik bez uprawnień finansowych -> 403
    const viewer = await createAndLoginUser(ctx.baseUrl, adminCookie, {
      name: 'Viewer Bez Finansów',
      email: 'viewer.p139@pracownia.pl',
      role: 'viewer',
    });
    const viewerRes = await fetch(`${ctx.baseUrl}/api/vat-limits/usage`, {
      headers: { Cookie: viewer.cookie },
    });
    expect(viewerRes.status).toBe(403);

    // Admin -> pełny breakdown dla Firmy A
    const adminUsageRes = await fetch(`${ctx.baseUrl}/api/vat-limits/usage?companyId=${compAId}`, {
      headers: { Cookie: adminCookie },
    });
    expect(adminUsageRes.status).toBe(200);
    const adminData = await adminUsageRes.json();
    expect(adminData.rows).toHaveLength(1);
    const rowA = adminData.rows[0] as VatLimitUsageWithTendersRow;

    expect(rowA.invoicedPln).toBe(50_000);
    expect(rowA.plannedPln).toBe(0);
    expect(rowA.tendersPln).toBe(40_000);
    expect(rowA.usedPln).toBe(90_000);
    expect(rowA.itemsTotal).toEqual({
      invoicedPln: 50_000,
      plannedPln: 40_000,
      totalPln: 90_000,
    });
    expect(rowA.items.map((i) => `${i.type}:${i.id}`)).toEqual([
      `projekt:${projAId}`,
      `przetarg:${tBidId}`,
    ]);

    // Użytkownik z economy.view wyłącznie dla Firmy A przez członkostwo firmy (brak globalnego grantu)
    const compPermRes = await fetch(`${ctx.baseUrl}/api/admin/permissions`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        companyMemberPermissions: ['economy.view'],
        currentPassword: ADMIN_PASS,
      }),
    });
    expect(compPermRes.status).toBe(200);

    const scopedUser = await createAndLoginUser(ctx.baseUrl, adminCookie, {
      name: 'Manager Alfa',
      email: 'alfa.p139@pracownia.pl',
      role: 'viewer',
      companyIds: [compAId],
    });
    const scopedListRes = await fetch(`${ctx.baseUrl}/api/vat-limits/usage`, {
      headers: { Cookie: scopedUser.cookie },
    });
    expect(scopedListRes.status).toBe(200);
    const scopedRows = (await scopedListRes.json()).rows as VatLimitUsageWithTendersRow[];
    expect(scopedRows.map((r) => r.companyId)).toEqual([compAId]);
    expect(scopedRows[0].itemsTotal.totalPln).toBe(90_000);

    const scopedDeniedRes = await fetch(`${ctx.baseUrl}/api/vat-limits/usage?companyId=${compBId}`, {
      headers: { Cookie: scopedUser.cookie },
    });
    expect(scopedDeniedRes.status).toBe(403);
  });
});
