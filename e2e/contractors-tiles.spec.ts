import { test, expect, Page } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p164.e2e@example.pl';
const ADMIN_PASS = 'Jesien-Krakow-2026!';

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
  throw new Error(`Serwer E2E P164 nie odpowiedział na ${baseUrl}/api/health`);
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

test.describe.serial('P164: kafle u kontrahentów (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p164-'));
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
        name: 'Admin P164',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);
    const adminCookie = extractCookie(setupRes);

    const compRes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Pracownia P164', letter: 'P', isActive: true, vatPayer: true }),
    });
    if (!compRes.ok) throw new Error(`create company failed: ${compRes.status}`);
    const companyId = (await compRes.json()).company.id;

    const createContractor = async (name: string): Promise<string> => {
      const res = await fetch(`${baseUrl}/api/contractors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ name, isActive: true }),
      });
      if (!res.ok) throw new Error(`create contractor ${name} failed: ${res.status}`);
      return (await res.json()).contractor.id;
    };

    const ctrA = await createContractor('Alfa Zaległy');
    const ctrB = await createContractor('Beta Ten Tydzień');
    const ctrC = await createContractor('Gamma Późniejszy');
    const ctrD = await createContractor('Delta Zamknięty');

    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Kontrahenci P164',
        shortName: 'P164',
        companyId,
        status: 'active',
        amountNet: 10000,
        amountGross: 12300,
      }),
    });
    if (!projRes.ok) throw new Error(`create project failed: ${projRes.status}`);
    const proj = (await projRes.json()).project;
    const rev = proj.revision ?? 1;

    const today = addDaysIsoLocal(0);
    const saveCostsRes = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(proj.id)}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': String(rev),
      },
      body: JSON.stringify({
        costs: [
          {
            id: 'ord-overdue',
            title: 'Zlecenie zaległe Alfa',
            category: 'inne',
            date: today,
            amountNet: 1000,
            amountGross: 1230,
            status: 'planned',
            contractorId: ctrA,
            orderStatus: 'ordered',
            deliveryDueDate: addDaysIsoLocal(-3),
          },
          {
            id: 'ord-week-1',
            title: 'Zlecenie tydzień 1 Beta',
            category: 'inne',
            date: today,
            amountNet: 1000,
            amountGross: 1230,
            status: 'planned',
            contractorId: ctrB,
            orderStatus: 'in_progress',
            deliveryDueDate: addDaysIsoLocal(2),
          },
          {
            id: 'ord-week-2',
            title: 'Zlecenie tydzień 2 Beta',
            category: 'inne',
            date: today,
            amountNet: 1000,
            amountGross: 1230,
            status: 'planned',
            contractorId: ctrB,
            orderStatus: 'planned',
            deliveryDueDate: addDaysIsoLocal(5),
          },
          {
            id: 'ord-later',
            title: 'Zlecenie późne Gamma',
            category: 'inne',
            date: today,
            amountNet: 1000,
            amountGross: 1230,
            status: 'planned',
            contractorId: ctrC,
            orderStatus: 'ordered',
            deliveryDueDate: addDaysIsoLocal(15),
          },
          {
            id: 'ord-nodate',
            title: 'Zlecenie bez terminu Gamma',
            category: 'inne',
            date: today,
            amountNet: 1000,
            amountGross: 1230,
            status: 'planned',
            contractorId: ctrC,
            orderStatus: 'ordered',
          },
          {
            id: 'ord-closed',
            title: 'Zlecenie dostarczone Delta',
            category: 'inne',
            date: today,
            amountNet: 1000,
            amountGross: 1230,
            status: 'incurred',
            contractorId: ctrD,
            orderStatus: 'delivered',
            deliveryDueDate: addDaysIsoLocal(2),
          },
        ],
      }),
    });
    if (!saveCostsRes.ok) throw new Error(`save costs failed: ${saveCostsRes.status}`);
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

  test('trzy kafle filtrują spójnie w obu podzakładkach, synchronizują się z kontrolkami i przełączają się drugim kliknięciem', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl);
    await page.getByRole('button', { name: 'Kontrahenci' }).click();

    const openTile = page.getByTestId('contractors-tile-open');
    const overdueTile = page.getByTestId('contractors-tile-overdue');
    const weekTile = page.getByTestId('contractors-tile-due-this-week');
    const overdueCheckbox = page.getByRole('checkbox', { name: 'Tylko z zamówieniami po terminie' });
    const rows = page.locator('tbody tr');

    await expect(openTile).toContainText('5');
    await expect(overdueTile).toContainText('1');
    await expect(weekTile).toContainText('2');

    // Podzakładka 1: Lista kontrahentów
    await expect(openTile).toHaveAttribute('aria-pressed', 'false');
    await expect(overdueTile).toHaveAttribute('aria-pressed', 'false');
    await expect(weekTile).toHaveAttribute('aria-pressed', 'false');
    await expect(overdueCheckbox).not.toBeChecked();
    await expect(rows).toHaveCount(4);

    // Włączenie i wyłączenie „Otwarte zamówienia”
    await openTile.click();
    await expect(openTile).toHaveAttribute('aria-pressed', 'true');
    await expect(overdueTile).toHaveAttribute('aria-pressed', 'false');
    await expect(weekTile).toHaveAttribute('aria-pressed', 'false');
    await expect(overdueCheckbox).not.toBeChecked();
    await expect(rows).toHaveCount(3);
    await expect(page.locator('tbody')).not.toContainText('Delta Zamknięty');

    await openTile.click();
    await expect(openTile).toHaveAttribute('aria-pressed', 'false');
    await expect(rows).toHaveCount(4);

    // Klik „Po terminie” synchronizuje checkbox; klik „W tym tygodniu” wyłącza „Po terminie” i odznacza checkbox
    await overdueTile.click();
    await expect(overdueTile).toHaveAttribute('aria-pressed', 'true');
    await expect(overdueCheckbox).toBeChecked();
    await expect(rows).toHaveCount(1);
    await expect(page.locator('tbody')).toContainText('Alfa Zaległy');

    await weekTile.click();
    await expect(weekTile).toHaveAttribute('aria-pressed', 'true');
    await expect(overdueTile).toHaveAttribute('aria-pressed', 'false');
    await expect(openTile).toHaveAttribute('aria-pressed', 'false');
    await expect(overdueCheckbox).not.toBeChecked();
    await expect(rows).toHaveCount(1);
    await expect(page.locator('tbody')).toContainText('Beta Ten Tydzień');
    await expect(page.locator('tbody')).toContainText('2 w tym tygodniu');

    await weekTile.click();
    await expect(weekTile).toHaveAttribute('aria-pressed', 'false');
    await expect(rows).toHaveCount(4);

    // Zaznaczenie/odznaczenie checkboxa synchronizuje kafel „Po terminie”
    await overdueCheckbox.check();
    await expect(overdueTile).toHaveAttribute('aria-pressed', 'true');
    await expect(rows).toHaveCount(1);
    await overdueCheckbox.uncheck();
    await expect(overdueTile).toHaveAttribute('aria-pressed', 'false');
    await expect(rows).toHaveCount(4);

    // Podzakładka 2: Wg terminów
    await page.getByRole('tab', { name: 'Wg terminów' }).click();
    const statusSelect = page.getByLabel('Filtruj po stanie terminu');

    // Domyślnie „open”: 5 otwartych zamówień zgodnych z licznikiem na kaflu
    await expect(statusSelect).toHaveValue('open');
    await expect(openTile).toHaveAttribute('aria-pressed', 'true');
    await expect(overdueTile).toHaveAttribute('aria-pressed', 'false');
    await expect(weekTile).toHaveAttribute('aria-pressed', 'false');
    await expect(rows).toHaveCount(5);

    // Drugie kliknięcie „Otwarte zamówienia” wyłącza filtr -> 'all' (6 wierszy z dostarczonym)
    await openTile.click();
    await expect(openTile).toHaveAttribute('aria-pressed', 'false');
    await expect(statusSelect).toHaveValue('all');
    await expect(rows).toHaveCount(6);

    // „Po terminie”: 1 wiersz
    await overdueTile.click();
    await expect(overdueTile).toHaveAttribute('aria-pressed', 'true');
    await expect(statusSelect).toHaveValue('overdue');
    await expect(rows).toHaveCount(1);
    await expect(page.locator('tbody')).toContainText('Zlecenie zaległe Alfa');

    // „W tym tygodniu”: 2 wiersze (wyłącza „Po terminie”)
    await weekTile.click();
    await expect(weekTile).toHaveAttribute('aria-pressed', 'true');
    await expect(overdueTile).toHaveAttribute('aria-pressed', 'false');
    await expect(statusSelect).toHaveValue('due_this_week');
    await expect(rows).toHaveCount(2);
    await expect(page.locator('tbody')).toContainText('Zlecenie tydzień 1 Beta');
    await expect(page.locator('tbody')).toContainText('Zlecenie tydzień 2 Beta');

    // Drugie kliknięcie „W tym tygodniu” wyłącza filtr -> 'all' (6 wierszy)
    await weekTile.click();
    await expect(weekTile).toHaveAttribute('aria-pressed', 'false');
    await expect(statusSelect).toHaveValue('all');
    await expect(rows).toHaveCount(6);

    // Synchronizacja odwrotna: zmiana selecta podświetla odpowiedni kafel
    await statusSelect.selectOption('overdue');
    await expect(overdueTile).toHaveAttribute('aria-pressed', 'true');
    await expect(rows).toHaveCount(1);

    await statusSelect.selectOption('due_this_week');
    await expect(weekTile).toHaveAttribute('aria-pressed', 'true');
    await expect(overdueTile).toHaveAttribute('aria-pressed', 'false');
    await expect(rows).toHaveCount(2);

    await statusSelect.selectOption('open');
    await expect(openTile).toHaveAttribute('aria-pressed', 'true');
    await expect(weekTile).toHaveAttribute('aria-pressed', 'false');
    await expect(rows).toHaveCount(5);
  });
});
