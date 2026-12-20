import { test, expect, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.security.log@example.pl';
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
  throw new Error(`Izolowany serwer E2E dziennika bezpieczeństwa nie odpowiedział na ${baseUrl}/api/health`);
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

test.describe.serial('P132: Dziennik bezpieczeństwa — szerokości kolumn bez ucięć (1280 px i 1024 px)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-security-log-'));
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
        name: 'Administrator Bezpieczeństwa',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);

    // Wywołaj nieudane logowanie, aby w dzienniku pojawił się długi opis błędu
    await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'bardzo.dlugi.adres.uzytkownika.testowego@pracownia-architektoniczna.example.pl',
        password: 'Niepoprawne-Haslo-Test-123!',
      }),
    });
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

  for (const width of [1280, 1024] as const) {
    test(`tabela mieści się w całości bez ucięć (scrollWidth <= clientWidth) na szerokości ${width} px i przechodzi axe`, async ({
      page,
    }) => {
      test.setTimeout(60_000);
      await page.setViewportSize({ width, height: 800 });
      await loginThroughUi(page, baseUrl, 'light');

      // Wstrzyknij długą etykietę zdarzenia i długie szczegóły, aby przetestować zawijanie
      await page.route('**/api/security/events*', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            events: [
              {
                ts: '2026-12-20T09:15:42.000Z',
                type: 'weekly_summary_sent',
                email: 'bardzo.dlugi.adres.kierownika.projektu@pracownia-architektoniczna.example.pl',
                ip: '2001:0db8:85a3:0000:0000:8a2e:0370:7334',
                userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
                details: {
                  recipients: 'jan.kowalski@example.pl, anna.nowak@example.pl, piotr.zielinski@example.pl',
                  note: 'DlugiCiagZnakowBezSpacji_1234567890_ABCDEFGHIJKLMN_OPQRSTUVWXYZ_9876543210',
                },
              },
              {
                ts: '2026-12-20T09:14:10.000Z',
                type: 'login_failure',
                email: ADMIN_EMAIL,
                ip: '192.168.100.245',
                details: { reason: 'invalid_password' },
              },
            ],
          }),
        });
      });

      await page.getByRole('button', { name: 'Ustawienia systemu' }).click();
      const settingsDialog = page.getByRole('dialog', { name: /Ustawienia Pracowni/i });
      await expect(settingsDialog).toBeVisible();
      await settingsDialog.getByRole('tab', { name: /Dziennik bezpieczeństwa/i }).click();

      const tableContainer = settingsDialog.getByTestId('security-log-table-container');
      const table = settingsDialog.getByTestId('security-log-table');
      await expect(tableContainer).toBeVisible();
      await expect(table.locator('tbody tr')).toHaveCount(2);

      const metrics = await tableContainer.evaluate((el) => {
        const tbl = el.querySelector('[data-testid="security-log-table"]') as HTMLElement | null;
        const headers = Array.from(el.querySelectorAll('thead th')).map((th) => ({
          text: th.textContent?.trim() || '',
          width: th.getBoundingClientRect().width,
        }));
        return {
          containerScrollWidth: el.scrollWidth,
          containerClientWidth: el.clientWidth,
          tableScrollWidth: tbl ? tbl.scrollWidth : 0,
          tableLayout: tbl ? getComputedStyle(tbl).tableLayout : '',
          headers,
        };
      });

      expect(metrics.tableLayout).toBe('fixed');
      expect(metrics.containerScrollWidth).toBeLessThanOrEqual(metrics.containerClientWidth + 1);
      expect(metrics.tableScrollWidth).toBeLessThanOrEqual(metrics.containerClientWidth + 1);

      const typeCol = metrics.headers.find((h) => h.text === 'Typ zdarzenia');
      expect(typeCol).toBeDefined();
      expect(typeCol!.width).toBeLessThan(metrics.containerClientWidth * 0.25);

      const dateCol = metrics.headers.find((h) => h.text === 'Data');
      const ipCol = metrics.headers.find((h) => h.text === 'Adres IP');
      expect(dateCol!.width).toBeGreaterThanOrEqual(100);
      expect(ipCol!.width).toBeGreaterThanOrEqual(92);

      // Skan WCAG (axe) w trybie jasnym i ciemnym
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const axeLight = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
      expect(axeLight.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

      await applyThemeForPage(page, 'dark');
      const axeDark = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
      expect(axeDark.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);
      await page.emulateMedia({ reducedMotion: 'no-preference' });
    });
  }
});
