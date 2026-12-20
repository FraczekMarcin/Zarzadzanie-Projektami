import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { createApp, CreateAppOptions } from '../../server.js';
import {
  NEW_PROJECT_CLIENT_REQUIRED_ERROR,
  NEW_PROJECT_DUE_DATE_REQUIRED_ERROR,
  validateNewProjectRequiredFields,
} from '../utils/projectMeta.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ADMIN_PASS = 'Księżyc-Wiosna-2026!X';
const DEV_PASS = 'Jastrząb-Chmura-2026!Y';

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
  const dataDir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p128-'));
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

async function setupAdmin(baseUrl: string): Promise<{ cookie: string }> {
  const res = await fetch(`${baseUrl}/api/auth/setup-admin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Admin P128',
      email: 'admin.p128@pracownia.pl',
      password: ADMIN_PASS,
    }),
  });
  if (!res.ok) {
    throw new Error(`setup-admin failed: ${res.status}`);
  }
  return { cookie: extractSessionCookie(res) };
}

async function createAndLoginDev(baseUrl: string, adminCookie: string): Promise<{ cookie: string }> {
  const createRes = await fetch(`${baseUrl}/api/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({
      name: 'Projektant P128',
      email: 'dev.p128@pracownia.pl',
      role: 'developer',
      password: DEV_PASS,
    }),
  });
  if (!createRes.ok) {
    throw new Error(`create dev failed: ${createRes.status} ${await createRes.text()}`);
  }
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'dev.p128@pracownia.pl',
      password: DEV_PASS,
    }),
  });
  if (!loginRes.ok) {
    throw new Error(`login dev failed: ${loginRes.status}`);
  }
  return { cookie: extractSessionCookie(loginRes) };
}

describe('P128: Nowy projekt — wymagany zamawiający i data zakończenia', () => {
  let ctx: TestServerContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('walidacja jednostkowa validateNewProjectRequiredFields (klient i serwer)', () => {
    expect(validateNewProjectRequiredFields({})).toEqual({
      clientId: NEW_PROJECT_CLIENT_REQUIRED_ERROR,
      dueDate: NEW_PROJECT_DUE_DATE_REQUIRED_ERROR,
    });

    expect(
      validateNewProjectRequiredFields({ clientId: '   ', dueDate: '' })
    ).toEqual({
      clientId: 'Wybierz zamawiającego.',
      dueDate: 'Podaj datę zakończenia projektu.',
    });

    expect(
      validateNewProjectRequiredFields({ clientId: 'cli-1', dueDate: '2026-02-31' })
    ).toEqual({
      dueDate: 'Podaj datę zakończenia projektu.',
    });

    expect(
      validateNewProjectRequiredFields({ clientId: 'cli-1', dueDate: '12-10-2026' })
    ).toEqual({
      dueDate: 'Podaj datę zakończenia projektu.',
    });

    expect(
      validateNewProjectRequiredFields({ clientId: '', dueDate: '2026-12-31' })
    ).toEqual({
      clientId: 'Wybierz zamawiającego.',
    });

    expect(
      validateNewProjectRequiredFields({ clientId: 'cli-1', dueDate: '2026-12-31' })
    ).toEqual({});
  });

  it('POST /api/projects wymusza zamawiającego i datę zakończenia wyłącznie dla creationSource="form" i nie psuje pozostałych ścieżek', async () => {
    ctx = await startServer();
    const { cookie: adminCookie } = await setupAdmin(ctx.baseUrl);
    const { cookie: devCookie } = await createAndLoginDev(ctx.baseUrl, adminCookie);

    const clientRes = await fetch(`${ctx.baseUrl}/api/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Gmina Testowa P128',
        kind: 'public',
        isActive: true,
      }),
    });
    expect(clientRes.status).toBe(201);
    const clientId = (await clientRes.json()).client.id as string;

    // 1. Formularz bez zamawiającego -> 400
    const missingClientRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        creationSource: 'form',
        name: 'Bez zamawiającego',
        dueDate: '2026-12-31',
      }),
    });
    expect(missingClientRes.status).toBe(400);
    expect(await missingClientRes.json()).toEqual({
      error: 'Wybierz zamawiającego.',
      field: 'clientId',
    });

    // 2. Formularz bez daty zakończenia -> 400
    const missingDueRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        creationSource: 'form',
        name: 'Bez daty',
        clientId,
        dueDate: '',
      }),
    });
    expect(missingDueRes.status).toBe(400);
    expect(await missingDueRes.json()).toEqual({
      error: 'Podaj datę zakończenia projektu.',
      field: 'dueDate',
    });

    // 3. Formularz z nieprawidłową datą zakończenia -> 400
    const invalidDueRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        creationSource: 'form',
        name: 'Zła data',
        clientId,
        dueDate: '2026-02-30',
      }),
    });
    expect(invalidDueRes.status).toBe(400);
    expect(await invalidDueRes.json()).toEqual({
      error: 'Podaj datę zakończenia projektu.',
      field: 'dueDate',
    });

    // 4. Formularz z nieistniejącym zamawiającym -> 400
    const badClientRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        creationSource: 'form',
        name: 'Obcy zamawiający',
        clientId: 'nie-istnieje',
        dueDate: '2026-12-31',
      }),
    });
    expect(badClientRes.status).toBe(400);
    expect(await badClientRes.json()).toMatchObject({ field: 'clientId' });

    // 5. Poprawne utworzenie projektu z formularza (admin) -> 201
    const okFormRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        creationSource: 'form',
        name: 'Projekt Kompletny P128',
        clientId,
        dueDate: '2027-03-15',
      }),
    });
    expect(okFormRes.status).toBe(201);
    const okFormData = await okFormRes.json();
    expect(okFormData.project.clientId).toBe(clientId);
    expect(okFormData.project.clientName).toBe('Gmina Testowa P128');
    expect(okFormData.project.dueDate).toBe('2027-03-15');
    expect(okFormData.project.creationSource).toBeUndefined();

    // 6. Poprawne utworzenie projektu z formularza przez developera (bez finance.edit) -> 201 i zachowana filtracja odpowiedzi
    const devFormRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: devCookie },
      body: JSON.stringify({
        creationSource: 'form',
        name: 'Projekt Developera P128',
        clientId,
        dueDate: '2027-04-01',
      }),
    });
    expect(devFormRes.status).toBe(201);
    const devFormData = await devFormRes.json();
    expect(devFormData.project.clientId).toBeUndefined();

    const adminStateAfterDev = await (
      await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: adminCookie } })
    ).json();
    const savedDevProj = adminStateAfterDev.state.projects.find(
      (p: any) => p.id === devFormData.project.id
    );
    expect(savedDevProj.clientId).toBe(clientId);
    expect(savedDevProj.clientName).toBe('Gmina Testowa P128');
    expect(savedDevProj.dueDate).toBe('2027-04-01');

    // 7. Ścieżka bez creationSource (np. API / starsze skrypty / szablon) nadal pozwala pominąć clientId i dueDate -> 201
    const legacyApiRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Bez Formularza',
      }),
    });
    expect(legacyApiRes.status).toBe(201);
    const legacyProj = (await legacyApiRes.json()).project;
    expect(legacyProj.clientId).toBeUndefined();

    // 8. Edycja istniejącego projektu bez zamawiającego nadal działa -> 200
    const patchRes = await fetch(`${ctx.baseUrl}/api/projects/${legacyProj.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        description: 'Zaktualizowany opis projektu bez zamawiającego',
      }),
    });
    expect(patchRes.status).toBe(200);
  });
});
