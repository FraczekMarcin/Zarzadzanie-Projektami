import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';
import nodemailer from 'nodemailer';
import { createApp, CreateAppOptions } from '../../server.js';
import type { Contractor, CostItem, Project, User } from '../types/index.js';
import { computeProjectFinance } from '../utils/finance.js';
import {
  CONTRACTOR_LIMITS,
  buildContractorDetailWithOrders,
  buildContractorOrdersFeed,
  buildContractorSummaryList,
  findContractorUsage,
  getContractorProjectCompanyIds,
  mergeContractorsInState,
  migrateContractorsOnStartup,
  parseContractorsCsv,
  sumProjectCostItems,
  syncContractorCopiesInState,
  validateContractorOrderPatch,
  validateContractorPayload,
} from '../utils/contractors.js';
import {
  buildContractorReminderDigests,
  renderContractorReminderEmail,
} from '../utils/contractorReminders.js';
import { validateAdminSettingsUpdate } from '../utils/settingsSchema.js';
import { addDaysIso, getTodayIso } from '../utils/today.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ADMIN_PASS = 'Księżyc-Wiosna-2026!';
const USER_PASS = 'Jesień-Kwiaty-2026!';

function extractSessionCookie(res: Response): string {
  const anyHeaders = res.headers as any;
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
  return '';
}

async function startTestServer(overrides: Partial<CreateAppOptions> = {}) {
  const dataDir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'zp-contractors-'));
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
    trashCleanupDisableTimers: true,
    remindersDisableTimers: true,
    weeklySummaryDisableTimers: true,
    tenderRemindersDisableTimers: true,
    contractorRemindersDisableTimers: true,
    trustedDevicesDisableTimers: true,
    ...overrides,
  });

  const httpServer = http.createServer(instance.app);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address();
  if (!addr || typeof addr === 'string') {
    await instance.close();
    throw new Error('Brak portu testowego');
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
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

async function setupAdmin(baseUrl: string, email = 'admin@pracownia.pl') {
  const res = await fetch(`${baseUrl}/api/auth/setup-admin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Administrator',
      email,
      password: ADMIN_PASS,
      department: 'Architektura',
    }),
  });
  expect(res.status).toBe(200);
  return { cookie: extractSessionCookie(res), data: await res.json() };
}

async function createAndLoginUser(
  baseUrl: string,
  adminCookie: string,
  email: string,
  role: 'project_manager' | 'developer' | 'viewer',
  name = `User ${role}`
): Promise<{ id: string; cookie: string }> {
  const createRes = await fetch(`${baseUrl}/api/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({
      name,
      email,
      password: USER_PASS,
      role,
      department: 'Branża',
    }),
  });
  expect(createRes.status).toBe(200);
  const created = await createRes.json();

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: USER_PASS }),
  });
  expect(loginRes.status).toBe(200);
  return { id: created.user.id, cookie: extractSessionCookie(loginRes) };
}

