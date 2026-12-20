import { test, expect, Page } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.klienci.e2e@example.pl';
const ADMIN_PASS = 'Architektura-Baza-2026!';
const PM_EMAIL = 'pm.klienci.e2e@example.pl';
const PM_PASS = 'Projekt-Tunel-2026!';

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
      // Serwer uruchamia się
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Izolowany serwer E2E klientów nie odpowiedział na ${baseUrl}/api/health`);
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

async function openClientsSettingsTab(page: Page) {
  await page.getByRole('button', { name: 'Ustawienia systemu' }).click();
  const settingsDialog = page.getByRole('dialog', { name: /Ustawienia Pracowni/i });
  await expect(settingsDialog).toBeVisible();
  await settingsDialog.getByRole('tab', { name: /^Zamawiający/i }).click();
  await expect(settingsDialog.getByText('Ładowanie sekcji...')).toHaveCount(0);
  await expect(settingsDialog.getByText('Wczytywanie zamawiających...')).toHaveCount(0);
  return settingsDialog;
}

test.describe.serial('P81: Wspólna baza zamawiających — combobox, rodzaje, import CSV, edycja i scalanie (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let companyAId = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-clients-'));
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
        name: 'Admin Bazy Klientów',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);
    const adminCookie = extractCookie(setupRes);

    // PM bez uprawnienia clients.edit (domyślnie project_manager nie ma clients.edit)
    const pmRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Kierownik Projektów',
        email: PM_EMAIL,
        role: 'project_manager',
        department: 'Architektura',
        password: PM_PASS,
      }),
    });
    if (!pmRes.ok) throw new Error(`create PM failed: ${pmRes.status}`);

    const compRes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Pracownia Klienci', letter: 'A', isActive: true, vatPayer: true }),
    });
    if (!compRes.ok) throw new Error(`create company failed: ${compRes.status}`);
    companyAId = (await compRes.json()).company.id;

    // Utwórz zamawiającego z polskimi znakami oraz prywatnego inwestora
    const pubRes = await fetch(`${baseUrl}/api/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Urząd Miasta Łodzi',
        shortName: 'UMŁ',
        kind: 'public',
        nip: '725-002-89-02',
        email: 'um@uml.lodz.pl',
      }),
    });
    if (!pubRes.ok) throw new Error(`create pub client failed: ${pubRes.status}`);

    const privRes = await fetch(`${baseUrl}/api/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Prywatny Deweloper Żoliborz',
        shortName: 'PDZ',
        kind: 'private',
        nip: '525-000-11-22',
      }),
    });
    if (!privRes.ok) throw new Error(`create priv client failed: ${privRes.status}`);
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

  test('1) ClientCombobox: wyszukiwanie bez polskich znaków z podświetleniem <mark>, nawigacja klawiaturą i szybkie dodanie w projekcie', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS);

    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Projekty', exact: true }).click();
    await page.getByRole('button', { name: 'Zarejestruj nowy projekt' }).click();

    const projDialog = page.getByRole('dialog', { name: /Rejestracja Nowego Projektu/i });
    await expect(projDialog).toBeVisible();

    await projDialog.locator('#project-company-select').selectOption(companyAId);
    await projDialog.locator('#project-name-input').fill('Projekt Łódzki Combobox');

    // Wpisz frazę bez polskich znaków ('lodzi') -> podświetlenie <mark> na 'Łodzi', wybór klawiaturą
    const clientCombobox = projDialog.locator('#project-client-combobox');
    await clientCombobox.click();
    await clientCombobox.fill('lodzi');

    const listbox = projDialog.getByRole('listbox', { name: 'Zamawiający' });
    await expect(listbox).toBeVisible();
    await expect(listbox.locator('mark').first()).toHaveText(/Łodzi/i);

    await clientCombobox.press('ArrowDown');
    await clientCombobox.press('ArrowUp');
    await clientCombobox.press('Enter');
    await expect(clientCombobox).toHaveValue('Urząd Miasta Łodzi');
    await expect(projDialog.getByText('725-002-89-02')).toBeVisible();

    // Szybkie dodanie nowego zamawiającego po wpisaniu nieistniejącej nazwy ('Brak na liście' -> 'Dodaj zamawiającego')
    await clientCombobox.click();
    await clientCombobox.fill('Gmina Świebodzin');
    await expect(listbox.getByText('Brak na liście')).toBeVisible();
    await listbox.getByRole('button', { name: 'Dodaj zamawiającego' }).click();

    const quickDialog = page.getByRole('dialog', { name: 'Dodaj zamawiającego do bazy' });
    await expect(quickDialog).toBeVisible();
    await quickDialog.getByPlaceholder('np. GMK').fill('GŚW');
    const quickResPromise = page.waitForResponse(
      (res) => res.url().includes('/api/clients') && res.request().method() === 'POST'
    );
    await quickDialog.getByRole('button', { name: 'Dodaj i wybierz' }).click();
    expect((await quickResPromise).status()).toBe(201);
    await expect(quickDialog).toHaveCount(0);
    await expect(clientCombobox).toHaveValue('Gmina Świebodzin');

    // Zapisz projekt powiązany z Gminą Świebodzin
    await projDialog.locator('#project-due-date').fill('2026-12-15');
    const createProjPromise = page.waitForResponse(
      (res) => res.url().includes('/api/projects') && res.request().method() === 'POST'
    );
    await projDialog.getByRole('button', { name: 'Zarejestruj projekt' }).click();
    expect((await createProjPromise).status()).toBe(201);
    await expect(projDialog).toHaveCount(0);
    await expect(
      page
        .locator('[data-testid="project-tile"], [data-testid="project-row"]')
        .filter({ hasText: 'Projekt Łódzki Combobox' })
    ).toBeVisible();
  });

  test('2) użytkownik bez clients.edit widzi komunikat „Poproś administratora o dodanie”, a przetarg pokazuje tylko zamawiających publicznych', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await loginThroughUi(page, baseUrl, PM_EMAIL, PM_PASS);

    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Przetargi', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Przetargi', exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Dodaj przetarg' }).click();
    const tenderDialog = page.getByRole('dialog', { name: 'Nowy przetarg' });
    await expect(tenderDialog).toBeVisible();

    const authInput = tenderDialog.getByRole('combobox', { name: /Zamawiający \(publiczny\)/i });
    await authInput.click();
    const listbox = tenderDialog.getByRole('listbox');
    await expect(listbox).toBeVisible();

    // Publiczny zamawiający jest widoczny, prywatny ('Prywatny Deweloper Żoliborz') jest wykluczony
    await expect(listbox).toContainText('Urząd Miasta Łodzi');
    await expect(listbox).not.toContainText('Prywatny Deweloper Żoliborz');

    // Dla nieistniejącej nazwy użytkownik bez clients.edit widzi prośbę o dodanie przez admina zamiast przycisku
    await authInput.fill('Nieistniejąca Instytucja X');
    await expect(listbox.getByText('Brak na liście')).toBeVisible();
    await expect(listbox.getByText('Poproś administratora o dodanie')).toBeVisible();
    await expect(listbox.getByRole('button', { name: 'Dodaj zamawiającego' })).toHaveCount(0);

    // Wybierz 'Urząd Miasta Łodzi' i utwórz przetarg
    await authInput.fill('Urząd Miasta Łodzi');
    await listbox.getByRole('option', { name: /Urząd Miasta Łodzi/i }).click();
    await tenderDialog.getByLabel(/Nazwa przetargu/i).fill('Przetarg Łódź E2E');

    const saveTenderPromise = page.waitForResponse(
      (res) => res.url().includes('/api/tenders') && res.request().method() === 'POST'
    );
    await tenderDialog.getByRole('button', { name: 'Zapisz' }).click();
    expect((await saveTenderPromise).status()).toBe(201);
    await expect(tenderDialog).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Przetarg Łódź E2E' })).toBeVisible();
  });

  test('3) Ustawienia > Zamawiający: import CSV z podglądem, edycja z propagacją do projektu i przetargu oraz scalanie duplikatów', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS);

    const settingsDialog = await openClientsSettingsTab(page);

    // 1. Import CSV z podglądem (1 poprawny publiczny 'Gmina Świebodzin Duplikat', 1 duplikat istniejący 'Urząd Miasta Łodzi', 1 poprawny 'ZDW Gdańsk')
    await settingsDialog.getByRole('button', { name: 'Import CSV' }).click();
    const importDialog = page.getByRole('dialog', { name: 'Import zamawiających z CSV' });
    await expect(importDialog).toBeVisible();

    const csvSample = [
      'nazwa;skrót;rodzaj;nip',
      'Gmina Świebodzin Duplikat;GŚD;publiczny;927-000-00-01',
      'ZDW Gdańsk;ZDW;publiczny;583-000-11-22',
      'Urząd Miasta Łodzi;UMŁ;publiczny;',
    ].join('\n');
    await importDialog.getByLabel('Zawartość CSV').fill(csvSample);

    await importDialog.getByRole('button', { name: 'Podgląd importu' }).click();
    await expect(importDialog.getByText(/Podgląd: 2 poprawnych \/ 1 błędów/i)).toBeVisible();
    await expect(importDialog.getByText('OK').first()).toBeVisible();

    const commitImportPromise = page.waitForResponse(
      (res) => res.url().includes('/api/clients/import') && res.request().method() === 'POST'
    );
    await importDialog.getByRole('button', { name: 'Importuj (2)' }).click();
    expect((await commitImportPromise).status()).toBe(201);
    await expect(importDialog).toHaveCount(0);
    await expect(settingsDialog.getByRole('table').getByText('ZDW Gdańsk', { exact: true })).toBeVisible();

    // 2. Edycja 'Urząd Miasta Łodzi' -> 'UM Łódź (Nowa Nazwa)' powinna zaktualizować powiązany przetarg
    await settingsDialog
      .getByRole('button', { name: 'Edytuj zamawiającego Urząd Miasta Łodzi' })
      .click();
    const editDialog = page.getByRole('dialog', { name: 'Edycja zamawiającego' });
    await expect(editDialog).toBeVisible();
    await editDialog.getByLabel(/Pełna nazwa/i).fill('UM Łódź (Nowa Nazwa)');

    const patchClientPromise = page.waitForResponse(
      (res) => res.url().includes('/api/clients/') && res.request().method() === 'PATCH'
    );
    await editDialog.getByRole('button', { name: 'Zapisz' }).click();
    expect((await patchClientPromise).status()).toBe(200);
    await expect(editDialog).toHaveCount(0);
    await expect(
      settingsDialog.getByRole('table').getByText('UM Łódź (Nowa Nazwa)', { exact: true })
    ).toBeVisible();

    // 3. Scalenie duplikatu: przenieś powiązanie z 'Gmina Świebodzin' (z projektu) do 'Gmina Świebodzin Duplikat'
    await settingsDialog.getByRole('button', { name: 'Scal duplikaty' }).click();
    const mergeDialog = page.getByRole('dialog', { name: 'Scal duplikaty zamawiających' });
    await expect(mergeDialog).toBeVisible();

    const srcSelect = mergeDialog.getByLabel(/Zamawiający źródłowy/i);
    const dstSelect = mergeDialog.getByLabel(/Zamawiający docelowy/i);

    const srcVal = await srcSelect.evaluate((el) => {
      const opt = Array.from((el as HTMLSelectElement).options).find((o) =>
        o.text.startsWith('Gmina Świebodzin (')
      );
      return opt?.value || '';
    });
    const dstVal = await dstSelect.evaluate((el) => {
      const opt = Array.from((el as HTMLSelectElement).options).find((o) =>
        o.text.startsWith('Gmina Świebodzin Duplikat (')
      );
      return opt?.value || '';
    });
    expect(srcVal).not.toBe('');
    expect(dstVal).not.toBe('');

    await srcSelect.selectOption(srcVal);
    await dstSelect.selectOption(dstVal);

    const mergePromise = page.waitForResponse(
      (res) => res.url().includes('/api/clients/merge') && res.request().method() === 'POST'
    );
    await mergeDialog.getByRole('button', { name: 'Scal rekordy' }).click();
    expect((await mergePromise).status()).toBe(200);
    await expect(mergeDialog).toHaveCount(0);
    await expect(settingsDialog.getByText(/Scalono „Gmina Świebodzin” do „Gmina Świebodzin Duplikat”/i)).toBeVisible();

    await settingsDialog.getByRole('button', { name: 'Zamknij ustawienia' }).click();
    await expect(settingsDialog).toHaveCount(0);

    // Weryfikacja zsynchronizowanej nazwy w Projekcie (po scaleniu) i w Przetargu (po edycji)
    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Projekty', exact: true }).click();
    await page.getByRole('button', { name: 'Lista' }).click();
    const projRow = page.locator('[data-testid="project-row"]').filter({ hasText: 'Projekt Łódzki Combobox' });
    await expect(projRow).toContainText('Gmina Świebodzin Duplikat');

    await nav.getByRole('button', { name: 'Przetargi', exact: true }).click();
    const tenderRow = page.locator('tbody tr', { hasText: 'Przetarg Łódź E2E' });
    await expect(tenderRow).toContainText('UM Łódź (Nowa Nazwa)');
  });
});
