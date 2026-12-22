import { test, expect, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.gantt.e2e@example.pl';
const ADMIN_PASS = 'Bezpieczne-Haslo-Pracowni-2026!';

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
  throw new Error(`Izolowany serwer E2E harmonogramu nie odpowiedział na ${baseUrl}/api/health`);
}

function addDaysIso(baseDate: Date, days: number): string {
  const dt = new Date(baseDate.getTime() + days * 86_400_000);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function isOpaqueCssColor(color: string): boolean {
  const trimmed = color.trim().toLowerCase();
  if (!trimmed || trimmed === 'transparent') return false;
  if (trimmed.startsWith('rgba(') || trimmed.startsWith('hsla(')) {
    const parts = trimmed.slice(trimmed.indexOf('(') + 1, -1).split(',');
    const alpha = parseFloat((parts[3] ?? '1').trim());
    return !Number.isNaN(alpha) && alpha >= 0.99;
  }
  return true;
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

test.describe.serial('P93: Harmonogram — jedno przewijanie, stały nagłówek i synchronizacja (45 zadań)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-gantt-scroll-'));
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
        name: 'Admin Harmonogram',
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
    if (!loginRes.ok) throw new Error(`login failed: ${loginRes.status}`);

    const anyHeaders = loginRes.headers as unknown as { getSetCookie?: () => string[] };
    const setCookies =
      typeof anyHeaders.getSetCookie === 'function'
        ? anyHeaders.getSetCookie()
        : loginRes.headers.get('set-cookie')
          ? [loginRes.headers.get('set-cookie') as string]
          : [];
    const cookie = setCookies.find((c) => /(?:__Host-zp_session|zp_session)=/.test(c))?.split(';')[0] || '';
    if (!cookie) throw new Error('Brak ciasteczka sesji po logowaniu admina');

    const now = new Date();
    const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Rozbudowa Kampusu Harmonogram 45',
        shortName: 'Kampus 45',
        key: 'HAR45',
        startDate: addDaysIso(todayUtc, -30),
        endDate: addDaysIso(todayUtc, 60),
      }),
    });
    if (!projRes.ok) throw new Error(`POST /api/projects failed: ${projRes.status}`);
    const projJson = (await projRes.json()) as { project: { id: string } };
    const projectId = projJson.project.id;

    // 45 zadań rozłożonych w osi czasu przed i po dzisiejszej dacie
    for (let i = 1; i <= 45; i++) {
      const offset = -20 + ((i - 1) % 35);
      const durationDays = 3 + (i % 5);
      const startDate = addDaysIso(todayUtc, offset);
      const dueDate = addDaysIso(todayUtc, offset + durationDays - 1);
      const status = i % 9 === 0 ? 'blocked' : i % 7 === 0 ? 'done' : 'in_progress';
      const priority = i % 10 === 1 ? 'critical' : i % 4 === 0 ? 'high' : 'normal';

      const taskRes = await fetch(`${baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          projectId,
          title: `Etap harmonogramu #${String(i).padStart(2, '0')}`,
          type: i % 12 === 0 ? 'milestone' : 'rysunek',
          status,
          priority,
          startDate,
          dueDate,
          durationDays,
          progress: status === 'done' ? 100 : 25,
        }),
      });
      if (!taskRes.ok) {
        throw new Error(`POST /api/tasks #${i} failed: ${taskRes.status}`);
      }
    }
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

  for (const theme of ['light', 'dark'] as const) {
    const themeLabel = theme === 'light' ? 'trybie jasnym' : 'trybie ciemnym';

    test(`jedno przewijanie, stały nagłówek, kółko myszy, klawiatura i WCAG w ${themeLabel}`, async ({ page }) => {
      test.setTimeout(90_000);
      await page.setViewportSize({ width: 1280, height: 800 });
      await loginThroughUi(page, baseUrl, theme);

      const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
      await nav.getByRole('button', { name: 'Harmonogram Gantta', exact: true }).click();
      await expect(nav.getByRole('button', { name: 'Harmonogram Gantta', exact: true })).toHaveAttribute(
        'aria-current',
        'page'
      );

      const container = page.getByTestId('gantt-scroll-container');
      await expect(container).toBeVisible();
      await expect(page.getByTestId('gantt-row')).toHaveCount(45);
      // Odczekaj na początkowe centrowanie osi czasu (60 ms)
      await page.waitForTimeout(150);

      // Brak wewnętrznego regionu przewijania osi czasu
      await expect(page.locator('[aria-label="Oś czasu harmonogramu Gantta"]')).toHaveCount(0);
      await expect(container).toHaveAttribute('role', 'region');
      await expect(container).toHaveAttribute('aria-label', 'Harmonogram Gantta');
      await expect(container).toHaveAttribute('tabindex', '0');

      const scrollGeometry = await container.evaluate((el) => {
        const cs = getComputedStyle(el);
        const nestedScrollables = Array.from(el.querySelectorAll('*')).filter((child) => {
          const childStyle = getComputedStyle(child);
          const hasScrollY =
            (childStyle.overflowY === 'auto' || childStyle.overflowY === 'scroll') &&
            child.scrollHeight > child.clientHeight + 1;
          const hasScrollX =
            (childStyle.overflowX === 'auto' || childStyle.overflowX === 'scroll') &&
            child.scrollWidth > child.clientWidth + 1;
          return hasScrollY || hasScrollX;
        });
        return {
          overflowY: cs.overflowY,
          overflowX: cs.overflowX,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          nestedScrollablesCount: nestedScrollables.length,
        };
      });

      expect(['auto', 'scroll']).toContain(scrollGeometry.overflowY);
      expect(scrollGeometry.scrollHeight).toBeGreaterThan(scrollGeometry.clientHeight + 300);
      expect(scrollGeometry.scrollWidth).toBeGreaterThan(scrollGeometry.clientWidth + 50);
      expect(scrollGeometry.clientHeight).toBeGreaterThanOrEqual(320);
      expect(scrollGeometry.nestedScrollablesCount).toBe(0);

      const listHeader = page.getByTestId('gantt-list-header');
      const timelineHeader = page.getByTestId('gantt-timeline-header');
      const firstRow = page.getByTestId('gantt-row').first();
      const firstCell = firstRow.getByTestId('gantt-task-cell');
      const firstBar = firstRow.getByTestId('gantt-timeline-cell').locator('[role="button"]').first();

      // (a) i (b) Synchronizacja pionowego przewijania (scrollTop = 600) i stały nagłówek
      await container.evaluate((el) => {
        el.scrollTop = 0;
        el.scrollLeft = 0;
      });
      await page.waitForTimeout(30);

      const containerBoxBefore = await container.boundingBox();
      const listHeaderBoxBefore = await listHeader.boundingBox();
      const timelineHeaderBoxBefore = await timelineHeader.boundingBox();
      const firstCellBoxBefore = await firstCell.boundingBox();
      const firstBarBoxBefore = await firstBar.boundingBox();
      expect(containerBoxBefore).not.toBeNull();
      expect(listHeaderBoxBefore).not.toBeNull();
      expect(timelineHeaderBoxBefore).not.toBeNull();
      expect(firstCellBoxBefore).not.toBeNull();
      expect(firstBarBoxBefore).not.toBeNull();

      await container.evaluate((el) => {
        el.scrollTop = 600;
      });
      await page.waitForTimeout(40);

      const containerBoxAfterV = await container.boundingBox();
      const listHeaderBoxAfterV = await listHeader.boundingBox();
      const timelineHeaderBoxAfterV = await timelineHeader.boundingBox();
      const firstCellBoxAfterV = await firstCell.boundingBox();
      const firstBarBoxAfterV = await firstBar.boundingBox();

      const deltaCellY = firstCellBoxBefore!.y - firstCellBoxAfterV!.y;
      const deltaBarY = firstBarBoxBefore!.y - firstBarBoxAfterV!.y;
      expect(deltaCellY).toBeGreaterThan(550);
      expect(deltaBarY).toBeGreaterThan(550);
      expect(Math.abs(deltaCellY - deltaBarY)).toBeLessThanOrEqual(1);

      // Oba nagłówki pozostają przypięte u góry kontenera
      expect(Math.abs(listHeaderBoxAfterV!.y - containerBoxAfterV!.y)).toBeLessThanOrEqual(2);
      expect(Math.abs(timelineHeaderBoxAfterV!.y - containerBoxAfterV!.y)).toBeLessThanOrEqual(2);

      // Nieprzezroczyste tło nagłówków (brak prześwitywania)
      const headerBackgrounds = await page.evaluate(() => {
        const lh = document.querySelector('[data-testid="gantt-list-header"]');
        const th = document.querySelector('[data-testid="gantt-timeline-header"]');
        return {
          listBg: lh ? getComputedStyle(lh).backgroundColor : '',
          timelineBg: th ? getComputedStyle(th).backgroundColor : '',
          listZ: lh ? Number(getComputedStyle(lh).zIndex) : 0,
        };
      });
      expect(isOpaqueCssColor(headerBackgrounds.listBg)).toBe(true);
      expect(isOpaqueCssColor(headerBackgrounds.timelineBg)).toBe(true);
      expect(headerBackgrounds.listZ).toBeGreaterThanOrEqual(40);

      // (c) Poziome przewijanie: lewa lista stoi w miejscu, nagłówek osi czasu przesuwa się w lewo
      await container.evaluate((el) => {
        el.scrollTop = 0;
        el.scrollLeft = 0;
      });
      await page.waitForTimeout(30);

      const listHeaderBeforeH = await listHeader.boundingBox();
      const firstCellBeforeH = await firstCell.boundingBox();
      const timelineHeaderBeforeH = await timelineHeader.boundingBox();

      const actualScrollLeft = await container.evaluate((el) => {
        el.scrollLeft = 400;
        return el.scrollLeft;
      });
      await page.waitForTimeout(40);

      const listHeaderAfterH = await listHeader.boundingBox();
      const firstCellAfterH = await firstCell.boundingBox();
      const timelineHeaderAfterH = await timelineHeader.boundingBox();

      expect(actualScrollLeft).toBeGreaterThan(100);
      expect(Math.abs(listHeaderAfterH!.x - listHeaderBeforeH!.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(firstCellAfterH!.x - firstCellBeforeH!.x)).toBeLessThanOrEqual(1);
      expect(
        Math.abs(timelineHeaderBeforeH!.x - timelineHeaderAfterH!.x - actualScrollLeft)
      ).toBeLessThanOrEqual(2);

      // Przycisk „Dziś” przewija oś czasu poziomo
      await container.evaluate((el) => {
        el.scrollLeft = 0;
      });
      await page.getByRole('button', { name: 'Przewiń harmonogram do dzisiejszej daty' }).click();
      await page.waitForTimeout(450);
      const scrollAfterToday = await container.evaluate((el) => el.scrollLeft);
      expect(scrollAfterToday).toBeGreaterThan(0);

      // (d) Kółko myszy nad osią czasu i nad listą zadań działa identycznie
      await container.evaluate((el) => {
        el.scrollTop = 0;
        el.scrollLeft = 0;
      });
      await page.waitForTimeout(40);

      const timelineCellArea = firstRow.getByTestId('gantt-timeline-cell');
      const timelineCellBox = await timelineCellArea.boundingBox();
      expect(timelineCellBox).not.toBeNull();
      const timelineMouseX = Math.min(
        containerBoxBefore!.x + containerBoxBefore!.width - 40,
        timelineCellBox!.x + 120
      );
      const timelineMouseY = containerBoxBefore!.y + containerBoxBefore!.height / 2;

      await page.mouse.move(timelineMouseX, timelineMouseY);
      await page.mouse.wheel(0, 280);
      await page.waitForTimeout(120);
      const scrollTopAfterTimelineWheel = await container.evaluate((el) => el.scrollTop);
      const cellYAfterTimelineWheel = (await firstCell.boundingBox())!.y;
      const barYAfterTimelineWheel = (await firstBar.boundingBox())!.y;
      expect(scrollTopAfterTimelineWheel).toBeGreaterThan(100);
      expect(Math.abs(cellYAfterTimelineWheel - barYAfterTimelineWheel)).toBeLessThanOrEqual(20);

      await container.evaluate((el) => {
        el.scrollTop = 0;
      });
      await page.waitForTimeout(40);

      const listMouseX = listHeaderBoxBefore!.x + listHeaderBoxBefore!.width / 2;
      const listMouseY = containerBoxBefore!.y + containerBoxBefore!.height / 2;
      await page.mouse.move(listMouseX, listMouseY);
      await page.mouse.wheel(0, 280);
      await page.waitForTimeout(120);
      const scrollTopAfterListWheel = await container.evaluate((el) => el.scrollTop);
      expect(scrollTopAfterListWheel).toBeGreaterThan(100);
      expect(Math.abs(scrollTopAfterTimelineWheel - scrollTopAfterListWheel)).toBeLessThanOrEqual(5);

      // Klawiatura na kontenerze harmonogramu oraz fokus pozycji listy
      await container.evaluate((el) => {
        el.scrollTop = 0;
        el.scrollLeft = 0;
      });
      await container.focus();
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('PageDown');
      await page.waitForTimeout(50);
      const scrollTopKeyboard = await container.evaluate((el) => el.scrollTop);
      expect(scrollTopKeyboard).toBeGreaterThan(150);

      await page.keyboard.press('End');
      await page.waitForTimeout(50);
      const scrollTopEnd = await container.evaluate((el) => el.scrollTop);
      expect(scrollTopEnd).toBeGreaterThan(600);

      // Fokus pierwszego zadania powinien automatycznie przewinąć je spod nagłówka
      await firstCell.focus();
      await page.waitForTimeout(100);
      const scrollTopOnFocus = await container.evaluate((el) => el.scrollTop);
      expect(scrollTopOnFocus).toBeLessThan(100);
      const cellBoxAfterFocus = await firstCell.boundingBox();
      const headerBoxFinal = await listHeader.boundingBox();
      expect(cellBoxAfterFocus!.y).toBeGreaterThanOrEqual(
        headerBoxFinal!.y + headerBoxFinal!.height - 2
      );

      // Skan WCAG (axe) dla harmonogramu z 45 zadaniami
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const axeRes = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const seriousOrCritical = axeRes.violations.filter(
        (v) => v.impact === 'serious' || v.impact === 'critical'
      );
      expect(seriousOrCritical).toEqual([]);
    });
  }

  test('P131: poziome kółko (deltaX) i Shift+kółko przewijają oś czasu poziomo w obie strony bez psuć pionowego przewijania', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    await loginThroughUi(page, baseUrl, 'light');

    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Harmonogram Gantta', exact: true }).click();
    const container = page.getByTestId('gantt-scroll-container');
    await expect(container).toBeVisible();
    await expect(page.getByTestId('gantt-row')).toHaveCount(45);
    await page.waitForTimeout(150);

    await container.evaluate((el) => {
      el.scrollLeft = 200;
      el.scrollTop = 0;
    });

    const box = await container.boundingBox();
    expect(box).not.toBeNull();
    const cx = box!.x + Math.min(box!.width - 60, 560);
    const cy = box!.y + Math.min(box!.height - 60, 260);
    await page.mouse.move(cx, cy);

    // 1. Poziome kółko (deltaX > 0) przewija w przód
    const beforeDx = await container.evaluate((el) => el.scrollLeft);
    await page.mouse.wheel(180, 0);
    await page.waitForTimeout(80);
    const afterDxForward = await container.evaluate((el) => el.scrollLeft);
    expect(afterDxForward).toBeGreaterThan(beforeDx);

    // 2. Poziome kółko (deltaX < 0) przewija w tył
    await page.mouse.wheel(-120, 0);
    await page.waitForTimeout(80);
    const afterDxBackward = await container.evaluate((el) => el.scrollLeft);
    expect(afterDxBackward).toBeLessThan(afterDxForward);

    // 3. Shift + kółko (deltaY) przewija poziomo w obie strony
    await container.evaluate((el) => {
      el.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: 220,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
    });
    const afterShiftForward = await container.evaluate((el) => el.scrollLeft);
    expect(afterShiftForward).toBeGreaterThan(afterDxBackward);

    await container.evaluate((el) => {
      el.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: -140,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
    });
    const afterShiftBackward = await container.evaluate((el) => el.scrollLeft);
    expect(afterShiftBackward).toBeLessThan(afterShiftForward);

    // 4. Synchronizacja nagłówka dat z paskami po przewijaniu poziomym
    const headerBox = await page.getByTestId('gantt-timeline-header').boundingBox();
    const listHeaderBox = await page.getByTestId('gantt-list-header').boundingBox();
    expect(headerBox).not.toBeNull();
    expect(listHeaderBox).not.toBeNull();
    expect(headerBox!.x).toBeLessThan(listHeaderBox!.x + listHeaderBox!.width - afterShiftBackward + 4);

    // 5. Zwykłe pionowe kółko nadal przewija listę pionowo bez zmiany scrollLeft
    const leftBeforeVertical = await container.evaluate((el) => el.scrollLeft);
    await page.mouse.wheel(0, 240);
    await page.waitForTimeout(100);
    const afterVertical = await container.evaluate((el) => ({
      scrollTop: el.scrollTop,
      scrollLeft: el.scrollLeft,
    }));
    expect(afterVertical.scrollTop).toBeGreaterThan(100);
    expect(Math.abs(afterVertical.scrollLeft - leftBeforeVertical)).toBeLessThanOrEqual(2);
  });

  test('P134: poziome kółko bez Shift przesuwa oś czasu nad nagłówkiem dat i nad paskami zadań (oraz wheelDeltaX fallback)', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    await loginThroughUi(page, baseUrl, 'light');

    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Harmonogram Gantta', exact: true }).click();
    const container = page.getByTestId('gantt-scroll-container');
    await expect(container).toBeVisible();
    await expect(page.getByTestId('gantt-row')).toHaveCount(45);
    await page.waitForTimeout(150);

    await container.evaluate((el) => {
      el.scrollLeft = 200;
      el.scrollTop = 0;
    });

    // 1. Nad nagłówkiem dat (gantt-timeline-header) bez Shift
    const timelineHeader = page.getByTestId('gantt-timeline-header');
    const containerBox = await container.boundingBox();
    const headerBox = await timelineHeader.boundingBox();
    expect(containerBox).not.toBeNull();
    expect(headerBox).not.toBeNull();
    const headerX = Math.max(containerBox!.x + 360, Math.min(containerBox!.x + containerBox!.width - 40, headerBox!.x + 200));
    const headerY = headerBox!.y + headerBox!.height / 2;
    await page.mouse.move(headerX, headerY);

    const beforeHeaderRight = await container.evaluate((el) => el.scrollLeft);
    await page.mouse.wheel(180, 0);
    await page.waitForTimeout(80);
    const afterHeaderRight = await container.evaluate((el) => el.scrollLeft);
    expect(afterHeaderRight).toBeGreaterThan(beforeHeaderRight);

    await page.mouse.wheel(-120, 0);
    await page.waitForTimeout(80);
    const afterHeaderLeft = await container.evaluate((el) => el.scrollLeft);
    expect(afterHeaderLeft).toBeLessThan(afterHeaderRight);

    // 2. Nad paskiem zadania (gantt-task-bar) bez Shift
    const firstBar = page.getByTestId('gantt-task-bar').first();
    await firstBar.scrollIntoViewIfNeeded();
    const barBox = await firstBar.boundingBox();
    expect(barBox).not.toBeNull();
    await page.mouse.move(barBox!.x + Math.min(barBox!.width / 2, 24), barBox!.y + barBox!.height / 2);

    const beforeBarRight = await container.evaluate((el) => el.scrollLeft);
    await page.mouse.wheel(160, 0);
    await page.waitForTimeout(80);
    const afterBarRight = await container.evaluate((el) => el.scrollLeft);
    expect(afterBarRight).toBeGreaterThan(beforeBarRight);

    await page.mouse.wheel(-100, 0);
    await page.waitForTimeout(80);
    const afterBarLeft = await container.evaluate((el) => el.scrollLeft);
    expect(afterBarLeft).toBeLessThan(afterBarRight);

    // 3. Starszy sterownik: deltaX === 0 z niezerowym wheelDeltaX (znak odwrócony)
    const beforeLegacy = await container.evaluate((el) => el.scrollLeft);
    await timelineHeader.evaluate((el) => {
      const ev = new WheelEvent('wheel', {
        deltaX: 0,
        deltaY: 0,
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(ev, 'wheelDeltaX', { value: -120 });
      el.dispatchEvent(ev);
    });
    const afterLegacy = await container.evaluate((el) => el.scrollLeft);
    expect(afterLegacy).toBeGreaterThan(beforeLegacy);
  });

  test('P144: poziome kółko bez Shift działa nad nagłówkiem, paskami, siatką i paskiem narzędzi; ramka ?debugWheel=1 jest ukryta bez parametru i działa z ?debugWheel=1', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    await loginThroughUi(page, baseUrl, 'light');

    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Harmonogram Gantta', exact: true }).click();
    const ganttRoot = page.getByTestId('gantt-root');
    const container = page.getByTestId('gantt-scroll-container');
    await expect(ganttRoot).toBeVisible();
    await expect(container).toBeVisible();
    await expect(page.getByTestId('gantt-row')).toHaveCount(45);
    await page.waitForTimeout(150);

    // Bez parametru ?debugWheel=1 ramka diagnostyczna nie może się pojawiać
    await expect(page.getByTestId('gantt-wheel-debug')).toHaveCount(0);

    await container.evaluate((el) => {
      el.scrollLeft = 200;
      el.scrollTop = 0;
    });

    // Nad paskiem narzędzi (poza scrollContainerRef, wewnątrz gantt-root)
    const rootHeader = ganttRoot.getByTestId('view-shell-header');
    const rootHeaderBox = await rootHeader.boundingBox();
    expect(rootHeaderBox).not.toBeNull();
    await page.mouse.move(rootHeaderBox!.x + rootHeaderBox!.width / 2, rootHeaderBox!.y + 20);
    const beforeToolbar = await container.evaluate((el) => el.scrollLeft);
    await page.mouse.wheel(150, 0);
    await page.waitForTimeout(80);
    expect(await container.evaluate((el) => el.scrollLeft)).toBeGreaterThan(beforeToolbar);

    // Nad nagłówkiem dat
    const timelineHeader = page.getByTestId('gantt-timeline-header');
    const containerBox = await container.boundingBox();
    const headerBox = await timelineHeader.boundingBox();
    expect(containerBox).not.toBeNull();
    expect(headerBox).not.toBeNull();
    await page.mouse.move(
      Math.max(containerBox!.x + 360, Math.min(containerBox!.x + containerBox!.width - 40, headerBox!.x + 200)),
      headerBox!.y + headerBox!.height / 2
    );
    const beforeHeader = await container.evaluate((el) => el.scrollLeft);
    await page.mouse.wheel(160, 0);
    await page.waitForTimeout(80);
    expect(await container.evaluate((el) => el.scrollLeft)).toBeGreaterThan(beforeHeader);

    // Nad paskiem zadania (gantt-task-bar)
    const firstBar = page.getByTestId('gantt-task-bar').first();
    await firstBar.scrollIntoViewIfNeeded();
    const barBox = await firstBar.boundingBox();
    expect(barBox).not.toBeNull();
    await page.mouse.move(barBox!.x + Math.min(barBox!.width / 2, 24), barBox!.y + barBox!.height / 2);
    const beforeBar = await container.evaluate((el) => el.scrollLeft);
    await page.mouse.wheel(140, 0);
    await page.waitForTimeout(80);
    expect(await container.evaluate((el) => el.scrollLeft)).toBeGreaterThan(beforeBar);

    // Nad pustą siatką (gantt-timeline-cell)
    const firstCell = page.getByTestId('gantt-timeline-cell').first();
    const cellBox = await firstCell.boundingBox();
    expect(cellBox).not.toBeNull();
    await page.mouse.move(containerBox!.x + containerBox!.width - 60, cellBox!.y + cellBox!.height / 2);
    const beforeGrid = await container.evaluate((el) => el.scrollLeft);
    await page.mouse.wheel(-140, 0);
    await page.waitForTimeout(80);
    expect(await container.evaluate((el) => el.scrollLeft)).toBeLessThan(beforeGrid);

    // Z parametrem ?debugWheel=1 ramka pojawia się i loguje zdarzenia wheel, mousedown(3/4), keydown
    await page.goto(`${baseUrl}/?debugWheel=1`);
    await nav.getByRole('button', { name: 'Harmonogram Gantta', exact: true }).click();
    const debugPanel = page.getByTestId('gantt-wheel-debug');
    await expect(debugPanel).toBeVisible();
    await expect(debugPanel.getByTestId('gantt-wheel-debug-copy')).toHaveText('Kopiuj log');

    const dbgContainer = page.getByTestId('gantt-scroll-container');
    await expect(dbgContainer).toBeVisible();
    await page.waitForTimeout(150);
    await dbgContainer.evaluate((el) => {
      el.scrollLeft = 200;
      el.scrollTop = 0;
    });

    const dbgBox = await dbgContainer.boundingBox();
    expect(dbgBox).not.toBeNull();
    await page.mouse.move(dbgBox!.x + 500, dbgBox!.y + 180);
    await page.mouse.wheel(120, 0);
    await page.waitForTimeout(80);
    await expect(debugPanel).toContainText('deltaX: 120');
    await expect(debugPanel).toContainText('handler: TAK');

    await dbgContainer.evaluate((el) => {
      el.dispatchEvent(new MouseEvent('mousedown', { button: 3, bubbles: true }));
    });
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(80);
    await expect(debugPanel).toContainText('button 3');
    await expect(debugPanel).toContainText('ArrowRight');
  });
});
