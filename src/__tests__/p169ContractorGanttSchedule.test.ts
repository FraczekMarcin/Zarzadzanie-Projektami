import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type CreateAppOptions } from '../../server.js';
import { hashPasswordScrypt } from '../server/security.js';
import {
  buildContractorOrdersFeed,
  buildContractorScheduleItems,
} from '../utils/contractors.js';
import type { Contractor, CostItem, Project, QuotationItem, User } from '../types/index.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const USER_PASSWORD = 'StrongTestPassword!123';

interface TestServerContext {
  baseUrl: string;
  dataDir: string;
  close: () => Promise<void>;
}

const activeServers: TestServerContext[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) await srv.close();
  }
});

async function startTestServer(
  seedState: Record<string, unknown>,
  overrides: Partial<CreateAppOptions> = {}
): Promise<TestServerContext> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p169-gantt-'));
  fs.writeFileSync(path.join(dataDir, 'app_state.json'), JSON.stringify(seedState), 'utf8');
  const instance = await createApp({
    dataDir,
    appSecret: TEST_APP_SECRET,
    port: 0,
    isProduction: true,
    allowSelfRegistration: false,
    setupToken: '',
    enableVite: false,
    googleSyncDisableTimers: true,
    backupWatchDisableTimers: true,
    backupsDisableTimers: true,
    diskWatchDisableTimers: true,
    trashCleanupDisableTimers: true,
    remindersDisableTimers: true,
    weeklySummaryDisableTimers: true,
    tenderRemindersDisableTimers: true,
    contractorRemindersDisableTimers: true,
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
  const ctx: TestServerContext = {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    dataDir,
    close: async () => {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await instance.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
  activeServers.push(ctx);
  return ctx;
}

function extractSessionCookie(res: Response): string {
  const anyHeaders = res.headers as unknown as { getSetCookie?: () => string[] };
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
  throw new Error('Brak ciasteczka sesji w odpowiedzi Set-Cookie');
}

async function login(baseUrl: string, email: string, password: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(200);
  return extractSessionCookie(res);
}

function buildUnitFixture() {
  const nowIso = '2026-05-10T10:00:00.000Z';
  const todayIso = '2026-05-10';
  const contractors: Contractor[] = [
    {
      id: 'ctr-1',
      name: 'Geodezja Alfa',
      categoryIds: ['inne'],
      isActive: true,
      reminders: { enabled: false, daysBefore: [3, 1, 0], includeOverdue: false },
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: 'ctr-2',
      name: 'Geologia Beta',
      categoryIds: ['inne'],
      isActive: true,
      reminders: { enabled: false, daysBefore: [3, 1, 0], includeOverdue: false },
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ];

  const quotations: QuotationItem[] = [
    {
      id: 'q-distinct-due',
      title: 'Operat wodnoprawny',
      companyName: 'Geodezja Alfa',
      type: 'koszt',
      isSelected: true,
      linkedCostId: 'c-range',
      contractorId: 'ctr-1',
      taxType: 'netto',
      quantity: 1,
      unit: 'kpl',
      unitPriceNet: 2000,
      vatRate: 23,
      totalNet: 2000,
      totalGross: 2460,
      status: 'accepted',
      dueDate: '2026-05-25',
      isPaid: false,
    },
    {
      id: 'q-scheduled',
      title: 'Badania gruntu',
      companyName: 'Geologia Beta',
      type: 'koszt',
      isSelected: true,
      linkedCostId: 'c-scheduled',
      contractorId: 'ctr-2',
      scheduledTaskId: 'task-pay-1',
      taxType: 'netto',
      quantity: 1,
      unit: 'kpl',
      unitPriceNet: 1500,
      vatRate: 23,
      totalNet: 1500,
      totalGross: 1845,
      status: 'accepted',
      dueDate: '2026-05-22',
      isPaid: false,
    },
  ];

  const costs: CostItem[] = [
    {
      id: 'c-range',
      projectId: 'proj-1',
      title: 'Mapa do celów projektowych',
      category: 'mapa',
      amountNet: 2000,
      amountGross: 2460,
      vatRate: 23,
      contractorId: 'ctr-1',
      contractorName: 'Geodezja Alfa',
      orderStatus: 'in_progress',
      orderedAt: '2026-05-01',
      deliveryDueDate: '2026-05-15',
      date: '2026-05-01',
      dueDate: '2026-05-20',
      status: 'incurred',
      isPaid: false,
      sourceQuotationId: 'q-distinct-due',
    },
    {
      id: 'c-only-ordered',
      projectId: 'proj-1',
      title: 'Inwentaryzacja drzew',
      category: 'podwykonawca',
      amountNet: 900,
      amountGross: 1107,
      vatRate: 23,
      contractorId: 'ctr-1',
      contractorName: 'Geodezja Alfa',
      orderStatus: 'ordered',
      orderedAt: '2026-05-04',
      date: '2026-05-04',
      status: 'planned',
      isPaid: false,
    },
    {
      id: 'c-only-due',
      projectId: 'proj-1',
      title: 'Pomiar sytuacyjny',
      category: 'mapa',
      amountNet: 600,
      amountGross: 738,
      vatRate: 23,
      contractorId: 'ctr-1',
      contractorName: 'Geodezja Alfa',
      orderStatus: 'ordered',
      deliveryDueDate: '2026-05-08',
      date: '2026-05-02',
      status: 'planned',
      isPaid: false,
    },
    {
      id: 'c-no-dates',
      projectId: 'proj-1',
      title: 'Koszt bez dat realizacji',
      category: 'inne',
      amountNet: 300,
      amountGross: 369,
      vatRate: 23,
      contractorId: 'ctr-1',
      contractorName: 'Geodezja Alfa',
      orderStatus: 'ordered',
      date: '2026-05-02',
      status: 'planned',
      isPaid: false,
    },
    {
      id: 'c-accepted-delivered',
      projectId: 'proj-1',
      title: 'Zakończone z datą dostawy',
      category: 'mapa',
      amountNet: 1200,
      amountGross: 1476,
      vatRate: 23,
      contractorId: 'ctr-1',
      contractorName: 'Geodezja Alfa',
      orderStatus: 'accepted',
      orderedAt: '2026-04-20',
      deliveryDueDate: '2026-04-30',
      deliveredAt: '2026-04-29',
      paidAt: '2026-05-03',
      date: '2026-04-20',
      status: 'paid',
      isPaid: true,
    },
    {
      id: 'c-accepted-paid-only',
      projectId: 'proj-1',
      title: 'Zakończone tylko z datą zapłaty',
      category: 'podwykonawca',
      amountNet: 800,
      amountGross: 984,
      vatRate: 23,
      contractorId: 'ctr-2',
      contractorName: 'Geologia Beta',
      orderStatus: 'accepted',
      paidAt: '2026-05-06',
      date: '2026-04-25',
      status: 'paid',
      isPaid: true,
    },
    {
      id: 'c-delivered-not-accepted',
      projectId: 'proj-1',
      title: 'Dostarczone w weryfikacji',
      category: 'podwykonawca',
      amountNet: 700,
      amountGross: 861,
      vatRate: 23,
      contractorId: 'ctr-2',
      contractorName: 'Geologia Beta',
      orderStatus: 'delivered',
      deliveredAt: '2026-05-07',
      date: '2026-04-28',
      status: 'incurred',
      isPaid: false,
    },
    {
      id: 'c-scheduled',
      projectId: 'proj-1',
      title: 'Badania gruntu z zadaniem płatności',
      category: 'geologia',
      amountNet: 1500,
      amountGross: 1845,
      vatRate: 23,
      contractorId: 'ctr-2',
      contractorName: 'Geologia Beta',
      orderStatus: 'in_progress',
      orderedAt: '2026-05-02',
      deliveryDueDate: '2026-05-18',
      date: '2026-05-02',
      dueDate: '2026-05-22',
      status: 'incurred',
      isPaid: false,
      sourceQuotationId: 'q-scheduled',
    },
  ];

  const projects: Project[] = [
    {
      id: 'proj-1',
      key: 'PRJ-1',
      name: 'Projekt Harmonogram',
      companyId: 'comp-1',
      ownerId: 'u-admin',
      memberIds: ['u-admin'],
      status: 'active',
      costs,
      quotations,
      revision: 1,
    } as Project,
  ];

  const adminUser: User = {
    id: 'u-admin',
    name: 'Admin',
    email: 'admin@test.local',
    role: 'admin',
    department: 'zarząd',
    initials: 'AD',
    companyIds: ['comp-1'],
  };

  return {
    todayIso,
    adminUser,
    appState: {
      companies: [{ id: 'comp-1', name: 'Firma Alfa', letter: 'A', isActive: true, vatPayer: true }],
      contractors,
      projects,
      tasks: [],
    },
  };
}

describe('P169: buildContractorScheduleItems (unit)', () => {
  it('wylicza paski, punkty przy brakującej jednej dacie i pomija wykonanie przy braku obu dat', () => {
    const { appState, adminUser, todayIso } = buildUnitFixture();
    const snapshotBefore = JSON.stringify(appState);

    const res = buildContractorScheduleItems(appState, adminUser, undefined, { todayIso });

    // Brak mutacji appState i brak tworzonych zadań
    expect(JSON.stringify(appState)).toBe(snapshotBefore);
    expect(appState.tasks).toHaveLength(0);

    // 1. Zakres orderedAt -> deliveryDueDate daje pasek
    const rangeExec = res.items.find((i) => i.costId === 'c-range' && i.kind === 'execution');
    expect(rangeExec).toBeDefined();
    expect(rangeExec?.isPoint).toBe(false);
    expect(rangeExec?.startDate).toBe('2026-05-01');
    expect(rangeExec?.dueDate).toBe('2026-05-15');

    // 2. Tylko orderedAt -> punkt
    const onlyOrdered = res.items.find((i) => i.costId === 'c-only-ordered' && i.kind === 'execution');
    expect(onlyOrdered).toBeDefined();
    expect(onlyOrdered?.isPoint).toBe(true);
    expect(onlyOrdered?.startDate).toBe('2026-05-04');
    expect(onlyOrdered?.dueDate).toBe('2026-05-04');
    expect(onlyOrdered?.missingDate).toBe('deliveryDueDate');

    // 3. Tylko deliveryDueDate -> punkt (zaległy względem 2026-05-10)
    const onlyDue = res.items.find((i) => i.costId === 'c-only-due' && i.kind === 'execution');
    expect(onlyDue).toBeDefined();
    expect(onlyDue?.isPoint).toBe(true);
    expect(onlyDue?.startDate).toBe('2026-05-08');
    expect(onlyDue?.missingDate).toBe('orderedAt');
    expect(onlyDue?.isOverdue).toBe(true);

    // 4. Brak obu dat -> brak pozycji execution
    const noDatesExec = res.items.find((i) => i.costId === 'c-no-dates');
    expect(noDatesExec).toBeUndefined();
  });

  it('pokazuje pomarańczowy romb dla zakończonego zamówienia (deliveredAt, a przy braku paidAt) oraz odróżnia delivered', () => {
    const { appState, adminUser, todayIso } = buildUnitFixture();
    const res = buildContractorScheduleItems(appState, adminUser, undefined, { todayIso });

    // Zakończone z deliveredAt i paidAt -> romb w deliveredAt + osobny punkt paid w paidAt
    const acceptedDeliveredDiamond = res.items.find(
      (i) => i.costId === 'c-accepted-delivered' && i.kind === 'completed'
    );
    expect(acceptedDeliveredDiamond).toBeDefined();
    expect(acceptedDeliveredDiamond?.isDiamond).toBe(true);
    expect(acceptedDeliveredDiamond?.label).toBe('Zamówienie zakończone');
    expect(acceptedDeliveredDiamond?.startDate).toBe('2026-04-29');
    expect(acceptedDeliveredDiamond?.dateSource).toBe('deliveredAt');

    const acceptedDeliveredPaid = res.items.find(
      (i) => i.costId === 'c-accepted-delivered' && i.kind === 'paid'
    );
    expect(acceptedDeliveredPaid).toBeDefined();
    expect(acceptedDeliveredPaid?.startDate).toBe('2026-05-03');

    // Zakończone tylko z paidAt -> romb w paidAt bez duplikatu punktu paid
    const acceptedPaidOnlyDiamond = res.items.find(
      (i) => i.costId === 'c-accepted-paid-only' && i.kind === 'completed'
    );
    expect(acceptedPaidOnlyDiamond).toBeDefined();
    expect(acceptedPaidOnlyDiamond?.isDiamond).toBe(true);
    expect(acceptedPaidOnlyDiamond?.label).toBe('Zamówienie zakończone');
    expect(acceptedPaidOnlyDiamond?.startDate).toBe('2026-05-06');
    expect(acceptedPaidOnlyDiamond?.dateSource).toBe('paidAt');
    expect(
      res.items.find((i) => i.costId === 'c-accepted-paid-only' && i.kind === 'paid')
    ).toBeUndefined();

    // delivered (nie accepted) -> punkt 'delivered', nie romb
    const deliveredOnly = res.items.find(
      (i) => i.costId === 'c-delivered-not-accepted' && i.kind === 'delivered'
    );
    expect(deliveredOnly).toBeDefined();
    expect(deliveredOnly?.isDiamond).toBeUndefined();
    expect(deliveredOnly?.startDate).toBe('2026-05-07');
  });

  it('wyświetla termin płatności kosztu i odrębny termin z wyceny oraz pomija je przy istniejącym scheduledTaskId', () => {
    const { appState, adminUser, todayIso } = buildUnitFixture();
    const res = buildContractorScheduleItems(appState, adminUser, undefined, { todayIso });

    const rangePayDue = res.items.find((i) => i.costId === 'c-range' && i.kind === 'payment_due');
    expect(rangePayDue?.startDate).toBe('2026-05-20');
    expect(rangePayDue?.dateSource).toBe('cost');

    const rangeQuoteDue = res.items.find((i) => i.costId === 'c-range' && i.kind === 'quotation_due');
    expect(rangeQuoteDue?.startDate).toBe('2026-05-25');
    expect(rangeQuoteDue?.dateSource).toBe('quotation');

    // c-scheduled ma powiązaną wycenę q-scheduled ze scheduledTaskId: 'task-pay-1'
    expect(
      res.items.find((i) => i.costId === 'c-scheduled' && i.kind === 'payment_due')
    ).toBeUndefined();
    expect(
      res.items.find((i) => i.costId === 'c-scheduled' && i.kind === 'quotation_due')
    ).toBeUndefined();
    expect(res.items.find((i) => i.costId === 'c-scheduled' && i.kind === 'execution')).toBeDefined();
    expect(res.summary.skippedScheduledPaymentsCount).toBe(1);
  });

  it('zwraca terminy zgodne z widokiem Kontrahentów (buildContractorOrdersFeed)', () => {
    const { appState, adminUser, todayIso } = buildUnitFixture();
    const feed = buildContractorOrdersFeed(appState, adminUser, undefined, todayIso);
    const sched = buildContractorScheduleItems(appState, adminUser, undefined, { todayIso });

    for (const order of feed.orders) {
      const exec = sched.items.find((i) => i.costId === order.costId && i.kind === 'execution');
      if (order.orderedAt && order.deliveryDueDate) {
        expect(exec?.startDate).toBe(
          order.orderedAt <= order.deliveryDueDate ? order.orderedAt : order.deliveryDueDate
        );
        expect(exec?.dueDate).toBe(
          order.orderedAt <= order.deliveryDueDate ? order.deliveryDueDate : order.orderedAt
        );
      } else if (order.orderedAt) {
        expect(exec?.startDate).toBe(order.orderedAt);
      } else if (order.deliveryDueDate) {
        expect(exec?.startDate).toBe(order.deliveryDueDate);
      }
      if (order.dueDate && order.costId !== 'c-scheduled') {
        const pay = sched.items.find((i) => i.costId === order.costId && i.kind === 'payment_due');
        expect(pay?.startDate).toBe(order.dueDate);
      }
    }
  });
});

describe('P169: GET /api/contractors/schedule (HTTP + uprawnienia)', () => {
  async function createHttpSeed() {
    const passwordHash = await hashPasswordScrypt(USER_PASSWORD);
    const nowIso = new Date().toISOString();
    return {
      revision: 1,
      companies: [
        { id: 'comp-1', name: 'Firma A', letter: 'A', isActive: true, vatPayer: true },
        { id: 'comp-2', name: 'Firma B', letter: 'B', isActive: true, vatPayer: true },
      ],
      users: [
        {
          id: 'u-admin',
          name: 'Admin',
          email: 'admin@p169.local',
          role: 'admin',
          passwordHash,
          isActive: true,
          companyIds: ['comp-1', 'comp-2'],
        },
        {
          id: 'u-no-finance',
          name: 'Bez Finansów',
          email: 'nofinance@p169.local',
          role: 'viewer',
          passwordHash,
          isActive: true,
          companyIds: ['comp-1'],
          permissionGrants: ['contractors.view'],
          permissionDenials: ['finance.view'],
        },
        {
          id: 'u-no-contractors',
          name: 'Bez Kontrahentów',
          email: 'nocontractors@p169.local',
          role: 'viewer',
          passwordHash,
          isActive: true,
          companyIds: ['comp-1'],
          permissionGrants: [],
          permissionDenials: ['contractors.view'],
        },
      ],
      contractors: [
        {
          id: 'ctr-a',
          name: 'Podwykonawca A',
          categoryIds: ['inne'],
          isActive: true,
          reminders: { enabled: false, daysBefore: [3, 1, 0], includeOverdue: false },
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        {
          id: 'ctr-b',
          name: 'Podwykonawca B',
          categoryIds: ['inne'],
          isActive: true,
          reminders: { enabled: false, daysBefore: [3, 1, 0], includeOverdue: false },
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
      projects: [
        {
          id: 'proj-a',
          key: 'PA-1',
          name: 'Projekt Dostępny',
          companyId: 'comp-1',
          ownerId: 'u-admin',
          memberIds: ['u-admin', 'u-no-finance', 'u-no-contractors'],
          status: 'active',
          revision: 1,
          quotations: [],
          costs: [
            {
              id: 'cost-a1',
              projectId: 'proj-a',
              title: 'Prace A1',
              category: 'mapa',
              amountNet: 4500,
              amountGross: 5535,
              vatRate: 23,
              contractorId: 'ctr-a',
              contractorName: 'Podwykonawca A',
              orderStatus: 'in_progress',
              orderedAt: '2026-05-01',
              deliveryDueDate: '2026-05-20',
              dueDate: '2026-05-28',
              date: '2026-05-01',
              status: 'incurred',
              isPaid: false,
            },
          ],
        },
        {
          id: 'proj-b',
          key: 'PB-1',
          name: 'Projekt Cudzy',
          companyId: 'comp-2',
          ownerId: 'u-admin',
          memberIds: ['u-admin'],
          status: 'active',
          revision: 1,
          quotations: [],
          costs: [
            {
              id: 'cost-b1',
              projectId: 'proj-b',
              title: 'Tajne prace B1',
              category: 'podwykonawca',
              amountNet: 9900,
              amountGross: 12177,
              vatRate: 23,
              contractorId: 'ctr-b',
              contractorName: 'Podwykonawca B',
              orderStatus: 'ordered',
              orderedAt: '2026-05-02',
              deliveryDueDate: '2026-05-19',
              date: '2026-05-02',
              status: 'planned',
              isPaid: false,
            },
          ],
        },
      ],
      tasks: [],
    };
  }

  it('filtruje projekty, ukrywa kwoty bez finance.view oraz wymusza 403/404 na ?projectId', async () => {
    const srv = await startTestServer(await createHttpSeed());
    const adminCookie = await login(srv.baseUrl, 'admin@p169.local', USER_PASSWORD);
    const noFinanceCookie = await login(srv.baseUrl, 'nofinance@p169.local', USER_PASSWORD);
    const noContractorsCookie = await login(srv.baseUrl, 'nocontractors@p169.local', USER_PASSWORD);

    // 1. Admin widzi oba projekty i kwoty
    const adminRes = await fetch(`${srv.baseUrl}/api/contractors/schedule`, {
      headers: { Cookie: adminCookie },
    });
    expect(adminRes.status).toBe(200);
    const adminData = await adminRes.json();
    expect(adminData.items.some((i: any) => i.projectId === 'proj-a')).toBe(true);
    expect(adminData.items.some((i: any) => i.projectId === 'proj-b')).toBe(true);
    const adminItemA = adminData.items.find((i: any) => i.costId === 'cost-a1' && i.kind === 'execution');
    expect(adminItemA.hasFinanceView).toBe(true);
    expect(adminItemA.amountNet).toBe(4500);
    expect(adminItemA.amountGross).toBe(5535);

    // 2. Użytkownik bez finance.view widzi tylko proj-a i ZERO kwot
    const nfRes = await fetch(`${srv.baseUrl}/api/contractors/schedule`, {
      headers: { Cookie: noFinanceCookie },
    });
    expect(nfRes.status).toBe(200);
    const nfData = await nfRes.json();
    expect(nfData.items.length).toBeGreaterThan(0);
    expect(nfData.items.every((i: any) => i.projectId === 'proj-a')).toBe(true);
    for (const item of nfData.items) {
      expect(item.hasFinanceView).toBe(false);
      expect(item.amountNet).toBeUndefined();
      expect(item.amountGross).toBeUndefined();
      expect(item.vatRate).toBeUndefined();
    }

    // 3. Użytkownik bez contractors.view -> 403
    const ncRes = await fetch(`${srv.baseUrl}/api/contractors/schedule`, {
      headers: { Cookie: noContractorsCookie },
    });
    expect(ncRes.status).toBe(403);

    // 4. ?projectId nieistniejący -> 404, niedostępny -> 403, dostępny -> 200
    const notFoundRes = await fetch(`${srv.baseUrl}/api/contractors/schedule?projectId=missing-id`, {
      headers: { Cookie: adminCookie },
    });
    expect(notFoundRes.status).toBe(404);

    const forbiddenRes = await fetch(`${srv.baseUrl}/api/contractors/schedule?projectId=proj-b`, {
      headers: { Cookie: noFinanceCookie },
    });
    expect(forbiddenRes.status).toBe(403);

    const scopedRes = await fetch(`${srv.baseUrl}/api/contractors/schedule?projectId=proj-a`, {
      headers: { Cookie: adminCookie },
    });
    expect(scopedRes.status).toBe(200);
    const scopedData = await scopedRes.json();
    expect(scopedData.items.length).toBeGreaterThan(0);
    expect(scopedData.items.every((i: any) => i.projectId === 'proj-a')).toBe(true);
  });
});
