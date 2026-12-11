import { test, expect, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import zlib from 'zlib';

const ADMIN_NAME = 'Magdalena Zapasowa';
const ADMIN_EMAIL = 'backups.e2e@example.pl';
const ADMIN_PASS = 'Pracownia-Kopie-2026!';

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
      // Serwer w trakcie uruchamiania
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Serwer E2E dla kopii zapasowych nie odpowiedział na ${baseUrl}/api/health`);
}

async function attachErrorMonitor(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  await page.addInitScript(() => {
    const win = window as unknown as { __cspViolations?: string[] };
    win.__cspViolations = [];
    window.addEventListener('securitypolicyviolation', (event) => {
      win.__cspViolations?.push(
        `${event.violatedDirective || event.effectiveDirective}: ${event.blockedURI}`
      );
    });
  });

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });

  page.on('pageerror', (err) => {
    pageErrors.push(err.message || String(err));
  });

  return {
    clearConsoleErrors: () => {
      consoleErrors.length = 0;
    },
    assertClean: async (allowExpectedHttpErrors = false) => {
      const cspViolations = await page.evaluate(() => {
        const win = window as unknown as { __cspViolations?: string[] };
        return win.__cspViolations || [];
      });
      const unexpectedConsole = allowExpectedHttpErrors
        ? consoleErrors.filter(
            (msg) => !msg.includes('400 (Bad Request)') && !msg.includes('502 (Bad Gateway)')
          )
        : consoleErrors;
      expect(unexpectedConsole, 'Błędy konsoli przeglądarki').toEqual([]);
      expect(pageErrors, 'Nieobsłużone wyjątki pageerror').toEqual([]);
      expect(cspViolations, 'Naruszenia Content-Security-Policy').toEqual([]);
    },
  };
}

test.describe('P97: Kopie zapasowe — prawdziwe cele, brak atrap i komunikat migracji (Playwright E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let tempBackupTargetDir = '';
  let tempInvalidFileTarget = '';
  let baseUrl = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-backup-data-'));
    tempBackupTargetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-backup-target-'));
    tempInvalidFileTarget = path.join(tempDataDir, 'not_a_directory.txt');
    fs.writeFileSync(tempInvalidFileTarget, 'blokada katalogu docelowego', 'utf8');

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
    if (tempBackupTargetDir && fs.existsSync(tempBackupTargetDir)) {
      fs.rmSync(tempBackupTargetDir, { recursive: true, force: true });
    }
  });

  test('komunikat migracji, usunięcie atrap, dodanie celu Katalog, Testuj połączenie i Wyślij teraz', async ({
    page,
  }) => {
    const monitor = await attachErrorMonitor(page);

    // 0. Zapisz przestarzałe klucze atrap z localStorage przed otwarciem aplikacji — muszą zostać usunięte
    await page.addInitScript(() => {
      if (!window.sessionStorage.getItem('__e2e_mock_keys_seeded')) {
        window.sessionStorage.setItem('__e2e_mock_keys_seeded', '1');
        window.localStorage.setItem('oph_auto_backup_config', '{"enabled":true}');
        window.localStorage.setItem('oph_auto_backups', '[{"id":"fake"}]');
        window.localStorage.setItem('oph_nas_backup_path', '/mnt/nas/projekty/kopie');
        window.localStorage.setItem('oph_google_account_paired', 'true');
      }
    });

    // 1. Rejestracja pierwszego administratora
    await page.goto(baseUrl);
    await expect(page.getByRole('heading', { name: 'Kreator Konfiguracji Administratora' })).toBeVisible();
    await page.getByLabel(/Imię i Nazwisko Administratora/i).fill(ADMIN_NAME);
    await page.getByLabel(/Adres e-mail/i).fill(ADMIN_EMAIL);
    await page.getByLabel(/Hasło Administratora/i).fill(ADMIN_PASS);
    await page.getByLabel(/Powtórz hasło/i).fill(ADMIN_PASS);
    await page.getByRole('button', { name: 'Utwórz konto Administratora i przejdź do systemu' }).click();
    await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();

    // Przestarzałe klucze atrap w localStorage zostały wyczyszczone przy starcie
    const remainingMockKeys = await page.evaluate(() => ({
      cfg: window.localStorage.getItem('oph_auto_backup_config'),
      snaps: window.localStorage.getItem('oph_auto_backups'),
      nas: window.localStorage.getItem('oph_nas_backup_path'),
      gdrive: window.localStorage.getItem('oph_google_account_paired'),
    }));
    expect(remainingMockKeys).toEqual({ cfg: null, snaps: null, nas: null, gdrive: null });

    // 2. Jednorazowy komunikat po aktualizacji dla administratora
    const migrationRegion = page.getByRole('region', {
      name: 'Informacja o zmianach w systemie kopii zapasowych',
    });
    await expect(migrationRegion).toBeVisible();
    await expect(
      migrationRegion.getByText(
        /Dotychczasowe komunikaty o wysyłce na FTP lub NAS w aplikacji były symulacją\. Skonfiguruj prawdziwe cele w Ustawienia > Kopie zapasowe\./i
      )
    ).toBeVisible();

    await migrationRegion.getByRole('button', { name: 'Przejdź do kopii zapasowych' }).click();
    await expect(migrationRegion).toHaveCount(0);

    const settingsDialog = page.getByRole('dialog', { name: /Ustawienia Pracowni/i });
    await expect(settingsDialog).toBeVisible();
    await expect(settingsDialog.getByRole('heading', { name: 'Stan', exact: true })).toBeVisible();

    // Po zamknięciu ustawień i przeładowaniu komunikat migracji nie powinien wrócić
    await settingsDialog.getByRole('button', { name: 'Zamknij ustawienia' }).click();
    await expect(settingsDialog).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
    await expect(
      page.getByRole('region', { name: 'Informacja o zmianach w systemie kopii zapasowych' })
    ).toHaveCount(0);

    // P100: po utworzeniu kopii startowej oba przyciski (kopia + wersja) są kompaktowymi zielonymi ikonami (~32x32, bez widocznego tekstu)
    const compactBackupBtnInitial = page.getByRole('button', { name: /Kopia zapasowa na serwerze: Aktywna/i });
    await expect(compactBackupBtnInitial).toBeVisible();
    await expect(compactBackupBtnInitial.locator('.sr-only')).toHaveText('Kopia: Aktywna');
    const initialBackupSrBox = await compactBackupBtnInitial.locator('.sr-only').boundingBox();
    expect(initialBackupSrBox).not.toBeNull();
    expect(initialBackupSrBox!.width).toBeLessThanOrEqual(2);
    expect(initialBackupSrBox!.height).toBeLessThanOrEqual(2);
    expect(
      await compactBackupBtnInitial.evaluate((el) =>
        Array.from(el.querySelectorAll(':scope > *:not(.sr-only)'))
          .map((child) => (child.textContent || '').trim())
          .join('')
      )
    ).toBe('');
    const initialBackupBox = await compactBackupBtnInitial.boundingBox();
    expect(initialBackupBox).not.toBeNull();
    expect(initialBackupBox!.width).toBeGreaterThanOrEqual(28);
    expect(initialBackupBox!.width).toBeLessThanOrEqual(36);
    expect(initialBackupBox!.height).toBeGreaterThanOrEqual(28);
    expect(initialBackupBox!.height).toBeLessThanOrEqual(36);

    const compactVersionBtn = page.getByRole('button', { name: /Wersja .*System aktualny/i });
    await expect(compactVersionBtn).toBeVisible();
    await expect(compactVersionBtn.locator('.sr-only')).toContainText(/Aktualna wersja/);
    const versionSrBox = await compactVersionBtn.locator('.sr-only').boundingBox();
    expect(versionSrBox).not.toBeNull();
    expect(versionSrBox!.width).toBeLessThanOrEqual(2);
    expect(versionSrBox!.height).toBeLessThanOrEqual(2);
    expect(
      await compactVersionBtn.evaluate((el) =>
        Array.from(el.querySelectorAll(':scope > *:not(.sr-only)'))
          .map((child) => (child.textContent || '').trim())
          .join('')
      )
    ).toBe('');
    const versionBox = await compactVersionBtn.boundingBox();
    expect(versionBox).not.toBeNull();
    expect(versionBox!.width).toBeGreaterThanOrEqual(28);
    expect(versionBox!.width).toBeLessThanOrEqual(36);
    expect(versionBox!.height).toBeGreaterThanOrEqual(28);
    expect(versionBox!.height).toBeLessThanOrEqual(36);

    // 3. Otwórz ponownie Ustawienia > Kopie zapasowe i sprawdź okno Eksportu CSV/JSON (bez atrap FTP/Google Drive)
    await page.getByRole('button', { name: 'Ustawienia systemu' }).click();
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.getByRole('tab', { name: /Kopie Zapasowe/i }).click();
    await expect(settingsDialog.getByRole('heading', { name: 'Stan', exact: true })).toBeVisible();

    await settingsDialog.getByRole('button', { name: /Eksport danych widocznych dla mnie/i }).first().click();
    await expect(settingsDialog).toHaveCount(0);

    const exportDialog = page.getByRole('dialog', {
      name: /Eksport danych widocznych dla mnie/i,
    });
    await expect(exportDialog).toBeVisible();
    await expect(exportDialog.getByText(/To NIE jest kopia zapasowa systemu\./i)).toBeVisible();
    await expect(exportDialog.getByRole('tab', { name: /Google Drive/i })).toHaveCount(0);
    await expect(exportDialog.getByRole('tab', { name: /Serwer FTP/i })).toHaveCount(0);
    await expect(exportDialog.getByRole('tab', { name: /Automatyczne Kopie/i })).toHaveCount(0);
    await expect(exportDialog.getByRole('tab', { name: /Zrzuty SQL/i })).toHaveCount(0);
    await exportDialog.getByRole('button', { name: 'Zamknij okno eksportu danych' }).click();
    await expect(exportDialog).toHaveCount(0);

    // 4. Otwórz Ustawienia > Kopie zapasowe i sprawdź błąd walidacji zablokowanego katalogu (modal pozostaje otwarty)
    await page.getByRole('button', { name: 'Ustawienia systemu' }).click();
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.getByRole('tab', { name: /Kopie Zapasowe/i }).click();
    await expect(settingsDialog.getByRole('heading', { name: 'Cele', exact: true })).toBeVisible();

    await settingsDialog.getByRole('button', { name: 'Dodaj cel', exact: true }).click();
    const targetModal = page.getByRole('dialog', { name: /Dodaj cel kopii zapasowej/i });
    await expect(targetModal).toBeVisible();

    await targetModal.getByLabel(/Nazwa celu/i).fill('Zablokowana ścieżka');
    await targetModal.getByLabel(/Ścieżka katalogu docelowego/i).fill('/etc');
    await targetModal.getByLabel(/Aktualne hasło administratora/i).fill(ADMIN_PASS);
    await targetModal.getByRole('button', { name: 'Zapisz', exact: true }).click();

    await expect(targetModal).toBeVisible();
    await expect(targetModal.getByRole('alert')).toBeVisible();

    // 5. Dodaj cel z nieistniejącym katalogiem blokowanym plikiem (do sprawdzenia prawdziwego błędu Testuj połączenie)
    await targetModal.getByLabel(/Nazwa celu/i).fill('Błędny cel plik');
    await targetModal.getByLabel(/Ścieżka katalogu docelowego/i).fill(tempInvalidFileTarget);
    await targetModal.getByRole('button', { name: 'Zapisz', exact: true }).click();
    await expect(targetModal).toHaveCount(0);

    await expect(settingsDialog.getByText('Błędny cel plik', { exact: true }).first()).toBeVisible();
    await settingsDialog.getByRole('button', { name: 'Testuj połączenie dla Błędny cel plik' }).click();

    const confirmDialog = page.getByRole('dialog', { name: /Testuj połączenie: Błędny cel plik/i });
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByLabel(/Aktualne hasło administratora/i).fill(ADMIN_PASS);
    await confirmDialog.getByRole('button', { name: 'Testuj połączenie', exact: true }).click();
    await expect(confirmDialog).toHaveCount(0);

    await expect(
      settingsDialog.getByText(/Test celu „Błędny cel plik” nie powiódł się/i)
    ).toBeVisible();

    // Usuń błędny cel przed testem poprawnego celu
    await settingsDialog.getByRole('button', { name: 'Usuń cel Błędny cel plik' }).click();
    const deleteConfirmDialog = page.getByRole('dialog', { name: /Usuń cel: Błędny cel plik/i });
    await expect(deleteConfirmDialog).toBeVisible();
    await deleteConfirmDialog.getByLabel(/Aktualne hasło administratora/i).fill(ADMIN_PASS);
    await deleteConfirmDialog.getByRole('button', { name: 'Usuń cel', exact: true }).click();
    await expect(deleteConfirmDialog).toHaveCount(0);

    // 6. Dodaj poprawny cel typu Katalog -> Testuj połączenie -> Wyślij teraz
    await settingsDialog.getByRole('button', { name: 'Dodaj cel', exact: true }).click();
    await expect(targetModal).toBeVisible();
    await targetModal.getByLabel(/Nazwa celu/i).fill('Katalog Pracownia E2E');
    await targetModal.getByLabel(/Ścieżka katalogu docelowego/i).fill(tempBackupTargetDir);
    await targetModal.getByLabel(/Aktualne hasło administratora/i).fill(ADMIN_PASS);
    await targetModal.getByRole('button', { name: 'Zapisz', exact: true }).click();
    await expect(targetModal).toHaveCount(0);

    await expect(settingsDialog.getByText('Katalog Pracownia E2E', { exact: true }).first()).toBeVisible();
    await settingsDialog.getByRole('button', { name: 'Testuj połączenie dla Katalog Pracownia E2E' }).click();
    const validTestDialog = page.getByRole('dialog', { name: /Testuj połączenie: Katalog Pracownia E2E/i });
    await expect(validTestDialog).toBeVisible();
    await validTestDialog.getByLabel(/Aktualne hasło administratora/i).fill(ADMIN_PASS);
    await validTestDialog.getByRole('button', { name: 'Testuj połączenie', exact: true }).click();
    await expect(validTestDialog).toHaveCount(0);

    await expect(
      settingsDialog.getByText(/Test celu „Katalog Pracownia E2E” zakończony sukcesem/i)
    ).toBeVisible();
    await expect(settingsDialog.getByText(/Czas:\s*\d+\s*ms/i)).toBeVisible();

    // 7. Kliknij "Wyślij teraz" i sprawdź fizyczny plik w katalogu docelowym oraz wpis w sekcji Historia
    await settingsDialog.getByRole('button', { name: 'Wyślij teraz', exact: true }).click();
    const runDialog = page.getByRole('dialog', { name: /Wykonaj i wyślij kopię zapasową teraz/i });
    await expect(runDialog).toBeVisible();
    await runDialog.getByLabel(/Aktualne hasło administratora/i).fill(ADMIN_PASS);
    await runDialog.getByRole('button', { name: 'Wyślij teraz', exact: true }).click();
    await expect(runDialog).toHaveCount(0);

    await expect(settingsDialog.getByText(/Udana wysyłka/i).first()).toBeVisible();
    await expect(settingsDialog.getByText(/Katalog Pracownia E2E \(Katalog\): Wysłano pomyślnie/i)).toBeVisible();
    await expect(settingsDialog.getByText(/Lokalnych migawek:\s*[1-9]\d*/i)).toBeVisible();

    const filesInTarget = fs
      .readdirSync(tempBackupTargetDir)
      .filter((f) => f.startsWith('app_state_') && f.endsWith('.json.gz'));
    expect(filesInTarget.length).toBe(1);

    const backupPathInTarget = path.join(tempBackupTargetDir, filesInTarget[0]);
    const decompressed = zlib.gunzipSync(fs.readFileSync(backupPathInTarget)).toString('utf8');
    const parsedState = JSON.parse(decompressed);
    expect(Array.isArray(parsedState.users)).toBe(true);
    expect(parsedState.users.some((u: { email?: string }) => u.email === ADMIN_EMAIL)).toBe(true);

    // 8. Sprawdź prawdziwy link pobierania migawki z sekcji Historia
    const downloadLink = settingsDialog.getByRole('link', {
      name: new RegExp(`Pobierz plik ${filesInTarget[0].replace('.', '\\.')}`),
    });
    await expect(downloadLink).toBeVisible();
    const downloadHref = await downloadLink.getAttribute('href');
    expect(downloadHref).toContain('/api/admin/backups/');

    await settingsDialog.getByRole('button', { name: 'Zamknij ustawienia' }).click();
    await expect(settingsDialog).toHaveCount(0);

    // P100: po wykonaniu kopii przycisk kopii pozostaje kompaktową zieloną ikoną (~32x32, bez widocznego tekstu)
    const compactBackupBtn = page.getByRole('button', { name: /Kopia zapasowa na serwerze: Aktywna/i });
    await expect(compactBackupBtn).toBeVisible();
    await expect(compactBackupBtn.locator('.sr-only')).toHaveText('Kopia: Aktywna');
    expect(
      await compactBackupBtn.evaluate((el) =>
        Array.from(el.querySelectorAll(':scope > *:not(.sr-only)'))
          .map((child) => (child.textContent || '').trim())
          .join('')
      )
    ).toBe('');
    const backupBox = await compactBackupBtn.boundingBox();
    expect(backupBox).not.toBeNull();
    expect(backupBox!.width).toBeGreaterThanOrEqual(28);
    expect(backupBox!.width).toBeLessThanOrEqual(36);
    expect(backupBox!.height).toBeGreaterThanOrEqual(28);
    expect(backupBox!.height).toBeLessThanOrEqual(36);

    // Kliknięcie kompaktowej ikony nadal otwiera Ustawienia > Kopie Zapasowe
    await compactBackupBtn.focus();
    await expect(compactBackupBtn).toBeFocused();
    await compactBackupBtn.click();
    await expect(settingsDialog).toBeVisible();
    await expect(settingsDialog.getByRole('heading', { name: 'Cele', exact: true })).toBeVisible();
    await settingsDialog.getByRole('button', { name: 'Zamknij ustawienia' }).click();
    await expect(settingsDialog).toHaveCount(0);

    // Kontrola Axe WCAG AA dla nagłówka z obiema kompaktowymi zielonymi ikonami (jasny i ciemny motyw)
    const lightHeaderAxe = await new AxeBuilder({ page })
      .include('header')
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    expect(lightHeaderAxe.violations, 'Naruszenia Axe WCAG AA w nagłówku (jasny motyw)').toEqual([]);

    await page.evaluate(() => {
      localStorage.setItem('oph_theme_mode', 'dark');
      document.documentElement.classList.add('dark');
    });
    const darkHeaderAxe = await new AxeBuilder({ page })
      .include('header')
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    expect(darkHeaderAxe.violations, 'Naruszenia Axe WCAG AA w nagłówku (ciemny motyw)').toEqual([]);

    // Przy dostępnej aktualizacji i nieaktualnej kopii przyciski wracają do pełnych czerwonych etykiet
    await page.route('**/api/backup/status', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ active: false, lastBackup: null, maxAgeHours: 36 }),
      });
    });
    await page.evaluate(() => {
      localStorage.setItem('oph_update_available', 'true');
      localStorage.setItem('oph_theme_mode', 'light');
      document.documentElement.classList.remove('dark');
    });
    await page.reload();
    await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
    const staleBackupBtn = page.getByRole('button', { name: /Brak świeżej kopii zapasowej/i });
    await expect(staleBackupBtn).toBeVisible();
    await expect(staleBackupBtn).toContainText(/Brak świeżej kopii zapasowej/i);

    const fullUpdateBtn = page.getByRole('button', { name: /Dostępna nowa aktualizacja/i });
    await expect(fullUpdateBtn).toBeVisible();
    await expect(fullUpdateBtn).toContainText(/v\d+\.\d+\.\d+/);

    await page.unroute('**/api/backup/status');
    await page.evaluate(() => {
      localStorage.removeItem('oph_update_available');
    });

    await monitor.assertClean(true);
  });
});
