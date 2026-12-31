import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';

const ADMIN_EMAIL = 'admin-p180@pracownia.pl';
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

test.describe.serial('P180: Ręczna zmiana statusu przy 100% postępu (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let leafTaskId = '';
  let leafTaskCode = '';
  let parentTaskId = '';
  let parentTaskCode = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p180-'));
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
        name: 'Administrator P180',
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
        name: 'Projekt P180 E2E',
        ownerId: adminId,
        status: 'active',
        startDate: '2026-04-01',
        dueDate: '2026-04-10',
        durationDays: 9,
      }),
    });
    if (!projRes.ok) throw new Error(`create project failed: ${projRes.status}`);
    const projectId = (await projRes.json()).project.id as string;

    const leafRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId,
        title: 'Zadanie liść 100%',
        status: 'done',
        progress: 100,
        startDate: '2026-04-01',
        dueDate: '2026-04-05',
        durationDays: 4,
      }),
    });
    if (!leafRes.ok) throw new Error(`create leaf failed: ${leafRes.status}`);
    const leaf = (await leafRes.json()).task;
    leafTaskId = leaf.id;
    leafTaskCode = leaf.code;

    const parentRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId,
        title: 'Zadanie rodzic 100%',
        status: 'in_progress',
        progress: 0,
        startDate: '2026-04-01',
        dueDate: '2026-04-06',
        durationDays: 5,
      }),
    });
    if (!parentRes.ok) throw new Error(`create parent failed: ${parentRes.status}`);
    const parent = (await parentRes.json()).task;
    parentTaskId = parent.id;
    parentTaskCode = parent.code;

    const subRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId,
        parentId: parentTaskId,
        title: 'Podzadanie ukończone',
        status: 'in_progress',
        progress: 50,
        startDate: '2026-04-01',
        dueDate: '2026-04-03',
        durationDays: 2,
      }),
    });
    if (!subRes.ok) throw new Error(`create sub failed: ${subRes.status}`);
    const subId = (await subRes.json()).task.id as string;

    await fetch(`${baseUrl}/api/tasks/${subId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ progress: 100 }),
    });
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill();
    }
    if (tempDataDir && fs.existsSync(tempDataDir)) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('zmiana statusu z done na in_progress utrzymuje się po przeładowaniu (liść = 99%, rodzic = 99%)', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl);

    const mainNav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await mainNav.getByRole('button', { name: 'Zadania' }).click();
    await page.getByRole('button', { name: /Wyróżnik: Ukończone/i }).click();

    // 1. Liść 100% -> ręcznie in_progress -> postęp spada do 99%
    const leafRow = page.locator(`[data-testid="task-list-row"][data-task-id="${leafTaskId}"]`);
    await expect(leafRow).toBeVisible();
    await leafRow.locator('button').first().click();

    const leafDrawer = page.locator('[role="dialog"]').filter({ hasText: leafTaskCode });
    await expect(leafDrawer).toBeVisible();
    const leafStatusSelect = leafDrawer.getByLabel('Status zadania');
    await expect(leafStatusSelect).toHaveValue('done');
    await leafStatusSelect.selectOption('in_progress');
    await expect(leafStatusSelect).toHaveValue('in_progress');
    await expect(leafDrawer.locator('input[type="range"]')).toHaveValue('99');
    await leafDrawer.getByRole('button', { name: 'Zamknij panel szczegółów' }).click();

    // 2. Rodzic (podzadania ukończone) -> ręcznie in_progress -> postęp spada do 99%
    const parentRow = page.locator(`[data-testid="task-list-row"][data-task-id="${parentTaskId}"]`);
    await expect(parentRow).toBeVisible();
    await parentRow.locator('button').first().click();

    const parentDrawer = page.locator('[role="dialog"]').filter({ hasText: parentTaskCode });
    await expect(parentDrawer).toBeVisible();
    const parentStatusSelect = parentDrawer.getByLabel('Status zadania');
    await expect(parentStatusSelect).toHaveValue('done');
    await parentStatusSelect.selectOption('in_progress');
    await expect(parentStatusSelect).toHaveValue('in_progress');
    await expect(parentDrawer).toContainText('99%');

    // 3. Przeładowanie strony: oba statusy pozostają in_progress
    await page.reload();
    await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
    await mainNav.getByRole('button', { name: 'Zadania' }).click();

    await page.locator(`[data-testid="task-list-row"][data-task-id="${leafTaskId}"]`).locator('button').first().click();
    const leafDrawerAfter = page.locator('[role="dialog"]').filter({ hasText: leafTaskCode });
    await expect(leafDrawerAfter.getByLabel('Status zadania')).toHaveValue('in_progress');
    await expect(leafDrawerAfter.locator('input[type="range"]')).toHaveValue('99');
    await leafDrawerAfter.getByRole('button', { name: 'Zamknij panel szczegółów' }).click();

    await page.locator(`[data-testid="task-list-row"][data-task-id="${parentTaskId}"]`).locator('button').first().click();
    const parentDrawerAfter = page.locator('[role="dialog"]').filter({ hasText: parentTaskCode });
    await expect(parentDrawerAfter.getByLabel('Status zadania')).toHaveValue('in_progress');
    await expect(parentDrawerAfter).toContainText('99%');
  });
});
