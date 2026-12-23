import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { createApp, type CreateAppOptions } from '../../server.js';
import type { Company, Project } from '../types/index.js';
import { buildPaymentsSummary } from '../utils/paymentsSummary.js';

const TEST_APP_SECRET = '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
const ADMIN_PASS = 'Lato-Poznan-2026!A';
const USER_PASS = 'Jesien-Lublin-2026!B';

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
  const dataDir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p140-'));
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
      name: 'Administrator P140',
      email: 'admin.p140@pracownia.pl',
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

  if (params.companyIds) {
    const accessRes = await fetch(`${baseUrl}/api/admin/users/${userId}/access`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ companyIds: params.companyIds }),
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
    id: overrides.id ?? 'c-vat',
    name: overrides.name ?? 'Spółka VAT',
    letter: overrides.letter ?? 'V',
    isActive: true,
    vatPayer: overrides.vatPayer ?? true,
    ...overrides,
  };
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: overrides.id ?? 'p-1',
    key: overrides.key ?? 'V-01/26',
    name: overrides.name ?? 'Projekt Testowy',
    status: overrides.status ?? 'active',
    dueDate: overrides.dueDate ?? '2026-12-01',
    startDate: overrides.startDate ?? '2026-01-01',
    ...overrides,
  } as Project;
}

