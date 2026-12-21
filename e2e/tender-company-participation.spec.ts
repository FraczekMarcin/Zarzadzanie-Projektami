import { test, expect, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p138.e2e@example.pl';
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
  throw new Error(`Serwer E2E P138 nie odpowiedział na ${baseUrl}/api/health`);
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

async function loginThroughUi(page: Page, baseUrl: string): Promise<void> {
  await page.goto(baseUrl);
  await expect(page.getByRole('button', { name: 'Zaloguj do pracowni' })).toBeVisible();
  await page.getByLabel(/Adres e-mail/i).fill(ADMIN_EMAIL);
  await page.getByLabel(/Hasło dostępu/i).fill(ADMIN_PASS);
  await page.getByRole('button', { name: 'Zaloguj do pracowni' }).click();
  await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
}

test.describe.serial('P138: Przetarg — firma, udział Startujemy/Obserwujemy i wskaźnik limitu VAT (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  const currentYear = getCurrentYearWarsaw();
  let vatCompanyId = '';
  let exemptCompanyId = '';
  let publicClientId = '';
  let createdTenderId = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p138-'));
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
        name: 'Admin P138',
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

    const exemptCompRes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Pracownia ZW Beta',
        letter: 'B',
        isActive: true,
        vatPayer: false,
      }),
    });
    if (!exemptCompRes.ok) throw new Error(`create exempt company failed: ${exemptCompRes.status}`);
    exemptCompanyId = (await exemptCompRes.json()).company.id;

    const limitsRes = await fetch(`${baseUrl}/api/vat-limits`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        limits: [{ year: currentYear, limitPln: 200000 }],
      }),
    });
    if (!limitsRes.ok) throw new Error(`put vat limits failed: ${limitsRes.status}`);

    const clientRes = await fetch(`${baseUrl}/api/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Gmina Testowa P138',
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

  test('dodanie przetargu z firmą i trybem, wskaźnik limitu, zmiana trybu, blokada wygranej i axe', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await loginThroughUi(page, baseUrl);

    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Przetargi', exact: true }).click();
    await page.getByRole('button', { name: /Dodaj przetarg/i }).first().click();

    const dialog = page.getByRole('dialog', { name: /Nowy przetarg/i });
    await expect(dialog).toBeVisible();

    const companyInput = dialog.getByTestId('tender-company');
    const biddingRadio = dialog.getByTestId('tender-participation-bidding');
    const watchingRadio = dialog.getByTestId('tender-participation-watching');
    const notice = dialog.getByTestId('tender-vat-limit-notice');

    // Domyślnie: brak firmy + Startujemy -> neutralny komunikat bez migania
    await expect(biddingRadio).toBeChecked();
    await expect(notice).toBeVisible();
    await expect(notice).toHaveAttribute('data-limit-state', 'not-counted');
    await expect(notice).toContainText('Nie wlicza się do limitu');
    await expect(notice).not.toHaveClass(/animate-limit-blink/);

    // Wybierz firmę płatnika VAT -> nadal neutralny tekst bez migania
    await companyInput.click();
    await page.getByRole('option', { name: /Biuro VAT Alfa/i }).click();
    await expect(notice).toHaveAttribute('data-limit-state', 'not-counted');
    await expect(notice).toContainText('płatnikiem VAT');
    await expect(notice).not.toHaveClass(/animate-limit-blink/);

    // Wybierz firmę zwolnioną z VAT + Startujemy -> wywołanie simulate z companyId i participation
    const simBiddingPromise = page.waitForRequest((req) => {
      if (!req.url().includes('/api/vat-limits/simulate') || req.method() !== 'POST') return false;
      const body = req.postDataJSON();
      return body?.companyId === exemptCompanyId && body?.participation === 'bidding';
    });
    await companyInput.click();
    await page.getByRole('option', { name: /Pracownia ZW Beta/i }).click();
    await simBiddingPromise;
    await expect(notice).toHaveAttribute('data-limit-state', 'ok');
    await expect(notice).toContainText(`Limit ${currentYear}: 200 000,00 zł`);

    // Przełącz na Obserwujemy -> neutralny komunikat, bez animate-limit-blink
    await watchingRadio.check();
    await expect(watchingRadio).toBeChecked();
    await expect(notice).toHaveAttribute('data-limit-state', 'not-counted');
    await expect(notice).toContainText('Nie wlicza się do limitu');
    await expect(notice).toContainText('Obserwujemy');
    await expect(notice).not.toHaveClass(/animate-limit-blink/);

    // Uzupełnij wymagane pola i dodaj przetarg jako Obserwujemy
    await dialog.getByLabel(/Nazwa przetargu/i).fill('Przetarg Obserwowany P138');
    const authInput = dialog.getByLabel(/Zamawiający/i).first();
    await authInput.click();
    await authInput.fill('Gmina Testowa P138');
    await page.getByRole('option', { name: /Gmina Testowa P138/i }).first().click();

    // Axe dla formularza przetargu (stan neutralny Obserwujemy)
    const axeForm = await new AxeBuilder({ page })
      .include('[role="dialog"]')
      .withTags(AXE_TAGS)
      .analyze();
    expect(axeForm.violations).toEqual([]);

    const createPromise = page.waitForResponse(
      (res) => res.url().includes('/api/tenders') && res.request().method() === 'POST'
    );
    await dialog.getByRole('button', { name: 'Zapisz', exact: true }).click();
    const createRes = await createPromise;
    expect(createRes.status()).toBe(201);
    const createdBody = await createRes.json();
    createdTenderId = createdBody.tender.id;
    expect(createdBody.tender.companyId).toBe(exemptCompanyId);
    expect(createdBody.tender.participation).toBe('watching');
    await expect(dialog).toHaveCount(0);

    // Lista przetargów: plakietka Obserwujemy i nazwa firmy
    await expect(page.getByTestId(`tender-participation-badge-${createdTenderId}`)).toContainText(
      'Obserwujemy'
    );
    await expect(page.getByTestId(`tender-company-badge-${createdTenderId}`)).toContainText(
      'Pracownia ZW Beta'
    );

    // Axe dla listy przetargów
    const axeList = await new AxeBuilder({ page })
      .include('main')
      .withTags(AXE_TAGS)
      .analyze();
    expect(axeList.violations).toEqual([]);

    // Otwórz szczegóły: blokada kopiowania do projektu z wyjaśnieniem i neutralny wskaźnik limitu
    await page.getByRole('button', { name: 'Przetarg Obserwowany P138' }).click();
    const detailDialog = page.getByRole('dialog', { name: /Przetarg Obserwowany P138/i });
    await expect(detailDialog).toBeVisible();
    await expect(detailDialog.getByTestId('tender-detail-participation-badge')).toContainText(
      'Obserwujemy'
    );
    await expect(detailDialog.getByTestId('tender-detail-company')).toContainText(
      'Pracownia ZW Beta'
    );
    await expect(detailDialog.getByTestId('tender-detail-vat-limit-notice')).toHaveAttribute(
      'data-limit-state',
      'not-counted'
    );
    await expect(detailDialog.getByRole('button', { name: 'Kopiuj jako projekt' })).toBeDisabled();
    await expect(detailDialog.getByTestId('tender-copy-disabled-reason')).toContainText(
      'Zmień udział na »Startujemy«, aby go wygrać'
    );

    // Edycja przetargu: przełączenie z Obserwujemy na Startujemy i weryfikacja zapisu + wskaźnika przekroczenia
    await detailDialog.getByRole('button', { name: 'Edytuj' }).click();
    const editDialog = page.getByRole('dialog', { name: /Edycja przetargu/i });
    await expect(editDialog).toBeVisible();
    await editDialog.getByTestId('tender-participation-bidding').check();
    await editDialog.getByRole('button', { name: 'Dodaj oferenta' }).click();
    await editDialog.getByLabel(/To nasza oferta/i).check();
    await editDialog.getByLabel(/Oferent #1/i).fill('Pracownia ZW Beta');
    await editDialog.getByLabel(/Cena oferty/i).fill('250000');

    const editNotice = editDialog.getByTestId('tender-vat-limit-notice');
    await expect(editNotice).toHaveAttribute('data-limit-state', 'exceeded');
    await expect(editNotice).toHaveClass(/animate-limit-blink/);

    await page.emulateMedia({ reducedMotion: 'reduce' });
    const animName = await editNotice.evaluate((el) => window.getComputedStyle(el).animationName);
    expect(animName).toBe('none');
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    const patchPromise = page.waitForResponse(
      (res) => res.url().includes(`/api/tenders/${createdTenderId}`) && res.request().method() === 'PATCH'
    );
    await editDialog.getByRole('button', { name: 'Zapisz', exact: true }).click();
    const patchRes = await patchPromise;
    expect(patchRes.status()).toBe(200);
    const patchedBody = await patchRes.json();
    expect(patchedBody.tender.participation).toBe('bidding');
    await expect(editDialog).toHaveCount(0);

    // Po zmianie na Startujemy plakietka Obserwujemy znika
    await expect(detailDialog.getByTestId('tender-detail-participation-badge')).toHaveCount(0);
    expect(vatCompanyId).toBeTruthy();
    expect(publicClientId).toBeTruthy();
  });
});
