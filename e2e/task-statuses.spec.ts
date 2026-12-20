import { test, expect, Page } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p111.e2e@example.pl';
const ADMIN_PASS = 'Katedra-Stany-2026!';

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
  throw new Error(`Serwer E2E P111 nie odpowiedział na ${baseUrl}/api/health`);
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

test.describe.serial('P111: Konfigurowalne stany zadań oraz zadania w stanie Oczekujący (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let projectId = '';
  let projectKey = '';
  let customTargetTaskId = '';
  let waitingTaskId = '';

  const PROJ_NAME = 'Projekt P111 E2E';
  const CUSTOM_TASK_TITLE = 'Zadanie do akceptacji P111';
  const WAITING_TASK_TITLE = 'Zadanie Oczekujące P111';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p111-'));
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
        name: 'Administrator P111',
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
        name: PROJ_NAME,
        ownerId: adminId,
        status: 'active',
        priority: 'normal',
        startDate: '2026-01-01',
        dueDate: '2026-12-31',
        durationDays: 365,
      }),
    });
    if (!projRes.ok) throw new Error(`create project failed: ${projRes.status}`);
    const createdProject = (await projRes.json()).project;
    projectId = createdProject.id;
    projectKey = createdProject.key;

    const task1Res = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId,
        title: CUSTOM_TASK_TITLE,
        status: 'to_do',
        progress: 0,
        startDate: '2026-05-01',
        dueDate: '2026-05-10',
        durationDays: 10,
      }),
    });
    if (!task1Res.ok) throw new Error(`create task1 failed: ${task1Res.status}`);
    customTargetTaskId = (await task1Res.json()).task.id;

    // Przestarzałe daty celowo ustawione na przeszłość — w stanie waiting nie może być ostrzeżeń o przeterminowaniu
    const taskWaitRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId,
        title: WAITING_TASK_TITLE,
        status: 'waiting',
        progress: 0,
        startDate: '2025-01-01',
        dueDate: '2025-01-10',
        durationDays: 10,
        isOfficialDeadline: true,
      }),
    });
    if (!taskWaitRes.ok) throw new Error(`create waiting task failed: ${taskWaitRes.status}`);
    waitingTaskId = (await taskWaitRes.json()).task.id;
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
    }
    if (tempDataDir) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('1) dodanie niestandardowego stanu, kolumna na Kanbanie, przypisanie w szufladzie oraz blokada usunięcia (409)', async ({ page }) => {
    await loginThroughUi(page, baseUrl);
    await page.getByRole('button', { name: 'Projekty', exact: true }).click();
    await page.getByRole('button', { name: `Otwórz projekt ${projectKey}` }).click();

    // 1. Otwórz Ustawienia -> Zmienne & Terminy
    await page.getByRole('button', { name: 'Ustawienia systemu' }).click();
    const settingsDialog = page.getByRole('dialog', { name: /Ustawienia Pracowni/i });
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.getByRole('tab', { name: /Zmienne & Terminy/i }).click();

    const taskStatusesSection = settingsDialog.getByTestId('settings-task-statuses-section');
    await expect(taskStatusesSection).toBeVisible();

    // Wiersz waiting zawiera informację pomocniczą
    await expect(taskStatusesSection.getByTestId('task-status-row-waiting')).toContainText(
      'Bez licznika dni i ostrzeżeń; po przekroczeniu 1% postępu przechodzi w W toku'
    );

    // Dodaj nowy otwarty stan „Do akceptacji”
    await taskStatusesSection.locator('#settings-new-task-status-label').fill('Do akceptacji');
    const addStatusResPromise = page.waitForResponse(
      (res) => res.url().includes('/api/admin/variables') && res.request().method() === 'PUT'
    );
    await taskStatusesSection.getByRole('button', { name: '+ Dodaj stan zadania' }).click();
    expect((await addStatusResPromise).status()).toBe(200);

    const customStatusRow = taskStatusesSection.locator('[data-testid^="task-status-row-"]').filter({
      hasText: 'Do akceptacji',
    });
    await expect(customStatusRow).toBeVisible();
    const customRowTestId = await customStatusRow.getAttribute('data-testid');
    expect(customRowTestId).toBeTruthy();
    const customStatusId = String(customRowTestId).replace('task-status-row-', '');

    await settingsDialog.getByRole('button', { name: 'Zamknij ustawienia' }).click();
    await expect(settingsDialog).toHaveCount(0);

    // 2. Przejdź na Tablicę Kanban i sprawdź kolumnę nowego stanu
    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Tablica Kanban', exact: true }).click();
    const customColumn = page.getByTestId(`kanban-column-${customStatusId}`);
    await expect(customColumn).toBeVisible();
    await expect(customColumn.getByRole('heading', { name: 'Do akceptacji', exact: true })).toBeVisible();

    // 3. Otwórz zadanie w szufladzie i ustaw stan „Do akceptacji”
    const targetCard = page.locator(`[data-testid="kanban-card"][data-task-id="${customTargetTaskId}"]`);
    await expect(targetCard).toBeVisible();
    await targetCard.click();

    const drawer = page.getByRole('dialog', { name: CUSTOM_TASK_TITLE });
    await expect(drawer).toBeVisible();
    const statusSelect = drawer.getByLabel('Status zadania');
    await expect(statusSelect.locator(`option[value="${customStatusId}"]`)).toHaveText('Do akceptacji');

    const patchResPromise = page.waitForResponse(
      (res) => res.url().includes(`/api/tasks/${customTargetTaskId}`) && res.request().method() === 'PATCH'
    );
    await statusSelect.selectOption(customStatusId);
    expect((await patchResPromise).status()).toBe(200);
    await drawer.getByRole('button', { name: 'Zamknij szczegóły zadania' }).click();
    await expect(drawer).toHaveCount(0);

    await expect(
      customColumn.locator(`[data-testid="kanban-card"][data-task-id="${customTargetTaskId}"]`)
    ).toBeVisible();

    // 4. Próba usunięcia używanego stanu zwraca 409 i wyświetla komunikat błędu w FormError
    await page.getByRole('button', { name: 'Ustawienia systemu' }).click();
    const settingsDialogAgain = page.getByRole('dialog', { name: /Ustawienia Pracowni/i });
    await settingsDialogAgain.getByRole('tab', { name: /Zmienne & Terminy/i }).click();

    const customRowAgain = settingsDialogAgain.getByTestId(`task-status-row-${customStatusId}`);
    const deleteBtn = customRowAgain.getByRole('button', { name: 'Usuń stan zadania Do akceptacji' });
    await expect(deleteBtn).toBeEnabled();

    const deleteStatusResPromise = page.waitForResponse(
      (res) => res.url().includes('/api/admin/variables') && res.request().method() === 'PUT'
    );
    await deleteBtn.click();
    expect((await deleteStatusResPromise).status()).toBe(409);

    const errorAlert = settingsDialogAgain.locator('#variables-tab-error');
    await expect(errorAlert).toBeVisible();
    await expect(errorAlert).toContainText(/Do akceptacji|używany|zadań/i);
    await expect(customRowAgain).toBeVisible();

    await settingsDialogAgain.getByRole('button', { name: 'Zamknij ustawienia' }).click();
  });

  test('2) zadanie w stanie Oczekujący pokazuje termin po rozpoczęciu bez przeterminowania, a >1% postępu aktywuje je w W toku', async ({ page }) => {
    const todayWarsaw = addDaysInWarsaw(0);

    await loginThroughUi(page, baseUrl);
    await page.getByRole('button', { name: 'Projekty', exact: true }).click();
    await page.getByRole('button', { name: `Otwórz projekt ${projectKey}` }).click();

    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Tablica Kanban', exact: true }).click();

    const waitingCol = page.getByTestId('kanban-column-waiting');
    await expect(waitingCol).toBeVisible();
    const waitingCard = waitingCol.locator(`[data-testid="kanban-card"][data-task-id="${waitingTaskId}"]`);
    await expect(waitingCard).toBeVisible();
    await expect(waitingCard.getByTestId('task-waiting-deadline')).toContainText('Termin po rozpoczęciu (10 dni)');
    await expect(waitingCard).not.toContainText('Po terminie');
    await expect(waitingCard).not.toContainText('dni rob.');

    // Otwórz TaskDetailDrawer dla zadania waiting
    await waitingCard.click();
    const drawer = page.getByRole('dialog', { name: WAITING_TASK_TITLE });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByTestId('task-waiting-helper')).toContainText(
      'Czas zadania zacznie biec po przekroczeniu 1% postępu'
    );
    await expect(drawer.getByTestId('task-waiting-deadline')).toContainText('Termin po rozpoczęciu (10 dni)');
    await expect(drawer.getByTestId('task-started-at')).toHaveCount(0);

    // Podnieś postęp powyżej 1% -> automatyczna aktywacja do 'in_progress' i wyświetlenie Rozpoczęte: YYYY-MM-DD
    const progressSlider = drawer.getByLabel('Postęp');
    const activateResPromise = page.waitForResponse(
      (res) => res.url().includes(`/api/tasks/${waitingTaskId}`) && res.request().method() === 'PATCH'
    );
    await progressSlider.fill('20');
    const activateRes = await activateResPromise;
    expect(activateRes.status()).toBe(200);

    await expect(drawer.getByLabel('Status zadania')).toHaveValue('in_progress');
    await expect(drawer.getByTestId('task-waiting-helper')).toHaveCount(0);
    await expect(drawer.getByTestId('task-started-at')).toContainText(`Rozpoczęte: ${todayWarsaw}`);

    await drawer.getByRole('button', { name: 'Zamknij szczegóły zadania' }).click();
    await expect(drawer).toHaveCount(0);

    // Karta na Kanbanie przeniosła się do kolumny W toku
    const inProgressCol = page.getByTestId('kanban-column-in_progress');
    await expect(
      inProgressCol.locator(`[data-testid="kanban-card"][data-task-id="${waitingTaskId}"]`)
    ).toBeVisible();
  });
});
