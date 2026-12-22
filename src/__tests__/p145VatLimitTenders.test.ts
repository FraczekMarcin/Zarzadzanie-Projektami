import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { createApp, type CreateAppOptions } from '../../server.js';
import type { Company, Project, Tender, VatExemptionLimit } from '../types/index.js';
import { addMoney } from '../utils/money.js';
import {
  computeVatLimitUsageWithTenders,
  getTenderRevenueEntries,
  MISSING_EXECUTION_DATE_WARNING,
  simulateVatLimit,
} from '../utils/vatLimitTenders.js';

const TEST_APP_SECRET = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
const ADMIN_PASS = 'Jesien-Krakow-2026!Z';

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
  const dataDir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p145-'));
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
      name: 'Administrator P145',
      email: 'admin.p145@pracownia.pl',
      password: ADMIN_PASS,
    }),
  });
  expect(res.status).toBe(200);
  return extractSessionCookie(res);
}

function makeCompany(overrides: Partial<Company> = {}): Company {
  return {
    id: overrides.id ?? 'comp-zw',
    name: overrides.name ?? 'Pracownia ZW',
    letter: overrides.letter ?? 'Z',
    isActive: overrides.isActive ?? true,
    vatPayer: overrides.vatPayer ?? false,
    ...overrides,
  };
}

function makeTender(overrides: Partial<Tender> = {}): Tender {
  return {
    id: overrides.id ?? 't-1',
    name: overrides.name ?? 'Przetarg Testowy',
    contractingAuthority: overrides.contractingAuthority ?? 'Gmina Testowa',
    resolutionDate: overrides.resolutionDate ?? '2026-05-10',
    executionDate: overrides.executionDate ?? '2026-10-15',
    status: overrides.status ?? 'announced',
    participation: overrides.participation ?? 'bidding',
    companyId: overrides.companyId,
    priceBasis: overrides.priceBasis ?? 'gross',
    bidders: overrides.bidders ?? [{ id: 'b-ours', name: 'Pracownia ZW', isOurs: true, price: 45_000 }],
    createdAt: '2026-04-01T10:00:00.000Z',
    createdBy: 'u-1',
    updatedAt: '2026-04-01T10:00:00.000Z',
    revision: 1,
    ...overrides,
  };
}

