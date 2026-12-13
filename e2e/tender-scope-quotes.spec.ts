import { test, expect, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.wyceny.e2e@example.pl';
const ADMIN_PASS = 'Katedra-Branze-2026!';
const VIEWER_EMAIL = 'viewer.e2e@example.pl';
const VIEWER_PASS = 'Stal-Konstrukcja-2026!';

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
      // Serwer uruchamia się
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Serwer E2E wycen branżowych nie odpowiedział na ${baseUrl}/api/health`);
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

async function loginThroughUi(page: Page, baseUrl: string, email: string, password: string): Promise<void> {
  await page.goto(baseUrl);
  await expect(page.getByRole('button', { name: 'Zaloguj do pracowni' })).toBeVisible();
  await page.getByLabel(/Adres e-mail/i).fill(email);
  await page.getByLabel(/Hasło dostępu/i).fill(password);
  await page.getByRole('button', { name: 'Zaloguj do pracowni' }).click();
  await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
}

test.describe.serial('Przetargi — wyceny branżowe i bilans na żywo (P102)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-scope-quotes-'));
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
        name: 'Admin Wycen E2E',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);
    const adminCookie = extractCookie(setupRes);

    // Utwórz użytkownika z rolą project_manager, ale nadpisz uprawnienia, aby tester/podgląd bez tenders.edit miał tylko odczyt
    const viewerRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Podglądający Przetargi',
        email: VIEWER_EMAIL,
        role: 'viewer',
        department: 'Zarząd',
        password: VIEWER_PASS,
      }),
    });
    if (!viewerRes.ok) throw new Error(`create viewer failed: ${viewerRes.status}`);

    const permRes = await fetch(`${baseUrl}/api/admin/permissions`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        currentPassword: ADMIN_PASS,
        rolePermissions: {
          viewer: ['tenders.view'],
        },
      }),
    });
    if (!permRes.ok) throw new Error(`update permissions failed: ${permRes.status}`);

    const compRes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Biuro Projektowe Alfa', letter: 'A', isActive: true, vatPayer: true }),
    });
    if (!compRes.ok) throw new Error(`create company failed: ${compRes.status}`);

    const cliRes = await fetch(`${baseUrl}/api/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Zarząd Dróg Krajowych', shortName: 'ZDK', kind: 'public' }),
    });
    if (!cliRes.ok) throw new Error(`create client failed: ${cliRes.status}`);

    const ctrRes = await fetch(`${baseUrl}/api/contractors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Geodeta Alfa Sp. z o.o.', categoryIds: ['geodeta'] }),
    });
    if (!ctrRes.ok) throw new Error(`create contractor failed: ${ctrRes.status}`);
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          serverProc?.kill('SIGKILL');
          resolve();
        }, 3_000);
        serverProc?.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (tempDataDir && fs.existsSync(tempDataDir)) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('1) dodanie przetargu z wycenami branżowymi, bilans na żywo, edycja wyboru i stan straty + audyt WCAG AA', async ({ page }) => {
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS);

    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Przetargi', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Przetargi', exact: true })).toBeVisible();

    // Otwórz formularz nowego przetargu
    await page.getByRole('button', { name: 'Dodaj przetarg' }).click();
    const formDialog = page.getByRole('dialog', { name: 'Nowy przetarg' });
    await expect(formDialog).toBeVisible();

    await formDialog.getByLabel(/Nazwa przetargu/i).fill('Przetarg z wycenami branżowymi E2E');
    await formDialog.getByRole('combobox', { name: /Zamawiający/i }).fill('Zarząd Dróg Krajowych');
    await formDialog.getByRole('option', { name: /Zarząd Dróg Krajowych/i }).click();
    await formDialog.getByLabel(/Data rozstrzygnięcia/i).fill('2026-06-15');

    // Dodaj naszą ofertę: 100 000 zł
    await formDialog.getByRole('button', { name: 'Dodaj oferenta' }).click();
    await formDialog.getByPlaceholder('Nazwa wykonawcy').nth(0).fill('Biuro Projektowe Alfa');
    await formDialog.getByPlaceholder('np. 215 000,00').nth(0).fill('100000');
    await formDialog.getByLabel('To nasza oferta').nth(0).check();

    const scopeSection = formDialog.getByTestId('scope-quotes-section');
    await expect(scopeSection).toBeVisible();

    // Branża 1: Mapa do celów projektowych (wycena 30 000) + 2 oferty (20 000 i 25 000)
    await scopeSection.getByRole('button', { name: 'Dodaj branżę' }).click();
    const quote0 = scopeSection.getByTestId('scope-quote-row-0');
    await quote0.getByLabel(/Branża #1/i).fill('Mapa do celów projektowych');
    await quote0.getByLabel(/Proponowana wycena/i).fill('30000');

    await quote0.getByRole('button', { name: 'Dodaj ofertę' }).click();
    const offer00 = quote0.getByTestId('scope-offer-row-0-0');
    await offer00.getByRole('combobox', { name: /Kontrahent z bazy/i }).fill('Geodeta Alfa');
    await offer00.getByRole('option', { name: /Geodeta Alfa/i }).click();
    await offer00.getByLabel(/Kwota \(zł\)/i).fill('20000');

    await quote0.getByRole('button', { name: 'Dodaj ofertę' }).click();
    const offer01 = quote0.getByTestId('scope-offer-row-0-1');
    await offer01.getByLabel(/Nazwa podwykonawcy/i).fill('Geodeta Ręczny');
    await offer01.getByLabel(/Kwota \(zł\)/i).fill('25000');

    // Branża 2: Elektryka (wycena 40 000) + 2 oferty (30 000 i 45 000)
    await scopeSection.getByRole('button', { name: 'Dodaj branżę' }).click();
    const quote1 = scopeSection.getByTestId('scope-quote-row-1');
    await quote1.getByLabel(/Branża #2/i).fill('Elektryka');
    await quote1.getByLabel(/Proponowana wycena/i).fill('40000');

    await quote1.getByRole('button', { name: 'Dodaj ofertę' }).click();
    const offer10 = quote1.getByTestId('scope-offer-row-1-0');
    await offer10.getByLabel(/Nazwa podwykonawcy/i).fill('Elektryk Tani');
    await offer10.getByLabel(/Kwota \(zł\)/i).fill('30000');

    await quote1.getByRole('button', { name: 'Dodaj ofertę' }).click();
    const offer11 = quote1.getByTestId('scope-offer-row-1-1');
    await offer11.getByLabel(/Nazwa podwykonawcy/i).fill('Elektryk Drogi');
    await offer11.getByLabel(/Kwota \(zł\)/i).fill('45000');

    // Sprawdź ostrzeżenie o niewybranych branżach oraz oznaczenia "Najtańsza"
    const liveBalance = scopeSection.getByTestId('scope-quotes-live-balance');
    await expect(liveBalance).toContainText('Niewybrane branże: 2');
    await expect(offer00.getByText('Najtańsza', { exact: true })).toBeVisible();
    await expect(offer10.getByText('Najtańsza', { exact: true })).toBeVisible();

    // Wybierz najtańszą w branży 1 (20 000) oraz droższą w branży 2 (45 000)
    await offer00.getByRole('radio', { name: 'Wybierz tę ofertę' }).check();
    await offer11.getByRole('radio', { name: 'Wybierz tę ofertę' }).check();

    await expect(offer11.getByText('+15 000,00 zł drożej od najtańszej')).toBeVisible();
    await expect(liveBalance).not.toContainText('Niewybrane branże:');
    await expect(liveBalance).toContainText('100 000,00 zł');
    await expect(liveBalance).toContainText('70 000,00 zł');
    await expect(liveBalance).toContainText('65 000,00 zł');
    await expect(liveBalance).toContainText('35 000,00 zł');
    await expect(liveBalance).toContainText('50 000,00 zł');

    // Sprawdź WCAG AA (color-contrast + serious/critical) dla otwartego formularza z wycenami
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const formAxe = await new AxeBuilder({ page })
      .include('[role="dialog"]')
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    expect(formAxe.violations.filter((v) => v.id === 'color-contrast' || v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

    // Zapisz przetarg
    const postResPromise = page.waitForResponse(
      (res) => res.url().includes('/api/tenders') && res.request().method() === 'POST'
    );
    await formDialog.getByRole('button', { name: 'Zapisz' }).click();
    expect((await postResPromise).status()).toBe(201);
    await expect(formDialog).toHaveCount(0);

    // Weryfikuj kolumnę Bilans w tabeli
    const main = page.locator('#main-content');
    const tenderRow = main.locator('tbody tr', { hasText: 'Przetarg z wycenami branżowymi E2E' });
    await expect(tenderRow).toBeVisible();
    await expect(tenderRow).toContainText('35 000,00 zł');

    // Otwórz szczegóły przetargu i sprawdź tabelę wycen + podsumowanie bilansu
    await tenderRow.getByRole('button', { name: 'Przetarg z wycenami branżowymi E2E' }).click();
    const detailDialog = page.getByRole('dialog', { name: 'Przetarg z wycenami branżowymi E2E' });
    await expect(detailDialog).toBeVisible();

    const detailScopeQuotes = detailDialog.getByTestId('tender-detail-scope-quotes');
    await expect(detailScopeQuotes).toBeVisible();
    await expect(detailScopeQuotes).toContainText('Mapa do celów projektowych');
    await expect(detailScopeQuotes).toContainText('Geodeta Alfa Sp. z o.o.');
    await expect(detailScopeQuotes).toContainText('Elektryk Drogi');
    await expect(detailScopeQuotes).toContainText('+15 000,00 zł drożej od najtańszej');

    const detailBalance = detailDialog.getByTestId('tender-detail-scope-quotes-balance');
    await expect(detailBalance).toContainText('35 000,00 zł');
    await expect(detailBalance).toContainText('50 000,00 zł');

    // Edytuj wybór w branży 2 na najtańszą ofertę (30 000) -> bilans wzrośnie do 50 000,00 zł
    await detailDialog.getByRole('button', { name: 'Edytuj' }).click();
    const editDialog = page.getByRole('dialog', { name: 'Edycja przetargu' });
    await expect(editDialog).toBeVisible();

    const editQuote1 = editDialog.getByTestId('scope-quote-row-1');
    const editOffer10 = editQuote1.getByTestId('scope-offer-row-1-0');
    await editOffer10.getByRole('radio', { name: 'Wybierz tę ofertę' }).check();

    const editLiveBalance = editDialog.getByTestId('scope-quotes-live-balance');
    await expect(editLiveBalance).toContainText('50 000,00 zł');

    // Przetestuj ujemny bilans (Strata): ustaw koszt w ofercie 1-0 na 90 000 -> suma 110 000 -> bilans -10 000 zł (Strata)
    await editOffer10.getByLabel(/Kwota \(zł\)/i).fill('90000');
    await expect(editLiveBalance).toContainText('Strata');
    await expect(editLiveBalance).toContainText('-10 000,00 zł');

    const patchResPromise = page.waitForResponse(
      (res) => res.url().includes('/api/tenders/') && res.request().method() === 'PATCH'
    );
    await editDialog.getByRole('button', { name: 'Zapisz' }).click();
    expect((await patchResPromise).status()).toBe(200);
    await expect(editDialog).toHaveCount(0);

    await expect(detailDialog.getByTestId('tender-detail-scope-quotes-balance')).toContainText('-10 000,00 zł');
    await expect(detailDialog.getByTestId('tender-detail-scope-quotes-balance')).toContainText('Strata');
    await expect(tenderRow).toContainText('-10 000,00 zł');
    await expect(tenderRow).toContainText('Strata');

    // Audyt WCAG AA szczegółów w trybie ciemnym
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const detailDarkAxe = await new AxeBuilder({ page })
      .include('[role="dialog"]')
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    expect(detailDarkAxe.violations.filter((v) => v.id === 'color-contrast' || v.impact === 'serious' || v.impact === 'critical')).toEqual([]);
    await page.evaluate(() => document.documentElement.classList.remove('dark'));

    await detailDialog.getByRole('button', { name: 'Zamknij szczegóły przetargu' }).click();
    await expect(detailDialog).toHaveCount(0);

    // Utwórz drugi przetarg bez wycen branżowych i upewnij się, że sekcja nie renderuje się w szczegółach
    await page.getByRole('button', { name: 'Dodaj przetarg' }).click();
    const emptyForm = page.getByRole('dialog', { name: 'Nowy przetarg' });
    await emptyForm.getByLabel(/Nazwa przetargu/i).fill('Przetarg bez wycen E2E');
    await emptyForm.getByRole('combobox', { name: /Zamawiający/i }).fill('Zarząd Dróg Krajowych');
    await emptyForm.getByRole('option', { name: /Zarząd Dróg Krajowych/i }).click();
    await emptyForm.getByLabel(/Data rozstrzygnięcia/i).fill('2026-06-16');

    const createEmptyPromise = page.waitForResponse(
      (res) => res.url().includes('/api/tenders') && res.request().method() === 'POST'
    );
    await emptyForm.getByRole('button', { name: 'Zapisz' }).click();
    expect((await createEmptyPromise).status()).toBe(201);

    const emptyRow = main.locator('tbody tr', { hasText: 'Przetarg bez wycen E2E' });
    await emptyRow.getByRole('button', { name: 'Przetarg bez wycen E2E' }).click();
    const emptyDetail = page.getByRole('dialog', { name: 'Przetarg bez wycen E2E' });
    await expect(emptyDetail).toBeVisible();
    await expect(emptyDetail.getByTestId('tender-detail-scope-quotes')).toHaveCount(0);
    await emptyDetail.getByRole('button', { name: 'Zamknij szczegóły przetargu' }).click();
  });

  test('2) użytkownik bez uprawnienia tenders.edit widzi sekcję wycen tylko do odczytu', async ({ page }) => {
    await loginThroughUi(page, baseUrl, VIEWER_EMAIL, VIEWER_PASS);
    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Przetargi', exact: true }).click();

    const main = page.locator('#main-content');
    const tenderRow = main.locator('tbody tr', { hasText: 'Przetarg z wycenami branżowymi E2E' });
    await tenderRow.getByRole('button', { name: 'Przetarg z wycenami branżowymi E2E' }).click();

    const detailDialog = page.getByRole('dialog', { name: 'Przetarg z wycenami branżowymi E2E' });
    await expect(detailDialog).toBeVisible();
    await expect(detailDialog.getByTestId('tender-detail-scope-quotes')).toBeVisible();
    await expect(detailDialog.getByRole('button', { name: 'Edytuj' })).toBeDisabled();
    await expect(detailDialog.getByRole('button', { name: 'Dodaj branżę' })).toHaveCount(0);
  });

  test('3) P105: składowa z wyceny branżowej, wygasłe powiązanie, Kontrahenci -> Oferty w przetargach -> powrót i przeniesienie do projektu', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS);

    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Przetargi', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Przetargi', exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Dodaj przetarg' }).click();
    const formDialog = page.getByRole('dialog', { name: 'Nowy przetarg' });
    await expect(formDialog).toBeVisible();

    await formDialog.getByLabel(/Nazwa przetargu/i).fill('Przetarg P105 Powiązania E2E');
    await formDialog.getByRole('combobox', { name: /Zamawiający/i }).fill('Zarząd Dróg Krajowych');
    await formDialog.getByRole('option', { name: /Zarząd Dróg Krajowych/i }).click();
    await formDialog.getByLabel(/Status postępowania/i).selectOption('resolved');
    await formDialog.getByLabel(/Data rozstrzygnięcia/i).fill('2026-07-01');

    // Nasza oferta zwycięska: 100 000 zł
    await formDialog.getByRole('button', { name: 'Dodaj oferenta' }).click();
    await formDialog.getByPlaceholder('Nazwa wykonawcy').nth(0).fill('Biuro Projektowe Alfa');
    await formDialog.getByPlaceholder('np. 215 000,00').nth(0).fill('100000');
    await formDialog.getByLabel('To nasza oferta').nth(0).check();
    await formDialog.getByLabel('Zwycięzca').nth(0).check();
    await formDialog.getByLabel('Nasza firma:').selectOption({ index: 1 });

    // Wycena branżowa z 2 ofertami i wyborem Geodeta Alfa Sp. z o.o.
    const scopeSection = formDialog.getByTestId('scope-quotes-section');
    await scopeSection.getByRole('button', { name: 'Dodaj branżę' }).click();
    const quote0 = scopeSection.getByTestId('scope-quote-row-0');
    await quote0.getByLabel(/Branża #1/i).fill('Mapa do celów projektowych');
    await quote0.getByLabel(/Proponowana wycena/i).fill('30000');

    await quote0.getByRole('button', { name: 'Dodaj ofertę' }).click();
    const offer00 = quote0.getByTestId('scope-offer-row-0-0');
    await offer00.getByRole('combobox', { name: /Kontrahent z bazy/i }).fill('Geodeta Alfa');
    await offer00.getByRole('option', { name: /Geodeta Alfa/i }).click();
    await offer00.getByLabel(/Kwota \(zł\)/i).fill('20000');

    await quote0.getByRole('button', { name: 'Dodaj ofertę' }).click();
    const offer01 = quote0.getByTestId('scope-offer-row-0-1');
    await offer01.getByLabel(/Nazwa podwykonawcy/i).fill('Geodeta Alternatywny');
    await offer01.getByLabel(/Kwota \(zł\)/i).fill('25000');

    await offer00.getByRole('radio', { name: 'Wybierz tę ofertę' }).check();

    // Dodaj składową bezpośrednio z wybranych wycen branżowych
    await formDialog.getByTestId('add-components-from-quotes-btn').click();
    const comp0 = formDialog.getByTestId('bidder-component-row-0');
    await expect(comp0).toBeVisible();
    await expect(comp0.getByLabel('Składowa #1 *')).toHaveValue('Mapa do celów projektowych');
    await expect(comp0.getByLabel('Kwota (zł) *')).toHaveValue('30000,00');
    await expect(comp0.getByTestId('component-link-badge-0')).toContainText(
      'Z wyceny: Mapa do celów projektowych / Geodeta Alfa Sp. z o.o.'
    );
    await expect(comp0.getByTestId('component-scope-quote-select-0')).not.toHaveValue('');

    // Zmiana wyboru oferty na alternatywną uruchamia ostrzeżenie wygasłego powiązania
    await offer01.getByRole('radio', { name: 'Wybierz tę ofertę' }).check();
    await expect(comp0.getByTestId('component-expired-warning-0')).toBeVisible();
    await expect(scopeSection.getByTestId('scope-quotes-live-balance')).toContainText(
      'nie ma już wybranej oferty'
    );

    // Przywróć pierwszą ofertę -> ostrzeżenie znika
    await offer00.getByRole('radio', { name: 'Wybierz tę ofertę' }).check();
    await expect(comp0.getByTestId('component-expired-warning-0')).toHaveCount(0);
    await expect(comp0.getByTestId('component-link-badge-0')).toBeVisible();

    // Uzupełnij resztę ceny oferty i zapisz przetarg
    await formDialog.getByRole('button', { name: 'Uzupełnij resztę' }).click();
    const createPromise = page.waitForResponse(
      (res) => res.url().includes('/api/tenders') && res.request().method() === 'POST'
    );
    await formDialog.getByRole('button', { name: 'Zapisz' }).click();
    expect((await createPromise).status()).toBe(201);
    await expect(formDialog).toHaveCount(0);

    // Sprawdź szczegóły przetargu: etykietę źródła składowej i podsumowanie przeniesienia do projektu
    const main = page.locator('#main-content');
    const tenderRow = main.locator('tbody tr', { hasText: 'Przetarg P105 Powiązania E2E' });
    await tenderRow.getByRole('button', { name: 'Przetarg P105 Powiązania E2E' }).click();
    const detailDialog = page.getByRole('dialog', { name: 'Przetarg P105 Powiązania E2E' });
    await expect(detailDialog).toBeVisible();
    await expect(detailDialog.getByText('Z wyceny branżowej (Mapa do celów projektowych)')).toBeVisible();
    const transferInfo = detailDialog.getByTestId('tender-detail-project-transfer-info');
    await expect(transferInfo).toBeVisible();
    await expect(transferInfo).toContainText('2 poz.');
    await expect(transferInfo).toContainText('1 poz.');
    await detailDialog.getByRole('button', { name: 'Zamknij szczegóły przetargu' }).click();
    await expect(detailDialog).toHaveCount(0);

    // Sprawdź Kontrahenci -> Geodeta Alfa -> Oferty w przetargach -> kliknięcie wraca do szczegółów przetargu
    await nav.getByRole('button', { name: 'Kontrahenci', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Kontrahenci i podwykonawcy' })).toBeVisible();
    await page.getByRole('button', { name: 'Geodeta Alfa Sp. z o.o.' }).click();
    const ctrDrawer = page.getByRole('dialog', { name: 'Geodeta Alfa Sp. z o.o.' });
    await expect(ctrDrawer).toBeVisible();

    const offersSection = ctrDrawer.getByTestId('contractor-tender-offers-section');
    await expect(offersSection).toBeVisible();
    await expect(offersSection).toContainText('Oferty w przetargach (2)');
    await expect(offersSection).toContainText('Przetarg P105 Powiązania E2E');
    await expect(offersSection).toContainText('20 000,00 zł');
    await expect(offersSection).toContainText('Wygrany');

    // Audyt WCAG AA szuflady kontrahenta z ofertami w trybie ciemnym
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const ctrDarkAxe = await new AxeBuilder({ page })
      .include('[role="dialog"]')
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    expect(
      ctrDarkAxe.violations.filter(
        (v) => v.id === 'color-contrast' || v.impact === 'serious' || v.impact === 'critical'
      )
    ).toEqual([]);
    await page.evaluate(() => document.documentElement.classList.remove('dark'));

    // Kliknij w nazwę przetargu, aby wrócić do Przetargów i otworzyć szczegóły
    await offersSection.getByRole('button', { name: 'Przetarg P105 Powiązania E2E' }).click();
    const reopenedDetail = page.getByRole('dialog', { name: 'Przetarg P105 Powiązania E2E' });
    await expect(reopenedDetail).toBeVisible();

    // Skopiuj jako projekt i zweryfikuj wyceny oraz koszty w ProjectFinancialsModal
    await reopenedDetail.getByRole('button', { name: 'Kopiuj jako projekt' }).click();
    const copyDialog = page.getByRole('dialog', { name: 'Kopiuj przetarg jako projekt' });
    await expect(copyDialog).toBeVisible();
    const copyPromise = page.waitForResponse(
      (res) => res.url().includes('/create-project') && res.request().method() === 'POST'
    );
    await copyDialog.getByRole('button', { name: 'Utwórz projekt' }).click();
    expect((await copyPromise).status()).toBe(201);
    await expect(copyDialog).toHaveCount(0);
    await reopenedDetail.getByRole('button', { name: 'Zamknij szczegóły przetargu' }).click();

    await page.getByTestId('view-shell-header').getByRole('button', { name: /Otwórz projekt/i }).click();
    const projDetailDialog = page.getByRole('dialog', { name: /Przetarg P105 Powiązania E2E/i });
    await expect(projDetailDialog).toBeVisible();
    await projDetailDialog.getByRole('button', { name: /Bilans & Wyceny/i }).click();

    const finDialog = page.getByRole('dialog', { name: /Przetarg P105 Powiązania E2E/i });
    await expect(finDialog).toBeVisible();
    await finDialog.getByRole('tab', { name: /Wyceny i Oferty/i }).click();
    const quotTableRegion = finDialog.getByRole('region', { name: 'Tabela pozycji wycen ofertowych' });
    await expect(quotTableRegion.getByText('Wybrana oferta (w kosztach)')).toBeVisible();
    const costQuotRow = quotTableRegion.locator('tbody tr', { hasText: 'Wybrana oferta (w kosztach)' });
    await expect(costQuotRow).toContainText('Koszt (-)');
    await expect(costQuotRow).toContainText('Geodeta Alfa Sp. z o.o.');
    await expect(costQuotRow).toContainText('20 000,00 zł');
    const revQuotRow = quotTableRegion
      .locator('tbody tr', { hasText: 'Mapa do celów projektowych' })
      .filter({ hasText: 'Przychód (+)' });
    await expect(revQuotRow).toContainText('30 000,00 zł');

    await finDialog.getByRole('tab', { name: /Lista kosztów i zadania/i }).click();
    const finContentRegion = finDialog.getByRole('region', { name: 'Zawartość zakładki finansów projektu' });
    await expect(finContentRegion.getByText('Mapa do celów projektowych')).toBeVisible();
    await expect(finContentRegion.getByText('Geodeta Alfa Sp. z o.o.')).toBeVisible();
  });
});
