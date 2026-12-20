import { test, expect, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p124.e2e@example.pl';
const ADMIN_PASS = 'Katedra-Beton-2026!';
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
  throw new Error(`Serwer E2E P124 nie odpowiedział na ${baseUrl}/api/health`);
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

test.describe.serial('P124: Globalny limit przychodu VAT, Ekonomia, projekty i przetargi (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  const currentYear = getCurrentYearWarsaw();
  let vatCompanyId = '';
  let exemptCompanyId = '';
  let publicClientId = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p124-'));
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
        name: 'Admin Limity VAT',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);
    const adminCookie = extractCookie(setupRes);

    const vatCompRes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Biuro VAT Alfa',
        letter: 'A',
        isActive: true,
        vatPayer: true,
      }),
    });
    if (!vatCompRes.ok) throw new Error(`create vat company failed: ${vatCompRes.status}`);
    vatCompanyId = (await vatCompRes.json()).company.id;

    const clientRes = await fetch(`${baseUrl}/api/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Gmina Testowa P124',
        kind: 'public',
      }),
    });
    if (!clientRes.ok) throw new Error(`create client failed: ${clientRes.status}`);
    publicClientId = (await clientRes.json()).client.id;
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
    }
    if (tempDataDir && fs.existsSync(tempDataDir)) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('1. Ustawienia → Firmy: globalny limit przychodu VAT (brak sekcji per firma i skrótu na liście)', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS);

    await page.getByRole('button', { name: 'Ustawienia systemu' }).click();
    const settingsDialog = page.getByRole('dialog', { name: /Ustawienia Pracowni/i });
    await expect(settingsDialog).toBeVisible();

    await settingsDialog.getByRole('tab', { name: /Firmy/i }).click();
    const globalSection = settingsDialog.getByTestId('global-vat-limits-section');
    await expect(globalSection).toBeVisible();
    await expect(globalSection).toContainText(
      'Limit przychodu firm zwolnionych z VAT (jednakowy dla wszystkich firm)'
    );
    await expect(globalSection).toContainText(
      'Limit liczony jest od zafakturowanych i przewidywanych kwot wg terminu płatności; gdy brak terminu płatności, wg daty zakończenia projektu.'
    );

    // Dodaj globalny limit na bieżący rok (200 000 zł) i sprawdź walidację >2 miejsc po przecinku
    await globalSection.getByRole('button', { name: 'Dodaj rok' }).click();
    const rows = globalSection.getByTestId('global-vat-limit-row');
    await expect(rows).toHaveCount(1);
    await expect(rows.first().locator('input[type="number"]')).toHaveValue(String(currentYear));

    await rows.first().locator('input[type="text"]').fill('200000.123');
    await globalSection.getByRole('button', { name: 'Zapisz limity' }).click();
    await expect(globalSection).toContainText(/maks\. 2 miejsca po przecinku/i);

    await rows.first().locator('input[type="text"]').fill('200000');

    // Dodaj przyszły rok (bez przychodu — nie powinien pokazywać się w Ekonomii)
    await globalSection.getByRole('button', { name: 'Dodaj rok' }).click();
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0).locator('input[type="number"]')).toHaveValue(String(currentYear + 1));
    await expect(rows.nth(0).locator('input[type="text"]')).toHaveValue('200000');

    const saveLimitsPromise = page.waitForResponse(
      (res) => res.url().includes('/api/vat-limits') && res.request().method() === 'PUT'
    );
    await globalSection.getByRole('button', { name: 'Zapisz limity' }).click();
    expect((await saveLimitsPromise).status()).toBe(200);
    await expect(globalSection).toContainText('Zapisano globalne limity przychodu VAT (2 lat).');

    // Utwórz firmę zwolnioną z VAT — brak sekcji limitów per firma w formularzu i brak skrótu na liście
    await settingsDialog.locator('#new-company-letter').selectOption('Z');
    await settingsDialog.locator('#new-company-name').fill('Pracownia Zwolniona Beta');
    const newVatGroup = settingsDialog.getByRole('group', { name: 'Status VAT nowej firmy' });
    await newVatGroup.getByRole('button', { name: 'Zwolniona z VAT' }).click();
    await expect(settingsDialog.getByTestId('new-company-vat-limits-section')).toHaveCount(0);

    const createCompanyPromise = page.waitForResponse(
      (res) => res.url().includes('/api/companies') && res.request().method() === 'POST'
    );
    await settingsDialog.getByRole('button', { name: 'Dodaj firmę' }).click();
    const createCompanyRes = await createCompanyPromise;
    expect(createCompanyRes.status()).toBe(201);
    exemptCompanyId = String((await createCompanyRes.json()).company.id);

    await expect(
      settingsDialog.getByTestId(`company-vat-limit-summary-${exemptCompanyId}`)
    ).toHaveCount(0);

    await settingsDialog.getByRole('button', { name: 'Zamknij ustawienia' }).click();
    await expect(settingsDialog).toHaveCount(0);
  });

  test('2. Nowy projekt: zielony pozostały limit, miganie przy przekroczeniu, prefers-reduced-motion oraz axe', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS);

    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Projekty', exact: true }).click();

    await page.getByRole('button', { name: 'Zarejestruj nowy projekt' }).click();
    const projectDialog = page.getByRole('dialog', { name: /Rejestracja Nowego Projektu/i });
    await expect(projectDialog).toBeVisible();

    // Płatnik VAT -> brak komunikatu o limicie
    await projectDialog.locator('#project-company-select').selectOption(vatCompanyId);
    await expect(projectDialog.getByTestId('project-vat-limit-info')).toHaveCount(0);

    // Firma ZW -> zielony pozostały limit
    await projectDialog.locator('#project-company-select').selectOption(exemptCompanyId);
    await projectDialog.locator('#project-name-input').fill('Projekt Limit 50k');
    await projectDialog.locator('#project-client-combobox').click();
    await projectDialog.locator('#project-client-combobox').fill('Gmina Testowa P124');
    await projectDialog.getByRole('option', { name: /Gmina Testowa P124/i }).click();
    await projectDialog.locator('#project-due-date').fill(`${currentYear}-12-15`);
    await projectDialog.locator('#project-value-net').fill('50000');

    const notice = projectDialog.getByTestId('project-vat-limit-info');
    await expect(notice).toBeVisible();
    await expect(notice).toHaveAttribute('data-limit-state', 'ok');
    await expect(notice).toContainText(`Limit ${currentYear}: 200 000,00 zł`);
    await expect(notice).toContainText('pozostało 150 000,00 zł po dodaniu projektu');

    const remainingGreen = notice.getByTestId(`project-vat-limit-info-remaining-${currentYear}`);
    await expect(remainingGreen).toHaveClass(/text-emerald-700/);

    // Axe check — stan zielony (w normie)
    const axeOk = await new AxeBuilder({ page })
      .include('[data-testid="project-vat-limit-info"]')
      .withTags(AXE_TAGS)
      .analyze();
    expect(axeOk.violations).toEqual([]);

    // Przekroczenie limitu -> migające czerwone tło animate-limit-blink
    await projectDialog.locator('#project-value-net').fill('210000');
    await expect(notice).toHaveAttribute('data-limit-state', 'exceeded');
    await expect(notice).toHaveClass(/animate-limit-blink/);
    await expect(notice).toContainText('Przekroczenie limitu o 10 000,00 zł');

    // Axe check — stan przekroczony
    const axeExceeded = await new AxeBuilder({ page })
      .include('[data-testid="project-vat-limit-info"]')
      .withTags(AXE_TAGS)
      .analyze();
    expect(axeExceeded.violations).toEqual([]);

    // Weryfikacja prefers-reduced-motion: reduce -> brak animacji, statyczne czerwone tło
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const reducedStyles = await notice.evaluate((el) => {
      const cs = window.getComputedStyle(el);
      return {
        animationName: cs.animationName,
        backgroundColor: cs.backgroundColor,
      };
    });
    expect(reducedStyles.animationName).toBe('none');
    expect(reducedStyles.backgroundColor).toBe('rgb(254, 226, 226)');
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    // Zapisz projekt 50 000 zł (w normie)
    await projectDialog.locator('#project-value-net').fill('50000');
    await expect(notice).toHaveAttribute('data-limit-state', 'ok');

    const createProjPromise = page.waitForResponse(
      (res) => res.url().includes('/api/projects') && res.request().method() === 'POST'
    );
    await projectDialog.getByRole('button', { name: 'Zarejestruj projekt' }).click();
    expect((await createProjPromise).status()).toBe(201);
    await expect(projectDialog).toHaveCount(0);
  });

  test('3. Ekonomia (nowe kolumny, filtr firm, ukrycie pustego roku przyszłego) oraz Przetarg wieloletni', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS);

    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Ekonomia', exact: true }).click();

    const vatSummarySection = page.getByTestId('economy-vat-limit-summary');
    await expect(vatSummarySection).toBeVisible();

    // Bieżący rok widoczny, przyszły rok bez przychodów ukryty
    const currentRow = vatSummarySection.getByTestId(
      `economy-vat-limit-row-${exemptCompanyId}-${currentYear}`
    );
    await expect(currentRow).toBeVisible();
    await expect(currentRow).toContainText('200 000,00 zł');
    await expect(currentRow).toContainText('50 000,00 zł');
    await expect(currentRow).toContainText('150 000,00 zł');
    await expect(currentRow).toContainText('W normie');

    await expect(
      vatSummarySection.getByTestId(
        `economy-vat-limit-row-${exemptCompanyId}-${currentYear + 1}`
      )
    ).toHaveCount(0);

    // Filtr firmy płatnika VAT ukrywa całą sekcję
    const companyTabList = page.getByRole('tablist', { name: 'Podział projektów według firmy' });
    await companyTabList.getByRole('tab', { name: /A - Biuro VAT Alfa/i }).click();
    await expect(vatSummarySection).toHaveCount(0);
    await companyTabList.getByRole('tab', { name: 'Wszystkie', exact: true }).click();
    await expect(vatSummarySection).toBeVisible();

    // Przetarg z terminem wykonania w przyszłym roku i płatnością częściową w bieżącym roku
    await nav.getByRole('button', { name: 'Przetargi', exact: true }).click();
    await page.getByRole('button', { name: /Nowy przetarg|Dodaj przetarg/i }).first().click();
    const tenderDialog = page.getByRole('dialog', { name: /Nowy przetarg/i });
    await expect(tenderDialog).toBeVisible();

    await tenderDialog.getByLabel(/Nazwa przetargu/i).fill('Przetarg Wieloletni P124');
    // Wybierz zamawiającego publicznego przez combobox
    const authInput = tenderDialog.getByLabel(/Zamawiający/i).first();
    await authInput.click();
    await authInput.fill('Gmina Testowa P124');
    await page.getByRole('option', { name: /Gmina Testowa P124/i }).first().click();

    await tenderDialog.getByRole('button', { name: 'Dodaj oferenta' }).click();
    await tenderDialog.getByLabel(/To nasza oferta/i).check();
    await tenderDialog.getByLabel(/Nasza firma/i).selectOption(exemptCompanyId);
    await tenderDialog.getByLabel(/Cena oferty/i).fill('100000');

    // Termin wykonania w przyszłym roku
    await tenderDialog.getByTestId('tender-execution-date-input').fill(`${currentYear + 1}-06-15`);

    // Płatność częściowa w bieżącym roku (40 000 zł) -> pozostałe 60 000 zł w przyszłym roku
    await tenderDialog.getByTestId('tender-add-planned-payment-btn').click();
    const ppRow = tenderDialog.getByTestId('tender-planned-payment-row-0');
    await ppRow.locator('input[type="text"]').first().fill('Zaliczka Etap I');
    await ppRow.locator('input[inputmode="decimal"]').fill('40000');
    await ppRow.locator('input[type="date"]').fill(`${currentYear}-11-15`);

    const tenderNotice = tenderDialog.getByTestId('tender-vat-limit-notice');
    await expect(tenderNotice).toBeVisible();
    await expect(tenderNotice.getByTestId(`tender-vat-limit-notice-year-${currentYear}`)).toContainText(
      'pozostało 110 000,00 zł'
    );
    await expect(
      tenderNotice.getByTestId(`tender-vat-limit-notice-year-${currentYear + 1}`)
    ).toContainText('pozostało 140 000,00 zł');

    const createTenderPromise = page.waitForResponse(
      (res) => res.url().includes('/api/tenders') && res.request().method() === 'POST'
    );
    await tenderDialog.getByRole('button', { name: 'Zapisz', exact: true }).click();
    expect((await createTenderPromise).status()).toBe(201);
    await expect(tenderDialog).toHaveCount(0);

    // W Ekonomii przyszły rok pojawia się teraz, bo tendersPln > 0!
    await nav.getByRole('button', { name: 'Ekonomia', exact: true }).click();
    const vatSummaryAfter = page.getByTestId('economy-vat-limit-summary');
    await expect(
      vatSummaryAfter.getByTestId(
        `economy-vat-limit-row-${exemptCompanyId}-${currentYear + 1}`
      )
    ).toBeVisible();
    await expect(
      vatSummaryAfter.getByTestId(
        `economy-vat-limit-row-${exemptCompanyId}-${currentYear + 1}`
      )
    ).toContainText('60 000,00 zł');

    expect(publicClientId).toBeTruthy();
  });
});
