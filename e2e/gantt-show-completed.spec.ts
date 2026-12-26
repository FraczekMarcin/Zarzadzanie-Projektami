import { test, expect, Page } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p175@example.pl';
const ADMIN_PASS = 'Klon#Zielony95!Krakow';

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Nie udało się przydzielić wolnego portu TCP')));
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
  throw new Error(`Izolowany serwer E2E P175 nie odpowiedział na ${baseUrl}/api/health`);
}

function addDaysIso(baseIso: string, days: number): string {
  const [y, m, d] = baseIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function extractSessionCookie(res: Response): string {
  const anyHeaders = res.headers as unknown as { getSetCookie?: () => string[] };
  const setCookies =
    typeof anyHeaders.getSetCookie === 'function'
      ? anyHeaders.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie') as string]
        : [];
  return setCookies.find((c) => /(?:__Host-zp_session|zp_session)=/.test(c))?.split(';')[0] || '';
}

async function loginThroughUi(page: Page, baseUrl: string, email: string, password: string): Promise<void> {
  await page.goto(baseUrl);
  await expect(page.getByRole('button', { name: 'Zaloguj do pracowni' })).toBeVisible();
  await page.getByLabel(/Adres e-mail/i).fill(email);
  await page.getByLabel(/Hasło dostępu/i).fill(password);
  await page.getByRole('button', { name: 'Zaloguj do pracowni' }).click();
  await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
}

test.describe.serial('P175: Pokaż zakończone (N) w harmonogramie i legenda bez kamienia milowego', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let port = 0;
  let appSecret = '';
  let adminCookie = '';
  let projectId = '';
  let openTaskId = '';
  let completedParentId = '';
  let openSubtaskId = '';
  let milestoneTaskId = '';
  let completedCostId = 'cost-accepted-p175';
  let deliveredUnpaidCostId = 'cost-delivered-p175';
  const contractorName = 'Geodezja P175';

  const startServer = async () => {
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
  };

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p175-'));
    port = await findFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    appSecret = crypto.randomBytes(32).toString('hex');

    const now = new Date();
    const todayIso = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;

    await startServer();

    const setupRes = await fetch(`${baseUrl}/api/auth/setup-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Admin P175', email: ADMIN_EMAIL, password: ADMIN_PASS }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASS }),
    });
    adminCookie = extractSessionCookie(loginRes);

    const ctrRes = await fetch(`${baseUrl}/api/contractors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: contractorName, categoryIds: ['inne'], isActive: true }),
    });
    if (!ctrRes.ok) throw new Error(`POST /api/contractors failed: ${ctrRes.status}`);
    const contractorId = (await ctrRes.json()).contractor.id as string;

    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt P175',
        key: 'P175',
        startDate: addDaysIso(todayIso, -5),
        endDate: addDaysIso(todayIso, 25),
      }),
    });
    if (!projRes.ok) throw new Error(`POST /api/projects failed: ${projRes.status}`);
    projectId = (await projRes.json()).project.id as string;

    const createTask = async (payload: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`POST /api/tasks failed: ${res.status} ${await res.text()}`);
      return (await res.json()).task.id as string;
    };

    openTaskId = await createTask({
      projectId,
      title: 'Otwarte zadanie P175',
      status: 'in_progress',
      priority: 'normal',
      type: 'task',
      startDate: todayIso,
      dueDate: addDaysIso(todayIso, 5),
      durationDays: 6,
      progress: 30,
    });

    completedParentId = await createTask({
      projectId,
      title: 'Zakończony rodzic P175',
      status: 'done',
      priority: 'normal',
      type: 'task',
      startDate: addDaysIso(todayIso, -4),
      dueDate: addDaysIso(todayIso, -1),
      durationDays: 4,
      progress: 100,
    });

    openSubtaskId = await createTask({
      projectId,
      parentId: completedParentId,
      title: 'Otwarte podzadanie P175',
      status: 'in_progress',
      priority: 'normal',
      type: 'task',
      startDate: todayIso,
      dueDate: addDaysIso(todayIso, 4),
      durationDays: 5,
      progress: 20,
    });

    milestoneTaskId = await createTask({
      projectId,
      title: 'Odbiór etapu P175',
      status: 'in_progress',
      priority: 'normal',
      type: 'milestone',
      startDate: addDaysIso(todayIso, 3),
      dueDate: addDaysIso(todayIso, 3),
      durationDays: 1,
      progress: 0,
    });

    const patchRes = await fetch(`${baseUrl}/api/projects/${projectId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        costs: [
          {
            id: completedCostId,
            projectId,
            title: 'Zamówienie zakończone P175',
            category: 'podwykonawca',
            contractorId,
            contractorName,
            amountNet: 3000,
            amountGross: 3690,
            vatRate: 23,
            date: todayIso,
            dueDate: addDaysIso(todayIso, 2),
            status: 'incurred',
            orderStatus: 'accepted',
            orderedAt: addDaysIso(todayIso, -6),
            deliveryDueDate: addDaysIso(todayIso, -2),
            deliveredAt: addDaysIso(todayIso, -2),
            isPaid: false,
          },
          {
            id: deliveredUnpaidCostId,
            projectId,
            title: 'Zamówienie dostarczone nieopłacone P175',
            category: 'podwykonawca',
            contractorId,
            contractorName,
            amountNet: 2000,
            amountGross: 2460,
            vatRate: 23,
            date: todayIso,
            dueDate: addDaysIso(todayIso, 6),
            status: 'incurred',
            orderStatus: 'delivered',
            orderedAt: addDaysIso(todayIso, -3),
            deliveryDueDate: addDaysIso(todayIso, 1),
            deliveredAt: todayIso,
            isPaid: false,
          },
        ],
      }),
    });
    if (!patchRes.ok) {
      throw new Error(`PATCH /api/projects failed: ${patchRes.status} ${await patchRes.text()}`);
    }
  });

  test.afterAll(async () => {
    if (serverProc) {
      serverProc.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        serverProc!.once('exit', () => resolve());
        setTimeout(resolve, 3_000);
      });
    }
    if (tempDataDir) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('przełącznik Pokaż zakończone domyślnie zaznaczony, ukrywa zakończone, trwa po przeładowaniu i legenda bez Kamień milowy', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS);
    await page.getByRole('button', { name: /Harmonogram|Gantt/i }).first().click();

    const toggle = page.getByTestId('toggle-show-completed-tasks');
    await expect(toggle).toBeVisible();
    await expect(toggle).toBeChecked();
    await expect(toggle.locator('..')).toContainText('Pokaż zakończone (2)');

    const legend = page.getByTestId('gantt-legend');
    await expect(legend).toBeVisible();
    await expect(legend).not.toContainText('Kamień milowy');

    // Kamień milowy na wykresie wciąż istnieje z poprawnym aria-label
    const milestoneBar = page.locator(
      `[data-testid="gantt-task-bar"][data-task-id="${milestoneTaskId}"]`
    );
    await expect(milestoneBar).toBeVisible();
    await expect(milestoneBar).toHaveAttribute('aria-label', /Kamień milowy/);

    const completedTaskRow = page.locator(
      `[data-testid="gantt-row"][data-task-id="${completedParentId}"]`
    );
    const openSubtaskRow = page.locator(
      `[data-testid="gantt-row"][data-task-id="${openSubtaskId}"]`
    );
    const openTaskRow = page.locator(
      `[data-testid="gantt-row"][data-task-id="${openTaskId}"]`
    );
    const completedOrderRows = page.locator(
      `[data-testid="gantt-contractor-row"][data-cost-id="${completedCostId}"]`
    );
    const deliveredOrderRows = page.locator(
      `[data-testid="gantt-contractor-row"][data-cost-id="${deliveredUnpaidCostId}"]`
    );

    await expect(completedTaskRow).toBeVisible();
    expect(await completedOrderRows.count()).toBeGreaterThanOrEqual(2);

    // Odznacz przełącznik
    await toggle.uncheck();
    await expect(toggle).not.toBeChecked();
    await expect(completedTaskRow).toHaveCount(0);
    await expect(completedOrderRows).toHaveCount(0);
    await expect(openTaskRow).toBeVisible();
    await expect(openSubtaskRow).toBeVisible();
    expect(await deliveredOrderRows.count()).toBeGreaterThanOrEqual(1);

    // Przeładuj stronę — stan musi przetrwać
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /Harmonogram|Gantt/i }).first().click();
    await expect(page.getByTestId('toggle-show-completed-tasks')).not.toBeChecked();
    await expect(completedTaskRow).toHaveCount(0);
    await expect(completedOrderRows).toHaveCount(0);
  });

  test('przejście z Kontrahentów do zakończonego zamówienia włącza Pokaż zakończone i podświetla wiersz', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS);
    await page.evaluate(() => {
      localStorage.setItem('oph_pref_show_completed_tasks', 'false');
    });

    await page.getByRole('button', { name: /Kontrahenci/i }).first().click();
    await page.getByRole('button', { name: new RegExp(contractorName) }).first().click();

    const completedOrderBtn = page.locator(
      `[data-testid="contractor-order-open-link"][data-cost-id="${completedCostId}"]`
    );
    await expect(completedOrderBtn).toBeVisible();
    await expect(completedOrderBtn).toHaveAttribute('data-target-view', 'gantt');
    await completedOrderBtn.click();

    await expect(page.getByTestId('gantt-root')).toBeVisible();
    await expect(page.getByTestId('toggle-show-completed-tasks')).toBeChecked();
    const highlightedRow = page.locator(
      `[data-testid="gantt-contractor-row"][data-project-id="${projectId}"][data-cost-id="${completedCostId}"][data-highlighted="true"]`
    );
    await expect(highlightedRow).toBeVisible();
    expect(
      await page.evaluate(() => localStorage.getItem('oph_pref_show_completed_tasks'))
    ).toBe('true');
  });
});
