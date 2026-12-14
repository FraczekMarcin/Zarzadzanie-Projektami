import { test, expect, Page } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p109.e2e@example.pl';
const ADMIN_PASS = 'Ramka-Projekt-2026!';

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
  throw new Error(`Serwer E2E P109 nie odpowiedział na ${baseUrl}/api/health`);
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

function addDaysInWarsaw(deltaDays: number): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Warsaw',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const y = Number(parts.find((p) => p.type === 'year')?.value || '2026');
  const m = Number(parts.find((p) => p.type === 'month')?.value || '01');
  const d = Number(parts.find((p) => p.type === 'day')?.value || '01');
  const utc = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return utc.toISOString().slice(0, 10);
}

async function loginThroughUi(page: Page, baseUrl: string): Promise<void> {
  await page.goto(baseUrl);
  await expect(page.getByRole('button', { name: 'Zaloguj do pracowni' })).toBeVisible();
  await page.getByLabel(/Adres e-mail/i).fill(ADMIN_EMAIL);
  await page.getByLabel(/Hasło dostępu/i).fill(ADMIN_PASS);
  await page.getByRole('button', { name: 'Zaloguj do pracowni' }).click();
  await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
}

test.describe.serial('P109: Ciągła czerwona ramka wyróżnionego wiersza w tabeli Projekty (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let critProjectId = '';

  const CRIT_PROJECT_NAME = 'Hala Widowiskowa — Termin Krytyczny P109';
  const SAFE_PROJECT_NAME = 'Budynek Biurowy — Termin Odległy P109';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p109-'));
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
        name: 'Administrator P109',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);
    const adminCookie = extractCookie(setupRes);

    const critRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: CRIT_PROJECT_NAME,
        status: 'active',
        priority: 'critical',
        startDate: addDaysInWarsaw(-15),
        dueDate: addDaysInWarsaw(3),
      }),
    });
    if (!critRes.ok) throw new Error(`create crit project failed: ${critRes.status}`);
    critProjectId = (await critRes.json()).project.id;

    const safeRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: SAFE_PROJECT_NAME,
        status: 'active',
        priority: 'normal',
        startDate: addDaysInWarsaw(-5),
        dueDate: addDaysInWarsaw(60),
      }),
    });
    if (!safeRes.ok) throw new Error(`create safe project failed: ${safeRes.status}`);
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
    }
    if (tempDataDir && fs.existsSync(tempDataDir)) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('wiersz z krytycznym terminem ma ciągłą czerwoną ramkę bez pionowych podziałów między kolumnami (reducedMotion i animacja, tryb jasny i ciemny)', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await loginThroughUi(page, baseUrl);
    await page.getByRole('button', { name: 'Projekty', exact: true }).click();
    await page.getByRole('button', { name: 'Lista', exact: true }).click();

    const critRow = page.locator(`tr[data-testid="project-row"][data-project-id="${critProjectId}"]`);
    await expect(critRow).toBeVisible();
    await expect(critRow).toHaveClass(/project-deadline-static-row/);

    const inspectRowShadows = async (expectedColorRgb: string) =>
      page.evaluate(
        ({ projectId, expectedRgb }) => {
          const row = document.querySelector(
            `tr[data-testid="project-row"][data-project-id="${projectId}"]`
          ) as HTMLTableRowElement | null;
          if (!row) return { found: false as const };
          const cells = Array.from(row.querySelectorAll('td'));
          const cellResults = cells.map((td, idx) => {
            const boxShadow = getComputedStyle(td).boxShadow;
            const rect = td.getBoundingClientRect();
            const parts = boxShadow
              .split(/,(?![^(]*\))/)
              .map((s) => s.trim())
              .filter(Boolean);
            const parsed = parts.map((part) => {
              const offsets = part.match(/(-?\d+(?:\.\d+)?)px\s+(-?\d+(?:\.\d+)?)px/);
              return {
                raw: part,
                isInset: /\binset\b/.test(part),
                hasExpectedColor: part.includes(expectedRgb),
                x: offsets ? Number(offsets[1]) : NaN,
                y: offsets ? Number(offsets[2]) : NaN,
              };
            });
            return {
              idx,
              boxShadow,
              parsed,
              left: rect.left,
              right: rect.right,
              tdAnimationName: getComputedStyle(td).animationName,
            };
          });
          const rowCs = getComputedStyle(row);
          return {
            found: true as const,
            rowClass: row.className,
            rowAnimationName: rowCs.animationName,
            rowAnimationDuration: rowCs.animationDuration,
            cellCount: cells.length,
            cells: cellResults,
          };
        },
        { projectId: critProjectId, expectedRgb: expectedColorRgb }
      );

    // 1. Tryb statyczny (prefers-reduced-motion: reduce), motyw jasny (#dc2626 -> rgb(220, 38, 38))
    const staticLight = await inspectRowShadows('rgb(220, 38, 38)');
    expect(staticLight.found).toBe(true);
    if (!staticLight.found) return;
    expect(staticLight.cellCount).toBeGreaterThanOrEqual(5);
    expect(staticLight.rowAnimationName).toBe('none');

    const firstLight = staticLight.cells[0];
    const lastLight = staticLight.cells[staticLight.cells.length - 1];
    const middleLight = staticLight.cells.slice(1, -1);

    expect(firstLight.parsed.some((p) => p.isInset && p.hasExpectedColor && p.x === 2 && p.y === 0)).toBe(true);
    expect(firstLight.parsed.some((p) => p.isInset && p.hasExpectedColor && p.x === 0 && p.y === 2)).toBe(true);
    expect(firstLight.parsed.some((p) => p.isInset && p.hasExpectedColor && p.x === 0 && p.y === -2)).toBe(true);
    expect(firstLight.parsed.some((p) => p.x < 0)).toBe(false);

    for (const mid of middleLight) {
      expect(mid.parsed.every((p) => p.isInset && p.hasExpectedColor && p.x === 0)).toBe(true);
      expect(mid.parsed.some((p) => p.y === 2)).toBe(true);
      expect(mid.parsed.some((p) => p.y === -2)).toBe(true);
    }

    expect(lastLight.parsed.some((p) => p.isInset && p.hasExpectedColor && p.x === -2 && p.y === 0)).toBe(true);
    expect(lastLight.parsed.some((p) => p.isInset && p.hasExpectedColor && p.x === 0 && p.y === 2)).toBe(true);
    expect(lastLight.parsed.some((p) => p.isInset && p.hasExpectedColor && p.x === 0 && p.y === -2)).toBe(true);
    expect(lastLight.parsed.some((p) => p.x > 0)).toBe(false);

    // Sprawdź ciągłość geometryczną styków sąsiednich komórek (brak przerw poziomych między td)
    for (let i = 1; i < staticLight.cells.length; i += 1) {
      const gap = Math.abs(staticLight.cells[i].left - staticLight.cells[i - 1].right);
      expect(gap).toBeLessThan(0.5);
    }

    // 2. Tryb animowany (reducedMotion: no-preference), motyw jasny: animacja tła tylko na tr, statyczne obramowanie bez przerw na td
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expect(critRow).toHaveClass(/animate-project-deadline-row/);
    const blinkLight = await inspectRowShadows('rgb(220, 38, 38)');
    expect(blinkLight.found).toBe(true);
    if (!blinkLight.found) return;
    expect(blinkLight.rowAnimationName).toContain('projectDeadlineBlink');
    expect(parseFloat(blinkLight.rowAnimationDuration)).toBeCloseTo(1.4, 1);
    for (const cell of blinkLight.cells) {
      expect(cell.tdAnimationName).toBe('none');
    }
    expect(blinkLight.cells[0].parsed.some((p) => p.isInset && p.hasExpectedColor && p.x === 2 && p.y === 0)).toBe(true);
    for (const mid of blinkLight.cells.slice(1, -1)) {
      expect(mid.parsed.every((p) => p.isInset && p.hasExpectedColor && p.x === 0)).toBe(true);
    }
    expect(
      blinkLight.cells[blinkLight.cells.length - 1].parsed.some(
        (p) => p.isInset && p.hasExpectedColor && p.x === -2 && p.y === 0
      )
    ).toBe(true);

    // 3. Motyw ciemny (#f87171 -> rgb(248, 113, 113)) w trybie statycznym (reducedMotion: reduce) i migającym
    await page.getByRole('button', { name: 'Przełącz na motyw ciemny' }).click();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(critRow).toHaveClass(/project-deadline-static-row/);

    const staticDark = await inspectRowShadows('rgb(248, 113, 113)');
    expect(staticDark.found).toBe(true);
    if (!staticDark.found) return;
    expect(staticDark.cells[0].parsed.some((p) => p.isInset && p.hasExpectedColor && p.x === 2 && p.y === 0)).toBe(true);
    for (const mid of staticDark.cells.slice(1, -1)) {
      expect(mid.parsed.every((p) => p.isInset && p.hasExpectedColor && p.x === 0)).toBe(true);
    }
    expect(
      staticDark.cells[staticDark.cells.length - 1].parsed.some(
        (p) => p.isInset && p.hasExpectedColor && p.x === -2 && p.y === 0
      )
    ).toBe(true);

    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expect(critRow).toHaveClass(/animate-project-deadline-row/);
    const blinkDark = await inspectRowShadows('rgb(248, 113, 113)');
    expect(blinkDark.found).toBe(true);
    if (!blinkDark.found) return;
    expect(blinkDark.rowAnimationName).toContain('projectDeadlineBlinkDark');
    for (const cell of blinkDark.cells) {
      expect(cell.tdAnimationName).toBe('none');
    }
    expect(blinkDark.cells[0].parsed.some((p) => p.isInset && p.hasExpectedColor && p.x === 2 && p.y === 0)).toBe(true);
    for (const mid of blinkDark.cells.slice(1, -1)) {
      expect(mid.parsed.every((p) => p.isInset && p.hasExpectedColor && p.x === 0)).toBe(true);
    }
    expect(
      blinkDark.cells[blinkDark.cells.length - 1].parsed.some(
        (p) => p.isInset && p.hasExpectedColor && p.x === -2 && p.y === 0
      )
    ).toBe(true);
  });
});
