import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_NAME = 'Magdalena Zapasowa';
const ADMIN_EMAIL = 'admin.p173@example.pl';
const ADMIN_PASS = 'Pracownia-Kopie-2026!';
const MEMBER_NAME = 'Jan Projektowy';
const MEMBER_EMAIL = 'member.p173@example.pl';
const MEMBER_PASS = 'Pracownia-Uzytkownik-2026!';
const SECRET_PASSPHRASE = 'SUPER-TAJNA-FRAZA-NIE-MOZE-WYCIEKNAC-P173';

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Nie udało się przydzielić portu')));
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
      // czekaj na start serwera
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Serwer nie odpowiedział na ${baseUrl}/api/health`);
}

test.describe('P173: punkt 4 testu zaszyfrowanej kopii (widoczność, kopiowanie, brak frazy, axe)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p173-'));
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

  test('administrator widzi punkt 4, może skopiować polecenie bez frazy i przechodzi axe; zwykły użytkownik nie widzi zakładki', async ({
    browser,
  }) => {
    const adminContext = await browser.newContext({
      permissions: ['clipboard-read', 'clipboard-write'],
    });
    const page = await adminContext.newPage();

    // 1. Konfiguracja administratora
    await page.goto(baseUrl);
    await expect(page.getByRole('heading', { name: 'Kreator Konfiguracji Administratora' })).toBeVisible();
    await page.getByLabel(/Imię i Nazwisko Administratora/i).fill(ADMIN_NAME);
    await page.getByLabel(/Adres e-mail/i).fill(ADMIN_EMAIL);
    await page.getByLabel(/Hasło Administratora/i).fill(ADMIN_PASS);
    await page.getByLabel(/Powtórz hasło/i).fill(ADMIN_PASS);
    await page.getByRole('button', { name: 'Utwórz konto Administratora i przejdź do systemu' }).click();
    await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();

    // Zapisz frazę szyfrowania po stronie serwera, aby upewnić się, że nie trafia do UI ani polecenia
    const setPassRes = await page.request.put(`${baseUrl}/api/admin/backups/config`, {
      data: {
        currentPassword: ADMIN_PASS,
        passphrase: SECRET_PASSPHRASE,
      },
    });
    expect(setPassRes.ok()).toBe(true);

    // Utwórz zwykłego użytkownika do sprawdzenia uprawnień
    const addUserRes = await page.request.post(`${baseUrl}/api/users`, {
      data: {
        name: MEMBER_NAME,
        email: MEMBER_EMAIL,
        password: MEMBER_PASS,
        role: 'viewer',
      },
    });
    expect(addUserRes.ok()).toBe(true);

    // 2. Otwórz Ustawienia > Kopie Zapasowe
    await page.getByRole('button', { name: 'Ustawienia systemu' }).click();
    const settingsDialog = page.getByRole('dialog', { name: /Ustawienia Pracowni/i });
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.getByRole('tab', { name: /Kopie Zapasowe/i }).click();

    const restoreSection = settingsDialog.locator('section[aria-labelledby="backup-sec-restore"]');
    await expect(restoreSection).toBeVisible();
    await expect(restoreSection).toContainText('sudo apt install jq');
    await expect(restoreSection).toContainText('bash /opt/zarzadzanie-projektami/restore-test.sh');

    const step4 = restoreSection.getByTestId('backup-restore-step-4');
    await expect(step4).toBeVisible();
    await expect(step4).toContainText('4. Test zaszyfrowanej kopii z harmonogramu aplikacji (fraza z Ustawień)');
    await expect(step4).toContainText('/app/data/backups');
    await expect(step4).toContainText('backup.sh');
    await expect(step4).not.toContainText(SECRET_PASSPHRASE);

    // 3. Kopiowanie polecenia z punktu 4
    const copyBtn = step4.getByRole('button', {
      name: 'Kopiuj polecenie testu zaszyfrowanej kopii z harmonogramu aplikacji',
    });
    await copyBtn.scrollIntoViewIfNeeded();
    await copyBtn.click();
    await expect(copyBtn).toContainText('Skopiowano');

    const copiedText = await page.evaluate(() => navigator.clipboard.readText());
    expect(copiedText).toContain('cd /opt/zarzadzanie-projektami');
    expect(copiedText).toContain('docker compose cp');
    expect(copiedText).toContain('mktemp -d');
    expect(copiedText).toContain('read -rs');
    expect(copiedText).toContain('chmod 600 "$tmp/pass"');
    expect(copiedText).toContain('BACKUP_PASSPHRASE_FILE="$tmp/pass" bash restore-test.sh "$backup_file"');
    expect(copiedText).toContain('trap \'rm -rf "$tmp"\' EXIT');
    expect(copiedText).not.toContain(SECRET_PASSPHRASE);

    // 4. Axe WCAG 2 A/AA (jasny i ciemny motyw)
    const lightAxe = await new AxeBuilder({ page })
      .include('section[aria-labelledby="backup-sec-restore"]')
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    expect(lightAxe.violations, 'Naruszenia Axe (jasny motyw)').toEqual([]);

    await page.evaluate(() => {
      document.documentElement.classList.add('dark');
    });
    const darkAxe = await new AxeBuilder({ page })
      .include('section[aria-labelledby="backup-sec-restore"]')
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    expect(darkAxe.violations, 'Naruszenia Axe (ciemny motyw)').toEqual([]);

    await adminContext.close();

    // 5. Zwykły użytkownik nie widzi zakładki Kopie Zapasowe ani punktu 4
    const memberContext = await browser.newContext();
    const memberPage = await memberContext.newPage();
    await memberPage.goto(baseUrl);
    await memberPage.getByLabel(/Adres e-mail/i).fill(MEMBER_EMAIL);
    await memberPage.getByLabel(/Hasło/i).fill(MEMBER_PASS);
    await memberPage.getByRole('button', { name: /Zaloguj/i }).click();
    await expect(memberPage.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();

    await memberPage.getByRole('button', { name: 'Ustawienia systemu' }).click();
    const memberSettings = memberPage.getByRole('dialog', { name: /Ustawienia Pracowni/i });
    await expect(memberSettings).toBeVisible();
    await expect(memberSettings.getByRole('tab', { name: /Kopie Zapasowe/i })).toHaveCount(0);
    await expect(memberSettings.getByTestId('backup-restore-step-4')).toHaveCount(0);

    await memberContext.close();
  });
});
