import { test, expect } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'p183.events.admin@example.pl';
const ADMIN_PASS = 'P183-Events-Password-2026!';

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
  throw new Error(`Serwer testowy P183 Events nie odpowiedział na ${baseUrl}/api/health`);
}

test.describe.serial('P183 — wydarzenia na każdym typie zadania i rodzaj E-mail (E2E)', () => {
  let serverProcess: ChildProcess | null = null;
  let dataDir = '';
  let baseUrl = '';

  test.beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p183-events-e2e-'));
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

  test('e-mail dodany w zadaniu typu „rysunek” jest widoczny w sekcji, na harmonogramie i w chmurce', async ({
    page,
  }) => {
    await page.goto(baseUrl);
    await expect(page.getByRole('heading', { name: 'Kreator Konfiguracji Administratora' })).toBeVisible();

    await page.getByLabel(/Imię i Nazwisko Administratora/i).fill('Admin P183 Events');
    await page.getByLabel(/Adres e-mail/i).fill(ADMIN_EMAIL);
    await page.getByLabel(/Dział \/ Rola w Pracowni/i).fill('Architektura');
    await page.getByLabel(/Hasło Administratora/i).fill(ADMIN_PASS);
    await page.getByLabel(/Powtórz hasło/i).fill(ADMIN_PASS);
    await page.getByRole('button', { name: 'Utwórz konto Administratora i przejdź do systemu' }).click();
    await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();

    const seed = await page.evaluate(async () => {
      const pRes = await fetch('/api/projects', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Projekt P183 E2E',
          startDate: '2026-04-01',
          dueDate: '2026-05-30',
          durationDays: 59,
        }),
      });
      const { project } = await pRes.json();

      const tRes = await fetch('/api/tasks', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: project.id,
          title: 'Rysunek kondygnacji P183',
          type: 'rysunek',
          priority: 'normal',
          startDate: '2026-04-10',
          dueDate: '2026-04-25',
          durationDays: 15,
        }),
      });
      const { task } = await tRes.json();
      return { taskId: task.id as string };
    });

    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Zadania', exact: true }).click();
    await page
      .locator(`[data-testid="task-list-row"][data-task-id="${seed.taskId}"]`)
      .getByRole('button', { name: 'Rysunek kondygnacji P183', exact: true })
      .click();

    const drawer = page.getByRole('dialog', { name: 'Rysunek kondygnacji P183' });
    const eventsSection = drawer.getByTestId('task-events-section');
    await expect(eventsSection).toBeVisible();
    await expect(eventsSection.getByRole('heading', { name: 'Wydarzenia (0)' })).toBeVisible();

    await eventsSection.getByTestId('task-event-add-button').click();
    await eventsSection.getByTestId('task-event-kind-input').selectOption('email');
    await expect(eventsSection.getByText('Data wiadomości *')).toBeVisible();
    await expect(eventsSection.getByTestId('task-event-reply-days-input')).toHaveCount(0);
    await expect(eventsSection.getByTestId('task-event-due-date-input')).toHaveCount(0);

    await eventsSection.getByTestId('task-event-date-input').fill('2026-04-14');
    await eventsSection.getByTestId('task-event-title-input').fill('Uwagi mailowe do rysunku');
    await eventsSection.getByTestId('task-event-officer-input').fill('Jan Nowak');
    await eventsSection.getByTestId('task-event-email-input').fill('jan.nowak@biuro.pl');
    await eventsSection.getByTestId('task-event-save-button').click();

    await expect(eventsSection.getByRole('heading', { name: 'Wydarzenia (1)' })).toBeVisible();
    const savedItem = eventsSection
      .getByTestId('task-event-item')
      .filter({ hasText: 'Uwagi mailowe do rysunku' });
    await expect(savedItem).toBeVisible();
    await expect(savedItem).toContainText('E-mail');

    // Przeładowanie i sprawdzenie znacznika oraz chmurki w Harmonogramie Gantta
    await page.reload({ waitUntil: 'domcontentloaded' });
    await nav.getByRole('button', { name: 'Harmonogram Gantta', exact: true }).click();

    const emailMarker = page.locator(
      `[data-testid="gantt-task-event-marker"][data-task-id="${seed.taskId}"][data-event-kind="email"]`
    );
    await emailMarker.scrollIntoViewIfNeeded();
    await expect(emailMarker).toBeVisible();
    await expect(emailMarker).toHaveAttribute('data-draggable', 'false');
    await emailMarker.focus();

    const tooltip = page.getByTestId('gantt-task-tooltip');
    await expect(tooltip).toBeVisible();
    await expect(tooltip.getByTestId('gantt-task-tooltip-events')).toContainText('E-mail');
    await expect(tooltip.getByTestId('gantt-task-tooltip-events')).toContainText(
      'Uwagi mailowe do rysunku'
    );
  });
});
