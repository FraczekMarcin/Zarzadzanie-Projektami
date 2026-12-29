import { test, expect } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'p178.admin@example.pl';
const ADMIN_PASS = 'P178-Test-Password-2026!';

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
  throw new Error(`Serwer testowy P178 nie odpowiedział na ${baseUrl}/api/health`);
}

test.describe.serial('P178 — Telefony, terminy uzupełnienia i priorytet krytyczny', () => {
  let serverProcess: ChildProcess | null = null;
  let dataDir = '';
  let baseUrl = '';

  test.beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p178-e2e-'));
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

  test('telefon, uzupełnienie z replyDays, znacznik terminu w Harmonogramie oraz odmowa i akceptacja zmiany priorytetu', async ({
    page,
  }) => {
    await page.goto(baseUrl);
    await expect(page.getByRole('heading', { name: 'Kreator Konfiguracji Administratora' })).toBeVisible();

    await page.getByLabel(/Imię i Nazwisko Administratora/i).fill('Admin P178');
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
          name: 'Projekt P178 E2E',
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
          title: 'Uzgodnienie P178 E2E',
          type: 'uzgodnienia',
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
    await page.getByRole('button', { name: 'Uzgodnienie P178 E2E', exact: true }).click();

    const drawer = page.getByRole('dialog', { name: 'Uzgodnienie P178 E2E' });
    const eventsSection = drawer.getByTestId('task-events-section');
    await expect(eventsSection).toBeVisible();

    // 1. Dodaj telefon przychodzący i sprawdź etykietę „Data rozmowy”
    await eventsSection.getByTestId('task-event-add-button').click();
    await eventsSection.getByTestId('task-event-kind-input').selectOption('telefon_przychodzacy');
    await expect(eventsSection.getByText('Data rozmowy *')).toBeVisible();
    await eventsSection.getByTestId('task-event-date-input').fill('2026-04-12');
    await eventsSection.getByTestId('task-event-title-input').fill('Telefon z urzędu P178');
    await eventsSection.getByTestId('task-event-save-button').click();
    await expect(eventsSection.getByRole('heading', { name: 'Wydarzenia (1)' })).toBeVisible();
    await expect(eventsSection.getByText('Telefon przychodzący')).toBeVisible();

    // 2. Dodaj uzupełnienie z replyDays (przesunięcie z majówki 2026-04-30 + 1 -> 2026-05-04) i ODMÓW zmiany priorytetu
    await eventsSection.getByTestId('task-event-add-button').click();
    await eventsSection.getByTestId('task-event-kind-input').selectOption('uzupelnienie');
    await eventsSection.getByTestId('task-event-date-input').fill('2026-04-30');
    await eventsSection.getByTestId('task-event-reply-days-input').fill('1');
    await expect(eventsSection.getByTestId('task-event-due-date-preview')).toContainText('2026-05-04');
    await eventsSection.getByTestId('task-event-title-input').fill('Wezwanie majowe P178');
    await eventsSection.getByTestId('task-event-save-button').click();

    const priorityModal = page.getByTestId('task-event-priority-modal');
    await expect(priorityModal).toBeVisible();
    await expect(priorityModal).toContainText('Ustawić priorytet zadania na krytyczny?');
    await priorityModal.getByTestId('task-event-priority-decline-button').click();
    await expect(priorityModal).toHaveCount(0);

    // Priorytet nadal normalny po odmowie
    const taskAfterDecline = await page.evaluate(async (taskId) => {
      const r = await fetch('/api/state', { credentials: 'same-origin' });
      const j = await r.json();
      return j.state.tasks.find((t: any) => t.id === taskId);
    }, seed.taskId);
    expect(taskAfterDecline.priority).toBe('normal');

    // 3. Edycja istniejącego uzupełnienia NIE pokazuje modalu zmiany priorytetu
    const firstEditBtn = eventsSection
      .getByTestId('task-event-item')
      .filter({ hasText: 'Wezwanie majowe P178' })
      .locator('[data-testid^="task-event-edit-"]');
    await firstEditBtn.click();
    await eventsSection.getByTestId('task-event-title-input').fill('Wezwanie majowe P178 (edytowane)');
    await eventsSection.getByTestId('task-event-save-button').click();
    await expect(priorityModal).toHaveCount(0);

    // 4. Reload i sprawdzenie znaczników w Harmonogramie
    await page.reload({ waitUntil: 'domcontentloaded' });
    await nav.getByRole('button', { name: 'Harmonogram Gantta', exact: true }).click();

    const phoneMarker = page.locator(
      `[data-testid="gantt-task-event-marker"][data-task-id="${seed.taskId}"][data-event-kind="telefon_przychodzacy"]`
    );
    await expect(phoneMarker).toBeVisible();

    const deadlineMarker = page.locator(
      `[data-testid="gantt-task-event-deadline-marker"][data-task-id="${seed.taskId}"][data-event-due-date="2026-05-04"]`
    );
    await deadlineMarker.scrollIntoViewIfNeeded();
    await expect(deadlineMarker).toBeVisible();
    await expect(deadlineMarker).toHaveAttribute('data-draggable', 'false');
    await deadlineMarker.focus();
    const tooltip = page.getByTestId('gantt-task-tooltip');
    await expect(tooltip).toBeVisible();
    await expect(tooltip.getByTestId('gantt-task-tooltip-event-deadline').first()).toContainText('2026-05-04');

    // 5. Dodaj kolejne uzupełnienie i ZAAKCEPTUJ zmianę priorytetu na krytyczny
    await deadlineMarker.click();
    const drawerAgain = page.getByRole('dialog', { name: 'Uzgodnienie P178 E2E' });
    const eventsAgain = drawerAgain.getByTestId('task-events-section');
    await eventsAgain.getByTestId('task-event-add-button').click();
    await eventsAgain.getByTestId('task-event-kind-input').selectOption('uzupelnienie');
    await eventsAgain.getByTestId('task-event-date-input').fill('2026-04-15');
    await eventsAgain.getByTestId('task-event-title-input').fill('Drugie wezwanie P178');
    await eventsAgain.getByTestId('task-event-save-button').click();

    await expect(priorityModal).toBeVisible();
    await priorityModal.getByTestId('task-event-priority-confirm-button').click();
    await expect(priorityModal).toHaveCount(0);

    const taskAfterAccept = await page.evaluate(async (taskId) => {
      const r = await fetch('/api/state', { credentials: 'same-origin' });
      const j = await r.json();
      return j.state.tasks.find((t: any) => t.id === taskId);
    }, seed.taskId);
    expect(taskAfterAccept.priority).toBe('critical');
    await expect(drawerAgain.getByTestId('task-history-list')).toContainText('zmienił priorytet zadania');
  });
});
