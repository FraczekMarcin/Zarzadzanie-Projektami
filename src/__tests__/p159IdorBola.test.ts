import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, type CreateAppOptions } from '../../server.js';
import { hashPasswordScrypt } from '../server/security.js';
import { getTodayIso } from '../utils/today.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const USER_PASSWORD = 'StrongTestPassword!123';

interface TestServerContext {
  baseUrl: string;
  dataDir: string;
  close: () => Promise<void>;
}

async function startTestServer(
  seedState: Record<string, unknown>,
  overrides: Partial<CreateAppOptions> = {}
): Promise<TestServerContext> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p159-idor-'));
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
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    dataDir,
    close: async () => {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await instance.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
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

function readDiskState(dataDir: string): Record<string, any> {
  return JSON.parse(fs.readFileSync(path.join(dataDir, 'app_state.json'), 'utf8'));
}

function businessSnapshot(state: Record<string, any>): string {
  return JSON.stringify({
    revision: state.revision,
    companies: state.companies,
    projects: state.projects,
    tasks: state.tasks,
    comments: state.comments,
    tenders: state.tenders,
    clients: state.clients,
    contractors: state.contractors,
    projectTemplates: state.projectTemplates,
    trash: state.trash,
    permissionConfig: state.permissionConfig,
  });
}

async function buildSeedState() {
  const passwordHash = await hashPasswordScrypt(USER_PASSWORD);
  const today = getTodayIso();
  const year = today.slice(0, 4);
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  const nowIso = new Date().toISOString();

  return {
    initialized: true,
    revision: 10,
    updatedAt: nowIso,
    users: [
      {
        id: 'usr-admin',
        name: 'Administrator Testowy',
        email: 'admin@test.local',
        role: 'admin',
        department: 'Zarząd',
        initials: 'AD',
        isApproved: true,
        passwordHash,
      },
      {
        id: 'usr-a',
        name: 'Anna Alfa',
        email: 'anna@alfa.local',
        role: 'developer',
        department: 'Alfa',
        initials: 'AA',
        isApproved: true,
        companyIds: ['comp-a'],
        passwordHash,
      },
      {
        id: 'usr-b',
        name: 'Bartek Beta',
        email: 'bartek@beta.local',
        role: 'developer',
        department: 'Beta',
        initials: 'BB',
        isApproved: true,
        companyIds: ['comp-b'],
        passwordHash,
      },
    ],
    companies: [
      {
        id: 'comp-a',
        name: 'Firma Alfa',
        letter: 'A',
        color: '#2563eb',
        isActive: true,
        vatPayer: false,
        nip: '1111111111',
        address: 'ul. Alfa 1, Warszawa',
      },
      {
        id: 'comp-b',
        name: 'Firma Beta SECRET',
        letter: 'B',
        color: '#dc2626',
        isActive: true,
        vatPayer: false,
        nip: '9999999999',
        address: 'ul. Beta 99, Tajne Miasto',
      },
    ],
    projects: [
      {
        id: 'prj-a',
        key: 'A001',
        name: 'Projekt Alfa Jawny',
        companyId: 'comp-a',
        ownerId: 'usr-a',
        memberIds: ['usr-a'],
        status: 'in_progress',
        priority: 'medium',
        startDate: today,
        dueDate: `${year}-12-20`,
        projectValue: 10000,
        projectVatRate: 0,
        clientId: 'cli-a',
        clientName: 'Klient Alfa',
        deliverables: [{ id: 'del-a', name: 'Dokument A', copies: 2, doneCopies: 0 }],
        paymentTranches: [
          {
            id: 'tr-a',
            name: 'Transza A',
            amountNet: 10000,
            dueDate: `${year}-06-15`,
            status: 'planned',
          },
        ],
        costs: [
          {
            id: 'cost-a',
            title: 'Zlecenie Alfa',
            category: 'podwykonawca',
            contractorId: 'ctr-a',
            orderStatus: 'ordered',
            deliveryDueDate: today,
            date: today,
            amountNet: 1500,
            amountGross: 1500,
            status: 'planned',
          },
          {
            id: 'cost-a-shared',
            title: 'Zlecenie Wspolne Alfa',
            category: 'podwykonawca',
            contractorId: 'ctr-shared',
            orderStatus: 'ordered',
            deliveryDueDate: today,
            date: today,
            amountNet: 1200,
            amountGross: 1200,
            status: 'planned',
          },
        ],
        quotations: [],
        revision: 1,
      },
      {
        id: 'prj-b',
        key: 'B001',
        name: 'Projekt Beta TAJNY',
        companyId: 'comp-b',
        ownerId: 'usr-b',
        memberIds: ['usr-b'],
        status: 'in_progress',
        priority: 'high',
        startDate: today,
        dueDate: `${year}-12-25`,
        projectValue: 55000,
        projectVatRate: 0,
        clientId: 'cli-b',
        clientName: 'Klient Beta TAJNY',
        deliverables: [{ id: 'del-b', name: 'Tajny Operat B', copies: 3, doneCopies: 1 }],
        paymentTranches: [
          {
            id: 'tr-b',
            name: 'Tajna Transza B',
            amountNet: 55000,
            dueDate: `${year}-07-20`,
            status: 'planned',
          },
        ],
        costs: [
          {
            id: 'cost-b',
            title: 'Tajne Zlecenie Beta',
            category: 'podwykonawca',
            contractorId: 'ctr-b',
            orderStatus: 'ordered',
            deliveryDueDate: today,
            date: today,
            amountNet: 9999,
            amountGross: 9999,
            status: 'planned',
          },
          {
            id: 'cost-b-shared',
            title: 'Tajne Zlecenie Wspolne Beta',
            category: 'podwykonawca',
            contractorId: 'ctr-shared',
            orderStatus: 'ordered',
            deliveryDueDate: today,
            date: today,
            amountNet: 4444,
            amountGross: 4444,
            status: 'planned',
          },
        ],
        quotations: [],
        revision: 1,
      },
    ],
    tasks: [
      {
        id: 'task-a',
        projectId: 'prj-a',
        code: 'A001-1',
        title: 'Zadanie Alfa',
        status: 'in_progress',
        priority: 'medium',
        assigneeId: 'usr-a',
        reporterId: 'usr-a',
        startDate: today,
        dueDate: `${year}-12-10`,
        progress: 20,
        revision: 1,
      },
      {
        id: 'task-b',
        projectId: 'prj-b',
        code: 'B001-1',
        title: 'Tajne Zadanie Beta',
        status: 'in_progress',
        priority: 'high',
        assigneeId: 'usr-b',
        reporterId: 'usr-b',
        startDate: today,
        dueDate: `${year}-12-15`,
        progress: 40,
        revision: 1,
      },
      {
        id: 'task-b-cancelled',
        projectId: 'prj-b',
        code: 'B001-2',
        title: 'Tajne Anulowane Beta',
        status: 'cancelled',
        previousStatus: 'to_do',
        priority: 'low',
        assigneeId: 'usr-b',
        reporterId: 'usr-b',
        startDate: today,
        dueDate: `${year}-12-16`,
        progress: 0,
        revision: 1,
      },
    ],
    comments: [
      {
        id: 'cmt-a',
        taskId: 'task-a',
        userId: 'usr-a',
        content: 'Komentarz Alfa',
        createdAt: nowIso,
      },
      {
        id: 'cmt-b',
        taskId: 'task-b',
        userId: 'usr-b',
        content: 'TAJNY Komentarz Beta',
        createdAt: nowIso,
      },
    ],
    activityLogs: [
      {
        id: 'act-b',
        projectId: 'prj-b',
        taskId: 'task-b',
        userId: 'usr-b',
        action: 'TAJNA Aktywnosc Beta',
        timestamp: nowIso,
      },
    ],
    clients: [
      {
        id: 'cli-a',
        name: 'Klient Alfa',
        kind: 'public',
        nip: '1234567890',
        email: 'kontakt@klient-alfa.local',
        phone: '500100100',
        isActive: true,
      },
      {
        id: 'cli-b',
        name: 'Klient Beta TAJNY',
        kind: 'public',
        nip: '9876543210',
        email: 'tajny@klient-beta.local',
        phone: '500900900',
        isActive: true,
      },
    ],
    contractors: [
      {
        id: 'ctr-a',
        name: 'Kontrahent Alfa',
        categoryIds: ['inne'],
        email: 'ctr-a@example.com',
        isActive: true,
        reminders: { enabled: true, daysBefore: [3, 1, 0], includeOverdue: true },
      },
      {
        id: 'ctr-b',
        name: 'Kontrahent Beta TAJNY',
        categoryIds: ['inne'],
        email: 'ctr-b-secret@example.com',
        isActive: true,
        reminders: { enabled: true, daysBefore: [3, 1, 0], includeOverdue: true },
      },
      {
        id: 'ctr-shared',
        name: 'Kontrahent Wspolny',
        categoryIds: ['inne'],
        email: 'ctr-shared@example.com',
        isActive: true,
        reminders: { enabled: true, daysBefore: [3, 1, 0], includeOverdue: true },
      },
    ],
    tenders: [
      {
        id: 'tnd-a',
        name: 'Przetarg Alfa',
        contractingAuthority: 'Klient Alfa',
        clientId: 'cli-a',
        companyId: 'comp-a',
        participation: 'bidding',
        status: 'announced',
        submissionDate: `${year}-11-15`,
        resolutionDate: `${year}-12-01`,
        priceBasis: 'net',
        bidders: [
          {
            id: 'bid-a',
            name: 'Firma Alfa',
            isOurs: true,
            companyId: 'comp-a',
            price: 30000,
            components: [],
          },
        ],
        scopeQuotes: [],
        createdAt: nowIso,
        updatedAt: nowIso,
        revision: 1,
      },
      {
        id: 'tnd-b',
        name: 'Przetarg Beta TAJNY',
        contractingAuthority: 'Klient Beta TAJNY',
        clientId: 'cli-b',
        companyId: 'comp-b',
        participation: 'bidding',
        status: 'announced',
        submissionDate: `${year}-11-20`,
        resolutionDate: `${year}-12-05`,
        priceBasis: 'net',
        bidders: [
          {
            id: 'bid-b',
            name: 'Firma Beta SECRET',
            isOurs: true,
            companyId: 'comp-b',
            price: 80000,
            components: [
              {
                id: 'tcmp-b',
                name: 'Tajny zakres Beta',
                contractorId: 'ctr-shared',
                contractorName: 'Kontrahent Wspolny',
                amount: 12000,
              },
            ],
          },
        ],
        scopeQuotes: [],
        createdAt: nowIso,
        updatedAt: nowIso,
        revision: 1,
      },
    ],
    projectTemplates: [
      {
        id: 'tpl-custom',
        name: 'Szablon Niestandardowy',
        description: 'Opis szablonu',
        isBuiltIn: false,
        tasks: [{ id: 'tpl-t1', title: 'Zadanie z szablonu', durationDays: 5, offsetDays: 0 }],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    trash: [
      {
        id: 'trash-task-b',
        type: 'task',
        deletedAt: nowIso,
        deletedBy: 'usr-b',
        deletedByName: 'Bartek Beta',
        expiresAt,
        projectId: 'prj-b',
        title: 'TAJNE Usuniete Zadanie Beta',
        code: 'B001-DEL',
        payload: {
          task: {
            id: 'task-b-del',
            projectId: 'prj-b',
            code: 'B001-DEL',
            title: 'TAJNE Usuniete Zadanie Beta',
            assigneeId: 'usr-b',
            reporterId: 'usr-b',
            status: 'to_do',
          },
          comments: [],
          links: { blockingTaskIds: [], dependencies: [], childTaskIds: [], dependentTaskIds: [] },
        },
      },
      {
        id: 'trash-proj-b',
        type: 'project',
        deletedAt: nowIso,
        deletedBy: 'usr-b',
        deletedByName: 'Bartek Beta',
        expiresAt,
        projectId: 'prj-b-del',
        title: 'TAJNY Usuniety Projekt Beta',
        code: 'B999',
        payload: {
          project: {
            id: 'prj-b-del',
            key: 'B999',
            name: 'TAJNY Usuniety Projekt Beta',
            companyId: 'comp-b',
            ownerId: 'usr-b',
            memberIds: ['usr-b'],
          },
          tasks: [],
          comments: [],
        },
      },
    ],
    trustedDevices: [
      {
        id: 'dev-b',
        userId: 'usr-b',
        tokenHash: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
        label: 'Komputer Beta',
        createdAt: nowIso,
        lastUsedAt: nowIso,
        expiresAt,
      },
    ],
    serverSettings: {
      vatExemptionLimits: [{ year: Number(year), limitPln: 200000 }],
    },
  };
}

describe('P159 — Testy integracyjne IDOR/BOLA (dwie firmy, dwa projekty, dwóch zwykłych użytkowników)', () => {
  const servers: TestServerContext[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (servers.length > 0) {
      const srv = servers.pop();
      if (srv) await srv.close();
    }
  });

  it('blokuje dostęp odczytu i zapisu do cudzych zasobów (403/404) bez zmian stanu oraz zapobiega wyciekom z list, /api/state i .ics', async () => {
    const sentMails: any[] = [];
    vi.spyOn(nodemailer, 'createTransport').mockReturnValue({
      sendMail: async (mail: any) => {
        sentMails.push(mail);
        return { messageId: 'mock-p159' };
      },
    } as any);

    const srv = await startTestServer(await buildSeedState());
    servers.push(srv);

    const cookieAdmin = await login(srv.baseUrl, 'admin@test.local', USER_PASSWORD);
    const cookieA = await login(srv.baseUrl, 'anna@alfa.local', USER_PASSWORD);
    const cookieB = await login(srv.baseUrl, 'bartek@beta.local', USER_PASSWORD);

    // Wygeneruj tokeny kalendarza oraz pobierz ID sesji użytkownika B (do testu usunięcia cudzej sesji)
    const calGenA = await fetch(`${srv.baseUrl}/api/calendar/token/generate`, {
      method: 'POST',
      headers: { Cookie: cookieA },
    });
    expect(calGenA.status).toBe(200);
    const { token: tokenA } = await calGenA.json();

    const calGenB = await fetch(`${srv.baseUrl}/api/calendar/token/generate`, {
      method: 'POST',
      headers: { Cookie: cookieB },
    });
    expect(calGenB.status).toBe(200);

    const sessionsBRes = await fetch(`${srv.baseUrl}/api/auth/sessions`, {
      headers: { Cookie: cookieB },
    });
    expect(sessionsBRes.status).toBe(200);
    const sessionsBJson = await sessionsBRes.json();
    const sessionBId = sessionsBJson.sessions?.[0]?.id;
    expect(sessionBId).toBeTruthy();

    // Konfiguracja SMTP do weryfikacji zakresowania przypomnień dla kontrahentów
    const smtpRes = await fetch(`${srv.baseUrl}/api/admin/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookieAdmin },
      body: JSON.stringify({
        currentPassword: USER_PASSWORD,
        smtp: {
          host: 'smtp.example.com',
          port: 587,
          encryption: 'starttls',
          fromAddress: 'noreply@test.local',
        },
      }),
    });
    expect(smtpRes.status).toBe(200);

    const year = getTodayIso().slice(0, 4);
    const today = getTodayIso();

    // Zrób migawkę stanu PRZED wszystkimi próbami ataku
    const snapshotBefore = businessSnapshot(readDiskState(srv.dataDir));

    const expectBlocked = (status: number, label: string) => {
      expect([403, 404], `${label} powinno zwrócić 403 lub 404, otrzymano ${status}`).toContain(status);
    };

    // === 1. PROJEKTY ===
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ name: 'Atak w Beta', companyId: 'comp-b' }),
        })
      ).status,
      'POST /api/projects comp-b'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({
            name: 'Atak z obcym kontrahentem',
            companyId: 'comp-a',
            costs: [
              {
                id: 'cost-evil',
                title: 'Podpiety',
                category: 'podwykonawca',
                contractorId: 'ctr-b',
                date: today,
                amountNet: 100,
                amountGross: 100,
                vatRate: 0,
                status: 'planned',
              },
            ],
          }),
        })
      ).status,
      'POST /api/projects foreign contractorId'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/projects/prj-b`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ name: 'Hacked' }),
        })
      ).status,
      'PATCH /api/projects/prj-b'
    );
    // Naprawiona luka P159: przeniesienie własnego projektu do cudzej firmy
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/projects/prj-a`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ companyId: 'comp-b' }),
        })
      ).status,
      'PATCH /api/projects/prj-a companyId->comp-b'
    );
    // Naprawiona luka P159: odpięcie firmy przez użytkownika bez globalnego finance.edit
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/projects/prj-a`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ companyId: null }),
        })
      ).status,
      'PATCH /api/projects/prj-a companyId->null'
    );
    // Naprawiona luka P159: podpięcie cudzego kontrahenta w kosztach własnego projektu
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/projects/prj-a`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({
            costs: [
              {
                id: 'cost-evil-2',
                title: 'Podpiety',
                category: 'podwykonawca',
                contractorId: 'ctr-b',
                date: today,
                amountNet: 100,
                amountGross: 100,
                vatRate: 0,
                status: 'planned',
              },
            ],
          }),
        })
      ).status,
      'PATCH /api/projects/prj-a foreign contractorId'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/projects/prj-b/deliverables/del-b`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ doneCopies: 3 }),
        })
      ).status,
      'PATCH /api/projects/prj-b/deliverables/del-b'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/projects/prj-b`, {
          method: 'DELETE',
          headers: { Cookie: cookieA },
        })
      ).status,
      'DELETE /api/projects/prj-b'
    );

    // === 2. ZADANIA ===
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/tasks`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ projectId: 'prj-b', title: 'Wstrzyknięte zadanie' }),
        })
      ).status,
      'POST /api/tasks in prj-b'
    );
    expect(
      (
        await fetch(`${srv.baseUrl}/api/tasks`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ projectId: 'prj-a', parentId: 'task-b', title: 'Cross-project parent' }),
        })
      ).status
    ).toBe(400);
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/tasks/task-b`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ title: 'Hacked Task B' }),
        })
      ).status,
      'PATCH /api/tasks/task-b'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/tasks/task-b`, {
          method: 'DELETE',
          headers: { Cookie: cookieA },
        })
      ).status,
      'DELETE /api/tasks/task-b'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/tasks/task-b/delete-selected`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ taskIds: ['task-b'] }),
        })
      ).status,
      'POST /api/tasks/task-b/delete-selected'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/tasks/task-b/cancel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ reason: 'Atak' }),
        })
      ).status,
      'POST /api/tasks/task-b/cancel'
    );
    expect(
      (
        await fetch(`${srv.baseUrl}/api/tasks/task-a/cancel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ taskIds: ['task-a', 'task-b'] }),
        })
      ).status
    ).toBe(400);
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/tasks/task-b-cancelled/restore`, {
          method: 'POST',
          headers: { Cookie: cookieA },
        })
      ).status,
      'POST /api/tasks/task-b-cancelled/restore'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/tasks/task-b/reschedule`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ startDate: today, dueDate: `${year}-12-28` }),
        })
      ).status,
      'POST /api/tasks/task-b/reschedule'
    );

    // === 3. KOMENTARZE I AKTYWNOŚĆ ===
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/comments`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ taskId: 'task-b', content: 'Atak komentarza' }),
        })
      ).status,
      'POST /api/comments on task-b'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/comments/cmt-b`, {
          method: 'DELETE',
          headers: { Cookie: cookieA },
        })
      ).status,
      'DELETE /api/comments/cmt-b'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/activity`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ projectId: 'prj-b', taskId: 'task-b', action: 'Atak logu' }),
        })
      ).status,
      'POST /api/activity on prj-b'
    );

    // === 4. EKONOMIA I LIMIT VAT ===
    expectBlocked(
      (await fetch(`${srv.baseUrl}/api/economy/payments?firmaId=comp-b`, { headers: { Cookie: cookieA } })).status,
      'GET /api/economy/payments?firmaId=comp-b'
    );
    expectBlocked(
      (await fetch(`${srv.baseUrl}/api/economy/payments?firmaId=none`, { headers: { Cookie: cookieA } })).status,
      'GET /api/economy/payments?firmaId=none'
    );
    const paymentsARes = await fetch(`${srv.baseUrl}/api/economy/payments`, { headers: { Cookie: cookieA } });
    expect(paymentsARes.status).toBe(200);
    const paymentsAText = await paymentsARes.text();
    expect(paymentsAText).toContain('prj-a');
    expect(paymentsAText).not.toContain('prj-b');
    expect(paymentsAText).not.toContain('comp-b');
    expect(paymentsAText).not.toContain('55000');

    expectBlocked(
      (await fetch(`${srv.baseUrl}/api/vat-limits/usage?companyId=comp-b`, { headers: { Cookie: cookieA } })).status,
      'GET /api/vat-limits/usage?companyId=comp-b'
    );
    const vatUsageARes = await fetch(`${srv.baseUrl}/api/vat-limits/usage`, { headers: { Cookie: cookieA } });
    expect(vatUsageARes.status).toBe(200);
    const vatUsageAText = await vatUsageARes.text();
    expect(vatUsageAText).toContain('comp-a');
    expect(vatUsageAText).not.toContain('comp-b');
    expect(vatUsageAText).not.toContain('Przetarg Beta TAJNY');

    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/vat-limits/simulate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ companyId: 'comp-b', entries: [{ date: today, amountNet: 1000 }] }),
        })
      ).status,
      'POST /api/vat-limits/simulate comp-b'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/vat-limits`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ limits: [{ year: Number(year), limitPln: 1 }] }),
        })
      ).status,
      'PUT /api/vat-limits'
    );

    // === 5. PRZETARGI ===
    const tendersARes = await fetch(`${srv.baseUrl}/api/tenders`, { headers: { Cookie: cookieA } });
    expect(tendersARes.status).toBe(200);
    const tendersAText = await tendersARes.text();
    expect(tendersAText).toContain('tnd-a');
    expect(tendersAText).not.toContain('tnd-b');
    expect(tendersAText).not.toContain('Przetarg Beta TAJNY');

    const upcomingARes = await fetch(`${srv.baseUrl}/api/tenders/upcoming`, { headers: { Cookie: cookieA } });
    expect(upcomingARes.status).toBe(200);
    expect(await upcomingARes.text()).not.toContain('tnd-b');

    expectBlocked(
      (await fetch(`${srv.baseUrl}/api/tenders/tnd-b`, { headers: { Cookie: cookieA } })).status,
      'GET /api/tenders/tnd-b'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/tenders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({
            name: 'Przetarg w Beta',
            clientId: 'cli-a',
            contractingAuthority: 'Klient Alfa',
            companyId: 'comp-b',
            participation: 'watching',
            status: 'announced',
            submissionDeadline: `${year}-11-25`,
            resolutionDate: `${year}-12-10`,
          }),
        })
      ).status,
      'POST /api/tenders comp-b'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/tenders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({
            name: 'Przetarg z obcym kontrahentem',
            clientId: 'cli-a',
            contractingAuthority: 'Klient Alfa',
            companyId: 'comp-a',
            participation: 'bidding',
            status: 'announced',
            submissionDeadline: `${year}-11-25`,
            resolutionDate: `${year}-12-10`,
            bidders: [
              {
                name: 'Firma Alfa',
                isOurs: true,
                companyId: 'comp-a',
                price: 1000,
                components: [{ name: 'Z', kind: 'subcontract', contractorId: 'ctr-b', amount: 1000 }],
              },
            ],
          }),
        })
      ).status,
      'POST /api/tenders foreign contractorId'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/tenders/tnd-b`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ name: 'Hacked Tender B' }),
        })
      ).status,
      'PATCH /api/tenders/tnd-b'
    );
    // Naprawiona luka P159: przeniesienie własnego przetargu do cudzej firmy
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/tenders/tnd-a`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({
            companyId: 'comp-b',
            bidders: [
              {
                id: 'bid-a',
                name: 'Firma Beta SECRET',
                isOurs: true,
                companyId: 'comp-b',
                price: 30000,
                components: [],
              },
            ],
          }),
        })
      ).status,
      'PATCH /api/tenders/tnd-a companyId->comp-b'
    );
    // Naprawiona luka P159: podpięcie cudzego kontrahenta do własnego przetargu
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/tenders/tnd-a`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({
            bidders: [
              {
                id: 'bid-a',
                name: 'Firma Alfa',
                isOurs: true,
                companyId: 'comp-a',
                price: 30000,
                components: [{ name: 'Z', kind: 'subcontract', contractorId: 'ctr-b', amount: 30000 }],
              },
            ],
          }),
        })
      ).status,
      'PATCH /api/tenders/tnd-a foreign contractorId'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/tenders/tnd-b`, {
          method: 'DELETE',
          headers: { Cookie: cookieA },
        })
      ).status,
      'DELETE /api/tenders/tnd-b'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/tenders/tnd-b/create-project`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({}),
        })
      ).status,
      'POST /api/tenders/tnd-b/create-project'
    );

    // === 6. KLIENCI ===
    const clientsARes = await fetch(`${srv.baseUrl}/api/clients`, { headers: { Cookie: cookieA } });
    expect(clientsARes.status).toBe(200);
    const clientsAText = await clientsARes.text();
    // Globalny katalog nazw, ale dane kontaktowe (nip/email/phone) muszą być ukryte bez clients.edit / globalnego finance.view
    expect(clientsAText).not.toContain('9876543210');
    expect(clientsAText).not.toContain('tajny@klient-beta.local');
    expect(clientsAText).not.toContain('500900900');

    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/clients`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ name: 'Nowy Klient' }),
        })
      ).status,
      'POST /api/clients'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/clients/cli-b`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ name: 'Hacked Client' }),
        })
      ).status,
      'PATCH /api/clients/cli-b'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/clients/cli-b`, {
          method: 'DELETE',
          headers: { Cookie: cookieA },
        })
      ).status,
      'DELETE /api/clients/cli-b'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/clients/merge`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ sourceId: 'cli-b', targetId: 'cli-a' }),
        })
      ).status,
      'POST /api/clients/merge'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/clients/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ csv: 'nazwa\nTest', dryRun: false }),
        })
      ).status,
      'POST /api/clients/import'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/clients/cleanup-samples`, {
          method: 'POST',
          headers: { Cookie: cookieA },
        })
      ).status,
      'POST /api/clients/cleanup-samples'
    );

    // === 7. KONTRAHENCI ===
    const ctrsARes = await fetch(`${srv.baseUrl}/api/contractors`, { headers: { Cookie: cookieA } });
    expect(ctrsARes.status).toBe(200);
    const ctrsAText = await ctrsARes.text();
    expect(ctrsAText).toContain('ctr-a');
    expect(ctrsAText).not.toContain('ctr-b');
    expect(ctrsAText).not.toContain('ctr-b-secret@example.com');

    const ordersARes = await fetch(`${srv.baseUrl}/api/contractors/orders`, { headers: { Cookie: cookieA } });
    expect(ordersARes.status).toBe(200);
    const ordersAText = await ordersARes.text();
    expect(ordersAText).toContain('cost-a');
    expect(ordersAText).not.toContain('cost-b');
    expect(ordersAText).not.toContain('Tajne Zlecenie Beta');

    expectBlocked(
      (await fetch(`${srv.baseUrl}/api/contractors/ctr-b`, { headers: { Cookie: cookieA } })).status,
      'GET /api/contractors/ctr-b'
    );
    expectBlocked(
      (await fetch(`${srv.baseUrl}/api/contractors/ctr-b/reminder-preview`, { headers: { Cookie: cookieA } })).status,
      'GET /api/contractors/ctr-b/reminder-preview'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/contractors/ctr-b/remind-now`, {
          method: 'POST',
          headers: { Cookie: cookieA },
        })
      ).status,
      'POST /api/contractors/ctr-b/remind-now'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/contractors/ctr-b`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ name: 'Hacked Ctr B' }),
        })
      ).status,
      'PATCH /api/contractors/ctr-b'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/contractors/ctr-b`, {
          method: 'DELETE',
          headers: { Cookie: cookieA },
        })
      ).status,
      'DELETE /api/contractors/ctr-b'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/contractors/merge`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ sourceId: 'ctr-b', targetId: 'ctr-a' }),
        })
      ).status,
      'POST /api/contractors/merge foreign'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/contractors/orders/prj-b/cost-b`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ orderStatus: 'accepted' }),
        })
      ).status,
      'PATCH /api/contractors/orders/prj-b/cost-b'
    );
    // Naprawiona luka P159: podpięcie cudzego contractorId na własnym zamówieniu (eskalacja dostępu)
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/contractors/orders/prj-a/cost-a`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ contractorId: 'ctr-b' }),
        })
      ).status,
      'PATCH /api/contractors/orders/prj-a/cost-a foreign contractorId'
    );

    // Naprawione wycieki na wspólnym kontrahencie (ctr-shared)
    const sharedDetailRes = await fetch(`${srv.baseUrl}/api/contractors/ctr-shared`, {
      headers: { Cookie: cookieA },
    });
    expect(sharedDetailRes.status).toBe(200);
    const sharedDetailJson = await sharedDetailRes.json();
    expect(sharedDetailJson.tenderOffersCount).toBe(0);
    expect(sharedDetailJson.tenderOffers).toHaveLength(0);
    expect(JSON.stringify(sharedDetailJson)).not.toContain('Tajne Zlecenie Wspolne Beta');
    expect(JSON.stringify(sharedDetailJson)).not.toContain('Przetarg Beta TAJNY');

    const sharedPreviewRes = await fetch(`${srv.baseUrl}/api/contractors/ctr-shared/reminder-preview`, {
      headers: { Cookie: cookieA },
    });
    expect(sharedPreviewRes.status).toBe(200);
    const sharedPreviewText = await sharedPreviewRes.text();
    expect(sharedPreviewText).toContain('Zlecenie Wspolne Alfa');
    expect(sharedPreviewText).not.toContain('Tajne Zlecenie Wspolne Beta');

    // Podgląd przypomnień dla użytkownika A nie może ujawniać firmy B
    const crPreviewRes = await fetch(`${srv.baseUrl}/api/contractor-reminders/preview`, {
      method: 'POST',
      headers: { Cookie: cookieA },
    });
    expect(crPreviewRes.status).toBe(200);
    expect(sentMails).toHaveLength(1);
    expect(sentMails[0].text).not.toContain('Tajne Zlecenie Beta');
    expect(sentMails[0].text).not.toContain('Tajne Zlecenie Wspolne Beta');

    // === 8. SZABLONY ===
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/templates`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ name: 'Szablon Atak', tasks: [{ title: 'T', durationDays: 1, offsetDays: 0 }] }),
        })
      ).status,
      'POST /api/templates'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/templates/from-project/prj-b`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ name: 'Skradziony szablon' }),
        })
      ).status,
      'POST /api/templates/from-project/prj-b'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/templates/tpl-custom/duplicate`, {
          method: 'POST',
          headers: { Cookie: cookieA },
        })
      ).status,
      'POST /api/templates/tpl-custom/duplicate'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/templates/tpl-custom`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ name: 'Hacked Tpl', tasks: [] }),
        })
      ).status,
      'PUT /api/templates/tpl-custom'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/templates/tpl-custom`, {
          method: 'DELETE',
          headers: { Cookie: cookieA },
        })
      ).status,
      'DELETE /api/templates/tpl-custom'
    );

    // === 9. KOSZ ===
    const trashARes = await fetch(`${srv.baseUrl}/api/trash`, { headers: { Cookie: cookieA } });
    expect(trashARes.status).toBe(200);
    const trashAText = await trashARes.text();
    expect(trashAText).not.toContain('trash-task-b');
    expect(trashAText).not.toContain('trash-proj-b');
    expect(trashAText).not.toContain('TAJNE Usuniete');

    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/trash/trash-task-b/restore`, {
          method: 'POST',
          headers: { Cookie: cookieA },
        })
      ).status,
      'POST /api/trash/trash-task-b/restore'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/trash/trash-proj-b/restore`, {
          method: 'POST',
          headers: { Cookie: cookieA },
        })
      ).status,
      'POST /api/trash/trash-proj-b/restore'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/trash/trash-task-b`, {
          method: 'DELETE',
          headers: { Cookie: cookieA },
        })
      ).status,
      'DELETE /api/trash/trash-task-b'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/trash`, {
          method: 'DELETE',
          headers: { Cookie: cookieA },
        })
      ).status,
      'DELETE /api/trash'
    );

    // === 10. KOPIE, UPRAWNIENIA, USTAWIENIA, SYSTEM ===
    for (const [method, url] of [
      ['GET', '/api/admin/backups/config'],
      ['PUT', '/api/admin/backups/config'],
      ['GET', '/api/admin/backups'],
      ['POST', '/api/admin/backups/run'],
      ['POST', '/api/admin/backups/targets/tgt-1/test'],
      ['POST', '/api/admin/backups/targets/tgt-1/approve-host-key'],
      ['GET', '/api/admin/backups/test-backup.tar.gz/download'],
      ['GET', '/api/admin/permissions'],
      ['PUT', '/api/admin/permissions'],
      ['PUT', '/api/admin/users/usr-b/access'],
      ['GET', '/api/admin/settings'],
      ['PUT', '/api/admin/settings'],
      ['PUT', '/api/admin/variables'],
      ['GET', '/api/admin/system'],
      ['GET', '/api/security/events'],
      ['POST', '/api/state'],
    ] as const) {
      expectBlocked(
        (
          await fetch(`${srv.baseUrl}${url}`, {
            method,
            headers: {
              Cookie: cookieA,
              ...(method !== 'GET' ? { 'Content-Type': 'application/json' } : {}),
            },
            ...(method !== 'GET' ? { body: JSON.stringify({}) } : {}),
          })
        ).status,
        `${method} ${url}`
      );
    }

    // === 11. UŻYTKOWNICY, SESJE, URZĄDZENIA, 2FA ===
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/users`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ name: 'Fake', email: 'fake@test.local', role: 'admin' }),
        })
      ).status,
      'POST /api/users'
    );
    expectBlocked(
      (await fetch(`${srv.baseUrl}/api/users/usr-b`, { method: 'DELETE', headers: { Cookie: cookieA } })).status,
      'DELETE /api/users/usr-b'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/users/usr-b/approve`, {
          method: 'POST',
          headers: { Cookie: cookieA },
        })
      ).status,
      'POST /api/users/usr-b/approve'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/users/usr-b/sessions`, {
          method: 'DELETE',
          headers: { Cookie: cookieA },
        })
      ).status,
      'DELETE /api/users/usr-b/sessions'
    );
    expectBlocked(
      (await fetch(`${srv.baseUrl}/api/users/usr-b/devices`, { headers: { Cookie: cookieA } })).status,
      'GET /api/users/usr-b/devices'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/users/usr-b/devices`, {
          method: 'DELETE',
          headers: { Cookie: cookieA },
        })
      ).status,
      'DELETE /api/users/usr-b/devices'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/users/usr-b/password`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ newPassword: 'NewStrongPassword!999' }),
        })
      ).status,
      'POST /api/users/usr-b/password'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/users/usr-b/2fa/setup`, {
          method: 'POST',
          headers: { Cookie: cookieA },
        })
      ).status,
      'POST /api/users/usr-b/2fa/setup'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/users/usr-b/2fa/confirm`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ code: '123456' }),
        })
      ).status,
      'POST /api/users/usr-b/2fa/confirm'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/users/usr-b/2fa/disable`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ currentPassword: USER_PASSWORD }),
        })
      ).status,
      'POST /api/users/usr-b/2fa/disable'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/auth/sessions/${sessionBId}`, {
          method: 'DELETE',
          headers: { Cookie: cookieA },
        })
      ).status,
      'DELETE /api/auth/sessions/sessionBId'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/auth/devices/dev-b`, {
          method: 'DELETE',
          headers: { Cookie: cookieA },
        })
      ).status,
      'DELETE /api/auth/devices/dev-b'
    );

    // === 12. FIRMY ===
    const companiesARes = await fetch(`${srv.baseUrl}/api/companies`, { headers: { Cookie: cookieA } });
    expect(companiesARes.status).toBe(200);
    const companiesAText = await companiesARes.text();
    const companiesAJson = JSON.parse(companiesAText);
    const compAView = companiesAJson.companies.find((c: any) => c.id === 'comp-a');
    const compBView = companiesAJson.companies.find((c: any) => c.id === 'comp-b');
    expect(compAView?.vatPayer).toBe(false);
    expect(compAView?.nip).toBeUndefined();
    expect(compBView?.vatPayer).toBeUndefined();
    expect(companiesAText).not.toContain('9999999999');
    expect(companiesAText).not.toContain('Tajne Miasto');

    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/companies/comp-b`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ name: 'Hacked Co' }),
        })
      ).status,
      'PATCH /api/companies/comp-b'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/companies/comp-b`, {
          method: 'DELETE',
          headers: { Cookie: cookieA },
        })
      ).status,
      'DELETE /api/companies/comp-b'
    );
    expectBlocked(
      (
        await fetch(`${srv.baseUrl}/api/companies/settings`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ scope: 'company' }),
        })
      ).status,
      'PUT /api/companies/settings'
    );

    // === 13. GET /api/state i KALENDARZ .ics ===
    const stateARes = await fetch(`${srv.baseUrl}/api/state`, { headers: { Cookie: cookieA } });
    expect(stateARes.status).toBe(200);
    const stateAText = await stateARes.text();
    expect(stateAText).toContain('prj-a');
    expect(stateAText).not.toContain('prj-b');
    expect(stateAText).not.toContain('Projekt Beta TAJNY');
    expect(stateAText).not.toContain('Tajne Zadanie Beta');
    expect(stateAText).not.toContain('TAJNY Komentarz Beta');
    expect(stateAText).not.toContain('TAJNA Aktywnosc Beta');
    expect(stateAText).not.toContain('ctr-b');
    expect(stateAText).not.toContain('Przetarg Beta TAJNY');
    expect(stateAText).not.toContain('9876543210');
    expect(stateAText).not.toContain('9999999999');

    const icsAllARes = await fetch(`${srv.baseUrl}/api/calendar/${tokenA}/all.ics`);
    expect(icsAllARes.status).toBe(200);
    const icsAllAText = await icsAllARes.text();
    expect(icsAllAText).toContain('Zadanie Alfa');
    expect(icsAllAText).not.toContain('Tajne Zadanie Beta');
    expect(icsAllAText).not.toContain('B001');

    const icsUserARes = await fetch(`${srv.baseUrl}/api/calendar/${tokenA}/user/usr-a.ics`);
    expect(icsUserARes.status).toBe(200);
    const icsUserAText = await icsUserARes.text();
    expect(icsUserAText).toContain('Zadanie Alfa');
    expect(icsUserAText).not.toContain('Tajne Zadanie Beta');

    expectBlocked(
      (await fetch(`${srv.baseUrl}/api/calendar/${tokenA}/user/usr-b.ics`)).status,
      'GET /api/calendar/:tokenA/user/usr-b.ics'
    );

    // === 14. BRAK JAKICHKOLWIEK ZMIAN W STANIE PO WSZYSTKICH ATAKACH ===
    const snapshotAfter = businessSnapshot(readDiskState(srv.dataDir));
    expect(snapshotAfter).toBe(snapshotBefore);
  });
});
