import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';
import nodemailer from 'nodemailer';
import { createApp, CreateAppOptions } from '../../server.js';
import {
  ALLOWED_TENDER_REMINDER_DAYS,
  DEFAULT_TENDER_REMINDER_DAYS,
  TenderReminderSettings,
  buildTenderReminderDigests,
  formatTenderReminderDaysLabel,
  makeTenderReminderRecordKey,
  normalizeTenderReminderDaysBefore,
  renderTenderReminderDigestEmail,
  selectUpcomingTenders,
} from '../utils/tenderReminders.js';
import { localDateString } from '../utils/reminders.js';
import { addDaysIso } from '../utils/today.js';
import { validateAdminSettingsUpdate } from '../utils/settingsSchema.js';
import type { PermissionConfig, Tender, User } from '../types/index.js';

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
    if (raw.includes('zp_session=')) {
      return raw.split(';')[0];
    }
  }
  return '';
}

async function startServer(overrides: Partial<CreateAppOptions> = {}) {
  const dataDir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'zp-tender-rem-'));
  const shouldCleanupDir = !overrides.dataDir;
  const instance = await createApp({
    dataDir,
    appSecret: TEST_APP_SECRET,
    port: 0,
    isProduction: true,
    setupToken: '',
    googleSyncDisableTimers: true,
    backupWatchDisableTimers: true,
    trashCleanupDisableTimers: true,
    remindersDisableTimers: true,
    weeklySummaryDisableTimers: true,
    tenderRemindersDisableTimers: true,
    diskWatchDisableTimers: true,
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
      name: 'Admin Przetargi',
      email,
      password: ADMIN_PASS,
      department: 'Architektura',
    }),
  });
  expect(res.status).toBe(200);
  const cookie = extractSessionCookie(res);
  const data = await res.json();
  return { cookie, user: data.user };
}

