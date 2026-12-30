import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';

const ADMIN_EMAIL = 'admin-p183@pracownia.pl';
const ADMIN_PASS = 'StrongPassword-2026!';

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Nie udało się znaleźć wolnego portu')));
        return;
      }
      const { port } = addr;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

async function waitForServerReady(baseUrl: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // serwer jeszcze startuje
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Serwer nie odpowiedział w wymaganym czasie');
}

function extractCookie(res: Response): string {
  const getSetCookie = (res.headers as any).getSetCookie;
  const setCookies: string[] =
    typeof getSetCookie === 'function'
      ? getSetCookie.call(res.headers)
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

async function loginThroughUi(page: Page, baseUrl: string): Promise<void> {
  await page.goto(baseUrl);
  await expect(page.getByRole('button', { name: 'Zaloguj do pracowni' })).toBeVisible();
  await page.getByLabel(/Adres e-mail/i).fill(ADMIN_EMAIL);
  await page.getByLabel(/Hasło dostępu/i).fill(ADMIN_PASS);
  await page.getByRole('button', { name: 'Zaloguj do pracowni' }).click();
  await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
}

test.describe.serial('P183: limit 99% dla niezakończonego zadania nadrzędnego (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let parentTaskId = '';
  let parentTaskCode = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p183-'));
    const port = await findFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    const appSecret = crypto.randomBytes(32).toString('hex');

    serverProc = spawn('node', ['dist/server.js'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: 'production',
        PORT: String(port),
        DATA_DIR: tempDataDir,
        APP_SECRET: appSecret,
      },
      stdio: 'ignore',
    });

    await waitForServerReady(baseUrl);

    const setupRes = await fetch(`${baseUrl}/api/auth/setup-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Administrator P183',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);
    const adminCookie = extractCookie(setupRes);
    const adminId = (await setupRes.json()).user.id as string;

    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt P183 E2E',
        ownerId: adminId,
        status: 'active',
        startDate: '2026-04-01',
        dueDate: '2026-04-20',
        durationDays: 19,
      }),
    });
    if (!projRes.ok) throw new Error(`create project failed: ${projRes.status}`);
    const projectId = (await projRes.json()).project.id as string;

    const parentRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId,
        title: 'Zadanie nadrzędne P183',
        status: 'in_progress',
        progress: 0,
        startDate: '2026-04-01',
        dueDate: '2026-04-10',
        durationDays: 9,
      }),
    });
    if (!parentRes.ok) throw new Error(`create parent failed: ${parentRes.status}`);
    const parent = (await parentRes.json()).task;
    parentTaskId = parent.id;
    parentTaskCode = parent.code;

    const sub1Res = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId,
        parentId: parentTaskId,
        title: 'Podzadanie P183 A',
        status: 'done',
        progress: 100,
        startDate: '2026-04-01',
        dueDate: '2026-04-04',
        durationDays: 3,
      }),
    });
    if (!sub1Res.ok) throw new Error(`create sub1 failed: ${sub1Res.status}`);

    const sub2Res = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId,
        parentId: parentTaskId,
        title: 'Podzadanie P183 B',
        status: 'in_progress',
        progress: 50,
        startDate: '2026-04-05',
        dueDate: '2026-04-08',
        durationDays: 3,
      }),
    });
    if (!sub2Res.ok) throw new Error(`create sub2 failed: ${sub2Res.status}`);
    const sub2Id = (await sub2Res.json()).task.id as string;

    // Ukończenie drugiego podzadania automatycznie zamyka rodzica (done, 100%)
    const finishRes = await fetch(`${baseUrl}/api/tasks/${sub2Id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ progress: 100 }),
    });
    if (!finishRes.ok) throw new Error(`finish sub2 failed: ${finishRes.status}`);
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill();
    }
    if (tempDataDir && fs.existsSync(tempDataDir)) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('zmiana statusu rodzica z ukończonymi podzadaniami na in_progress daje 99% i utrzymuje się po przeładowaniu', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl);

    const mainNav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await mainNav.getByRole('button', { name: 'Zadania' }).click();

    const parentRow = page.locator(`[data-testid="task-list-row"][data-task-id="${parentTaskId}"]`);
    await expect(parentRow).toBeVisible();
    await parentRow.locator('button').first().click();

    const drawer = page.locator('[role="dialog"]').filter({ hasText: parentTaskCode });
    await expect(drawer).toBeVisible();

    const statusSelect = drawer.getByLabel('Status zadania');
    const progressSlider = drawer.locator('input[type="range"]');

    await expect(statusSelect).toHaveValue('done');
    await expect(progressSlider).toBeDisabled();
    await expect(progressSlider).toHaveValue('100');
    await expect(drawer).toContainText('Wyliczany z podzadań');

    await statusSelect.selectOption('in_progress');
    await expect(statusSelect).toHaveValue('in_progress');
    await expect(progressSlider).toBeDisabled();
    await expect(progressSlider).toHaveValue('99');
    await expect(drawer).toContainText('99%');
    await expect(drawer).toContainText('Wyliczany z podzadań');

    await page.reload();
    await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
    await mainNav.getByRole('button', { name: 'Zadania' }).click();

    await page
      .locator(`[data-testid="task-list-row"][data-task-id="${parentTaskId}"]`)
      .locator('button')
      .first()
      .click();

    const drawerAfter = page.locator('[role="dialog"]').filter({ hasText: parentTaskCode });
    await expect(drawerAfter).toBeVisible();
    await expect(drawerAfter.getByLabel('Status zadania')).toHaveValue('in_progress');
    await expect(drawerAfter.locator('input[type="range"]')).toBeDisabled();
    await expect(drawerAfter.locator('input[type="range"]')).toHaveValue('99');
    await expect(drawerAfter).toContainText('99%');
    await expect(drawerAfter).toContainText('Wyliczany z podzadań');
  });
});
