import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { createApp, type CreateAppOptions } from '../../server.js';
import type { Company, Tender, VatExemptionLimit } from '../types/index.js';
import {
  buildProjectFromTender,
  computeScopeQuotesBalance,
  computeTenderSummary,
  migrateTendersOnStartup,
  TENDER_WATCHING_BLOCK_ERROR,
  toTenderListItem,
  validateTenderWritePayload,
} from '../utils/tenders.js';
import {
  buildVatLimitTenderCheckContext,
  computeVatLimitUsageWithTenders,
  doesTenderExceedVatLimit,
  getTenderRevenueEntries,
  matchActiveTenderForVatLimit,
  simulateVatLimit,
} from '../utils/vatLimitTenders.js';
import { renderTenderReminderDigestEmail } from '../utils/tenderReminders.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ADMIN_PASS = 'Księżyc-Wiosna-2026!X';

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
  const dataDir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p137-'));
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
      name: 'Administrator P137',
      email: 'admin.p137@pracownia.pl',
      password: ADMIN_PASS,
    }),
  });
  expect(res.status).toBe(200);
  return { cookie: extractSessionCookie(res), user: (await res.json()).user };
}

const VAT_RATES_23 = [
  { id: 'v23', value: 23, label: '23%', name: '23%', rate: 23, isDefault: true, isSystem: true },
];

function makeCompany(overrides: Partial<Company> = {}): Company {
  return {
    id: overrides.id ?? 'comp-zw',
    name: overrides.name ?? 'Firma Zwolniona',
    letter: overrides.letter ?? 'Z',
    isActive: overrides.isActive ?? true,
    vatPayer: overrides.vatPayer ?? false,
    ...overrides,
  };
}

function makeTender(overrides: Partial<Tender> = {}): Tender {
  return {
    id: overrides.id ?? 't-1',
    name: overrides.name ?? 'Przetarg P137',
    contractingAuthority: overrides.contractingAuthority ?? 'Gmina Testowa',
    resolutionDate: overrides.resolutionDate ?? '2026-06-15',
    executionDate: overrides.executionDate ?? '2026-09-30',
    status: overrides.status ?? 'announced',
    priceBasis: overrides.priceBasis ?? 'net',
    bidders: overrides.bidders ?? [
      { id: 'b-our', name: 'Nasza Firma', price: 100_000, isOurs: true },
    ],
    createdAt: '2026-06-01T10:00:00.000Z',
    createdBy: 'u-1',
    updatedAt: '2026-06-01T10:00:00.000Z',
    revision: 1,
    ...overrides,
  };
}