describe('Przypomnienia o przetargach i nadchodzące terminy — logika czysta (src/utils/tenderReminders.ts)', () => {
  it('normalizuje daysBefore z dozwolonego zbioru [30,14,7,3,1,0] i formatuje etykietę dla N=0', () => {
    expect(ALLOWED_TENDER_REMINDER_DAYS).toEqual([30, 14, 7, 3, 1, 0]);
    expect(DEFAULT_TENDER_REMINDER_DAYS).toEqual([14, 7, 3, 1, 0]);
    expect(normalizeTenderReminderDaysBefore([0, 30, 99, 7, 7, 1])).toEqual([30, 7, 1, 0]);
    expect(formatTenderReminderDaysLabel(0)).toBe('dziś mija termin');
    expect(formatTenderReminderDaysLabel(1)).toBe('za 1 dzień');
    expect(formatTenderReminderDaysLabel(14)).toBe('za 14 dni');
  });

  it('waliduje ustawienia tenderReminders w settingsSchema', () => {
    const ok = validateAdminSettingsUpdate(
      {
        tenderReminders: {
          enabled: true,
          daysBefore: [30, 7, 0],
          includeResolution: true,
        },
      },
      { idleMinutes: 120, maxHours: 12 }
    );
    expect(ok.ok).toBe(true);
    expect(ok.patch.tenderReminders).toEqual({
      enabled: true,
      daysBefore: [30, 7, 0],
      includeResolution: true,
    });

    const bad = validateAdminSettingsUpdate(
      {
        tenderReminders: { daysBefore: [10] },
      },
      { idleMinutes: 120, maxHours: 12 }
    );
    expect(bad.ok).toBe(false);
  });

  it('wybiera nadchodzące przetargi wyłącznie announced z submissionDeadline, respektuje RBAC i członków firm oraz limit 5 w 30 dni', () => {
    const now = Date.parse('2026-11-16T08:00:00.000Z');
    const permConfig: PermissionConfig = {
      rolePermissions: {
        admin: ['projects.view', 'tenders.view'],
        project_manager: ['projects.view', 'tenders.view'],
        developer: ['projects.view'],
        tester: ['projects.view'],
        viewer: ['projects.view'],
      },
      permissionGroups: [],
      companyMemberPermissions: ['projects.view', 'tenders.view'],
    };

    const tenders: Tender[] = [
      {
        id: 't-today',
        name: 'Przetarg Dziś',
        contractingAuthority: 'Gmina A',
        submissionDeadline: '2026-11-16',
        resolutionDate: '2026-11-20',
        status: 'announced',
        priceBasis: 'gross',
        bidders: [{ id: 'b1', name: 'Nasza', isOurs: true, companyId: 'comp-a', price: 100000 }],
        createdAt: '2026-11-01T00:00:00Z',
        createdBy: 'u1',
        updatedAt: '2026-11-01T00:00:00Z',
        revision: 1,
      },
      {
        id: 't-7d',
        name: 'Przetarg za 7 dni',
        contractingAuthority: 'Gmina B',
        submissionDeadline: '2026-11-23',
        resolutionDate: '2026-11-30',
        status: 'announced',
        priceBasis: 'gross',
        bidders: [{ id: 'b1', name: 'Nasza B', isOurs: true, companyId: 'comp-b', price: 200000 }],
        createdAt: '2026-11-01T00:00:00Z',
        createdBy: 'u1',
        updatedAt: '2026-11-01T00:00:00Z',
        revision: 1,
      },
      {
        id: 't-14d',
        name: 'Przetarg za 14 dni',
        contractingAuthority: 'Gmina C',
        submissionDeadline: '2026-11-30',
        resolutionDate: '2026-12-10',
        status: 'announced',
        priceBasis: 'gross',
        bidders: [{ id: 'b1', name: 'Nasza', isOurs: true, companyId: 'comp-a', price: 300000 }],
        createdAt: '2026-11-01T00:00:00Z',
        createdBy: 'u1',
        updatedAt: '2026-11-01T00:00:00Z',
        revision: 1,
      },
      {
        id: 't-resolved',
        name: 'Rozstrzygnięty',
        contractingAuthority: 'Gmina D',
        submissionDeadline: '2026-11-18',
        resolutionDate: '2026-11-20',
        status: 'resolved',
        priceBasis: 'gross',
        bidders: [],
        createdAt: '2026-11-01T00:00:00Z',
        createdBy: 'u1',
        updatedAt: '2026-11-01T00:00:00Z',
        revision: 1,
      },
      {
        id: 't-40d',
        name: 'Za 40 dni',
        contractingAuthority: 'Gmina E',
        submissionDeadline: '2026-12-26',
        resolutionDate: '2027-01-05',
        status: 'announced',
        priceBasis: 'gross',
        bidders: [],
        createdAt: '2026-11-01T00:00:00Z',
        createdBy: 'u1',
        updatedAt: '2026-11-01T00:00:00Z',
        revision: 1,
      },
    ];

    const pmResult = selectUpcomingTenders(
      tenders,
      { id: 'u-pm', role: 'project_manager' },
      permConfig,
      now,
      'Europe/Warsaw'
    );
    expect(pmResult.badgeCount7d).toBe(2);
    expect(pmResult.upcoming30d.map((x) => x.id)).toEqual(['t-today', 't-7d', 't-14d']);

    const companyMemberResult = selectUpcomingTenders(
      tenders,
      { id: 'u-dev', role: 'developer', companyIds: ['comp-a'] },
      permConfig,
      now,
      'Europe/Warsaw'
    );
    expect(companyMemberResult.badgeCount7d).toBe(1);
    expect(companyMemberResult.upcoming30d.map((x) => x.id)).toEqual(['t-today', 't-14d']);
  });

  it('buduje digesty wg uprawnień, honoruje opt-out i includeResolution oraz nie zawiera cen w e-mailach', () => {
    const now = Date.parse('2026-11-16T08:00:00.000Z');
    const settings: TenderReminderSettings = {
      enabled: true,
      daysBefore: [14, 7, 3, 1, 0],
      includeResolution: true,
      sendHour: 8,
      timezone: 'Europe/Warsaw',
      appBaseUrl: 'https://biuro.example.pl',
    };

    const tenders: Tender[] = [
      {
        id: 't-1',
        name: 'Obwodnica <Script> "Test"',
        contractingAuthority: 'GDDKiA & Partnerzy',
        referenceNumber: 'ZP/2026/01',
        submissionDeadline: '2026-11-16',
        resolutionDate: '2026-11-17',
        status: 'announced',
        priceBasis: 'gross',
        authorityBudget: 987654.32,
        bidders: [{ id: 'b1', name: 'Nasza', isOurs: true, price: 876543.21 }],
        createdAt: '2026-11-01T00:00:00Z',
        createdBy: 'u-admin',
        updatedAt: '2026-11-01T00:00:00Z',
        revision: 1,
      },
    ];

    const users: User[] = [
      {
        id: 'u-admin',
        name: 'Admin <One>',
        email: 'admin@pracownia.pl',
        role: 'admin',
        department: 'Dyrekcja',
        initials: 'AO',
        isApproved: true,
      },
      {
        id: 'u-optout',
        name: 'PM OptOut',
        email: 'pm@pracownia.pl',
        role: 'project_manager',
        department: 'Projekt',
        initials: 'PO',
        isApproved: true,
        tenderReminders: false,
      },
      {
        id: 'u-dev',
        name: 'Developer',
        email: 'dev@pracownia.pl',
        role: 'developer',
        department: 'Branża',
        initials: 'DV',
        isApproved: true,
      },
    ];

    const sentKeys = new Set<string>([
      makeTenderReminderRecordKey('t-1', 'u-admin', 1, 'resolution'),
    ]);

    const digests = buildTenderReminderDigests({
      tenders,
      users,
      now,
      settings,
      sentRecordKeys: sentKeys,
    });

    expect(digests).toHaveLength(1);
    expect(digests[0].user.id).toBe('u-admin');
    expect(digests[0].items).toHaveLength(1);
    expect(digests[0].items[0].kind).toBe('submission');
    expect(digests[0].items[0].daysBefore).toBe(0);

    const rendered = renderTenderReminderDigestEmail(digests[0], settings.appBaseUrl);
    expect(rendered.text).toContain('dziś mija termin');
    expect(rendered.text).toContain('https://biuro.example.pl/?view=tenders&tender=t-1');
    expect(rendered.html).toContain('https://biuro.example.pl/?view=tenders&amp;tender=t-1');
    expect(rendered.html).not.toContain('<Script>');
    expect(rendered.html).toContain('&lt;Script&gt;');
    // Brak jakichkolwiek kwot i cen ofert w e-mailu!
    expect(rendered.text).not.toContain('987654');
    expect(rendered.text).not.toContain('876543');
    expect(rendered.html).not.toContain('987654');
    expect(rendered.html).not.toContain('876543');
  });
});

