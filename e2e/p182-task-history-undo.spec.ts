import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';

const ADMIN_EMAIL = 'admin-p182@pracownia.pl';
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
      // serwer startuje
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

test.describe.serial('P182: Cofanie zmian w historii zadania (E2E + axe)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let taskTitle = 'Zadanie P182 do cofnięcia';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p182-'));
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
        name: 'Administrator P182',
        email: ADMIN_EMAIL,
        department: 'Architektura',
        password: ADMIN_PASS,
      }),
    });
    expect(setupRes.status).toBe(200);
    const cookie = extractCookie(setupRes);

    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Projekt P182 E2E',
        startDate: '2026-04-01',
        dueDate: '2026-06-30',
        durationDays: 90,
      }),
    });
    expect(projRes.status).toBe(201);
    const { project } = await projRes.json();

    const taskRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        projectId: project.id,
        title: taskTitle,
        type: 'projekt',
        priority: 'normal',
        status: 'to_do',
        progress: 0,
        startDate: '2026-04-10',
        dueDate: '2026-04-20',
        durationDays: 10,
      }),
    });
    expect(taskRes.status).toBe(201);
  });

  test.afterAll(async () => {
    if (serverProc) {
      serverProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
    }
    if (tempDataDir) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('zmiana statusu -> okno potwierdzenia (axe) -> cofnięcie -> przekreślony wpis po przeładowaniu', async ({ page }) => {
    await loginThroughUi(page, baseUrl);

    // Przejdź do widoku zadań (Lista)
    await page.getByRole('button', { name: 'Zadania', exact: true }).click();
    await page.getByText(taskTitle).first().click();

    const drawer = page.getByRole('dialog');
    await expect(drawer).toBeVisible();

    const statusSelect = drawer.getByLabel(/Status zadania/i);
    await statusSelect.selectOption('in_progress');

    const historyList = drawer.getByTestId('task-history-list');
    await expect(historyList).toBeVisible();
    const undoBtn = historyList.getByTestId('task-history-undo-btn').first();
    await expect(undoBtn).toBeVisible();
    await undoBtn.click();

    const confirmModal = page.getByTestId('undo-task-change-modal');
    await expect(confirmModal).toBeVisible();
    await expect(confirmModal).toContainText('Status');

    const axeResults = await new AxeBuilder({ page })
      .include('[data-testid="undo-task-change-modal"]')
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    const severe = axeResults.violations.filter(
      (v) => v.impact === 'serious' || v.impact === 'critical'
    );
    expect(severe, JSON.stringify(severe, null, 2)).toHaveLength(0);

    await confirmModal.getByTestId('undo-confirm-btn').click();
    await expect(confirmModal).toBeHidden();

    // Status cofnięty, wpis przekreślony i oznaczony tekstem „Cofnięte przez ...”
    await expect(statusSelect).toHaveValue('to_do');
    const historyItem = historyList.getByTestId('task-history-item').first();
    await expect(historyItem).toHaveAttribute('data-undone', 'true');
    await expect(historyItem.getByTestId('task-history-undone-label')).toContainText(
      'Cofnięte przez Administrator P182'
    );
    await expect(historyItem.getByTestId('task-history-undo-btn')).toHaveCount(0);

    // Weryfikacja trwałości po przeładowaniu
    await page.reload();
    await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
    await page.getByRole('button', { name: 'Zadania', exact: true }).click();
    await page.getByText(taskTitle).first().click();

    const reloadedDrawer = page.getByRole('dialog');
    await expect(reloadedDrawer.getByLabel(/Status zadania/i)).toHaveValue('to_do');
    const reloadedItem = reloadedDrawer
      .getByTestId('task-history-list')
      .getByTestId('task-history-item')
      .first();
    await expect(reloadedItem).toHaveAttribute('data-undone', 'true');
    await expect(reloadedItem.getByTestId('task-history-undone-label')).toContainText(
      'Cofnięte przez Administrator P182'
    );
    const struckText = reloadedItem.locator('p.line-through').first();
    await expect(struckText).toBeVisible();
  });
});
