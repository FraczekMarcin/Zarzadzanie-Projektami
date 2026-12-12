import { test, expect, Page } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.hdrsearch.e2e@example.pl';
const ADMIN_PASS = 'Stal-Kamien-Cegla-2026!';
const DEV_EMAIL = 'dev.hdrsearch.e2e@example.pl';
const DEV_PASS = 'Szklo-Beton-Miedz-2026!';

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
  throw new Error(`Serwer E2E wyszukiwarki nagłówka nie odpowiedział na ${baseUrl}/api/health`);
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

test.describe.serial('Wyszukiwarka projektu w podpasku roboczym (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let omegaKey = '';
  let archiveKey = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-hdrsearch-'));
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
        name: 'Administrator Wyszukiwarki',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);
    const adminCookie = extractCookie(setupRes);
    const adminId = (await setupRes.json()).user.id as string;

    const devRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projektant Marek',
        email: DEV_EMAIL,
        role: 'developer',
        department: 'Architektura',
        password: DEV_PASS,
      }),
    });
    if (!devRes.ok) throw new Error(`create dev failed: ${devRes.status}`);
    const devId = (await devRes.json()).user.id as string;

    const compARes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Alfa Pracownia', letter: 'A', color: '#1D4ED8', isActive: true }),
    });
    const compA = (await compARes.json()).company;

    // Projekt 1: widoczny dla obu użytkowników
    const projOmegaRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        companyId: compA.id,
        name: 'Zespół Biurowy Omega',
        shortName: 'Biurowiec Omega',
        priority: 'normal',
        status: 'active',
        startDate: '2026-01-10',
        dueDate: '2026-10-30',
        ownerId: adminId,
        memberIds: [adminId, devId],
      }),
    });
    if (!projOmegaRes.ok) throw new Error(`projOmega failed: ${projOmegaRes.status}`);
    omegaKey = (await projOmegaRes.json()).project.key;

    // Projekt 2: archiwalny, widoczny dla obu
    const projArchRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        companyId: compA.id,
        name: 'Archiwalny Pawilon Wschodni',
        priority: 'low',
        status: 'completed',
        isArchived: true,
        ownerId: adminId,
        memberIds: [adminId, devId],
      }),
    });
    if (!projArchRes.ok) throw new Error(`projArch failed: ${projArchRes.status}`);
    archiveKey = (await projArchRes.json()).project.key;

    // Projekt 3: tylko dla administratora (brak dostępu dla developer)
    const projSecretRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        companyId: compA.id,
        name: 'Tajny Kompleks Omega',
        priority: 'high',
        status: 'active',
        ownerId: adminId,
        memberIds: [adminId],
      }),
    });
    if (!projSecretRes.ok) throw new Error(`projSecret failed: ${projSecretRes.status}`);

    // Projekty 4..13 do weryfikacji limitu 8 wyników
    for (let i = 1; i <= 10; i += 1) {
      const batchRes = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          companyId: compA.id,
          name: `Seria Limitowa ${i}`,
          priority: 'normal',
          status: 'active',
          ownerId: adminId,
          memberIds: [adminId, devId],
        }),
      });
      if (!batchRes.ok) throw new Error(`batch project ${i} failed: ${batchRes.status}`);
    }
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
    }
    if (tempDataDir && fs.existsSync(tempDataDir)) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('wpisanie fragmentu nazwy z dowolnej zakładki i wybór Enterem otwiera szczegóły projektu', async ({ page }) => {
    test.setTimeout(90_000);
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS);

    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Terminarz', exact: true }).click();
    await expect(nav.getByRole('button', { name: 'Terminarz', exact: true })).toHaveAttribute('aria-current', 'page');

    const header = page.locator('header');
    const workspaceToolbar = page.getByTestId('workspace-toolbar');
    await expect(header.getByRole('combobox', { name: 'Szukaj projektu' })).toHaveCount(0);
    await expect(header.getByRole('button', { name: 'Szukaj projektu' })).toHaveCount(0);

    const combobox = workspaceToolbar.getByRole('combobox', { name: 'Szukaj projektu' });
    const listbox = workspaceToolbar.getByRole('listbox', { name: 'Wyniki wyszukiwania projektów' });
    await expect(combobox).toBeVisible();

    // Wyszukiwarka leży w podpasku bezpośrednio po liście rozwijanej #workspace-project-select
    const selectBox = await workspaceToolbar.locator('#workspace-project-select').boundingBox();
    const searchBox = await combobox.boundingBox();
    expect(selectBox).not.toBeNull();
    expect(searchBox).not.toBeNull();
    expect(searchBox!.x).toBeGreaterThanOrEqual(selectBox!.x + selectBox!.width - 1);

    // Skrót klawiaturowy "/" ustawia fokus w polu wyszukiwania
    await page.keyboard.press('/');
    await expect(combobox).toBeFocused();

    // Wpisanie fragmentu nazwy i wybór Enterem otwiera szczegóły właściwego projektu
    await combobox.fill('Biurowy Omega');
    await expect(combobox).toHaveAttribute('aria-expanded', 'true');
    await expect(listbox).toBeVisible();
    const listboxBox = await listbox.boundingBox();
    expect(listboxBox).not.toBeNull();
    expect(listboxBox!.y).toBeGreaterThanOrEqual(searchBox!.y + searchBox!.height - 1);
    expect(listboxBox!.height).toBeGreaterThan(20);

    const omegaOption = listbox.getByRole('option').filter({ hasText: omegaKey });
    await expect(omegaOption).toBeVisible();
    await expect(omegaOption).toContainText('Biurowiec Omega');
    await expect(omegaOption).toHaveAttribute('aria-selected', 'true');

    await combobox.press('Enter');

    const detailDialog = page.getByRole('dialog');
    await expect(detailDialog).toBeVisible();
    await expect(detailDialog.getByRole('heading', { name: 'Biurowiec Omega' })).toBeVisible();
    await expect(detailDialog).toContainText('Zespół Biurowy Omega');
    await detailDialog.getByRole('button', { name: 'Zamknij szczegóły projektu' }).click();
    await expect(detailDialog).toHaveCount(0);

    // Projekt zarchiwizowany ma plakietkę "Archiwum", a strzałki i Esc działają poprawnie
    await combobox.click();
    await combobox.fill('Pawilon');
    await expect(listbox).toBeVisible();
    const archOption = listbox.getByRole('option').filter({ hasText: archiveKey });
    await expect(archOption).toBeVisible();
    await expect(archOption.getByText('Archiwum', { exact: true })).toBeVisible();

    // Esc zamyka listę i czyści pole
    await combobox.press('Escape');
    await expect(combobox).toHaveAttribute('aria-expanded', 'false');
    await expect(combobox).toHaveValue('');
    await expect(listbox).toBeHidden();

    // Limit max 8 wyników
    await combobox.fill('Seria Limitowa');
    await expect(listbox).toBeVisible();
    await expect(listbox.getByRole('option')).toHaveCount(8);

    // Nawigacja strzałkami dół/góra zmienia aria-activedescendant i pozwala wybrać drugą pozycję
    const firstActivedescendant = await combobox.getAttribute('aria-activedescendant');
    await combobox.press('ArrowDown');
    const secondActivedescendant = await combobox.getAttribute('aria-activedescendant');
    expect(secondActivedescendant).toBeTruthy();
    expect(secondActivedescendant).not.toBe(firstActivedescendant);
    await combobox.press('ArrowUp');
    expect(await combobox.getAttribute('aria-activedescendant')).toBe(firstActivedescendant);

    // Kliknięcie poza polem zamyka listę
    await page.locator('main').click({ position: { x: 20, y: 20 } });
    await expect(listbox).toBeHidden();
    await expect(combobox).toHaveAttribute('aria-expanded', 'false');

    // Brak wyników pokazuje role="status"
    await combobox.click();
    await combobox.fill('NieIstniejacyProjektXYZ');
    const emptyStatus = workspaceToolbar.locator('[role="status"]').filter({
      hasText: 'Brak projektów pasujących do wyszukiwania',
    });
    await expect(emptyStatus).toBeVisible();
    await combobox.press('Escape');
    await expect(combobox).toHaveValue('');
  });

  test('przestrzega uprawnień użytkownika i zwija się do przycisku na ekranie poniżej sm', async ({ page }) => {
    test.setTimeout(90_000);
    await loginThroughUi(page, baseUrl, DEV_EMAIL, DEV_PASS);

    const header = page.locator('header');
    const workspaceToolbar = page.getByTestId('workspace-toolbar');
    await expect(header.getByRole('combobox', { name: 'Szukaj projektu' })).toHaveCount(0);

    const combobox = workspaceToolbar.getByRole('combobox', { name: 'Szukaj projektu' });
    const listbox = workspaceToolbar.getByRole('listbox', { name: 'Wyniki wyszukiwania projektów' });

    // Developer widzi jedynie projekty do których ma dostęp (nie widzi Tajny Kompleks Omega)
    await combobox.fill('Omega');
    await expect(listbox).toBeVisible();
    await expect(listbox.getByRole('option')).toHaveCount(1);
    await expect(listbox.getByRole('option').first()).toContainText(omegaKey);
    await combobox.press('Escape');

    // Na wąskim ekranie (720px) podpasek zawija się bez nakładania wyszukiwarki na inne elementy
    await page.setViewportSize({ width: 720, height: 800 });
    const selectBoxNarrow = await workspaceToolbar.locator('#workspace-project-select').boundingBox();
    const searchBoxNarrow = await combobox.boundingBox();
    expect(selectBoxNarrow).not.toBeNull();
    expect(searchBoxNarrow).not.toBeNull();
    const overlapsSelect =
      searchBoxNarrow!.x < selectBoxNarrow!.x + selectBoxNarrow!.width - 1 &&
      searchBoxNarrow!.x + searchBoxNarrow!.width > selectBoxNarrow!.x + 1 &&
      searchBoxNarrow!.y < selectBoxNarrow!.y + selectBoxNarrow!.height - 1 &&
      searchBoxNarrow!.y + searchBoxNarrow!.height > selectBoxNarrow!.y + 1;
    expect(overlapsSelect).toBe(false);

    // Na ekranie poniżej sm (< 640px) zwija się do przycisku z ikoną i rozwija po kliknięciu
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(header.getByRole('button', { name: 'Szukaj projektu' })).toHaveCount(0);
    const mobileButton = workspaceToolbar.getByRole('button', { name: 'Szukaj projektu' });
    await expect(mobileButton).toBeVisible();
    await expect(combobox).toBeHidden();

    await mobileButton.click();
    await expect(combobox).toBeVisible();
    await expect(combobox).toBeFocused();

    await combobox.fill('Biurowy Omega');
    await expect(listbox).toBeVisible();
    await combobox.press('Enter');

    const detailDialog = page.getByRole('dialog');
    await expect(detailDialog).toBeVisible();
    await expect(detailDialog.getByRole('heading', { name: 'Biurowiec Omega' })).toBeVisible();
    await expect(detailDialog).toContainText('Zespół Biurowy Omega');
  });
});