describe('Moduł Kontrahenci — logika domenowa, migracja i przypomnienia', () => {
  it('waliduje unikalność nazwy bez wielkości liter, limit 1000 oraz spójność sum kosztów z finance.ts', () => {
    const existing: Contractor[] = [
      {
        id: 'ctr-1',
        name: 'Geo-Pomiar Sp. z o.o.',
        categoryIds: ['geodeta'],
        isActive: true,
        reminders: { enabled: true, daysBefore: [3, 1, 0], includeOverdue: true },
      },
    ];

    const dupRes = validateContractorPayload(
      { name: '  geo-pomiar   sp. z o.o. ', categoryIds: ['geodeta'] },
      { mode: 'create', existingContractors: existing }
    );
    expect(dupRes.ok).toBe(false);
    if (!dupRes.ok) {
      expect(dupRes.status).toBe(409);
      expect(dupRes.field).toBe('name');
    }

    const tooMany = Array.from({ length: CONTRACTOR_LIMITS.maxContractors }, (_, idx) => ({
      ...existing[0],
      id: `ctr-${idx}`,
      name: `Kontrahent ${idx}`,
    }));
    const limitRes = validateContractorPayload(
      { name: 'Nowy Kontrahent' },
      { mode: 'create', existingContractors: tooMany }
    );
    expect(limitRes.ok).toBe(false);

    const costs: CostItem[] = [
      {
        id: 'c1',
        projectId: 'p1',
        title: 'Mapa do celów projektowych',
        category: 'podwykonawca',
        date: '2026-06-01',
        amountNet: 1234.56,
        amountGross: 1518.51,
        status: 'planned',
      },
      {
        id: 'c2',
        projectId: 'p1',
        title: 'Opinia geotechniczna',
        category: 'podwykonawca',
        date: '2026-06-02',
        amountNet: 765.44,
        amountGross: 941.49,
        status: 'incurred',
      },
    ];

    const costSums = sumProjectCostItems(costs);
    const finance = computeProjectFinance({ costs } as unknown as Project);
    expect(costSums.totalNet).toBe(finance.directCostsNet);
    expect(costSums.totalGross).toBe(finance.directCostsGross);
    expect(costSums.totalNet).toBe(2000);
    expect(costSums.totalGross).toBe(2460);
  });

  it('waliduje patch zamówienia (daty, statusy, zakaz pól finansowych) i automatycznie ustawia deliveredAt', () => {
    const baseCost: CostItem = {
      id: 'cost-1',
      projectId: 'p1',
      title: 'Badania gruntu',
      category: 'podwykonawca',
      date: '2026-05-01',
      amountNet: 5000,
      amountGross: 6150,
      status: 'planned',
    };
    const contractors: Contractor[] = [
      {
        id: 'ctr-geo',
        name: 'Geolog Ekspert',
        categoryIds: ['geolog'],
        isActive: true,
        reminders: { enabled: true, daysBefore: [3, 1, 0], includeOverdue: true },
      },
    ];

    const badDate = validateContractorOrderPatch(
      { deliveryDueDate: '2026-02-30' },
      { existingCost: baseCost, contractors }
    );
    expect(badDate.ok).toBe(false);

    const forbiddenField = validateContractorOrderPatch(
      { amountNet: 9999 },
      { existingCost: baseCost, contractors }
    );
    expect(forbiddenField.ok).toBe(false);

    const okDelivered = validateContractorOrderPatch(
      {
        contractorId: 'ctr-geo',
        orderStatus: 'delivered',
        orderedAt: '2026-05-10',
        deliveryDueDate: '2026-05-20',
      },
      { existingCost: baseCost, contractors, todayIso: '2026-05-19' }
    );
    expect(okDelivered.ok).toBe(true);
    if (okDelivered.ok) {
      expect(okDelivered.updatedCost.contractorId).toBe('ctr-geo');
      expect(okDelivered.updatedCost.contractorName).toBe('Geolog Ekspert');
      expect(okDelivered.updatedCost.deliveredAt).toBe('2026-05-19');
      expect(okDelivered.updatedCost.amountNet).toBe(5000);
    }
  });

  it('wykonuje idempotentną migrację startową z historycznych kosztów i wycen', () => {
    const state: any = {
      variables: {},
      projects: [
        {
          id: 'p1',
          key: '2026-A',
          name: 'Budowa A',
          costs: [
            {
              id: 'c1',
              title: 'Geodezja',
              category: 'podwykonawca',
              contractorName: 'Geo-Team S.C.',
              date: '2026-05-01',
              amountNet: 1000,
              amountGross: 1230,
              status: 'planned',
            },
          ],
          quotations: [
            {
              id: 'q1',
              type: 'koszt',
              title: 'Oferta geodezyjna',
              companyName: '  geo-team   s.c. ',
              totalNet: 900,
              totalGross: 1107,
            },
            {
              id: 'q2',
              type: 'przychód',
              title: 'Oferta własna',
              companyName: 'Zamawiający X',
              totalNet: 10000,
              totalGross: 12300,
            },
          ],
        },
      ],
      trash: [
        {
          id: 'tr1',
          type: 'project',
          payload: {
            project: {
              id: 'p2',
              costs: [
                {
                  id: 'c2',
                  title: 'Rzeczoznawca',
                  category: 'podwykonawca',
                  contractorName: 'Rzeczoznawca Jan',
                  date: '2026-04-01',
                  amountNet: 400,
                  amountGross: 492,
                  status: 'incurred',
                },
              ],
            },
          },
        },
      ],
    };

    const first = migrateContractorsOnStartup(state);
    expect(first.changed).toBe(true);
    expect(first.totalContractors).toBe(2);
    expect(first.linkedCosts).toBe(1);
    expect(first.linkedQuotations).toBe(1);
    expect(first.linkedTrash).toBe(1);
    expect(state.projects[0].costs[0].contractorId).toBeTruthy();
    expect(state.projects[0].quotations[0].contractorId).toBe(state.projects[0].costs[0].contractorId);
    expect(state.projects[0].quotations[1].contractorId).toBeUndefined();

    const second = migrateContractorsOnStartup(state);
    expect(second.changed).toBe(false);
    expect(second.totalContractors).toBe(2);
  });

  it('buduje i renderuje przypomnienia do kontrahentów (upcoming + overdue max 3 dni, zero kwot, XSS-safe)', () => {
    const now = Date.parse('2026-06-10T09:00:00.000Z'); // 11:00 Warsaw
    const users: User[] = [
      {
        id: 'u-owner',
        name: 'Anna Prowadząca',
        email: 'anna@pracownia.pl',
        role: 'project_manager',
        department: 'A',
        initials: 'AP',
      },
    ];
    const contractors: Contractor[] = [
      {
        id: 'ctr-1',
        name: 'Geodezja <Test>',
        contactPerson: 'Piotr "Geodeta"',
        email: 'biuro@geodezja.pl',
        categoryIds: ['geodeta'],
        isActive: true,
        reminders: { enabled: true, daysBefore: [3, 1, 0], includeOverdue: true },
      },
    ];
    const projects = [
      {
        id: 'p1',
        key: '2026-P1',
        name: 'Pełna nazwa inwestycji',
        shortName: 'Obwodnica Północna',
        ownerId: 'u-owner',
        memberIds: ['u-owner'],
        status: 'active',
        priority: 'medium',
        startDate: '2026-01-01',
        dueDate: '2026-12-31',
        durationDays: 365,
        progress: 20,
        color: '#000',
        costs: [
          {
            id: 'c-due-3',
            title: 'Pomiar sytuacyjny',
            category: 'podwykonawca',
            contractorId: 'ctr-1',
            orderStatus: 'ordered',
            deliveryDueDate: '2026-06-13', // +3 dni
            date: '2026-06-01',
            amountNet: 12345.67,
            amountGross: 15185.17,
            vatRate: 23,
            invoiceNumber: 'FV/999/SECRET',
            status: 'planned',
          },
          {
            id: 'c-overdue-2',
            title: 'Profil podłużny',
            category: 'podwykonawca',
            contractorId: 'ctr-1',
            orderStatus: 'in_progress',
            deliveryDueDate: '2026-06-08', // -2 dni
            date: '2026-06-01',
            amountNet: 4321,
            amountGross: 5314.83,
            status: 'planned',
          },
          {
            id: 'c-overdue-4',
            title: 'Zbyt stare zaległe',
            category: 'podwykonawca',
            contractorId: 'ctr-1',
            orderStatus: 'ordered',
            deliveryDueDate: '2026-06-06', // -4 dni -> pominięte (>3 dni po terminie)
            date: '2026-06-01',
            amountNet: 777,
            amountGross: 955.71,
            status: 'planned',
          },
          {
            id: 'c-delivered',
            title: 'Już dostarczone',
            category: 'podwykonawca',
            contractorId: 'ctr-1',
            orderStatus: 'delivered',
            deliveryDueDate: '2026-06-10',
            date: '2026-06-01',
            amountNet: 888,
            amountGross: 1092.24,
            status: 'planned',
          },
          {
            id: 'c-muted',
            title: 'Wyciszone',
            category: 'podwykonawca',
            contractorId: 'ctr-1',
            orderStatus: 'ordered',
            deliveryDueDate: '2026-06-10',
            remindersMuted: true,
            date: '2026-06-01',
            amountNet: 999,
            amountGross: 1228.77,
            status: 'planned',
          },
        ],
      },
    ] as unknown as Project[];

    const digests = buildContractorReminderDigests({
      contractors,
      projects,
      users,
      now,
      settings: { timezone: 'Europe/Warsaw' },
    });

    expect(digests).toHaveLength(1);
    expect(digests[0].items.map((i) => i.costId)).toEqual(['c-overdue-2', 'c-due-3']);
    expect(digests[0].ownerEmails).toEqual(['anna@pracownia.pl']);

    const mail = renderContractorReminderEmail(digests[0], 'https://pm.pracownia.pl');
    expect(mail.text).toContain('[2026-P1] Obwodnica Północna');
    expect(mail.text).toContain('Anna Prowadząca');
    expect(mail.text).toContain('anna@pracownia.pl');
    expect(mail.html).toContain('Geodezja &lt;Test&gt;');

    // W wiadomości nie mogą znaleźć się żadne kwoty ani numery faktur
    for (const forbidden of ['12345', '15185', '4321', '5314', 'FV/999/SECRET', 'PLN', 'zł']) {
      expect(mail.subject).not.toContain(forbidden);
      expect(mail.text).not.toContain(forbidden);
      expect(mail.html).not.toContain(forbidden);
    }

    const settingsOk = validateAdminSettingsUpdate(
      { contractorReminders: { ccOwner: true } },
      { idleMinutes: 120, maxHours: 12 }
    );
    expect(settingsOk.ok).toBe(true);
    expect(settingsOk.patch.contractorReminders?.ccOwner).toBe(true);
  });
});

