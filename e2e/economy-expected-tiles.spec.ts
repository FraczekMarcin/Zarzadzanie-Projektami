import { test, expect, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p163.e2e@example.pl';
const ADMIN_PASS = 'Wiosna-Gdansk-2026!';
const AXE_TAGS = ['wcag2a', 'wcag2aa'];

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
  throw new Error(`Serwer E2E P163 nie odpowiedział na ${baseUrl}/api/health`);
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

test.describe.serial('P163: klikalne kafle w Ekonomii (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let compAId = '';
  let compBId = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p163-'));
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
        name: 'Admin P163',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);
    const adminCookie = extractCookie(setupRes);

    const compARes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Alfa VAT P163', letter: 'A', vatPayer: true }),
    });
    compAId = (await compARes.json()).company.id as string;

    const compBRes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Beta ZW P163', letter: 'B', vatPayer: false }),
    });
    compBId = (await compBRes.json()).company.id as string;

    const projARes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Alfa P163',
        companyId: compAId,
        startDate: '2026-01-01',
        dueDate: '2026-12-31',
        projectValue: 20_000,
        projectVatRate: 23,
        paymentTranches: [
          {
            id: 'tr-p163-new',
            title: 'Rata nowsza Alfa',
            amountNet: 5_000,
            amountGross: 6_150,
            dueDate: '2026-12-20',
            isPaid: false,
          },
          {
            id: 'tr-p163-old',
            title: 'Rata starsza Alfa',
            amountNet: 3_000,
            amountGross: 3_690,
            dueDate: '2026-04-10',
            isPaid: false,
          },
          {
            id: 'tr-p163-paid',
            title: 'Rata zapłacona Alfa',
            amountNet: 2_000,
            amountGross: 2_460,
            dueDate: '2026-02-01',
            isPaid: true,
            paidAt: '2026-02-02',
          },
        ],
        quotations: [
          {
            id: 'q-p163-nodate',
            title: 'Wycena bez terminu Alfa',
            type: 'przychod',
            isSelected: true,
            quantity: 1,
            unit: 'kpl',
            unitPriceNet: 700,
            vatRate: 23,
            totalNet: 700,
            totalGross: 861,
            status: 'accepted',
            isPaid: false,
          },
        ],
        costs: [
          {
            id: 'cost-p163-dated',
            title: 'Geodeta Alfa',
            category: 'mapa',
            amountNet: 1_500,
            amountGross: 1_845,
            date: '2026-03-01',
            dueDate: '2026-10-05',
            status: 'planned',
            isPaid: false,
          },
          {
            id: 'cost-p163-nodate',
            title: 'Koszt bez terminu Alfa',
            category: 'inne',
            amountNet: 400,
            amountGross: 492,
            date: '2026-03-05',
            status: 'incurred',
            isPaid: false,
          },
        ],
      }),
    });
    if (!projARes.ok) throw new Error(`create project A failed: ${projARes.status}`);

    const projBRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Beta P163',
        companyId: compBId,
        startDate: '2026-01-01',
        dueDate: '2026-12-31',
        projectValue: 10_000,
        costs: [
          {
            id: 'cost-p163-beta',
            title: 'Geologia Beta ZW',
            category: 'geologia',
            amountNet: 1_000,
            amountGross: 1_230,
            date: '2026-04-01',
            dueDate: '2026-11-15',
            status: 'planned',
            isPaid: false,
          },
        ],
      }),
    });
    if (!projBRes.ok) throw new Error(`create project B failed: ${projBRes.status}`);
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
    }
    if (tempDataDir) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('otwiera okna Grupy A ze zgodnymi sumami (netto/brutto), pozycjami „Bez terminu”, nawigacją do wiersza i przechodzi axe w obu motywach', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await loginThroughUi(page, baseUrl);
    await page.getByRole('button', { name: 'Ekonomia' }).click();

    const inflowTile = page.getByTestId('economy-kpi-expected-inflow');
    const outflowTile = page.getByTestId('economy-kpi-expected-outflow');
    const balanceTile = page.getByTestId('economy-kpi-expected-balance');

    await expect(inflowTile).toBeVisible();
    await expect(outflowTile).toBeVisible();
    await expect(balanceTile).toBeVisible();

    // 1. Oczekiwane wpływy (netto): 5000 + 3000 = 8 000,00 zł (+ bez terminu 700,00 zł osobno)
    await expect(inflowTile).toContainText('8 000,00 zł');
    await inflowTile.click();

    const modal = page.getByTestId('expected-payments-breakdown-modal');
    await expect(modal).toBeVisible();
    await expect(page.getByTestId('expected-payments-dated-sum-value')).toHaveText('8 000,00 zł');
    await expect(page.getByTestId('expected-payments-undated-sum-value')).toHaveText('700,00 zł');

    const datedInflowIds = await page
      .getByTestId('expected-payments-dated-list')
      .locator('li[data-testid]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-testid') || ''));
    expect(datedInflowIds).toEqual([
      'expected-payment-item-tranza-tr-p163-new',
      'expected-payment-item-tranza-tr-p163-old',
    ]);
    await expect(page.getByTestId('expected-payments-undated-list')).toContainText('Bez terminu');
    await expect(page.getByTestId('expected-payments-undated-list')).toContainText(
      'Wycena bez terminu Alfa'
    );
    await expect(modal).not.toContainText('Rata zapłacona Alfa');

    for (const theme of ['light', 'dark'] as const) {
      await applyTheme(page, theme);
      const axe = await new AxeBuilder({ page })
        .include('[data-testid="expected-payments-breakdown-modal"]')
        .withTags(AXE_TAGS)
        .analyze();
      expect(axe.violations, `axe inflow modal (${theme})`).toEqual([]);
    }
    await applyTheme(page, 'light');

    // Zamknięcie klawiszem Escape
    await page.keyboard.press('Escape');
    await expect(modal).toBeHidden();

    // 2. Oczekiwane wydatki (netto): 1500 + 1230 (Beta ZW!) = 2 730,00 zł (+ bez terminu 400,00 zł)
    await expect(outflowTile).toContainText('2 730,00 zł');
    await outflowTile.click();
    await expect(modal).toBeVisible();
    await expect(page.getByTestId('expected-payments-dated-sum-value')).toHaveText('2 730,00 zł');
    await expect(page.getByTestId('expected-payments-undated-sum-value')).toHaveText('400,00 zł');
    await page.getByTestId('expected-payments-close-btn').click();
    await expect(modal).toBeHidden();

    // 3. Przewidywane płatności (netto): 8000 - 2730 = +5 270,00 zł
    await expect(balanceTile).toContainText('+5 270,00 zł');
    await balanceTile.click();
    await expect(modal).toBeVisible();
    await expect(page.getByTestId('expected-payments-dated-sum-value')).toHaveText('+5 270,00 zł');
    await expect(modal).toContainText('Wpływ');
    await expect(modal).toContainText('Wydatek');
    for (const theme of ['light', 'dark'] as const) {
      await applyTheme(page, theme);
      const axe = await new AxeBuilder({ page })
        .include('[data-testid="expected-payments-breakdown-modal"]')
        .withTags(AXE_TAGS)
        .analyze();
      expect(axe.violations, `axe balance modal (${theme})`).toEqual([]);
    }
    await applyTheme(page, 'light');

    // 4. Kliknięcie pozycji z terminem (transza) -> zamyka okno i podświetla wiersz w ekonomii projektu
    await page.getByTestId('expected-payment-open-tranza-tr-p163-new').click();
    await expect(modal).toBeHidden();
    const highlightedTranche = page.getByTestId('economy-detail-tranche-tr-p163-new');
    await expect(highlightedTranche).toBeVisible();
    await expect(highlightedTranche).toHaveAttribute('data-selected-payment', 'true');

    await page.getByRole('button', { name: 'Powrót do listy' }).click();

    // 5. Kliknięcie pozycji bez terminu (wycena) -> zamyka okno i podświetla wiersz wyceny w ekonomii projektu
    await inflowTile.click();
    await page.getByTestId('expected-payment-open-wycena-q-p163-nodate').click();
    await expect(modal).toBeHidden();
    const highlightedQuote = page.getByTestId('economy-detail-quote-q-p163-nodate');
    await expect(highlightedQuote).toBeVisible();
    await expect(highlightedQuote).toHaveAttribute('data-selected-payment', 'true');

    await page.getByRole('button', { name: 'Powrót do listy' }).click();

    // 6. Przełączenie na tryb brutto: Oczekiwane wpływy = 6150 + 3690 = 9 840,00 zł, wydatki = 1845 + 1230 = 3 075,00 zł
    await page.getByRole('button', { name: 'Brutto' }).click();
    await expect(inflowTile).toContainText('9 840,00 zł');
    await expect(outflowTile).toContainText('3 075,00 zł');
    await expect(balanceTile).toContainText('+6 765,00 zł');

    await balanceTile.click();
    await expect(page.getByTestId('expected-payments-dated-sum-value')).toHaveText('+6 765,00 zł');
    await expect(page.getByTestId('expected-payments-undated-sum-value')).toHaveText('+369,00 zł');
    await page.keyboard.press('Escape');

    // 7. Filtr firmy (Beta ZW): modal pokazuje wyłącznie pozycje Firmy B
    await page.getByRole('tab', { name: /Beta ZW P163/i }).click();
    await expect(outflowTile).toContainText('1 230,00 zł');
    await outflowTile.click();
    await expect(page.getByTestId('expected-payments-dated-sum-value')).toHaveText('1 230,00 zł');
    await expect(modal).toContainText('Geologia Beta ZW');
    await expect(modal).not.toContainText('Geodeta Alfa');
    await expect(page.getByTestId('expected-payments-undated-section')).toBeHidden();
  });
});