describe('P145: reguły limitu VAT dla przetargów (serwer + rozbicie)', () => {
  const servers: TestServerContext[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const ctx = servers.pop();
      if (ctx) await ctx.close();
    }
  });

  it('reprodukcja jednostkowa: trwający przetarg bidding z firmą zwolnioną wlicza się (brutto=netto) i ma status trwajacy', () => {
    const company = makeCompany({ id: 'comp-zw', vatPayer: false });
    const limits: VatExemptionLimit[] = [{ year: 2026, limitPln: 200_000 }];
    const tender = makeTender({
      id: 't-repro',
      name: 'Projekt chodnika',
      referenceNumber: 'ZP/2026/01',
      status: 'announced',
      participation: 'bidding',
      companyId: 'comp-zw',
      priceBasis: 'gross',
      executionDate: '2026-10-15',
      bidders: [{ id: 'b-ours', name: 'Pracownia ZW', isOurs: true, price: 45_000.55 }],
    });

    const rows = computeVatLimitUsageWithTenders({
      projects: [] as Project[],
      tenders: [tender],
      companies: [company],
      limits,
      todayIso: '2026-06-01',
    });

    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.tendersPln).toBe(45_000.55);
    expect(row.usedPln).toBe(45_000.55);
    expect(row.remainingPln).toBe(154_999.45);
    expect(row.itemsTotal.totalPln).toBe(row.usedPln);
    expect(row.items).toEqual([
      {
        type: 'przetarg',
        id: 't-repro',
        number: 'ZP/2026/01',
        name: 'Projekt chodnika',
        status: 'trwajacy',
        invoicedPln: 0,
        plannedPln: 45_000.55,
        totalPln: 45_000.55,
      },
    ]);
  });

  it('jednostkowo: wlicza wyłącznie trwające i wygrane; wyklucza unieważnione, przegrane, bez zwycięzcy, zdyskwalifikowane, watching, bez firmy, linkedProjectId i cenę 0', () => {
    const compZw = makeCompany({ id: 'c-zw', name: 'Firma ZW', letter: 'Z', vatPayer: false });
    const compVat = makeCompany({ id: 'c-vat', name: 'Firma VAT', letter: 'V', vatPayer: true });
    const companies = [compZw, compVat];
    const limits: VatExemptionLimit[] = [{ year: 2026, limitPln: 200_000 }];

    const tOngoing = makeTender({
      id: 't-ongoing',
      name: 'Trwający',
      status: 'announced',
      participation: 'bidding',
      companyId: 'c-zw',
      bidders: [{ id: 'b-1', name: 'ZW', isOurs: true, price: 20_000 }],
    });
    const tLegacyParticipation = makeTender({
      id: 't-legacy',
      name: 'Legacy bez participation',
      status: 'announced',
      participation: undefined,
      companyId: 'c-zw',
      bidders: [{ id: 'b-1', name: 'ZW', isOurs: true, price: 5_000 }],
    });
    const tWon = makeTender({
      id: 't-won',
      name: 'Wygrany',
      status: 'resolved',
      participation: 'bidding',
      companyId: 'c-zw',
      winnerBidderId: 'b-win',
      bidders: [
        { id: 'b-win', name: 'ZW', isOurs: true, price: 30_000 },
        { id: 'b-other', name: 'Konkurent', isOurs: false, price: 35_000 },
      ],
    });

    // Wykluczone:
    const tCancelled = makeTender({
      id: 't-cancelled',
      status: 'cancelled',
      companyId: 'c-zw',
      bidders: [{ id: 'b-1', name: 'ZW', isOurs: true, price: 99_000 }],
    });
    const tLost = makeTender({
      id: 't-lost',
      status: 'resolved',
      companyId: 'c-zw',
      winnerBidderId: 'b-other',
      bidders: [
        { id: 'b-1', name: 'ZW', isOurs: true, price: 88_000 },
        { id: 'b-other', name: 'Konkurent', isOurs: false, price: 80_000 },
      ],
    });
    const tResolvedNoWinner = makeTender({
      id: 't-no-winner',
      status: 'resolved',
      companyId: 'c-zw',
      winnerBidderId: undefined,
      bidders: [{ id: 'b-1', name: 'ZW', isOurs: true, price: 77_000 }],
    });
    const tDisqualified = makeTender({
      id: 't-disq',
      status: 'announced',
      companyId: 'c-zw',
      bidders: [{ id: 'b-1', name: 'ZW', isOurs: true, isDisqualified: true, price: 66_000 }],
    });
    const tWatching = makeTender({
      id: 't-watch',
      status: 'announced',
      participation: 'watching',
      companyId: 'c-zw',
      bidders: [{ id: 'b-1', name: 'ZW', isOurs: true, price: 55_000 }],
    });
    const tNoCompany = makeTender({
      id: 't-no-comp',
      status: 'announced',
      companyId: undefined,
      bidders: [{ id: 'b-1', name: 'ZW', isOurs: true, price: 44_000 }],
    });
    const tVatCompany = makeTender({
      id: 't-vat-comp',
      status: 'announced',
      companyId: 'c-vat',
      bidders: [{ id: 'b-1', name: 'VAT', isOurs: true, price: 33_000 }],
    });
    const tLinked = makeTender({
      id: 't-linked',
      status: 'resolved',
      companyId: 'c-zw',
      winnerBidderId: 'b-1',
      linkedProjectId: 'proj-existing',
      bidders: [{ id: 'b-1', name: 'ZW', isOurs: true, price: 22_000 }],
    });
    const tZeroPrice = makeTender({
      id: 't-zero',
      status: 'announced',
      companyId: 'c-zw',
      bidders: [{ id: 'b-1', name: 'ZW', isOurs: true, price: 0 }],
    });

    // getTenderRevenueEntries nie zwraca pozycji dla cancelled
    expect(getTenderRevenueEntries(tCancelled, companies).entries).toEqual([]);

    const rows = computeVatLimitUsageWithTenders({
      projects: [],
      tenders: [
        tOngoing,
        tLegacyParticipation,
        tWon,
        tCancelled,
        tLost,
        tResolvedNoWinner,
        tDisqualified,
        tWatching,
        tNoCompany,
        tVatCompany,
        tLinked,
        tZeroPrice,
      ],
      companies,
      limits,
      todayIso: '2026-06-01',
    });

    expect(rows).toHaveLength(1); // tylko firma zwolniona
    const row = rows[0];
    expect(row.tendersPln).toBe(55_000);
    expect(row.usedPln).toBe(55_000);
    expect(row.itemsTotal.invoicedPln).toBe(row.invoicedPln);
    expect(row.itemsTotal.plannedPln).toBe(addMoney(row.plannedPln, row.tendersPln));
    expect(row.itemsTotal.totalPln).toBe(row.usedPln);

    expect(row.items.map((i) => ({ id: i.id, status: i.status, totalPln: i.totalPln }))).toEqual([
      { id: 't-won', status: 'wygrany', totalPln: 30_000 },
      { id: 't-ongoing', status: 'trwajacy', totalPln: 20_000 },
      { id: 't-legacy', status: 'trwajacy', totalPln: 5_000 },
    ]);
  });

  it('reguła roku: brak executionDate używa resolutionDate z ostrzeżeniem; plannedPayments dzielą kwotę po dueDate', () => {
    const compZw = makeCompany({ id: 'c-zw', vatPayer: false });
    const tFallback = makeTender({
      id: 't-fallback',
      executionDate: undefined,
      resolutionDate: '2026-08-20',
      companyId: 'c-zw',
      bidders: [{ id: 'b-1', name: 'ZW', isOurs: true, price: 15_000 }],
    });
    const revFallback = getTenderRevenueEntries(tFallback, [compZw]);
    expect(revFallback.entries).toEqual([{ date: '2026-08-20', amountNet: 15_000 }]);
    expect(revFallback.warnings).toEqual([MISSING_EXECUTION_DATE_WARNING]);

    const tSplit = makeTender({
      id: 't-split',
      executionDate: '2027-03-10',
      resolutionDate: '2026-08-20',
      companyId: 'c-zw',
      bidders: [{ id: 'b-1', name: 'ZW', isOurs: true, price: 50_000 }],
      plannedPayments: [{ id: 'pp-1', title: 'Rata 1', amount: 20_000, dueDate: '2026-11-15' }],
    });
    const rows = computeVatLimitUsageWithTenders({
      projects: [],
      tenders: [tFallback, tSplit],
      companies: [compZw],
      limits: [
        { year: 2026, limitPln: 200_000 },
        { year: 2027, limitPln: 200_000 },
      ],
      todayIso: '2026-06-01',
    });

    const row2026 = rows.find((r) => r.year === 2026)!;
    const row2027 = rows.find((r) => r.year === 2027)!;
    expect(row2026.tendersPln).toBe(35_000);
    expect(row2026.itemsTotal.totalPln).toBe(row2026.usedPln);
    expect(row2027.tendersPln).toBe(30_000);
    expect(row2027.itemsTotal.totalPln).toBe(row2027.usedPln);
  });

  it('HTTP end-to-end: dodanie, zmiana firmy, zmiana ceny, zmiana roku, status wygrany -> create-project (bez podwójnego liczenia), cancelled i delete odświeżają /api/vat-limits/usage i revision', async () => {
    const ctx = await startServer();
    servers.push(ctx);
    const adminCookie = await setupAdmin(ctx.baseUrl);

    const createCompany = async (name: string, letter: string, vatPayer: boolean) => {
      const res = await fetch(`${ctx.baseUrl}/api/companies`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ name, letter, vatPayer }),
      });
      expect(res.status).toBe(201);
      return (await res.json()).company as Company;
    };

    const compA = await createCompany('Biuro Zwolnione A', 'A', false);
    const compB = await createCompany('Biuro Zwolnione B', 'B', false);

    // Ustaw globalne limity VAT na 2026 i 2027
    const limMeta = await (
      await fetch(`${ctx.baseUrl}/api/vat-limits`, { headers: { Cookie: adminCookie } })
    ).json();
    const putLimRes = await fetch(`${ctx.baseUrl}/api/vat-limits`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        limits: [
          { year: 2026, limitPln: 200_000 },
          { year: 2027, limitPln: 200_000 },
        ],
        expectedRevision: limMeta.revision,
      }),
    });
    expect(putLimRes.status).toBe(200);

    const fetchUsage = async () => {
      const res = await fetch(`${ctx.baseUrl}/api/vat-limits/usage`, {
        headers: { Cookie: adminCookie },
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { rows: any[]; revision: number };
    };
    const findRow = (usage: { rows: any[] }, companyId: string, year: number) =>
      usage.rows.find((r) => r.companyId === companyId && r.year === year);

    // 1. Dodaj trwający przetarg bidding w firmie A, rok 2026, cena 60 000
    const createRes = await fetch(`${ctx.baseUrl}/api/tenders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Przetarg Reprodukcyjny',
        contractingAuthority: 'Urząd Miasta',
        resolutionDate: '2026-06-15',
        executionDate: '2026-11-20',
        status: 'announced',
        participation: 'bidding',
        companyId: compA.id,
        priceBasis: 'gross',
        bidders: [{ id: 'b-1', name: 'Biuro A', isOurs: true, price: 60_000 }],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    const tenderId = created.tender.id as string;
    let tenderRev = created.tender.revision as number;
    let lastStateRev = created.revision as number;

    let usage = await fetchUsage();
    expect(usage.revision).toBe(lastStateRev);
    let rowA26 = findRow(usage, compA.id, 2026);
    expect(rowA26.tendersPln).toBe(60_000);
    expect(rowA26.usedPln).toBe(60_000);
    expect(rowA26.itemsTotal.totalPln).toBe(60_000);
    expect(rowA26.items).toHaveLength(1);
    expect(rowA26.items[0].id).toBe(tenderId);
    expect(rowA26.items[0].status).toBe('trwajacy');

    // Symulacja spójna z usage
    const simRows = simulateVatLimit({
      companyId: compA.id,
      extraEntries: [{ date: '2026-12-01', amountNet: 10_000 }],
      projects: [],
      tenders: [created.tender],
      companies: [compA, compB],
      limits: [{ year: 2026, limitPln: 200_000 }],
      todayIso: '2026-06-01',
    });
    expect(simRows.find((r) => r.year === 2026)!.tendersPln).toBe(60_000);

    // 2. Zmiana firmy A -> B przenosi kwotę
    const patchComp = await fetch(`${ctx.baseUrl}/api/tenders/${tenderId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': String(tenderRev),
      },
      body: JSON.stringify({ companyId: compB.id }),
    });
    expect(patchComp.status).toBe(200);
    const patchedComp = await patchComp.json();
    tenderRev = patchedComp.tender.revision;
    expect(patchedComp.revision).toBeGreaterThan(lastStateRev);
    lastStateRev = patchedComp.revision;

    usage = await fetchUsage();
    expect(usage.revision).toBe(lastStateRev);
    expect(findRow(usage, compA.id, 2026).tendersPln).toBe(0);
    expect(findRow(usage, compA.id, 2026).items).toEqual([]);
    expect(findRow(usage, compB.id, 2026).tendersPln).toBe(60_000);
    expect(findRow(usage, compB.id, 2026).items[0].id).toBe(tenderId);

    // 3. Zmiana ceny oferty 60 000 -> 75 500.25
    const patchPrice = await fetch(`${ctx.baseUrl}/api/tenders/${tenderId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': String(tenderRev),
      },
      body: JSON.stringify({
        bidders: [{ id: 'b-1', name: 'Biuro B', isOurs: true, price: 75_500.25 }],
      }),
    });
    expect(patchPrice.status).toBe(200);
    const patchedPrice = await patchPrice.json();
    tenderRev = patchedPrice.tender.revision;
    lastStateRev = patchedPrice.revision;

    usage = await fetchUsage();
    expect(usage.revision).toBe(lastStateRev);
    expect(findRow(usage, compB.id, 2026).tendersPln).toBe(75_500.25);
    expect(findRow(usage, compB.id, 2026).itemsTotal.totalPln).toBe(75_500.25);

    // 4. Zmiana executionDate 2026 -> 2027 przenosi kwotę do roku 2027
    const patchYear = await fetch(`${ctx.baseUrl}/api/tenders/${tenderId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': String(tenderRev),
      },
      body: JSON.stringify({ executionDate: '2027-04-10' }),
    });
    expect(patchYear.status).toBe(200);
    const patchedYear = await patchYear.json();
    tenderRev = patchedYear.tender.revision;
    lastStateRev = patchedYear.revision;

    usage = await fetchUsage();
    expect(usage.revision).toBe(lastStateRev);
    expect(findRow(usage, compB.id, 2026).tendersPln).toBe(0);
    expect(findRow(usage, compB.id, 2027).tendersPln).toBe(75_500.25);
    expect(findRow(usage, compB.id, 2027).items[0].status).toBe('trwajacy');

    // 5. Zmiana statusu na cancelled usuwa pozycję z rozbicia i sumy
    const patchCancel = await fetch(`${ctx.baseUrl}/api/tenders/${tenderId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': String(tenderRev),
      },
      body: JSON.stringify({ status: 'cancelled' }),
    });
    expect(patchCancel.status).toBe(200);
    const patchedCancel = await patchCancel.json();
    tenderRev = patchedCancel.tender.revision;
    lastStateRev = patchedCancel.revision;

    usage = await fetchUsage();
    expect(usage.revision).toBe(lastStateRev);
    expect(findRow(usage, compB.id, 2027).tendersPln).toBe(0);
    expect(findRow(usage, compB.id, 2027).usedPln).toBe(0);
    expect(findRow(usage, compB.id, 2027).items).toEqual([]);

    // 6. Przywróć jako wygrany (resolved + winnerBidderId = b-1) -> status 'wygrany' w rozbiciu
    const patchWin = await fetch(`${ctx.baseUrl}/api/tenders/${tenderId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': String(tenderRev),
      },
      body: JSON.stringify({ status: 'resolved', winnerBidderId: 'b-1' }),
    });
    expect(patchWin.status).toBe(200);
    const patchedWin = await patchWin.json();
    tenderRev = patchedWin.tender.revision;
    lastStateRev = patchedWin.revision;

    usage = await fetchUsage();
    expect(usage.revision).toBe(lastStateRev);
    const rowB27Won = findRow(usage, compB.id, 2027);
    expect(rowB27Won.tendersPln).toBe(75_500.25);
    expect(rowB27Won.items[0].status).toBe('wygrany');
    expect(rowB27Won.items[0].id).toBe(tenderId);

    // 7. Przekształcenie wygranego przetargu w projekt (POST /api/tenders/:id/create-project)
    // nie podwaja kwoty: przetarg znika, pojawia się projekt o tej samej wartości
    const createProjRes = await fetch(`${ctx.baseUrl}/api/tenders/${tenderId}/create-project`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({}),
    });
    expect(createProjRes.status).toBe(201);
    const createProjData = await createProjRes.json();
    const projectId = createProjData.project.id as string;
    expect(createProjData.revision).toBeGreaterThan(lastStateRev);
    lastStateRev = createProjData.revision;

    usage = await fetchUsage();
    expect(usage.revision).toBe(lastStateRev);
    const rowB27AfterProj = findRow(usage, compB.id, 2027);
    expect(rowB27AfterProj.tendersPln).toBe(0);
    expect(rowB27AfterProj.plannedPln).toBe(75_500.25);
    expect(rowB27AfterProj.usedPln).toBe(75_500.25);
    expect(rowB27AfterProj.itemsTotal.totalPln).toBe(75_500.25);
    expect(rowB27AfterProj.items).toHaveLength(1);
    expect(rowB27AfterProj.items[0].type).toBe('projekt');
    expect(rowB27AfterProj.items[0].id).toBe(projectId);

    // 8. Usunięcie drugiego trwającego przetargu aktualizuje revision i usuwa pozycję
    const createSecond = await fetch(`${ctx.baseUrl}/api/tenders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Przetarg Do Usunięcia',
        contractingAuthority: 'Gmina X',
        resolutionDate: '2026-06-15',
        executionDate: '2026-09-01',
        status: 'announced',
        participation: 'bidding',
        companyId: compA.id,
        priceBasis: 'gross',
        bidders: [{ id: 'b-2', name: 'Biuro A', isOurs: true, price: 12_000 }],
      }),
    });
    expect(createSecond.status).toBe(201);
    const secondTender = await createSecond.json();
    const delRes = await fetch(`${ctx.baseUrl}/api/tenders/${secondTender.tender.id}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ confirm: true }),
    });
    expect(delRes.status).toBe(200);
    const delData = await delRes.json();
    expect(delData.revision).toBeGreaterThan(secondTender.revision);

    usage = await fetchUsage();
    expect(usage.revision).toBe(delData.revision);
    expect(findRow(usage, compA.id, 2026).tendersPln).toBe(0);
    expect(findRow(usage, compA.id, 2026).items).toEqual([]);
  });
});
