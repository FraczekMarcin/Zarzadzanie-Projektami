import { test, expect, Page } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p176.e2e@example.pl';
const ADMIN_PASS = 'Wspolne-Filtry-2026!';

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
  throw new Error(`Serwer E2E P176 nie odpowiedział na ${baseUrl}/api/health`);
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

test.describe.serial('P176: TAB w wyszukiwarce projektu i wspólne filtry w zakładkach', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let compAlphaId = '';
  let projAlphaId = '';
  let projAlphaKey = '';
  let projBetaId = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p176-'));
    const port = await findFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    const appSecret = crypto.randomBytes(32).toString('hex');

    serverProc = spawn('node', ['--import', 'tsx', 'server.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(port),
        HOST: '127.0.0.1',
        DATA_DIR: tempDataDir,
        APP_SECRET: appSecret,
        NODE_ENV: 'production',
        SECURE_COOKIES: 'false',
      },
      stdio: 'pipe',
    });

    await waitForServerReady(baseUrl);

    const setupRes = await fetch(`${baseUrl}/api/auth/setup-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Admin P176',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    expect(setupRes.ok).toBe(true);
    const cookie = extractCookie(setupRes);
    const authHeaders = {
      'Content-Type': 'application/json',
      Cookie: cookie,
    };

    const compRes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'Firma Alfa P176', letter: 'A', vatPayer: true }),
    });
    expect(compRes.ok).toBe(true);
    const compData = (await compRes.json()) as { company: { id: string } };
    compAlphaId = compData.company.id;

    const projAlphaRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: 'Projekt Alfa P176',
        status: 'active',
        priority: 'normal',
        startDate: '2026-05-01',
        dueDate: '2026-06-30',
        durationDays: 60,
        companyId: compAlphaId,
      }),
    });
    expect(projAlphaRes.ok).toBe(true);
    const projAlphaData = (await projAlphaRes.json()) as {
      project: { id: string; key: string };
    };
    projAlphaId = projAlphaData.project.id;
    projAlphaKey = projAlphaData.project.key;

    const projBetaRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: 'Projekt Beta P176',
        status: 'active',
        priority: 'normal',
        startDate: '2026-05-05',
        dueDate: '2026-07-10',
        durationDays: 66,
      }),
    });
    expect(projBetaRes.ok).toBe(true);
    const projBetaData = (await projBetaRes.json()) as { project: { id: string } };
    projBetaId = projBetaData.project.id;
  });

  test.afterAll(async () => {
    if (serverProc && serverProc.pid) {
      serverProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
    }
    if (tempDataDir && fs.existsSync(tempDataDir)) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('TAB wybiera projekt, wybór i firma trwają przez Projekty → Ekonomia → Harmonogram, a X i Wszystkie czyszczą', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl);

    const bar = page.getByTestId('workspace-projects-filters-bar');
    const searchInput = bar.getByTestId('workspace-project-search-input');
    const listbox = bar.getByTestId('workspace-project-search-listbox');
    const compAlphaBtn = bar.getByTestId(`workspace-company-filter-${compAlphaId}`);
    const compAllBtn = bar.getByTestId('workspace-company-filter-all');
    const activeBadge = page.getByTestId('workspace-active-project');
    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });

    // Wybierz firmę Alfa i wpisz fragment nazwy, następnie naciśnij TAB
    await compAlphaBtn.click();
    await expect(compAlphaBtn).toHaveAttribute('aria-pressed', 'true');

    await searchInput.fill('Alfa');
    await expect(listbox).toBeVisible();
    await searchInput.press('Tab');

    await expect(listbox).toHaveCount(0);
    await expect(activeBadge).toBeVisible();
    await expect(searchInput).toHaveValue(`[${projAlphaKey}] Projekt Alfa P176`);

    // Przejście: Projekty → Ekonomia → Harmonogram zachowuje projekt i firmę
    await nav.getByRole('button', { name: 'Projekty', exact: true }).click();
    await expect(
      page.locator(`[data-testid="project-tile"][data-project-id="${projAlphaId}"]`)
    ).toBeVisible();
    await expect(
      page.locator(`[data-testid="project-tile"][data-project-id="${projBetaId}"]`)
    ).toHaveCount(0);
    await expect(compAlphaBtn).toHaveAttribute('aria-pressed', 'true');

    await nav.getByRole('button', { name: 'Ekonomia', exact: true }).click();
    await expect(page.getByTestId(`economy-project-row-${projAlphaId}`)).toBeVisible();
    await expect(page.getByTestId(`economy-project-row-${projBetaId}`)).toHaveCount(0);
    await expect(page.getByRole('tab', { name: /Firma Alfa P176/ })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    await expect(searchInput).toHaveValue(`[${projAlphaKey}] Projekt Alfa P176`);

    await nav.getByRole('button', { name: 'Harmonogram Gantta', exact: true }).click();
    await expect(activeBadge).toBeVisible();
    await expect(compAlphaBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(searchInput).toHaveValue(`[${projAlphaKey}] Projekt Alfa P176`);

    // X w polu wyszukiwania czyści tekst i wybór projektu
    await bar.getByTestId('workspace-project-search-clear').click();
    await expect(searchInput).toHaveValue('');
    await expect(activeBadge).toHaveCount(0);

    // Wybierz projekt przez TAB ponownie, następnie „Wszystkie” czyści firmę i projekt
    await searchInput.fill('Alfa');
    await expect(listbox).toBeVisible();
    await searchInput.press('Tab');
    await expect(activeBadge).toBeVisible();

    await compAllBtn.click();
    await expect(compAllBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(activeBadge).toHaveCount(0);
    await expect(searchInput).toHaveValue('');
  });
});
