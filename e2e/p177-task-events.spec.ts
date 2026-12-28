import { test, expect } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'p177.admin@example.pl';
const ADMIN_PASS = 'P177-Test-Password-2026!';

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
  throw new Error(`Serwer testowy P177 nie odpowiedział na ${baseUrl}/api/health`);
}

test.describe.serial('P177 — Wydarzenia zadania typu uzgodnienia', () => {
  let serverProcess: ChildProcess | null = null;
  let dataDir = '';
  let baseUrl = '';

  test.beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p177-e2e-'));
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

  test('dodanie wydarzenia, znacznik koperty w Harmonogramie i chmurka z maksymalnie 3 wydarzeniami', async ({ page }) => {
    await page.goto(baseUrl);
    await expect(page.getByRole('heading', { name: 'Kreator Konfiguracji Administratora' })).toBeVisible();

    await page.getByLabel(/Imię i Nazwisko Administratora/i).fill('Admin P177');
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
          name: 'Projekt Uzgodnienia P177',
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
          title: 'Uzgodnienie drogowe P177',
          type: 'uzgodnienia',
          startDate: '2026-04-10',
          dueDate: '2026-04-25',
          durationDays: 15,
        }),
      });
      const { task } = await tRes.json();
      let rev = task.revision ?? 1;

      for (const ev of [
        { kind: 'inne', date: '2026-04-02', title: 'Notatka wstępna' },
        { kind: 'pismo', date: '2026-04-06', title: 'Wniosek złożony' },
        { kind: 'uzupelnienie', date: '2026-04-11', title: 'Dosłany przekrój' },
      ]) {
        const r = await fetch(`/api/tasks/${task.id}/events`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'If-Match': String(rev) },
          body: JSON.stringify({ ...ev, expectedRevision: rev }),
        });
        rev = (await r.json()).task.revision;
      }

      return { taskId: task.id as string };
    });

    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Zadania', exact: true }).click();
    await page.getByRole('button', { name: 'Uzgodnienie drogowe P177', exact: true }).click();

    const drawer = page.getByRole('dialog', { name: 'Uzgodnienie drogowe P177' });
    const eventsSection = drawer.getByTestId('task-events-section');
    await expect(eventsSection).toBeVisible();
    await expect(eventsSection.getByRole('heading', { name: 'Wydarzenia (3)' })).toBeVisible();

    await eventsSection.getByTestId('task-event-add-button').click();
    await eventsSection.getByTestId('task-event-kind-input').selectOption('pismo');
    await eventsSection.getByTestId('task-event-date-input').fill('2026-04-18');
    await eventsSection.getByTestId('task-event-title-input').fill('Wezwanie ZDM');
    await eventsSection.getByTestId('task-event-officer-input').fill('Anna Nowak');
    await eventsSection.getByTestId('task-event-phone-input').fill('+48 500 200 300');
    await eventsSection.getByTestId('task-event-email-input').fill('anna.nowak@zdm.pl');

    const postPromise = page.waitForResponse(
      (res) => res.url().includes(`/api/tasks/${seed.taskId}/events`) && res.request().method() === 'POST'
    );
    await eventsSection.getByTestId('task-event-save-button').click();
    expect((await postPromise).status()).toBe(201);

    await expect(eventsSection.getByRole('heading', { name: 'Wydarzenia (4)' })).toBeVisible();
    await expect(eventsSection.getByRole('link', { name: '+48 500 200 300' })).toHaveAttribute(
      'href',
      'tel:+48500200300'
    );
    await expect(eventsSection.getByRole('link', { name: 'anna.nowak@zdm.pl' })).toHaveAttribute(
      'href',
      'mailto:anna.nowak@zdm.pl'
    );

    // Reload i przejście do Harmonogramu
    await page.reload({ waitUntil: 'domcontentloaded' });
    await nav.getByRole('button', { name: 'Harmonogram Gantta', exact: true }).click();
    const marker = page.locator(
      `[data-testid="gantt-task-event-marker"][data-task-id="${seed.taskId}"][data-event-date="2026-04-18"]`
    );
    await marker.scrollIntoViewIfNeeded();
    await expect(marker).toBeVisible();
    await expect(marker).toHaveAttribute('data-draggable', 'false');

    // Chmurka po fokusie z klawiatury
    await marker.focus();
    const tooltip = page.getByTestId('gantt-task-tooltip');
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText('Wezwanie ZDM');
    await expect(tooltip).toContainText('Anna Nowak');
    await expect(tooltip).toContainText('+48 500 200 300');
    await expect(tooltip).toContainText('anna.nowak@zdm.pl');
    await expect(tooltip.getByTestId('gantt-task-tooltip-event-item')).toHaveCount(3);
    await expect(tooltip.getByTestId('gantt-task-tooltip-events-more')).toContainText('+ 1 więcej');
  });
});