describe('P140: płatności planowane, potwierdzone i zaległe oraz GET /api/economy/payments', () => {
  const servers: TestServerContext[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const ctx = servers.pop();
      if (ctx) await ctx.close();
    }
  });

  it('jednostkowo: wyznacza statusy wokół „dziś”, wyklucza pominięte transze i przestrzega reguł VAT (zwolniona / płatnik / brak firmy / stawka 0%)', () => {
    const compVat = makeCompany({ id: 'c-vat', name: 'Alfa VAT', letter: 'A', vatPayer: true });
    const compZw = makeCompany({ id: 'c-zw', name: 'Beta ZW', letter: 'B', vatPayer: false });
    const todayIso = '2026-06-15';

    // 1. Płatnik VAT: wpływy netto, koszty i zamówienia kontrahentów netto
    const pVat = makeProject({
      id: 'p-vat',
      key: 'A-01/26',
      companyId: 'c-vat',
      paymentTranches: [
        {
          id: 'tr-paid',
          title: 'Transza potwierdzona',
          amountNet: 10_000,
          amountGross: 12_300,
          dueDate: '2026-05-01',
          isPaid: true,
          paidAt: '2026-04-28',
          paidAmount: 10_000.5,
        },
        {
          id: 'tr-today',
          title: 'Transza dziś (zaplanowana)',
          amountNet: 5_000.1,
          amountGross: 6_150.12,
          dueDate: '2026-06-15',
          isPaid: false,
        },
        {
          id: 'tr-overdue',
          title: 'Transza zaległa',
          amountNet: 2_000.2,
          amountGross: 2_460.25,
          dueDate: '2026-06-14',
          isPaid: false,
        },
        {
          id: 'tr-skipped',
          title: 'Transza pominięta',
          amountNet: 99_999,
          amountGross: 122_998.77,
          dueDate: '2026-06-15',
          isPaid: false,
          isSkipped: true,
        },
      ],
      costs: [
        {
          id: 'c-vat-order-paid',
          projectId: 'p-vat',
          title: 'Mapa geodezyjna',
          category: 'mapa',
          amountNet: 1_000,
          amountGross: 1_230,
          contractorId: 'ctr-1',
          contractorName: 'GeoMap',
          orderStatus: 'accepted',
          date: '2026-03-01',
          dueDate: '2026-03-20',
          status: 'paid',
          isPaid: true,
          paidAt: '2026-03-18',
        },
        {
          id: 'c-vat-overdue',
          projectId: 'p-vat',
          title: 'Opłata skarbowa',
          category: 'oplaty_urzedowe',
          amountNet: 500.25,
          amountGross: 500.25,
          date: '2026-06-01',
          dueDate: '2026-06-14',
          status: 'incurred',
          isPaid: false,
        },
      ],
    });

    // 2. Firma zwolniona z VAT: przychód brutto = netto, koszt brutto (w tym projectVatRate = 0 bez || 23!)
    const pZw = makeProject({
      id: 'p-zw',
      key: 'B-01/26',
      companyId: 'c-zw',
      projectVatRate: 0,
      milestones: [
        {
          id: 'ms-1',
          name: 'Odbiór I',
          amountNet: 8_000,
          amountGross: 8_000,
          plannedAcceptanceDate: '2026-07-10',
          isAccepted: false,
          source: 'manual',
        },
      ],
      paymentTranches: [
        {
          id: 'tr-zw-ms',
          title: 'Transza z terminu odbioru',
          amountNet: 8_000,
          amountGross: 9_840, // historyczny VAT — dla zwolnionej liczymy netto = brutto = 8000
          milestoneId: 'ms-1',
          isPaid: false,
        },
      ],
      costs: [
        {
          id: 'c-zw-gross',
          projectId: 'p-zw',
          title: 'Badania gruntu',
          category: 'geologia',
          amountNet: 2_000,
          amountGross: 2_460,
          date: '2026-06-01',
          dueDate: '2026-06-16',
          status: 'planned',
          isPaid: false,
        },
        {
          // Brak amountGross -> musi użyć projectVatRate = 0 (NIE 23!)
          id: 'c-zw-zero-rate',
          projectId: 'p-zw',
          title: 'Usługa 0%',
          category: 'inne',
          amountNet: 1_000,
          amountGross: undefined as any,
          date: '2026-06-01',
          dueDate: '2026-06-20',
          status: 'planned',
          isPaid: false,
        },
      ],
    });

    // 3. Projekt bez firmy: traktowany jak płatnik VAT (netto)
    const pNoComp = makeProject({
      id: 'p-none',
      key: 'N-01/26',
      costs: [
        {
          id: 'c-none-cost',
          projectId: 'p-none',
          title: 'Podwykonawca bez firmy',
          category: 'podwykonawca',
          amountNet: 3_000,
          amountGross: 3_690,
          date: '2026-07-01',
          dueDate: '2026-07-20',
          status: 'planned',
          isPaid: false,
        },
      ],
    });

    // 4. Demo, kosz i spoza zakresu dat -> wykluczone
    const pDemo = makeProject({
      id: 'p-demo',
      isDemo: true,
      companyId: 'c-vat',
      paymentTranches: [
        { id: 'td', title: 'Demo', amountNet: 50_000, amountGross: 50_000, dueDate: '2026-06-20', isPaid: false },
      ],
    });
    const pOutOfYear = makeProject({
      id: 'p-2027',
      companyId: 'c-vat',
      paymentTranches: [
        { id: 't27', title: 'Rok 2027', amountNet: 40_000, amountGross: 40_000, dueDate: '2027-01-15', isPaid: false },
      ],
    });

    const { payments, summary } = buildPaymentsSummary({
      projects: [pVat, pZw, pNoComp, pDemo, pOutOfYear],
      companies: [compVat, compZw],
      todayIso,
    });

    // Domyślny zakres = cały rok 2026
    expect(summary.od).toBe('2026-01-01');
    expect(summary.do).toBe('2026-12-31');
    expect(summary.dzis).toBe('2026-06-15');

    // Wykluczone demo, 2027 i pominięta transza
    expect(payments.some((p) => p.itemId === 'tr-skipped')).toBe(false);
    expect(payments.some((p) => p.projectId === 'p-demo')).toBe(false);
    expect(payments.some((p) => p.projectId === 'p-2027')).toBe(false);

    // Statusy wokół dziś (2026-06-15)
    const byId = new Map(payments.map((p) => [p.itemId, p]));
    expect(byId.get('tr-paid')).toMatchObject({
      status: 'potwierdzona',
      data: '2026-04-28',
      kwota: 10_000.5,
      paymentId: 'tr-paid',
      sourceType: 'tranza',
    });
    expect(byId.get('tr-today')).toMatchObject({
      status: 'zaplanowana',
      data: '2026-06-15',
      kwota: 5_000.1,
      paymentId: 'tr-today',
      sourceType: 'tranza',
    });
    expect(byId.get('tr-overdue')).toMatchObject({
      status: 'zalegla',
      data: '2026-06-14',
      kwota: 2_000.2,
      paymentId: 'tr-overdue',
      sourceType: 'tranza',
    });
    expect(byId.get('c-vat-order-paid')).toMatchObject({
      status: 'potwierdzona',
      data: '2026-03-18',
      kwota: 1_000,
      zrodlo: 'zamowienie_kontrahenta',
      paymentId: 'c-vat-order-paid',
      sourceType: 'zamowienie',
      opis: 'Mapa geodezyjna (GeoMap)',
    });
    expect(byId.get('c-vat-overdue')).toMatchObject({
      status: 'zalegla',
      kwota: 500.25,
      zrodlo: 'koszt',
      paymentId: 'c-vat-overdue',
      sourceType: 'koszt',
    });

    // Zwolniona z VAT + brak || 23
    expect(byId.get('tr-zw-ms')).toMatchObject({ status: 'zaplanowana', data: '2026-07-10', kwota: 8_000 });
    expect(byId.get('c-zw-gross')).toMatchObject({ status: 'zaplanowana', kwota: 2_460 });
    expect(byId.get('c-zw-zero-rate')).toMatchObject({ status: 'zaplanowana', kwota: 1_000 });

    // Brak firmy -> płatnik (netto)
    expect(byId.get('c-none-cost')).toMatchObject({ firmaId: null, status: 'zaplanowana', kwota: 3_000 });

    // Sumy i salda
    expect(summary.potwierdzone).toEqual({ wplywy: 10_000.5, wydatki: 1_000, saldo: 9_000.5 });
    expect(summary.zaplanowane).toEqual({ wplywy: 13_000.1, wydatki: 6_460, saldo: 6_540.1 });
    expect(summary.zalegle).toEqual({ wplywy: 2_000.2, wydatki: 500.25, saldo: 1_499.95 });
    expect(summary.razem).toEqual({ wplywy: 25_000.8, wydatki: 7_960.25, saldo: 17_040.55 });
    expect(summary.saldoPotwierdzone).toBe(9_000.5);
    expect(summary.saldoPlanowane).toBe(6_540.1);

    // Rozbicie wg miesięcy (posortowane rosnąco)
    expect(summary.wgMiesiecy.map((m) => m.miesiac)).toEqual([
      '2026-03',
      '2026-04',
      '2026-06',
      '2026-07',
    ]);
    const june = summary.wgMiesiecy.find((m) => m.miesiac === '2026-06')!;
    expect(june.zalegle).toEqual({ wplywy: 2_000.2, wydatki: 500.25, saldo: 1_499.95 });
    expect(june.zaplanowane).toEqual({ wplywy: 5_000.1, wydatki: 3_460, saldo: 1_540.1 });

    // Rozbicie wg firm (alfabetycznie PL, „Brak firmy” na końcu)
    expect(summary.wgFirm.map((f) => f.firmaNazwa)).toEqual(['Alfa VAT', 'Beta ZW', 'Brak firmy']);
    expect(summary.wgFirm[1].zaplanowane).toEqual({ wplywy: 8_000, wydatki: 3_460, saldo: 4_540 });

    // Wąski zakres dat
    const narrow = buildPaymentsSummary({
      projects: [pVat, pZw, pNoComp],
      companies: [compVat, compZw],
      od: '2026-06-14',
      do: '2026-06-16',
      todayIso,
    });
    expect(narrow.summary.liczbaPozycji).toBe(4);
    expect(narrow.payments.map((p) => p.itemId)).toEqual([
      'tr-overdue',
      'c-vat-overdue',
      'tr-today',
      'c-zw-gross',
    ]);
  });

  it('API GET /api/economy/payments: egzekwuje uprawnienia, waliduje parametry i filtruje wg od/do/firmaId/kierunek/status oraz wyklucza przetargi', async () => {
    const ctx = await startServer();
    servers.push(ctx);
    const adminCookie = await setupAdmin(ctx.baseUrl);

    const compARes = await fetch(`${ctx.baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Alfa VAT', letter: 'A', vatPayer: true }),
    });
    const compAId = (await compARes.json()).company.id as string;

    const compBRes = await fetch(`${ctx.baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Beta ZW', letter: 'B', vatPayer: false }),
    });
    const compBId = (await compBRes.json()).company.id as string;

    // Projekt A (płatnik VAT)
    const projARes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Alfa',
        companyId: compAId,
        startDate: '2026-01-01',
        dueDate: '2026-12-01',
        projectValue: 20_000,
        paymentTranches: [
          {
            id: 'tr-a-paid',
            title: 'Zaliczka A',
            amountNet: 10_000,
            amountGross: 12_300,
            dueDate: '2026-02-01',
            isPaid: true,
            paidAt: '2026-02-05',
          },
          {
            id: 'tr-a-skip',
            title: 'Pominięta A',
            amountNet: 5_000,
            amountGross: 6_150,
            dueDate: '2026-05-01',
            isPaid: false,
            isSkipped: true,
          },
        ],
        costs: [
          {
            id: 'cost-a-plan',
            title: 'Geodeta',
            category: 'mapa',
            amountNet: 2_000,
            amountGross: 2_460,
            date: '2026-03-01',
            dueDate: '2026-09-01',
            status: 'planned',
            isPaid: false,
          },
        ],
      }),
    });
    expect(projARes.status).toBe(201);

    // Projekt B (zwolniona z VAT)
    const projBRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Beta',
        companyId: compBId,
        startDate: '2026-01-01',
        dueDate: '2026-12-01',
        projectValue: 15_000,
        costs: [
          {
            id: 'cost-b-paid',
            title: 'Projekt budowlany',
            category: 'podwykonawca',
            amountNet: 4_000,
            amountGross: 4_920,
            contractorName: 'Kowalski Studio',
            orderStatus: 'accepted',
            date: '2026-04-01',
            dueDate: '2026-04-10',
            status: 'paid',
            isPaid: true,
            paidAt: '2026-04-08',
          },
        ],
      }),
    });
    expect(projBRes.status).toBe(201);

    // Przetarg — nie może pojawić się w /api/economy/payments
    const tenderRes = await fetch(`${ctx.baseUrl}/api/tenders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Przetarg Niewidoczny',
        contractingAuthority: 'Gmina Test',
        resolutionDate: '2026-05-01',
        executionDate: '2026-08-01',
        status: 'announced',
        priceBasis: 'net',
        companyId: compBId,
        participation: 'bidding',
        bidders: [{ id: 'b1', name: 'Beta', price: 150_000, isOurs: true }],
      }),
    });
    expect(tenderRes.status).toBe(201);

    // Brak autoryzacji -> 401
    const unauthRes = await fetch(`${ctx.baseUrl}/api/economy/payments`);
    expect(unauthRes.status).toBe(401);

    // Viewer bez uprawnień finansowych -> 403
    const viewer = await createAndLoginUser(ctx.baseUrl, adminCookie, {
      name: 'Viewer',
      email: 'viewer.p140@pracownia.pl',
      role: 'viewer',
    });
    const viewerRes = await fetch(`${ctx.baseUrl}/api/economy/payments`, {
      headers: { Cookie: viewer.cookie },
    });
    expect(viewerRes.status).toBe(403);

    // Admin: pełna lista z prawidłowym VAT (Beta ZW koszt brutto = 4920, Alfa VAT wpływ netto = 10000)
    const adminRes = await fetch(`${ctx.baseUrl}/api/economy/payments?od=2026-01-01&do=2026-12-31`, {
      headers: { Cookie: adminCookie },
    });
    expect(adminRes.status).toBe(200);
    const adminJson = await adminRes.json();
    expect(adminJson.payments).toHaveLength(3);
    expect(adminJson.payments.some((p: any) => String(p.opis).includes('Przetarg'))).toBe(false);
    expect(adminJson.payments.some((p: any) => String(p.opis).includes('Pominięta'))).toBe(false);
    expect(adminJson.payments.every((p: any) => typeof p.paymentId === 'string' && p.paymentId.length > 0)).toBe(true);
    expect(
      new Set(adminJson.payments.map((p: any) => p.sourceType))
    ).toEqual(new Set(['tranza', 'koszt', 'zamowienie']));
    expect(adminJson.summary.potwierdzone).toEqual({
      wplywy: 10_000,
      wydatki: 4_920,
      saldo: 5_080,
    });

    // Filtry: firmaId + kierunek + status
    const filteredRes = await fetch(
      `${ctx.baseUrl}/api/economy/payments?od=2026-01-01&do=2026-12-31&firmaId=${compAId}&kierunek=wydatek&status=zalegla`,
      { headers: { Cookie: adminCookie } }
    );
    expect(filteredRes.status).toBe(200);
    const filteredJson = await filteredRes.json();
    expect(filteredJson.payments).toHaveLength(1);
    expect(filteredJson.payments[0]).toMatchObject({
      firmaId: compAId,
      kierunek: 'wydatek',
      status: 'zalegla',
      kwota: 2_000,
      paymentId: filteredJson.payments[0].itemId,
      sourceType: 'koszt',
    });

    // Nieprawidłowe parametry -> 400
    expect(
      (await fetch(`${ctx.baseUrl}/api/economy/payments?od=2026-13-01`, { headers: { Cookie: adminCookie } })).status
    ).toBe(400);
    expect(
      (await fetch(`${ctx.baseUrl}/api/economy/payments?od=2026-09-01&do=2026-01-01`, { headers: { Cookie: adminCookie } })).status
    ).toBe(400);
    expect(
      (await fetch(`${ctx.baseUrl}/api/economy/payments?kierunek=inne`, { headers: { Cookie: adminCookie } })).status
    ).toBe(400);
    expect(
      (await fetch(`${ctx.baseUrl}/api/economy/payments?status=inne`, { headers: { Cookie: adminCookie } })).status
    ).toBe(400);

    // Użytkownik z economy.view wyłącznie dla Firmy A (companyMemberPermissions)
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
      name: 'User Alfa',
      email: 'alfa.p140@pracownia.pl',
      role: 'viewer',
      companyIds: [compAId],
    });
    const scopedRes = await fetch(`${ctx.baseUrl}/api/economy/payments?od=2026-01-01&do=2026-12-31`, {
      headers: { Cookie: scopedUser.cookie },
    });
    expect(scopedRes.status).toBe(200);
    const scopedJson = await scopedRes.json();
    expect(scopedJson.payments.every((p: any) => p.firmaId === compAId)).toBe(true);
    expect(scopedJson.summary.wgFirm.map((f: any) => f.firmaId)).toEqual([compAId]);

    const deniedCompanyRes = await fetch(
      `${ctx.baseUrl}/api/economy/payments?firmaId=${compBId}`,
      { headers: { Cookie: scopedUser.cookie } }
    );
    expect(deniedCompanyRes.status).toBe(403);

    const deniedNoneRes = await fetch(
      `${ctx.baseUrl}/api/economy/payments?firmaId=none`,
      { headers: { Cookie: scopedUser.cookie } }
    );
    expect(deniedNoneRes.status).toBe(403);
  });

  it('P162: availableYears zwraca lata malejąco, zawsze z bieżącym rokiem, z wykluczeniem wpisów pominiętych/demo/kosz oraz bez lat z cudzych firm', async () => {
    const todayIso = '2026-06-15';
    const compA: Company = { id: 'c-a', name: 'Alfa', letter: 'A', isActive: true, vatPayer: true };
    const compB: Company = { id: 'c-b', name: 'Beta', letter: 'B', isActive: true, vatPayer: true };

    const projects: Project[] = [
      {
        id: 'p-a',
        key: 'A-1',
        name: 'Alfa Proj',
        companyId: 'c-a',
        status: 'active',
        dueDate: '2026-12-01',
        paymentTranches: [
          {
            id: 'tr-2024',
            title: 'Stara',
            amountNet: 1000,
            dueDate: '2024-03-10',
            isPaid: true,
            paidAt: '2024-03-12',
          },
          {
            id: 'tr-skip-2021',
            title: 'Pominięta',
            amountNet: 1000,
            dueDate: '2021-01-10',
            isPaid: false,
            isSkipped: true,
          },
          {
            id: 'tr-zero-2020',
            title: 'Zerowa',
            amountNet: 0,
            dueDate: '2020-05-05',
            isPaid: false,
          },
        ],
        costs: [
          {
            id: 'c-2028',
            title: 'Przyszły koszt',
            category: 'inne',
            amountNet: 500,
            date: '2028-02-01',
            dueDate: '2028-02-15',
            status: 'planned',
            isPaid: false,
          },
        ],
      } as Project,
      {
        id: 'p-b',
        key: 'B-1',
        name: 'Beta Proj',
        companyId: 'c-b',
        status: 'active',
        dueDate: '2026-12-01',
        costs: [
          {
            id: 'c-2023',
            title: 'Koszt Beta 2023',
            category: 'inne',
            amountNet: 800,
            date: '2023-07-01',
            dueDate: '2023-07-10',
            status: 'planned',
            isPaid: false,
          },
        ],
      } as Project,
      {
        id: 'p-demo',
        key: 'DEMO',
        name: 'Demo',
        isDemo: true,
        companyId: 'c-a',
        status: 'active',
        dueDate: '2019-01-01',
        paymentTranches: [
          { id: 'tr-demo', title: 'Demo', amountNet: 100, dueDate: '2019-06-01', isPaid: false },
        ],
      } as Project,
      {
        id: 'p-trash',
        key: 'TRASH',
        name: 'Kosz',
        inTrash: true,
        companyId: 'c-a',
        status: 'active',
        dueDate: '2018-01-01',
        paymentTranches: [
          { id: 'tr-trash', title: 'Kosz', amountNet: 100, dueDate: '2018-06-01', isPaid: false },
        ],
      } as unknown as Project,
    ];

    // Nawet dla wąskiego zakresu od/do oraz filtra firmaId=c-a lata pochodzą ze wszystkich przekazanych (widocznych) projektów
    const unitRes = buildPaymentsSummary({
      projects,
      companies: [compA, compB],
      od: '2026-01-01',
      do: '2026-12-31',
      firmaId: 'c-a',
      todayIso,
    });
    expect(unitRes.availableYears).toEqual([2028, 2026, 2024, 2023]);

    // Pusta lista projektów -> nadal bieżący rok
    const emptyRes = buildPaymentsSummary({
      projects: [],
      companies: [],
      todayIso,
    });
    expect(emptyRes.availableYears).toEqual([2026]);

    // Test API: użytkownik z dostępem wyłącznie do Firmy A nie widzi roku z Firmy B
    const ctx = await startServer();
    servers.push(ctx);
    const adminCookie = await setupAdmin(ctx.baseUrl);
    const currentYear = Number(
      new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Warsaw', year: 'numeric' }).format(
        new Date()
      )
    );

    const compARes = await fetch(`${ctx.baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Firma A Lata', letter: 'A', vatPayer: true }),
    });
    const compAId = (await compARes.json()).company.id as string;

    const compBRes = await fetch(`${ctx.baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Firma B Lata', letter: 'B', vatPayer: true }),
    });
    const compBId = (await compBRes.json()).company.id as string;

    const yearA = currentYear - 1;
    const yearBOnly = currentYear - 3;

    const projARes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt A',
        companyId: compAId,
        startDate: `${yearA}-01-01`,
        dueDate: `${yearA}-12-31`,
        projectValue: 5000,
        paymentTranches: [
          {
            id: 'tr-a-y1',
            title: 'Wpłata A',
            amountNet: 5000,
            amountGross: 6150,
            dueDate: `${yearA}-04-10`,
            isPaid: true,
            paidAt: `${yearA}-04-12`,
          },
        ],
      }),
    });
    expect(projARes.status).toBe(201);

    const projBRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt B',
        companyId: compBId,
        startDate: `${yearBOnly}-01-01`,
        dueDate: `${yearBOnly}-12-31`,
        projectValue: 3000,
        costs: [
          {
            id: 'cost-b-y3',
            title: 'Wydatek B',
            category: 'inne',
            amountNet: 3000,
            amountGross: 3690,
            date: `${yearBOnly}-06-01`,
            dueDate: `${yearBOnly}-06-15`,
            status: 'planned',
            isPaid: false,
          },
        ],
      }),
    });
    expect(projBRes.status).toBe(201);

    const permRes = await fetch(`${ctx.baseUrl}/api/admin/permissions`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        companyMemberPermissions: ['economy.view'],
        currentPassword: ADMIN_PASS,
      }),
    });
    expect(permRes.status).toBe(200);

    const userA = await createAndLoginUser(ctx.baseUrl, adminCookie, {
      name: 'User A Lata',
      email: 'usera.p162@pracownia.pl',
      role: 'viewer',
      companyIds: [compAId],
    });

    const adminYearsRes = await fetch(`${ctx.baseUrl}/api/economy/payments`, {
      headers: { Cookie: adminCookie },
    });
    expect(adminYearsRes.status).toBe(200);
    const adminYearsJson = await adminYearsRes.json();
    expect(adminYearsJson.availableYears).toEqual([currentYear, yearA, yearBOnly]);

    const userAYearsRes = await fetch(`${ctx.baseUrl}/api/economy/payments`, {
      headers: { Cookie: userA.cookie },
    });
    expect(userAYearsRes.status).toBe(200);
    const userAYearsJson = await userAYearsRes.json();
    expect(userAYearsJson.availableYears).toEqual([currentYear, yearA]);
    expect(userAYearsJson.availableYears).not.toContain(yearBOnly);
  });
});
