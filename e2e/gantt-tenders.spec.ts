import { test, expect, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.gantt.tnd@example.pl';
const ADMIN_PASS = 'Klon#Zielony92!Krakow';
const NO_TENDERS_EMAIL = 'notnd.gantt.tnd@example.pl';
const NO_TENDERS_PASS = 'Sosna#Bursztyn84!Gdansk';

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
  throw new Error(`Izolowany serwer E2E P171 nie odpowiedział na ${baseUrl}/api/health`);
}

function addDaysIso(baseIso: string, days: number): string {
  const [y, m, d] = baseIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function extractSessionCookie(res: Response): string {
  const anyHeaders = res.headers as unknown as { getSetCookie?: () => string[] };
  const setCookies =
    typeof anyHeaders.getSetCookie === 'function'
      ? anyHeaders.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie') as string]
        : [];
  return setCookies.find((c) => /(?:__Host-zp_session|zp_session)=/.test(c))?.split(';')[0] || '';
}

async function applyThemeForPage(page: Page, theme: 'light' | 'dark'): Promise<void> {
  await page.evaluate((targetTheme) => {
    localStorage.setItem('oph_theme_mode', targetTheme);
    if (targetTheme === 'dark') {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
  }, theme);
  if (theme === 'dark') {
    await expect(page.locator('html')).toHaveClass(/dark/);
  } else {
    await expect(page.locator('html')).not.toHaveClass(/dark/);
  }
}

async function loginThroughUi(
  page: Page,
  baseUrl: string,
  email: string,
  password: string,
  theme: 'light' | 'dark' = 'light'
): Promise<void> {
  await page.goto(baseUrl);
  await applyThemeForPage(page, theme);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('button', { name: 'Zaloguj do pracowni' })).toBeVisible();
  await page.getByLabel(/Adres e-mail/i).fill(email);
  await page.getByLabel(/Hasło dostępu/i).fill(password);
  await page.getByRole('button', { name: 'Zaloguj do pracowni' }).click();
  await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
  await applyThemeForPage(page, theme);
}

test.describe.serial('P171: przetargi w harmonogramie Gantta', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let port = 0;
  let appSecret = '';
  let todayIso = '';
  let adminCookie = '';

  let biddingTenderId = '';
  let watchingTenderId = '';
  let biddingSubDate = '';
  let biddingResDate = '';
  let biddingExecDate = '';

  const startServer = async () => {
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
  };

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-gantt-tnd-'));
    port = await findFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    appSecret = crypto.randomBytes(32).toString('hex');

    const now = new Date();
    todayIso = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;
    biddingSubDate = addDaysIso(todayIso, 3);
    biddingResDate = addDaysIso(todayIso, 8);
    biddingExecDate = addDaysIso(todayIso, 18);

    await startServer();

    const setupRes = await fetch(`${baseUrl}/api/auth/setup-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Admin Gantt P171',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) {
      throw new Error(`setup-admin failed: ${setupRes.status} ${await setupRes.text()}`);
    }

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASS }),
    });
    adminCookie = extractSessionCookie(loginRes);

    // Projekt i zadanie bazowe, aby sprawdzić kolejność (Przetargi nad zadaniami)
    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Bazowy P171',
        shortName: 'P171 BAZ',
        key: 'GP171',
        startDate: addDaysIso(todayIso, -5),
        endDate: addDaysIso(todayIso, 25),
      }),
    });
    if (!projRes.ok) throw new Error(`POST /api/projects failed: ${projRes.status}`);
    const projectId = (await projRes.json()).project.id as string;

    const taskRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId,
        title: 'Zadanie referencyjne P171',
        priority: 'medium',
        startDate: addDaysIso(todayIso, 1),
        dueDate: addDaysIso(todayIso, 6),
      }),
    });
    if (!taskRes.ok) throw new Error(`POST /api/tasks failed: ${taskRes.status}`);

    // Przetarg 1: announced, Startujemy (bidding), wszystkie 3 terminy
    const createTender = async (payload: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/api/tenders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`POST /api/tenders failed: ${res.status} ${await res.text()}`);
      return (await res.json()).tender;
    };

    const t1 = await createTender({
      name: 'Przetarg Drogowy P171',
      contractingAuthority: 'Gmina Testowa P171',
      status: 'announced',
      participation: 'bidding',
      submissionDeadline: biddingSubDate,
      resolutionDate: biddingResDate,
      executionDate: biddingExecDate,
      priceBasis: 'net',
      bidders: [],
    });
    biddingTenderId = t1.id;

    // Przetarg 2: announced, Obserwujemy (watching)
    const t2 = await createTender({
      name: 'Przetarg Wodociągowy P171',
      contractingAuthority: 'Powiat Testowy P171',
      status: 'announced',
      participation: 'watching',
      submissionDeadline: addDaysIso(todayIso, 5),
      resolutionDate: addDaysIso(todayIso, 12),
      priceBasis: 'net',
      bidders: [],
    });
    watchingTenderId = t2.id;

    // Przetargi nie-trwające — nie powinny się pojawić w harmonogramie
    await createTender({
      name: 'Przetarg Rozstrzygnięty Ukryty',
      contractingAuthority: 'Gmina Archiwum',
      status: 'resolved',
      participation: 'bidding',
      resolutionDate: addDaysIso(todayIso, 2),
      priceBasis: 'net',
      bidders: [],
    });
    await createTender({
      name: 'Przetarg Unieważniony Ukryty',
      contractingAuthority: 'Gmina Archiwum',
      status: 'cancelled',
      participation: 'watching',
      resolutionDate: addDaysIso(todayIso, 2),
      priceBasis: 'net',
      bidders: [],
    });

    // Użytkownik bez uprawnienia tenders.view
    const userRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Użytkownik Bez Przetargów',
        email: NO_TENDERS_EMAIL,
        password: NO_TENDERS_PASS,
        role: 'viewer',
        permissionDenials: ['tenders.view'],
      }),
    });
    if (!userRes.ok) {
      throw new Error(`POST /api/users failed: ${userRes.status} ${await userRes.text()}`);
    }
  });

  test.afterAll(async () => {
    if (serverProc) {
      serverProc.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        serverProc!.once('exit', () => resolve());
        setTimeout(resolve, 3_000);
      });
    }
    if (tempDataDir) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('sekcja Przetargi na górze harmonogramu, kontrast AA (light i dark), pauza mrugania, reduced-motion i otwarcie szczegółów', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS, 'light');
    await page.getByRole('button', { name: /Harmonogram|Gantt/i }).first().click();

    const section = page.getByTestId('gantt-tenders-section');
    await expect(section).toBeVisible();

    // Sekcja jest na samej górze — powyżej pierwszego wiersza zadania
    const sectionBox = await section.boundingBox();
    const taskRowBox = await page.getByText('Zadanie referencyjne P171').first().boundingBox();
    expect(sectionBox).not.toBeNull();
    expect(taskRowBox).not.toBeNull();
    expect(sectionBox!.y + sectionBox!.height).toBeLessThanOrEqual(taskRowBox!.y + 4);

    // Wyłącznie 2 trwające przetargi
    const tenderRows = page.getByTestId('gantt-tender-row');
    await expect(tenderRows).toHaveCount(2);
    await expect(section).toContainText('Przetarg Drogowy P171');
    await expect(section).toContainText('Startujemy');
    await expect(section).toContainText('Przetarg Wodociągowy P171');
    await expect(section).toContainText('Obserwujemy');
    await expect(section).not.toContainText('Przetarg Rozstrzygnięty Ukryty');
    await expect(section).not.toContainText('Przetarg Unieważniony Ukryty');

    // Wszystkie 3 daty dla pierwszego przetargu
    const bidRow = section.locator(`[data-testid="gantt-tender-row"][data-tender-id="${biddingTenderId}"]`);
    await expect(bidRow).toContainText(biddingSubDate);
    await expect(bidRow).toContainText(biddingResDate);
    await expect(bidRow).toContainText(biddingExecDate);

    // Domyślnie mruganie jest włączone z okresem >= 1s (1.4s)
    const toggleBtn = page.getByTestId('toggle-tender-blink');
    await expect(toggleBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(toggleBtn).toContainText('Zatrzymaj mruganie');
    const animInfo = await bidRow.evaluate((el) => {
      const style = window.getComputedStyle(el);
      return { name: style.animationName, duration: parseFloat(style.animationDuration || '0') };
    });
    expect(animInfo.name).not.toBe('none');
    expect(animInfo.duration).toBeGreaterThanOrEqual(1);

    // Axe WCAG 2 A/AA w motywie jasnym (zatrzymaj najpierw i też przy włączonym mruganiu)
    const axeLight = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa'])
      .include('[data-testid="gantt-tenders-section"]')
      .analyze();
    expect(axeLight.violations).toEqual([]);

    // Axe WCAG 2 A/AA w motywie ciemnym
    await applyThemeForPage(page, 'dark');
    const axeDark = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa'])
      .include('[data-testid="gantt-tenders-section"]')
      .analyze();
    expect(axeDark.violations).toEqual([]);

    // Powrót do jasnego, test przycisku „Zatrzymaj mruganie” + zapamiętania po reload
    await applyThemeForPage(page, 'light');
    await toggleBtn.click();
    await expect(toggleBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(toggleBtn).toContainText('Wznów mruganie');
    const pausedAnim = await bidRow.evaluate((el) => window.getComputedStyle(el).animationName);
    expect(pausedAnim).toBe('none');

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /Harmonogram|Gantt/i }).first().click();
    await expect(page.getByTestId('toggle-tender-blink')).toHaveAttribute('aria-pressed', 'true');
    const pausedAfterReload = await page
      .locator(`[data-testid="gantt-tender-row"][data-tender-id="${biddingTenderId}"]`)
      .evaluate((el) => window.getComputedStyle(el).animationName);
    expect(pausedAfterReload).toBe('none');

    // Wznów mruganie, aby sprawdzić prefers-reduced-motion: reduce
    await page.getByTestId('toggle-tender-blink').click();
    await expect(page.getByTestId('toggle-tender-blink')).toHaveAttribute('aria-pressed', 'false');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const reducedAnim = await page
      .locator(`[data-testid="gantt-tender-row"][data-tender-id="${biddingTenderId}"]`)
      .evaluate((el) => window.getComputedStyle(el).animationName);
    expect(reducedAnim).toBe('none');
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    // Kliknięcie markera otwiera szczegóły przetargu
    await page
      .locator(`[data-testid="gantt-tender-marker"][data-tender-id="${biddingTenderId}"][data-kind="submission"]`)
      .click();
    const detailDialog = page.getByRole('dialog');
    await expect(detailDialog).toBeVisible();
    await expect(detailDialog).toContainText('Przetarg Drogowy P171');
    await expect(detailDialog).toContainText('Gmina Testowa P171');
    await expect(detailDialog.getByTestId('tender-detail-execution-date')).toContainText(
      biddingExecDate
    );
    await page.getByRole('button', { name: 'Zamknij szczegóły przetargu' }).click();

    // Zmiana statusu przetargu na resolved -> znika z harmonogramu
    const patchRes = await fetch(`${baseUrl}/api/tenders/${watchingTenderId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ status: 'resolved' }),
    });
    expect(patchRes.status).toBe(200);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /Harmonogram|Gantt/i }).first().click();
    await expect(page.getByTestId('gantt-tenders-section')).toBeVisible();
    await expect(page.getByTestId('gantt-tender-row')).toHaveCount(1);
    await expect(page.getByTestId('gantt-tenders-section')).not.toContainText(
      'Przetarg Wodociągowy P171'
    );
  });

  test('użytkownik bez uprawnienia tenders.view nie widzi sekcji Przetargi i dostaje 403', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl, NO_TENDERS_EMAIL, NO_TENDERS_PASS, 'light');
    await page.getByRole('button', { name: /Harmonogram|Gantt/i }).first().click();
    await expect(page.getByTestId('gantt-scroll-container')).toBeVisible();
    await expect(page.getByTestId('gantt-tenders-section')).toHaveCount(0);

    const status = await page.evaluate(async () => {
      const res = await fetch('/api/tenders/schedule', { credentials: 'same-origin' });
      return res.status;
    });
    expect(status).toBe(403);
  });
});
