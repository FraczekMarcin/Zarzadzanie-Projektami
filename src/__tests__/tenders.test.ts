import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';
import { createApp, CreateAppOptions } from '../../server.js';
import type { Company, Tender } from '../types/index.js';
import { DEFAULT_PROJECT_TEMPLATES } from '../data/defaultTemplates.js';
import { normalizeStateStructure } from '../utils/stateStore.js';
import { filterProjectForUser } from '../utils/access.js';
import { findProjectSubtypeUsage } from '../utils/projectMeta.js';
import {
  buildProjectFromTender,
  computeScopeQuotesBalance,
  computeTenderSummary,
  filterTenders,
  MAX_OFFERS_PER_SCOPE_QUOTE,
  MAX_SCOPE_QUOTES,
  normalizeTenderSearchText,
  resolveComponentFromScopeQuote,
  sortTenders,
  TENDER_SORT_KEYS,
  toTenderDetail,
  toTenderListItem,
  validateTenderWritePayload,
} from '../utils/tenders.js';
import {
  buildTenderReminderDigests,
  renderTenderReminderDigestEmail,
} from '../utils/tenderReminders.js';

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
    const match = raw.match(/(?:__Host-zp_session|zp_session)=([^;]+)/);
    if (match) {
      return raw.split(';')[0];
    }
  }
  return '';
}

async function startTestServer(overrides: Partial<CreateAppOptions> = {}): Promise<TestServerContext> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-tenders-test-'));
  const instance = await createApp({
    dataDir,
    appSecret: TEST_APP_SECRET,
    port: 0,
    isProduction: true,
    allowSelfRegistration: true,
    setupToken: '',
    remindersDisableTimers: true,
    weeklySummaryDisableTimers: true,
    backupWatchDisableTimers: true,
    diskWatchDisableTimers: true,
    trashCleanupDisableTimers: true,
    googleSyncDisableTimers: true,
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
    throw new Error('Nie udało się odczytać portu testowego serwera');
  }

  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const close = async () => {
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
    await instance.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  };

  return { baseUrl, dataDir, close };
}

async function setupAdmin(baseUrl: string) {
  const res = await fetch(`${baseUrl}/api/auth/setup-admin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Admin Przetargi',
      email: 'admin@pracownia.pl',
      password: 'Księżyc-Wiosna-2026!',
    }),
  });
  expect(res.status).toBe(200);
  const data = await res.json();
  const cookie = extractSessionCookie(res);
  return { user: data.user, cookie };
}

async function createAndLoginUser(
  baseUrl: string,
  adminCookie: string,
  params: { name: string; email: string; role: 'project_manager' | 'developer' | 'viewer'; password: string }
) {
  const createRes = await fetch(`${baseUrl}/api/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify(params),
  });
  expect(createRes.status).toBe(200);
  const created = await createRes.json();

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: params.email, password: params.password }),
  });
  expect(loginRes.status).toBe(200);
  const cookie = extractSessionCookie(loginRes);
  return { user: created.user, cookie };
}

function makeSampleTender(overrides: Partial<Tender> = {}): Tender {
  return {
    id: overrides.id ?? 't-1',
    name: overrides.name ?? 'Przebudowa DK12',
    contractingAuthority: overrides.contractingAuthority ?? 'GDDKiA Oddział Łódź',
    resolutionDate: overrides.resolutionDate ?? '2026-10-15',
    status: overrides.status ?? 'resolved',
    priceBasis: overrides.priceBasis ?? 'gross',
    bidders: overrides.bidders ?? [],
    createdAt: '2026-10-01T10:00:00.000Z',
    createdBy: 'u-1',
    updatedAt: '2026-10-15T10:00:00.000Z',
    revision: 1,
    ...overrides,
  };
}

describe('Moduł Przetargi — logika czysta (src/utils/tenders.ts)', () => {
  const companies: Company[] = [
    { id: 'c-vat', name: 'Pracownia VAT Sp. z o.o.', letter: 'A', isActive: true, vatPayer: true },
    { id: 'c-zw', name: 'Biuro Zwolnione', letter: 'B', isActive: true, vatPayer: false },
  ];

  it('normalizuje polskie znaki diakrytyczne w wyszukiwaniu', () => {
    expect(normalizeTenderSearchText('GDDKiA Oddział Łódź — Żółć i Świerk')).toBe(
      'gddkia oddzial lodz — zolc i swierk'
    );
  });

  it('waliduje błędne kwoty, brak resolutionDate, niepoprawny URL oraz limity ilości i długości', () => {
    expect(
      validateTenderWritePayload(
        {
          name: 'Test',
          contractingAuthority: 'Zamawiający',
          resolutionDate: '2026-10-01',
          authorityBudget: 123.456,
        },
        { mode: 'create', callerId: 'u-1' }
      ).ok
    ).toBe(false);

    expect(
      validateTenderWritePayload(
        {
          name: 'Test',
          contractingAuthority: 'Zamawiający',
          resolutionDate: '2026-10-01',
          authorityBudget: -10,
        },
        { mode: 'create', callerId: 'u-1' }
      ).ok
    ).toBe(false);

    expect(
      validateTenderWritePayload(
        {
          name: 'Test',
          contractingAuthority: 'Zamawiający',
          resolutionDate: '2026-10-01',
          authorityBudget: 1_000_000_000,
        },
        { mode: 'create', callerId: 'u-1' }
      ).ok
    ).toBe(false);

    expect(
      validateTenderWritePayload(
        {
          name: 'Test',
          contractingAuthority: 'Zamawiający',
        },
        { mode: 'create', callerId: 'u-1' }
      ).ok
    ).toBe(false);

    expect(
      validateTenderWritePayload(
        {
          name: 'Test',
          contractingAuthority: 'Zamawiający',
          resolutionDate: '2026-02-30',
        },
        { mode: 'create', callerId: 'u-1' }
      ).ok
    ).toBe(false);

    expect(
      validateTenderWritePayload(
        {
          name: 'Test',
          contractingAuthority: 'Zamawiający',
          resolutionDate: '2026-10-01',
          url: 'javascript:alert(1)',
        },
        { mode: 'create', callerId: 'u-1' }
      ).ok
    ).toBe(false);

    expect(
      validateTenderWritePayload(
        {
          name: 'Test',
          contractingAuthority: 'Zamawiający',
          resolutionDate: '2026-10-01',
          scopeQuantity: 0,
        },
        { mode: 'create', callerId: 'u-1' }
      ).ok
    ).toBe(false);

    expect(
      validateTenderWritePayload(
        {
          name: 'Test',
          contractingAuthority: 'Zamawiający',
          resolutionDate: '2026-10-01',
          scopeQuantity: 1.2345,
        },
        { mode: 'create', callerId: 'u-1' }
      ).ok
    ).toBe(false);
  });

  it('odrzuca zdyskwalifikowanego zwycięzcę, winnerBidderId poza status=resolved, dwóch naszych oferentów, companyId bez isOurs i nieznane klucze', () => {
    expect(
      validateTenderWritePayload(
        {
          name: 'Test',
          contractingAuthority: 'Zamawiający',
          resolutionDate: '2026-10-01',
          status: 'announced',
          bidders: [{ id: 'b1', name: 'Nasza', isOurs: true, price: 1000 }],
          winnerBidderId: 'b1',
        },
        { mode: 'create', callerId: 'u-1' }
      ).ok
    ).toBe(false);

    expect(
      validateTenderWritePayload(
        {
          name: 'Test',
          contractingAuthority: 'Zamawiający',
          resolutionDate: '2026-10-01',
          status: 'resolved',
          bidders: [{ id: 'b1', name: 'Firma X', isOurs: false, price: 1000, isDisqualified: true }],
          winnerBidderId: 'b1',
        },
        { mode: 'create', callerId: 'u-1' }
      ).ok
    ).toBe(false);

    expect(
      validateTenderWritePayload(
        {
          name: 'Test',
          contractingAuthority: 'Zamawiający',
          resolutionDate: '2026-10-01',
          bidders: [
            { id: 'b1', name: 'Nasza 1', isOurs: true, price: 1000 },
            { id: 'b2', name: 'Nasza 2', isOurs: true, price: 1200 },
          ],
        },
        { mode: 'create', callerId: 'u-1' }
      ).ok
    ).toBe(false);

    expect(
      validateTenderWritePayload(
        {
          name: 'Test',
          contractingAuthority: 'Zamawiający',
          resolutionDate: '2026-10-01',
          bidders: [{ id: 'b1', name: 'Obca', isOurs: false, companyId: 'c-vat', price: 1000 }],
        },
        { mode: 'create', callerId: 'u-1', companies }
      ).ok
    ).toBe(false);

    expect(
      validateTenderWritePayload(
        {
          name: 'Test',
          contractingAuthority: 'Zamawiający',
          resolutionDate: '2026-10-01',
          unknownProp: 123,
        },
        { mode: 'create', callerId: 'u-1' }
      ).ok
    ).toBe(false);

    const protoObj = JSON.parse(
      '{"name":"Test","contractingAuthority":"Zamawiający","resolutionDate":"2026-10-01","__proto__":{"polluted":true}}'
    );
    expect(validateTenderWritePayload(protoObj, { mode: 'create', callerId: 'u-1' }).ok).toBe(false);
  });

  it('oblicza ranking oferentów, ceny jednostkowe, % budżetu i różnice', () => {
    const tender = makeSampleTender({
      authorityBudget: 200_000,
      scopeQuantity: 10,
      scopeUnit: 'km',
      winnerBidderId: 'b-win',
      bidders: [
        { id: 'b-dq', name: 'Odrzucona', isOurs: false, price: 90_000, isDisqualified: true },
        { id: 'b-win', name: 'Konkurent A', isOurs: false, price: 120_000 },
        { id: 'b-our', name: 'Nasza Firma', isOurs: true, companyId: 'c-vat', price: 150_000 },
      ],
    });

    const detail = toTenderDetail(tender);
    expect(detail.biddersCount).toBe(3);
    expect(detail.lowestPrice).toBe(120_000);
    expect(detail.winnerPrice).toBe(120_000);
    expect(detail.ourPrice).toBe(150_000);
    expect(detail.ourRank).toBe(2);
    expect(detail.authorityBudgetPerUnit).toBe(20_000);
    expect(detail.winnerPricePerUnit).toBe(12_000);
    expect(detail.ourPricePerUnit).toBe(15_000);
    expect(detail.winnerToBudgetPct).toBe(60);
    expect(detail.ourToBudgetPct).toBe(75);
    expect(detail.differenceOurVsWinner).toBe(30_000);
    expect(detail.wonByUs).toBe(false);

    const dqBidder = detail.bidders.find((b) => b.id === 'b-dq')!;
    expect(dqBidder.rank).toBeNull();
    expect(dqBidder.pricePerUnit).toBe(9_000);
    expect(dqBidder.pctOfBudget).toBe(45);
  });

  it('wylicza medianę i statystyki jednostkowe dla wspólnej jednostki oraz dla wielu jednostek', () => {
    const itemsSameUnit = [
      toTenderListItem(
        makeSampleTender({
          id: '1',
          scopeQuantity: 10,
          scopeUnit: 'km',
          winnerBidderId: 'w1',
          bidders: [{ id: 'w1', name: 'Nasza', isOurs: true, price: 10_000 }], // 1000/km
        })
      ),
      toTenderListItem(
        makeSampleTender({
          id: '2',
          scopeQuantity: 10,
          scopeUnit: 'km',
          winnerBidderId: 'w2',
          bidders: [{ id: 'w2', name: 'Obca', isOurs: false, price: 20_000 }], // 2000/km
        })
      ),
      toTenderListItem(
        makeSampleTender({
          id: '3',
          scopeQuantity: 10,
          scopeUnit: 'KM',
          winnerBidderId: 'w3',
          bidders: [{ id: 'w3', name: 'Obca', isOurs: false, price: 30_000 }], // 3000/km
        })
      ),
      toTenderListItem(
        makeSampleTender({
          id: '4',
          scopeQuantity: 10,
          scopeUnit: 'km',
          winnerBidderId: 'w4',
          bidders: [{ id: 'w4', name: 'Nasza', isOurs: true, price: 50_000 }], // 5000/km
        })
      ),
    ];

    const sameSummary = computeTenderSummary(itemsSameUnit);
    expect(sameSummary.totalCount).toBe(4);
    expect(sameSummary.withScopeCount).toBe(4);
    expect(sameSummary.wonCount).toBe(2);
    expect(sameSummary.wonPercent).toBe(50);
    expect(sameSummary.commonScopeUnit).toBe('km');
    expect(sameSummary.winnerPricePerUnit).toEqual({
      unit: 'km',
      count: 4,
      min: 1000,
      median: 2500, // (2000 + 3000) / 2
      max: 5000,
    });

    const mixedItems = [
      ...itemsSameUnit.slice(0, 3),
      toTenderListItem(
        makeSampleTender({
          id: '5',
          scopeQuantity: 100,
          scopeUnit: 'm2',
          winnerBidderId: 'w5',
          bidders: [{ id: 'w5', name: 'Obca', isOurs: false, price: 40_000 }], // 400/m2
        })
      ),
    ];
    const mixedSummary = computeTenderSummary(mixedItems);
    expect(mixedSummary.commonScopeUnit).toBeNull();
    expect(mixedSummary.winnerPricePerUnit).toBeNull();
    expect(mixedSummary.winnerPricePerUnitByUnit.km).toEqual({
      unit: 'km',
      count: 3,
      min: 1000,
      median: 2000,
      max: 3000,
    });
    expect(mixedSummary.winnerPricePerUnitByUnit.m2).toEqual({
      unit: 'm2',
      count: 1,
      min: 400,
      median: 400,
      max: 400,
    });
  });

  it('sortuje po każdym z 10 kluczy i umieszcza braki (null) na końcu', () => {
    const tA = toTenderListItem(
      makeSampleTender({
        id: 'a',
        name: 'Alfa',
        contractingAuthority: 'Urząd B',
        resolutionDate: '2026-10-01',
        authorityBudget: 100_000,
        scopeQuantity: 10,
        scopeUnit: 'km',
        winnerBidderId: 'aw',
        bidders: [
          { id: 'aw', name: 'W1', isOurs: false, price: 80_000 },
          { id: 'ao', name: 'Nasza', isOurs: true, price: 90_000 },
        ],
      })
    );
    const tB = toTenderListItem(
      makeSampleTender({
        id: 'b',
        name: 'Beta',
        contractingAuthority: 'Urząd A',
        resolutionDate: '2026-10-10',
        authorityBudget: 200_000,
        scopeQuantity: 10,
        scopeUnit: 'km',
        winnerBidderId: 'bw',
        bidders: [{ id: 'bw', name: 'Nasza', isOurs: true, price: 150_000 }],
      })
    );
    const tNull = toTenderListItem(
      makeSampleTender({
        id: 'c',
        name: 'Gamma',
        contractingAuthority: 'Urząd C',
        resolutionDate: '2026-10-05',
        status: 'announced',
        bidders: [],
      })
    );

    const list = [tA, tB, tNull];
    for (const sortKey of TENDER_SORT_KEYS) {
      const asc = sortTenders(list, sortKey, 'asc');
      const desc = sortTenders(list, sortKey, 'desc');
      expect(asc).toHaveLength(3);
      expect(desc).toHaveLength(3);
      if (
        sortKey !== 'resolutionDate' &&
        sortKey !== 'name' &&
        sortKey !== 'contractingAuthority' &&
        sortKey !== 'biddersCount'
      ) {
        expect(asc[asc.length - 1].id).toBe('c');
        expect(desc[desc.length - 1].id).toBe('c');
      }
    }

    expect(sortTenders(list, 'winnerPrice', 'asc').map((x) => x.id)).toEqual(['a', 'b', 'c']);
    expect(sortTenders(list, 'winnerPrice', 'desc').map((x) => x.id)).toEqual(['b', 'a', 'c']);
  });

  it('przelicza wartości projektu z przetargu z uwzględnieniem priceBasis oraz statusu VAT firmy', () => {
    const tenderGross = makeSampleTender({
      id: 'tg',
      name: 'Obwodnica',
      contractingAuthority: 'ZDW Kraków',
      description: 'Projekt drogi',
      url: 'https://ezamowienia.gov.pl/test',
      priceBasis: 'gross',
      status: 'resolved',
      winnerBidderId: 'our',
      bidders: [{ id: 'our', name: 'Nasza', isOurs: true, companyId: 'c-vat', price: 123_000 }],
    });

    const resVatGross = buildProjectFromTender({
      tender: tenderGross,
      callerId: 'u-1',
      projects: [],
      companies,
      todayIso: '2026-11-22',
    });
    expect(resVatGross.ok).toBe(true);
    if (resVatGross.ok) {
      expect(resVatGross.project.key).toBe('2026-1_A');
      expect(resVatGross.project.projectValueGross).toBe(123_000);
      expect(resVatGross.project.projectValue).toBe(100_000);
      expect(resVatGross.project.projectVatRate).toBe(23);
      expect(resVatGross.project.sourceTenderId).toBe('tg');
    }

    const tenderZw = makeSampleTender({
      id: 'tzw',
      priceBasis: 'gross',
      status: 'resolved',
      winnerBidderId: 'our',
      bidders: [{ id: 'our', name: 'Nasza ZW', isOurs: true, companyId: 'c-zw', price: 123_000 }],
    });
    const resZw = buildProjectFromTender({
      tender: tenderZw,
      callerId: 'u-1',
      projects: [],
      companies,
      todayIso: '2026-11-22',
    });
    expect(resZw.ok).toBe(true);
    if (resZw.ok) {
      expect(resZw.project.key).toBe('2026-1_B');
      expect(resZw.project.projectValue).toBe(123_000);
      expect(resZw.project.projectValueGross).toBe(123_000);
      expect(resZw.project.projectVatRate).toBe(0);
    }

    const tenderNet = makeSampleTender({
      id: 'tn',
      priceBasis: 'net',
      status: 'resolved',
      winnerBidderId: 'our',
      bidders: [{ id: 'our', name: 'Nasza', isOurs: true, companyId: 'c-vat', price: 100_000 }],
    });
    const resVatNet = buildProjectFromTender({
      tender: tenderNet,
      callerId: 'u-1',
      projects: [],
      companies,
      body: { vatRate: 8 },
      todayIso: '2026-11-22',
    });
    expect(resVatNet.ok).toBe(true);
    if (resVatNet.ok) {
      expect(resVatNet.project.projectValue).toBe(100_000);
      expect(resVatNet.project.projectValueGross).toBe(108_000);
      expect(resVatNet.project.projectVatRate).toBe(8);
    }
  });

  it('zachowuje wsteczną kompatybilność normalizeStateStructure dla starszego app_state.json bez tenders', () => {
    const legacy = normalizeStateStructure({ revision: 3, projects: [], tasks: [] });
    expect(Array.isArray(legacy.tenders)).toBe(true);
    expect(legacy.tenders).toEqual([]);
  });
});

