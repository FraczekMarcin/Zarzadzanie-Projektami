import { test, expect, Page } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p165.e2e@example.pl';
const ADMIN_PASS = 'Zima-Wroclaw-2026!';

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
  throw new Error(`Serwer E2E P165 nie odpowiedział na ${baseUrl}/api/health`);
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

function addDaysIsoLocal(days: number): string {
  const dt = new Date(Date.now() + days * 86_400_000);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

async function loginThroughUi(page: Page, baseUrl: string): Promise<void> {
  await page.goto(baseUrl);
  await expect(page.getByRole('button', { name: 'Zaloguj do pracowni' })).toBeVisible();
  await page.getByLabel(/Adres e-mail/i).fill(ADMIN_EMAIL);
  await page.getByLabel(/Hasło dostępu/i).fill(ADMIN_PASS);
  await page.getByRole('button', { name: 'Zaloguj do pracowni' }).click();
  await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
}

async function markNoReload(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as Record<string, string>).__p165Guard = 'alive';
  });
}

async function assertNoReload(page: Page): Promise<void> {
  const val = await page.evaluate(() => (window as unknown as Record<string, string>).__p165Guard);
  expect(val).toBe('alive');
}

test.describe.serial('P165: powrót do układu startowego po kliknięciu aktywnej pozycji menu (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let projAlphaId = '';
  let projBetaId = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p165-'));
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
        name: 'Admin P165',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);
    const adminCookie = extractCookie(setupRes);

    const createCompany = async (name: string, letter: string): Promise<string> => {
      const res = await fetch(`${baseUrl}/api/companies`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ name, letter, isActive: true, vatPayer: true }),
      });
      if (!res.ok) throw new Error(`create company failed: ${res.status}`);
      return (await res.json()).company.id;
    };
    const compA = await createCompany('Alfa Firma P165', 'A');
    const compB = await createCompany('Beta Firma P165', 'B');

    const createProject = async (name: string, shortName: string, companyId: string): Promise<string> => {
      const res = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name,
          shortName,
          companyId,
          status: 'active',
          amountNet: 10000,
          amountGross: 12300,
        }),
      });
      if (!res.ok) throw new Error(`create project failed: ${res.status}`);
      return (await res.json()).project.id;
    };
    projAlphaId = await createProject('Projekt Alfa P165', 'Alfa P165', compA);
    projBetaId = await createProject('Projekt Beta P165', 'Beta P165', compB);

    const createContractor = async (name: string): Promise<void> => {
      const res = await fetch(`${baseUrl}/api/contractors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ name, isActive: true }),
      });
      if (!res.ok) throw new Error(`create contractor failed: ${res.status}`);
    };
    await createContractor('Wykonawca Alfa P165');
    await createContractor('Wykonawca Beta P165');

    const cliRes = await fetch(`${baseUrl}/api/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Zamawiający P165', kind: 'public' }),
    });
    if (!cliRes.ok) throw new Error(`create client failed: ${cliRes.status}`);
    const clientId = (await cliRes.json()).client.id;

    const createTender = async (name: string): Promise<void> => {
      const res = await fetch(`${baseUrl}/api/tenders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name,
          clientId,
          submissionDeadline: addDaysIsoLocal(5),
          resolutionDate: addDaysIsoLocal(5),
          companyId: compA,
        }),
      });
      if (!res.ok) {
        const body = await res.text();
        throw new Error(`create tender failed: ${res.status} ${body}`);
      }
    };
    await createTender('Przetarg Droga P165');
    await createTender('Przetarg Szkoła P165');
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
    }
    if (tempDataDir) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('resetuje Ekonomię, Kontrahentów (desktop i mobile), Przetargi i Projekty przy zachowaniu motywu, netto/brutto, widoku listy i danych', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await loginThroughUi(page, baseUrl);
    await markNoReload(page);

    // Włącz motyw ciemny (musi zostać zachowany po resecie widoków!)
    await page.getByRole('button', { name: 'Przełącz na motyw ciemny' }).click();
    await expect(page.locator('html')).toHaveClass(/dark/);

    const desktopNav = page.getByRole('navigation', { name: 'Główna nawigacja' });

    // --- 1. EKONOMIA ---
    await desktopNav.getByRole('button', { name: 'Ekonomia' }).click();
    await expect(page.getByTestId('economy-kpi-expected-inflow')).toBeVisible();

    // Ustaw preferencję localStorage: Brutto (musi przetrwać reset!)
    await page.getByRole('button', { name: 'Brutto' }).click();
    await expect(page.getByRole('button', { name: 'Brutto' })).toHaveAttribute('aria-pressed', 'true');

    // Zmień filtr firmy, wpisz wyszukiwarkę i otwórz szczegóły projektu
    await page.getByRole('tab', { name: /Alfa Firma P165/i }).click();
    const econSearch = page.getByLabel('Szukaj (numer lub nazwa)');
    await econSearch.fill('Alfa');
    await page.getByTestId(`economy-project-row-${projAlphaId}`).click();
    await expect(page.getByRole('button', { name: 'Powrót do listy' })).toBeVisible();

    // Ponowne kliknięcie aktywnej pozycji „Ekonomia”
    await desktopNav.getByRole('button', { name: 'Ekonomia' }).click();

    await assertNoReload(page);
    await expect(page.locator('html')).toHaveClass(/dark/);
    await expect(page.getByRole('button', { name: 'Brutto' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: 'Powrót do listy' })).toBeHidden();
    await expect(page.getByRole('tab', { name: 'Wszystkie' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByLabel('Szukaj (numer lub nazwa)')).toHaveValue('');
    await expect(page.getByTestId(`economy-project-row-${projAlphaId}`)).toBeVisible();
    await expect(page.getByTestId(`economy-project-row-${projBetaId}`)).toBeVisible();

    // --- 2. KONTRAHENCI (desktop) ---
    await desktopNav.getByRole('button', { name: 'Kontrahenci' }).click();
    await expect(page.getByRole('heading', { name: /Kontrahenci i podwykonawcy/i })).toBeVisible();

    // Zmień podzakładkę, filtr i otwórz szufladę kontrahenta
    await page.getByRole('tab', { name: 'Wg terminów' }).click();
    await page.getByLabel('Filtruj po stanie terminu').selectOption('overdue');
    await expect(page.getByTestId('contractors-tile-overdue')).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('tab', { name: 'Lista kontrahentów' }).click();
    await page.getByRole('button', { name: 'Wykonawca Alfa P165' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    // Przełącz z powrotem? Nie — zostaw otwartą szufladę i ponownie kliknij menu „Kontrahenci”
    // (nawet przez kliknięcie bezpośrednie na przycisk w headerze nad backdropem? Zróbmy najpierw test przez Zamknij/wg terminów)
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toBeHidden();

    await page.getByLabel('Szukaj kontrahenta').fill('Alfa');
    await page.getByRole('tab', { name: 'Wg terminów' }).click();
    await expect(page.getByRole('tab', { name: 'Wg terminów' })).toHaveAttribute('aria-selected', 'true');

    await desktopNav.getByRole('button', { name: 'Kontrahenci' }).click();

    await assertNoReload(page);
    await expect(page.getByRole('tab', { name: 'Lista kontrahentów' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByLabel('Szukaj kontrahenta')).toHaveValue('');
    await expect(page.getByTestId('contractors-tile-overdue')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('tbody')).toContainText('Wykonawca Alfa P165');
    await expect(page.locator('tbody')).toContainText('Wykonawca Beta P165');

    // --- 3. PRZETARGI ---
    await desktopNav.getByRole('button', { name: 'Przetargi' }).click();
    const tenderSearch = page.getByPlaceholder('Wpisz frazę...');
    await expect(tenderSearch).toBeVisible();
    await tenderSearch.fill('Droga');
    await expect(page.getByRole('button', { name: 'Przetarg Droga P165', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Przetarg Szkoła P165', exact: true })).toBeHidden();

    await desktopNav.getByRole('button', { name: 'Przetargi' }).click();

    await assertNoReload(page);
    await expect(page.getByPlaceholder('Wpisz frazę...')).toHaveValue('');
    await expect(page.getByRole('button', { name: 'Przetarg Droga P165', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Przetarg Szkoła P165', exact: true })).toBeVisible();

    // --- 4. PROJEKTY ---
    await desktopNav.getByRole('button', { name: 'Projekty' }).click();
    // Zmień preferencję localStorage: Lista (musi przetrwać reset!)
    await page.getByRole('button', { name: 'Lista' }).click();
    await expect(page.getByRole('button', { name: 'Lista' })).toHaveAttribute('aria-pressed', 'true');

    // Zmień podzakładkę na archiwalne i ustaw wspólny filtr wyszukiwarki
    await page.getByRole('tab', { name: /Projekty archiwalne/i }).click();
    await page.locator('#workspace-projects-search-input').fill('Alfa');
    await expect(page.locator('#workspace-projects-search-input')).toHaveValue('Alfa');

    await desktopNav.getByRole('button', { name: 'Projekty' }).click();

    await assertNoReload(page);
    await expect(page.locator('html')).toHaveClass(/dark/);
    await expect(page.getByRole('button', { name: 'Lista' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('tab', { name: /Aktywne projekty/i })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#workspace-projects-search-input')).toHaveValue('');
    await expect(page.locator('tbody')).toContainText('Alfa P165');
    await expect(page.locator('tbody')).toContainText('Beta P165');

    // --- 5. WERSJA MOBILNA (Kontrahenci) ---
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileNav = page.getByRole('group', { name: 'Widoki aplikacji' });
    await mobileNav.getByRole('button', { name: 'Kontrahenci' }).click();
    await page.getByRole('tab', { name: 'Wg terminów' }).click();
    await expect(page.getByRole('tab', { name: 'Wg terminów' })).toHaveAttribute('aria-selected', 'true');

    await mobileNav.getByRole('button', { name: 'Kontrahenci' }).click();

    await assertNoReload(page);
    await expect(page.getByRole('tab', { name: 'Lista kontrahentów' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('html')).toHaveClass(/dark/);
  });
});
