import { test, expect, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p117.e2e@example.pl';
const ADMIN_PASS = 'Katedra-Zaleznosci-2026!';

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
  throw new Error(`Serwer E2E P117 nie odpowiedział na ${baseUrl}/api/health`);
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

test.describe.serial('P117: Skutki ukończenia zadania i odblokowania następników (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let projectId = '';
  let taskAId = '';
  let taskACode = '';
  let taskBId = '';
  let taskBCode = '';
  let taskCId = '';
  let taskCCode = '';

  const TODAY = addDaysInWarsaw(0);
  const A_START = addDaysInWarsaw(-5);
  const A_OLD_DUE = addDaysInWarsaw(5);
  const B_OLD_START = addDaysInWarsaw(6);
  const B_OLD_DUE = addDaysInWarsaw(10);
  const C_OLD_START = addDaysInWarsaw(11);
  const C_OLD_DUE = addDaysInWarsaw(14);

  const B_NEW_START = TODAY;
  const B_NEW_DUE = addDaysInWarsaw(4);
  const C_NEW_START = addDaysInWarsaw(4);
  const C_NEW_DUE = addDaysInWarsaw(7);

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p117-'));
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
        name: 'Administrator P117',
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
        name: 'Projekt P117 E2E',
        ownerId: adminId,
        status: 'active',
        priority: 'normal',
        startDate: addDaysInWarsaw(-30),
        dueDate: addDaysInWarsaw(60),
        durationDays: 91,
      }),
    });
    if (!projRes.ok) throw new Error(`create project failed: ${projRes.status}`);
    projectId = (await projRes.json()).project.id;

    const taskARes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId,
        title: 'Zadanie A (poprzednik)',
        status: 'in_progress',
        progress: 50,
        startDate: A_START,
        dueDate: A_OLD_DUE,
        durationDays: 11,
      }),
    });
    if (!taskARes.ok) throw new Error(`create taskA failed: ${taskARes.status}`);
    const taskA = (await taskARes.json()).task;
    taskAId = taskA.id;
    taskACode = taskA.code;

    const taskBRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId,
        title: 'Zadanie B (blokowane przez A)',
        status: 'blocked',
        progress: 0,
        startDate: B_OLD_START,
        dueDate: B_OLD_DUE,
        durationDays: 5,
        blockingTaskIds: [taskAId],
        dependencies: [taskAId],
      }),
    });
    if (!taskBRes.ok) throw new Error(`create taskB failed: ${taskBRes.status}`);
    const taskB = (await taskBRes.json()).task;
    taskBId = taskB.id;
    taskBCode = taskB.code;

    const taskCRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId,
        title: 'Zadanie C (blokowane przez B)',
        status: 'blocked',
        progress: 0,
        startDate: C_OLD_START,
        dueDate: C_OLD_DUE,
        durationDays: 4,
        blockingTaskIds: [taskBId],
        dependencies: [taskBId],
      }),
    });
    if (!taskCRes.ok) throw new Error(`create taskC failed: ${taskCRes.status}`);
    const taskC = (await taskCRes.json()).task;
    taskCId = taskC.id;
    taskCCode = taskC.code;
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill();
    }
    if (tempDataDir && fs.existsSync(tempDataDir)) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('Ukończenie A odblokowuje B, przesuwa terminy B i C, pokazuje toast ze szczegółami i odświeża widoki bez przeładowania', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl);

    // 1. Otwórz zadanie A z Listy zadań i ustaw postęp na 100%
    const mainNav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await mainNav.getByRole('button', { name: 'Zadania' }).click();
    const rowA = page.locator(`[data-testid="task-list-row"][data-task-id="${taskAId}"]`);
    await expect(rowA).toBeVisible();
    await rowA.locator('button').first().click();

    const drawer = page.locator('[role="dialog"]').filter({ hasText: taskACode });
    await expect(drawer).toBeVisible();

    const progressInput = drawer.locator('input[type="range"]');
    await progressInput.fill('100');

    // 2. Zbiorczy toast + przycisk Szczegóły (Grupa A)
    const toast = page.locator('[data-testid="notification-toast"][role="status"]');
    await expect(toast).toBeVisible({ timeout: 10_000 });
    await expect(toast).toContainText(`Ukończono [${taskACode}]`);
    await expect(toast).toContainText('Odblokowano 1 zadanie, przesunięto 1 termin');

    await toast.getByRole('button', { name: 'Szczegóły' }).click();
    const detailsModal = page.locator('[data-testid="dependency-events-modal"][role="dialog"]');
    await expect(detailsModal).toBeVisible();
    await expect(detailsModal).toContainText(`Odblokowano zadanie [${taskBCode}]`);
    await expect(detailsModal).toContainText(`Przesunięto termin zadania [${taskCCode}]`);

    // Zamknięcie modalu Grupa A kliknięciem w tło (poza panelem)
    await detailsModal.click({ position: { x: 8, y: 8 } });
    await expect(detailsModal).toBeHidden();

    // 3. Sprawdź zaktualizowany termin końcowy, datę zakończenia i historię zadania A w otwartym Drawerze
    await expect(drawer.locator('[data-testid="task-completed-at"]')).toContainText(
      `Zakończono: ${TODAY}`
    );
    await expect(drawer.locator('[data-testid="task-completed-at"]')).toContainText(
      `Termin końcowy: ${TODAY}`
    );
    await expect(drawer.locator('[data-testid="task-history-list"]')).toContainText(
      `Termin zmieniony z ${A_OLD_DUE} na ${TODAY} (ukończenie)`
    );

    await drawer.getByRole('button', { name: 'Zamknij szczegóły zadania' }).click();
    await expect(drawer).toBeHidden();

    // 4. Tablica Kanban bez przeładowania: B w "Do zrobienia" (bez kłódki), C nadal w "Zablokowane"
    await mainNav.getByRole('button', { name: 'Tablica Kanban' }).click();
    const colTodo = page.locator('[data-testid="kanban-column-to_do"]');
    const colBlocked = page.locator('[data-testid="kanban-column-blocked"]');

    const cardBInTodo = colTodo.locator(
      `[data-testid="kanban-card"][data-task-id="${taskBId}"]`
    );
    await expect(cardBInTodo).toBeVisible();
    await expect(cardBInTodo).not.toContainText('Zablokowane');
    await expect(
      colBlocked.locator(`[data-testid="kanban-card"][data-task-id="${taskBId}"]`)
    ).toHaveCount(0);

    const cardCInBlocked = colBlocked.locator(
      `[data-testid="kanban-card"][data-task-id="${taskCId}"]`
    );
    await expect(cardCInBlocked).toBeVisible();

    // Skan axe na Kanbanie po odblokowaniu (w tym nested-interactive)
    const axeKanban = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    expect(axeKanban.violations).toEqual([]);

    // 5. Otwórz zadanie B z Kanbanu -> informacja o odblokowaniu i nowe daty w Drawerze
    await cardBInTodo.locator('h4 button').click();
    const drawerB = page.locator('[role="dialog"]').filter({ hasText: taskBCode });
    await expect(drawerB).toBeVisible();
    await expect(drawerB.locator('[data-testid="task-unblocked-banner"]')).toContainText(
      `Odblokowano: poprzednik zakończony ${TODAY}`
    );
    const dateInputsB = drawerB.locator('input[type="date"]');
    await expect(dateInputsB.nth(0)).toHaveValue(B_NEW_START);
    await expect(dateInputsB.nth(1)).toHaveValue(B_NEW_DUE);
    await drawerB.getByRole('button', { name: 'Zamknij szczegóły zadania' }).click();

    // 6. Drzewo zadań: B bez kłódki zależności, C nadal zablokowane przez B
    await mainNav.getByRole('button', { name: 'Drzewo zadań' }).click();
    const treeRowB = page.locator(`[data-testid="tree-task-row"][data-task-id="${taskBId}"]`);
    const treeRowC = page.locator(`[data-testid="tree-task-row"][data-task-id="${taskCId}"]`);
    await expect(treeRowB).toBeVisible();
    await expect(treeRowB).not.toContainText('Zależne od');
    await expect(treeRowC).toBeVisible();
    await expect(treeRowC).toContainText('Zależne od 1 zadań');

    // 7. Harmonogram Gantta: zaktualizowane paski B i C z zachowaniem czasu trwania
    await mainNav.getByRole('button', { name: 'Harmonogram Gantta' }).click();
    const ganttBarB = page.locator(`[data-testid="gantt-task-bar"][data-task-id="${taskBId}"]`);
    const ganttBarC = page.locator(`[data-testid="gantt-task-bar"][data-task-id="${taskCId}"]`);
    await expect(ganttBarB).toHaveAttribute('data-start-date', B_NEW_START);
    await expect(ganttBarB).toHaveAttribute('data-due-date', B_NEW_DUE);
    await expect(ganttBarB).toHaveAttribute('data-duration-days', '5');
    await expect(ganttBarC).toHaveAttribute('data-start-date', C_NEW_START);
    await expect(ganttBarC).toHaveAttribute('data-due-date', C_NEW_DUE);
    await expect(ganttBarC).toHaveAttribute('data-duration-days', '4');

    // 8. Przeładowanie strony i weryfikacja utrwalenia w app_state.json
    await page.reload();
    await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
    await mainNav.getByRole('button', { name: 'Tablica Kanban' }).click();
    await expect(
      page
        .locator('[data-testid="kanban-column-to_do"]')
        .locator(`[data-testid="kanban-card"][data-task-id="${taskBId}"]`)
    ).toBeVisible();
    await expect(
      page
        .locator('[data-testid="kanban-column-blocked"]')
        .locator(`[data-testid="kanban-card"][data-task-id="${taskCId}"]`)
    ).toBeVisible();

    // 9. Ukończenie B odblokowuje C
    await page
      .locator('[data-testid="kanban-column-to_do"]')
      .locator(`[data-testid="kanban-card"][data-task-id="${taskBId}"] h4 button`)
      .click();
    const drawerB2 = page.locator('[role="dialog"]').filter({ hasText: taskBCode });
    await expect(drawerB2).toBeVisible();
    await drawerB2.locator('input[type="range"]').fill('100');

    const toast2 = page.locator('[data-testid="notification-toast"][role="status"]');
    await expect(toast2).toBeVisible({ timeout: 10_000 });
    await expect(toast2).toContainText(`Ukończono [${taskBCode}]`);
    await expect(toast2).toContainText('Odblokowano 1 zadanie');

    await drawerB2.getByRole('button', { name: 'Zamknij szczegóły zadania' }).click();

    await expect(
      page
        .locator('[data-testid="kanban-column-to_do"]')
        .locator(`[data-testid="kanban-card"][data-task-id="${taskCId}"]`)
    ).toBeVisible();
    await expect(
      page
        .locator('[data-testid="kanban-column-blocked"]')
        .locator(`[data-testid="kanban-card"][data-task-id="${taskCId}"]`)
    ).toHaveCount(0);

    await mainNav.getByRole('button', { name: 'Drzewo zadań' }).click();
    await expect(
      page.locator(`[data-testid="tree-task-row"][data-task-id="${taskCId}"]`)
    ).not.toContainText('Zależne od');
  });
});
