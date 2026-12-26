import { test, expect, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p172@example.pl';
const ADMIN_PASS = 'Klon#Zielony92!Krakow';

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
  throw new Error(`Izolowany serwer E2E P172 nie odpowiedział na ${baseUrl}/api/health`);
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

test.describe.serial('P172: legenda harmonogramu i przejścia z Kontrahentów', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let port = 0;
  let appSecret = '';
  let adminCookie = '';
  let contractorName = 'Geodezja Nawigacja P172';
  let projectAId = '';
  let datedCostId = '';
  let undatedCostId = '';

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
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p172-'));
    port = await findFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    appSecret = crypto.randomBytes(32).toString('hex');

    const now = new Date();
    const todayIso = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;

    await startServer();

    const setupRes = await fetch(`${baseUrl}/api/auth/setup-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Admin P172',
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
    if (!ctrRes.ok) throw new Error(`POST /api/contractors failed: ${ctrRes.status}`);
    const contractorId = (await ctrRes.json()).contractor.id as string;

    const createProject = async (name: string, key: string) => {
      const res = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name,
          key,
          startDate: addDaysIso(todayIso, -5),
          endDate: addDaysIso(todayIso, 25),
        }),
      });
      if (!res.ok) throw new Error(`POST /api/projects failed: ${res.status}`);
      return (await res.json()).project.id as string;
    };

    projectAId = await createProject('Projekt A Zamówienia P172', 'PA172');
    await createProject('Projekt B Filtr P172', 'PB172');

    datedCostId = 'cost-dated-p172';
    undatedCostId = 'cost-undated-p172';

    const financeRes = await fetch(`${baseUrl}/api/projects/${projectAId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        costs: [
          {
            id: datedCostId,
            projectId: projectAId,
            title: 'Zamówienie z datami P172',
            category: 'podwykonawca',
            contractorId,
            contractorName,
            amountNet: 4000,
            amountGross: 4920,
            vatRate: 23,
            date: todayIso,
            status: 'incurred',
            orderStatus: 'in_progress',
            orderedAt: addDaysIso(todayIso, -1),
            deliveryDueDate: addDaysIso(todayIso, 7),
          },
          {
            id: undatedCostId,
            projectId: projectAId,
            title: 'Zamówienie bez dat P172',
            category: 'podwykonawca',
            contractorId,
            contractorName,
            amountNet: 1500,
            amountGross: 1845,
            vatRate: 23,
            date: todayIso,
            status: 'planned',
            orderStatus: 'planned',
          },
        ],
      }),
    });
    if (!financeRes.ok) {
      throw new Error(`PATCH /api/projects/${projectAId} failed: ${financeRes.status} ${await financeRes.text()}`);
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

  test('legenda w stopce zawiera wszystkie wymagane pozycje nawet bez przetargów i przechodzi axe (light/dark)', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS, 'light');
    await page.getByRole('button', { name: /Harmonogram|Gantt/i }).first().click();

    const legend = page.getByTestId('gantt-legend');
    await expect(legend).toBeVisible();
    await expect(legend).toContainText('Czas opracowania');
    await expect(legend).toContainText('Termin płatności');
    await expect(legend).toContainText('Zamówienie zakończone');
    await expect(legend).toContainText('Przetargi: składanie ofert');
    await expect(legend).toContainText('Rozstrzygnięcie');
    await expect(legend).toContainText('Planowane wykonanie');

    const axeLight = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa'])
      .include('[data-testid="gantt-legend"]')
      .analyze();
    expect(axeLight.violations).toEqual([]);

    await applyThemeForPage(page, 'dark');
    const axeDark = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa'])
      .include('[data-testid="gantt-legend"]')
      .analyze();
    expect(axeDark.violations).toEqual([]);
  });

  test('zamówienie z datami przechodzi klawiaturą do podświetlonego wiersza w harmonogramie (z czyszczeniem filtrów), a bez dat do wiersza w Ekonomii', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS, 'light');

    // Przejdź do Kontrahentów i otwórz szczegóły kontrahenta
    await page.getByRole('button', { name: /Kontrahenci/i }).first().click();
    await page.getByRole('button', { name: new RegExp(contractorName) }).first().click();

    const datedBtn = page.locator(
      `[data-testid="contractor-order-open-link"][data-cost-id="${datedCostId}"]`
    );
    const undatedBtn = page.locator(
      `[data-testid="contractor-order-open-link"][data-cost-id="${undatedCostId}"]`
    );
    await expect(datedBtn).toBeVisible();
    await expect(undatedBtn).toBeVisible();
    await expect(datedBtn).toHaveAttribute('data-target-view', 'gantt');
    await expect(undatedBtn).toHaveAttribute('data-target-view', 'economy');

    // Brak zagnieżdżonych elementów interaktywnych
    const nestedCount = await page.evaluate(() => {
      const buttons = Array.from(
        document.querySelectorAll('[data-testid="contractor-order-open-link"]')
      );
      return buttons.filter((btn) =>
        Boolean(btn.querySelector('a, button, input, select, textarea, [role="button"]'))
      ).length;
    });
    expect(nestedCount).toBe(0);

    // Axe na szczegółach kontrahenta (light i dark)
    const axeCtrLight = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa'])
      .include('table')
      .analyze();
    expect(axeCtrLight.violations).toEqual([]);

    await applyThemeForPage(page, 'dark');
    const axeCtrDark = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa'])
      .include('table')
      .analyze();
    expect(axeCtrDark.violations).toEqual([]);
    await applyThemeForPage(page, 'light');

    // Aktywacja zamówienia z datami przez klawiaturę (Enter) -> harmonogram z podświetleniem
    await datedBtn.focus();
    await page.keyboard.press('Enter');

    const highlightedRow = page.locator(
      `[data-testid="gantt-contractor-row"][data-project-id="${projectAId}"][data-cost-id="${datedCostId}"]`
    );
    await expect(highlightedRow).toBeVisible();
    await expect(highlightedRow).toHaveAttribute('data-highlighted', 'true');

    // Wróć do Kontrahentów i kliknij zamówienie bez dat -> Ekonomia projektu z podświetlonym wierszem kosztu
    await page.getByRole('button', { name: /Kontrahenci/i }).first().click();
    await page.getByRole('button', { name: new RegExp(contractorName) }).first().click();
    await page
      .locator(`[data-testid="contractor-order-open-link"][data-cost-id="${undatedCostId}"]`)
      .click();

    const economyCostRow = page.getByTestId(`economy-detail-cost-${undatedCostId}`);
    await expect(economyCostRow).toBeVisible();
    await expect(economyCostRow).toHaveAttribute('data-selected-payment', 'true');
  });
});
