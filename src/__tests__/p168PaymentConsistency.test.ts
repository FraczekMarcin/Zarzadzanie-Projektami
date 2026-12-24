import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type CreateAppOptions } from '../../server.js';
import { findPaymentDiscrepancies } from '../server/paymentSync.js';
import { hashPasswordScrypt } from '../server/security.js';
import { CONTRACTOR_ORDER_STATUS_LABELS } from '../utils/contractors.js';
import { computeProjectFinance } from '../utils/finance.js';
import { getTodayIso } from '../utils/today.js';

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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p168-pay-'));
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

async function apiJson(
  baseUrl: string,
  cookie: string,
  method: string,
  urlPath: string,
  body?: unknown,
  ifMatch?: string | number
): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> = {
    Cookie: cookie,
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (ifMatch !== undefined) headers['If-Match'] = String(ifMatch);
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

async function buildSeedState() {
  const passwordHash = await hashPasswordScrypt(USER_PASSWORD);
  const today = getTodayIso();
  const year = today.slice(0, 4);
  const dueDate = `${year}-06-15`;
  const nextDueDate = `${year}-07-20`;
  const trancheDueDate = `${year}-08-10`;
  const nowIso = new Date().toISOString();

  return {
    today,
    dueDate,
    nextDueDate,
    trancheDueDate,
    state: {
      revision: 1,
      companies: [
        {
          id: 'comp-1',
          name: 'Firma Alfa Sp. z o.o.',
          letter: 'A',
          isActive: true,
          vatPayer: true,
        },
      ],
      users: [
        {
          id: 'u-admin',
          name: 'Admin Test',
          email: 'admin@test.local',
          role: 'admin',
          passwordHash,
          isActive: true,
          companyIds: ['comp-1'],
        },
        {
          id: 'u-worker',
          name: 'Pracownik Bez Finansów',
          email: 'worker@test.local',
          role: 'member',
          passwordHash,
          isActive: true,
          companyIds: ['comp-1'],
          permissionGrants: ['tasks.edit'],
          permissionDenials: ['finance.edit'],
        },
      ],
      contractors: [
        {
          id: 'ctr-1',
          name: 'Geodezja Testowa',
          categoryIds: ['cat-other'],
          isActive: true,
          reminders: { enabled: false, daysBefore: [3, 1, 0], includeOverdue: false },
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
      projects: [
        {
          id: 'proj-1',
          key: 'ALF-1',
          name: 'Projekt P168',
          companyId: 'comp-1',
          ownerId: 'u-admin',
          memberIds: ['u-admin', 'u-worker'],
          status: 'active',
          projectVatRate: 23,
          projectValue: 10000,
          projectValueGross: 12300,
          revision: 1,
          quotations: [
            {
              id: 'q-1',
              title: 'Mapa do celów projektowych',
              companyName: 'Geodezja Testowa',
              type: 'koszt',
              isSelected: true,
              isChosenOffer: true,
              linkedCostId: 'c-1',
              contractorId: 'ctr-1',
              scheduledTaskId: 't-cost',
              taxType: 'netto',
              quantity: 1,
              unit: 'kpl',
              unitPriceNet: 1000,
              vatRate: 23,
              totalNet: 1000,
              totalGross: 1230,
              status: 'accepted',
              dueDate,
              isPaid: false,
            },
          ],
          costs: [
            {
              id: 'c-1',
              projectId: 'proj-1',
              title: 'Mapa do celów projektowych',
              category: 'mapa',
              amountNet: 1000,
              amountGross: 1230,
              vatRate: 23,
              contractorId: 'ctr-1',
              contractorName: 'Geodezja Testowa',
              orderStatus: 'in_progress',
              date: today,
              dueDate,
              status: 'incurred',
              isPaid: false,
              sourceQuotationId: 'q-1',
              scheduledTaskId: 't-cost',
            },
          ],
          paymentTranches: [
            {
              id: 'tr-1',
              title: 'Zaliczka 1',
              amountNet: 5000,
              amountGross: 6150,
              dueDate: trancheDueDate,
              isPaid: false,
              scheduledTaskId: 't-tranche',
            },
          ],
        },
      ],
      tasks: [
        {
          id: 't-cost',
          code: 'ALF-1-1',
          projectId: 'proj-1',
          title: 'Płatność: Mapa do celów projektowych (1 000,00 zł, wydatek)',
          startDate: dueDate,
          dueDate,
          durationDays: 1,
          type: 'rysunek',
          priority: 'normal',
          status: 'to_do',
          progress: 0,
          assigneeId: 'u-worker',
          tags: ['płatność'],
          revision: 1,
          updatedAt: nowIso,
        },
        {
          id: 't-tranche',
          code: 'ALF-1-2',
          projectId: 'proj-1',
          title: 'Płatność: Zaliczka 1 (5 000,00 zł, wpływ)',
          startDate: trancheDueDate,
          dueDate: trancheDueDate,
          durationDays: 1,
          type: 'rysunek',
          priority: 'normal',
          status: 'to_do',
          progress: 0,
          assigneeId: 'u-worker',
          tags: ['płatność'],
          revision: 1,
          updatedAt: nowIso,
        },
      ],
      comments: [],
      tenders: [],
      clients: [],
      activityLogs: [],
      projectTemplates: [],
      trash: [],
      permissionConfig: {
        rolePermissions: {
          member: ['projects.view', 'tasks.view', 'tasks.edit', 'finance.view'],
        },
      },
    },
  };
}

describe('P168: spójność płatności', () => {
  it('zmienia etykietę statusu accepted na „Zakończone”', () => {
    expect(CONTRACTOR_ORDER_STATUS_LABELS.accepted).toBe('Zakończone');
  });

  it('findPaymentDiscrepancies wykrywa rozbieżności bez mutowania stanu', () => {
    const sample: any = {
      projects: [
        {
          id: 'p1',
          key: 'K1',
          costs: [
            {
              id: 'c1',
              projectId: 'p1',
              title: 'Koszt 1',
              amountNet: 100,
              amountGross: 123,
              status: 'paid',
              isPaid: true,
              contractorId: 'ctr1',
              orderStatus: 'ordered',
              sourceQuotationId: 'q1',
              dueDate: '2026-05-01',
              scheduledTaskId: 't1',
            },
          ],
          quotations: [
            {
              id: 'q1',
              title: 'Wycena 1',
              type: 'koszt',
              totalNet: 100,
              totalGross: 123,
              isPaid: false,
              dueDate: '2026-05-02',
            },
          ],
          paymentTranches: [],
        },
      ],
      tasks: [
        {
          id: 't1',
          projectId: 'p1',
          title: 'Płatność: Koszt 1',
          status: 'to_do',
          dueDate: '2026-05-05',
        },
      ],
    };
    const before = JSON.stringify(sample);
    const list = findPaymentDiscrepancies(sample);
    expect(JSON.stringify(sample)).toBe(before);
    const kinds = new Set(list.map((d) => d.kind));
    expect(kinds.has('one_way_link')).toBe(true);
    expect(kinds.has('cost_quote_mismatch')).toBe(true);
    expect(kinds.has('contractor_paid_not_accepted')).toBe(true);
    expect(kinds.has('task_status_mismatch')).toBe(true);
    expect(kinds.has('task_due_date_mismatch')).toBe(true);
  });

  it('synchronizuje płatność z kosztu -> wycena -> zadanie -> kontrahent i cofa status po odznaczeniu', async () => {
    const seed = await buildSeedState();
    const srv = await startTestServer(seed.state);
    const adminCookie = await login(srv.baseUrl, 'admin@test.local', USER_PASSWORD);

    const project = seed.state.projects[0];
    // 1. Pełna zapłata z poziomu kosztu
    const paidCosts = project.costs.map((c) => ({
      ...c,
      isPaid: true,
      status: 'paid',
      paidAt: seed.today,
      dueDate: seed.nextDueDate,
      amountNet: 1200,
      amountGross: 1476,
    }));

    const patchRes = await apiJson(
      srv.baseUrl,
      adminCookie,
      'PATCH',
      '/api/projects/proj-1',
      { costs: paidCosts },
      project.revision
    );
    expect(patchRes.status).toBe(200);
    const updatedProj = patchRes.data.project;
    const c1 = updatedProj.costs[0];
    const q1 = updatedProj.quotations[0];
    expect(c1.isPaid).toBe(true);
    expect(c1.status).toBe('paid');
    expect(c1.orderStatus).toBe('accepted');
    expect(c1.previousOrderStatus).toBe('in_progress');
    expect(q1.isPaid).toBe(true);
    expect(q1.paidAt).toBe(seed.today);
    expect(q1.dueDate).toBe(seed.nextDueDate);
    expect(q1.totalNet).toBe(1200);
    expect(q1.totalGross).toBe(1476);

    expect(Array.isArray(patchRes.data.affectedTasks)).toBe(true);
    const syncedTask = patchRes.data.affectedTasks.find((t: any) => t.id === 't-cost');
    expect(syncedTask).toBeTruthy();
    expect(syncedTask.status).toBe('done');
    expect(syncedTask.progress).toBe(100);
    expect(syncedTask.dueDate).toBe(seed.nextDueDate);

    // Brak podwójnego liczenia w finansach projektu
    const fin = computeProjectFinance(updatedProj, { vatPayer: true });
    expect(fin.totalCostsNet).toBe(1200);
    expect(fin.paidCostsNet).toBe(1200);

    // Brak podwójnego liczenia w /api/economy/payments
    const payRes = await apiJson(
      srv.baseUrl,
      adminCookie,
      'GET',
      `/api/economy/payments?od=${seed.today.slice(0, 4)}-01-01&do=${seed.today.slice(0, 4)}-12-31`
    );
    expect(payRes.status).toBe(200);
    const expenseEntries = (payRes.data.payments as any[]).filter((p) => p.kierunek === 'wydatek');
    expect(expenseEntries).toHaveLength(1);
    expect(expenseEntries[0].status).toBe('potwierdzona');
    expect(expenseEntries[0].kwota).toBe(1200);

    // 2. Cofnięcie płatności z poziomu kosztu
    const unpaidCosts = updatedProj.costs.map((c: any) => ({
      ...c,
      isPaid: false,
      status: 'incurred',
      paidAt: undefined,
    }));
    const undoRes = await apiJson(
      srv.baseUrl,
      adminCookie,
      'PATCH',
      '/api/projects/proj-1',
      { costs: unpaidCosts },
      updatedProj.revision
    );
    expect(undoRes.status).toBe(200);
    const revertedProj = undoRes.data.project;
    expect(revertedProj.costs[0].isPaid).toBe(false);
    expect(revertedProj.costs[0].orderStatus).toBe('in_progress');
    expect(revertedProj.costs[0].previousOrderStatus).toBeUndefined();
    expect(revertedProj.quotations[0].isPaid).toBe(false);
    const revertedTask = undoRes.data.affectedTasks.find((t: any) => t.id === 't-cost');
    expect(revertedTask.status).toBe('to_do');
    expect(revertedTask.progress).toBe(0);
  });

  it('częściowa zapłata nie zmienia orderStatus i nie oznacza pozycji jako zapłaconej', async () => {
    const seed = await buildSeedState();
    const srv = await startTestServer(seed.state);
    const adminCookie = await login(srv.baseUrl, 'admin@test.local', USER_PASSWORD);
    const project = seed.state.projects[0];

    const partialRes = await apiJson(
      srv.baseUrl,
      adminCookie,
      'PATCH',
      '/api/projects/proj-1',
      {
        costs: [
          {
            ...project.costs[0],
            paidAmount: 400,
            isPaid: true,
            status: 'paid',
          },
        ],
      },
      project.revision
    );
    expect(partialRes.status).toBe(200);
    const p = partialRes.data.project;
    expect(p.costs[0].paidAmount).toBe(400);
    expect(p.costs[0].isPaid).toBe(false);
    expect(p.costs[0].status).toBe('incurred');
    expect(p.costs[0].orderStatus).toBe('in_progress');
    expect(p.costs[0].previousOrderStatus).toBeUndefined();
    expect(p.quotations[0].paidAmount).toBe(400);
    expect(p.quotations[0].isPaid).toBe(false);

    // Zadanie płatności nadal otwarte
    const taskRes = await apiJson(srv.baseUrl, adminCookie, 'GET', '/api/state');
    const tCost = taskRes.data.state.tasks.find((t: any) => t.id === 't-cost');
    expect(tCost.status).toBe('to_do');
  });

  it('synchronizuje płatność z poziomu wyceny oraz ręczną zmianę orderStatus u kontrahenta', async () => {
    const seed = await buildSeedState();
    const srv = await startTestServer(seed.state);
    const adminCookie = await login(srv.baseUrl, 'admin@test.local', USER_PASSWORD);
    const project = seed.state.projects[0];

    // Zmiana płatności i kwoty z poziomu wyceny
    const qRes = await apiJson(
      srv.baseUrl,
      adminCookie,
      'PATCH',
      '/api/projects/proj-1',
      {
        quotations: [
          {
            ...project.quotations[0],
            isPaid: true,
            paidAt: seed.today,
            totalNet: 1500,
            totalGross: 1845,
            unitPriceNet: 1500,
            dueDate: seed.nextDueDate,
          },
        ],
      },
      project.revision
    );
    expect(qRes.status).toBe(200);
    const projAfterQ = qRes.data.project;
    expect(projAfterQ.costs[0].isPaid).toBe(true);
    expect(projAfterQ.costs[0].amountNet).toBe(1500);
    expect(projAfterQ.costs[0].dueDate).toBe(seed.nextDueDate);
    expect(projAfterQ.costs[0].orderStatus).toBe('accepted');
    expect(projAfterQ.costs[0].previousOrderStatus).toBe('in_progress');
    expect(qRes.data.affectedTasks[0].status).toBe('done');

    // Ręczna zmiana orderStatus przez endpoint kontrahentów czyści previousOrderStatus
    const ordRes = await apiJson(
      srv.baseUrl,
      adminCookie,
      'PATCH',
      '/api/contractors/orders/proj-1/c-1',
      { orderStatus: 'delivered' },
      projAfterQ.revision
    );
    expect(ordRes.status).toBe(200);
    expect(ordRes.data.order.orderStatus).toBe('delivered');
    expect(ordRes.data.order.previousOrderStatus).toBeUndefined();

    // Cofnięcie płatności nie przywraca już starego 'in_progress'
    const undoRes = await apiJson(
      srv.baseUrl,
      adminCookie,
      'PATCH',
      '/api/projects/proj-1',
      {
        quotations: [
          {
            ...projAfterQ.quotations[0],
            isPaid: false,
            paidAt: undefined,
          },
        ],
      },
      ordRes.data.projectRevision
    );
    expect(undoRes.status).toBe(200);
    expect(undoRes.data.project.costs[0].isPaid).toBe(false);
    expect(undoRes.data.project.costs[0].orderStatus).toBe('delivered');
  });

  it('synchronizuje z poziomu zadania płatności (status + reschedule) i blokuje użytkownika bez finance.edit', async () => {
    const seed = await buildSeedState();
    const srv = await startTestServer(seed.state);
    const adminCookie = await login(srv.baseUrl, 'admin@test.local', USER_PASSWORD);
    const workerCookie = await login(srv.baseUrl, 'worker@test.local', USER_PASSWORD);

    // Pracownik bez finance.edit dostaje 403 dla statusu, postępu 100% i zmiany terminu zadania płatności
    const forbidStatus = await apiJson(
      srv.baseUrl,
      workerCookie,
      'PATCH',
      '/api/tasks/t-cost',
      { status: 'done' },
      1
    );
    expect(forbidStatus.status).toBe(403);

    const forbidProgress = await apiJson(
      srv.baseUrl,
      workerCookie,
      'PATCH',
      '/api/tasks/t-cost',
      { progress: 100 },
      1
    );
    expect(forbidProgress.status).toBe(403);

    const forbidReschedule = await apiJson(
      srv.baseUrl,
      workerCookie,
      'POST',
      '/api/tasks/t-cost/reschedule',
      { startDate: seed.nextDueDate, dueDate: seed.nextDueDate },
      1
    );
    expect(forbidReschedule.status).toBe(403);

    // Admin zamyka zadanie płatności -> koszt, wycena i kontrahent aktualizują się
    const doneRes = await apiJson(
      srv.baseUrl,
      adminCookie,
      'PATCH',
      '/api/tasks/t-cost',
      { status: 'done' },
      1
    );
    expect(doneRes.status).toBe(200);
    expect(Array.isArray(doneRes.data.affectedProjects)).toBe(true);
    const projDone = doneRes.data.affectedProjects[0];
    expect(projDone.costs[0].isPaid).toBe(true);
    expect(projDone.costs[0].orderStatus).toBe('accepted');
    expect(projDone.costs[0].previousOrderStatus).toBe('in_progress');
    expect(projDone.quotations[0].isPaid).toBe(true);

    // Admin przesuwa termin zadania płatności transzy -> transza aktualizuje dueDate
    const reschRes = await apiJson(
      srv.baseUrl,
      adminCookie,
      'POST',
      '/api/tasks/t-tranche/reschedule',
      { startDate: seed.nextDueDate, dueDate: seed.nextDueDate },
      1
    );
    expect(reschRes.status).toBe(200);
    const projResch = reschRes.data.affectedProjects[0];
    expect(projResch.paymentTranches[0].dueDate).toBe(seed.nextDueDate);

    // Admin cofa status zadania płatności na to_do -> koszt, wycena i previousOrderStatus wracają
    const reopenRes = await apiJson(
      srv.baseUrl,
      adminCookie,
      'PATCH',
      '/api/tasks/t-cost',
      { status: 'to_do' },
      doneRes.data.task.revision
    );
    expect(reopenRes.status).toBe(200);
    const projReopen = reopenRes.data.affectedProjects[0];
    expect(projReopen.costs[0].isPaid).toBe(false);
    expect(projReopen.costs[0].orderStatus).toBe('in_progress');
    expect(projReopen.costs[0].previousOrderStatus).toBeUndefined();
    expect(projReopen.quotations[0].isPaid).toBe(false);
  });
});
