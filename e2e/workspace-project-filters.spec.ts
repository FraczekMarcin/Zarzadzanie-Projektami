import { test, expect, Page } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p133.e2e@example.pl';
const ADMIN_PASS = 'Filtry-Projektow-2026!';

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
  throw new Error(`Serwer E2E P133 nie odpowiedział na ${baseUrl}/api/health`);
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

test.describe.serial('P133: Drugi wiersz aplikacji — wspólne filtry projektów i przeniesiony eksport CSV', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let projAlphaKey = '';
  let projAlphaId = '';
  let projBetaId = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p133-'));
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
        name: 'Administrator P133',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);
    const adminCookie = extractCookie(setupRes);
    const adminId = (await setupRes.json()).user.id as string;

    const projAlphaRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Szkoła Podstawowa Alfa',
        ownerId: adminId,
        status: 'active',
        priority: 'critical',
        startDate: '2026-01-01',
        dueDate: '2026-06-30',
        durationDays: 180,
      }),
    });
    if (!projAlphaRes.ok) throw new Error(`create projAlpha failed: ${projAlphaRes.status}`);
    const alpha = (await projAlphaRes.json()).project;
    projAlphaId = alpha.id;
    projAlphaKey = alpha.key;

    const projBetaRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Hala Sportowa Beta',
        ownerId: adminId,
        status: 'on_hold',
        priority: 'normal',
        startDate: '2026-01-01',
        dueDate: '2026-09-30',
        durationDays: 270,
      }),
    });
    if (!projBetaRes.ok) throw new Error(`create projBeta failed: ${projBetaRes.status}`);
    projBetaId = (await projBetaRes.json()).project.id;
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
    }
    if (tempDataDir && fs.existsSync(tempDataDir)) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('wspólne filtry w podpasku i zakładce Projekty, przycisk CSV przy Kafelki/Lista oraz czyszczenie wybranego projektu', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await loginThroughUi(page, baseUrl);

    const workspaceToolbar = page.getByTestId('workspace-toolbar');
    await expect(workspaceToolbar.locator('#workspace-project-select')).toHaveCount(0);
    await expect(workspaceToolbar.getByRole('combobox', { name: 'Szukaj projektu' })).toHaveCount(0);

    const workspaceFilters = workspaceToolbar.getByTestId('workspace-projects-filters-bar');
    await expect(workspaceFilters).toBeVisible();

    // Filtrowanie w drugim wierszu aplikacji współdzieli stan z zakładką Projekty
    await workspaceFilters.locator('#workspace-projects-search-input').fill('Alfa');

    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Projekty', exact: true }).click();

    const projectsFilters = page.getByTestId('projects-filters-bar');
    await expect(projectsFilters.locator('#projects-search-input')).toHaveValue('Alfa');
    await expect(page.locator(`[data-testid="project-tile"][data-project-id="${projAlphaId}"]`)).toBeVisible();
    await expect(page.locator(`[data-testid="project-tile"][data-project-id="${projBetaId}"]`)).toHaveCount(0);

    // Wyczyść w zakładce Projekty -> drugi wiersz również pusty
    await projectsFilters.locator('#projects-search-input').fill('');
    await expect(workspaceFilters.locator('#workspace-projects-search-input')).toHaveValue('');
    await expect(page.locator(`[data-testid="project-tile"][data-project-id="${projBetaId}"]`)).toBeVisible();

    // Eksportuj CSV jest w tym samym wierszu co przełącznik Kafelki / Lista
    const switcher = page.getByRole('group', { name: 'Widok listy projektów' });
    const csvBtn = page.getByRole('button', { name: 'Eksportuj CSV' });
    const switcherBox = await switcher.boundingBox();
    const csvBox = await csvBtn.boundingBox();
    expect(switcherBox).toBeTruthy();
    expect(csvBox).toBeTruthy();
    expect(Math.abs(switcherBox!.y - csvBox!.y)).toBeLessThan(20);
    expect(csvBox!.x).toBeGreaterThanOrEqual(switcherBox!.x + switcherBox!.width - 2);

    const downloadPromise = page.waitForEvent('download');
    await csvBtn.click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/^projekty-\d{4}-\d{2}-\d{2}\.csv$/);

    // Otwórz projekt z zakładki Projekty -> widoczny w pasku roboczym z przyciskiem czyszczenia
    await page.getByRole('button', { name: `Otwórz projekt ${projAlphaKey}` }).click();
    await expect(page.getByTestId('workspace-active-project')).toBeVisible();
    await page.getByTestId('workspace-clear-project').click();
    await expect(page.getByTestId('workspace-active-project')).toHaveCount(0);

    // Responsywne zawijanie na 1024px i 390px bez poziomego przepełnienia
    for (const width of [1280, 1024, 390]) {
      await page.setViewportSize({ width, height: 800 });
      const overflow = await workspaceToolbar.evaluate(
        (el) => el.scrollWidth - el.clientWidth
      );
      expect(overflow).toBeLessThanOrEqual(1);
    }
  });
});
