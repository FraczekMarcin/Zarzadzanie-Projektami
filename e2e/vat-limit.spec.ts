import { test, expect, Page } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p115.e2e@example.pl';
const ADMIN_PASS = 'Katedra-Beton-2026!';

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
  throw new Error(`Serwer E2E P115 nie odpowiedział na ${baseUrl}/api/health`);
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

test.describe.serial('P115: Interfejs limitu przychodu firm zwolnionych z VAT (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  const currentYear = getCurrentYearWarsaw();
  let vatCompanyId = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p115-'));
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

    // Utwórz referencyjną firmę będącą płatnikiem VAT (do weryfikacji filtra i ukrycia limitów)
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
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
    }
    if (tempDataDir && fs.existsSync(tempDataDir)) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('1. Ustawienia → Firmy: definicja limitu 200 000 zł dla firmy zwolnionej, walidacja, zachowanie przy przełączeniu na VAT', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS);

    await page.getByRole('button', { name: 'Ustawienia systemu' }).click();
    const settingsDialog = page.getByRole('dialog', { name: /Ustawienia Pracowni/i });
    await expect(settingsDialog).toBeVisible();

    await settingsDialog.getByRole('tab', { name: /Firmy/i }).click();
    await expect(settingsDialog.locator('#new-company-name')).toBeVisible();

    await settingsDialog.locator('#new-company-letter').selectOption('Z');
    await settingsDialog.locator('#new-company-name').fill('Pracownia Zwolniona Beta');

    const newVatGroup = settingsDialog.getByRole('group', { name: 'Status VAT nowej firmy' });
    await newVatGroup.getByRole('button', { name: 'Zwolniona z VAT' }).click();

    const limitsSection = settingsDialog.getByTestId('new-company-vat-limits-section');
    await expect(limitsSection).toBeVisible();

    // Dodaj pierwszy rok -> domyślnie bieżący rok
    await limitsSection.getByRole('button', { name: 'Dodaj rok' }).click();
    const rows = limitsSection.getByTestId('new-company-vat-limit-row');
    await expect(rows).toHaveCount(1);
    await expect(rows.first().locator('input[type="number"]')).toHaveValue(String(currentYear));

    // Sprawdź walidację >2 miejsc po przecinku
    await rows.first().locator('input[type="text"]').fill('200000.123');
    await settingsDialog.getByRole('button', { name: 'Dodaj firmę' }).click();
    await expect(limitsSection.getByText(/maks\. 2 miejsca po przecinku/i)).toBeVisible();

    // Popraw na 200 000 zł
    await rows.first().locator('input[type="text"]').fill('200000');

    // Kliknięcie Dodaj rok ponownie proponuje kolejny rok (currentYear + 1) i kwotę 200000
    await limitsSection.getByRole('button', { name: 'Dodaj rok' }).click();
    await expect(rows).toHaveCount(2);
    // Posortowane malejąco: pierwszy wiersz to currentYear + 1
    await expect(rows.nth(0).locator('input[type="number"]')).toHaveValue(String(currentYear + 1));
    await expect(rows.nth(0).locator('input[type="text"]')).toHaveValue('200000');
    await expect(rows.nth(1).locator('input[type="number"]')).toHaveValue(String(currentYear));

    // Usuń dodatkowy rok (zostaw sam currentYear = 200 000 zł)
    await rows.nth(0).getByRole('button', { name: new RegExp(`Usuń limit dla roku ${currentYear + 1}`) }).click();
    await expect(rows).toHaveCount(1);

    // Przełączenie na Płatnik VAT ukrywa sekcję i pokazuje informację o zachowaniu limitów
    await newVatGroup.getByRole('button', { name: 'Płatnik VAT' }).click();
    await expect(limitsSection).toHaveCount(0);
    await expect(settingsDialog.getByTestId('new-company-vat-limits-preserved-info')).toBeVisible();

    // Powrót na Zwolniona z VAT zachowuje wpisany limit
    await newVatGroup.getByRole('button', { name: 'Zwolniona z VAT' }).click();
    await expect(limitsSection.getByTestId('new-company-vat-limit-row')).toHaveCount(1);
    await expect(
      limitsSection.getByTestId('new-company-vat-limit-row').first().locator('input[type="text"]')
    ).toHaveValue('200000');

    // Zapisz firmę
    const createCompanyPromise = page.waitForResponse(
      (res) => res.url().includes('/api/companies') && res.request().method() === 'POST'
    );
    await settingsDialog.getByRole('button', { name: 'Dodaj firmę' }).click();
    const createCompanyRes = await createCompanyPromise;
    expect(createCompanyRes.status()).toBe(201);
    const createdCompId = String((await createCompanyRes.json()).company.id);

    // Na liście firm widoczna krótka informacja o bieżącym roku i wykorzystaniu 0%
    await expect(
      settingsDialog.getByTestId(`company-vat-limit-summary-${createdCompId}`)
    ).toContainText(`Limit ${currentYear}: 200 000,00 zł, wykorzystano 0%`);

    await settingsDialog.getByRole('button', { name: 'Zamknij ustawienia' }).click();
    await expect(settingsDialog).toHaveCount(0);
  });

  test('2. Nowy projekt (50 000 zł), Ekonomia (25%), przekroczenie limitu (160 000 zł -> ostrzeżenie + zapis) oraz status Przekroczony', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS);

    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Projekty', exact: true }).click();

    // 1) Projekt 50 000 zł w ramach limitu
    await page.getByRole('button', { name: 'Zarejestruj nowy projekt' }).click();
    const projectDialog = page.getByRole('dialog', { name: /Rejestracja Nowego Projektu/i });
    await expect(projectDialog).toBeVisible();

    // Wybierz firmę VAT -> brak informacji o limicie
    await projectDialog.locator('#project-company-select').selectOption(vatCompanyId);
    await expect(projectDialog.getByTestId('project-vat-limit-info')).toHaveCount(0);

    // Wybierz firmę zwolnioną z VAT
    const exemptOption = projectDialog
      .locator('#project-company-select option')
      .filter({ hasText: 'Z - Pracownia Zwolniona Beta' });
    const exemptCompanyId = await exemptOption.getAttribute('value');
    expect(exemptCompanyId).toBeTruthy();

    await projectDialog.locator('#project-company-select').selectOption(exemptCompanyId!);
    const vatLimitInfo = projectDialog.getByTestId('project-vat-limit-info');
    await expect(vatLimitInfo).toBeVisible();
    await expect(vatLimitInfo).toContainText(
      `Limit przychodu ${currentYear}: 200 000,00 zł, wykorzystano 0,00 zł, pozostało 200 000,00 zł`
    );

    await projectDialog.locator('#project-name-input').fill('Projekt Limit 50k');
    await projectDialog.locator('#project-value-net').fill('50000');

    await expect(vatLimitInfo).toContainText('Po doliczeniu projektu: pozostało 150 000,00 zł (25% limitu)');
    await expect(vatLimitInfo).not.toContainText('Przekroczenie limitu');

    const createProj1Promise = page.waitForResponse(
      (res) => res.url().includes('/api/projects') && res.request().method() === 'POST'
    );
    await projectDialog.getByRole('button', { name: 'Zarejestruj projekt' }).click();
    expect((await createProj1Promise).status()).toBe(201);
    await expect(projectDialog).toHaveCount(0);

    // 2) Ekonomia -> widoczny blok „Wykorzystanie limitu przychodu”, 50 000 / 200 000 (25%)
    await nav.getByRole('button', { name: 'Ekonomia', exact: true }).click();
    const vatSummarySection = page.getByTestId('economy-vat-limit-summary');
    await expect(vatSummarySection).toBeVisible();
    const exemptRow = vatSummarySection.getByTestId(`economy-vat-limit-row-${exemptCompanyId}-${currentYear}`);
    await expect(exemptRow).toBeVisible();
    await expect(exemptRow).toContainText('200 000,00 zł');
    await expect(exemptRow).toContainText('50 000,00 zł');
    await expect(exemptRow).toContainText('150 000,00 zł');
    await expect(exemptRow).toContainText('25%');
    await expect(exemptRow).toContainText('W normie');

    // Filtr firmy płatnika VAT ukrywa blok limitów, powrót na Wszystkie przywraca
    const companyTabList = page.getByRole('tablist', { name: 'Podział projektów według firmy' });
    await companyTabList.getByRole('tab', { name: /A - Biuro VAT Alfa/i }).click();
    await expect(vatSummarySection).toHaveCount(0);
    await companyTabList.getByRole('tab', { name: 'Wszystkie', exact: true }).click();
    await expect(vatSummarySection).toBeVisible();

    // 3) Drugi projekt przekraczający limit (160 000 zł -> suma 210 000 zł, przekroczenie o 10 000 zł)
    await nav.getByRole('button', { name: 'Projekty', exact: true }).click();
    await page.getByRole('button', { name: 'Zarejestruj nowy projekt' }).click();
    const projectDialog2 = page.getByRole('dialog', { name: /Rejestracja Nowego Projektu/i });
    await expect(projectDialog2).toBeVisible();

    await projectDialog2.locator('#project-company-select').selectOption(exemptCompanyId!);
    const vatLimitInfo2 = projectDialog2.getByTestId('project-vat-limit-info');
    await expect(vatLimitInfo2).toContainText(
      `Limit przychodu ${currentYear}: 200 000,00 zł, wykorzystano 50 000,00 zł, pozostało 150 000,00 zł`
    );

    await projectDialog2.locator('#project-name-input').fill('Projekt Przekraczający 160k');
    await projectDialog2.locator('#project-value-net').fill('160000');

    await expect(vatLimitInfo2).toContainText('Przekroczenie limitu o 10 000,00 zł');

    // Ostrzeżenie NIE blokuje zapisu
    const createProj2Promise = page.waitForResponse(
      (res) => res.url().includes('/api/projects') && res.request().method() === 'POST'
    );
    await projectDialog2.getByRole('button', { name: 'Zarejestruj projekt' }).click();
    expect((await createProj2Promise).status()).toBe(201);
    await expect(projectDialog2).toHaveCount(0);

    // 4) Ekonomia -> status Przekroczony (210 000 zł / 200 000 zł = 105%)
    await nav.getByRole('button', { name: 'Ekonomia', exact: true }).click();
    const vatSummaryAfter = page.getByTestId('economy-vat-limit-summary');
    const exemptRowAfter = vatSummaryAfter.getByTestId(`economy-vat-limit-row-${exemptCompanyId}-${currentYear}`);
    await expect(exemptRowAfter).toContainText('200 000,00 zł');
    await expect(exemptRowAfter).toContainText('210 000,00 zł');
    await expect(exemptRowAfter).toContainText('-10 000,00 zł');
    await expect(exemptRowAfter).toContainText('105%');
    await expect(exemptRowAfter).toContainText('Przekroczony');
  });
});
