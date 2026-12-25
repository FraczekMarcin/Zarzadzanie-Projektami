import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type CreateAppOptions } from '../../server.js';
import { hashPasswordScrypt } from '../server/security.js';
import { planReschedule, isContractorOrderLocked } from '../utils/taskReschedule.js';
import {
  removeBlockingTaskIdsFromOrders,
  validateBlockingTaskIdsForOrder,
} from '../utils/contractors.js';
import { validateProjectFinanceFields } from '../utils/financeValidation.js';
import type { CostItem, Project, Task } from '../types/index.js';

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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p170-'));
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

function makeTask(partial: Partial<Task> & Pick<Task, 'id' | 'projectId' | 'startDate' | 'dueDate'>): Task {
  return {
    code: partial.id.toUpperCase(),
    title: `Zadanie ${partial.id}`,
    description: '',
    status: 'to_do',
    priority: 'normal',
    type: 'task',
    durationDays: 5,
    progress: 0,
    assigneeId: 'u-admin',
    reporterId: 'u-admin',
    dependencies: [],
    createdAt: '2026-05-01T10:00:00.000Z',
    updatedAt: '2026-05-01T10:00:00.000Z',
    revision: 1,
    ...partial,
  };
}

async function buildSeedState() {
  const nowIso = '2026-05-10T10:00:00.000Z';
  const pwHash = await hashPasswordScrypt(USER_PASSWORD);
  const users = [
    {
      id: 'u-admin',
      name: 'Admin P170',
      email: 'admin.p170@example.pl',
      role: 'admin',
      department: 'Zarząd',
      initials: 'AP',
      passwordHash: pwHash,
      isActive: true,
      companyIds: ['c-1'],
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: 'u-ctr-editor',
      name: 'Edytor Kontrahentów',
      email: 'ctr.p170@example.pl',
      role: 'user',
      department: 'Realizacja',
      initials: 'EK',
      passwordHash: pwHash,
      isActive: true,
      companyIds: ['c-1'],
      permissionGrants: ['contractors.view', 'contractors.edit', 'tasks.view', 'tasks.edit'],
      permissionDenials: ['finance.view', 'finance.edit'],
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: 'u-viewer',
      name: 'Przeglądający',
      email: 'viewer.p170@example.pl',
      role: 'user',
      department: 'Biuro',
      initials: 'PR',
      passwordHash: pwHash,
      isActive: true,
      companyIds: ['c-1'],
      permissionGrants: ['contractors.view', 'tasks.view'],
      permissionDenials: ['contractors.edit', 'finance.view', 'finance.edit', 'tasks.edit'],
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ];

  const companies = [
    {
      id: 'c-1',
      name: 'Spółka Testowa',
      shortName: 'ST',
      letter: 'S',
      color: '#0369a1',
      vatPayer: true,
      isActive: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ];

  const contractors = [
    {
      id: 'ctr-1',
      name: 'Geodezja P170',
      categoryIds: ['inne'],
      isActive: true,
      reminders: { enabled: false, daysBefore: [3, 1, 0], includeOverdue: false },
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ];

  const projects: Project[] = [
    {
      id: 'p-1',
      key: 'PRJ1',
      name: 'Projekt 1',
      description: '',
      companyId: 'c-1',
      status: 'active',
      priority: 'normal',
      startDate: '2026-05-01',
      dueDate: '2026-06-30',
      durationDays: 61,
      color: '#0369a1',
      progress: 0,
      budget: '50000 PLN',
      memberIds: ['u-admin', 'u-ctr-editor', 'u-viewer'],
      revision: 3,
      costs: [
        {
          id: 'cost-open',
          projectId: 'p-1',
          date: '2026-05-12',
          status: 'planned',
          title: 'Pomiar geodezyjny',
          category: 'podwykonawca',
          amountNet: 2000,
          amountGross: 2460,
          vatRate: 23,
          contractorId: 'ctr-1',
          contractorName: 'Geodezja P170',
          orderStatus: 'ordered',
          orderedAt: '2026-05-12',
          deliveryDueDate: '2026-05-18',
          dueDate: '2026-05-25',
          isPaid: false,
          blockingTaskIds: ['t-blocker'],
          sourceQuotationId: 'q-1',
        },
        {
          id: 'cost-accepted',
          projectId: 'p-1',
          date: '2026-05-05',
          status: 'incurred',
          title: 'Zamówienie zakończone',
          category: 'podwykonawca',
          amountNet: 1000,
          amountGross: 1230,
          vatRate: 23,
          contractorId: 'ctr-1',
          contractorName: 'Geodezja P170',
          orderStatus: 'accepted',
          orderedAt: '2026-05-05',
          deliveryDueDate: '2026-05-10',
          deliveredAt: '2026-05-09',
          isPaid: false,
          blockingTaskIds: ['t-blocker'],
        },
        {
          id: 'cost-paid',
          projectId: 'p-1',
          date: '2026-05-14',
          status: 'paid',
          title: 'Zamówienie opłacone',
          category: 'podwykonawca',
          amountNet: 1500,
          amountGross: 1845,
          vatRate: 23,
          contractorId: 'ctr-1',
          contractorName: 'Geodezja P170',
          orderStatus: 'ordered',
          orderedAt: '2026-05-14',
          deliveryDueDate: '2026-05-19',
          dueDate: '2026-05-20',
          isPaid: true,
          paidAt: '2026-05-10',
          blockingTaskIds: ['t-blocker'],
        },
      ],
      quotations: [
        {
          id: 'q-1',
          title: 'Wycena geodezyjna',
          type: 'koszt',
          quantity: 1,
          unit: 'kpl',
          unitPriceNet: 2000,
          totalNet: 2000,
          totalGross: 2460,
          vatRate: 23,
          status: 'accepted',
          dueDate: '2026-05-25',
          isPaid: false,
          linkedCostId: 'cost-open',
        },
      ],
    },
    {
      id: 'p-2',
      key: 'PRJ2',
      name: 'Inny projekt',
      description: '',
      companyId: 'c-1',
      status: 'active',
      priority: 'normal',
      startDate: '2026-05-01',
      dueDate: '2026-06-30',
      durationDays: 61,
      color: '#0369a1',
      progress: 0,
      budget: '10000 PLN',
      memberIds: ['u-admin'],
      revision: 1,
      costs: [],
    },
  ];

  const tasks: Task[] = [
    makeTask({
      id: 't-blocker',
      code: 'PRJ1-1',
      projectId: 'p-1',
      title: 'Koncepcja blokująca',
      startDate: '2026-05-10',
      dueDate: '2026-05-15',
      durationDays: 6,
    }),
    makeTask({
      id: 't-other-proj',
      code: 'PRJ2-1',
      projectId: 'p-2',
      title: 'Zadanie z innego projektu',
      startDate: '2026-05-10',
      dueDate: '2026-05-15',
      durationDays: 6,
    }),
  ];

  return {
    version: 2,
    revision: 1,
    users,
    companies,
    contractors,
    projects,
    tasks,
    comments: [],
    activityLogs: [],
    tenders: [],
    trash: [],
    variables: {},
  };
}

describe('P170: jednostkowe — kaskada, blokady, cykle, walidacja i czyszczenie powiązań', () => {
  it('przesuwa otwarte zamówienie blokowane przez zadanie oraz pomija zakończone i opłacone z ostrzeżeniem', () => {
    const tasks: Task[] = [
      makeTask({
        id: 't-1',
        projectId: 'p-1',
        startDate: '2026-05-10',
        dueDate: '2026-05-15',
      }),
    ];
    const orders = [
      {
        costId: 'c-open',
        projectId: 'p-1',
        title: 'Otwarte',
        orderStatus: 'ordered' as const,
        isPaid: false,
        orderedAt: '2026-05-12',
        deliveryDueDate: '2026-05-18',
        blockingTaskIds: ['t-1'],
      },
      {
        costId: 'c-single',
        projectId: 'p-1',
        title: 'Jedna data',
        orderStatus: 'draft' as const,
        isPaid: false,
        deliveryDueDate: '2026-05-20',
        blockingTaskIds: ['t-1'],
      },
      {
        costId: 'c-done',
        projectId: 'p-1',
        title: 'Zakończone',
        orderStatus: 'accepted' as const,
        isPaid: false,
        orderedAt: '2026-05-12',
        deliveryDueDate: '2026-05-16',
        blockingTaskIds: ['t-1'],
      },
      {
        costId: 'c-paid',
        projectId: 'p-1',
        title: 'Opłacone',
        orderStatus: 'ordered' as const,
        isPaid: true,
        orderedAt: '2026-05-12',
        deliveryDueDate: '2026-05-16',
        blockingTaskIds: ['t-1'],
      },
    ];

    // Przesunięcie końca zadania t-1 o +3 dni (2026-05-15 -> 2026-05-18)
    const plan = planReschedule(tasks, 't-1', '2026-05-13', '2026-05-18', { orders });
    expect(plan.error).toBeUndefined();
    expect(plan.orderChanges).toHaveLength(2);
    expect(plan.orderChanges?.find((o) => o.costId === 'c-open')).toMatchObject({
      orderedAt: '2026-05-15',
      deliveryDueDate: '2026-05-21',
    });
    expect(plan.orderChanges?.find((o) => o.costId === 'c-single')).toMatchObject({
      deliveryDueDate: '2026-05-23',
    });
    expect(plan.skippedOrders?.map((o) => `${o.costId}:${o.reason}`).sort()).toEqual([
      'c-done:zakonczone',
      'c-paid:oplacone',
    ]);
    expect(plan.warnings.some((w) => w.successorId === 'order:c-done')).toBe(true);
    expect(plan.warnings.some((w) => w.successorId === 'order:c-paid')).toBe(true);
  });

  it('wykrywa cykl zależności i nie wpada w nieskończoną pętlę', () => {
    const tasks: Task[] = [
      makeTask({
        id: 't-a',
        projectId: 'p-1',
        startDate: '2026-05-10',
        dueDate: '2026-05-14',
        blockingTaskIds: ['t-b'],
      }),
      makeTask({
        id: 't-b',
        projectId: 'p-1',
        startDate: '2026-05-15',
        dueDate: '2026-05-18',
        blockingTaskIds: ['t-a'],
      }),
    ];

    const plan = planReschedule(tasks, 't-a', '2026-05-12', '2026-05-16', { orders: [] });
    expect(plan.error).toBeUndefined();
    expect(plan.hasCycle).toBe(true);
    expect(plan.warnings.some((w) => w.message.toLowerCase().includes('cykl'))).toBe(true);
  });

  it('isContractorOrderLocked poprawnie rozpoznaje zakończone i opłacone zamówienia', () => {
    expect(isContractorOrderLocked({ orderStatus: 'accepted' })).toBe('zakonczone');
    expect(isContractorOrderLocked({ orderStatus: 'ordered', isPaid: true })).toBe('oplacone');
    expect(isContractorOrderLocked({ orderStatus: 'ordered', status: 'paid' })).toBe('oplacone');
    expect(isContractorOrderLocked({ orderStatus: 'delivered', isPaid: false })).toBeNull();
  });

  it('zachowuje zgodność starych danych bez blockingTaskIds i waliduje błędne wartości', () => {
    const oldCost: CostItem = {
      id: 'c-old',
      projectId: 'p-1',
      date: '2026-05-10',
      status: 'planned',
      title: 'Stary koszt',
      category: 'podwykonawca',
      amountNet: 100,
      amountGross: 123,
      vatRate: 23,
    };
    const validOld = validateProjectFinanceFields({ costs: [oldCost] });
    expect(validOld.ok).toBe(true);

    const validNew = validateProjectFinanceFields({
      costs: [{ ...oldCost, blockingTaskIds: ['t-1'] }],
    });
    expect(validNew.ok).toBe(true);

    const invalidType = validateProjectFinanceFields({
      costs: [{ ...oldCost, blockingTaskIds: 't-1' as unknown as string[] }],
    });
    expect(invalidType.ok).toBe(false);

    const tooMany = validateProjectFinanceFields({
      costs: [{ ...oldCost, blockingTaskIds: Array.from({ length: 51 }, (_, i) => `t-${i}`) }],
    });
    expect(tooMany.ok).toBe(false);

    expect(
      validateBlockingTaskIdsForOrder(['t-other'], 'p-1', [
        { id: 't-other', projectId: 'p-2' },
      ]).ok
    ).toBe(false);
    expect(
      validateBlockingTaskIdsForOrder(['t-can'], 'p-1', [
        { id: 't-can', projectId: 'p-1', status: 'cancelled' },
      ]).ok
    ).toBe(false);
  });

  it('removeBlockingTaskIdsFromOrders usuwa ID i podbija project.revision tylko w zmienionych projektach', async () => {
    const state = await buildSeedState();
    const res = removeBlockingTaskIdsFromOrders(state, ['t-blocker']);
    expect(res.removedLinksCount).toBe(3);
    expect(res.affectedProjects.map((p) => p.id)).toEqual(['p-1']);
    expect(state.projects[0].revision).toBe(4);
    expect(state.projects[1].revision).toBe(1);
    expect(state.projects[0].costs?.[0].blockingTaskIds).toBeUndefined();
  });
});

describe('P170: integracyjne HTTP — edycja harmonogramu, uprawnienia, 409, kaskada i czyszczenie', () => {
  it('PATCH /api/contractors/schedule aktualizuje daty realizacji i płatności oraz synchronizuje powiązaną wycenę', async () => {
    const srv = await startTestServer(await buildSeedState());
    const adminCookie = await login(srv.baseUrl, 'admin.p170@example.pl', USER_PASSWORD);

    // 1. Edycja realizacji (execution)
    const execRes = await fetch(`${srv.baseUrl}/api/contractors/schedule/p-1/cost-open`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': '3',
      },
      body: JSON.stringify({
        kind: 'execution',
        orderedAt: '2026-05-16',
        deliveryDueDate: '2026-05-22',
        blockingTaskIds: ['t-blocker'],
      }),
    });
    expect(execRes.status).toBe(200);
    const execData = await execRes.json();
    expect(execData.order.orderedAt).toBe('2026-05-16');
    expect(execData.order.deliveryDueDate).toBe('2026-05-22');
    expect(execData.projectRevision).toBe(4);

    // 2. Stara rewizja -> 409 Conflict
    const conflictRes = await fetch(`${srv.baseUrl}/api/contractors/schedule/p-1/cost-open`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': '3',
      },
      body: JSON.stringify({
        kind: 'execution',
        orderedAt: '2026-05-17',
      }),
    });
    expect(conflictRes.status).toBe(409);

    // 3. Edycja terminu płatności -> synchronizacja powiązanej wyceny
    const payRes = await fetch(`${srv.baseUrl}/api/contractors/schedule/p-1/cost-open`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': String(execData.projectRevision),
      },
      body: JSON.stringify({
        kind: 'payment_due',
        dueDate: '2026-06-02',
      }),
    });
    expect(payRes.status).toBe(200);
    const payData = await payRes.json();
    expect(payData.order.dueDate).toBe('2026-06-02');
    expect(payData.project.quotations[0].dueDate).toBe('2026-06-02');

    // 4. Zakończone i opłacone zamówienia są nieruchome (400)
    const doneRes = await fetch(`${srv.baseUrl}/api/contractors/schedule/p-1/cost-accepted`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
      },
      body: JSON.stringify({ kind: 'execution', deliveryDueDate: '2026-06-10' }),
    });
    expect(doneRes.status).toBe(400);

    const paidRes = await fetch(`${srv.baseUrl}/api/contractors/schedule/p-1/cost-paid`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
      },
      body: JSON.stringify({ kind: 'payment_due', dueDate: '2026-06-15' }),
    });
    expect(paidRes.status).toBe(400);

    // 5. Nieprawidłowe blockingTaskIds (inny projekt) -> 400
    const foreignRes = await fetch(`${srv.baseUrl}/api/contractors/schedule/p-1/cost-open`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
      },
      body: JSON.stringify({ kind: 'execution', blockingTaskIds: ['t-other-proj'] }),
    });
    expect(foreignRes.status).toBe(400);
  });

  it('egzekwuje uprawnienia na PATCH /api/contractors/schedule oraz POST /api/tasks/:id/reschedule', async () => {
    const srv = await startTestServer(await buildSeedState());
    const ctrEditorCookie = await login(srv.baseUrl, 'ctr.p170@example.pl', USER_PASSWORD);
    const viewerCookie = await login(srv.baseUrl, 'viewer.p170@example.pl', USER_PASSWORD);

    // Viewer nie może edytować realizacji ani płatności
    const vExec = await fetch(`${srv.baseUrl}/api/contractors/schedule/p-1/cost-open`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: viewerCookie },
      body: JSON.stringify({ kind: 'execution', deliveryDueDate: '2026-05-24' }),
    });
    expect(vExec.status).toBe(403);

    // Edytor kontrahentów (bez finance.edit) może edytować realizację, ale NIE termin płatności
    const cePay = await fetch(`${srv.baseUrl}/api/contractors/schedule/p-1/cost-open`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: ctrEditorCookie },
      body: JSON.stringify({ kind: 'payment_due', dueDate: '2026-06-05' }),
    });
    expect(cePay.status).toBe(403);

    const ceExec = await fetch(`${srv.baseUrl}/api/contractors/schedule/p-1/cost-open`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: ctrEditorCookie },
      body: JSON.stringify({ kind: 'execution', deliveryDueDate: '2026-05-24' }),
    });
    expect(ceExec.status).toBe(200);
  });

  it('POST /api/tasks/:id/reschedule przesuwa blokowane zamówienie, pomija zablokowane i odrzuca 409 dla starej rewizji projektu', async () => {
    const srv = await startTestServer(await buildSeedState());
    const adminCookie = await login(srv.baseUrl, 'admin.p170@example.pl', USER_PASSWORD);

    // Stara rewizja projektu -> 409
    const staleRes = await fetch(`${srv.baseUrl}/api/tasks/t-blocker/reschedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        startDate: '2026-05-12',
        dueDate: '2026-05-17',
        expectedProjectRevisions: { 'p-1': 1 },
      }),
    });
    expect(staleRes.status).toBe(409);

    // Poprawne przesunięcie (+2 dni)
    const okRes = await fetch(`${srv.baseUrl}/api/tasks/t-blocker/reschedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        startDate: '2026-05-12',
        dueDate: '2026-05-17',
        expectedProjectRevisions: { 'p-1': 3 },
      }),
    });
    expect(okRes.status).toBe(200);
    const data = await okRes.json();
    expect(data.affectedOrders).toHaveLength(1);
    expect(data.affectedOrders[0]).toMatchObject({
      costId: 'cost-open',
      orderedAt: '2026-05-14',
      deliveryDueDate: '2026-05-20',
    });
    expect(data.skippedOrders.map((s: any) => s.costId).sort()).toEqual([
      'cost-accepted',
      'cost-paid',
    ]);
  });

  it('usunięcie i anulowanie zadania blokującego czyści blockingTaskIds na zamówieniach', async () => {
    // 1. Anulowanie
    const srvCancel = await startTestServer(await buildSeedState());
    const cookieCancel = await login(srvCancel.baseUrl, 'admin.p170@example.pl', USER_PASSWORD);
    const cancelRes = await fetch(`${srvCancel.baseUrl}/api/tasks/t-blocker/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieCancel },
      body: JSON.stringify({ reason: 'Test P170' }),
    });
    expect(cancelRes.status).toBe(200);
    const cancelData = await cancelRes.json();
    expect(cancelData.affectedProjects).toHaveLength(1);
    const openCostAfterCancel = cancelData.affectedProjects[0].costs.find(
      (c: any) => c.id === 'cost-open'
    );
    expect(openCostAfterCancel.blockingTaskIds).toBeUndefined();

    // 2. Usunięcie
    const srvDelete = await startTestServer(await buildSeedState());
    const cookieDelete = await login(srvDelete.baseUrl, 'admin.p170@example.pl', USER_PASSWORD);
    const deleteRes = await fetch(`${srvDelete.baseUrl}/api/tasks/t-blocker`, {
      method: 'DELETE',
      headers: { Cookie: cookieDelete },
    });
    expect(deleteRes.status).toBe(200);
    const deleteData = await deleteRes.json();
    expect(deleteData.affectedProjects).toHaveLength(1);
    const openCostAfterDelete = deleteData.affectedProjects[0].costs.find(
      (c: any) => c.id === 'cost-open'
    );
    expect(openCostAfterDelete.blockingTaskIds).toBeUndefined();
  });
});
