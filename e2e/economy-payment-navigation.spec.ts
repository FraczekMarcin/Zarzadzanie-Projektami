import { test, expect, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p143.e2e@example.pl';
const ADMIN_PASS = 'Jesien-Gdansk-2026!';
const AXE_TAGS = ['wcag2a', 'wcag2aa'];

function getTodayIsoWarsaw(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Warsaw',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function addDaysIso(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function getCurrentYearWarsaw(): number {
  return Number(getTodayIsoWarsaw().slice(0, 4));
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
  throw new Error(`Serwer E2E P143 nie odpowiedział na ${baseUrl}/api/health`);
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

test.describe.serial('P143: Ekonomia — kliknięcie płatności przenosi do tej płatności (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  const todayIso = getTodayIsoWarsaw();
  const currentYear = getCurrentYearWarsaw();
  const plannedInflowDate = todayIso;
  const plannedOrderDate = todayIso;
  const overdueDueDate =
    todayIso > `${currentYear}-01-05` ? `${currentYear}-01-05` : addDaysIso(todayIso, -1);
  const overdueDate = addDaysIso(overdueDueDate, -3);
  let projectId = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p143-'));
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
        name: 'Admin P143',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);
    const adminCookie = extractCookie(setupRes);

    const compRes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Alfa Nawigacja', letter: 'A', vatPayer: true }),
    });
    const compId = (await compRes.json()).company.id as string;

    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Budynek Biurowy Alfa',
        companyId: compId,
        startDate: `${currentYear}-01-01`,
        dueDate: `${currentYear}-12-31`,
        projectValue: 50_000,
        paymentTranches: [
          {
            id: 'tr-p143-inflow',
            title: 'Transza wpływ P143',
            amountNet: 12_000,
            amountGross: 14_760,
            dueDate: plannedInflowDate,
            isPaid: false,
          },
          {
            id: 'tr-p143-confirmed',
            title: 'Transza potwierdzona P143',
            amountNet: 8_000,
            amountGross: 9_840,
            dueDate: `${currentYear}-01-10`,
            isPaid: true,
            paidAt: `${currentYear}-01-09`,
          },
        ],
        costs: [
          {
            id: 'cost-p143-overdue',
            title: 'Koszt zaległy P143',
            category: 'oplaty_urzedowe',
            amountNet: 1_500,
            amountGross: 1_500,
            vatRate: 0,
            date: overdueDate,
            dueDate: overdueDueDate,
            status: 'incurred',
            isPaid: false,
          },
          {
            id: 'cost-p143-order',
            title: 'Zamówienie geodety P143',
            category: 'mapa',
            amountNet: 2_500,
            amountGross: 3_075,
            contractorName: 'GeoTest',
            orderStatus: 'accepted',
            date: `${currentYear}-01-02`,
            dueDate: plannedOrderDate,
            status: 'planned',
            isPaid: false,
          },
        ],
      }),
    });
    if (!projRes.ok) throw new Error(`create project failed: ${projRes.status}`);
    projectId = (await projRes.json()).project.id as string;
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
    }
    if (tempDataDir && fs.existsSync(tempDataDir)) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('kliknięcie zaległej płatności, wpływu i wydatku otwiera projekt i wyróżnia właściwą pozycję (z axe w jasnym i ciemnym motywie)', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await loginThroughUi(page, baseUrl);
    await page.getByRole('button', { name: 'Ekonomia' }).click();
    await expect(page.getByTestId('economy-payments-section')).toBeVisible();

    // Axe WCAG 2A/2AA dla listy klikalnych płatności (jasny i ciemny motyw)
    for (const theme of ['light', 'dark'] as const) {
      await applyTheme(page, theme);
      const axe = await new AxeBuilder({ page })
        .include('[data-testid="economy-payments-section"]')
        .withTags(AXE_TAGS)
        .analyze();
      expect(axe.violations, `axe violations (${theme})`).toEqual([]);
    }
    await applyTheme(page, 'light');

    // Każda pozycja jest pojedynczym <button> bez zagnieżdżonych elementów interaktywnych
    const overdueBtn = page.getByTestId('economy-payment-row-cost-p143-overdue');
    await expect(overdueBtn).toBeVisible();
    expect(await overdueBtn.evaluate((el) => el.tagName)).toBe('BUTTON');
    expect(
      await overdueBtn.evaluate((el) => el.querySelectorAll('a,button,input,select,textarea').length)
    ).toBe(0);

    // 1. Kliknięcie zaległego kosztu
    await overdueBtn.click();
    const highlightedCost = page.getByTestId('economy-detail-cost-cost-p143-overdue');
    await expect(highlightedCost).toBeVisible();
    await expect(highlightedCost).toHaveAttribute('data-selected-payment', 'true');
    await expect(highlightedCost).toContainText('Wybrana płatność');
    await page.getByRole('button', { name: 'Powrót do listy' }).click();

    // 2. Kliknięcie wpływu (transzy planowanej)
    const inflowBtn = page.getByTestId('economy-payment-row-tr-p143-inflow');
    await expect(inflowBtn).toBeVisible();
    await inflowBtn.click();
    const highlightedTranche = page.getByTestId('economy-detail-tranche-tr-p143-inflow');
    await expect(highlightedTranche).toBeVisible();
    await expect(highlightedTranche).toHaveAttribute('data-selected-payment', 'true');
    await expect(highlightedTranche).toContainText('Wybrana płatność');
    await page.getByRole('button', { name: 'Powrót do listy' }).click();

    // 3. Kliknięcie wydatku (zamówienia kontrahenta)
    const orderBtn = page.getByTestId('economy-payment-row-cost-p143-order');
    await expect(orderBtn).toBeVisible();
    await orderBtn.click();
    const highlightedOrder = page.getByTestId('economy-detail-cost-cost-p143-order');
    await expect(highlightedOrder).toBeVisible();
    await expect(highlightedOrder).toHaveAttribute('data-selected-payment', 'true');
    await expect(highlightedOrder).toContainText('Wybrana płatność');
  });

  test('usunięta lub nieistniejąca płatność wyświetla komunikat „Nie znaleziono tej płatności”', async ({
    page,
  }) => {
    await page.route('**/api/economy/payments*', async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      json.payments.push({
        projectId,
        numer: 'A-01',
        firmaId: json.payments[0]?.firmaId ?? null,
        kierunek: 'wydatek',
        opis: 'Usunięta pozycja P143',
        data: plannedInflowDate,
        kwota: 500,
        status: 'zaplanowana',
        zrodlo: 'koszt',
        itemId: 'missing-cost-p143',
        paymentId: 'missing-cost-p143',
        sourceType: 'koszt',
      });
      await route.fulfill({ response, json });
    });

    await loginThroughUi(page, baseUrl);
    await page.getByRole('button', { name: 'Ekonomia' }).click();
    await expect(page.getByTestId('economy-payments-section')).toBeVisible();

    await page.getByTestId('economy-payment-row-missing-cost-p143').click();
    const notFoundBanner = page.getByTestId('economy-payment-not-found');
    await expect(notFoundBanner).toBeVisible();
    await expect(notFoundBanner).toContainText('Nie znaleziono tej płatności');
  });
});
