import { test, expect, Page } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.kontrahenci.e2e@example.pl';
const ADMIN_PASS = 'Architektura-Podwykonawcy-2026!';
const VIEWER_EMAIL = 'viewer.kontrahenci.e2e@example.pl';
const VIEWER_PASS = 'Cichy-Las-Wiosna-2026!';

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
  throw new Error(`Izolowany serwer E2E kontrahentów nie odpowiedział na ${baseUrl}/api/health`);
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
  password: string,
  urlSuffix = ''
): Promise<void> {
  await page.goto(`${baseUrl}${urlSuffix}`);
  await expect(page.getByRole('button', { name: 'Zaloguj do pracowni' })).toBeVisible();
  await page.getByLabel(/Adres e-mail/i).fill(email);
  await page.getByLabel(/Hasło dostępu/i).fill(password);
  await page.getByRole('button', { name: 'Zaloguj do pracowni' }).click();
  await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
}

function addDaysIsoLocal(days: number): string {
  const dt = new Date(Date.now() + days * 86_400_000);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

test.describe.serial('P85: Kontrahenci — interfejs, zamówienia z kosztów, przypomnienia, Ekonomia, Przetargi i Ustawienia (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let companyId = '';
  let projectId = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-contractors-'));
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
        name: 'Admin Kontrahenci',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);
    const adminCookie = extractCookie(setupRes);

    // Zwykły viewer (bez contractors.view)
    const viewerRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Obserwator Bez Kontrahentów',
        email: VIEWER_EMAIL,
        role: 'viewer',
        department: 'Ogólny',
        password: VIEWER_PASS,
      }),
    });
    if (!viewerRes.ok) throw new Error(`create viewer failed: ${viewerRes.status}`);

    const compRes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Pracownia Główna', letter: 'A', isActive: true, vatPayer: true }),
    });
    if (!compRes.ok) throw new Error(`create company failed: ${compRes.status}`);
    companyId = (await compRes.json()).company.id;

    // Projekt testowy
    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Obwodnica Południowa — Etap I',
        shortName: 'Obwodnica Pd.',
        companyId,
        status: 'active',
      }),
    });
    if (!projRes.ok) throw new Error(`create project failed: ${projRes.status}`);
    projectId = (await projRes.json()).project.id;

    // Zamawiający publiczny do testu przetargu
    const cliRes = await fetch(`${baseUrl}/api/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Gmina E2E',
        shortName: 'GM E2E',
        kind: 'public',
      }),
    });
    if (!cliRes.ok) throw new Error(`create client failed: ${cliRes.status}`);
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

  test('1) RBAC nawigacji, deep link ?view=contractors, szybkie dodanie w Kosztorysie i link z Ekonomii', async ({
    page,
  }) => {
    test.setTimeout(120_000);

    // 1. Viewer nie widzi zakładki Kontrahenci w nawigacji
    await loginThroughUi(page, baseUrl, VIEWER_EMAIL, VIEWER_PASS);
    const navViewer = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await expect(navViewer.getByRole('button', { name: 'Kontrahenci', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Wyloguj się z systemu' }).click();

    // 2. Admin loguje się z deep linkiem ?view=contractors
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS, '/?view=contractors');
    await expect(page.getByRole('heading', { name: 'Kontrahenci i podwykonawcy' })).toBeVisible();

    // Dodaj pierwszego kontrahenta bezpośrednio w widoku Kontrahenci
    await page.getByRole('button', { name: 'Nowy kontrahent' }).click();
    const formDialog = page.getByRole('dialog', { name: 'Nowy kontrahent' });
    await expect(formDialog).toBeVisible();
    await formDialog.getByLabel(/Nazwa kontrahenta/i).fill('Geo-System Sp. z o.o.');
    await formDialog.getByLabel(/^E-mail/i).fill('biuro@geosystem.pl');
    await formDialog.getByLabel(/Osoba kontaktowa/i).fill('Marek Kowalski');

    const createCtrPromise = page.waitForResponse(
      (res) => res.url().includes('/api/contractors') && res.request().method() === 'POST'
    );
    await formDialog.getByRole('button', { name: 'Zapisz' }).click();
    expect((await createCtrPromise).status()).toBe(201);
    await expect(formDialog).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Geo-System Sp. z o.o.' })).toBeVisible();
    const createdDrawer = page.getByRole('dialog', { name: 'Geo-System Sp. z o.o.' });
    await expect(createdDrawer).toBeVisible();
    await createdDrawer.getByRole('button', { name: 'Zamknij panel kontrahenta' }).click();
    await expect(createdDrawer).toHaveCount(0);

    // 3. Przejdź do Projektów -> Finanse -> Koszty -> szybkie dodanie kontrahenta przez ContractorCombobox
    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Projekty', exact: true }).click();
    await page.getByRole('button', { name: /Kosztorys i wyceny projektu/i }).first().click();

    const finDialog = page.getByRole('dialog', { name: /Obwodnica/i });
    await expect(finDialog).toBeVisible();
    await finDialog.getByRole('tab', { name: /Lista kosztów i zadania/i }).click();

    await finDialog.locator('#fin-cost-title').fill('Odwierty geologiczne');
    await finDialog.locator('#fin-cost-net').fill('4500');
    await finDialog.locator('#fin-cost-net').blur();

    const ctrCombobox = finDialog.locator('#fin-cost-contractor-combo');
    await ctrCombobox.click();
    await ctrCombobox.fill('Hydro-Wiert S.C.');
    const ctrListbox = finDialog.getByRole('listbox', { name: 'Kontrahent z bazy' });
    await expect(ctrListbox).toBeVisible();
    await ctrListbox.getByRole('button', { name: 'Dodaj kontrahenta' }).click();

    const quickCtrDialog = page.getByRole('dialog', { name: 'Dodaj kontrahenta do bazy' });
    await expect(quickCtrDialog).toBeVisible();
    await quickCtrDialog.getByLabel(/E-mail/i).fill('kontakt@hydrowiert.pl');
    const quickResPromise = page.waitForResponse(
      (res) => res.url().includes('/api/contractors') && res.request().method() === 'POST'
    );
    await quickCtrDialog.getByRole('button', { name: 'Dodaj i wybierz' }).click();
    expect((await quickResPromise).status()).toBe(201);
    await expect(quickCtrDialog).toHaveCount(0);
    // Okno finansów musi nadal być otwarte!
    await expect(finDialog).toBeVisible();
    await expect(ctrCombobox).toHaveValue('Hydro-Wiert S.C.');

    const overdueIso = addDaysIsoLocal(-2);
    await finDialog.locator('#fin-cost-order-status').selectOption('ordered');
    await finDialog.locator('#fin-cost-delivery-due').fill(overdueIso);
    await finDialog.getByRole('button', { name: /\+ Zapisz koszt/i }).click();
    await expect(finDialog.getByText('Odwierty geologiczne')).toBeVisible();

    const saveProjPromise = page.waitForResponse(
      (res) => res.url().includes(`/api/projects/${projectId}`) && res.request().method() === 'PATCH'
    );
    await finDialog.getByRole('button', { name: 'Zapisz zmiany w projekcie i kosztorysie' }).click();
    expect((await saveProjPromise).status()).toBe(200);
    await expect(finDialog).toHaveCount(0);

    // 4. Ekonomia > Szczegóły projektu > klikalny link kontrahenta przenosi do Kontrahentów i otwiera szufladę
    await nav.getByRole('button', { name: 'Ekonomia', exact: true }).click();
    await page.getByRole('button', { name: /Obwodnica/i }).first().click();
    const econCtrLink = page.getByRole('button', { name: /Wykonawca: Hydro-Wiert S\.C\./i });
    await expect(econCtrLink).toBeVisible();
    await econCtrLink.click();

    await expect(page.getByRole('heading', { name: 'Kontrahenci i podwykonawcy' })).toBeVisible();
    const drawer = page.getByRole('dialog', { name: 'Hydro-Wiert S.C.' });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByText('Odwierty geologiczne')).toBeVisible();
    await drawer.getByRole('button', { name: 'Zamknij panel kontrahenta' }).click();
    await expect(drawer).toHaveCount(0);
  });

  test('2) Szczegóły kontrahenta: zachowanie wpisanej wartości przy błędzie serwera, edycja inline, przypomnienia i Wg terminów + CSV', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS, '/?view=contractors');

    await page.getByRole('button', { name: 'Hydro-Wiert S.C.' }).click();
    const drawer = page.getByRole('dialog', { name: 'Hydro-Wiert S.C.' });
    await expect(drawer).toBeVisible();

    // Test zachowania wartości przy błędzie serwera (409) podczas edycji wiersza zamówienia
    const newDueDate = addDaysIsoLocal(5);
    await page.route('**/api/contractors/orders/**', async (route) => {
      if (route.request().method() === 'PATCH') {
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Testowy konflikt wersji projektu' }),
        });
        return;
      }
      await route.continue();
    });

    const dueInput = drawer.getByLabel('Termin wykonania Odwierty geologiczne');
    await dueInput.fill(newDueDate);
    await expect(drawer.getByText('Testowy konflikt wersji projektu')).toBeVisible();
    // Wpisana wartość NIE może zostać utracona po błędzie!
    await expect(dueInput).toHaveValue(newDueDate);

    // Odblokuj PATCH i zapisz poprawnie status i termin
    await page.unroute('**/api/contractors/orders/**');
    await drawer.getByRole('button', { name: 'Przywróć wartość z serwera' }).click();

    const patchDatePromise = page.waitForResponse(
      (res) => res.url().includes('/api/contractors/orders/') && res.request().method() === 'PATCH'
    );
    await dueInput.fill(newDueDate);
    expect((await patchDatePromise).status()).toBe(200);

    const statusSelect = drawer.getByLabel('Status zamówienia Odwierty geologiczne');
    const patchStatusPromise = page.waitForResponse(
      (res) => res.url().includes('/api/contractors/orders/') && res.request().method() === 'PATCH'
    );
    await statusSelect.selectOption('in_progress');
    expect((await patchStatusPromise).status()).toBe(200);
    await expect(statusSelect).toHaveValue('in_progress');

    // Podgląd przypomnienia "Wyślij przypomnienie teraz" — weryfikacja braku kwot
    await drawer.getByRole('button', { name: 'Wyślij przypomnienie teraz' }).click();
    const remDialog = page.getByRole('dialog', { name: 'Potwierdź wysyłkę przypomnienia' });
    await expect(remDialog).toBeVisible();
    await expect(remDialog.getByText(/kontakt@hydrowiert\.pl/)).toBeVisible();
    await expect(remDialog.getByText(/Odwierty geologiczne/)).toBeVisible();
    await expect(remDialog.getByText(/4\s*500/)).toHaveCount(0);
    await remDialog.getByRole('button', { name: 'Anuluj' }).click();
    await expect(remDialog).toHaveCount(0);

    await drawer.getByRole('button', { name: 'Zamknij panel kontrahenta' }).click();
    await expect(drawer).toHaveCount(0);

    // Zakładka 'Wg terminów' i eksport CSV
    await page.getByRole('tab', { name: 'Wg terminów' }).click();
    await expect(page.locator('table tbody').getByText('Odwierty geologiczne')).toBeVisible();

    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Eksport CSV' }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/zamowienia-kontrahentow-.*\.csv/);
  });

  test('3) Przetarg -> składowa podwykonawstwa -> Kopiuj jako projekt -> planowany koszt 0 zł + Ustawienia > Kontrahenci (import CSV i scalanie)', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS);

    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Przetargi', exact: true }).click();
    await page.getByRole('button', { name: 'Dodaj przetarg' }).click();

    const tenderDialog = page.getByRole('dialog', { name: 'Nowy przetarg' });
    await expect(tenderDialog).toBeVisible();
    await tenderDialog.getByLabel(/Nazwa przetargu/i).fill('Przetarg Podwykonawczy E2E');
    await tenderDialog.getByRole('combobox', { name: /Zamawiający/i }).fill('Gmina E2E');
    await tenderDialog.getByRole('option', { name: /Gmina E2E/i }).click();
    await tenderDialog.getByLabel(/Status postępowania/i).selectOption('resolved');
    await tenderDialog.getByLabel(/Data rozstrzygnięcia/i).fill('2026-06-15');

    // Dodaj naszą ofertę ze składową 'Podwykonawstwo' powiązaną z Geo-System
    await tenderDialog.getByRole('button', { name: 'Dodaj oferenta' }).click();
    await tenderDialog.getByPlaceholder('Nazwa wykonawcy').nth(0).fill('Pracownia Główna');
    await tenderDialog.getByPlaceholder('np. 215 000,00').nth(0).fill('50000');
    await tenderDialog.getByLabel('To nasza oferta').nth(0).check();
    await tenderDialog.getByLabel('Nasza firma:').selectOption(companyId);

    await tenderDialog.getByRole('button', { name: 'Dodaj składową' }).click();
    await tenderDialog.getByPlaceholder('np. Mapa, Geologia, Projekt').first().fill('Geodezja powykonawcza');
    await tenderDialog.getByPlaceholder('0,00', { exact: true }).first().fill('30000');
    const kindSelect = tenderDialog.getByLabel('Wykonanie').first();
    await kindSelect.selectOption('subcontract');

    // Wybierz kontrahenta Geo-System w pierwszej składowej podwykonawstwa
    const subCombo = tenderDialog.getByRole('combobox', { name: /Podwykonawca/i }).first();
    await subCombo.click();
    await subCombo.fill('Geo-System');
    await tenderDialog.getByRole('option', { name: /Geo-System Sp\. z o\.o\./i }).click();

    await tenderDialog.getByRole('button', { name: 'Uzupełnij resztę' }).click();

    // Oznacz naszą ofertę jako zwycięzcę
    await tenderDialog.getByLabel('Zwycięzca').first().check();

    const createTenderPromise = page.waitForResponse(
      (res) => res.url().includes('/api/tenders') && res.request().method() === 'POST'
    );
    await tenderDialog.getByRole('button', { name: 'Zapisz' }).click();
    expect((await createTenderPromise).status()).toBe(201);
    await expect(tenderDialog).toHaveCount(0);

    // Otwórz szczegóły przetargu i skopiuj jako projekt
    await page.getByRole('button', { name: 'Przetarg Podwykonawczy E2E' }).click();
    const detailDialog = page.getByRole('dialog', { name: 'Przetarg Podwykonawczy E2E' });
    await expect(detailDialog).toBeVisible();
    await expect(detailDialog.getByText('Geo-System Sp. z o.o.')).toBeVisible();

    await detailDialog.getByRole('button', { name: 'Kopiuj jako projekt' }).click();
    const copyDialog = page.getByRole('dialog', { name: 'Kopiuj przetarg jako projekt' });
    await expect(copyDialog).toBeVisible();
    const copyResPromise = page.waitForResponse(
      (res) => res.url().includes('/create-project') && res.request().method() === 'POST'
    );
    await copyDialog.getByRole('button', { name: 'Utwórz projekt' }).click();
    expect((await copyResPromise).status()).toBe(201);
    await expect(copyDialog).toHaveCount(0);
    await expect(detailDialog.getByText(/Projekt:/i)).toBeVisible();
    await detailDialog.getByRole('button', { name: 'Zamknij szczegóły przetargu' }).click();
    await expect(detailDialog).toHaveCount(0);

    // Sprawdź w Ekonomii lub Projektach czy koszt 'Geodezja powykonawcza' (0,00 zł) ma kontrahenta Geo-System
    await nav.getByRole('button', { name: 'Kontrahenci', exact: true }).click();
    await page.getByRole('button', { name: 'Geo-System Sp. z o.o.' }).click();
    const geoDrawer = page.getByRole('dialog', { name: 'Geo-System Sp. z o.o.' });
    await expect(geoDrawer).toBeVisible();
    await expect(
      geoDrawer.getByTestId('contractor-orders-section').getByText('Geodezja powykonawcza')
    ).toBeVisible();
    const tenderOffersSection = geoDrawer.getByTestId('contractor-tender-offers-section');
    await expect(tenderOffersSection).toBeVisible();
    await expect(tenderOffersSection.getByText('Przetarg Podwykonawczy E2E')).toBeVisible();
    await expect(tenderOffersSection.getByText('Wygrany', { exact: true })).toBeVisible();
    await geoDrawer.getByRole('button', { name: 'Zamknij panel kontrahenta' }).click();

    // Ustawienia > Kontrahenci: dodanie kategorii, import CSV z podglądem i scalanie duplikatów
    await page.getByRole('button', { name: 'Ustawienia systemu' }).click();
    const settingsDialog = page.getByRole('dialog', { name: /Ustawienia Pracowni/i });
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.getByRole('tab', { name: /^Kontrahenci/i }).click();
    await expect(settingsDialog.getByRole('heading', { name: /Kategorie usług kontrahentów/i })).toBeVisible();

    await settingsDialog.getByLabel('Nazwa nowej kategorii usług').fill('Laboratorium');
    await settingsDialog.getByRole('button', { name: 'Dodaj kategorię' }).click();
    await expect(settingsDialog.getByText('Laboratorium', { exact: true })).toBeVisible();

    // Import CSV kontrahentów (nowy wpis 'Geo-System Duplikat')
    await settingsDialog.getByRole('button', { name: 'Importuj kontrahentów z CSV' }).click();
    const importDialog = page.getByRole('dialog', { name: 'Import kontrahentów z CSV' });
    await expect(importDialog).toBeVisible();
    await importDialog
      .getByLabel('Zawartość CSV')
      .fill('nazwa;kategorie;email\nGeo-System Duplikat;Geodeta;dup@geosystem.pl');
    await importDialog.getByRole('button', { name: 'Podgląd importu' }).click();
    await expect(importDialog.getByText(/Podgląd: 1 poprawnych \/ 0 błędów/i)).toBeVisible();

    const commitCsvPromise = page.waitForResponse(
      (res) => res.url().includes('/api/contractors/import') && res.request().method() === 'POST'
    );
    await importDialog.getByRole('button', { name: 'Importuj (1)' }).click();
    expect((await commitCsvPromise).status()).toBe(201);
    await expect(importDialog).toHaveCount(0);

    // Scal duplikaty
    await settingsDialog.getByRole('button', { name: 'Scal duplikaty' }).click();
    const mergeDialog = page.getByRole('dialog', { name: 'Scal duplikaty kontrahentów' });
    await expect(mergeDialog).toBeVisible();

    const srcSelect = mergeDialog.getByLabel(/Kontrahent źródłowy/i);
    const dstSelect = mergeDialog.getByLabel(/Kontrahent docelowy/i);
    const srcVal = await srcSelect.evaluate((el) => {
      const opt = Array.from((el as HTMLSelectElement).options).find((o) =>
        o.text.startsWith('Geo-System Duplikat')
      );
      return opt?.value || '';
    });
    const dstVal = await dstSelect.evaluate((el) => {
      const opt = Array.from((el as HTMLSelectElement).options).find((o) =>
        o.text.startsWith('Geo-System Sp. z o.o.')
      );
      return opt?.value || '';
    });
    expect(srcVal).not.toBe('');
    expect(dstVal).not.toBe('');

    await srcSelect.selectOption(srcVal);
    await dstSelect.selectOption(dstVal);

    const mergePromise = page.waitForResponse(
      (res) => res.url().includes('/api/contractors/merge') && res.request().method() === 'POST'
    );
    await mergeDialog.getByRole('button', { name: 'Scal kontrahentów' }).click();
    expect((await mergePromise).status()).toBe(200);
    await expect(mergeDialog).toHaveCount(0);
    await expect(settingsDialog.getByText(/Scalono/)).toBeVisible();
  });

  test('4) Kolejne szybkie edycje inline bez opóźnień, automatyczne ponowienie po zmianie innego pola i prawdziwy konflikt 409', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS, '/?view=contractors');

    await page.getByRole('button', { name: 'Hydro-Wiert S.C.' }).click();
    const drawer = page.getByRole('dialog', { name: 'Hydro-Wiert S.C.' });
    await expect(drawer).toBeVisible();

    const dueInput = drawer.getByLabel('Termin wykonania Odwierty geologiczne');
    const statusSelect = drawer.getByLabel('Status zamówienia Odwierty geologiczne');

    // (a) Dwie szybkie zmiany bez czekania na odpowiedź pierwszej — kolejka per projekt gwarantuje 2× 200
    const rapidDate = addDaysIsoLocal(9);
    const rapidStatuses: number[] = [];
    const onRapidResponse = (res: any) => {
      if (res.url().includes('/api/contractors/orders/') && res.request().method() === 'PATCH') {
        rapidStatuses.push(res.status());
      }
    };
    page.on('response', onRapidResponse);
    await dueInput.fill(rapidDate);
    await statusSelect.selectOption('ordered');
    await expect.poll(() => rapidStatuses.length, { timeout: 15_000 }).toBe(2);
    page.off('response', onRapidResponse);
    expect(rapidStatuses).toEqual([200, 200]);
    await expect(dueInput).toHaveValue(rapidDate);
    await expect(statusSelect).toHaveValue('ordered');

    // Pobierz ID projektu, kosztu i aktualną rewizję projektu
    const feedRes = await page.request.get(`${baseUrl}/api/contractors/orders`);
    expect(feedRes.status()).toBe(200);
    const feedData = await feedRes.json();
    const targetOrder = feedData.orders.find((o: any) => o.title === 'Odwierty geologiczne');
    expect(targetOrder).toBeTruthy();

    // (b) Inna osoba zmienia niezwiązane pole projektu (description) -> 409 i ciche, pojedyncze ponowienie -> 200
    const bumpRes = await page.request.patch(
      `${baseUrl}/api/projects/${encodeURIComponent(targetOrder.projectId)}`,
      {
        headers: { 'If-Match': String(targetOrder.projectRevision) },
        data: { description: 'Zaktualizowany opis w tle' },
      }
    );
    expect(bumpRes.status()).toBe(200);

    const retryDate = addDaysIsoLocal(11);
    const retryStatuses: number[] = [];
    const onRetryResponse = (res: any) => {
      if (res.url().includes('/api/contractors/orders/') && res.request().method() === 'PATCH') {
        retryStatuses.push(res.status());
      }
    };
    page.on('response', onRetryResponse);
    await dueInput.fill(retryDate);
    await expect.poll(() => retryStatuses.length, { timeout: 15_000 }).toBe(2);
    page.off('response', onRetryResponse);
    expect(retryStatuses).toEqual([409, 200]);
    await expect(drawer.getByText('Zamówienie zostało zmienione przez inną osobę')).toHaveCount(0);
    await expect(dueInput).toHaveValue(retryDate);

    // (c) Prawdziwy konflikt na statusie: inna osoba zmienia status na 'delivered', my wybieramy 'planned'
    const feedBeforeConflict = await (
      await page.request.get(`${baseUrl}/api/contractors/orders`)
    ).json();
    const orderNow = feedBeforeConflict.orders.find((o: any) => o.title === 'Odwierty geologiczne');
    const detailUrlPattern = (url: URL) =>
      url.pathname === `/api/contractors/${orderNow.contractorId}`;
    const detailBeforeStatus = await (
      await page.request.get(`${baseUrl}/api/contractors/${orderNow.contractorId}`)
    ).json();

    await page.route(detailUrlPattern, async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({ json: detailBeforeStatus });
        return;
      }
      await route.continue();
    });

    const conflictAlert = drawer.getByRole('alert');
    try {
      const otherStatusRes = await page.request.patch(
        `${baseUrl}/api/contractors/orders/${encodeURIComponent(orderNow.projectId)}/${encodeURIComponent(orderNow.costId)}`,
        {
          headers: { 'If-Match': String(orderNow.projectRevision) },
          data: { orderStatus: 'delivered' },
        }
      );
      expect(otherStatusRes.status()).toBe(200);

      await statusSelect.selectOption('planned');
      await expect(conflictAlert).toContainText('Zamówienie zostało zmienione przez inną osobę');
      await expect(conflictAlert).toContainText('Dostarczone');
      // Zachowuje wpisaną/wybraną wartość użytkownika
      await expect(statusSelect).toHaveValue('planned');

      // Przywróć wartość z serwera
      await conflictAlert.getByRole('button', { name: 'Przywróć wartość z serwera' }).click();
      await expect(drawer.getByText('Zamówienie zostało zmienione przez inną osobę')).toHaveCount(0);
      await expect(statusSelect).toHaveValue('delivered');
    } finally {
      await page.unroute(detailUrlPattern);
    }

    // (d) Drugi prawdziwy konflikt (termin): przycisk 'Zapisz moją wartość' nadpisuje z aktualną rewizją
    const feedBeforeOverwrite = await (
      await page.request.get(`${baseUrl}/api/contractors/orders`)
    ).json();
    const orderBeforeOverwrite = feedBeforeOverwrite.orders.find(
      (o: any) => o.title === 'Odwierty geologiczne'
    );
    const detailBeforeDue = await (
      await page.request.get(`${baseUrl}/api/contractors/${orderBeforeOverwrite.contractorId}`)
    ).json();

    await page.route(detailUrlPattern, async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({ json: detailBeforeDue });
        return;
      }
      await route.continue();
    });

    const otherDueDate = addDaysIsoLocal(14);
    const myDueDate = addDaysIsoLocal(18);
    try {
      const otherDueRes = await page.request.patch(
        `${baseUrl}/api/contractors/orders/${encodeURIComponent(orderBeforeOverwrite.projectId)}/${encodeURIComponent(orderBeforeOverwrite.costId)}`,
        {
          headers: { 'If-Match': String(orderBeforeOverwrite.projectRevision) },
          data: { deliveryDueDate: otherDueDate },
        }
      );
      expect(otherDueRes.status()).toBe(200);

      await dueInput.fill(myDueDate);
      await expect(conflictAlert).toContainText('Zamówienie zostało zmienione przez inną osobę');
      await expect(conflictAlert).toContainText(otherDueDate);
      await expect(dueInput).toHaveValue(myDueDate);

      const overwritePromise = page.waitForResponse(
        (res) => res.url().includes('/api/contractors/orders/') && res.request().method() === 'PATCH'
      );
      await conflictAlert.getByRole('button', { name: 'Zapisz moją wartość' }).click();
      expect((await overwritePromise).status()).toBe(200);
      await expect(drawer.getByText('Zamówienie zostało zmienione przez inną osobę')).toHaveCount(0);
      await expect(dueInput).toHaveValue(myDueDate);
    } finally {
      await page.unroute(detailUrlPattern);
    }

    const verifyAfter = await (await page.request.get(`${baseUrl}/api/contractors/orders`)).json();
    const verifiedOrder = verifyAfter.orders.find((o: any) => o.title === 'Odwierty geologiczne');
    expect(verifiedOrder.deliveryDueDate).toBe(myDueDate);
  });

  test('5) RBAC: użytkownik z contractors.view bez tenders.view widzi tylko liczbę ofert przetargowych bez nazw i kwot', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS);

    const permRes = await page.request.put(`${baseUrl}/api/admin/permissions`, {
      data: {
        currentPassword: ADMIN_PASS,
        rolePermissions: {
          viewer: ['contractors.view'],
        },
      },
    });
    expect(permRes.status()).toBe(200);

    await page.getByRole('button', { name: 'Wyloguj się z systemu' }).click();
    await loginThroughUi(page, baseUrl, VIEWER_EMAIL, VIEWER_PASS, '/?view=contractors');

    await expect(page.getByRole('heading', { name: 'Kontrahenci i podwykonawcy' })).toBeVisible();
    await page.getByRole('button', { name: 'Geo-System Sp. z o.o.' }).click();
    const geoDrawer = page.getByRole('dialog', { name: 'Geo-System Sp. z o.o.' });
    await expect(geoDrawer).toBeVisible();

    const tenderOffersSection = geoDrawer.getByTestId('contractor-tender-offers-section');
    await expect(tenderOffersSection).toBeVisible();
    await expect(tenderOffersSection).toContainText('Oferty w przetargach (1)');
    await expect(tenderOffersSection).toContainText('Powiązane oferty w przetargach: 1');
    await expect(tenderOffersSection).not.toContainText('Przetarg Podwykonawczy E2E');
    await expect(tenderOffersSection).not.toContainText('30 000');
  });
});
