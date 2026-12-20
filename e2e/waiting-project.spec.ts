import { test, expect, Page } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p106.e2e@example.pl';
const ADMIN_PASS = 'Oczekujacy-Projekt-2026!';

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Nie udało się przydzielić portu TCP')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForServerReady(baseUrl: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // Serwer startuje
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Serwer E2E P106 nie odpowiedział na ${baseUrl}/api/health`);
}

function extractCookie(res: Response): string {
  const anyHeaders = res.headers as unknown as { getSetCookie?: () => string[] };
  const setCookies =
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

function addDaysInWarsaw(deltaDays: number): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Warsaw',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const y = Number(parts.find((p) => p.type === 'year')?.value || '2026');
  const m = Number(parts.find((p) => p.type === 'month')?.value || '01');
  const d = Number(parts.find((p) => p.type === 'day')?.value || '01');
  const utc = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return utc.toISOString().slice(0, 10);
}

async function loginThroughUi(page: Page, baseUrl: string): Promise<void> {
  await page.goto(baseUrl);
  await expect(page.getByRole('button', { name: 'Zaloguj do pracowni' })).toBeVisible();
  await page.getByLabel(/Adres e-mail/i).fill(ADMIN_EMAIL);
  await page.getByLabel(/Hasło dostępu/i).fill(ADMIN_PASS);
  await page.getByRole('button', { name: 'Zaloguj do pracowni' }).click();
  await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
}

test.describe.serial('P106: Stan projektu Oczekujący i automatyczna aktywacja > 1% (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let waitingProjectId = '';
  let waitingProjectKey = '';

  const PROJ_WAIT_NAME = 'Projekt Oczekujący E2E P106';
  const TASK_NAME = 'Zadanie startowe P106';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p106-'));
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
        name: 'Administrator P106',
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
        name: PROJ_WAIT_NAME,
        ownerId: adminId,
        status: 'waiting',
        priority: 'normal',
        startDate: '2026-01-01',
        dueDate: '2026-01-20',
        durationDays: 20,
      }),
    });
    if (!projRes.ok) throw new Error(`create project failed: ${projRes.status}`);
    const createdWaitingProject = (await projRes.json()).project;
    waitingProjectId = createdWaitingProject.id;
    waitingProjectKey = createdWaitingProject.key;

    const taskRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId: waitingProjectId,
        title: TASK_NAME,
        status: 'to_do',
        progress: 0,
        startDate: '2026-01-02',
        dueDate: '2026-01-10',
      }),
    });
    if (!taskRes.ok) throw new Error(`create task failed: ${taskRes.status}`);
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
    }
    if (tempDataDir) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('projekt w stanie Oczekujący nie liczy czasu, a po przekroczeniu 1% postępu automatycznie staje się Aktywny', async ({ page }) => {
    const todayWarsaw = addDaysInWarsaw(0);
    const expectedDueWarsaw = addDaysInWarsaw(19);

    await loginThroughUi(page, baseUrl);
    await page.getByRole('button', { name: 'Projekty', exact: true }).click();
    await page.getByRole('button', { name: `Otwórz projekt ${waitingProjectKey}` }).click();

    // 1. W pasku roboczym projekt Oczekujący pokazuje "Termin po rozpoczęciu (20 dni)" i nie pokazuje licznika dni
    await expect(page.getByTestId('project-waiting-deadline')).toContainText('Termin po rozpoczęciu (20 dni)');
    await expect(page.getByTestId('project-deadline-counter')).toHaveCount(0);

    // 2. W widoku Projekty filtr stanu działa dla "Oczekujący", a kafelek pokazuje status i brak odliczania
    await page.getByRole('button', { name: 'Projekty', exact: true }).click();
    await page.locator('#projects-status-filter').selectOption('waiting');

    const tile = page.locator(`[data-testid="project-tile"][data-project-id="${waitingProjectId}"]`);
    await expect(tile).toBeVisible();
    await expect(tile.getByText('Oczekujący', { exact: true })).toBeVisible();
    await expect(tile.getByTestId('project-waiting-deadline')).toHaveText('Termin po rozpoczęciu (20 dni)');
    await expect(tile.getByTestId('project-deadline-counter')).toHaveCount(0);

    await page.locator('#projects-status-filter').selectOption('all');

    // 3. Zmień postęp zadania na 10% (> 1%) w widoku Zadania
    await page.getByRole('button', { name: 'Zadania', exact: true }).click();
    await page.getByRole('button', { name: TASK_NAME }).click();

    const taskDrawer = page.getByRole('dialog', { name: TASK_NAME });
    await expect(taskDrawer).toBeVisible();

    const patchTaskPromise = page.waitForResponse(
      (res) => res.url().includes('/api/tasks/') && res.request().method() === 'PATCH' && res.status() === 200
    );
    await taskDrawer.getByLabel('Postęp').fill('10');
    await patchTaskPromise;
    await taskDrawer.getByRole('button', { name: 'Zamknij szczegóły zadania' }).click();

    // 4. Projekt automatycznie przeszedł na Aktywny, pojawiła się dzisiejsza data rozpoczęcia, termin i licznik dni
    await expect(page.getByTestId('project-deadline-counter')).toBeVisible();
    await expect(page.getByTestId('project-deadline-counter')).toContainText('za 19 dni');

    await page.getByRole('button', { name: 'Projekty', exact: true }).click();
    await expect(tile.getByText('Aktywny', { exact: true })).toBeVisible();
    await expect(tile.getByText(expectedDueWarsaw)).toBeVisible();
    await expect(tile.getByTestId('project-deadline-counter')).toContainText('za 19 dni');

    // Otwórz szczegóły projektu -> widoczne Rozpoczęty: <dzisiaj> oraz Rozpoczęcie: <dzisiaj> (20 dni)
    await tile.getByRole('button', { name: /Podgląd projektu/i }).click();
    const detailModal = page.getByRole('dialog');
    await expect(detailModal).toBeVisible();
    await expect(detailModal.getByTestId('project-started-at')).toHaveText(`Rozpoczęty: ${todayWarsaw}`);
    await expect(detailModal.getByText(`Rozpoczęcie: ${todayWarsaw} (20 dni)`)).toBeVisible();
    await detailModal.getByRole('button', { name: 'Zamknij szczegóły projektu' }).click();

    // 5. Po przeładowaniu strony stan Aktywny i daty pozostają utrwalone
    await page.reload();
    await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
    await page.getByRole('button', { name: 'Projekty', exact: true }).click();
    await page.getByRole('button', { name: `Otwórz projekt ${waitingProjectKey}` }).click();
    await expect(page.getByTestId('project-deadline-counter')).toContainText('za 19 dni');
  });
});