describe('P137: przetarg — firma i tryb „Startujemy / Obserwujemy”', () => {
  const servers: TestServerContext[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const ctx = servers.pop();
      if (ctx) await ctx.close();
    }
  });

  it('limit VAT: liczy tylko bidding + firma zwolniona z VAT; pomija płatnika, brak firmy, watching i linkedProjectId', () => {
    const compZw = makeCompany({ id: 'c-zw', name: 'Biuro ZW', letter: 'Z', vatPayer: false });
    const compVat = makeCompany({ id: 'c-vat', name: 'Spółka VAT', letter: 'V', vatPayer: true });
    const companies = [compZw, compVat];
    const limits: VatExemptionLimit[] = [{ year: 2026, limitPln: 200_000 }];

    const tBiddingZw = makeTender({
      id: 't-bid-zw',
      companyId: 'c-zw',
      participation: 'bidding',
      bidders: [{ id: 'b1', name: 'Nasza', price: 80_000, isOurs: true }],
    });
    const tLegacyDefaultZw = makeTender({
      id: 't-legacy-zw',
      companyId: 'c-zw',
      // brak participation -> domyślnie bidding
      bidders: [{ id: 'b1', name: 'Nasza', price: 30_000, isOurs: true }],
    });
    const tWatchingZw = makeTender({
      id: 't-watch-zw',
      companyId: 'c-zw',
      participation: 'watching',
      bidders: [{ id: 'b1', name: 'Nasza', price: 150_000, isOurs: true }],
    });
    const tBiddingVat = makeTender({
      id: 't-bid-vat',
      companyId: 'c-vat',
      participation: 'bidding',
      bidders: [{ id: 'b1', name: 'Nasza', price: 120_000, isOurs: true }],
    });
    const tBiddingNoCompany = makeTender({
      id: 't-bid-none',
      participation: 'bidding',
      bidders: [{ id: 'b1', name: 'Nasza', price: 90_000, isOurs: true }],
    });
    const tLinked = makeTender({
      id: 't-linked',
      companyId: 'c-zw',
      participation: 'bidding',
      linkedProjectId: 'proj-1',
      status: 'resolved',
      winnerBidderId: 'b1',
      bidders: [{ id: 'b1', name: 'Nasza', price: 70_000, isOurs: true }],
    });
    // tender.companyId ma pierwszeństwo nad historycznym bidder.companyId
    const tTopLevelWins = makeTender({
      id: 't-override',
      companyId: 'c-vat',
      participation: 'bidding',
      bidders: [{ id: 'b1', name: 'Nasza', price: 50_000, isOurs: true, companyId: 'c-zw' }],
    });

    const allTenders = [
      tBiddingZw,
      tLegacyDefaultZw,
      tWatchingZw,
      tBiddingVat,
      tBiddingNoCompany,
      tLinked,
      tTopLevelWins,
    ];

    expect(matchActiveTenderForVatLimit(tBiddingZw, companies).active).toBe(true);
    expect(matchActiveTenderForVatLimit(tLegacyDefaultZw, companies).active).toBe(true);
    expect(matchActiveTenderForVatLimit(tWatchingZw, companies).active).toBe(false);
    expect(matchActiveTenderForVatLimit(tBiddingVat, companies).active).toBe(false);
    expect(matchActiveTenderForVatLimit(tBiddingNoCompany, companies).active).toBe(false);
    expect(matchActiveTenderForVatLimit(tLinked, companies).active).toBe(false);
    expect(matchActiveTenderForVatLimit(tTopLevelWins, companies).active).toBe(false);

    expect(getTenderRevenueEntries(tWatchingZw, companies, VAT_RATES_23).entries).toEqual([]);
    expect(getTenderRevenueEntries(tBiddingZw, companies, VAT_RATES_23).companyId).toBe('c-zw');

    const usage = computeVatLimitUsageWithTenders({
      projects: [],
      tenders: allTenders,
      companies,
      limits,
      vatRates: VAT_RATES_23,
      todayIso: '2026-06-01',
    });
    expect(usage).toHaveLength(1);
    expect(usage[0].companyId).toBe('c-zw');
    expect(usage[0].tendersPln).toBe(110_000); // tylko 80k + 30k
    expect(usage[0].usedPln).toBe(110_000);
    expect(usage[0].exceeded).toBe(false);

    const ctx = buildVatLimitTenderCheckContext({
      projects: [],
      tenders: allTenders,
      companies,
      limits,
      vatRates: VAT_RATES_23,
      todayIso: '2026-06-01',
    });
    expect(doesTenderExceedVatLimit(tWatchingZw, ctx)).toBe(false);
    expect(doesTenderExceedVatLimit(tBiddingZw, ctx)).toBe(false);

    const sim = simulateVatLimit({
      companyId: 'c-zw',
      extraEntries: [{ date: '2026-10-01', amountNet: 100_000 }],
      projects: [],
      tenders: allTenders,
      companies,
      limits,
      vatRates: VAT_RATES_23,
      todayIso: '2026-06-01',
    });
    const row2026 = sim.find((r) => r.year === 2026)!;
    expect(row2026.tendersPln).toBe(110_000);
    expect(row2026.willExceed).toBe(true);
    expect(row2026.shortfallPln).toBe(10_000);
  });

  it('migracja historycznych przetargów: domyślne bidding i przeniesienie ourOffer.companyId bez zmiany wyniku limitu VAT', () => {
    const compZw = makeCompany({ id: 'c-zw', vatPayer: false });
    const compVat = makeCompany({ id: 'c-vat', vatPayer: true });
    const companies = [compZw, compVat];
    const limits: VatExemptionLimit[] = [{ year: 2026, limitPln: 200_000 }];

    const legacyTenderZw: Tender = {
      id: 't-leg-1',
      name: 'Legacy ZW',
      contractingAuthority: 'Gmina A',
      resolutionDate: '2026-05-01',
      executionDate: '2026-11-01',
      status: 'announced',
      priceBasis: 'net',
      bidders: [{ id: 'b1', name: 'Nasza ZW', price: 65_000, isOurs: true, companyId: 'c-zw' }],
      createdAt: '2026-04-01T00:00:00.000Z',
      createdBy: 'u-1',
      updatedAt: '2026-04-01T00:00:00.000Z',
      revision: 1,
    };
    const legacyTenderWon: Tender = {
      id: 't-leg-2',
      name: 'Legacy Won',
      contractingAuthority: 'Gmina B',
      resolutionDate: '2026-05-10',
      executionDate: '2026-12-01',
      status: 'resolved',
      winnerBidderId: 'b1',
      priceBasis: 'net',
      bidders: [{ id: 'b1', name: 'Nasza ZW', price: 45_000, isOurs: true, companyId: 'c-zw' }],
      createdAt: '2026-04-01T00:00:00.000Z',
      createdBy: 'u-1',
      updatedAt: '2026-04-01T00:00:00.000Z',
      revision: 1,
    };
    const legacyTenderNoCompany: Tender = {
      id: 't-leg-3',
      name: 'Legacy No Comp',
      contractingAuthority: 'Gmina C',
      resolutionDate: '2026-05-20',
      status: 'announced',
      priceBasis: 'gross',
      bidders: [{ id: 'b1', name: 'Konkurent', price: 99_000, isOurs: false }],
      createdAt: '2026-04-01T00:00:00.000Z',
      createdBy: 'u-1',
      updatedAt: '2026-04-01T00:00:00.000Z',
      revision: 1,
    };

    const state = { tenders: [legacyTenderZw, legacyTenderWon, legacyTenderNoCompany] };

    const usageBefore = computeVatLimitUsageWithTenders({
      projects: [],
      tenders: state.tenders,
      companies,
      limits,
      vatRates: VAT_RATES_23,
      todayIso: '2026-06-01',
    });

    const mig1 = migrateTendersOnStartup(state);
    expect(mig1.changed).toBe(true);
    expect(mig1.participationUpdated).toBe(3);
    expect(mig1.companyIdMigrated).toBe(2);

    expect(legacyTenderZw.participation).toBe('bidding');
    expect(legacyTenderZw.companyId).toBe('c-zw');
    expect(legacyTenderZw.bidders[0].companyId).toBe('c-zw'); // pole historyczne zachowane

    expect(legacyTenderWon.participation).toBe('bidding');
    expect(legacyTenderWon.companyId).toBe('c-zw');

    expect(legacyTenderNoCompany.participation).toBe('bidding');
    expect(legacyTenderNoCompany.companyId).toBeUndefined();

    const usageAfter = computeVatLimitUsageWithTenders({
      projects: [],
      tenders: state.tenders,
      companies,
      limits,
      vatRates: VAT_RATES_23,
      todayIso: '2026-06-01',
    });
    expect(usageAfter).toEqual(usageBefore);

    // Idempotentność
    const mig2 = migrateTendersOnStartup(state);
    expect(mig2.changed).toBe(false);
    expect(mig2.participationUpdated).toBe(0);
    expect(mig2.companyIdMigrated).toBe(0);
  });

  it('bilans przetargu stosuje reguły VAT firmy (płatnik/brak firmy = netto, zwolniona = brutto)', () => {
    const compZw = makeCompany({ id: 'c-zw', vatPayer: false });
    const compVat = makeCompany({ id: 'c-vat', vatPayer: true });
    const companies = [compZw, compVat];

    // Przetarg gross, oferta podwykonawcy gross
    const grossTenderBase = {
      id: 't-bal-gross',
      priceBasis: 'gross' as const,
      bidders: [
        {
          id: 'our',
          name: 'Nasza',
          isOurs: true,
          price: 12_300,
          components: [
            { id: 'c1', name: 'Prace własne', amount: 1_230, kind: 'own' as const },
            { id: 'c2', name: 'Podwykonawca', amount: 11_070, kind: 'subcontract' as const },
          ],
        },
      ],
      scopeQuotes: [
        {
          id: 'sq1',
          name: 'Geodezja',
          proposedPrice: 6_150,
          offers: [{ id: 'of1', contractorName: 'Geo', amount: 6_150, basis: 'gross' as const }],
          selectedOfferId: 'of1',
        },
      ],
    };

    const balVat = computeScopeQuotesBalance(
      makeTender({ ...grossTenderBase, companyId: 'c-vat' }),
      { companies, vatRates: VAT_RATES_23 }
    );
    expect(balVat.priceBasis).toBe('net');
    expect(balVat.ourOfferPrice).toBe(10_000);
    expect(balVat.ownComponentsCost).toBe(1_000);
    expect(balVat.totalSelectedCost).toBe(5_000);
    expect(balVat.tenderBalance).toBe(4_000); // netto: 10000 - 5000 - 1000

    const balNoCompany = computeScopeQuotesBalance(
      makeTender(grossTenderBase),
      { companies, vatRates: VAT_RATES_23 }
    );
    expect(balNoCompany.priceBasis).toBe('net');
    expect(balNoCompany.tenderBalance).toBe(4_000); // brak firmy = płatnik VAT

    const balZw = computeScopeQuotesBalance(
      makeTender({ ...grossTenderBase, companyId: 'c-zw' }),
      { companies, vatRates: VAT_RATES_23 }
    );
    expect(balZw.priceBasis).toBe('gross');
    expect(balZw.ourOfferPrice).toBe(12_300);
    expect(balZw.ownComponentsCost).toBe(1_230);
    expect(balZw.totalSelectedCost).toBe(6_150);
    expect(balZw.tenderBalance).toBe(4_920); // brutto: 12300 - 6150 - 1230

    // Firma zwolniona z VAT + przetarg net + oferta podwykonawcy net -> koszt powiększany o VAT (brutto)
    const netTenderZw = makeTender({
      id: 't-bal-net-zw',
      companyId: 'c-zw',
      priceBasis: 'net',
      bidders: [
        {
          id: 'our',
          name: 'Nasza',
          isOurs: true,
          price: 10_000,
          components: [
            { id: 'c1', name: 'Prace własne', amount: 1_000, kind: 'own' },
            { id: 'c2', name: 'Podwykonawca', amount: 9_000, kind: 'subcontract' },
          ],
        },
      ],
      scopeQuotes: [
        {
          id: 'sq1',
          name: 'Geodezja',
          proposedPrice: 5_000,
          offers: [{ id: 'of1', contractorName: 'Geo', amount: 5_000, basis: 'net' }],
          selectedOfferId: 'of1',
        },
      ],
    });
    const balNetZw = computeScopeQuotesBalance(netTenderZw, { companies, vatRates: VAT_RATES_23 });
    expect(balNetZw.priceBasis).toBe('gross');
    expect(balNetZw.ourOfferPrice).toBe(10_000);
    expect(balNetZw.ownComponentsCost).toBe(1_000);
    expect(balNetZw.totalSelectedCost).toBe(6_150); // 5000 * 1.23
    expect(balNetZw.tenderBalance).toBe(2_850); // 10000 - 6150 - 1000
  });

  it('agregacja computeTenderSummary pomija przetargi w trybie watching, a maile przypomnień nie zawierają kwot', () => {
    const tBid = makeTender({
      id: 't-s1',
      participation: 'bidding',
      status: 'resolved',
      winnerBidderId: 'b1',
      scopeQuantity: 10,
      scopeUnit: 'km',
      bidders: [
        {
          id: 'b1',
          name: 'Nasza',
          price: 100_000,
          isOurs: true,
          components: [{ id: 'c1', name: 'Mapa', amount: 100_000, kind: 'own' }],
        },
      ],
    });
    const tWatch = makeTender({
      id: 't-s2',
      participation: 'watching',
      status: 'resolved',
      winnerBidderId: 'b2',
      scopeQuantity: 10,
      scopeUnit: 'km',
      bidders: [
        { id: 'b2', name: 'Konkurent', price: 500_000, isOurs: false },
      ],
    });

    const summary = computeTenderSummary([toTenderListItem(tBid), toTenderListItem(tWatch)]);
    expect(summary.totalCount).toBe(1);
    expect(summary.withScopeCount).toBe(1);
    expect(summary.wonCount).toBe(1);
    expect(summary.wonPercent).toBe(100);
    expect(summary.winnerPricePerUnit?.median).toBe(10_000);

    const email = renderTenderReminderDigestEmail(
      {
        user: { id: 'u-1', name: 'Jan', email: 'jan@example.com' },
        date: '2026-06-10',
        timezone: 'Europe/Warsaw',
        items: [
          {
            recordKey: 't-s1::u-1::5',
            tenderId: 't-s1',
            tenderName: 'Droga powiatowa',
            contractingAuthority: 'Starostwo',
            kind: 'submission',
            targetDate: '2026-06-15',
            daysBefore: 5,
          },
        ],
      },
      'https://app.example.com'
    );
    expect(email.text).not.toMatch(/100\s?000|500\s?000|zł/i);
    expect(email.html).not.toMatch(/100\s?000|500\s?000|zł/i);
  });

  it('walidacja czysta i buildProjectFromTender: blokada wygranej i kopiowania dla watching oraz przeniesienie companyId', () => {
    const compA = makeCompany({ id: 'c-a', letter: 'A', vatPayer: true });
    const compB = makeCompany({ id: 'c-b', letter: 'B', vatPayer: false });
    const companies = [compA, compB];

    // Nieistniejąca firma -> błąd
    const badCompany = validateTenderWritePayload(
      {
        name: 'Test',
        contractingAuthority: 'Gmina',
        resolutionDate: '2026-06-01',
        companyId: 'nie-ma',
      },
      { mode: 'create', callerId: 'u-1', companies }
    );
    expect(badCompany.ok).toBe(false);
    expect(badCompany.field).toBe('companyId');

    // Nieprawidłowe participation -> błąd
    const badPart = validateTenderWritePayload(
      {
        name: 'Test',
        contractingAuthority: 'Gmina',
        resolutionDate: '2026-06-01',
        participation: 'maybe',
      },
      { mode: 'create', callerId: 'u-1', companies }
    );
    expect(badPart.ok).toBe(false);
    expect(badPart.field).toBe('participation');

    // Watching + nasza wygrana -> blokada z dokładnym komunikatem
    const watchWin = validateTenderWritePayload(
      {
        name: 'Obserwowany',
        contractingAuthority: 'Gmina',
        resolutionDate: '2026-06-01',
        participation: 'watching',
        status: 'resolved',
        bidders: [{ id: 'b1', name: 'Nasza', price: 50_000, isOurs: true }],
        winnerBidderId: 'b1',
      },
      { mode: 'create', callerId: 'u-1', companies }
    );
    expect(watchWin.ok).toBe(false);
    expect(watchWin.error).toBe(TENDER_WATCHING_BLOCK_ERROR);

    // Watching + wygrana konkurenta -> OK
    const watchCompetitorWin = validateTenderWritePayload(
      {
        name: 'Obserwowany',
        contractingAuthority: 'Gmina',
        resolutionDate: '2026-06-01',
        participation: 'watching',
        status: 'resolved',
        bidders: [{ id: 'b2', name: 'Konkurent', price: 50_000, isOurs: false }],
        winnerBidderId: 'b2',
      },
      { mode: 'create', callerId: 'u-1', companies }
    );
    expect(watchCompetitorWin.ok).toBe(true);

    // Kopiowanie przetargu watching -> 400 z dokładnym komunikatem
    const watchingTender = makeTender({
      participation: 'watching',
      status: 'resolved',
      winnerBidderId: 'b1',
      bidders: [{ id: 'b1', name: 'Nasza', price: 50_000, isOurs: true }],
    });
    const blockedCopy = buildProjectFromTender({
      tender: watchingTender,
      callerId: 'u-1',
      projects: [],
      companies,
    });
    expect(blockedCopy.ok).toBe(false);
    if (!blockedCopy.ok) {
      expect(blockedCopy.status).toBe(400);
      expect(blockedCopy.error).toBe(TENDER_WATCHING_BLOCK_ERROR);
    }

    // Kopiowanie wygranego przetargu bidding przenosi tender.companyId na project.companyId
    const wonTender = makeTender({
      companyId: 'c-b',
      participation: 'bidding',
      status: 'resolved',
      winnerBidderId: 'b1',
      bidders: [{ id: 'b1', name: 'Nasza', price: 50_000, isOurs: true }],
    });
    const built = buildProjectFromTender({
      tender: wonTender,
      callerId: 'u-1',
      projects: [],
      companies,
      vatRates: VAT_RATES_23,
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.project.companyId).toBe('c-b');
      expect(built.project.projectVatRate).toBe(0);
    }

    // Nadpisanie firmy w body przy kopiowaniu nadal działa
    const builtOverride = buildProjectFromTender({
      tender: wonTender,
      callerId: 'u-1',
      projects: [],
      companies,
      vatRates: VAT_RATES_23,
      body: { companyId: 'c-a' },
    });
    expect(builtOverride.ok).toBe(true);
    if (builtOverride.ok) {
      expect(builtOverride.project.companyId).toBe('c-a');
      expect(builtOverride.project.projectVatRate).toBe(23);
    }
  });

  it('API: POST/PATCH przetargu, blokada wygranej/kopiowania watching, przeniesienie firmy, symulacja VAT i bilans w odpowiedzi', async () => {
    const ctx = await startServer();
    servers.push(ctx);
    const { cookie: adminCookie } = await setupAdmin(ctx.baseUrl);

    // Utwórz firmę zwolnioną z VAT
    const compRes = await fetch(`${ctx.baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Biuro ZW', letter: 'Z', vatPayer: false }),
    });
    expect(compRes.status).toBe(201);
    const zwCompanyId = (await compRes.json()).company.id as string;

    // Ustaw globalny limit VAT 2026
    const limRes = await fetch(`${ctx.baseUrl}/api/vat-limits`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ limits: [{ year: 2026, limitPln: 200_000 }] }),
    });
    expect(limRes.status).toBe(200);

    // Nieistniejąca firma -> 400
    const badCompRes = await fetch(`${ctx.baseUrl}/api/tenders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Zła firma',
        contractingAuthority: 'Gmina Test',
        resolutionDate: '2026-06-01',
        companyId: 'no-such-company',
      }),
    });
    expect(badCompRes.status).toBe(400);

    // Nieprawidłowe participation -> 400
    const badPartRes = await fetch(`${ctx.baseUrl}/api/tenders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Zły tryb',
        contractingAuthority: 'Gmina Test',
        resolutionDate: '2026-06-01',
        participation: 'invalid',
      }),
    });
    expect(badPartRes.status).toBe(400);

    // Utwórz przetarg watching z naszą ofertą
    const watchCreateRes = await fetch(`${ctx.baseUrl}/api/tenders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Obserwowany przetarg',
        contractingAuthority: 'Gmina Watch',
        resolutionDate: '2026-06-01',
        executionDate: '2026-10-01',
        companyId: zwCompanyId,
        participation: 'watching',
        priceBasis: 'gross',
        bidders: [
          {
            id: 'b-our',
            name: 'Nasza ZW',
            price: 123_000,
            isOurs: true,
            components: [
              { id: 'c1', name: 'Własne', amount: 100_000, kind: 'own' },
              { id: 'c2', name: 'Branża', amount: 23_000, kind: 'subcontract' },
            ],
          },
        ],
        scopeQuotes: [
          {
            id: 'sq1',
            name: 'Geodezja',
            proposedPrice: 23_000,
            offers: [{ id: 'of1', contractorName: 'Geo', amount: 12_300, basis: 'gross' }],
            selectedOfferId: 'of1',
          },
        ],
      }),
    });
    expect(watchCreateRes.status).toBe(201);
    const watchData = await watchCreateRes.json();
    const watchId = watchData.tender.id as string;
    expect(watchData.tender.companyId).toBe(zwCompanyId);
    expect(watchData.tender.participation).toBe('watching');
    // Bilans dla firmy zwolnionej z VAT liczony w brutto: 123000 - 12300 - 100000 = 10700
    expect(watchData.tender.scopeQuotesBalance.priceBasis).toBe('gross');
    expect(watchData.tender.scopeQuotesBalance.tenderBalance).toBe(10_700);

    // Watching nie wchodzi do /api/vat-limits/usage
    const usageWatchRes = await fetch(`${ctx.baseUrl}/api/vat-limits/usage?companyId=${zwCompanyId}`, {
      headers: { Cookie: adminCookie },
    });
    expect(usageWatchRes.status).toBe(200);
    expect((await usageWatchRes.json()).rows[0].tendersPln).toBe(0);

    // Symulacja VAT z participation='watching' -> extraPln = 0
    const simWatchRes = await fetch(`${ctx.baseUrl}/api/vat-limits/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        companyId: zwCompanyId,
        participation: 'watching',
        entries: [{ date: '2026-10-01', amountNet: 250_000 }],
      }),
    });
    expect(simWatchRes.status).toBe(200);
    const simWatchRow = (await simWatchRes.json()).rows.find((r: any) => r.year === 2026);
    expect(simWatchRow.extraPln).toBe(0);
    expect(simWatchRow.willExceed).toBe(false);

    // Nieprawidłowe participation w simulate -> 400
    const simBadRes = await fetch(`${ctx.baseUrl}/api/vat-limits/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        companyId: zwCompanyId,
        participation: 'bogus',
        entries: [{ date: '2026-10-01', amountNet: 10_000 }],
      }),
    });
    expect(simBadRes.status).toBe(400);

    // Próba oznaczenia watching jako wygrany -> 400 z dokładnym komunikatem
    const blockWinRes = await fetch(`${ctx.baseUrl}/api/tenders/${watchId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ status: 'resolved', winnerBidderId: 'b-our' }),
    });
    expect(blockWinRes.status).toBe(400);
    expect((await blockWinRes.json()).error).toBe(TENDER_WATCHING_BLOCK_ERROR);

    // Próba kopiowania watching do projektu -> 400 z dokładnym komunikatem
    const blockCopyRes = await fetch(`${ctx.baseUrl}/api/tenders/${watchId}/create-project`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({}),
    });
    expect(blockCopyRes.status).toBe(400);
    expect((await blockCopyRes.json()).error).toBe(TENDER_WATCHING_BLOCK_ERROR);

    // Zmiana na bidding -> wygrana dozwolona -> liczy się w limicie VAT -> kopiowanie przenosi companyId
    const winRes = await fetch(`${ctx.baseUrl}/api/tenders/${watchId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        participation: 'bidding',
        status: 'resolved',
        winnerBidderId: 'b-our',
      }),
    });
    expect(winRes.status).toBe(200);

    // Próba cofnięcia wygranego przetargu do watching -> 400 z dokładnym komunikatem
    const revertWatchRes = await fetch(`${ctx.baseUrl}/api/tenders/${watchId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ participation: 'watching' }),
    });
    expect(revertWatchRes.status).toBe(400);
    expect((await revertWatchRes.json()).error).toBe(TENDER_WATCHING_BLOCK_ERROR);

    const usageBidRes = await fetch(`${ctx.baseUrl}/api/vat-limits/usage?companyId=${zwCompanyId}`, {
      headers: { Cookie: adminCookie },
    });
    expect((await usageBidRes.json()).rows[0].tendersPln).toBe(123_000);

    // Wyczyszczenie companyId usuwa przetarg z limitu VAT
    const clearCompRes = await fetch(`${ctx.baseUrl}/api/tenders/${watchId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ companyId: null }),
    });
    expect(clearCompRes.status).toBe(200);
    const clearedTender = (await clearCompRes.json()).tender;
    expect(clearedTender.companyId).toBeUndefined();

    const usageClearedRes = await fetch(`${ctx.baseUrl}/api/vat-limits/usage?companyId=${zwCompanyId}`, {
      headers: { Cookie: adminCookie },
    });
    expect((await usageClearedRes.json()).rows[0].tendersPln).toBe(0);

    // Ponowne przypisanie firmy i kopiowanie do projektu
    const assignCompRes = await fetch(`${ctx.baseUrl}/api/tenders/${watchId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ companyId: zwCompanyId }),
    });
    expect(assignCompRes.status).toBe(200);

    const copyRes = await fetch(`${ctx.baseUrl}/api/tenders/${watchId}/create-project`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({}),
    });
    expect(copyRes.status).toBe(201);
    const copyData = await copyRes.json();
    expect(copyData.project.companyId).toBe(zwCompanyId);

    // Po utworzeniu projektu przetarg nie dubluje limitu VAT
    const usageAfterCopyRes = await fetch(`${ctx.baseUrl}/api/vat-limits/usage?companyId=${zwCompanyId}`, {
      headers: { Cookie: adminCookie },
    });
    expect((await usageAfterCopyRes.json()).rows[0].tendersPln).toBe(0);
  });
});
