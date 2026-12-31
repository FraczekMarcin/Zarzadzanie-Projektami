import { test, expect, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p118.e2e@example.pl';
const ADMIN_PASS = 'Katedra-Usuniecie-2026!';
const PM_EMAIL = 'pm.p118.e2e@example.pl';
const PM_PASS = 'Sosna-Architekt-2026!';
const DEV_EMAIL = 'dev.p118.e2e@example.pl';
const DEV_PASS = 'Brzoza-Budowa-2026!';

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
  throw new Error(`Serwer E2E P118 nie odpowiedział na ${baseUrl}/api/health`);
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

async function loginThroughUi(
  page: Page,
  baseUrl: string,
  email: string,
  password: string
): Promise<void> {
  await page.goto(baseUrl);
  await expect(page.getByRole('button', { name: 'Zaloguj do pracowni' })).toBeVisible();
  await page.getByLabel(/Adres e-mail/i).fill(email);
  await page.getByLabel(/Hasło dostępu/i).fill(password);
  await page.getByRole('button', { name: 'Zaloguj do pracowni' }).click();
  await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
}

test.describe.serial('P118: Usuwanie zadania wyłącznie przez administratora (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let taskBlockerId = '';
  let taskBlockerCode = '';
  let taskDependentId = '';
  let taskDependentCode = '';
  let taskPmId = '';
  let taskPmCode = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p118-'));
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
        name: 'Administrator P118',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);
    const adminCookie = extractCookie(setupRes);
    const adminId = (await setupRes.json()).user.id as string;

    const pmRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Kierownik P118',
        email: PM_EMAIL,
        password: PM_PASS,
        role: 'project_manager',
        department: 'Architektura',
      }),
    });
    if (!pmRes.ok) throw new Error(`create PM failed: ${pmRes.status}`);
    const pmId = (await pmRes.json()).user.id as string;

    const devRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projektant P118',
        email: DEV_EMAIL,
        password: DEV_PASS,
        role: 'developer',
        department: 'Architektura',
      }),
    });
    if (!devRes.ok) throw new Error(`create Dev failed: ${devRes.status}`);
    const devId = (await devRes.json()).user.id as string;

    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt P118 E2E',
        key: 'P118',
        ownerId: pmId,
        memberIds: [adminId, pmId, devId],
        status: 'active',
        priority: 'normal',
      }),
    });
    if (!projRes.ok) throw new Error(`create project failed: ${projRes.status}`);
    const projectId = (await projRes.json()).project.id as string;

    const blockerRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId,
        title: 'Zadanie blokujące do usunięcia',
        status: 'in_progress',
        assigneeId: adminId,
      }),
    });
    if (!blockerRes.ok) throw new Error(`create blocker failed: ${blockerRes.status}`);
    const blocker = (await blockerRes.json()).task;
    taskBlockerId = blocker.id;
    taskBlockerCode = blocker.code;

    const depRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId,
        title: 'Zadanie zależne odblokowywane po usunięciu',
        status: 'blocked',
        blockingTaskIds: [taskBlockerId],
        dependencies: [taskBlockerId],
      }),
    });
    if (!depRes.ok) throw new Error(`create dependent failed: ${depRes.status}`);
    const dependent = (await depRes.json()).task;
    taskDependentId = dependent.id;
    taskDependentCode = dependent.code;

    const pmTaskRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId,
        title: 'Zadanie przypisane do kierownika i projektanta',
        status: 'to_do',
        assigneeId: pmId,
      }),
    });
    if (!pmTaskRes.ok) throw new Error(`create pmTask failed: ${pmTaskRes.status}`);
    const pmTask = (await pmTaskRes.json()).task;
    taskPmId = pmTask.id;
    taskPmCode = pmTask.code;
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill();
    }
    if (tempDataDir && fs.existsSync(tempDataDir)) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('Administrator widzi przycisk usuwania, potwierdza w modalu (z WCAG axe) i może cofnąć usunięcie', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS);

    const mainNav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await mainNav.getByRole('button', { name: 'Zadania' }).click();

    const rowBlocker = page.locator(
      `[data-testid="task-list-row"][data-task-id="${taskBlockerId}"]`
    );
    await expect(rowBlocker).toBeVisible();
    await expect(
      rowBlocker.getByRole('button', { name: `Usuń zadanie ${taskBlockerCode}` })
    ).toBeVisible();

    // Otwórz szufladę szczegółów zadania
    await rowBlocker.locator('button').first().click();
    const drawer = page.locator('[role="dialog"]').filter({ hasText: taskBlockerCode });
    await expect(drawer).toBeVisible();

    const drawerDeleteBtn = drawer.getByRole('button', {
      name: `Usuń zadanie ${taskBlockerCode}`,
    });
    await expect(drawerDeleteBtn).toBeVisible();

    // Skan axe szuflady z przyciskiem Usuń zadanie
    const axeDrawer = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    expect(axeDrawer.violations).toEqual([]);

    // Otwórz okno potwierdzenia usuwania
    await drawerDeleteBtn.click();
    const confirmModal = page.locator('[data-testid="delete-task-modal"][role="dialog"]');
    await expect(confirmModal).toBeVisible();
    await expect(confirmModal).toContainText(`[${taskBlockerCode}]`);
    await expect(confirmModal).toContainText('Zadanie blokujące do usunięcia');
    const dependentsGroup = confirmModal.getByTestId('task-removal-group-dependents');
    await expect(dependentsGroup).toBeVisible();
    await expect(dependentsGroup).toContainText('Zadania blokowane przez to zadanie');
    await expect(dependentsGroup).toContainText(taskDependentCode);
    await expect(confirmModal).toContainText('trafi do kosza na 30 dni');

    // Skan axe modalu potwierdzenia usuwania
    const axeModal = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    expect(axeModal.violations).toEqual([]);

    // Potwierdź usunięcie
    await confirmModal.getByRole('button', { name: 'Usuń', exact: true }).click();
    await expect(confirmModal).toBeHidden();
    await expect(drawer).toBeHidden();
    await expect(rowBlocker).toHaveCount(0);

    // Następnik został odblokowany
    const rowDependent = page.locator(
      `[data-testid="task-list-row"][data-task-id="${taskDependentId}"]`
    );
    await expect(rowDependent).toBeVisible();
    await expect(rowDependent).toContainText(taskDependentCode);
    await expect(rowDependent).toContainText('Do zrobienia');

    // Toast z możliwością cofnięcia -> przywróć z kosza
    const toast = page.locator('[data-testid="notification-toast"][role="status"]');
    await expect(toast).toBeVisible();
    await expect(toast).toContainText('Przeniesiono do kosza');
    await toast.getByRole('button', { name: 'Cofnij' }).click();

    await expect(rowBlocker).toBeVisible({ timeout: 10_000 });
  });

  test('Kierownik projektu oraz zwykły użytkownik nie widzą przycisku usuwania na liście ani w szufladzie', async ({
    page,
  }) => {
    for (const creds of [
      { email: PM_EMAIL, password: PM_PASS },
      { email: DEV_EMAIL, password: DEV_PASS },
    ]) {
      await loginThroughUi(page, baseUrl, creds.email, creds.password);

      const mainNav = page.getByRole('navigation', { name: 'Główna nawigacja' });
      await mainNav.getByRole('button', { name: 'Zadania' }).click();

      const rowPm = page.locator(
        `[data-testid="task-list-row"][data-task-id="${taskPmId}"]`
      );
      await expect(rowPm).toBeVisible();

      // Brak przycisków usuwania zadań na liście
      await expect(page.locator('button[aria-label^="Usuń zadanie"]')).toHaveCount(0);

      // Otwórz szufladę szczegółów zadania
      await rowPm.locator('button').first().click();
      const drawer = page.locator('[role="dialog"]').filter({ hasText: taskPmCode });
      await expect(drawer).toBeVisible();
      await expect(drawer.getByRole('button', { name: /Usuń zadanie/i })).toHaveCount(0);

      await drawer.getByRole('button', { name: 'Zamknij szczegóły zadania' }).click();
      await expect(drawer).toBeHidden();

      await page.getByRole('button', { name: 'Wyloguj się z systemu' }).click();
    }
  });
});
