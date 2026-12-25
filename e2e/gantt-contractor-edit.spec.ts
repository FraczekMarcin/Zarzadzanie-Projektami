import { test, expect, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p170.e2e@example.pl';
const ADMIN_PASS = 'Klon#Zielony92!Krakow';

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
      // waiting
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Izolowany serwer E2E P170 nie odpowiedział na ${baseUrl}/api/health`);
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

async function applyTheme(page: Page, theme: 'light' | 'dark') {
  await page.evaluate((target) => {
    localStorage.setItem('oph_theme_mode', target);
    if (target === 'dark') document.documentElement.classList.add('dark');
    else document.documentElement.classList.remove('dark');
  }, theme);
}

test.describe.serial('P170: edycja terminów kontrahentów i blokowanie w harmonogramie Gantta', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let port = 0;
  let appSecret = '';
  let todayIso = '';
  let projectId = '';
  let taskId = '';
  let openOrderedAt = '';
  let openDeliveryDue = '';
  let openPaymentDue = '';
  let newPaymentDue = '';
  let newBlockerDue = '';
  let contractorName = 'Pracownia P170';
  let openOrderTitle = 'Opracowanie P170';
  let doneOrderTitle = 'Zakończone P170';
  let paidOrderTitle = 'Opłacone P170';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p170-'));
    port = await findFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    appSecret = crypto.randomBytes(32).toString('hex');

    const now = new Date();
    todayIso = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;
    openOrderedAt = addDaysIso(todayIso, 2);
    openDeliveryDue = addDaysIso(todayIso, 7);
    openPaymentDue = addDaysIso(todayIso, 10);
    newPaymentDue = addDaysIso(todayIso, 16);
    newBlockerDue = addDaysIso(todayIso, 6);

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
        name: 'Szef P170',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    expect(setupRes.status).toBe(200);
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASS }),
    });
    expect(loginRes.status).toBe(200);
    const adminCookie = extractSessionCookie(loginRes);

    const ctrRes = await fetch(`${baseUrl}/api/contractors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: contractorName, categoryIds: ['inne'], isActive: true }),
    });
    expect(ctrRes.ok).toBe(true);
    const ctrData = await ctrRes.json();
    const contractorId = ctrData.contractor.id;

    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        key: 'P170',
        name: 'Projekt P170',
        shortName: 'P170',
        startDate: addDaysIso(todayIso, -10),
        endDate: addDaysIso(todayIso, 30),
      }),
    });
    expect(projRes.ok).toBe(true);
    const projData = await projRes.json();
    projectId = projData.project.id;

    const taskRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId,
        title: 'Zadanie blokujące P170',
        status: 'to_do',
        priority: 'normal',
        startDate: todayIso,
        dueDate: addDaysIso(todayIso, 3),
        durationDays: 4,
      }),
    });
    expect(taskRes.ok).toBe(true);
    const taskData = await taskRes.json();
    taskId = taskData.task.id;

    const patchProjRes = await fetch(`${baseUrl}/api/projects/${projectId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        costs: [
          {
            id: 'cost-p170-open',
            projectId,
            date: openOrderedAt,
            status: 'planned',
            title: openOrderTitle,
            category: 'podwykonawca',
            amountNet: 3000,
            amountGross: 3690,
            vatRate: 23,
            contractorId,
            contractorName,
            orderStatus: 'ordered',
            orderedAt: openOrderedAt,
            deliveryDueDate: openDeliveryDue,
            dueDate: openPaymentDue,
            isPaid: false,
            blockingTaskIds: [taskId],
          },
          {
            id: 'cost-p170-done',
            projectId,
            date: addDaysIso(todayIso, -5),
            status: 'incurred',
            title: doneOrderTitle,
            category: 'podwykonawca',
            amountNet: 1200,
            amountGross: 1476,
            vatRate: 23,
            contractorId,
            contractorName,
            orderStatus: 'accepted',
            orderedAt: addDaysIso(todayIso, -5),
            deliveryDueDate: addDaysIso(todayIso, -1),
            deliveredAt: addDaysIso(todayIso, -1),
            isPaid: false,
            blockingTaskIds: [taskId],
          },
          {
            id: 'cost-p170-paid',
            projectId,
            date: addDaysIso(todayIso, 1),
            status: 'paid',
            title: paidOrderTitle,
            category: 'podwykonawca',
            amountNet: 900,
            amountGross: 1107,
            vatRate: 23,
            contractorId,
            contractorName,
            orderStatus: 'ordered',
            orderedAt: addDaysIso(todayIso, 1),
            deliveryDueDate: addDaysIso(todayIso, 4),
            dueDate: addDaysIso(todayIso, 6),
            isPaid: true,
            paidAt: todayIso,
            blockingTaskIds: [taskId],
          },
        ],
      }),
    });
    expect(patchProjRes.status).toBe(200);
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
      await new Promise((resolve) => serverProc!.once('exit', resolve));
    }
    if (tempDataDir) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('edycja terminu płatności po kliknięciu, weryfikacja w Kontrahentach i Ekonomii, blokada zakończonych/opłaconych, kaskada i axe', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl);
    await applyTheme(page, 'light');
    await page.reload({ waitUntil: 'domcontentloaded' });

    await page.getByLabel(/Adres e-mail/i).fill(ADMIN_EMAIL);
    await page.getByLabel(/Hasło dostępu/i).fill(ADMIN_PASS);
    await page.getByRole('button', { name: 'Zaloguj do pracowni' }).click();
    await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();

    await page.getByRole('button', { name: /Harmonogram/i }).first().click();
    await expect(page.getByTestId('gantt-root')).toBeVisible();

    // Zakończone (romb) i opłacone (pasek) mają data-draggable="false" i data-locked
    const doneDiamond = page
      .locator('[data-testid="gantt-contractor-row"][data-cost-id="cost-p170-done"]')
      .locator('[data-testid="gantt-contractor-diamond"]');
    await expect(doneDiamond).toHaveAttribute('data-draggable', 'false');
    await expect(doneDiamond).toHaveAttribute('data-locked', 'zakonczone');

    const paidBar = page
      .locator('[data-testid="gantt-contractor-row"][data-cost-id="cost-p170-paid"]')
      .locator('[data-testid="gantt-contractor-bar"]');
    await expect(paidBar).toHaveAttribute('data-draggable', 'false');
    await expect(paidBar).toHaveAttribute('data-locked', /^(oplacone|zakonczone)$/);

    // Kliknięcie punktu terminu płatności otwiera modal edycji
    const payPoint = page
      .locator('[data-testid="gantt-contractor-row"][data-cost-id="cost-p170-open"][data-contractor-kind="payment_due"]')
      .locator('[data-testid="gantt-contractor-point"]');
    await expect(payPoint).toHaveAttribute('data-draggable', 'true');
    await payPoint.click();

    const dialog = page.getByTestId('gantt-contractor-dialog');
    await expect(dialog).toBeVisible();

    // Axe w trybie jasnym dla modalu edycji
    const lightAxe = await new AxeBuilder({ page })
      .include('[data-testid="gantt-contractor-dialog"]')
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    expect(lightAxe.violations).toEqual([]);

    // Axe w trybie ciemnym dla modalu edycji
    await applyTheme(page, 'dark');
    const darkAxe = await new AxeBuilder({ page })
      .include('[data-testid="gantt-contractor-dialog"]')
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    expect(darkAxe.violations).toEqual([]);
    await applyTheme(page, 'light');

    // Zapis nowego terminu płatności
    await page.getByTestId('gantt-contractor-due-date').fill(newPaymentDue);
    await page.getByTestId('gantt-contractor-save').click();
    await expect(dialog).toBeHidden();

    // Zmiana widoczna od razu w harmonogramie
    await expect(payPoint).toHaveAttribute('data-due-date', newPaymentDue);

    // Zmiana widoczna w API Kontrahentów i w stanie projektu (Ekonomia)
    const ordersResp = await page.evaluate(async () => {
      const r = await fetch('/api/contractors/orders');
      return r.json();
    });
    const updatedOrder = ordersResp.orders.find((o: any) => o.costId === 'cost-p170-open');
    expect(updatedOrder.dueDate).toBe(newPaymentDue);

    // Przejście do widoku Kontrahentów i potwierdzenie widoczności daty
    await page.getByRole('button', { name: /Kontrahenci/i }).first().click();
    await expect(page.getByText(openOrderTitle).first()).toBeVisible();

    // Przejście do Ekonomii i sprawdzenie zaktualizowanej daty płatności w danych widoku
    await page.getByRole('button', { name: /Ekonomia/i }).first().click();
    const econTile = page.getByRole('button', { name: /Oczekiwane wydatki/i }).first();
    await expect(econTile).toBeVisible();
    await econTile.click();
    await expect(page.getByText(newPaymentDue).first()).toBeVisible();
    await page.keyboard.press('Escape');

    // Powrót do harmonogramu -> sprawdzenie kaskady i „Nie zostaną przesunięte” przez przeciągnięcie zadania blokującego
    await page.getByRole('button', { name: /Harmonogram/i }).first().click();
    await expect(page.getByTestId('gantt-root')).toBeVisible();
    const taskBar = page.locator(`[data-testid="gantt-task-bar"][data-task-id="${taskId}"]`);
    await taskBar.scrollIntoViewIfNeeded();
    await expect(taskBar).toHaveAttribute('data-draggable', 'true');
    const rightHandle = page.getByTestId(`gantt-handle-right-${taskId}`);
    const rhBox = await rightHandle.boundingBox();
    expect(rhBox).not.toBeNull();
    const cellEl = page.locator('[data-testid="gantt-timeline-cell"]').first();
    const cellWidth = (await cellEl.boundingBox())!.width;
    await page.mouse.move(rhBox!.x + rhBox!.width / 2, rhBox!.y + rhBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(rhBox!.x + rhBox!.width / 2 + Math.max(120, cellWidth * 0.08), rhBox!.y + rhBox!.height / 2, { steps: 6 });
    await page.mouse.up();

    const rescheduleDialog = page.getByTestId('gantt-reschedule-dialog');
    await expect(rescheduleDialog).toBeVisible();
    // Ustaw dokładną datę końcową dla deterministycznej weryfikacji
    await page.locator('#gantt-reschedule-due').fill(newBlockerDue);
    await expect(page.getByTestId('gantt-reschedule-affected-order-cost-p170-open')).toBeVisible();
    await expect(page.getByTestId('gantt-reschedule-skipped-order-cost-p170-done')).toBeVisible();
    await expect(page.getByTestId('gantt-reschedule-skipped-order-cost-p170-paid')).toBeVisible();

    const reschedAxe = await new AxeBuilder({ page })
      .include('[data-testid="gantt-reschedule-dialog"]')
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    expect(reschedAxe.violations).toEqual([]);

    await page.getByTestId('gantt-reschedule-accept').click();
    await expect(rescheduleDialog).toBeHidden();

    // Otwarte zamówienie przesunęło się o +3 dni (z openOrderedAt..openDeliveryDue)
    const openBar = page
      .locator('[data-testid="gantt-contractor-row"][data-cost-id="cost-p170-open"][data-contractor-kind="execution"]')
      .locator('[data-testid="gantt-contractor-bar"]');
    await expect(openBar).toHaveAttribute('data-start-date', addDaysIso(openOrderedAt, 3));
    await expect(openBar).toHaveAttribute('data-due-date', addDaysIso(openDeliveryDue, 3));

    // Przeciągnięcie samego pomarańczowego paska zamówienia otwiera modal potwierdzenia
    await openBar.scrollIntoViewIfNeeded();
    const obBox = await openBar.boundingBox();
    expect(obBox).not.toBeNull();
    await page.mouse.move(obBox!.x + obBox!.width / 2, obBox!.y + obBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(obBox!.x + obBox!.width / 2 + 120, obBox!.y + obBox!.height / 2, { steps: 6 });
    await page.mouse.up();
    await expect(page.getByTestId('gantt-contractor-dialog')).toBeVisible();
    await expect(page.getByTestId('gantt-contractor-dialog')).toContainText(
      'Potwierdź zmianę terminu zamówienia'
    );
    await page.getByTestId('gantt-contractor-close').click();
  });
});
