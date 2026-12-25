import { test, expect, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.gantt.ctr@example.pl';
const ADMIN_PASS = 'Klon#Zielony92!Krakow';
const LIMITED_EMAIL = 'nofin.gantt.ctr@example.pl';
const LIMITED_PASS = 'Sosna#Bursztyn84!Gdansk';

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
  throw new Error(`Izolowany serwer E2E P169 nie odpowiedział na ${baseUrl}/api/health`);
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

async function applyThemeForPage(page: Page, theme: 'light' | 'dark'): Promise<void> {
  await page.evaluate((targetTheme) => {
    localStorage.setItem('oph_theme_mode', targetTheme);
    if (targetTheme === 'dark') {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
  }, theme);
  if (theme === 'dark') {
    await expect(page.locator('html')).toHaveClass(/dark/);
  } else {
    await expect(page.locator('html')).not.toHaveClass(/dark/);
  }
}

async function loginThroughUi(
  page: Page,
  baseUrl: string,
  email: string,
  password: string,
  theme: 'light' | 'dark' = 'light'
): Promise<void> {
  await page.goto(baseUrl);
  await applyThemeForPage(page, theme);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('button', { name: 'Zaloguj do pracowni' })).toBeVisible();
  await page.getByLabel(/Adres e-mail/i).fill(email);
  await page.getByLabel(/Hasło dostępu/i).fill(password);
  await page.getByRole('button', { name: 'Zaloguj do pracowni' }).click();
  await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
  await applyThemeForPage(page, theme);
}

test.describe.serial('P169: terminy kontrahentów w harmonogramie Gantta', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let port = 0;
  let appSecret = '';
  let todayIso = '';
  let initialTaskCount = 0;

  let projectId = '';
  let contractorName = 'Geodezja Testowa P169';
  let openCostTitle = 'Mapa zasadnicza P169';
  let openOrderedAt = '';
  let openDeliveryDue = '';
  let openPaymentDue = '';
  let singleDateDue = '';
  let completedPaidAt = '';
  let scheduledPaymentDue = '';
  let adminCookie = '';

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
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-gantt-ctr-'));
    port = await findFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    appSecret = crypto.randomBytes(32).toString('hex');

    const now = new Date();
    todayIso = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;
    openOrderedAt = addDaysIso(todayIso, -2);
    openDeliveryDue = addDaysIso(todayIso, 6);
    openPaymentDue = addDaysIso(todayIso, 12);
    singleDateDue = addDaysIso(todayIso, 4);
    completedPaidAt = addDaysIso(todayIso, -1);
    scheduledPaymentDue = addDaysIso(todayIso, 15);

    await startServer();

    const setupRes = await fetch(`${baseUrl}/api/auth/setup-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Admin Gantt P169',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) {
      throw new Error(`setup-admin failed: ${setupRes.status} ${await setupRes.text()}`);
    }

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASS }),
    });
    adminCookie = extractSessionCookie(loginRes);

    const ctrRes = await fetch(`${baseUrl}/api/contractors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: contractorName,
        categoryIds: ['inne'],
        isActive: true,
      }),
    });
    if (!ctrRes.ok) throw new Error(`POST /api/contractors failed: ${ctrRes.status} ${await ctrRes.text()}`);
    const contractorId = (await ctrRes.json()).contractor.id as string;

    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Kontrahenci P169',
        shortName: 'P169 CTR',
        key: 'GP169',
        startDate: addDaysIso(todayIso, -10),
        endDate: addDaysIso(todayIso, 30),
      }),
    });
    if (!projRes.ok) throw new Error(`POST /api/projects failed: ${projRes.status}`);
    projectId = (await projRes.json()).project.id as string;

    // Zadanie bazowe + kamień milowy + zadanie płatności dla scheduledTaskId
    const createTask = async (payload: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ projectId, ...payload }),
      });
      if (!res.ok) throw new Error(`POST /api/tasks failed: ${res.status} ${await res.text()}`);
      return (await res.json()).task;
    };

    await createTask({
      title: 'Projekt wykonawczy P169',
      startDate: addDaysIso(todayIso, -3),
      dueDate: addDaysIso(todayIso, 5),
      durationDays: 9,
      status: 'in_progress',
      priority: 'critical',
    });

    await createTask({
      title: 'Kamień milowy klienta P169',
      startDate: addDaysIso(todayIso, 2),
      dueDate: addDaysIso(todayIso, 2),
      durationDays: 1,
      status: 'to_do',
      isMilestone: true,
    });

    const scheduledPayTask = await createTask({
      title: 'Zadanie płatności P169',
      startDate: scheduledPaymentDue,
      dueDate: scheduledPaymentDue,
      durationDays: 1,
      status: 'to_do',
    });

    // Utwórz użytkownika z uprawnieniami contractors.view + projects.view bez finance.view
    const createUserRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Widz Bez Finansów P169',
        email: LIMITED_EMAIL,
        password: LIMITED_PASS,
        role: 'viewer',
        permissionGrants: ['contractors.view'],
        permissionDenials: ['finance.view'],
      }),
    });
    if (!createUserRes.ok) {
      throw new Error(`POST /api/users failed: ${createUserRes.status} ${await createUserRes.text()}`);
    }
    const limitedUserId = (await createUserRes.json()).user.id as string;

    // Bezpośrednio zapisz koszty w app_state.json i zrestartuj serwer
    const statePath = path.join(tempDataDir, 'app_state.json');
    const rawState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const proj = rawState.projects.find((p: any) => p.id === projectId);
    const companyId = proj.companyId;
    const limitedUser = rawState.users.find((u: any) => u.id === limitedUserId);
    if (limitedUser) {
      if (companyId) limitedUser.companyIds = [companyId];
      limitedUser.permissionGrants = ['contractors.view'];
      limitedUser.permissionDenials = ['finance.view'];
    }
    if (Array.isArray(proj.memberIds)) {
      if (!proj.memberIds.includes(limitedUserId)) proj.memberIds.push(limitedUserId);
    } else {
      proj.memberIds = [limitedUserId];
    }
    proj.costs = [
      {
        id: 'cost-open-range',
        projectId,
        title: openCostTitle,
        category: 'mapa',
        amountNet: 3200,
        amountGross: 3936,
        vatRate: 23,
        contractorId,
        contractorName,
        orderStatus: 'in_progress',
        orderedAt: openOrderedAt,
        deliveryDueDate: openDeliveryDue,
        dueDate: openPaymentDue,
        date: openOrderedAt,
        status: 'incurred',
        isPaid: false,
      },
      {
        id: 'cost-single-date',
        projectId,
        title: 'Szkic sytuacyjny P169',
        category: 'mapa',
        amountNet: 750,
        amountGross: 922.5,
        vatRate: 23,
        contractorId,
        contractorName,
        orderStatus: 'ordered',
        deliveryDueDate: singleDateDue,
        date: todayIso,
        status: 'planned',
        isPaid: false,
      },
      {
        id: 'cost-completed-paid',
        projectId,
        title: 'Operat zakończony P169',
        category: 'podwykonawca',
        amountNet: 1800,
        amountGross: 2214,
        vatRate: 23,
        contractorId,
        contractorName,
        orderStatus: 'accepted',
        paidAt: completedPaidAt,
        date: addDaysIso(todayIso, -5),
        status: 'paid',
        isPaid: true,
      },
      {
        id: 'cost-scheduled-pay',
        projectId,
        title: 'Zamówienie ze scheduledTaskId P169',
        category: 'geologia',
        amountNet: 2100,
        amountGross: 2583,
        vatRate: 23,
        contractorId,
        contractorName,
        orderStatus: 'in_progress',
        orderedAt: addDaysIso(todayIso, 1),
        deliveryDueDate: addDaysIso(todayIso, 9),
        dueDate: scheduledPaymentDue,
        scheduledTaskId: scheduledPayTask.id,
        date: addDaysIso(todayIso, 1),
        status: 'incurred',
        isPaid: false,
      },
    ];
    initialTaskCount = rawState.tasks.length;
    fs.writeFileSync(statePath, JSON.stringify(rawState, null, 2), 'utf8');

    serverProc?.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    await startServer();

    const relogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASS }),
    });
    adminCookie = extractSessionCookie(relogin);
  });

  test.afterAll(async () => {
    if (serverProc && serverProc.exitCode === null) {
      serverProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
    }
    if (tempDataDir && fs.existsSync(tempDataDir)) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('pokazuje pasek, punkt, romb zakończenia bez duplikatu scheduledTaskId, przechodzi axe w trybie jasnym i ciemnym oraz nie tworzy zadań', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1280, height: 800 });

    // Pobierz daty z widoku Kontrahentów (API feed) dla porównania
    const ordersRes = await fetch(`${baseUrl}/api/contractors/orders`, {
      headers: { Cookie: adminCookie },
    });
    expect(ordersRes.status).toBe(200);
    const ordersFeed = await ordersRes.json();
    const openOrder = ordersFeed.orders.find((o: any) => o.costId === 'cost-open-range');
    expect(openOrder).toBeDefined();

    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS, 'light');
    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Harmonogram Gantta', exact: true }).click();
    await expect(page.getByTestId('gantt-scroll-container')).toBeVisible();

    // Pasek zakresu zamówienia
    const execBar = page
      .getByTestId('gantt-contractor-bar')
      .filter({ hasText: openCostTitle });
    await expect(execBar).toBeVisible();
    await expect(execBar).toHaveAttribute('data-start-date', openOrder.orderedAt);
    await expect(execBar).toHaveAttribute('data-due-date', openOrder.deliveryDueDate);
    await expect(execBar).toHaveAttribute('data-draggable', 'false');

    // Punkt dla pojedynczej daty
    const singlePoint = page
      .getByTestId('gantt-contractor-point')
      .filter({ hasText: 'Szkic sytuacyjny P169' });
    await expect(singlePoint).toBeVisible();
    await expect(singlePoint).toHaveAttribute('data-start-date', singleDateDue);
    await expect(singlePoint).toHaveAttribute('data-missing-date', 'orderedAt');

    // Termin płatności bez scheduledTaskId jest widoczny
    const payPoint = page
      .getByTestId('gantt-contractor-point')
      .filter({ hasText: openCostTitle });
    await expect(payPoint).toBeVisible();
    await expect(payPoint).toHaveAttribute('data-kind', 'payment_due');
    await expect(payPoint).toHaveAttribute('data-start-date', openOrder.dueDate);

    // Termin płatności ZE scheduledTaskId NIE pojawia się drugi raz
    const duplicatePay = page
      .getByTestId('gantt-contractor-row')
      .filter({ hasText: 'Zamówienie ze scheduledTaskId P169' })
      .locator('[data-kind="payment_due"]');
    await expect(duplicatePay).toHaveCount(0);

    // Romb dla zakończonego zamówienia (paidAt fallback)
    const completedDiamond = page.getByTestId('gantt-contractor-diamond');
    await expect(completedDiamond).toBeVisible();
    await expect(completedDiamond).toHaveAttribute('data-date-source', 'paidAt');
    await expect(completedDiamond).toHaveAttribute('data-start-date', completedPaidAt);
    await expect(completedDiamond).toContainText('Zamówienie zakończone');

    // Sprawdź kolejność: wiersze kontrahentów znajdują się pod zadaniami projektu
    const orderInfo = await page.evaluate((pid) => {
      const contractorRows = Array.from(document.querySelectorAll('[data-testid="gantt-contractor-row"]'));
      return {
        count: contractorRows.length,
        allMatchProject: contractorRows.every((el) => el.getAttribute('data-project-id') === pid),
      };
    }, projectId);
    expect(orderInfo.count).toBeGreaterThanOrEqual(4);
    expect(orderInfo.allMatchProject).toBe(true);

    // Przełącznik ukrywania/pokazywania terminów kontrahentów
    const toggle = page.getByTestId('toggle-show-contractor-items');
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(page.getByTestId('gantt-contractor-row')).toHaveCount(0);
    await toggle.click();
    await expect(page.getByTestId('gantt-contractor-row')).toHaveCount(orderInfo.count);

    // Filtr priorytetu 'critical' ukrywa wiersze kontrahentów
    const prioritySelect = page.getByRole('combobox', { name: /Priorytet|Filtruj po priorytecie/i });
    if ((await prioritySelect.count()) > 0) {
      await prioritySelect.selectOption('critical');
      await expect(page.getByTestId('gantt-contractor-row')).toHaveCount(0);
      await prioritySelect.selectOption('all');
      await expect(page.getByTestId('gantt-contractor-row')).toHaveCount(orderInfo.count);
    }

    // Axe WCAG 2 A/AA w trybie jasnym i ciemnym
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const axeLight = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
    expect(
      axeLight.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')
    ).toEqual([]);

    await applyThemeForPage(page, 'dark');
    const axeDark = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
    expect(
      axeDark.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')
    ).toEqual([]);
    await applyThemeForPage(page, 'light');
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    // Kliknięcie pozycji otwiera widok Kontrahentów dla danego kontrahenta
    await execBar.click();
    await expect(page.getByText(contractorName).first()).toBeVisible();

    // W app_state.json nie powstały żadne dodatkowe zadania z zamówień
    const diskState = JSON.parse(fs.readFileSync(path.join(tempDataDir, 'app_state.json'), 'utf8'));
    expect(diskState.tasks.length).toBe(initialTaskCount);
  });

  test('użytkownik bez finance.view widzi terminy kontrahentów bez kwot PLN', async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    await loginThroughUi(page, baseUrl, LIMITED_EMAIL, LIMITED_PASS, 'light');

    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Harmonogram Gantta', exact: true }).click();
    await expect(page.getByTestId('gantt-scroll-container')).toBeVisible();

    const rows = page.getByTestId('gantt-contractor-row');
    await expect(rows.first()).toBeVisible();
    const rowTexts = await rows.allInnerTexts();
    expect(rowTexts.length).toBeGreaterThanOrEqual(4);
    for (const txt of rowTexts) {
      expect(txt).not.toMatch(/\bzł\b|PLN/i);
    }
  });
});
