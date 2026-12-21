import { test, expect, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.gantt.locks@example.pl';
const ADMIN_PASS = 'Bezpieczne-Haslo-Admin-2026!';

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
  throw new Error(`Izolowany serwer E2E Gantt Locks nie odpowiedział na ${baseUrl}/api/health`);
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

async function loginThroughUi(page: Page, baseUrl: string, theme: 'light' | 'dark'): Promise<void> {
  await page.goto(baseUrl);
  await applyThemeForPage(page, theme);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('button', { name: 'Zaloguj do pracowni' })).toBeVisible();
  await page.getByLabel(/Adres e-mail/i).fill(ADMIN_EMAIL);
  await page.getByLabel(/Hasło dostępu/i).fill(ADMIN_PASS);
  await page.getByRole('button', { name: 'Zaloguj do pracowni' }).click();
  await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
  await applyThemeForPage(page, theme);
}

test.describe.serial('P142: Gantt — nieruchome zadania zakończone i rozpoczęte z terminem urzędowym', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let todayIso = '';

  let rootId = '';
  let doneSubId = '';
  let officialStartedId = '';
  let rootStart = '';
  let rootDue = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-gantt-locks-'));
    const port = await findFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    const appSecret = crypto.randomBytes(32).toString('hex');

    const now = new Date();
    todayIso = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;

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
        name: 'Admin Gantt Locks',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASS }),
    });
    const adminCookie = extractSessionCookie(loginRes);

    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Blokady P142',
        shortName: 'Locks P142',
        key: 'GL142',
        startDate: addDaysIso(todayIso, -20),
        endDate: addDaysIso(todayIso, 40),
      }),
    });
    const projectId = (await projRes.json()).project.id as string;

    const createTask = async (payload: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ projectId, ...payload }),
      });
      if (!res.ok) throw new Error(`POST /api/tasks failed: ${res.status} ${await res.text()}`);
      return (await res.json()).task;
    };

    rootStart = addDaysIso(todayIso, -2);
    rootDue = addDaysIso(todayIso, 2);

    const root = await createTask({
      title: 'Etap bazowy P142',
      startDate: rootStart,
      dueDate: rootDue,
      durationDays: 5,
      status: 'in_progress',
      progress: 0,
    });
    rootId = root.id;

    const doneSub = await createTask({
      title: 'Podzadanie ukończone P142',
      parentId: root.id,
      startDate: addDaysIso(todayIso, -2),
      dueDate: addDaysIso(todayIso, 0),
      durationDays: 3,
      status: 'done',
      progress: 100,
    });
    doneSubId = doneSub.id;

    const offTask = await createTask({
      title: 'Wniosek urzędowy rozpoczęty P142',
      blockingTaskIds: [root.id],
      startDate: rootDue,
      dueDate: addDaysIso(rootDue, 5),
      durationDays: 6,
      status: 'in_progress',
      progress: 25,
      isOfficialDeadline: true,
    });
    officialStartedId = offTask.id;

    // Upewnij się w pliku stanu, że zadanie ma status in_progress i progress 25 (nie blocked)
    const statePath = path.join(tempDataDir, 'app_state.json');
    const rawState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const diskOff = rawState.tasks.find((t: any) => t.id === officialStartedId);
    diskOff.status = 'in_progress';
    diskOff.progress = 25;
    diskOff.startDate = rootDue;
    diskOff.dueDate = addDaysIso(rootDue, 5);
    fs.writeFileSync(statePath, JSON.stringify(rawState, null, 2), 'utf8');

    // Restartuj serwer, aby wczytał zmodyfikowany app_state.json
    serverProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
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
  });

  test.afterAll(async () => {
    if (serverProc && serverProc.exitCode === null) {
      serverProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
    }
    if (tempDataDir && fs.existsSync(tempDataDir)) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('zablokowanych pasków nie da się przeciągać, modal pokazuje „Nie zostaną przesunięte” i ostrzeżenie oraz przechodzi axe AA', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    await loginThroughUi(page, baseUrl, 'light');

    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Harmonogram Gantta', exact: true }).click();
    await expect(page.getByTestId('gantt-scroll-container')).toBeVisible();

    const doneBar = page.getByTestId(`gantt-bar-${doneSubId}`).getByTestId('gantt-task-bar');
    const offBar = page.getByTestId(`gantt-bar-${officialStartedId}`).getByTestId('gantt-task-bar');
    const rootBar = page.getByTestId(`gantt-bar-${rootId}`).getByTestId('gantt-task-bar');

    await expect(doneBar).toHaveAttribute('data-draggable', 'false');
    await expect(doneBar).toHaveAttribute('aria-disabled', 'true');
    await expect(doneBar).toHaveAttribute('data-locked', 'zakonczone');
    await expect(doneBar).toHaveAttribute('title', 'Zakończone – nie można przesunąć');
    await expect(page.getByTestId(`gantt-handle-left-${doneSubId}`)).toHaveCount(0);
    await expect(page.getByTestId(`gantt-handle-right-${doneSubId}`)).toHaveCount(0);

    await expect(offBar).toHaveAttribute('data-draggable', 'false');
    await expect(offBar).toHaveAttribute('aria-disabled', 'true');
    await expect(offBar).toHaveAttribute('data-locked', 'termin_urzedowy_rozpoczete');
    await expect(offBar).toHaveAttribute('title', 'Termin urzędowy (rozpoczęte) – nie można przesunąć');
    await expect(page.getByTestId(`gantt-handle-left-${officialStartedId}`)).toHaveCount(0);
    await expect(page.getByTestId(`gantt-handle-right-${officialStartedId}`)).toHaveCount(0);

    const dayWidthPx = await page.getByTestId('gantt-timeline-header').evaluate((el) => {
      const daysRow = el.children[1] as HTMLElement | undefined;
      const count = daysRow ? daysRow.children.length : 0;
      const rect = el.getBoundingClientRect();
      return count > 0 && rect.width > 0 ? rect.width / count : 38;
    });

    // Próba przeciągnięcia korzenia o +3 dni w prawo
    await rootBar.scrollIntoViewIfNeeded();
    const rootBox = (await rootBar.boundingBox())!;
    await page.mouse.move(rootBox.x + rootBox.width / 2, rootBox.y + rootBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      rootBox.x + rootBox.width / 2 + dayWidthPx * 3,
      rootBox.y + rootBox.height / 2,
      { steps: 8 }
    );
    // Zablokowane paski nie ruszają się na podglądzie na żywo
    await expect(rootBar).toHaveAttribute('data-start-date', addDaysIso(rootStart, 3));
    await expect(doneBar).toHaveAttribute('data-start-date', addDaysIso(todayIso, -2));
    await expect(offBar).toHaveAttribute('data-start-date', rootDue);
    await page.mouse.up();

    const dialog = page.getByTestId('gantt-reschedule-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('gantt-reschedule-skipped-section')).toBeVisible();
    await expect(dialog.getByText('Nie zostaną przesunięte')).toBeVisible();
    await expect(dialog.getByTestId(`gantt-reschedule-skipped-${doneSubId}`)).toContainText('Zakończone');
    await expect(dialog.getByTestId(`gantt-reschedule-skipped-${officialStartedId}`)).toContainText(
      'Termin urzędowy (rozpoczęte)'
    );
    await expect(dialog.getByTestId('gantt-reschedule-warnings')).toContainText('Konflikt z zależnością:');
    await expect(dialog.getByTestId('gantt-reschedule-accept')).toBeEnabled();

    await page.emulateMedia({ reducedMotion: 'reduce' });
    const axeLight = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
    expect(axeLight.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

    await applyThemeForPage(page, 'dark');
    const axeDark = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
    expect(axeDark.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);
    await applyThemeForPage(page, 'light');
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    await dialog.getByTestId('gantt-reschedule-close').click();
    await expect(dialog).toHaveCount(0);
  });
});
