import { test, expect } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'p185.offices.admin@example.pl';
const ADMIN_PASS = 'P185-Offices-Password-2026!';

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
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Serwer testowy P185 nie odpowiedział na ${baseUrl}/api/health`);
}

test.describe.serial('P185 — Urzędy, przypisanie do zadania i filtr Urzędy (E2E)', () => {
  let serverProcess: ChildProcess | null = null;
  let dataDir = '';
  let baseUrl = '';

  test.beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p185-offices-e2e-'));
    const port = await findFreePort();
    baseUrl = `http://localhost:${port}`;
    serverProcess = spawn('node', ['dist/server.js'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: 'production',
        PORT: String(port),
        DATA_DIR: dataDir,
        APP_SECRET: crypto.randomBytes(32).toString('hex'),
      },
      stdio: 'pipe',
    });
    await waitForServerReady(baseUrl);
  });

  test.afterAll(async () => {
    if (serverProcess && !serverProcess.killed) {
      serverProcess.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          serverProcess?.kill('SIGKILL');
          resolve();
        }, 3_000);
        serverProcess?.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (dataDir && fs.existsSync(dataDir)) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('dodaje urząd z osobą kontaktową, przypisuje do zadania i filtruje widoki', async ({
    page,
  }) => {
    await page.goto(baseUrl);
    await expect(page.getByRole('heading', { name: 'Kreator Konfiguracji Administratora' })).toBeVisible();

    await page.getByLabel(/Imię i Nazwisko Administratora/i).fill('Admin P185');
    await page.getByLabel(/Adres e-mail/i).fill(ADMIN_EMAIL);
    await page.getByLabel(/Dział \/ Rola w Pracowni/i).fill('Architektura');
    await page.getByLabel(/Hasło Administratora/i).fill(ADMIN_PASS);
    await page.getByLabel(/Powtórz hasło/i).fill(ADMIN_PASS);
    await page.getByRole('button', { name: 'Utwórz konto Administratora i przejdź do systemu' }).click();
    await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();

    // Seed project + two tasks (one urzad, one rysunek)
    await page.evaluate(async () => {
      const pRes = await fetch('/api/projects', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Projekt P185 E2E',
          startDate: '2026-05-01',
          dueDate: '2026-06-30',
          durationDays: 60,
        }),
      });
      const { project } = await pRes.json();

      await fetch('/api/tasks', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: project.id,
          title: 'Złożenie wniosku WZ',
          type: 'urzad',
          isOfficialDeadline: true,
          priority: 'normal',
          startDate: '2026-05-05',
          dueDate: '2026-05-20',
          durationDays: 15,
        }),
      });

      await fetch('/api/tasks', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: project.id,
          title: 'Rysunek elewacji frontowej',
          type: 'rysunek',
          priority: 'normal',
          startDate: '2026-05-05',
          dueDate: '2026-05-15',
          durationDays: 10,
        }),
      });
    });

    await page.reload();
    await expect(page.getByRole('button', { name: 'Ustawienia systemu' })).toBeVisible();

    // 1. Add office with contact in Settings -> Zmienne & Terminy -> Urzędy
    await page.getByRole('button', { name: 'Ustawienia systemu' }).click();
    const settingsDialog = page.getByRole('dialog', { name: /Ustawienia Pracowni/i });
    await settingsDialog.getByRole('tab', { name: /Zmienne & Terminy/i }).click();

    const officesSection = settingsDialog.getByTestId('settings-offices-section');
    await expect(officesSection).toBeVisible();
    await officesSection.getByTestId('office-add-btn').click();
    await officesSection.getByTestId('office-name-input').fill('Urząd Miasta Poznania');
    await officesSection.getByTestId('office-address-input').fill('pl. Kolegiacki 17');
    await officesSection.getByTestId('office-phone-input').fill('+48 61 646 33 44');
    await officesSection.getByTestId('office-email-input').fill('ump@um.poznan.pl');

    await officesSection.getByTestId('office-contact-add-btn').click();
    await officesSection.getByTestId('office-contact-name-input-0').fill('Janina Zielińska');
    await officesSection.getByTestId('office-contact-position-input-0').fill('Kierownik referatu');
    await officesSection.getByTestId('office-contact-phone-input-0').fill('+48 61 878 55 00');
    await officesSection.getByTestId('office-contact-email-input-0').fill('j.zielinska@um.poznan.pl');
    await officesSection.getByTestId('office-save-btn').click();

    await expect(officesSection.getByTestId('office-list-item')).toHaveCount(1);
    await expect(officesSection.getByTestId('office-list-item').first()).toContainText('Urząd Miasta Poznania');
    await settingsDialog.getByRole('button', { name: /Zamknij/i }).first().click();

    // 2. Open task list, open official task drawer, assign office + contact
    const nav = page.getByRole('navigation');
    await nav.getByRole('button', { name: 'Zadania', exact: true }).click();
    await page.getByText('Złożenie wniosku WZ').first().click();

    const officeDrawerSection = page.getByTestId('task-drawer-office-section');
    await expect(officeDrawerSection).toBeVisible();
    const officeSelect = officeDrawerSection.getByTestId('drawer-office-select');
    await officeSelect.selectOption({ label: 'Urząd Miasta Poznania' });
    await expect(officeDrawerSection.getByTestId('drawer-office-phone-link')).toHaveAttribute(
      'href',
      'tel:+48616463344'
    );
    await expect(officeDrawerSection.getByTestId('drawer-office-email-link')).toHaveAttribute(
      'href',
      'mailto:ump@um.poznan.pl'
    );

    const contactSelect = officeDrawerSection.getByTestId('drawer-office-contact-select');
    await contactSelect.selectOption({ label: 'Janina Zielińska (Kierownik referatu)' });
    await expect(officeDrawerSection.getByTestId('drawer-office-contact-phone-link')).toHaveAttribute(
      'href',
      'tel:+48618785500'
    );
    await expect(officeDrawerSection.getByTestId('drawer-office-contact-email-link')).toHaveAttribute(
      'href',
      'mailto:j.zielinska@um.poznan.pl'
    );
    await page.keyboard.press('Escape');

    // 3. Filter via Urzędy dropdown in toolbar and verify across views
    const filterSelect = page.getByTestId('workspace-office-filter-select');
    await expect(filterSelect).toBeVisible();
    await filterSelect.selectOption({ label: 'Urząd Miasta Poznania' });
    await expect(page.getByText('Złożenie wniosku WZ').first()).toBeVisible();
    await expect(page.getByText('Rysunek elewacji frontowej')).toHaveCount(0);

    // Persists when switching to Kanban and Drzewo
    await nav.getByRole('button', { name: 'Tablica Kanban', exact: true }).click();
    await expect(filterSelect).not.toHaveValue('all');
    await expect(page.getByText('Złożenie wniosku WZ').first()).toBeVisible();
    await expect(page.getByText('Rysunek elewacji frontowej')).toHaveCount(0);

    await nav.getByRole('button', { name: 'Drzewo zadań', exact: true }).click();
    await expect(page.getByText('Złożenie wniosku WZ').first()).toBeVisible();
    await expect(page.getByText('Rysunek elewacji frontowej')).toHaveCount(0);

    // Clear with X button
    await page.getByTestId('workspace-office-filter-clear').click();
    await expect(filterSelect).toHaveValue('all');
    await expect(page.getByText('Rysunek elewacji frontowej').first()).toBeVisible();
  });
});