describe('API Kontrahenci (/api/contractors, zamówienia, scalanie, kategorie i przypomnienia SMTP)', () => {
  const servers: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (servers.length > 0) {
      const s = servers.pop()!;
      await s.close();
    }
  });

  it('obsługuje pełny CRUD, blokadę delete 409, scalanie (koszty, wyceny, przetargi) oraz ochronę usunięcia kategorii', async () => {
    const srv = await startTestServer();
    servers.push(srv);
    const { cookie: adminCookie } = await setupAdmin(srv.baseUrl);

    // Utwórz firmę
    const compRes = await fetch(`${srv.baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Pracownia Główna', letter: 'A', vatPayer: true }),
    });
    expect(compRes.status).toBe(201);
    const { company } = await compRes.json();

    // Utwórz 2 kontrahentów
    const c1Res = await fetch(`${srv.baseUrl}/api/contractors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Biuro Geodezyjne Alfa',
        categoryIds: ['geodeta'],
        email: 'alfa@geodeta.pl',
      }),
    });
    expect(c1Res.status).toBe(201);
    const { contractor: c1 } = await c1Res.json();

    const c2Res = await fetch(`${srv.baseUrl}/api/contractors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Biuro Geodezyjne Alfa-Duplikat',
        categoryIds: ['geolog'],
        phone: '+48 500 600 700',
      }),
    });
    expect(c2Res.status).toBe(201);
    const { contractor: c2 } = await c2Res.json();

    // Próba usunięcia kategorii systemowej 'inne' lub używanej 'geodeta' -> 409
    const delCatRes = await fetch(`${srv.baseUrl}/api/admin/variables`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        contractorCategories: [
          { id: 'geolog', label: 'Geolog' },
          { id: 'inne', label: 'Inne', isSystem: true },
        ],
      }),
    });
    expect(delCatRes.status).toBe(409);

    // Projekt z kosztem dla c2 oraz wyceną kosztową dla c2
    const projRes = await fetch(`${srv.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Inwestycja Testowa',
        companyId: company.id,
        costs: [
          {
            id: 'cost-a',
            title: 'Odwierty',
            category: 'podwykonawca',
            contractorId: c2.id,
            orderStatus: 'ordered',
            deliveryDueDate: '2026-07-01',
            date: '2026-06-01',
            amountNet: 2000,
            amountGross: 2460,
            vatRate: 23,
            status: 'planned',
          },
        ],
        quotations: [
          {
            id: 'q-a',
            type: 'koszt',
            title: 'Wycena badań',
            status: 'sent',
            quantity: 1,
            unitPriceNet: 1800,
            vatRate: 23,
            contractorId: c2.id,
            totalNet: 1800,
            totalGross: 2214,
          },
        ],
      }),
    });
    expect(projRes.status).toBe(201);
    const { project } = await projRes.json();
    expect(project.costs[0].contractorName).toBe('Biuro Geodezyjne Alfa-Duplikat');
    expect(project.quotations[0].companyName).toBe('Biuro Geodezyjne Alfa-Duplikat');

    // Przetarg ze składową przypisaną do c2
    const tenderRes = await fetch(`${srv.baseUrl}/api/tenders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Przetarg z podwykonawcą',
        contractingAuthority: 'Gmina Testowa',
        resolutionDate: '2026-07-15',
        status: 'announced',
        bidders: [
          {
            id: 'b-our',
            name: 'Nasza Firma',
            isOurs: true,
            companyId: company.id,
            price: 10000,
            components: [
              {
                id: 'comp-1',
                name: 'Geologia',
                amount: 10000,
                kind: 'subcontract',
                contractorId: c2.id,
              },
            ],
          },
        ],
      }),
    });
    expect(tenderRes.status).toBe(201);
    const { tender } = await tenderRes.json();

    // DELETE używanego kontrahenta -> 409
    const delBusy = await fetch(`${srv.baseUrl}/api/contractors/${c2.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(delBusy.status).toBe(409);
    const delBusyData = await delBusy.json();
    expect(delBusyData.usage.totalCount).toBe(3);

    // PATCH kontrahenta synchronizuje nazwę w projektach
    const renameRes = await fetch(`${srv.baseUrl}/api/contractors/${c2.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Biuro Alfa-Beta' }),
    });
    expect(renameRes.status).toBe(200);
    const renameData = await renameRes.json();
    expect(renameData.syncStats.costsUpdated).toBe(1);
    expect(renameData.syncStats.quotationsUpdated).toBe(1);

    // Scal c2 -> c1
    const mergeRes = await fetch(`${srv.baseUrl}/api/contractors/merge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ sourceId: c2.id, targetId: c1.id }),
    });
    expect(mergeRes.status).toBe(200);
    const mergeData = await mergeRes.json();
    expect(mergeData.merged.costsMoved).toBe(1);
    expect(mergeData.merged.quotationsMoved).toBe(1);
    expect(mergeData.merged.tendersMoved).toBe(1);
    expect(mergeData.target.categoryIds.sort()).toEqual(['geodeta', 'geolog']);
    expect(mergeData.target.phone).toBe('+48 500 600 700');

    // Sprawdź czy przetarg wskazuje teraz na c1
    const checkTender = await fetch(`${srv.baseUrl}/api/tenders/${tender.id}`, {
      headers: { Cookie: adminCookie },
    });
    const checkTenderData = await checkTender.json();
    expect(checkTenderData.tender.bidders[0].components[0].contractorId).toBe(c1.id);

    // PATCH zamówienia przez dedykowany endpoint (If-Match + auto deliveredAt)
    const detailBefore = await fetch(`${srv.baseUrl}/api/contractors/${c1.id}`, {
      headers: { Cookie: adminCookie },
    });
    expect(detailBefore.status).toBe(200);
    const detailBeforeData = await detailBefore.json();
    expect(detailBeforeData.orders).toHaveLength(1);
    const rev = detailBeforeData.orders[0].projectRevision;

    const stalePatch = await fetch(
      `${srv.baseUrl}/api/contractors/orders/${project.id}/cost-a`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': '"999"',
          Cookie: adminCookie,
        },
        body: JSON.stringify({ orderStatus: 'delivered' }),
      }
    );
    expect(stalePatch.status).toBe(409);
    const staleData = await stalePatch.json();
    expect(staleData.projectRevision).toBe(rev);
    expect(staleData.currentValues).toEqual({ orderStatus: 'ordered' });
    expect(staleData.currentOrder.id).toBe('cost-a');
    expect(staleData.currentOrder.costId).toBe('cost-a');
    expect(staleData.currentOrder.projectId).toBe(project.id);
    expect(staleData.currentOrder.projectRevision).toBe(rev);

    const okOrderPatch = await fetch(
      `${srv.baseUrl}/api/contractors/orders/${project.id}/cost-a`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': `"${rev}"`,
          Cookie: adminCookie,
        },
        body: JSON.stringify({ orderStatus: 'delivered', remindersMuted: true }),
      }
    );
    expect(okOrderPatch.status).toBe(200);
    const okOrderData = await okOrderPatch.json();
    expect(okOrderData.projectRevision).toBe(rev + 1);
    expect(okOrderData.order.projectId).toBe(project.id);
    expect(okOrderData.order.costId).toBe('cost-a');
    expect(okOrderData.order.projectRevision).toBe(rev + 1);
    expect(okOrderData.order.orderStatus).toBe('delivered');
    expect(okOrderData.order.deliveredAt).toBe(getTodayIso());
    expect(okOrderData.order.remindersMuted).toBe(true);

    // Kolejna natychmiastowa edycja z zwróconym projectRevision kończy się 200
    const nextOrderPatch = await fetch(
      `${srv.baseUrl}/api/contractors/orders/${project.id}/cost-a`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': `"${okOrderData.projectRevision}"`,
          Cookie: adminCookie,
        },
        body: JSON.stringify({ orderStatus: 'accepted' }),
      }
    );
    expect(nextOrderPatch.status).toBe(200);
    const nextOrderData = await nextOrderPatch.json();
    expect(nextOrderData.projectRevision).toBe(rev + 2);
    expect(nextOrderData.order.orderStatus).toBe('accepted');
  });

  it('egzekwuje RBAC, maskowanie kwot przy braku finance.view oraz wysyła przypomnienia z ccOwner i bez kwot', async () => {
    const sentMails: any[] = [];
    vi.spyOn(nodemailer, 'createTransport').mockReturnValue({
      sendMail: async (mail: any) => {
        sentMails.push(mail);
        return { messageId: 'mock-id' };
      },
    } as any);

    const srv = await startTestServer();
    servers.push(srv);
    const { cookie: adminCookie, data: adminData } = await setupAdmin(srv.baseUrl, 'boss@pracownia.pl');

    // Skonfiguruj SMTP i ccOwner=true
    const smtpRes = await fetch(`${srv.baseUrl}/api/admin/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        currentPassword: ADMIN_PASS,
        smtp: {
          host: 'smtp.example.com',
          port: 587,
          encryption: 'starttls',
          fromAddress: 'noreply@pracownia.pl',
        },
        contractorReminders: {
          ccOwner: true,
        },
      }),
    });
    expect(smtpRes.status).toBe(200);

    // Utwórz 2 firmy i 2 użytkowników:
    // uTech ma contractors.view i contractors.edit przez companyIds (tylko Firma A) + projects.view, BEZ finance.view
    const compARes = await fetch(`${srv.baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Firma A', letter: 'A', vatPayer: true }),
    });
    expect(compARes.status).toBe(201);
    const { company: compA } = await compARes.json();

    const compBRes = await fetch(`${srv.baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Firma B', letter: 'B', vatPayer: true }),
    });
    expect(compBRes.status).toBe(201);
    const { company: compB } = await compBRes.json();

    const uTech = await createAndLoginUser(
      srv.baseUrl,
      adminCookie,
      'tech@pracownia.pl',
      'viewer',
      'Koordynator Tech'
    );

    // Nadaj uTech członkostwo w Firmie A + uprawnienia contractors.view/edit dla członków firm
    const permRes = await fetch(`${srv.baseUrl}/api/admin/permissions`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        currentPassword: ADMIN_PASS,
        companyMemberPermissions: ['projects.view', 'contractors.view', 'contractors.edit'],
      }),
    });
    expect(permRes.status).toBe(200);

    const assignRes = await fetch(`${srv.baseUrl}/api/admin/users/${uTech.id}/access`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        companyIds: [compA.id],
      }),
    });
    expect(assignRes.status).toBe(200);

    // Kontrahent A (powiązany z Firmą A) i Kontrahent B (powiązany z Firmą B)
    const ctrARes = await fetch(`${srv.baseUrl}/api/contractors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Podwykonawca Firmy A',
        email: 'poda@example.com',
        categoryIds: ['geodeta'],
      }),
    });
    const { contractor: ctrA } = await ctrARes.json();

    const ctrBRes = await fetch(`${srv.baseUrl}/api/contractors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Podwykonawca Firmy B',
        email: 'podb@example.com',
        categoryIds: ['geolog'],
        reminders: { enabled: false, daysBefore: [3, 1, 0], includeOverdue: true },
      }),
    });
    const { contractor: ctrB } = await ctrBRes.json();

    const uViewer = await createAndLoginUser(
      srv.baseUrl,
      adminCookie,
      'plainviewer@pracownia.pl',
      'viewer',
      'Zwykły Viewer'
    );

    const dueTomorrow = addDaysIso(getTodayIso(), 1);
    const pARes = await fetch(`${srv.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Firmy A',
        shortName: 'Inwestycja A',
        companyId: compA.id,
        ownerId: adminData.user.id,
        memberIds: [adminData.user.id, uTech.id],
        costs: [
          {
            id: 'cost-a-1',
            title: 'Mapa sytuacyjna',
            category: 'podwykonawca',
            contractorId: ctrA.id,
            orderStatus: 'in_progress',
            deliveryDueDate: dueTomorrow,
            date: getTodayIso(),
            amountNet: 4500,
            amountGross: 5535,
            vatRate: 23,
            status: 'planned',
          },
        ],
      }),
    });
    expect(pARes.status).toBe(201);

    const pBRes = await fetch(`${srv.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Firmy B',
        companyId: compB.id,
        costs: [
          {
            id: 'cost-b-1',
            title: 'Badania B',
            category: 'podwykonawca',
            contractorId: ctrB.id,
            orderStatus: 'ordered',
            deliveryDueDate: dueTomorrow,
            date: getTodayIso(),
            amountNet: 3000,
            amountGross: 3690,
            status: 'planned',
          },
        ],
      }),
    });
    expect(pBRes.status).toBe(201);

    // uTech widzi tylko Kontrahenta A (Firma B -> 403), bez kwot (null)
    const techListRes = await fetch(`${srv.baseUrl}/api/contractors`, {
      headers: { Cookie: uTech.cookie },
    });
    expect(techListRes.status).toBe(200);
    const techList = await techListRes.json();
    expect(techList.contractors.map((c: any) => c.id)).toEqual([ctrA.id]);
    expect(techList.contractors[0].ordersCount).toBe(1);
    expect(techList.contractors[0].totalNet).toBeNull();
    expect(techList.contractors[0].totalGross).toBeNull();

    const techForbiddenB = await fetch(`${srv.baseUrl}/api/contractors/${ctrB.id}`, {
      headers: { Cookie: uTech.cookie },
    });
    expect(techForbiddenB.status).toBe(403);

    const techDetailA = await fetch(`${srv.baseUrl}/api/contractors/${ctrA.id}`, {
      headers: { Cookie: uTech.cookie },
    });
    expect(techDetailA.status).toBe(200);
    const techDetailAData = await techDetailA.json();
    expect(techDetailAData.summary.hasFinancialAccess).toBe(false);
    expect(techDetailAData.summary.totalNet).toBeNull();
    expect(techDetailAData.orders[0].amountNet).toBeUndefined();
    expect(techDetailAData.orders[0].amountGross).toBeUndefined();

    // uTech może zaktualizować status zamówienia bez finance.edit (bo ma contractors.edit w Firmie A)
    // Odpowiedź 409 ani 200 nie może ujawniać pól finansowych użytkownikowi bez finance.view
    const projAId = techDetailAData.orders[0].projectId;
    const techConflict = await fetch(
      `${srv.baseUrl}/api/contractors/orders/${projAId}/cost-a-1`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': '999',
          Cookie: uTech.cookie,
        },
        body: JSON.stringify({ orderStatus: 'ordered' }),
      }
    );
    expect(techConflict.status).toBe(409);
    const techConflictData = await techConflict.json();
    expect(typeof techConflictData.projectRevision).toBe('number');
    expect(techConflictData.currentValues).toHaveProperty('orderStatus');
    expect(techConflictData.currentOrder.amountNet).toBeUndefined();
    expect(techConflictData.currentOrder.amountGross).toBeUndefined();
    expect(techConflictData.currentOrder.vatRate).toBeUndefined();
    expect(techConflictData.currentOrder.invoiceNumber).toBeUndefined();

    const techOrderPatch = await fetch(
      `${srv.baseUrl}/api/contractors/orders/${projAId}/cost-a-1`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': String(techConflictData.projectRevision),
          Cookie: uTech.cookie,
        },
        body: JSON.stringify({ orderStatus: 'ordered' }),
      }
    );
    expect(techOrderPatch.status).toBe(200);
    const techOrderData = await techOrderPatch.json();
    expect(techOrderData.order.amountNet).toBeUndefined();
    expect(techOrderData.order.amountGross).toBeUndefined();
    expect(techOrderData.order.vatRate).toBeUndefined();
    expect(techOrderData.order.invoiceNumber).toBeUndefined();

    // Zwykły viewer bez contractors.edit nie ma dostępu do przypomnień -> 403
    const viewerForbidden = await fetch(`${srv.baseUrl}/api/contractor-reminders/run-now`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: uViewer.cookie },
      body: JSON.stringify({ force: false }),
    });
    expect(viewerForbidden.status).toBe(403);

    // Ręczne uruchomienie przypomnień (uTech ma contractors.edit, więc może!)
    const runRes = await fetch(`${srv.baseUrl}/api/contractor-reminders/run-now`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: uTech.cookie },
      body: JSON.stringify({ force: false }),
    });
    expect(runRes.status).toBe(200);
    const runData = await runRes.json();
    expect(runData.sentCount).toBe(1);
  });

  it('wysyła maile przypomnień z ccOwner=true i replyTo oraz wykonuje deduplikację', async () => {
    const sentMails: any[] = [];
    vi.spyOn(nodemailer, 'createTransport').mockReturnValue({
      sendMail: async (mail: any) => {
        sentMails.push(mail);
        return { messageId: 'mock-id' };
      },
    } as any);

    const srv = await startTestServer();
    servers.push(srv);
    const { cookie: adminCookie, data: adminData } = await setupAdmin(srv.baseUrl, 'owner@pracownia.pl');

    await fetch(`${srv.baseUrl}/api/admin/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        currentPassword: ADMIN_PASS,
        smtp: {
          host: 'smtp.example.com',
          port: 587,
          encryption: 'starttls',
          fromAddress: 'noreply@pracownia.pl',
        },
        contractorReminders: {
          ccOwner: true,
        },
      }),
    });

    const compRes = await fetch(`${srv.baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Pracownia', letter: 'P', vatPayer: true }),
    });
    expect(compRes.status).toBe(201);
    const { company } = await compRes.json();

    const ctrRes = await fetch(`${srv.baseUrl}/api/contractors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Geolog Sp. z o.o.',
        email: 'geolog@example.com',
        categoryIds: ['geolog'],
      }),
    });
    const { contractor } = await ctrRes.json();

    await fetch(`${srv.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Budowa Szkoły',
        shortName: 'Szkoła',
        companyId: company.id,
        ownerId: adminData.user.id,
        costs: [
          {
            id: 'cost-rem-1',
            title: 'Dokumentacja geologiczna',
            category: 'podwykonawca',
            contractorId: contractor.id,
            orderStatus: 'ordered',
            deliveryDueDate: getTodayIso(), // termin dziś (0)
            date: getTodayIso(),
            amountNet: 8888,
            amountGross: 10932.24,
            status: 'planned',
          },
        ],
      }),
    });

    const firstRun = await fetch(`${srv.baseUrl}/api/admin/contractor-reminders/run-now`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ force: false }),
    });
    expect(firstRun.status).toBe(200);
    const firstJson = await firstRun.json();
    expect(firstJson.sentCount).toBe(1);
    expect(sentMails).toHaveLength(1);
    expect(sentMails[0].to).toBe('geolog@example.com');
    expect(sentMails[0].cc).toBe('owner@pracownia.pl');
    expect(sentMails[0].replyTo).toBe('owner@pracownia.pl');
    expect(sentMails[0].text).not.toContain('8888');
    expect(sentMails[0].text).not.toContain('10932');

    // Drugi przebieg tego samego dnia -> pominięty przez deduplikację
    const secondRun = await fetch(`${srv.baseUrl}/api/contractor-reminders/run-now`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ force: false }),
    });
    expect(secondRun.status).toBe(200);
    const secondJson = await secondRun.json();
    expect(secondJson.sentCount).toBe(0);
    expect(sentMails).toHaveLength(1);

    // Status endpoint
    const statusRes = await fetch(`${srv.baseUrl}/api/contractor-reminders/status`, {
      headers: { Cookie: adminCookie },
    });
    expect(statusRes.status).toBe(200);
    const statusJson = await statusRes.json();
    expect(statusJson.ccOwner).toBe(true);
    expect(statusJson.smtpConfigured).toBe(true);
  });

  it('wylicza metryki summary, feed zamówień Wg terminów i parsuje CSV kontrahentów', () => {
    const todayIso = '2026-06-10';
    const adminUser = {
      id: 'u-adm',
      name: 'Admin',
      email: 'adm@pracownia.pl',
      role: 'admin',
      department: 'A',
      initials: 'AD',
    } as User;
    const noFinanceUser = {
      id: 'u-nf',
      name: 'Tech',
      email: 'nf@pracownia.pl',
      role: 'viewer',
      department: 'B',
      initials: 'NF',
      companyIds: ['comp-1'],
    } as User;

    const contractors: Contractor[] = [
      {
        id: 'ctr-1',
        name: 'Geo-Mapa',
        categoryIds: ['geodeta'],
        isActive: true,
        reminders: { enabled: true, daysBefore: [3, 1, 0], includeOverdue: true },
      },
      {
        id: 'ctr-2',
        name: 'Hydro-Geolog',
        categoryIds: ['geolog'],
        isActive: true,
        reminders: { enabled: true, daysBefore: [3, 1, 0], includeOverdue: true },
      },
    ];

    const projects: Project[] = [
      {
        id: 'p-1',
        key: '2026-1',
        name: 'Obwodnica',
        shortName: 'Obw',
        companyId: 'comp-1',
        status: 'active',
        priority: 'medium',
        startDate: '2026-06-01',
        dueDate: '2026-12-31',
        durationDays: 200,
        progress: 10,
        color: '#000',
        costs: [
          {
            id: 'c-over',
            projectId: 'p-1',
            title: 'Pomiar zaległy',
            category: 'podwykonawca',
            contractorId: 'ctr-1',
            orderStatus: 'ordered',
            deliveryDueDate: '2026-06-08',
            date: '2026-06-01',
            amountNet: 1000,
            amountGross: 1230,
            status: 'planned',
          },
          {
            id: 'c-week',
            projectId: 'p-1',
            title: 'Profil w tym tygodniu',
            category: 'podwykonawca',
            contractorId: 'ctr-1',
            orderStatus: 'in_progress',
            deliveryDueDate: '2026-06-14',
            date: '2026-06-01',
            amountNet: 2000,
            amountGross: 2460,
            status: 'planned',
          },
          {
            id: 'c-done',
            projectId: 'p-1',
            title: 'Odebrana mapa',
            category: 'podwykonawca',
            contractorId: 'ctr-1',
            orderStatus: 'accepted',
            deliveryDueDate: '2026-06-05',
            date: '2026-06-01',
            amountNet: 500,
            amountGross: 615,
            status: 'paid',
          },
          {
            id: 'c-later',
            projectId: 'p-1',
            title: 'Odwierty dalsze',
            category: 'podwykonawca',
            contractorId: 'ctr-2',
            orderStatus: 'planned',
            deliveryDueDate: '2026-06-25',
            date: '2026-06-01',
            amountNet: 3000,
            amountGross: 3690,
            status: 'planned',
          },
        ],
      } as Project,
    ];

    const permConfig = {
      rolePermissions: {},
      permissionGroups: [],
      companyMemberPermissions: ['projects.view', 'contractors.view'],
    } as any;

    const summaryAdmin = buildContractorSummaryList({ contractors, projects }, adminUser, undefined, todayIso);
    const s1 = summaryAdmin.find((c) => c.id === 'ctr-1')!;
    expect(s1.ordersCount).toBe(3);
    expect(s1.openOrdersCount).toBe(2);
    expect(s1.overdueOrdersCount).toBe(1);
    expect(s1.dueThisWeekOrdersCount).toBe(1);
    expect(s1.nearestDeliveryDueDate).toBe('2026-06-08');
    expect(s1.hasOverdueOrders).toBe(true);
    expect(s1.totalNet).toBe(3500);
    expect(s1.totalGross).toBe(4305);

    const summaryNoFin = buildContractorSummaryList({ contractors, projects }, noFinanceUser, permConfig, todayIso);
    expect(summaryNoFin[0].totalNet).toBeNull();
    expect(summaryNoFin[0].totalGross).toBeNull();

    const feedAdmin = buildContractorOrdersFeed({ contractors, projects }, adminUser, undefined, todayIso);
    expect(feedAdmin.summary).toEqual({
      openOrdersCount: 3,
      overdueOrdersCount: 1,
      dueThisWeekOrdersCount: 1,
    });
    expect(feedAdmin.orders.map((o) => o.costId)).toEqual(['c-done', 'c-over', 'c-week', 'c-later']);

    const feedNoFin = buildContractorOrdersFeed({ contractors, projects }, noFinanceUser, permConfig, todayIso);
    expect(feedNoFin.orders.every((o) => o.amountNet === undefined && o.amountGross === undefined)).toBe(true);

    const csvParsed = parseContractorsCsv(
      [
        'nazwa;kategorie;email;nip',
        'Nowy Rzeczoznawca;Rzeczoznawca;biuro@rzecz.pl;123-456-78-90',
        'Geo-Mapa;Geodeta;dup@geo.pl;',
        'Błędna Kategoria;Kosmonauta;x@y.pl;',
      ].join('\n'),
      contractors
    );
    expect(csvParsed.delimiter).toBe(';');
    expect(csvParsed.validPayloads).toHaveLength(1);
    expect(csvParsed.validPayloads[0].categoryIds).toEqual(['rzeczoznawca']);
    expect(csvParsed.errors).toHaveLength(2);
  });

  it('obsługuje GET /api/contractors/orders, POST /api/contractors/import oraz reminder-preview / remind-now z historią', async () => {
    const sentMails: any[] = [];
    vi.spyOn(nodemailer, 'createTransport').mockReturnValue({
      sendMail: async (mail: any) => {
        sentMails.push(mail);
        return { messageId: 'manual-mock-id' };
      },
    } as any);

    const srv = await startTestServer();
    servers.push(srv);
    const { cookie: adminCookie } = await setupAdmin(srv.baseUrl, 'biuro@pracownia.pl');

    await fetch(`${srv.baseUrl}/api/admin/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        currentPassword: ADMIN_PASS,
        smtp: {
          host: 'smtp.example.com',
          port: 587,
          encryption: 'starttls',
          fromAddress: 'noreply@pracownia.pl',
        },
      }),
    });

    // Dry-run import CSV
    const csvText = [
      'nazwa;kategorie;email',
      'Importowany Geodeta;Geodeta;imp-geo@example.com',
      'Zły Mail;Geolog;nie-email',
    ].join('\n');

    const dryRes = await fetch(`${srv.baseUrl}/api/contractors/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ csvText, dryRun: true }),
    });
    expect(dryRes.status).toBe(200);
    const dryJson = await dryRes.json();
    expect(dryJson.validCount).toBe(1);
    expect(dryJson.errorCount).toBe(1);

    // Commit import CSV
    const commitRes = await fetch(`${srv.baseUrl}/api/contractors/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ csvText, dryRun: false }),
    });
    expect(commitRes.status).toBe(201);
    const commitJson = await commitRes.json();
    expect(commitJson.importedCount).toBe(1);
    const ctrId = commitJson.contractors[0].id;

    // Projekt i zamówienie dla zaimportowanego kontrahenta
    const compRes = await fetch(`${srv.baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Biuro Testowe', letter: 'T', vatPayer: true }),
    });
    const { company } = await compRes.json();

    await fetch(`${srv.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Importowany',
        companyId: company.id,
        costs: [
          {
            id: 'cost-imp-1',
            title: 'Inwentaryzacja',
            category: 'podwykonawca',
            contractorId: ctrId,
            orderStatus: 'ordered',
            deliveryDueDate: addDaysIso(getTodayIso(), 2),
            date: getTodayIso(),
            amountNet: 7777,
            amountGross: 9565.71,
            status: 'planned',
          },
        ],
      }),
    });

    // Feed /api/contractors/orders
    const ordersRes = await fetch(`${srv.baseUrl}/api/contractors/orders`, {
      headers: { Cookie: adminCookie },
    });
    expect(ordersRes.status).toBe(200);
    const ordersJson = await ordersRes.json();
    expect(ordersJson.orders).toHaveLength(1);
    expect(ordersJson.orders[0].contractorId).toBe(ctrId);

    // Podgląd ręcznego przypomnienia bez kwot
    const previewRes = await fetch(`${srv.baseUrl}/api/contractors/${ctrId}/reminder-preview`, {
      headers: { Cookie: adminCookie },
    });
    expect(previewRes.status).toBe(200);
    const previewJson = await previewRes.json();
    expect(previewJson.preview.to).toBe('imp-geo@example.com');
    expect(previewJson.preview.text).toContain('Inwentaryzacja');
    expect(previewJson.preview.text).not.toContain('7777');
    expect(previewJson.preview.text).not.toContain('9565');

    // Wysłanie ręcznego przypomnienia i zapis historii sentReminders
    const sendRes = await fetch(`${srv.baseUrl}/api/contractors/${ctrId}/remind-now`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    expect(sendRes.status).toBe(200);
    const sendJson = await sendRes.json();
    expect(sendJson.sent).toBe(true);
    expect(sendJson.sentReminders.length).toBeGreaterThanOrEqual(1);
    expect(sentMails).toHaveLength(1);
    expect(sentMails[0].text).not.toContain('7777');

    const detailAfter = await fetch(`${srv.baseUrl}/api/contractors/${ctrId}`, {
      headers: { Cookie: adminCookie },
    });
    const detailAfterJson = await detailAfter.json();
    expect(detailAfterJson.sentReminders.length).toBeGreaterThanOrEqual(1);
    expect(detailAfterJson.sentReminders[0].kind).toBe('upcoming');
    expect(detailAfterJson.sentReminders[0].recipientEmail).toBe('imp-geo@example.com');
  });
});

