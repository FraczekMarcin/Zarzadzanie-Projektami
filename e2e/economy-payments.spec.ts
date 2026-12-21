import { test, expect, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p141.e2e@example.pl';
const ADMIN_PASS = 'Wiosna-Katowice-2026!';
const AXE_TAGS = ['wcag2a', 'wcag2aa'];

function getCurrentYearWarsaw(): number {
  const formatted = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Warsaw',
    year: 'numeric',
  }).format(new Date());
  return Number(formatted);
}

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
  throw new Error(`Serwer E2E P141 nie odpowiedział na ${baseUrl}/api/health`);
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

async function applyTheme(page: Page, theme: 'light' | 'dark'): Promise<void> {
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

async function loginThroughUi(page: Page, baseUrl: string): Promise<void> {
  await page.goto(baseUrl);
  await expect(page.getByRole('button', { name: 'Zaloguj do pracowni' })).toBeVisible();
  await page.getByLabel(/Adres e-mail/i).fill(ADMIN_EMAIL);
  await page.getByLabel(/Hasło dostępu/i).fill(ADMIN_PASS);
  await page.getByRole('button', { name: 'Zaloguj do pracowni' }).click();
  await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
}

test.describe.serial('P141: Ekonomia — płatności i zestawienie (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  const currentYear = getCurrentYearWarsaw();
  let compAId = '';
  let compBId = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p141-'));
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
        name: 'Admin P141',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);
    const adminCookie = extractCookie(setupRes);

    const compARes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Alfa VAT E2E', letter: 'A', vatPayer: true }),
    });
    compAId = (await compARes.json()).company.id as string;

    const compBRes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Beta ZW E2E', letter: 'B', vatPayer: false }),
    });
    compBId = (await compBRes.json()).company.id as string;

    await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Alfa E2E',
        companyId: compAId,
        startDate: `${currentYear}-01-01`,
        dueDate: `${currentYear}-12-31`,
        projectValue: 20_000,
        paymentTranches: [
          {
            id: 'tr-paid',
            title: 'Zaliczka Potwierdzona',
            amountNet: 10_000,
            amountGross: 12_300,
            dueDate: `${currentYear}-01-15`,
            isPaid: true,
            paidAt: `${currentYear}-01-12`,
          },
          {
            id: 'tr-overdue',
            title: 'Rata Zaległa Alfa',
            amountNet: 4_000,
            amountGross: 4_920,
            dueDate: `${currentYear}-01-02`,
            isPaid: false,
          },
          {
            id: 'tr-plan',
            title: 'Rata Przyszła Alfa',
            amountNet: 6_000,
            amountGross: 7_380,
            dueDate: `${currentYear}-12-30`,
            isPaid: false,
          },
        ],
      }),
    });

    await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Beta E2E',
        companyId: compBId,
        startDate: `${currentYear}-01-01`,
        dueDate: `${currentYear}-12-31`,
        projectValue: 10_000,
        costs: [
          {
            id: 'cost-b-plan',
            title: 'Geodeta Beta',
            category: 'mapa',
            amountNet: 2_000,
            amountGross: 2_460,
            date: `${currentYear}-02-01`,
            dueDate: `${currentYear}-12-29`,
            status: 'planned',
            isPaid: false,
          },
        ],
      }),
    });
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
    }
    if (tempDataDir) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('przełącza zakładki, filtruje firmę, pokazuje sekcję Zaległe, eksportuje CSV i przechodzi axe w obu motywach', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl);
    await page.getByRole('button', { name: 'Ekonomia' }).click();

    const section = page.getByTestId('economy-payments-section');
    await expect(section).toBeVisible();

    // Sekcja Zaległe i kierunek tekstowy
    await expect(page.getByTestId('economy-payments-overdue-section')).toBeVisible();
    await expect(page.getByTestId('economy-payments-overdue-section')).toContainText('Zaległe');
    await expect(page.getByTestId('economy-payments-overdue-table')).toContainText('Wpływ');
    await expect(page.getByTestId('economy-payments-planned-table')).toContainText('Wydatek');

    // Axe w obu motywach dla widoku Nadchodzące
    await applyTheme(page, 'light');
    expect(
      (
        await new AxeBuilder({ page })
          .include('[data-testid="economy-payments-section"]')
          .withTags(AXE_TAGS)
          .analyze()
      ).violations
    ).toEqual([]);
    await applyTheme(page, 'dark');
    expect(
      (
        await new AxeBuilder({ page })
          .include('[data-testid="economy-payments-section"]')
          .withTags(AXE_TAGS)
          .analyze()
      ).violations
    ).toEqual([]);

    // Filtr firmy
    await page.getByTestId(`economy-payments-company-btn-${compBId}`).click();
    await expect(page.getByTestId('economy-payments-overdue-section')).toBeHidden();
    await expect(page.getByTestId('economy-payments-planned-table')).toContainText('Geodeta Beta');
    await expect(page.getByTestId('economy-payments-planned-table')).not.toContainText('Rata Przyszła Alfa');
    await page.getByTestId('economy-payments-company-btn-all').click();
    await expect(page.getByTestId('economy-payments-overdue-section')).toBeVisible();

    // Eksport CSV z widoku nadchodzących
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('economy-payments-export-csv').click(),
    ]);
    expect(download.suggestedFilename()).toContain('ekonomia-platnosci-nadchodzace');
    const dlPath = await download.path();
    if (dlPath) {
      const content = fs.readFileSync(dlPath, 'utf-8');
      expect(content.startsWith('\uFEFF')).toBe(true);
      expect(content).toContain('Rata Zaległa Alfa');
      expect(content).toContain('2460,00');
    }

    // Zakładka Wykonane (potwierdzone) + axe
    await page.getByTestId('economy-payments-tab-confirmed').click();
    await expect(page.getByTestId('economy-payments-confirmed-table')).toContainText(
      'Zaliczka Potwierdzona'
    );
    await applyTheme(page, 'light');
    expect(
      (
        await new AxeBuilder({ page })
          .include('[data-testid="economy-payments-section"]')
          .withTags(AXE_TAGS)
          .analyze()
      ).violations
    ).toEqual([]);
    await applyTheme(page, 'dark');
    expect(
      (
        await new AxeBuilder({ page })
          .include('[data-testid="economy-payments-section"]')
          .withTags(AXE_TAGS)
          .analyze()
      ).violations
    ).toEqual([]);

    // Zakładka Zestawienie + axe
    await page.getByTestId('economy-payments-tab-summary').click();
    await expect(page.getByTestId('economy-payments-summary-card-potwierdzone')).toBeVisible();
    await expect(page.getByTestId('economy-payments-months-table')).toBeVisible();
    await expect(page.getByTestId('economy-payments-companies-table')).toBeVisible();
    await applyTheme(page, 'light');
    expect(
      (
        await new AxeBuilder({ page })
          .include('[data-testid="economy-payments-section"]')
          .withTags(AXE_TAGS)
          .analyze()
      ).violations
    ).toEqual([]);
    await applyTheme(page, 'dark');
    expect(
      (
        await new AxeBuilder({ page })
          .include('[data-testid="economy-payments-section"]')
          .withTags(AXE_TAGS)
          .analyze()
      ).violations
    ).toEqual([]);
  });
});