describe('Integracyjne testy API /api/tenders/upcoming oraz /api/admin/tender-reminders/*', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('udostępnia /api/tenders/upcoming, zapisuje preferencję tenderReminders, deduplikuje wysyłkę po restarcie i chroni stan w /api/state', async () => {
    const sentEmails: Array<{ to: string; subject: string; text: string; html: string }> = [];
    vi.spyOn(nodemailer, 'createTransport').mockReturnValue({
      sendMail: async (mail: any) => {
        sentEmails.push({
          to: mail.to,
          subject: mail.subject,
          text: mail.text,
          html: mail.html,
        });
        return { messageId: `<msg-${sentEmails.length}@test>` };
      },
      verify: async () => true,
    } as any);

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-tender-rem-int-'));
    try {
      let srv = await startServer({ dataDir });
      try {
        const { cookie: adminCookie, user: adminUser } = await setupAdmin(srv.baseUrl);

        // Dodaj drugiego użytkownika z dostępem do przetargów (PM)
        const createPmRes = await fetch(`${srv.baseUrl}/api/users`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            name: 'Kierownik Przetargowy',
            email: 'pm@pracownia.pl',
            role: 'project_manager',
            department: 'Przetargi',
            password: USER_PASS,
          }),
        });
        expect(createPmRes.status).toBe(200);

        const pmLogin = await fetch(`${srv.baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'pm@pracownia.pl', password: USER_PASS }),
        });
        expect(pmLogin.status).toBe(200);
        const pmCookie = extractSessionCookie(pmLogin);

        // Skonfiguruj SMTP oraz tenderReminders w ustawieniach
        const putSettings = await fetch(`${srv.baseUrl}/api/admin/settings`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            currentPassword: ADMIN_PASS,
            smtp: { host: 'smtp.pracownia.pl', port: 587, encryption: 'starttls' },
            reminders: { appBaseUrl: 'https://projekty.example.pl' },
            tenderReminders: {
              enabled: true,
              daysBefore: [14, 7, 3, 1, 0],
              includeResolution: false,
            },
          }),
        });
        expect(putSettings.status).toBe(200);

        const todayIso = localDateString(Date.now(), 'Europe/Warsaw');
        const in3DaysIso = addDaysIso(todayIso, 3);
        const in20DaysIso = addDaysIso(todayIso, 20);

        // Przetarg 1: za 3 dni (w oknie 7d i 30d oraz w daysBefore)
        const t1Res = await fetch(`${srv.baseUrl}/api/tenders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            name: 'Przetarg Pilny 3d',
            contractingAuthority: 'Gmina Test',
            submissionDeadline: in3DaysIso,
            resolutionDate: addDaysIso(todayIso, 10),
            status: 'announced',
            priceBasis: 'gross',
            authorityBudget: 987_654,
            bidders: [{ id: 'b1', name: 'Nasza', isOurs: true, price: 876_543 }],
          }),
        });
        expect(t1Res.status).toBe(201);

        // Przetarg 2: za 20 dni (poza 7d, w 30d)
        const t2Res = await fetch(`${srv.baseUrl}/api/tenders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            name: 'Przetarg Późniejszy 20d',
            contractingAuthority: 'Powiat Test',
            submissionDeadline: in20DaysIso,
            resolutionDate: addDaysIso(todayIso, 25),
            status: 'announced',
            priceBasis: 'gross',
          }),
        });
        expect(t2Res.status).toBe(201);

        // Sprawdź GET /api/tenders/upcoming
        const upcomingRes = await fetch(`${srv.baseUrl}/api/tenders/upcoming`, {
          headers: { Cookie: adminCookie },
        });
        expect(upcomingRes.status).toBe(200);
        const upcomingJson = await upcomingRes.json();
        expect(upcomingJson.badgeCount7d).toBe(1);
        expect(upcomingJson.upcoming30d).toHaveLength(2);
        expect(upcomingJson.upcoming30d[0].name).toBe('Przetarg Pilny 3d');

        // PM wyłącza własne powiadomienia o przetargach
        const prefRes = await fetch(`${srv.baseUrl}/api/auth/preferences`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: pmCookie },
          body: JSON.stringify({ tenderReminders: false }),
        });
        expect(prefRes.status).toBe(200);
        expect((await prefRes.json()).user.tenderReminders).toBe(false);

        // Preview wysyła tylko do admina
        const previewRes = await fetch(`${srv.baseUrl}/api/admin/tender-reminders/preview`, {
          method: 'POST',
          headers: { Cookie: adminCookie },
        });
        expect(previewRes.status).toBe(200);
        expect(sentEmails).toHaveLength(1);
        expect(sentEmails[0].to).toBe(adminUser.email);
        expect(sentEmails[0].text).not.toContain('987654');
        expect(sentEmails[0].text).not.toContain('987 654');
        expect(sentEmails[0].text).not.toContain('876543');
        expect(sentEmails[0].text).not.toContain('876 543');
        expect(sentEmails[0].html).not.toContain('987654');
        expect(sentEmails[0].html).not.toContain('876543');

        // Run-now wysyła tylko do admina (PM ma opt-out)
        sentEmails.length = 0;
        const run1Res = await fetch(`${srv.baseUrl}/api/admin/tender-reminders/run-now`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ force: false }),
        });
        expect(run1Res.status).toBe(200);
        const run1Json = await run1Res.json();
        expect(run1Json.sentCount).toBe(1);
        expect(sentEmails.map((m) => m.to)).toEqual([adminUser.email]);

        // Status pokazuje dane przebiegu
        const statusRes = await fetch(`${srv.baseUrl}/api/admin/tender-reminders/status`, {
          headers: { Cookie: adminCookie },
        });
        expect(statusRes.status).toBe(200);
        expect((await statusRes.json()).sentCount).toBe(1);

        // GET /api/state nie ujawnia tenderReminderState
        const stateRes = await fetch(`${srv.baseUrl}/api/state`, {
          headers: { Cookie: adminCookie },
        });
        const stateJson = await stateRes.json();
        expect(stateJson.state.tenderReminderState).toBeUndefined();

        // POST /api/state zachowuje serwerowy tenderReminderState
        const postState = await fetch(`${srv.baseUrl}/api/state`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            ...stateJson.state,
            tenderReminderState: { sentRecords: [] },
          }),
        });
        expect(postState.status).toBe(200);
      } finally {
        await srv.close();
      }

      // Restart serwera na tym samym dataDir — deduplikacja (tenderId, userId, N) musi przetrwać restart
      srv = await startServer({ dataDir });
      try {
        const loginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'admin@pracownia.pl', password: ADMIN_PASS }),
        });
        expect(loginRes.status).toBe(200);
        const adminCookie = extractSessionCookie(loginRes);

        sentEmails.length = 0;
        const runAfterRestart = await fetch(`${srv.baseUrl}/api/admin/tender-reminders/run-now`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ force: false }),
        });
        expect(runAfterRestart.status).toBe(200);
        const afterRestartJson = await runAfterRestart.json();
        expect(afterRestartJson.sentCount).toBe(0);
        expect(sentEmails).toHaveLength(0);
      } finally {
        await srv.close();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
