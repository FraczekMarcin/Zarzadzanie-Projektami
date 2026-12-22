import { test, expect, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p139.e2e@example.pl';
const ADMIN_PASS = 'Zima-Wroclaw-2026!';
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
  throw new Error(`Serwer E2E P139 nie odpowiedział na ${baseUrl}/api/health`);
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

test.describe.serial('P139: Wykorzystanie limitu przychodu VAT — modal listy pozycji (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  const currentYear = getCurrentYearWarsaw();
  let exemptCompanyId = '';
  let projectId = '';
  let biddingTenderId = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p139-'));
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
        name: 'Admin P139',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);
    const adminCookie = extractCookie(setupRes);

    const compRes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Studio BezVAT E2E', letter: 'Z', vatPayer: false }),
    });
    if (!compRes.ok) throw new Error(`company failed: ${compRes.status}`);
    exemptCompanyId = (await compRes.json()).company.id as string;

    const limGet = await fetch(`${baseUrl}/api/vat-limits`, {
      headers: { Cookie: adminCookie },
    });
    const rev = (await limGet.json()).revision as number;
    const limPut = await fetch(`${baseUrl}/api/vat-limits`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': String(rev),
      },
      body: JSON.stringify({ limits: [{ year: currentYear, limitPln: 200_000 }] }),
    });
    if (!limPut.ok) throw new Error(`vat-limits PUT failed: ${limPut.status}`);

    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Modernizacja Biblioteki',
        companyId: exemptCompanyId,
        startDate: `${currentYear}-01-05`,
        dueDate: `${currentYear}-11-15`,
        projectValue: 130_000,
        paymentTranches: [
          {
            id: 'tr-paid',
            title: 'Zaliczka',
            amountNet: 50_000,
            amountGross: 50_000,
            dueDate: `${currentYear}-02-10`,
            isPaid: true,
            paidAmount: 50_000,
          },
          {
            id: 'tr-plan',
            title: 'Końcowa',
            amountNet: 30_000,
            amountGross: 30_000,
            dueDate: `${currentYear}-12-01`,
            isPaid: false,
          },
          {
            id: 'tr-skip',
            title: 'Pominięta',
            amountNet: 50_000,
            amountGross: 50_000,
            dueDate: `${currentYear}-12-10`,
            isPaid: false,
            isSkipped: true,
          },
        ],
      }),
    });
    if (!projRes.ok) throw new Error(`project failed: ${projRes.status}`);
    projectId = (await projRes.json()).project.id as string;

    const bidRes = await fetch(`${baseUrl}/api/tenders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Przetarg Park Miejski',
        referenceNumber: `ZP/${currentYear}/77`,
        contractingAuthority: 'Gmina Test',
        resolutionDate: `${currentYear}-05-01`,
        executionDate: `${currentYear}-10-20`,
        status: 'announced',
        priceBasis: 'net',
        companyId: exemptCompanyId,
        participation: 'bidding',
        bidders: [{ id: 'b1', name: 'Studio BezVAT E2E', price: 40_000, isOurs: true }],
      }),
    });
    if (!bidRes.ok) throw new Error(`bidding tender failed: ${bidRes.status}`);
    biddingTenderId = (await bidRes.json()).tender.id as string;

    const watchRes = await fetch(`${baseUrl}/api/tenders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Przetarg Obserwowany Ukryty',
        contractingAuthority: 'Gmina Test',
        resolutionDate: `${currentYear}-05-01`,
        executionDate: `${currentYear}-10-20`,
        status: 'announced',
        priceBasis: 'net',
        companyId: exemptCompanyId,
        participation: 'watching',
        bidders: [{ id: 'b1', name: 'Studio BezVAT E2E', price: 90_000, isOurs: true }],
      }),
    });
    if (!watchRes.ok) throw new Error(`watching tender failed: ${watchRes.status}`);

    const noCompRes = await fetch(`${baseUrl}/api/tenders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Przetarg Bez Firmy Ukryty',
        contractingAuthority: 'Gmina Test',
        resolutionDate: `${currentYear}-05-01`,
        executionDate: `${currentYear}-10-20`,
        status: 'announced',
        priceBasis: 'net',
        participation: 'bidding',
        bidders: [{ id: 'b1', name: 'Nasza', price: 70_000, isOurs: true }],
      }),
    });
    if (!noCompRes.ok) throw new Error(`no-company tender failed: ${noCompRes.status}`);
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
    }
    if (tempDataDir) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('otwiera modal z wiersza limitu, weryfikuje sumę i dostępność AA, zamyka Esc/tłem i przechodzi do ekonomii projektu', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl);
    await page.getByRole('button', { name: 'Ekonomia' }).click();

    const row = page.getByTestId(`economy-vat-limit-row-${exemptCompanyId}-${currentYear}`);
    await expect(row).toBeVisible();

    // Jeden element interaktywny w wierszu bez zagnieżdżeń
    const interactiveInRow = row.locator('button, a, input, select, textarea, [tabindex]:not([tabindex="-1"])');
    await expect(interactiveInRow).toHaveCount(1);

    await page.getByTestId(`economy-vat-limit-row-btn-${exemptCompanyId}-${currentYear}`).click();

    const modal = page.getByTestId('vat-limit-breakdown-modal');
    await expect(modal).toBeVisible();

    // Poprawne pozycje: projekt + przetarg bidding ze statusem; brak watching i bez firmy
    await expect(page.getByTestId(`vat-limit-breakdown-item-projekt-${projectId}`)).toBeVisible();
    const tenderItem = page.getByTestId(`vat-limit-breakdown-item-przetarg-${biddingTenderId}`);
    await expect(tenderItem).toBeVisible();
    await expect(page.getByTestId(`vat-limit-breakdown-tender-badge-${biddingTenderId}`)).toHaveText(
      /Przetarg · Trwający/
    );
    await expect(modal).not.toContainText('Przetarg Obserwowany Ukryty');
    await expect(modal).not.toContainText('Przetarg Bez Firmy Ukryty');

    // Przetarg jest jednym elementem interaktywnym (button), bez zagnieżdżeń
    await expect(tenderItem.locator('button, a')).toHaveCount(1);
    await expect(page.getByTestId(`vat-limit-breakdown-open-tender-${biddingTenderId}`)).toBeVisible();

    // Suma równa wartości wiersza (50 000 + 30 000 + 40 000 = 120 000)
    await expect(page.getByTestId('vat-limit-breakdown-sum-total')).toContainText('120');

    // Axe WCAG 2A/2AA w trybie jasnym i ciemnym
    await applyTheme(page, 'light');
    const lightScan = await new AxeBuilder({ page })
      .include('[data-testid="vat-limit-breakdown-modal"]')
      .withTags(AXE_TAGS)
      .analyze();
    expect(lightScan.violations).toEqual([]);

    await applyTheme(page, 'dark');
    const darkScan = await new AxeBuilder({ page })
      .include('[data-testid="vat-limit-breakdown-modal"]')
      .withTags(AXE_TAGS)
      .analyze();
    expect(darkScan.violations).toEqual([]);

    // Zamknięcie klawiszem Escape
    await page.keyboard.press('Escape');
    await expect(modal).toBeHidden();

    // Ponowne otwarcie i zamknięcie kliknięciem w tło
    await row.click();
    await expect(modal).toBeVisible();
    await page.mouse.click(5, 5);
    await expect(modal).toBeHidden();

    // Kliknięcie przetargu zamyka modal i otwiera szczegóły tego przetargu
    await row.click();
    await expect(modal).toBeVisible();
    await page.getByTestId(`vat-limit-breakdown-open-tender-${biddingTenderId}`).click();
    await expect(modal).toBeHidden();
    await expect(page.getByRole('dialog')).toContainText('Przetarg Park Miejski');

    // Powrót do Ekonomii i kliknięcie projektu zamyka modal i otwiera ekonomię projektu
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Ekonomia' }).click();
    await row.click();
    await expect(modal).toBeVisible();
    await page.getByTestId(`vat-limit-breakdown-open-project-${projectId}`).click();
    await expect(modal).toBeHidden();
    await expect(page.getByRole('heading', { name: /Modernizacja Biblioteki/ })).toBeVisible();
  });

  test('P146: dodanie, edycja i unieważnienie przetargu Startujemy aktualizują wskaźnik, wiersz limitu i okno listy bez przeładowania', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl);
    await page.getByRole('button', { name: 'Przetargi' }).click();

    // Dodaj przetarg Startujemy z firmą zwolnioną, datą realizacji i naszą ofertą
    await page.getByRole('button', { name: /Dodaj przetarg/i }).first().click();
    const formDialog = page.getByRole('dialog', { name: /Nowy przetarg/i });
    await formDialog.getByLabel(/Nazwa przetargu/i).fill('Przetarg P146 Live');
    const authInput = formDialog.getByLabel(/Zamawiający/i).first();
    await authInput.click();
    await page.getByRole('option', { name: /Gmina Test/i }).first().click();
    await formDialog.getByTestId('tender-company').click();
    await page.getByRole('option', { name: /Studio BezVAT E2E/i }).click();
    await formDialog.getByTestId('tender-participation-bidding').check();
    await formDialog.getByTestId('tender-execution-date-input').fill(`${currentYear}-12-01`);
    await formDialog.getByRole('button', { name: 'Dodaj oferenta' }).click();
    await formDialog.getByLabel(/To nasza oferta/i).check();
    await formDialog.getByLabel(/Oferent #1/i).fill('Studio BezVAT E2E');
    await formDialog.getByLabel(/Cena oferty/i).fill('25000');

    // Wskaźnik w formularzu pokazuje tekstowo, że wartość wchodzi do wykorzystanego limitu
    const notice = formDialog.getByTestId('tender-vat-limit-notice');
    await expect(notice.getByTestId(`tender-vat-limit-notice-included-${currentYear}`)).toContainText(
      'Wartość wchodzi do wykorzystanego limitu'
    );

    await formDialog.getByRole('button', { name: 'Zapisz', exact: true }).click();
    await expect(formDialog).toBeHidden();

    // Sprawdź w Ekonomii bez przeładowania strony (120 000 + 25 000 = 145 000)
    await page.getByRole('button', { name: 'Ekonomia' }).click();
    const row = page.getByTestId(`economy-vat-limit-row-${exemptCompanyId}-${currentYear}`);
    await expect(row).toContainText('145');
    await row.click();
    const modal = page.getByTestId('vat-limit-breakdown-modal');
    await expect(modal).toBeVisible();
    await expect(modal).toContainText('Przetarg P146 Live');
    await expect(modal).toContainText('Przetarg · Trwający');
    await expect(page.getByTestId('vat-limit-breakdown-sum-total')).toContainText('145');

    // Kliknij przetarg z okna listy, zmień wartość i unieważnij -> znika z listy i sumy
    const newTenderBtn = modal.getByRole('button', { name: /Przetarg P146 Live/ });
    await newTenderBtn.click();
    await expect(modal).toBeHidden();
    const detailDialog = page.getByRole('dialog', { name: /Przetarg P146 Live/i });
    await expect(detailDialog).toContainText('Przetarg P146 Live');
    await detailDialog.getByRole('button', { name: 'Edytuj' }).click();

    const editDialog = page.getByRole('dialog', { name: /Edycja przetargu/i });
    await editDialog.getByLabel(/Cena oferty/i).fill('30000');
    await expect(editDialog.getByTestId(`tender-vat-limit-notice-included-${currentYear}`)).toContainText(
      '30 000,00'
    );
    await editDialog.getByLabel(/Status postępowania/i).selectOption('cancelled');
    await expect(editDialog.getByTestId('tender-vat-limit-notice')).toContainText(
      'Nie wlicza się do limitu (przetarg unieważniony).'
    );
    await editDialog.getByRole('button', { name: 'Zapisz', exact: true }).click();
    await expect(editDialog).toBeHidden();

    await page.getByRole('button', { name: 'Ekonomia' }).click();
    await expect(row).toContainText('120');
    await row.click();
    await expect(modal).not.toContainText('Przetarg P146 Live');
    await expect(page.getByTestId('vat-limit-breakdown-sum-total')).toContainText('120');
  });
});