describe('Integracyjne testy API /api/tenders', () => {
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

  it('egzekwuje RBAC (developer/viewer 403, PM/admin 200), delete author vs non-author oraz confirm: true', async () => {
    ctx = await startTestServer();
    const { cookie: adminCookie } = await setupAdmin(ctx.baseUrl);
    const pm1 = await createAndLoginUser(ctx.baseUrl, adminCookie, {
      name: 'PM Jeden',
      email: 'pm1@pracownia.pl',
      role: 'project_manager',
      password: 'Projekt-Most-2026-Krakow!',
    });
    const pm2 = await createAndLoginUser(ctx.baseUrl, adminCookie, {
      name: 'PM Dwa',
      email: 'pm2@pracownia.pl',
      role: 'project_manager',
      password: 'Projekt-Tunel-2026-Gdansk!',
    });
    const dev = await createAndLoginUser(ctx.baseUrl, adminCookie, {
      name: 'Deweloper',
      email: 'dev@pracownia.pl',
      role: 'developer',
      password: 'Projekt-Dach-2026-Poznan!',
    });
    const viewer = await createAndLoginUser(ctx.baseUrl, adminCookie, {
      name: 'Obserwator',
      email: 'viewer@pracownia.pl',
      role: 'viewer',
      password: 'Projekt-Rondo-2026-Opole!',
    });

    // PM1 tworzy przetarg
    const createRes = await fetch(`${ctx.baseUrl}/api/tenders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: pm1.cookie },
      body: JSON.stringify({
        name: 'Przetarg PM1',
        contractingAuthority: 'Gmina Testowa',
        resolutionDate: '2026-11-10',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    const tenderId = created.tender.id;

    // Developer i Viewer otrzymują 403 na każdym endpoincie
    for (const badCookie of [dev.cookie, viewer.cookie]) {
      expect((await fetch(`${ctx.baseUrl}/api/tenders`, { headers: { Cookie: badCookie } })).status).toBe(403);
      expect(
        (await fetch(`${ctx.baseUrl}/api/tenders/${tenderId}`, { headers: { Cookie: badCookie } })).status
      ).toBe(403);
      expect(
        (
          await fetch(`${ctx.baseUrl}/api/tenders`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: badCookie },
            body: JSON.stringify({
              name: 'Nieautoryzowany',
              contractingAuthority: 'X',
              resolutionDate: '2026-11-10',
            }),
          })
        ).status
      ).toBe(403);
      expect(
        (
          await fetch(`${ctx.baseUrl}/api/tenders/${tenderId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Cookie: badCookie },
            body: JSON.stringify({ name: 'Zmiana' }),
          })
        ).status
      ).toBe(403);
      expect(
        (
          await fetch(`${ctx.baseUrl}/api/tenders/${tenderId}`, {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json', Cookie: badCookie },
            body: JSON.stringify({ confirm: true }),
          })
        ).status
      ).toBe(403);
      expect(
        (
          await fetch(`${ctx.baseUrl}/api/tenders/${tenderId}/create-project`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: badCookie },
            body: JSON.stringify({}),
          })
        ).status
      ).toBe(403);
    }

    // PM2 (nie-autor) nie może usunąć przetargu PM1 -> 403
    const pm2DelRes = await fetch(`${ctx.baseUrl}/api/tenders/${tenderId}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Cookie: pm2.cookie },
      body: JSON.stringify({ confirm: true }),
    });
    expect(pm2DelRes.status).toBe(403);

    // PM1 bez confirm: true -> 400
    const pm1NoConfirm = await fetch(`${ctx.baseUrl}/api/tenders/${tenderId}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Cookie: pm1.cookie },
      body: JSON.stringify({}),
    });
    expect(pm1NoConfirm.status).toBe(400);

    // PM1 z confirm: true -> 200
    const pm1DelOk = await fetch(`${ctx.baseUrl}/api/tenders/${tenderId}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Cookie: pm1.cookie },
      body: JSON.stringify({ confirm: true }),
    });
    expect(pm1DelOk.status).toBe(200);

    // Admin może usunąć przetarg innego PM
    const create2 = await (
      await fetch(`${ctx.baseUrl}/api/tenders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: pm1.cookie },
        body: JSON.stringify({
          name: 'Przetarg do usunięcia przez admina',
          contractingAuthority: 'Gmina Testowa',
          resolutionDate: '2026-11-11',
        }),
      })
    ).json();
    const adminDel = await fetch(`${ctx.baseUrl}/api/tenders/${create2.tender.id}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ confirm: true }),
    });
    expect(adminDel.status).toBe(200);
  });

  it('obsługuje konflikt rewizji If-Match (409), wyszukiwanie z polskimi znakami, sortowanie, paginację i podsumowanie', async () => {
    ctx = await startTestServer();
    const { cookie: adminCookie } = await setupAdmin(ctx.baseUrl);

    const payloads = [
      {
        name: 'Modernizacja drogi Łódź-Zgierz',
        contractingAuthority: 'GDDKiA Oddział Łódź',
        referenceNumber: 'ZDP-2026/01',
        resolutionDate: '2026-10-10',
        status: 'resolved',
        priceBasis: 'gross',
        authorityBudget: 100_000,
        scopeQuantity: 5,
        scopeUnit: 'km',
        bidders: [
          { id: 'b1', name: 'Nasza Spółka', isOurs: true, price: 80_000 },
          { id: 'b2', name: 'Konkurent Żółć', isOurs: false, price: 95_000 },
        ],
        winnerBidderId: 'b1',
      },
      {
        name: 'Projekt szkoły w Gdańsku',
        contractingAuthority: 'Urząd Miasta Gdańsk',
        referenceNumber: 'UMG-99',
        resolutionDate: '2026-10-20',
        status: 'resolved',
        priceBasis: 'gross',
        authorityBudget: 200_000,
        scopeQuantity: 10,
        scopeUnit: 'km',
        bidders: [
          { id: 'b1', name: 'Biuro Świerk', isOurs: false, price: 150_000 },
          { id: 'b2', name: 'Nasza Spółka', isOurs: true, price: 180_000 },
        ],
        winnerBidderId: 'b1',
      },
      {
        name: 'Hala sportowa Kraków',
        contractingAuthority: 'ZIS Kraków',
        resolutionDate: '2026-10-05',
        status: 'announced',
        priceBasis: 'net',
        authorityBudget: 300_000,
        scopeQuantity: 1000,
        scopeUnit: 'm2',
        bidders: [{ id: 'b1', name: 'KrakBud', isOurs: false, price: 250_000 }],
      },
    ];

    const createdIds: string[] = [];
    for (const p of payloads) {
      const r = await fetch(`${ctx.baseUrl}/api/tenders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify(p),
      });
      expect(r.status).toBe(201);
      createdIds.push((await r.json()).tender.id);
    }

    // Konflikt rewizji If-Match -> 409
    const patchOk = await fetch(`${ctx.baseUrl}/api/tenders/${createdIds[0]}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': '1',
      },
      body: JSON.stringify({ notes: 'Zaktualizowana notatka' }),
    });
    expect(patchOk.status).toBe(200);
    const patchedJson = await patchOk.json();
    expect(patchedJson.tender.revision).toBe(2);

    const patchConflict = await fetch(`${ctx.baseUrl}/api/tenders/${createdIds[0]}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': '1',
      },
      body: JSON.stringify({ notes: 'Stara rewizja' }),
    });
    expect(patchConflict.status).toBe(409);

    // Wyszukiwanie q bez polskich znaków znajduje 'Żółć' w nazwie oferenta
    const qRes = await (
      await fetch(`${ctx.baseUrl}/api/tenders?q=zolc`, { headers: { Cookie: adminCookie } })
    ).json();
    expect(qRes.total).toBe(1);
    expect(qRes.items[0].id).toBe(createdIds[0]);

    // Filtr won=true i ourOnly=true
    const wonRes = await (
      await fetch(`${ctx.baseUrl}/api/tenders?won=true`, { headers: { Cookie: adminCookie } })
    ).json();
    expect(wonRes.total).toBe(1);
    expect(wonRes.items[0].id).toBe(createdIds[0]);

    const ourRes = await (
      await fetch(`${ctx.baseUrl}/api/tenders?ourOnly=true&page=1&pageSize=1&sort=winnerPrice&order=desc`, {
        headers: { Cookie: adminCookie },
      })
    ).json();
    expect(ourRes.total).toBe(2);
    expect(ourRes.items).toHaveLength(1);
    expect(ourRes.items[0].id).toBe(createdIds[1]); // 150k > 80k
    // Summary liczone ze wszystkich pasujących (2 szt. w km), nie tylko ze strony 1!
    expect(ourRes.summary.totalCount).toBe(2);
    expect(ourRes.summary.wonPercent).toBe(50);
    expect(ourRes.summary.commonScopeUnit).toBe('km');
    expect(ourRes.summary.winnerPricePerUnit).toEqual({
      unit: 'km',
      count: 2,
      min: 15_000,
      median: 15_500, // (16000 + 15000) / 2
      max: 16_000,
    });

    // Wszystkie klucze sortowania działają przez HTTP
    for (const sortKey of TENDER_SORT_KEYS) {
      const sortRes = await fetch(`${ctx.baseUrl}/api/tenders?sort=${sortKey}&order=asc`, {
        headers: { Cookie: adminCookie },
      });
      expect(sortRes.status).toBe(200);
    }
  });

  it('tworzy projekt z wygranego przetargu (create-project), chroni przed duplikacją, obsługuje force i templateId oraz ukrywa tenders w GET/POST /api/state', async () => {
    ctx = await startTestServer();
    const { cookie: adminCookie } = await setupAdmin(ctx.baseUrl);

    // Utwórz dwie firmy: VAT i ZW
    const cVat = (
      await (
        await fetch(`${ctx.baseUrl}/api/companies`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ name: 'Spółka VAT', letter: 'A', vatPayer: true }),
        })
      ).json()
    ).company;
    const cZw = (
      await (
        await fetch(`${ctx.baseUrl}/api/companies`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ name: 'Spółka ZW', letter: 'B', vatPayer: false }),
        })
      ).json()
    ).company;

    // Przetarg wygrany przez obcą firmę -> 409 przy create-project
    const lostTender = (
      await (
        await fetch(`${ctx.baseUrl}/api/tenders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            name: 'Przegrany',
            contractingAuthority: 'Zamawiający',
            resolutionDate: '2026-10-01',
            status: 'resolved',
            bidders: [{ id: 'w', name: 'Konkurent', isOurs: false, price: 50_000 }],
            winnerBidderId: 'w',
          }),
        })
      ).json()
    ).tender;

    const lostCreateProj = await fetch(
      `${ctx.baseUrl}/api/tenders/${lostTender.id}/create-project`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({}),
      }
    );
    expect(lostCreateProj.status).toBe(409);

    // Przetarg wygrany przez naszą firmę VAT (brutto 123 000 -> netto 100 000 przy 23%)
    const wonTender = (
      await (
        await fetch(`${ctx.baseUrl}/api/tenders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            name: 'Dokumentacja S7',
            contractingAuthority: 'GDDKiA Warszawa',
            description: 'Projekt budowlany',
            url: 'https://ezamowienia.gov.pl/s7',
            resolutionDate: '2026-11-01',
            status: 'resolved',
            priceBasis: 'gross',
            bidders: [
              { id: 'our', name: 'Spółka VAT', isOurs: true, companyId: cVat.id, price: 123_000 },
            ],
            winnerBidderId: 'our',
          }),
        })
      ).json()
    ).tender;

    // Nieznany templateId -> 404 atomowo (bez utworzenia projektu i bez powiązania przetargu)
    const missingTplRes = await fetch(
      `${ctx.baseUrl}/api/tenders/${wonTender.id}/create-project`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ startDate: '2026-11-25', templateId: 'tpl-non-existent' }),
      }
    );
    expect(missingTplRes.status).toBe(404);

    // Prawdziwy templateId -> 201 + wygenerowane zadania o standardowym kodzie projektu
    const usedTemplate = DEFAULT_PROJECT_TEMPLATES[0];
    const createProjRes = await fetch(
      `${ctx.baseUrl}/api/tenders/${wonTender.id}/create-project`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ startDate: '2026-11-25', templateId: usedTemplate.id }),
      }
    );
    expect(createProjRes.status).toBe(201);
    const createdProjData = await createProjRes.json();
    expect(createdProjData.project.key).toMatch(/^\d{4}-1_A$/);
    expect(createdProjData.project.projectValue).toBe(100_000);
    expect(createdProjData.project.projectValueGross).toBe(123_000);
    expect(createdProjData.project.projectVatRate).toBe(23);
    expect(createdProjData.project.clientName).toBe('GDDKiA Warszawa');
    expect(createdProjData.project.sourceTenderId).toBe(wonTender.id);
    expect(createdProjData.project.description).toContain('Projekt budowlany');
    expect(createdProjData.project.description).toContain('https://ezamowienia.gov.pl/s7');
    expect(createdProjData.tender.linkedProjectId).toBe(createdProjData.project.id);
    expect(createdProjData.tasks).toHaveLength(usedTemplate.tasks.length);
    for (const t of createdProjData.tasks) {
      expect(t.code.startsWith(`${createdProjData.project.key}-`)).toBe(true);
      expect(t.code).not.toContain('ETP');
    }
    expect(createdProjData.message || createdProjData.notice).toBeTruthy();

    // Ponowne kopiowanie bez force -> 409
    const dupRes = await fetch(
      `${ctx.baseUrl}/api/tenders/${wonTender.id}/create-project`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({}),
      }
    );
    expect(dupRes.status).toBe(409);

    // Ponowne kopiowanie z force: true i nadpisaną firmą ZW -> 201, netto = brutto, VAT 0
    const forceRes = await fetch(
      `${ctx.baseUrl}/api/tenders/${wonTender.id}/create-project`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ force: true, companyId: cZw.id }),
      }
    );
    expect(forceRes.status).toBe(201);
    const forceData = await forceRes.json();
    expect(forceData.project.key).toMatch(/^\d{4}-2_B$/);
    expect(forceData.project.projectValue).toBe(123_000);
    expect(forceData.project.projectValueGross).toBe(123_000);
    expect(forceData.project.projectVatRate).toBe(0);

    // GET /api/state nie zwraca tenders
    const stateGet = await (
      await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: adminCookie } })
    ).json();
    expect('tenders' in stateGet.state).toBe(false);

    // POST /api/state zachowuje przetargi
    const importRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        ...stateGet.state,
        tenders: [],
      }),
    });
    expect(importRes.status).toBe(200);

    const tendersAfterImport = await (
      await fetch(`${ctx.baseUrl}/api/tenders`, { headers: { Cookie: adminCookie } })
    ).json();
    expect(tendersAfterImport.total).toBe(2);

    // Zdarzenia bezpieczeństwa zostały zapisane
    const eventsRes = await (
      await fetch(`${ctx.baseUrl}/api/security/events?limit=50`, {
        headers: { Cookie: adminCookie },
      })
    ).json();
    const types = eventsRes.events.map((e: any) => e.type);
    expect(types).toContain('tender_created');
    expect(types).toContain('tender_project_created');
  });

  it('egzekwuje limit 60 zapisów/godz./użytkownik (429)', async () => {
    ctx = await startTestServer();
    const { cookie: adminCookie } = await setupAdmin(ctx.baseUrl);
    const pm = await createAndLoginUser(ctx.baseUrl, adminCookie, {
      name: 'PM Limiter',
      email: 'pm-limit@pracownia.pl',
      role: 'project_manager',
      password: 'Projekt-Wiadukt-2026-Lublin!',
    });

    for (let i = 0; i < 60; i++) {
      const r = await fetch(`${ctx.baseUrl}/api/tenders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: pm.cookie },
        body: JSON.stringify({
          name: `Przetarg ${i + 1}`,
          contractingAuthority: 'Zamawiający',
          resolutionDate: '2026-11-15',
        }),
      });
      expect(r.status).toBe(201);
    }

    const blocked = await fetch(`${ctx.baseUrl}/api/tenders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: pm.cookie },
      body: JSON.stringify({
        name: 'Przetarg 61',
        contractingAuthority: 'Zamawiający',
        resolutionDate: '2026-11-15',
      }),
    });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBeTruthy();
  });

  it('obsługuje składowe ceny naszej oferty: walidacja sumy (0,05 zł), subtypeId, contractorId TODO, mediany, wyszukiwanie i kopiowanie do projektu', () => {
    const projectTypes = [
      {
        id: 'pt-1',
        label: 'Drogi',
        color: 'sky' as const,
        order: 1,
        isActive: true,
        subtypes: [{ id: 'st-mapa', label: 'Mapa do celów projektowych', order: 1, isActive: true }],
      },
    ];

    // Składowe dla obcej oferty (isOurs: false) są odrzucane
    expect(
      validateTenderWritePayload(
        {
          name: 'Test',
          contractingAuthority: 'Gmina',
          resolutionDate: '2026-11-15',
          bidders: [
            {
              id: 'b1',
              name: 'Obcy',
              isOurs: false,
              price: 1000,
              components: [{ name: 'Mapa', amount: 1000, kind: 'own' }],
            },
          ],
        },
        { mode: 'create', callerId: 'u-1', projectTypes }
      ).ok
    ).toBe(false);

    // Różnica 0,05 zł jest akceptowana, różnica 0,06 zł odrzucana
    expect(
      validateTenderWritePayload(
        {
          name: 'Test tolerancji OK',
          contractingAuthority: 'Gmina',
          resolutionDate: '2026-11-15',
          bidders: [
            {
              id: 'b1',
              name: 'Nasza',
              isOurs: true,
              price: 1000,
              components: [
                { name: 'Mapa', amount: 400, kind: 'own', subtypeId: 'st-mapa', contractorId: 'ignored-until-contractors' },
                { name: 'Projekt', amount: 599.95, kind: 'subcontract' },
              ],
            },
          ],
        },
        { mode: 'create', callerId: 'u-1', projectTypes }
      ).ok
    ).toBe(true);

    expect(
      validateTenderWritePayload(
        {
          name: 'Test tolerancji BŁĄD',
          contractingAuthority: 'Gmina',
          resolutionDate: '2026-11-15',
          bidders: [
            {
              id: 'b1',
              name: 'Nasza',
              isOurs: true,
              price: 1000,
              components: [{ name: 'Mapa', amount: 999.94, kind: 'own' }],
            },
          ],
        },
        { mode: 'create', callerId: 'u-1', projectTypes }
      ).ok
    ).toBe(false);

    // Nieznany subtypeId odrzucany
    expect(
      validateTenderWritePayload(
        {
          name: 'Test błędny subtype',
          contractingAuthority: 'Gmina',
          resolutionDate: '2026-11-15',
          bidders: [
            {
              id: 'b1',
              name: 'Nasza',
              isOurs: true,
              price: 1000,
              components: [{ name: 'Mapa', amount: 1000, kind: 'own', subtypeId: 'non-existent' }],
            },
          ],
        },
        { mode: 'create', callerId: 'u-1', projectTypes }
      ).ok
    ).toBe(false);

    // Wyszukiwanie po nazwie/notatce składowej i mediany składowych w summary
    const tA = makeSampleTender({
      id: 'ta',
      scopeQuantity: 10,
      scopeUnit: 'km',
      bidders: [
        {
          id: 'our',
          name: 'Nasza',
          isOurs: true,
          price: 50_000,
          components: [
            { id: 'c1', name: 'Mapa', amount: 10_000, kind: 'own', subtypeId: 'st-mapa', notes: 'Ortofotomapa' },
            { id: 'c2', name: 'Geologia', amount: 40_000, kind: 'subcontract' },
          ],
        },
      ],
      winnerBidderId: 'our',
    });
    const tB = makeSampleTender({
      id: 'tb',
      scopeQuantity: 5,
      scopeUnit: 'km',
      bidders: [
        {
          id: 'our',
          name: 'Nasza',
          isOurs: true,
          price: 30_000,
          components: [
            { id: 'c3', name: 'mapa', amount: 15_000, kind: 'own' },
            { id: 'c4', name: 'Projekt', amount: 15_000, kind: 'own' },
          ],
        },
      ],
      winnerBidderId: 'our',
    });

    expect(filterTenders([tA, tB], { q: 'ortofotomapa' }).map((t) => t.id)).toEqual(['ta']);
    const summary = computeTenderSummary([tA, tB].map(toTenderListItem));
    const mapaStat = summary.componentMedians.find((m) => m.name.toLowerCase() === 'mapa');
    expect(mapaStat).toBeDefined();
    expect(mapaStat?.count).toBe(2);
    expect(mapaStat?.medianAmount).toBe(12_500);
    // na km: 10000/10 = 1000 i 15000/5 = 3000 -> mediana 2000 zł/km
    expect(mapaStat?.primaryUnitStats?.median).toBe(2_000);

    // Wykorzystanie podrodzaju w przetargach wykrywane przez findProjectSubtypeUsage
    const usage = findProjectSubtypeUsage('pt-1', 'st-mapa', { projects: [], templates: [], tenders: [tA, tB] });
    expect(usage.positionsCount).toBe(1);

    // Kopiowanie do projektu kopiuje składowe jako milestones (odbiory częściowe) i oblicza wartość z sumy składowych
    const built = buildProjectFromTender({
      tender: makeSampleTender({
        id: 't-copy',
        priceBasis: 'net',
        status: 'resolved',
        winnerBidderId: 'our',
        bidders: [
          {
            id: 'our',
            name: 'Nasza',
            isOurs: true,
            price: 50_000,
            components: [
              { id: 'c1', name: 'Mapa', amount: 10_000, kind: 'own', subtypeId: 'st-mapa' },
              { id: 'c2', name: 'Geologia', amount: 40_000, kind: 'subcontract' },
            ],
          },
        ],
      }),
      callerId: 'u-1',
      projects: [],
      companies: [],
      projectTypes,
      body: { vatRate: 23 },
      todayIso: '2026-11-22',
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.project.milestones).toHaveLength(2);
      expect(built.project.valueFromMilestones).toBe(true);
      expect(built.project.milestones?.[0]).toMatchObject({
        id: 'c1',
        name: 'Mapa',
        typeId: 'pt-1',
        subtypeId: 'st-mapa',
        amountNet: 10_000,
        amountGross: 12_300,
        isAccepted: false,
        source: 'tender',
      });
      expect(built.project.milestones?.[1]).toMatchObject({
        id: 'c2',
        name: 'Geologia',
        amountNet: 40_000,
        amountGross: 49_200,
        isAccepted: false,
        source: 'tender',
      });
      expect(built.project.projectValue).toBe(50_000);
      expect(built.project.projectValueGross).toBe(61_500);

      // filterProjectForUser ukrywa milestones i valueFromMilestones bez uprawnienia finance.view
      const filtered = filterProjectForUser(built.project, { id: 'u-dev', role: 'developer' } as any);
      expect(filtered.milestones).toBeUndefined();
      expect(filtered.valueFromMilestones).toBeUndefined();
    }

    // Migracja legacy project.valueComponents -> project.milestones w normalizeStateStructure
    const migratedState = normalizeStateStructure({
      companies: [{ id: 'c-vat', name: 'Biuro VAT', letter: 'V', isActive: true, vatPayer: true }],
      variables: { projectTypes },
      projects: [
        {
          id: 'prj-legacy-vc',
          key: '2026-1_V',
          companyId: 'c-vat',
          name: 'Legacy VC',
          projectValue: 50_000,
          projectValueGross: 61_500,
          projectVatRate: 23,
          valueComponents: [
            { id: 'vc-1', name: 'Mapa', amount: 10_000, kind: 'own', subtypeId: 'st-mapa', notes: 'Skan' },
            { id: 'vc-2', name: 'Projekt', amount: 40_000, kind: 'subcontract' },
          ],
        },
      ],
    });
    const migratedProj = migratedState.projects[0] as any;
    expect(migratedProj.valueComponents).toBeUndefined();
    expect(migratedProj.milestones).toHaveLength(2);
    expect(migratedProj.milestones[0]).toMatchObject({
      id: 'vc-1',
      name: 'Mapa',
      typeId: 'pt-1',
      subtypeId: 'st-mapa',
      amountNet: 10_000,
      amountGross: 12_300,
      isAccepted: false,
      notes: 'Skan',
      source: 'tender',
    });
  });

  it('waliduje contractorId na składowych podwykonawstwa, czyści dla own oraz tworzy zaplanowane CostItem przy kopiowaniu do projektu', async () => {
    const contractors = [
      {
        id: 'ctr-geo',
        name: 'Geo-Partner Sp. z o.o.',
        categoryIds: ['geodeta'],
        isActive: true,
        reminders: { enabled: true, daysBefore: [3, 1, 0], includeOverdue: true },
      },
    ];

    const invalidContractorRes = validateTenderWritePayload(
      {
        name: 'Przetarg z błędnym podwykonawcą',
        contractingAuthority: 'Gmina',
        resolutionDate: '2026-11-15',
        bidders: [
          {
            id: 'b1',
            name: 'Nasza',
            isOurs: true,
            price: 1000,
            components: [
              { id: 'c1', name: 'Mapa', amount: 1000, kind: 'subcontract', contractorId: 'nie-istnieje' },
            ],
          },
        ],
      },
      { mode: 'create', callerId: 'u-1', contractors }
    );
    expect(invalidContractorRes.ok).toBe(false);

    const ownStripsContractorRes = validateTenderWritePayload(
      {
        name: 'Przetarg własny',
        contractingAuthority: 'Gmina',
        resolutionDate: '2026-11-15',
        bidders: [
          {
            id: 'b1',
            name: 'Nasza',
            isOurs: true,
            price: 1000,
            components: [
              { id: 'c1', name: 'Projekt', amount: 1000, kind: 'own', contractorId: 'ctr-geo' },
            ],
          },
        ],
      },
      { mode: 'create', callerId: 'u-1', contractors }
    );
    expect(ownStripsContractorRes.ok).toBe(true);
    if (ownStripsContractorRes.ok) {
      expect(ownStripsContractorRes.tender?.bidders?.[0].components?.[0].contractorId).toBeUndefined();
    }

    const built = buildProjectFromTender({
      tender: makeSampleTender({
        id: 't-sub-cost',
        priceBasis: 'net',
        status: 'resolved',
        winnerBidderId: 'our',
        bidders: [
          {
            id: 'our',
            name: 'Nasza',
            isOurs: true,
            price: 50_000,
            components: [
              { id: 'c-own', name: 'Projekt budowlany', amount: 35_000, kind: 'own' },
              {
                id: 'c-sub',
                name: 'Geodezja powykonawcza',
                amount: 15_000,
                kind: 'subcontract',
                contractorId: 'ctr-geo',
                notes: 'Zakres wg SIWZ',
              },
            ],
          },
        ],
      }),
      callerId: 'u-1',
      projects: [],
      companies: [],
      contractors,
      todayIso: '2026-11-22',
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.project.costs).toHaveLength(1);
      expect(built.project.costs?.[0]).toMatchObject({
        title: 'Geodezja powykonawcza',
        category: 'podwykonawca',
        amountNet: 0,
        amountGross: 0,
        contractorId: 'ctr-geo',
        contractorName: 'Geo-Partner Sp. z o.o.',
        orderStatus: 'planned',
        status: 'planned',
        notes: 'Zakres wg SIWZ',
      });
    }
  });

  it('waliduje wyceny branżowe (scopeQuotes) i oferty podwykonawców wraz z limitami oraz bezpieczeństwem kluczy', () => {
    const projectTypes = [
      {
        id: 'pt-1',
        label: 'Projektowanie',
        color: 'sky' as const,
        order: 1,
        isActive: true,
        subtypes: [
          { id: 'st-ele', label: 'Branża elektryczna', order: 1, isActive: true },
          { id: 'st-geo', label: 'Geologia', order: 2, isActive: true },
        ],
      },
    ];
    const contractors = [
      {
        id: 'ctr-ele',
        name: 'Elektro-Projekt Sp. z o.o.',
        categoryIds: ['elektryk'],
        isActive: true,
        reminders: { enabled: true, daysBefore: [3, 1, 0], includeOverdue: true },
      },
    ];

    // Poprawny payload z contractorId (uzupełnia contractorName z bazy) i bez contractorId (wymaga contractorName)
    const validRes = validateTenderWritePayload(
      {
        name: 'Przetarg z wycenami branżowymi',
        contractingAuthority: 'Gmina Miejska',
        resolutionDate: '2026-12-20',
        priceBasis: 'net',
        bidders: [{ id: 'b-our', name: 'Nasza Firma', isOurs: true, price: 120_000 }],
        scopeQuotes: [
          {
            id: 'sq-1',
            name: 'Branża elektryczna',
            subtypeId: 'st-ele',
            proposedPrice: 35_000.5,
            notes: 'Stacja + WLZ',
            selectedOfferId: 'of-1',
            offers: [
              {
                id: 'of-1',
                contractorId: 'ctr-ele',
                amount: 22_000.25,
                basis: 'net',
                validUntil: '2026-12-31',
                notes: 'Ważna do końca roku',
              },
              {
                id: 'of-2',
                contractorName: 'Wolny Strzelec Jan K.',
                amount: 24_500,
              },
            ],
          },
        ],
      },
      { mode: 'create', callerId: 'u-1', projectTypes, contractors }
    );
    expect(validRes.ok).toBe(true);
    expect(validRes.tender?.scopeQuotes).toHaveLength(1);
    expect(validRes.tender?.scopeQuotes?.[0].offers[0].contractorName).toBe('Elektro-Projekt Sp. z o.o.');
    expect(validRes.tender?.scopeQuotes?.[0].selectedOfferId).toBe('of-1');

    // Brak contractorId i brak contractorName -> błąd
    const missingContractor = validateTenderWritePayload(
      {
        name: 'Test',
        contractingAuthority: 'Gmina',
        resolutionDate: '2026-12-20',
        scopeQuotes: [
          {
            name: 'Geologia',
            proposedPrice: 10_000,
            offers: [{ amount: 5_000 }],
          },
        ],
      },
      { mode: 'create', callerId: 'u-1', contractors }
    );
    expect(missingContractor.ok).toBe(false);

    // Nieistniejący contractorId -> błąd
    const unknownContractor = validateTenderWritePayload(
      {
        name: 'Test',
        contractingAuthority: 'Gmina',
        resolutionDate: '2026-12-20',
        scopeQuotes: [
          {
            name: 'Geologia',
            proposedPrice: 10_000,
            offers: [{ contractorId: 'ctr-nie-ma', amount: 5_000 }],
          },
        ],
      },
      { mode: 'create', callerId: 'u-1', contractors }
    );
    expect(unknownContractor.ok).toBe(false);

    // Nieistniejący subtypeId -> błąd
    const unknownSubtype = validateTenderWritePayload(
      {
        name: 'Test',
        contractingAuthority: 'Gmina',
        resolutionDate: '2026-12-20',
        scopeQuotes: [
          {
            name: 'Geologia',
            subtypeId: 'st-fake',
            proposedPrice: 10_000,
            offers: [],
          },
        ],
      },
      { mode: 'create', callerId: 'u-1', projectTypes, contractors }
    );
    expect(unknownSubtype.ok).toBe(false);

    // selectedOfferId należący do innej wyceny lub nieistniejący -> błąd
    const crossQuoteSelected = validateTenderWritePayload(
      {
        name: 'Test',
        contractingAuthority: 'Gmina',
        resolutionDate: '2026-12-20',
        scopeQuotes: [
          {
            id: 'sq-a',
            name: 'Elektryka',
            proposedPrice: 10_000,
            offers: [{ id: 'of-a', contractorName: 'E1', amount: 5_000 }],
            selectedOfferId: 'of-b',
          },
          {
            id: 'sq-b',
            name: 'Sanitarna',
            proposedPrice: 12_000,
            offers: [{ id: 'of-b', contractorName: 'S1', amount: 6_000 }],
          },
        ],
      },
      { mode: 'create', callerId: 'u-1' }
    );
    expect(crossQuoteSelected.ok).toBe(false);

    // Niepoprawna kwota (3 miejsca po przecinku / > max / ujemna) -> błąd
    for (const badPrice of [-1, 100.123, 1_000_000_000]) {
      const badMoneyRes = validateTenderWritePayload(
        {
          name: 'Test',
          contractingAuthority: 'Gmina',
          resolutionDate: '2026-12-20',
          scopeQuotes: [{ name: 'Mapa', proposedPrice: badPrice, offers: [] }],
        },
        { mode: 'create', callerId: 'u-1' }
      );
      expect(badMoneyRes.ok).toBe(false);
    }

    // Niepoprawna data validUntil i basis -> błąd
    expect(
      validateTenderWritePayload(
        {
          name: 'Test',
          contractingAuthority: 'Gmina',
          resolutionDate: '2026-12-20',
          scopeQuotes: [
            {
              name: 'Mapa',
              proposedPrice: 1000,
              offers: [{ contractorName: 'X', amount: 500, validUntil: '2026-02-30' }],
            },
          ],
        },
        { mode: 'create', callerId: 'u-1' }
      ).ok
    ).toBe(false);

    expect(
      validateTenderWritePayload(
        {
          name: 'Test',
          contractingAuthority: 'Gmina',
          resolutionDate: '2026-12-20',
          scopeQuotes: [
            {
              name: 'Mapa',
              proposedPrice: 1000,
              offers: [{ contractorName: 'X', amount: 500, basis: 'vat23' }],
            },
          ],
        },
        { mode: 'create', callerId: 'u-1' }
      ).ok
    ).toBe(false);

    // Limity: max 30 wycen i max 20 ofert na wycenę
    const tooManyQuotes = Array.from({ length: MAX_SCOPE_QUOTES + 1 }, (_, idx) => ({
      name: `Branża ${idx + 1}`,
      proposedPrice: 1000,
      offers: [],
    }));
    expect(
      validateTenderWritePayload(
        {
          name: 'Limit wycen',
          contractingAuthority: 'Gmina',
          resolutionDate: '2026-12-20',
          scopeQuotes: tooManyQuotes,
        },
        { mode: 'create', callerId: 'u-1' }
      ).ok
    ).toBe(false);

    const tooManyOffers = Array.from({ length: MAX_OFFERS_PER_SCOPE_QUOTE + 1 }, (_, idx) => ({
      contractorName: `Firma ${idx + 1}`,
      amount: 1000 + idx,
    }));
    expect(
      validateTenderWritePayload(
        {
          name: 'Limit ofert',
          contractingAuthority: 'Gmina',
          resolutionDate: '2026-12-20',
          scopeQuotes: [{ name: 'Elektryka', proposedPrice: 50_000, offers: tooManyOffers }],
        },
        { mode: 'create', callerId: 'u-1' }
      ).ok
    ).toBe(false);

    // Odrzucenie nieznanych kluczy oraz __proto__
    expect(
      validateTenderWritePayload(
        {
          name: 'Nieznany klucz',
          contractingAuthority: 'Gmina',
          resolutionDate: '2026-12-20',
          scopeQuotes: [{ name: 'Elektryka', proposedPrice: 5000, extraField: 123, offers: [] }],
        },
        { mode: 'create', callerId: 'u-1' }
      ).ok
    ).toBe(false);

    const pollutedPayload = JSON.parse(
      '{"name":"Polluted","contractingAuthority":"Gmina","resolutionDate":"2026-12-20","scopeQuotes":[{"name":"E","proposedPrice":100,"offers":[],"__proto__":{"polluted":true}}]}'
    );
    expect(validateTenderWritePayload(pollutedPayload, { mode: 'create', callerId: 'u-1' }).ok).toBe(false);
  });

  it('oblicza bilans wycen branżowych (computeScopeQuotesBalance): niewybrane, najtańsze, precyzja groszowa, kind=own, dyskwalifikacja, VAT', () => {
    // 1) Precyzja groszowa, branża niewybrana, wybrana droższa od najtańszej, koszt own
    const tender = makeSampleTender({
      id: 't-bal-1',
      priceBasis: 'net',
      bidders: [
        {
          id: 'our',
          name: 'Nasza Pracownia',
          isOurs: true,
          price: 1000.01,
          components: [
            { id: 'c-own', name: 'Nadzór autorski', amount: 111.12, kind: 'own' },
            { id: 'c-sub', name: 'Elektryka', amount: 888.89, kind: 'subcontract' },
          ],
        },
      ],
      scopeQuotes: [
        {
          id: 'sq-ele',
          name: 'Elektryka',
          proposedPrice: 500.1,
          offers: [
            { id: 'of-cheap', contractorName: 'Tani Volt', amount: 200.2 },
            { id: 'of-pick', contractorName: 'Solidny Volt', amount: 333.34 },
          ],
          selectedOfferId: 'of-pick',
        },
        {
          id: 'sq-geo',
          name: 'Geologia',
          proposedPrice: 300.2,
          offers: [{ id: 'of-geo-1', contractorName: 'GeoEkspert', amount: 150.05 }],
          // brak selectedOfferId -> branża niewybrana (koszt 0)
        },
      ],
    });

    const bal = computeScopeQuotesBalance(tender);
    expect(bal.quotesCount).toBe(2);
    expect(bal.selectedCount).toBe(1);
    expect(bal.unselectedCount).toBe(1);
    expect(bal.hasUnselected).toBe(true);
    expect(bal.totalProposedPrice).toBe(800.3); // 500.10 + 300.20 (bez błędu 800.3000000000001)
    expect(bal.totalSelectedCost).toBe(333.34); // niewybrana ma koszt 0
    expect(bal.totalCheapestCost).toBe(350.25); // 200.20 + 150.05
    expect(bal.ownComponentsCost).toBe(111.12);
    expect(bal.tenderBalance).toBe(555.55); // 1000.01 - 333.34 - 111.12
    expect(bal.tenderBalanceAtCheapest).toBe(538.64); // 1000.01 - 350.25 - 111.12
    expect(bal.differenceSelectedVsCheapest).toBe(-16.91); // 333.34 - 350.25

    const qEle = bal.quotes[0];
    expect(qEle.isSelected).toBe(true);
    expect(qEle.selectedCost).toBe(333.34);
    expect(qEle.cheapestOfferId).toBe('of-cheap');
    expect(qEle.cheapestCost).toBe(200.2);
    expect(qEle.margin).toBe(166.76); // 500.10 - 333.34
    expect(qEle.marginPercent).toBe(33.35);
    expect(qEle.differenceSelectedVsCheapest).toBe(133.14); // 333.34 - 200.20

    const qGeo = bal.quotes[1];
    expect(qGeo.isSelected).toBe(false);
    expect(qGeo.selectedCost).toBe(0);
    expect(qGeo.cheapestCost).toBe(150.05);
    expect(qGeo.differenceSelectedVsCheapest).toBeNull();

    // 2) Nasza oferta zdyskwalifikowana -> bilans null
    const disqTender = makeSampleTender({
      id: 't-disq',
      bidders: [{ id: 'our', name: 'Nasza', isOurs: true, price: 10_000, isDisqualified: true }],
      scopeQuotes: tender.scopeQuotes,
    });
    const disqBal = computeScopeQuotesBalance(disqTender);
    expect(disqBal.ourOfferEligible).toBe(false);
    expect(disqBal.tenderBalance).toBeNull();
    expect(disqBal.tenderBalanceAtCheapest).toBeNull();

    // 3) Niezgodność basis (gross w przetargu net) BEZ jawnego vatRate -> NIE zakłada w ciemno 23%, zwraca ostrzeżenie i null
    const vatMismatchTender = makeSampleTender({
      id: 't-vat-mismatch',
      priceBasis: 'net',
      bidders: [{ id: 'our', name: 'Nasza', isOurs: true, price: 20_000 }],
      scopeQuotes: [
        {
          id: 'sq-v',
          name: 'Mapa',
          proposedPrice: 12_000,
          offers: [{ id: 'of-gross', contractorName: 'Kartografia', amount: 12_300, basis: 'gross' }],
          selectedOfferId: 'of-gross',
        },
      ],
    });
    const balNoVat = computeScopeQuotesBalance(vatMismatchTender);
    expect(balNoVat.warnings.length).toBeGreaterThan(0);
    expect(balNoVat.quotes[0].offers[0].normalizedAmount).toBeNull();
    expect(balNoVat.quotes[0].offers[0].vatMismatchWarning).toBeTruthy();
    expect(balNoVat.totalSelectedCost).toBeNull();
    expect(balNoVat.tenderBalance).toBeNull();

    // Z jawnie podaną stawką VAT (np. 8% lub 23%) -> przelicza poprawnie bez ostrzeżeń
    const balVat23 = computeScopeQuotesBalance(vatMismatchTender, { vatRate: 23 });
    expect(balVat23.warnings).toHaveLength(0);
    expect(balVat23.quotes[0].offers[0].normalizedAmount).toBe(10_000);
    expect(balVat23.totalSelectedCost).toBe(10_000);
    expect(balVat23.tenderBalance).toBe(10_000);
  });

  it('toTenderListItem ukrywa pełne oferty, toTenderDetail zwraca szczegóły, filterTenders wyszukuje po branży/podwykonawcy, a przypomnienia nie ujawniają ofert', () => {
    const tWithQuotes = makeSampleTender({
      id: 't-vis',
      name: 'Budowa szkoły podstawowej',
      status: 'announced',
      submissionDeadline: '2026-12-15',
      resolutionDate: '2026-12-20',
      priceBasis: 'net',
      bidders: [{ id: 'our', name: 'Nasza', isOurs: true, price: 500_000 }],
      scopeQuotes: [
        {
          id: 'sq-san',
          name: 'Instalacje sanitarne HVAC',
          proposedPrice: 120_000,
          offers: [
            { id: 'of-1', contractorName: 'Klima-Żółć Sp. z o.o.', amount: 95_000 },
          ],
          selectedOfferId: 'of-1',
        },
        {
          id: 'sq-unpicked',
          name: 'Zieleń',
          proposedPrice: 20_000,
          offers: [],
        },
      ],
    });

    const listItem = toTenderListItem(tWithQuotes);
    expect('scopeQuotes' in listItem).toBe(false);
    expect(listItem.scopeQuotesCount).toBe(2);
    expect(listItem.scopeQuotesSelectedCount).toBe(1);
    expect(listItem.scopeQuotesUnselectedCount).toBe(1);
    expect(listItem.tenderBalance).toBe(405_000);

    const detail = toTenderDetail(tWithQuotes);
    expect(detail.scopeQuotes).toHaveLength(2);
    expect(detail.scopeQuotesBalance.quotes).toHaveLength(2);
    expect(detail.scopeQuotesBalance.unselectedCount).toBe(1);

    // Wyszukiwanie po nazwie branży i nazwie podwykonawcy (z polskimi znakami)
    expect(filterTenders([tWithQuotes], { q: 'hvac' }).map((t) => t.id)).toEqual(['t-vis']);
    expect(filterTenders([tWithQuotes], { q: 'klima-zolc' }).map((t) => t.id)).toEqual(['t-vis']);
    expect(filterTenders([tWithQuotes], { q: 'nieistniejacy' })).toHaveLength(0);

    // Przypomnienia e-mail NIE mogą zawierać nazw podwykonawców ani kwot ze scopeQuotes
    const digests = buildTenderReminderDigests({
      tenders: [tWithQuotes],
      users: [
        {
          id: 'u-admin',
          name: 'Admin',
          email: 'admin@pracownia.pl',
          role: 'admin',
        } as any,
      ],
      now: new Date('2026-12-12T08:00:00Z'),
      settings: {
        enabled: true,
        daysBefore: [3, 1, 0],
        includeResolution: true,
        sendHour: 8,
        timezone: 'Europe/Warsaw',
        appBaseUrl: 'https://projekty.example.pl',
      },
    });
    expect(digests).toHaveLength(1);
    const email = renderTenderReminderDigestEmail(digests[0], 'https://projekty.example.pl');
    expect(email.text).not.toContain('Klima-Żółć');
    expect(email.text).not.toContain('95 000');
    expect(email.text).not.toContain('95000');
    expect(email.html).not.toContain('Klima-Żółć');
  });

  it('buildProjectFromTender tworzy koszty podwykonawców z wycen branżowych z obsługą VAT firmy i deduplikuje składowe kind=subcontract', () => {
    const projectTypes = [
      {
        id: 'pt-1',
        label: 'Projektowanie',
        color: 'sky' as const,
        order: 1,
        isActive: true,
        subtypes: [
          { id: 'st-ele', label: 'Elektryka', order: 1, isActive: true },
          { id: 'st-geo', label: 'Geologia', order: 2, isActive: true },
        ],
      },
    ];
    const contractors = [
      {
        id: 'ctr-ele',
        name: 'Elektro-Max S.A.',
        categoryIds: ['elektryk'],
        isActive: true,
        reminders: { enabled: true, daysBefore: [3, 1, 0], includeOverdue: true },
      },
    ];
    const vatCompany: Company = {
      id: 'comp-vat',
      name: 'Pracownia VAT',
      letter: 'V',
      isActive: true,
      vatPayer: true,
    };
    const exemptCompany: Company = {
      id: 'comp-zw',
      name: 'Pracownia Zwolniona',
      letter: 'Z',
      isActive: true,
      vatPayer: false,
    };

    const tender = makeSampleTender({
      id: 't-proj-dedup',
      status: 'resolved',
      priceBasis: 'net',
      winnerBidderId: 'our',
      bidders: [
        {
          id: 'our',
          name: 'Nasza',
          isOurs: true,
          companyId: 'comp-vat',
          price: 100_000,
          components: [
            { id: 'c-own', name: 'Projekt architektoniczny', amount: 40_000, kind: 'own' },
            // Zduplikowana po nazwie z wyceną sq-ele -> nie powinna tworzyć pustego 0 zł CostItem
            { id: 'c-sub-ele', name: 'Branża elektryczna', amount: 30_000, kind: 'subcontract' },
            // Zduplikowana po subtypeId z wyceną sq-geo -> również zdeduplikowana
            { id: 'c-sub-geo', name: 'Badania podłoża', subtypeId: 'st-geo', amount: 20_000, kind: 'subcontract' },
            // Niezależna składowa podwykonawcza bez wybranej wyceny -> zachowuje 0 zł
            { id: 'c-sub-extra', name: 'Branża drogowa', amount: 10_000, kind: 'subcontract' },
          ],
        },
      ],
      scopeQuotes: [
        {
          id: 'sq-ele',
          name: 'Branża elektryczna',
          subtypeId: 'st-ele',
          proposedPrice: 30_000,
          notes: 'Zakres PN',
          offers: [
            {
              id: 'of-ele',
              contractorId: 'ctr-ele',
              amount: 20_000,
              basis: 'net',
              notes: 'Oferta po rabacie',
            },
          ],
          selectedOfferId: 'of-ele',
        },
        {
          id: 'sq-geo',
          name: 'Geologia',
          subtypeId: 'st-geo',
          proposedPrice: 20_000,
          offers: [
            {
              id: 'of-geo',
              contractorName: 'GeoWiert Sp. j.',
              amount: 12_300,
              basis: 'gross',
            },
          ],
          selectedOfferId: 'of-geo',
        },
        {
          id: 'sq-unselected',
          name: 'Zieleń',
          proposedPrice: 5_000,
          offers: [{ id: 'of-ziel', contractorName: 'Ogród', amount: 3_000 }],
          // brak wyboru -> brak CostItem
        },
      ],
    });

    const builtVat = buildProjectFromTender({
      tender,
      callerId: 'u-1',
      projects: [],
      companies: [vatCompany, exemptCompany],
      contractors,
      projectTypes,
      body: { vatRate: 23 },
      todayIso: '2026-12-10',
    });
    expect(builtVat.ok).toBe(true);
    if (builtVat.ok) {
      expect(builtVat.project.costs).toHaveLength(3);
      const eleCost = builtVat.project.costs!.find((c) => c.title === 'Branża elektryczna');
      expect(eleCost).toMatchObject({
        category: 'podwykonawca',
        amountNet: 20_000,
        amountGross: 24_600,
        vatRate: 23,
        contractorId: 'ctr-ele',
        contractorName: 'Elektro-Max S.A.',
        typeId: 'pt-1',
        subtypeId: 'st-ele',
        notes: 'Zakres PN — Oferta po rabacie',
      });
      const geoCost = builtVat.project.costs!.find((c) => c.title === 'Geologia');
      expect(geoCost).toMatchObject({
        category: 'podwykonawca',
        amountNet: 10_000,
        amountGross: 12_300,
        vatRate: 23,
        contractorName: 'GeoWiert Sp. j.',
        typeId: 'pt-1',
        subtypeId: 'st-geo',
      });
      const extraCost = builtVat.project.costs!.find((c) => c.title === 'Branża drogowa');
      expect(extraCost).toMatchObject({
        category: 'podwykonawca',
        amountNet: 0,
        amountGross: 0,
        vatRate: 23,
      });
    }

    // Firma zwolniona z VAT -> vatRate = 0, amountNet === amountGross
    const builtExempt = buildProjectFromTender({
      tender,
      callerId: 'u-1',
      projects: [],
      companies: [vatCompany, exemptCompany],
      contractors,
      projectTypes,
      body: { companyId: 'comp-zw' },
      todayIso: '2026-12-10',
    });
    expect(builtExempt.ok).toBe(true);
    if (builtExempt.ok) {
      const eleCost = builtExempt.project.costs!.find((c) => c.title === 'Branża elektryczna');
      expect(eleCost).toMatchObject({
        amountNet: 20_000,
        amountGross: 20_000,
        vatRate: 0,
      });
    }
  });

  it('API HTTP P101: zapis/edycja scopeQuotes, lista bez pełnych ofert, szczegóły z bilansem, tworzenie projektu, ochrona w /api/state i kompatybilność legacy', async () => {
    const ctx = await startTestServer();
    try {
      const { cookie: adminCookie } = await setupAdmin(ctx.baseUrl);
      const { cookie: devCookie } = await createAndLoginUser(ctx.baseUrl, adminCookie, {
        name: 'Projektant Jan',
        email: 'jan@pracownia.pl',
        role: 'developer',
        password: 'Projekt-Sanit-2026-Lublin!',
      });

      // Utwórz kontrahenta podwykonawcy
      const ctrRes = await fetch(`${ctx.baseUrl}/api/contractors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: 'Sanit-Bud Sp. z o.o.',
          categoryIds: ['projektant_branzowy'],
        }),
      });
      expect(ctrRes.status).toBe(201);
      const ctrId = (await ctrRes.json()).contractor.id;

      // Developer nie ma uprawnień tenders.edit -> 403
      const forbiddenCreate = await fetch(`${ctx.baseUrl}/api/tenders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: devCookie },
        body: JSON.stringify({
          name: 'Nieautoryzowany',
          contractingAuthority: 'Gmina',
          resolutionDate: '2026-12-20',
          scopeQuotes: [],
        }),
      });
      expect(forbiddenCreate.status).toBe(403);

      // Błędne selectedOfferId -> 400
      const badQuoteRes = await fetch(`${ctx.baseUrl}/api/tenders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: 'Błędna oferta',
          contractingAuthority: 'Gmina',
          resolutionDate: '2026-12-20',
          scopeQuotes: [
            {
              id: 'sq-1',
              name: 'Sanitarna',
              proposedPrice: 30_000,
              offers: [{ id: 'of-1', contractorId: ctrId, amount: 22_000 }],
              selectedOfferId: 'of-nie-ma',
            },
          ],
        }),
      });
      expect(badQuoteRes.status).toBe(400);

      // Utwórz przetarg z wycenami branżowymi
      const createRes = await fetch(`${ctx.baseUrl}/api/tenders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: 'Przebudowa oczyszczalni',
          contractingAuthority: 'Wody Miejskie',
          resolutionDate: '2026-12-28',
          status: 'resolved',
          priceBasis: 'net',
          bidders: [
            {
              id: 'our',
              name: 'Nasza Firma',
              isOurs: true,
              price: 150_000,
              components: [
                { id: 'c-own', name: 'Projekt technologiczny', amount: 110_000, kind: 'own' },
                { id: 'c-sub', name: 'Sanitarna', amount: 40_000, kind: 'subcontract' },
              ],
            },
          ],
          winnerBidderId: 'our',
          scopeQuotes: [
            {
              id: 'sq-san',
              name: 'Sanitarna',
              proposedPrice: 40_000,
              offers: [
                { id: 'of-1', contractorId: ctrId, amount: 25_000 },
                { id: 'of-2', contractorName: 'Tańszy Sanitar', amount: 20_000 },
              ],
              selectedOfferId: 'of-1',
            },
          ],
        }),
      });
      expect(createRes.status).toBe(201);
      const createdJson = await createRes.json();
      const tenderId = createdJson.tender.id;
      expect(createdJson.tender.scopeQuotes).toHaveLength(1);
      expect(createdJson.tender.scopeQuotesBalance.tenderBalance).toBe(15_000); // 150k - 25k - 110k
      expect(createdJson.tender.scopeQuotesBalance.tenderBalanceAtCheapest).toBe(20_000); // 150k - 20k - 110k

      // GET /api/tenders zwraca zagregowany bilans, ale NIE zwraca pełnych ofert scopeQuotes
      const listRes = await fetch(`${ctx.baseUrl}/api/tenders?q=sanit-bud`, {
        headers: { Cookie: adminCookie },
      });
      expect(listRes.status).toBe(200);
      const listJson = await listRes.json();
      expect(listJson.items).toHaveLength(1);
      expect(listJson.items[0].id).toBe(tenderId);
      expect(listJson.items[0].scopeQuotes).toBeUndefined();
      expect(listJson.items[0].scopeQuotesCount).toBe(1);
      expect(listJson.items[0].tenderBalance).toBe(15_000);

      // GET /api/tenders/:id zwraca pełne wyceny i oferty
      const detailRes = await fetch(`${ctx.baseUrl}/api/tenders/${tenderId}`, {
        headers: { Cookie: adminCookie },
      });
      expect(detailRes.status).toBe(200);
      const detailJson = await detailRes.json();
      expect(detailJson.tender.scopeQuotes).toHaveLength(1);
      expect(detailJson.tender.scopeQuotes[0].offers).toHaveLength(2);

      // PATCH z błędnym If-Match -> 409, a z poprawnym aktualizuje ofertę
      const conflictRes = await fetch(`${ctx.baseUrl}/api/tenders/${tenderId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'If-Match': '999' },
        body: JSON.stringify({ notes: 'Konflikt' }),
      });
      expect(conflictRes.status).toBe(409);

      const patchRes = await fetch(`${ctx.baseUrl}/api/tenders/${tenderId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'If-Match': '1' },
        body: JSON.stringify({
          scopeQuotes: [
            {
              id: 'sq-san',
              name: 'Sanitarna',
              proposedPrice: 40_000,
              offers: [
                { id: 'of-1', contractorId: ctrId, amount: 25_000 },
                { id: 'of-2', contractorName: 'Tańszy Sanitar', amount: 20_000 },
              ],
              selectedOfferId: 'of-2',
            },
          ],
        }),
      });
      expect(patchRes.status).toBe(200);
      const patchedJson = await patchRes.json();
      expect(patchedJson.tender.scopeQuotesBalance.tenderBalance).toBe(20_000);

      // Kopiowanie przetargu do projektu przenosi koszt 20 000 zł z wybranej oferty i deduplikuje składową
      const cpRes = await fetch(`${ctx.baseUrl}/api/tenders/${tenderId}/create-project`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ vatRate: 23 }),
      });
      expect(cpRes.status).toBe(201);
      const cpJson = await cpRes.json();
      expect(cpJson.project.costs).toHaveLength(1);
      expect(cpJson.project.costs[0]).toMatchObject({
        title: 'Sanitarna',
        category: 'podwykonawca',
        amountNet: 20_000,
        amountGross: 24_600,
        contractorName: 'Tańszy Sanitar',
      });

      // Utwórz starszy (legacy) przetarg bez scopeQuotes i sprawdź POST /api/state
      const legacyCreateRes = await fetch(`${ctx.baseUrl}/api/tenders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: 'Legacy przetarg bez wycen',
          contractingAuthority: 'Urząd Miasta',
          resolutionDate: '2026-12-30',
        }),
      });
      expect(legacyCreateRes.status).toBe(201);
      const legacyTender = (await legacyCreateRes.json()).tender;
      expect(legacyTender.scopeQuotes).toBeUndefined();
      expect(legacyTender.scopeQuotesBalance.quotesCount).toBe(0);

      const stateGetRes = await fetch(`${ctx.baseUrl}/api/state`, {
        headers: { Cookie: adminCookie },
      });
      expect(stateGetRes.status).toBe(200);
      const currentState = (await stateGetRes.json()).state;

      // POST /api/state nie nadpisuje przetargów i zachowuje scopeQuotes
      const statePostRes = await fetch(`${ctx.baseUrl}/api/state`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          ...currentState,
          tenders: [],
        }),
      });
      expect(statePostRes.status).toBe(200);

      const afterDetailRes = await fetch(`${ctx.baseUrl}/api/tenders/${tenderId}`, {
        headers: { Cookie: adminCookie },
      });
      expect(afterDetailRes.status).toBe(200);
      expect((await afterDetailRes.json()).tender.scopeQuotes).toHaveLength(1);
    } finally {
      await ctx.close();
    }
  });
});

describe('Zadanie P104 – powiązanie składowej z wyceną branżową i tworzenie projektu', () => {
  const contractorsList = [
    {
      id: 'ctr-san',
      name: 'Sanitex Sp. z o.o.',
      categoryIds: ['sanitarny'],
      isActive: true,
      reminders: { enabled: true, daysBefore: [3, 1, 0], includeOverdue: true },
    },
    {
      id: 'ctr-geo',
      name: 'GeoScan S.C.',
      categoryIds: ['geodeta'],
      isActive: true,
      reminders: { enabled: true, daysBefore: [3, 1, 0], includeOverdue: true },
    },
  ];

  it('resolveComponentFromScopeQuote tworzy czystą składową bez skutków ubocznych i z proposedPrice', () => {
    const quote = {
      id: 'sq-san',
      name: 'Instalacje sanitarne',
      subtypeId: 'st-san',
      proposedPrice: 42_500.75,
      selectedOfferId: 'of-san-1',
      offers: [
        { id: 'of-san-1', contractorId: 'ctr-san', contractorName: 'Sanitex Sp. z o.o.', amount: 28_000 },
      ],
    };
    const comp = resolveComponentFromScopeQuote(quote, quote.offers[0]);
    expect(comp).toEqual({
      id: 'comp-sq-san-of-san-1',
      name: 'Instalacje sanitarne',
      amount: 42_500.75,
      kind: 'subcontract',
      subtypeId: 'st-san',
      contractorId: 'ctr-san',
      contractorName: 'Sanitex Sp. z o.o.',
      sourceScopeQuoteId: 'sq-san',
      sourceOfferId: 'of-san-1',
    });

    const manualComp = resolveComponentFromScopeQuote(
      { id: 'sq-2', name: 'Geologia', proposedPrice: 12_000, offers: [] },
      { id: 'of-2', contractorName: 'Jan Geolog', amount: 8_500 }
    );
    expect(manualComp.contractorId).toBeUndefined();
    expect(manualComp.contractorName).toBe('Jan Geolog');
    expect(manualComp.amount).toBe(12_000);
  });

  it('waliduje jawne powiązanie składowej (sourceScopeQuoteId + sourceOfferId) i automatycznie odpina przy zmianie wybranej oferty', () => {
    const baseScopeQuotes = [
      {
        id: 'sq-san',
        name: 'Sanitarna',
        proposedPrice: 40_000,
        offers: [
          { id: 'of-1', contractorId: 'ctr-san', amount: 25_000 },
          { id: 'of-2', contractorName: 'Tańszy Podwykonawca', amount: 19_000 },
        ],
        selectedOfferId: 'of-1',
      },
    ];

    // Poprawne jawne powiązanie + hydracja contractorName z bazy kontrahentów
    const okCreate = validateTenderWritePayload(
      {
        name: 'Przetarg powiązany',
        contractingAuthority: 'Gmina',
        resolutionDate: '2026-12-20',
        scopeQuotes: baseScopeQuotes,
        bidders: [
          {
            id: 'our',
            name: 'Nasza Firma',
            isOurs: true,
            price: 40_000,
            components: [
              {
                id: 'c-1',
                name: 'Sanitarna (pozycja przetargowa)',
                amount: 40_000,
                kind: 'subcontract',
                contractorId: 'ctr-san',
                sourceScopeQuoteId: 'sq-san',
                sourceOfferId: 'of-1',
              },
            ],
          },
        ],
      },
      { mode: 'create', callerId: 'u-1', contractors: contractorsList }
    );
    expect(okCreate.ok).toBe(true);
    expect(okCreate.tender?.bidders?.[0].components?.[0].contractorName).toBe('Sanitex Sp. z o.o.');

    // Błąd: sourceScopeQuoteId niedozwolone przy kind='own'
    const badOwn = validateTenderWritePayload(
      {
        name: 'Bad own',
        contractingAuthority: 'Gmina',
        resolutionDate: '2026-12-20',
        scopeQuotes: baseScopeQuotes,
        bidders: [
          {
            id: 'our',
            name: 'Nasza Firma',
            isOurs: true,
            price: 40_000,
            components: [
              {
                id: 'c-own',
                name: 'Własna',
                amount: 40_000,
                kind: 'own',
                sourceScopeQuoteId: 'sq-san',
                sourceOfferId: 'of-1',
              },
            ],
          },
        ],
      },
      { mode: 'create', callerId: 'u-1', contractors: contractorsList }
    );
    expect(badOwn.ok).toBe(false);

    // Błąd: powiązana składowa bez contractorId i bez contractorName
    const badNoContractor = validateTenderWritePayload(
      {
        name: 'No contractor',
        contractingAuthority: 'Gmina',
        resolutionDate: '2026-12-20',
        scopeQuotes: baseScopeQuotes,
        bidders: [
          {
            id: 'our',
            name: 'Nasza Firma',
            isOurs: true,
            price: 40_000,
            components: [
              {
                id: 'c-1',
                name: 'Sanitarna',
                amount: 40_000,
                kind: 'subcontract',
                sourceScopeQuoteId: 'sq-san',
                sourceOfferId: 'of-1',
              },
            ],
          },
        ],
      },
      { mode: 'create', callerId: 'u-1', contractors: contractorsList }
    );
    expect(badNoContractor.ok).toBe(false);

    // Błąd: tylko jeden z pary (sourceScopeQuoteId bez sourceOfferId)
    const badHalfLink = validateTenderWritePayload(
      {
        name: 'Half link',
        contractingAuthority: 'Gmina',
        resolutionDate: '2026-12-20',
        scopeQuotes: baseScopeQuotes,
        bidders: [
          {
            id: 'our',
            name: 'Nasza Firma',
            isOurs: true,
            price: 40_000,
            components: [
              {
                id: 'c-1',
                name: 'Sanitarna',
                amount: 40_000,
                kind: 'subcontract',
                contractorName: 'X',
                sourceScopeQuoteId: 'sq-san',
              },
            ],
          },
        ],
      },
      { mode: 'create', callerId: 'u-1', contractors: contractorsList }
    );
    expect(badHalfLink.ok).toBe(false);

    // Błąd: niewybrana oferta (of-2) na starcie
    const badUnselected = validateTenderWritePayload(
      {
        name: 'Unselected',
        contractingAuthority: 'Gmina',
        resolutionDate: '2026-12-20',
        scopeQuotes: baseScopeQuotes,
        bidders: [
          {
            id: 'our',
            name: 'Nasza Firma',
            isOurs: true,
            price: 40_000,
            components: [
              {
                id: 'c-1',
                name: 'Sanitarna',
                amount: 40_000,
                kind: 'subcontract',
                contractorName: 'X',
                sourceScopeQuoteId: 'sq-san',
                sourceOfferId: 'of-2',
              },
            ],
          },
        ],
      },
      { mode: 'create', callerId: 'u-1', contractors: contractorsList }
    );
    expect(badUnselected.ok).toBe(false);

    // Błąd: dwie składowe wskazujące tę samą wybraną ofertę
    const badDuplicate = validateTenderWritePayload(
      {
        name: 'Duplicate link',
        contractingAuthority: 'Gmina',
        resolutionDate: '2026-12-20',
        scopeQuotes: baseScopeQuotes,
        bidders: [
          {
            id: 'our',
            name: 'Nasza Firma',
            isOurs: true,
            price: 80_000,
            components: [
              {
                id: 'c-1',
                name: 'S1',
                amount: 40_000,
                kind: 'subcontract',
                contractorName: 'A',
                sourceScopeQuoteId: 'sq-san',
                sourceOfferId: 'of-1',
              },
              {
                id: 'c-2',
                name: 'S2',
                amount: 40_000,
                kind: 'subcontract',
                contractorName: 'A',
                sourceScopeQuoteId: 'sq-san',
                sourceOfferId: 'of-1',
              },
            ],
          },
        ],
      },
      { mode: 'create', callerId: 'u-1', contractors: contractorsList }
    );
    expect(badDuplicate.ok).toBe(false);

    // Automatyczne odpięcie na update: gdy zmienimy wybraną ofertę na of-2, stara składowa zachowuje kwotę i traci sourceScopeQuoteId/sourceOfferId
    const existingTender = okCreate.tender!;
    const patchRes = validateTenderWritePayload(
      {
        scopeQuotes: [
          {
            ...baseScopeQuotes[0],
            selectedOfferId: 'of-2',
          },
        ],
        bidders: existingTender.bidders,
      },
      { mode: 'update', existingTender, callerId: 'u-1', contractors: contractorsList }
    );
    expect(patchRes.ok).toBe(true);
    const updatedComp = patchRes.tender?.bidders?.[0].components?.[0];
    expect(updatedComp?.amount).toBe(40_000);
    expect(updatedComp?.contractorName).toBe('Sanitex Sp. z o.o.');
    expect(updatedComp?.sourceScopeQuoteId).toBeUndefined();
    expect(updatedComp?.sourceOfferId).toBeUndefined();
  });

  it('computeScopeQuotesBalance emituje ostrzeżenie dla osieroconego powiązania i filterTenders wyszukuje po contractorName', () => {
    const tender: Tender = {
      id: 't-orph',
      name: 'Przetarg Sierota',
      contractingAuthority: 'Urząd',
      resolutionDate: '2026-12-20',
      status: 'announced',
      priceBasis: 'net',
      createdBy: 'u-1',
      revision: 1,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
      bidders: [
        {
          id: 'our',
          name: 'Nasza',
          isOurs: true,
          price: 90_000,
          components: [
            { id: 'c-own', name: 'Koordynacja', amount: 50_000, kind: 'own' },
            {
              id: 'c-sub',
              name: 'Branża Sanitarna',
              amount: 40_000,
              kind: 'subcontract',
              contractorName: 'UnikalnyHydraulik',
              sourceScopeQuoteId: 'sq-san',
              sourceOfferId: 'of-1',
            },
          ],
        },
      ],
      scopeQuotes: [
        {
          id: 'sq-san',
          name: 'Sanitarna',
          proposedPrice: 40_000,
          offers: [
            { id: 'of-1', contractorName: 'X', amount: 22_000 },
            { id: 'of-2', contractorName: 'Y', amount: 24_000 },
          ],
          selectedOfferId: 'of-2',
        },
      ],
    };

    const balance = computeScopeQuotesBalance(tender);
    expect(balance.warnings).toContain('Składowa "Branża Sanitarna" nie ma już wybranej oferty.');
    expect(balance.totalSelectedCost).toBe(24_000);
    expect(balance.ownComponentsCost).toBe(50_000);

    const hits = filterTenders([tender], { q: 'UnikalnyHydraulik' });
    expect(hits.map((h) => h.id)).toEqual(['t-orph']);
  });

  it('buildProjectFromTender tworzy wyceny przychod/koszt, zachowuje etapy i wykrywa rozbieżność sumy ofertowej', () => {
    const vatPayerCompany: Company = { id: 'comp-vat', name: 'Biuro VAT', letter: 'V', vatPayer: true, isActive: true };
    const vatExemptCompany: Company = { id: 'comp-exempt', name: 'Biuro Zwolnione', letter: 'Z', vatPayer: false, isActive: true };

    const tender: Tender = {
      id: 't-p104-build',
      name: 'Szkoła Podstawowa',
      contractingAuthority: 'Gmina Test',
      resolutionDate: '2026-12-01',
      status: 'resolved',
      priceBasis: 'net',
      winnerBidderId: 'our',
      createdBy: 'u-1',
      revision: 1,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      bidders: [
        {
          id: 'our',
          name: 'Nasza Firma',
          isOurs: true,
          companyId: 'comp-vat',
          price: 100_000,
          components: [
            { id: 'c-own', name: 'Architektura', amount: 50_000, kind: 'own' },
            {
              id: 'c-linked',
              name: 'Pozycja inna niż nazwa wyceny',
              amount: 35_000,
              kind: 'subcontract',
              contractorId: 'ctr-san',
              contractorName: 'Sanitex Sp. z o.o.',
              sourceScopeQuoteId: 'sq-san',
              sourceOfferId: 'of-san',
            },
            {
              id: 'c-unlinked',
              name: 'Geodezja niepowiązana',
              amount: 10_000, // suma składników 95 000 != 100 000 -> warning
              kind: 'subcontract',
              contractorId: 'ctr-geo',
              contractorName: 'GeoScan S.C.',
            },
          ],
        },
      ],
      scopeQuotes: [
        {
          id: 'sq-san',
          name: 'Sanitarna',
          subtypeId: 'st-san',
          proposedPrice: 35_000,
          selectedOfferId: 'of-san',
          offers: [{ id: 'of-san', contractorId: 'ctr-san', contractorName: 'Sanitex Sp. z o.o.', amount: 22_000 }],
        },
      ],
    };

    const res = buildProjectFromTender({
      tender,
      callerId: 'u-1',
      projects: [],
      companies: [vatPayerCompany, vatExemptCompany],
      contractors: contractorsList,
      body: { vatRate: 23 },
      todayIso: '2026-12-01',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected ok');

    // Brak duplikatu kosztów: dokładnie 1 z scopeQuotes (22 000) + 1 niepowiązany subcontract (0 zł)
    const costs = res.project.costs || [];
    expect(costs).toHaveLength(2);
    const sanCost = costs.find((c) => c.title === 'Sanitarna');
    const geoCost = costs.find((c) => c.title === 'Geodezja niepowiązana');
    expect(sanCost).toMatchObject({
      category: 'podwykonawca',
      amountNet: 22_000,
      amountGross: 27_060,
      contractorId: 'ctr-san',
      contractorName: 'Sanitex Sp. z o.o.',
    });
    expect(sanCost?.sourceQuotationId).toBeTruthy();
    expect(geoCost).toMatchObject({
      category: 'podwykonawca',
      amountNet: 0,
      amountGross: 0,
      contractorId: 'ctr-geo',
      contractorName: 'GeoScan S.C.',
    });

    // Wyceny w projekcie: 1 typu 'koszt' (dla wybranej oferty) + 3 typu 'przychod'
    const quotations = res.project.quotations || [];
    const costQuots = quotations.filter((q) => q.type === 'koszt');
    const revQuots = quotations.filter((q) => q.type === 'przychod');
    expect(costQuots).toHaveLength(1);
    expect(costQuots[0]).toMatchObject({
      id: sanCost?.sourceQuotationId,
      linkedCostId: sanCost?.id,
      isChosenOffer: true,
      isSelected: true,
      status: 'accepted',
      contractorId: 'ctr-san',
      companyName: 'Sanitex Sp. z o.o.',
      totalNet: 22_000,
      totalGross: 27_060,
      taxType: 'netto',
      vatRate: 23,
    });
    expect(revQuots).toHaveLength(3);
    expect(revQuots.every((q) => q.status === 'draft' && q.isSelected === true)).toBe(true);
    expect(revQuots.find((q) => q.title === 'Pozycja inna niż nazwa wyceny')?.contractorId).toBe('ctr-san');
    expect(revQuots.find((q) => q.title === 'Architektura')?.contractorId).toBeUndefined();

    // Etapy zachowane ze składowych oferty
    expect(res.project.valueFromMilestones).toBe(true);
    expect(res.project.milestones).toHaveLength(3);
    expect(res.project.projectValue).toBe(95_000);

    // Rozbieżność sumy składowych przychodu (95 000 vs 100 000) emituje ostrzeżenie, ale projekt powstaje
    expect(res.warnings).toBeDefined();
    expect(res.warnings!.some((w) => w.includes('95') && w.includes('100'))).toBe(true);

    // Firma zwolniona z VAT (vatPayer: false) -> vatRate: 0 i taxType: 'zwolniony'
    const exemptRes = buildProjectFromTender({
      tender: { ...tender, id: 't-exempt', linkedProjectId: undefined },
      callerId: 'u-1',
      projects: [],
      companies: [vatPayerCompany, vatExemptCompany],
      contractors: contractorsList,
      body: { companyId: 'comp-exempt', vatRate: 23 },
      todayIso: '2026-12-01',
    });
    expect(exemptRes.ok).toBe(true);
    if (exemptRes.ok) {
      expect(exemptRes.project.projectVatRate).toBe(0);
      expect((exemptRes.project.costs || [])[0].vatRate).toBe(0);
      expect(exemptRes.project.quotations?.every((q) => q.vatRate === 0 && q.taxType === 'zwolniony')).toBe(true);
    }
  });

  it('API: PATCH auto-odpięcie + POST /api/tenders/:id/create-project zwraca warnings, costs, quotations i milestones', async () => {
    const ctx = await startTestServer();
    try {
      const { cookie: adminCookie } = await setupAdmin(ctx.baseUrl);
      const compRes = await fetch(`${ctx.baseUrl}/api/companies`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ name: 'Pracownia P104', letter: 'P', vatPayer: true }),
      });
      const { company } = await compRes.json();

      const ctrRes = await fetch(`${ctx.baseUrl}/api/contractors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ name: 'Elektro-P104', categoryIds: ['inne'] }),
      });
      const ctrId = (await ctrRes.json()).contractor.id;

      const createRes = await fetch(`${ctx.baseUrl}/api/tenders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: 'Hala P104',
          contractingAuthority: 'Powiat',
          resolutionDate: '2026-12-20',
          status: 'resolved',
          priceBasis: 'net',
          bidders: [
            {
              id: 'our',
              name: 'Nasza',
              isOurs: true,
              companyId: company.id,
              price: 110_000,
              components: [
                { id: 'c1', name: 'Własne', amount: 80_000, kind: 'own' },
                {
                  id: 'c2',
                  name: 'Elektryka (pozycja)',
                  amount: 30_000,
                  kind: 'subcontract',
                  contractorId: ctrId,
                  sourceScopeQuoteId: 'sq-ele',
                  sourceOfferId: 'of-1',
                },
              ],
            },
          ],
          winnerBidderId: 'our',
          scopeQuotes: [
            {
              id: 'sq-ele',
              name: 'Branża elektryczna',
              proposedPrice: 30_000,
              offers: [
                { id: 'of-1', contractorId: ctrId, amount: 18_000 },
                { id: 'of-2', contractorName: 'Tańszy Elektro', amount: 15_000 },
              ],
              selectedOfferId: 'of-1',
            },
          ],
        }),
      });
      expect(createRes.status).toBe(201);
      const { tender } = await createRes.json();
      expect(tender.bidders[0].components[1].contractorName).toBe('Elektro-P104');

      // Zmiana wybranej oferty odpina sourceScopeQuoteId/sourceOfferId z c2 (nawet bez przesyłania bidders)
      const patchRes = await fetch(`${ctx.baseUrl}/api/tenders/${tender.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'If-Match': '1' },
        body: JSON.stringify({
          scopeQuotes: [
            {
              id: 'sq-ele',
              name: 'Branża elektryczna',
              proposedPrice: 30_000,
              offers: [
                { id: 'of-1', contractorId: ctrId, amount: 18_000 },
                { id: 'of-2', contractorName: 'Tańszy Elektro', amount: 15_000 },
              ],
              selectedOfferId: 'of-2',
            },
          ],
        }),
      });
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()).tender;
      expect(patched.bidders[0].components[1].sourceScopeQuoteId).toBeUndefined();
      expect(patched.bidders[0].components[1].amount).toBe(30_000);

      // Utworzenie projektu z przetargu przenosi koszty, wyceny i etapy
      const cpRes = await fetch(`${ctx.baseUrl}/api/tenders/${tender.id}/create-project`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ vatRate: 23 }),
      });
      expect(cpRes.status).toBe(201);
      const cpJson = await cpRes.json();
      expect(cpJson.warnings).toBeUndefined();
      expect(cpJson.project.milestones).toHaveLength(2);
      expect(cpJson.project.costs.some((c: any) => c.amountNet === 15_000 && c.contractorName === 'Tańszy Elektro')).toBe(true);
      expect(cpJson.project.quotations.filter((q: any) => q.type === 'koszt')).toHaveLength(1);
      expect(cpJson.project.quotations.filter((q: any) => q.type === 'przychod')).toHaveLength(2);
    } finally {
      await ctx.close();
    }
  });
});


