import { test, expect, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.gantt.drag@example.pl';
const ADMIN_PASS = 'Bezpieczne-Haslo-Admin-2026!';
const VIEWER_EMAIL = 'viewer.gantt.drag@example.pl';
const VIEWER_PASS = 'Bezpieczne-Haslo-Viewer-2026!';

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
  throw new Error(`Izolowany serwer E2E Gantt Drag nie odpowiedział na ${baseUrl}/api/health`);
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
  theme: 'light' | 'dark'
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

test.describe.serial('P130: Gantt — przeciąganie pasków i okno potwierdzenia zmiany terminów', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let todayIso = '';

  let parentId = '';
  let subtaskId = '';
  let successorId = '';
  let doneTaskId = '';
  let cancelledTaskId = '';

  let parentStart = '';
  let parentDue = '';
  let subtaskStart = '';
  let subtaskDue = '';
  let successorStart = '';
  let successorDue = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-gantt-drag-'));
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
        name: 'Admin Gantt Drag',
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
    if (!adminCookie) throw new Error('Brak ciasteczka admina');

    // Utwórz użytkownika viewer
    const viewerRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Obserwator Gantt',
        email: VIEWER_EMAIL,
        role: 'viewer',
        password: VIEWER_PASS,
      }),
    });
    if (!viewerRes.ok) throw new Error(`POST /api/users viewer failed: ${viewerRes.status}`);

    // Utwórz projekt
    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Gantt Drag P130',
        shortName: 'Gantt P130',
        key: 'GD130',
        startDate: addDaysIso(todayIso, -20),
        endDate: addDaysIso(todayIso, 40),
      }),
    });
    if (!projRes.ok) throw new Error(`POST /api/projects failed: ${projRes.status}`);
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

    parentStart = addDaysIso(todayIso, -2);
    parentDue = addDaysIso(todayIso, 3);
    subtaskStart = addDaysIso(todayIso, -1);
    subtaskDue = addDaysIso(todayIso, 2);

    const parent = await createTask({
      title: 'Etap główny P130',
      startDate: parentStart,
      dueDate: parentDue,
      durationDays: 6,
      status: 'in_progress',
      progress: 0,
    });
    parentId = parent.id;

    const subtask = await createTask({
      title: 'Podzadanie aktywne P130',
      parentId: parent.id,
      startDate: subtaskStart,
      dueDate: subtaskDue,
      durationDays: 4,
      status: 'in_progress',
      progress: 0,
    });
    subtaskId = subtask.id;

    const succ = await createTask({
      title: 'Następnik zablokowany P130',
      blockingTaskIds: [parent.id],
      startDate: addDaysIso(parentDue, 0),
      dueDate: addDaysIso(parentDue, 3),
      durationDays: 4,
      status: 'blocked',
      progress: 0,
    });
    successorId = succ.id;
    successorStart = succ.startDate;
    successorDue = succ.dueDate;

    const doneTask = await createTask({
      title: 'Zadanie ukończone P130',
      startDate: addDaysIso(todayIso, -4),
      dueDate: addDaysIso(todayIso, -1),
      durationDays: 4,
      status: 'done',
      progress: 100,
    });
    doneTaskId = doneTask.id;

    const toCancel = await createTask({
      title: 'Zadanie anulowane P130',
      startDate: addDaysIso(todayIso, 0),
      dueDate: addDaysIso(todayIso, 3),
      durationDays: 4,
      status: 'in_progress',
      progress: 0,
    });
    cancelledTaskId = toCancel.id;

    const cancelRes = await fetch(`${baseUrl}/api/tasks/${cancelledTaskId}/cancel`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': String(toCancel.revision ?? 1),
      },
      body: JSON.stringify({ reason: 'Test anulowanego paska', expectedRevision: toCancel.revision ?? 1 }),
    });
    if (!cancelRes.ok) throw new Error(`cancel task failed: ${cancelRes.status}`);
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

  test('trzy tryby przeciągania (lewa, prawa, środek), podgląd na żywo, Esc, Grupa B, walidacja, zapis i axe', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS, 'light');

    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Harmonogram Gantta', exact: true }).click();
    await expect(page.getByTestId('gantt-scroll-container')).toBeVisible();
    await page.waitForTimeout(200);

    // Pokaż anulowane zadania, aby sprawdzić brak uchwytów
    const showCancelledToggle = page.getByTestId('toggle-show-cancelled-tasks');
    if (!(await showCancelledToggle.isChecked())) {
      await showCancelledToggle.check();
    }

    const parentBarWrap = page.getByTestId(`gantt-bar-${parentId}`);
    const parentBar = parentBarWrap.getByTestId('gantt-task-bar');
    const leftHandle = page.getByTestId(`gantt-handle-left-${parentId}`);
    const rightHandle = page.getByTestId(`gantt-handle-right-${parentId}`);
    const subtaskBar = page.getByTestId(`gantt-bar-${subtaskId}`).getByTestId('gantt-task-bar');
    const successorBar = page.getByTestId(`gantt-bar-${successorId}`).getByTestId('gantt-task-bar');

    await parentBar.scrollIntoViewIfNeeded();
    await expect(parentBarWrap).toBeVisible();
    await expect(leftHandle).toBeAttached();
    await expect(rightHandle).toBeAttached();

    // Zadania ukończone i anulowane nie mają uchwytów ani dragowania
    await expect(page.getByTestId(`gantt-handle-left-${doneTaskId}`)).toHaveCount(0);
    await expect(page.getByTestId(`gantt-handle-right-${doneTaskId}`)).toHaveCount(0);
    await expect(page.getByTestId(`gantt-bar-${doneTaskId}`).getByTestId('gantt-task-bar')).toHaveAttribute(
      'data-draggable',
      'false'
    );
    await expect(page.getByTestId(`gantt-handle-left-${cancelledTaskId}`)).toHaveCount(0);
    await expect(page.getByTestId(`gantt-handle-right-${cancelledTaskId}`)).toHaveCount(0);
    await expect(
      page.getByTestId(`gantt-bar-${cancelledTaskId}`).getByTestId('gantt-task-bar')
    ).toHaveAttribute('data-draggable', 'false');

    // Przeliczenie aktualnej szerokości jednego dnia w pikselach z nagłówka osi czasu
    const dayWidthPx = await page.getByTestId('gantt-timeline-header').evaluate((el) => {
      const daysRow = el.children[1] as HTMLElement | undefined;
      const count = daysRow ? daysRow.children.length : 0;
      const rect = el.getBoundingClientRect();
      return count > 0 && rect.width > 0 ? rect.width / count : 38;
    });

    // 1. Przeciągnięcie lewej krawędzi (resize-start) w lewo o 2 dni + anulowanie przez Esc podczas przeciągania
    const leftBoxEsc = (await leftHandle.boundingBox())!;
    await page.mouse.move(leftBoxEsc.x + leftBoxEsc.width / 2, leftBoxEsc.y + leftBoxEsc.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      leftBoxEsc.x + leftBoxEsc.width / 2 - dayWidthPx * 2,
      leftBoxEsc.y + leftBoxEsc.height / 2,
      { steps: 6 }
    );
    await expect(page.getByTestId('gantt-drag-tooltip')).toBeVisible();
    await expect(parentBar).toHaveAttribute('data-start-date', addDaysIso(parentStart, -2));
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await expect(page.getByTestId('gantt-reschedule-dialog')).toHaveCount(0);
    await expect(parentBar).toHaveAttribute('data-start-date', parentStart);

    // 2. Zmiana 0 dni (mały ruch < 0.5 dnia) nie otwiera okna
    const centerSmallBox = (await parentBar.boundingBox())!;
    await page.mouse.move(centerSmallBox.x + centerSmallBox.width / 2, centerSmallBox.y + centerSmallBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      centerSmallBox.x + centerSmallBox.width / 2 + 8,
      centerSmallBox.y + centerSmallBox.height / 2,
      { steps: 3 }
    );
    await page.mouse.up();
    await expect(page.getByTestId('gantt-reschedule-dialog')).toHaveCount(0);

    // 3. Tryb A: lewa krawędź o -1 dzień -> okno -> Zamknij (czerwony przycisk przywraca pasek)
    const leftBox = (await leftHandle.boundingBox())!;
    await page.mouse.move(leftBox.x + leftBox.width / 2, leftBox.y + leftBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      leftBox.x + leftBox.width / 2 - dayWidthPx,
      leftBox.y + leftBox.height / 2,
      { steps: 6 }
    );
    await page.mouse.up();
    const dialog = page.getByTestId('gantt-reschedule-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('#gantt-reschedule-start')).toHaveValue(addDaysIso(parentStart, -1));
    await expect(dialog.locator('#gantt-reschedule-due')).toHaveValue(parentDue);
    await page.getByTestId('gantt-reschedule-close').click();
    await expect(dialog).toHaveCount(0);
    await expect(parentBar).toHaveAttribute('data-start-date', parentStart);

    // 4. Tryb B: prawa krawędź o +2 dni -> Grupa B nie zamyka się po kliknięciu w tło,
    //    edycja dat w oknie aktualizuje podgląd i walidację, skan axe w trybie jasnym i ciemnym
    const rightBox = (await rightHandle.boundingBox())!;
    await page.mouse.move(rightBox.x + rightBox.width / 2, rightBox.y + rightBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      rightBox.x + rightBox.width / 2 + dayWidthPx * 2,
      rightBox.y + rightBox.height / 2,
      { steps: 6 }
    );
    await expect(page.getByTestId('gantt-drag-tooltip')).toBeVisible();
    await expect(parentBar).toHaveAttribute('data-due-date', addDaysIso(parentDue, 2));
    await expect(successorBar).toHaveAttribute('data-start-date', addDaysIso(successorStart, 2));
    await page.mouse.up();

    await expect(dialog).toBeVisible();
    // Kliknięcie w tło (lewy górny róg overlayu) nie zamyka okna Grupy B
    await page.mouse.click(10, 10);
    await expect(dialog).toBeVisible();

    // Walidacja: start > due
    await dialog.locator('#gantt-reschedule-start').fill(addDaysIso(parentDue, 10));
    await expect(dialog.locator('[role="alert"]')).toBeVisible();
    await expect(page.getByTestId('gantt-reschedule-accept')).toBeDisabled();

    // Przywróć poprawne daty
    await dialog.locator('#gantt-reschedule-start').fill(parentStart);
    await expect(page.getByTestId('gantt-reschedule-accept')).toBeEnabled();

    // Skan axe w trybie jasnym (z otwartym oknem)
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const axeLight = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
    expect(axeLight.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

    // Skan axe w trybie ciemnym (z otwartym oknem)
    await applyThemeForPage(page, 'dark');
    const axeDark = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
    expect(axeDark.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);
    await applyThemeForPage(page, 'light');
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    // Esc zamyka okno (= Zamknij) i przywraca paski
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(parentBar).toHaveAttribute('data-due-date', parentDue);

    // 5. Tryb C: przesunięcie środka paska o +2 dni -> podgląd podzadania i następnika -> Zaakceptuj -> zapis i trwałość
    const moveBox = (await parentBar.boundingBox())!;
    await page.mouse.move(moveBox.x + moveBox.width / 2, moveBox.y + moveBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      moveBox.x + moveBox.width / 2 + dayWidthPx * 2,
      moveBox.y + moveBox.height / 2,
      { steps: 8 }
    );
    await expect(page.getByTestId('gantt-drag-tooltip')).toBeVisible();
    await expect(parentBar).toHaveAttribute('data-start-date', addDaysIso(parentStart, 2));
    await expect(parentBar).toHaveAttribute('data-due-date', addDaysIso(parentDue, 2));
    await expect(subtaskBar).toHaveAttribute('data-start-date', addDaysIso(subtaskStart, 2));
    await expect(successorBar).toHaveAttribute('data-start-date', addDaysIso(successorStart, 2));
    await page.mouse.up();

    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId(`gantt-reschedule-affected-${subtaskId}`)).toBeVisible();
    await expect(dialog.getByTestId(`gantt-reschedule-affected-${successorId}`)).toBeVisible();

    const rescheduleRespPromise = page.waitForResponse(
      (res) => res.url().includes(`/api/tasks/${parentId}/reschedule`) && res.request().method() === 'POST'
    );
    await page.getByTestId('gantt-reschedule-accept').click();
    const rescheduleResp = await rescheduleRespPromise;
    expect(rescheduleResp.status()).toBe(200);
    await expect(dialog).toHaveCount(0);

    await expect(parentBar).toHaveAttribute('data-start-date', addDaysIso(parentStart, 2));
    await expect(parentBar).toHaveAttribute('data-due-date', addDaysIso(parentDue, 2));
    await expect(subtaskBar).toHaveAttribute('data-start-date', addDaysIso(subtaskStart, 2));
    await expect(subtaskBar).toHaveAttribute('data-due-date', addDaysIso(subtaskDue, 2));
    await expect(successorBar).toHaveAttribute('data-start-date', addDaysIso(successorStart, 2));
    await expect(successorBar).toHaveAttribute('data-due-date', addDaysIso(successorDue, 2));

    // Odświeżenie strony potwierdza trwały zapis na serwerze
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('navigation', { name: 'Główna nawigacja' }).getByRole('button', { name: 'Harmonogram Gantta', exact: true }).click();
    await expect(page.getByTestId(`gantt-bar-${parentId}`).getByTestId('gantt-task-bar')).toHaveAttribute(
      'data-start-date',
      addDaysIso(parentStart, 2)
    );
    await expect(page.getByTestId(`gantt-bar-${subtaskId}`).getByTestId('gantt-task-bar')).toHaveAttribute(
      'data-start-date',
      addDaysIso(subtaskStart, 2)
    );
    await expect(page.getByTestId(`gantt-bar-${successorId}`).getByTestId('gantt-task-bar')).toHaveAttribute(
      'data-start-date',
      addDaysIso(successorStart, 2)
    );
  });

  test('użytkownik viewer nie ma uchwytów ani możliwości przeciągania pasków', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await loginThroughUi(page, baseUrl, VIEWER_EMAIL, VIEWER_PASS, 'light');

    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Harmonogram Gantta', exact: true }).click();
    await expect(page.getByTestId('gantt-scroll-container')).toBeVisible();

    const parentBar = page.getByTestId(`gantt-bar-${parentId}`).getByTestId('gantt-task-bar');
    await expect(parentBar).toBeVisible();
    await expect(parentBar).toHaveAttribute('data-draggable', 'false');
    await expect(page.getByTestId(`gantt-handle-left-${parentId}`)).toHaveCount(0);
    await expect(page.getByTestId(`gantt-handle-right-${parentId}`)).toHaveCount(0);
  });
});