describe('Zadanie P104 – widoczność ofert przetargowych w Kontrahentach i kontrola dostępu tenders.view', () => {
  const servers: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await s.close().catch(() => {});
    }
  });

  it('findContractorUsage i getContractorProjectCompanyIds uwzględniają scopeQuotes bez podwójnego liczenia oraz merge/sync', () => {
    const contractor: Contractor = {
      id: 'ctr-1',
      name: 'Stara Nazwa Sp. z o.o.',
      categoryIds: ['inne'],
      isActive: true,
      reminders: { enabled: true, daysBefore: [3, 1, 0], includeOverdue: true },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const target: Contractor = {
      ...contractor,
      id: 'ctr-2',
      name: 'Docelowa Sp. z o.o.',
    };

    const tenderBoth: any = {
      id: 't-both',
      name: 'Przetarg A',
      status: 'announced',
      resolutionDate: '2026-12-20',
      priceBasis: 'net',
      bidders: [
        {
          id: 'our',
          name: 'Nasza',
          isOurs: true,
          companyId: 'comp-a',
          price: 100_000,
          components: [
            {
              id: 'c-1',
              name: 'Sanitarna',
              amount: 40_000,
              kind: 'subcontract',
              contractorId: 'ctr-1',
              contractorName: 'Stara Nazwa Sp. z o.o.',
              sourceScopeQuoteId: 'sq-1',
              sourceOfferId: 'of-1',
            },
          ],
        },
      ],
      scopeQuotes: [
        {
          id: 'sq-1',
          name: 'Sanitarna',
          proposedPrice: 40_000,
          selectedOfferId: 'of-1',
          offers: [{ id: 'of-1', contractorId: 'ctr-1', contractorName: 'Stara Nazwa Sp. z o.o.', amount: 25_000 }],
        },
      ],
    };

    const tenderScopeOnly: any = {
      id: 't-scope-only',
      name: 'Przetarg B',
      status: 'resolved',
      resolutionDate: '2026-12-10',
      priceBasis: 'net',
      winnerBidderId: 'our-b',
      bidders: [{ id: 'our-b', name: 'Nasza B', isOurs: true, companyId: 'comp-b', price: 80_000 }],
      scopeQuotes: [
        {
          id: 'sq-b',
          name: 'Geologia',
          proposedPrice: 20_000,
          selectedOfferId: 'of-b1',
          offers: [{ id: 'of-b1', contractorId: 'ctr-1', contractorName: 'Stara Nazwa Sp. z o.o.', amount: 14_000 }],
        },
      ],
    };

    const appState = {
      contractors: [contractor, target],
      projects: [],
      trash: [],
      tenders: [tenderBoth, tenderScopeOnly],
    };

    const usage = findContractorUsage(appState, 'ctr-1');
    expect(usage.tendersCount).toBe(2);
    expect(usage.totalCount).toBe(2);
    expect(usage.tenders.map((t) => t.id).sort()).toEqual(['t-both', 't-scope-only']);

    expect(getContractorProjectCompanyIds(appState, 'ctr-1').sort()).toEqual(['comp-a', 'comp-b']);

    // Deduplikacja w buildContractorDetailWithOrders i respektowanie tenders.view
    const adminUser = { id: 'u-adm', role: 'admin' } as User;
    const noTenderUser: User = {
      id: 'u-no-t',
      name: 'Bez Przetargów',
      email: 'no@pracownia.pl',
      department: 'Branża',
      initials: 'BP',
      role: 'viewer',
      permissionGrants: ['contractors.view'],
      companyIds: [],
    };

    const adminDetail = buildContractorDetailWithOrders(appState, contractor, adminUser);
    expect(adminDetail.tenderOffersCount).toBe(2);
    expect(adminDetail.summary.tenderOffersCount).toBe(2);
    expect(adminDetail.tenderOffers).toHaveLength(2);
    expect(adminDetail.tenderOffers.find((o) => o.tenderId === 't-both')).toMatchObject({
      source: 'scopeQuote',
      amount: 25_000,
      wonByUs: false,
    });
    expect(adminDetail.tenderOffers.find((o) => o.tenderId === 't-scope-only')).toMatchObject({
      source: 'scopeQuote',
      amount: 14_000,
      wonByUs: true,
    });

    const restrictedDetail = buildContractorDetailWithOrders(appState, contractor, noTenderUser);
    expect(restrictedDetail.tenderOffersCount).toBe(2);
    expect(restrictedDetail.summary.tenderOffersCount).toBe(2);
    expect(restrictedDetail.tenderOffers).toEqual([]);

    // Sync i merge aktualizują oferty scopeQuotes
    const renamed = { ...contractor, name: 'Po Zmianie' };
    const syncRes = syncContractorCopiesInState(appState, renamed);
    expect(syncRes.tendersUpdated).toBe(2);
    expect(tenderScopeOnly.scopeQuotes[0].offers[0].contractorName).toBe('Po Zmianie');

    const mergeRes = mergeContractorsInState(appState, 'ctr-1', 'ctr-2');
    expect(mergeRes.ok).toBe(true);
    if (mergeRes.ok) {
      expect(mergeRes.tendersMoved).toBe(2);
    }
    expect(tenderScopeOnly.scopeQuotes[0].offers[0].contractorId).toBe('ctr-2');
    expect(tenderScopeOnly.scopeQuotes[0].offers[0].contractorName).toBe('Docelowa Sp. z o.o.');
  });

  it('API: DELETE 409 dla wybranej oferty scopeQuotes, GET /api/contractors/:id z RBAC tenders.view i brak wycieku w przypomnieniach', async () => {
    const srv = await startTestServer();
    servers.push(srv);
    const { cookie: adminCookie } = await setupAdmin(srv.baseUrl);

    const compARes = await fetch(`${srv.baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Firma A', letter: 'A', vatPayer: true }),
    });
    const compAId = (await compARes.json()).company.id;

    const compBRes = await fetch(`${srv.baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Firma B', letter: 'B', vatPayer: true }),
    });
    const compBId = (await compBRes.json()).company.id;

    const ctrRes = await fetch(`${srv.baseUrl}/api/contractors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Branżysta P104', categoryIds: ['inne'], email: 'br@example.com' }),
    });
    const ctrId = (await ctrRes.json()).contractor.id;

    // Przetarg 1 w Firmie A (tylko scopeQuotes, bez składowej z contractorId)
    await fetch(`${srv.baseUrl}/api/tenders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Przetarg Tajny A',
        contractingAuthority: 'Gmina A',
        resolutionDate: '2026-12-20',
        status: 'resolved',
        winnerBidderId: 'our-a',
        bidders: [{ id: 'our-a', name: 'Nasza A', isOurs: true, companyId: compAId, price: 100_000 }],
        scopeQuotes: [
          {
            id: 'sq-a',
            name: 'Elektryka A',
            proposedPrice: 30_000,
            selectedOfferId: 'of-a1',
            offers: [{ id: 'of-a1', contractorId: ctrId, amount: 17_500 }],
          },
        ],
      }),
    });

    // Przetarg 2 w Firmie B (tylko scopeQuotes)
    await fetch(`${srv.baseUrl}/api/tenders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Przetarg Tajny B',
        contractingAuthority: 'Gmina B',
        resolutionDate: '2026-12-25',
        bidders: [{ id: 'our-b', name: 'Nasza B', isOurs: true, companyId: compBId, price: 90_000 }],
        scopeQuotes: [
          {
            id: 'sq-b',
            name: 'Sanitarna B',
            proposedPrice: 25_000,
            selectedOfferId: 'of-b1',
            offers: [{ id: 'of-b1', contractorId: ctrId, amount: 13_200 }],
          },
        ],
      }),
    });

    // Próba usunięcia kontrahenta -> 409 (używany w scopeQuotes 2 przetargów)
    const delRes = await fetch(`${srv.baseUrl}/api/contractors/${ctrId}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(delRes.status).toBe(409);
    const delJson = await delRes.json();
    expect(delJson.usage.tendersCount).toBe(2);

    // Admin widzi obie oferty
    const admDetailRes = await fetch(`${srv.baseUrl}/api/contractors/${ctrId}`, {
      headers: { Cookie: adminCookie },
    });
    expect(admDetailRes.status).toBe(200);
    const admDetail = await admDetailRes.json();
    expect(admDetail.tenderOffersCount).toBe(2);
    expect(admDetail.summary.tenderOffersCount).toBe(2);
    expect(admDetail.tenderOffers).toHaveLength(2);
    expect(admDetail.tenderOffers.some((o: any) => o.tenderName === 'Przetarg Tajny A' && o.amount === 17_500 && o.wonByUs === true)).toBe(true);

    // Użytkownik z contractors.view ale BEZ tenders.view nie widzi tenderOffers ani kwot/nazw przetargów
    const noTendersUser = await createAndLoginUser(srv.baseUrl, adminCookie, 'notenders@pracownia.pl', 'viewer');
    const grantRes = await fetch(`${srv.baseUrl}/api/admin/users/${noTendersUser.id}/access`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ permissionGrants: ['contractors.view'] }),
    });
    expect(grantRes.status).toBe(200);
    const noTenderDetailRes = await fetch(`${srv.baseUrl}/api/contractors/${ctrId}`, {
      headers: { Cookie: noTendersUser.cookie },
    });
    expect(noTenderDetailRes.status).toBe(200);
    const noTenderDetail = await noTenderDetailRes.json();
    expect(noTenderDetail.tenderOffersCount).toBe(2);
    expect(noTenderDetail.tenderOffers).toEqual([]);
    expect(JSON.stringify(noTenderDetail)).not.toContain('Przetarg Tajny');
    expect(JSON.stringify(noTenderDetail)).not.toContain('17500');

    // Użytkownik przypisany tylko do Firmy A widzi tylko Przetarg Tajny A
    const compAUser = await createAndLoginUser(srv.baseUrl, adminCookie, 'compa@pracownia.pl', 'developer');
    const compAccessRes = await fetch(`${srv.baseUrl}/api/admin/users/${compAUser.id}/access`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ companyIds: [compAId] }),
    });
    expect(compAccessRes.status).toBe(200);
    const compADetailRes = await fetch(`${srv.baseUrl}/api/contractors/${ctrId}`, {
      headers: { Cookie: compAUser.cookie },
    });
    expect(compADetailRes.status).toBe(200);
    const compADetail = await compADetailRes.json();
    expect(compADetail.tenderOffers).toHaveLength(1);
    expect(compADetail.tenderOffers[0].tenderName).toBe('Przetarg Tajny A');
    expect(compADetail.tenderOffers[0].amount).toBe(17_500);

    // /api/contractors/orders nie wycieka ofert z przetargów
    const ordersRes = await fetch(`${srv.baseUrl}/api/contractors/orders`, {
      headers: { Cookie: adminCookie },
    });
    expect(ordersRes.status).toBe(200);
    const ordersJson = await ordersRes.json();
    expect(ordersJson.orders).toEqual([]);
  });
});

