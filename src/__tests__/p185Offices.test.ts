import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';
import { createApp } from '../../server.js';
import {
  doesTaskMatchOfficeFilter,
  findOfficeUsage,
  getOfficeMailtoHref,
  getOfficeTelHref,
  isOfficeTaskEligible,
  matchesTaskOfficeSearch,
  resolveTaskOfficeInfo,
  validateImportedOffices,
  validateOfficesList,
} from '../utils/offices.js';
import type { OfficeRecord, Task } from '../types/index.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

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
    if (match) return raw.split(';')[0];
  }
  return '';
}

async function startTestServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p185-offices-'));
  const instance = await createApp({
    dataDir,
    appSecret: TEST_APP_SECRET,
    port: 0,
    isProduction: true,
    allowSelfRegistration: true,
    setupToken: '',
    googleSyncDisableTimers: true,
    backupWatchDisableTimers: true,
    diskWatchDisableTimers: true,
    remindersDisableTimers: true,
    weeklySummaryDisableTimers: true,
    trustedDevicesDisableTimers: true,
  });
  const httpServer = http.createServer(instance.app);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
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
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

describe('P185 — Urzędy i osoby w urzędach', () => {
  let ctx: Awaited<ReturnType<typeof startTestServer>> | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('waliduje listę urzędów i osób kontaktowych (unikalność nazw, e-mail, __proto__)', () => {
    const valid = validateOfficesList([
      {
        id: 'off-1',
        name: 'Urząd Miasta Krakowa',
        address: 'pl. Wszystkich Świętych 3-4',
        phone: '+48 12 616 12 00',
        email: 'umk@krakow.pl',
        contacts: [
          {
            id: 'oc-1',
            name: 'Anna Nowak',
            position: 'Inspektor',
            phone: '+48 12 616 12 01',
            email: 'anna.nowak@krakow.pl',
          },
        ],
      },
    ]);
    expect(valid.ok).toBe(true);
    expect(valid.offices).toHaveLength(1);
    expect(valid.offices[0].contacts).toHaveLength(1);

    const emptyName = validateOfficesList([{ id: 'off-1', name: '   ', contacts: [] }]);
    expect(emptyName.ok).toBe(false);

    const duplicateName = validateOfficesList([
      { id: 'off-1', name: 'Starostwo Powiatowe', contacts: [] },
      { id: 'off-2', name: 'starostwo   powiatowe', contacts: [] },
    ]);
    expect(duplicateName.ok).toBe(false);

    const badEmail = validateOfficesList([
      { id: 'off-1', name: 'PINB', email: 'nie-email', contacts: [] },
    ]);
    expect(badEmail.ok).toBe(false);

    const badContact = validateOfficesList([
      { id: 'off-1', name: 'PINB', contacts: [{ id: 'oc-1', name: '' }] },
    ]);
    expect(badContact.ok).toBe(false);

    const protoObj = JSON.parse('{"id":"off-1","name":"Test","__proto__":{"polluted":true}}');
    const protoCheck = validateOfficesList([protoObj]);
    expect(protoCheck.ok).toBe(false);

    expect(validateImportedOffices(undefined)).toBeNull();
    expect(validateImportedOffices('invalid')).not.toBeNull();
  });

  it('bezpiecznie tworzy linki tel: i mailto: oraz sprawdza kwalifikację typów zadań', () => {
    expect(getOfficeTelHref('+48 12 345 67 89')).toBe('tel:+48123456789');
    expect(getOfficeTelHref('javascript:alert(1)')).toBe('tel:1');
    expect(getOfficeTelHref('brak numeru')).toBeNull();

    expect(getOfficeMailtoHref('jan.kowalski@urzad.gov.pl')).toBe(
      'mailto:jan.kowalski@urzad.gov.pl'
    );
    expect(getOfficeMailtoHref('javascript:alert(1)')).toBeNull();
    expect(getOfficeMailtoHref('bad@mail\ncc:x@y.pl')).toBeNull();

    expect(isOfficeTaskEligible({ type: 'urzad', isOfficialDeadline: false })).toBe(true);
    expect(isOfficeTaskEligible({ type: 'uzgodnienia', isOfficialDeadline: false })).toBe(true);
    expect(isOfficeTaskEligible({ type: 'rysunek', isOfficialDeadline: true })).toBe(true);
    expect(isOfficeTaskEligible({ type: 'rysunek', isOfficialDeadline: false })).toBe(false);
  });

  it('filtruje zadania wg urzędu i wyszukuje po nazwie urzędu oraz osobie kontaktowej', () => {
    const offices: OfficeRecord[] = [
      {
        id: 'off-1',
        name: 'Urząd Dzielnicy Mokotów',
        contacts: [{ id: 'oc-1', name: 'Katarzyna Zielińska', position: 'Naczelnik' }],
      },
      {
        id: 'off-2',
        name: 'Konserwator Zabytków',
        contacts: [{ id: 'oc-2', name: 'Marek Wiśniewski' }],
      },
    ];
    const tasks: Array<Pick<Task, 'id' | 'officeId' | 'officeContactId'>> = [
      { id: 't1', officeId: 'off-1', officeContactId: 'oc-1' },
      { id: 't2', officeId: 'off-2', officeContactId: 'oc-2' },
      { id: 't3' },
    ];

    expect(tasks.filter((t) => doesTaskMatchOfficeFilter(t, 'all')).map((t) => t.id)).toEqual([
      't1',
      't2',
      't3',
    ]);
    expect(tasks.filter((t) => doesTaskMatchOfficeFilter(t, 'off-1')).map((t) => t.id)).toEqual([
      't1',
    ]);

    expect(matchesTaskOfficeSearch(tasks[0], 'mokotów', offices)).toBe(true);
    expect(matchesTaskOfficeSearch(tasks[0], 'zielińska', offices)).toBe(true);
    expect(matchesTaskOfficeSearch(tasks[0], 'wiśniewski', offices)).toBe(false);
    expect(matchesTaskOfficeSearch(tasks[2], 'mokotów', offices)).toBe(false);

    const resolved = resolveTaskOfficeInfo(tasks[0], offices);
    expect(resolved.office?.name).toBe('Urząd Dzielnicy Mokotów');
    expect(resolved.contact?.name).toBe('Katarzyna Zielińska');

    const usage = findOfficeUsage('off-1', { tasks });
    expect(usage.tasksCount).toBe(1);
    expect(usage.totalCount).toBe(1);
  });

  it('egzekwuje uprawnienia, ochronę przed usunięciem, zachowanie przypisania przy zmianie typu i import/eksport stanu', async () => {
    ctx = await startTestServer();

    // 1. Setup admin
    const adminSetupRes = await fetch(`${ctx.baseUrl}/api/auth/setup-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Admin P185',
        email: 'admin.p185@example.pl',
        roleTitle: 'Architekt',
        password: 'StrongPassword2026!',
      }),
    });
    expect(adminSetupRes.status).toBe(200);
    const adminCookie = extractSessionCookie(adminSetupRes);
    expect(adminCookie).toBeTruthy();

    // 2. Register and approve regular user
    const userRegRes = await fetch(`${ctx.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Pracownik P185',
        email: 'user.p185@example.pl',
        department: 'Asystent',
        password: 'Krakow-Arch-8472!',
      }),
    });
    expect(userRegRes.status).toBe(200);

    const adminStateForUsers = await fetch(`${ctx.baseUrl}/api/state`, {
      headers: { Cookie: adminCookie },
    });
    const adminStateUsersJson = await adminStateForUsers.json();
    const pendingUser = (adminStateUsersJson.state.users || []).find(
      (u: any) => u.email === 'user.p185@example.pl'
    );
    expect(pendingUser?.id).toBeTruthy();

    const approveRes = await fetch(`${ctx.baseUrl}/api/users/${pendingUser.id}/approve`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    expect(approveRes.status).toBe(200);

    const userLoginRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'user.p185@example.pl',
        password: 'Krakow-Arch-8472!',
      }),
    });
    expect(userLoginRes.status).toBe(200);
    const userCookie = extractSessionCookie(userLoginRes);

    // 3. Non-admin cannot modify offices dictionary
    const forbiddenRes = await fetch(`${ctx.baseUrl}/api/admin/variables`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: userCookie },
      body: JSON.stringify({
        offices: [{ id: 'off-x', name: 'Nieuprawniony', contacts: [] }],
      }),
    });
    expect(forbiddenRes.status).toBe(403);

    // 4. Admin creates an office with a contact
    const officeList = [
      {
        id: 'off-p185-1',
        name: 'Urząd Miasta Gdańska',
        address: 'ul. Nowe Ogrody 8/12',
        phone: '+48 58 323 60 00',
        email: 'umg@gdansk.gda.pl',
        contacts: [
          {
            id: 'oc-p185-1',
            name: 'Piotr Kowalczyk',
            position: 'Główny Specjalista',
            phone: '+48 58 323 61 00',
            email: 'p.kowalczyk@gdansk.gda.pl',
          },
        ],
      },
    ];
    const saveVarsRes = await fetch(`${ctx.baseUrl}/api/admin/variables`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ offices: officeList }),
    });
    expect(saveVarsRes.status).toBe(200);

    // 5. Create project + task assigned to office
    const projRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt P185',
        startDate: '2026-05-01',
        dueDate: '2026-06-30',
        durationDays: 60,
      }),
    });
    expect(projRes.status).toBe(201);
    const { project } = await projRes.json();

    // Invalid officeId -> 400
    const badOfficeTaskRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId: project.id,
        title: 'Zły urząd',
        type: 'urzad',
        startDate: '2026-05-05',
        dueDate: '2026-05-10',
        officeId: 'non-existent',
      }),
    });
    expect(badOfficeTaskRes.status).toBe(400);

    // Invalid contactId -> 400
    const badContactTaskRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId: project.id,
        title: 'Zła osoba',
        type: 'urzad',
        startDate: '2026-05-05',
        dueDate: '2026-05-10',
        officeId: 'off-p185-1',
        officeContactId: 'non-existent-contact',
      }),
    });
    expect(badContactTaskRes.status).toBe(400);

    // Valid task creation
    const taskRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId: project.id,
        title: 'Pozwolenie na budowę',
        type: 'urzad',
        isOfficialDeadline: true,
        startDate: '2026-05-05',
        dueDate: '2026-05-20',
        officeId: 'off-p185-1',
        officeContactId: 'oc-p185-1',
      }),
    });
    expect(taskRes.status).toBe(201);
    const { task } = await taskRes.json();
    expect(task.officeId).toBe('off-p185-1');
    expect(task.officeContactId).toBe('oc-p185-1');

    // 6. Changing task type to rysunek keeps office assignment
    const changeTypeRes = await fetch(`${ctx.baseUrl}/api/tasks/${task.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ type: 'rysunek', isOfficialDeadline: false }),
    });
    expect(changeTypeRes.status).toBe(200);
    const { task: changedTask } = await changeTypeRes.json();
    expect(changedTask.type).toBe('rysunek');
    expect(changedTask.officeId).toBe('off-p185-1');
    expect(changedTask.officeContactId).toBe('oc-p185-1');

    // 7. Deleting office while assigned to task -> 409 with tasksCount
    const deleteInUseRes = await fetch(`${ctx.baseUrl}/api/admin/variables`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ offices: [] }),
    });
    expect(deleteInUseRes.status).toBe(409);
    const conflictJson = await deleteInUseRes.json();
    expect(conflictJson.field).toBe('offices');
    expect(conflictJson.tasksCount).toBe(1);

    // 8. Export/Import via /api/state preserves variables.offices
    const stateRes = await fetch(`${ctx.baseUrl}/api/state`, {
      headers: { Cookie: adminCookie },
    });
    expect(stateRes.status).toBe(200);
    const stateJson = await stateRes.json();
    expect(stateJson.state.variables.offices).toHaveLength(1);
    expect(stateJson.state.variables.offices[0].name).toBe('Urząd Miasta Gdańska');

    const importBadRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        ...stateJson.state,
        variables: {
          ...stateJson.state.variables,
          offices: [{ id: 'dup', name: '', contacts: [] }],
        },
      }),
    });
    expect(importBadRes.status).toBe(400);
    const importBadJson = await importBadRes.json();
    expect(String(importBadJson.error || '')).toContain('variables.offices');

    const importGoodRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify(stateJson.state),
    });
    expect(importGoodRes.status).toBe(200);

    const stateAfterRes = await fetch(`${ctx.baseUrl}/api/state`, {
      headers: { Cookie: adminCookie },
    });
    const stateAfterJson = await stateAfterRes.json();
    expect(stateAfterJson.state.variables.offices).toHaveLength(1);
    expect(stateAfterJson.state.variables.offices[0].contacts[0].name).toBe('Piotr Kowalczyk');

    // 9. Unlinking task allows deleting office
    const unlinkRes = await fetch(`${ctx.baseUrl}/api/tasks/${task.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ officeId: '', officeContactId: '' }),
    });
    expect(unlinkRes.status).toBe(200);
    const { task: unlinkedTask } = await unlinkRes.json();
    expect(unlinkedTask.officeId).toBeUndefined();
    expect(unlinkedTask.officeContactId).toBeUndefined();

    const deleteAfterUnlinkRes = await fetch(`${ctx.baseUrl}/api/admin/variables`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ offices: [] }),
    });
    expect(deleteAfterUnlinkRes.status).toBe(200);
  });
});
