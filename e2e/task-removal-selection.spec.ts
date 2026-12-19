import { test, expect, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p126.e2e@example.pl';
const ADMIN_PASS = 'Katedra-Wybor-2026!';
const DEV_EMAIL = 'dev.p126.e2e@example.pl';
const DEV_PASS = 'Sosna-Wybor-2026!';

interface SeededTask {
  id: string;
  code: string;
  title: string;
}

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
  throw new Error(`Serwer E2E P126 nie odpowiedział na ${baseUrl}/api/health`);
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

async function loginThroughUi(
  page: Page,
  baseUrl: string,
  email: string,
  password: string
): Promise<void> {
  await page.goto(baseUrl);
  await expect(page.getByRole('button', { name: 'Zaloguj do pracowni' })).toBeVisible();
  await page.getByLabel(/Adres e-mail/i).fill(email);
  await page.getByLabel(/Hasło dostępu/i).fill(password);
  await page.getByRole('button', { name: 'Zaloguj do pracowni' }).click();
  await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
}

async function fetchStateTasks(baseUrl: string, cookie: string): Promise<Array<Record<string, unknown>>> {
  const res = await fetch(`${baseUrl}/api/state`, {
    headers: { Cookie: cookie },
  });
  if (!res.ok) throw new Error(`GET /api/state failed: ${res.status}`);
  const data = (await res.json()) as { state?: { tasks?: Array<Record<string, unknown>> } };
  return data.state?.tasks ?? [];
}

async function fetchTrashCodes(baseUrl: string, cookie: string): Promise<string[]> {
  const res = await fetch(`${baseUrl}/api/trash`, {
    headers: { Cookie: cookie },
  });
  if (!res.ok) throw new Error(`GET /api/trash failed: ${res.status}`);
  const data = (await res.json()) as { items?: Array<{ code?: string }> };
  return (data.items ?? []).map((item) => item.code || '');
}

async function createTask(
  baseUrl: string,
  cookie: string,
  payload: Record<string, unknown>
): Promise<SeededTask> {
  const res = await fetch(`${baseUrl}/api/tasks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`POST /api/tasks failed (${res.status}): ${body}`);
  }
  const task = (await res.json()).task as SeededTask;
  return { id: task.id, code: task.code, title: task.title };
}

test.describe.serial('P126: Wybór podzadań i zadań blokowanych przy anulowaniu i usuwaniu (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let adminCookie = '';

  // Scenariusz 1: częściowe anulowanie (rodzic + 3 podzadania + 1 zależne)
  let cancelParent!: SeededTask;
  let cancelSub1!: SeededTask;
  let cancelSub2!: SeededTask;
  let cancelSub3!: SeededTask;
  let cancelDep!: SeededTask;

  // Scenariusz 2: anulowanie razem z zadaniem zależnym
  let withDepParent!: SeededTask;
  let withDepSub!: SeededTask;
  let withDepTarget!: SeededTask;

  // Scenariusz 3: anulowanie z odblokowaniem niezaznaczonego zależnego
  let unblockParent!: SeededTask;
  let unblockDep!: SeededTask;

  // Scenariusz 4: usuwanie (admin częściowe -> potem całość) i brak przycisku dla nie-admina
  let deleteParent!: SeededTask;
  let deleteSub1!: SeededTask;
  let deleteSub2!: SeededTask;
  let deleteSub3!: SeededTask;
  let deleteDep!: SeededTask;

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p126-'));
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
        name: 'Administrator P126',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);
    adminCookie = extractCookie(setupRes);
    const adminId = (await setupRes.json()).user.id as string;

    const devRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projektant P126',
        email: DEV_EMAIL,
        password: DEV_PASS,
        role: 'developer',
        department: 'Architektura',
      }),
    });
    if (!devRes.ok) throw new Error(`create Dev failed: ${devRes.status}`);
    const devId = (await devRes.json()).user.id as string;

    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt P126 E2E',
        key: 'P126',
        ownerId: adminId,
        memberIds: [adminId, devId],
        status: 'active',
        priority: 'normal',
      }),
    });
    if (!projRes.ok) throw new Error(`create project failed: ${projRes.status}`);
    const projectId = (await projRes.json()).project.id as string;

    const todayIso = new Date().toISOString().slice(0, 10);

    // Scenariusz 1: rodzic + 3 podzadania + 1 zależne
    cancelParent = await createTask(baseUrl, adminCookie, {
      projectId,
      title: 'Rodzic częściowe anulowanie',
      status: 'in_progress',
      startDate: todayIso,
      dueDate: todayIso,
      durationDays: 5,
      assigneeId: devId,
    });
    cancelSub1 = await createTask(baseUrl, adminCookie, {
      projectId,
      parentId: cancelParent.id,
      title: 'Podzadanie A zostaje',
      status: 'in_progress',
      progress: 60,
      startDate: todayIso,
      dueDate: todayIso,
      durationDays: 2,
      assigneeId: devId,
    });
    cancelSub2 = await createTask(baseUrl, adminCookie, {
      projectId,
      parentId: cancelParent.id,
      title: 'Podzadanie B anulować',
      status: 'to_do',
      progress: 0,
      startDate: todayIso,
      dueDate: todayIso,
      durationDays: 2,
      assigneeId: devId,
    });
    cancelSub3 = await createTask(baseUrl, adminCookie, {
      projectId,
      parentId: cancelParent.id,
      title: 'Podzadanie C anulować',
      status: 'to_do',
      progress: 0,
      startDate: todayIso,
      dueDate: todayIso,
      durationDays: 2,
      assigneeId: devId,
    });
    cancelDep = await createTask(baseUrl, adminCookie, {
      projectId,
      title: 'Zależne od częściowego',
      status: 'blocked',
      startDate: todayIso,
      dueDate: todayIso,
      durationDays: 2,
      assigneeId: devId,
      blockingTaskIds: [cancelParent.id],
      dependencies: [cancelParent.id],
    });

    // Scenariusz 2: anulowanie razem z zależnym
    withDepParent = await createTask(baseUrl, adminCookie, {
      projectId,
      title: 'Rodzic anulowany z zależnym',
      status: 'in_progress',
      startDate: todayIso,
      dueDate: todayIso,
      durationDays: 3,
      assigneeId: devId,
    });
    withDepSub = await createTask(baseUrl, adminCookie, {
      projectId,
      parentId: withDepParent.id,
      title: 'Podzadanie z zależnym',
      status: 'to_do',
      startDate: todayIso,
      dueDate: todayIso,
      durationDays: 1,
      assigneeId: devId,
    });
    withDepTarget = await createTask(baseUrl, adminCookie, {
      projectId,
      title: 'Zależne do wspólnego anulowania',
      status: 'blocked',
      startDate: todayIso,
      dueDate: todayIso,
      durationDays: 2,
      assigneeId: devId,
      blockingTaskIds: [withDepParent.id],
      dependencies: [withDepParent.id],
    });

    // Scenariusz 3: odblokowanie niezaznaczonego zależnego
    unblockParent = await createTask(baseUrl, adminCookie, {
      projectId,
      title: 'Rodzic do odblokowania zależnego',
      status: 'in_progress',
      startDate: todayIso,
      dueDate: todayIso,
      durationDays: 2,
      assigneeId: devId,
    });
    unblockDep = await createTask(baseUrl, adminCookie, {
      projectId,
      title: 'Zależne do odblokowania',
      status: 'blocked',
      startDate: todayIso,
      dueDate: todayIso,
      durationDays: 2,
      assigneeId: devId,
      blockingTaskIds: [unblockParent.id],
      dependencies: [unblockParent.id],
    });

    // Scenariusz 4: usuwanie (admin) + brak Usuń dla nie-admina
    deleteParent = await createTask(baseUrl, adminCookie, {
      projectId,
      title: 'Rodzic do usunięcia',
      status: 'in_progress',
      startDate: todayIso,
      dueDate: todayIso,
      durationDays: 5,
      assigneeId: devId,
    });
    deleteSub1 = await createTask(baseUrl, adminCookie, {
      projectId,
      parentId: deleteParent.id,
      title: 'Podzadanie usuwanie zostaje',
      status: 'to_do',
      startDate: todayIso,
      dueDate: todayIso,
      durationDays: 2,
      assigneeId: devId,
    });
    deleteSub2 = await createTask(baseUrl, adminCookie, {
      projectId,
      parentId: deleteParent.id,
      title: 'Podzadanie usuwanie 1',
      status: 'to_do',
      startDate: todayIso,
      dueDate: todayIso,
      durationDays: 2,
      assigneeId: devId,
    });
    deleteSub3 = await createTask(baseUrl, adminCookie, {
      projectId,
      parentId: deleteParent.id,
      title: 'Podzadanie usuwanie 2',
      status: 'to_do',
      startDate: todayIso,
      dueDate: todayIso,
      durationDays: 2,
      assigneeId: devId,
    });
    deleteDep = await createTask(baseUrl, adminCookie, {
      projectId,
      title: 'Zależne od usuwanego',
      status: 'blocked',
      startDate: todayIso,
      dueDate: todayIso,
      durationDays: 2,
      assigneeId: devId,
      blockingTaskIds: [deleteParent.id],
      dependencies: [deleteParent.id],
    });
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill();
    }
    if (tempDataDir && fs.existsSync(tempDataDir)) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('Nie-admin nie widzi Usuń zadanie; częściowe anulowanie blokuje rodzica i przelicza postęp', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl, DEV_EMAIL, DEV_PASS);

    const mainNav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await mainNav.getByRole('button', { name: 'Zadania', exact: true }).click();

    const rowParent = page.locator(
      `[data-testid="task-list-row"][data-task-id="${cancelParent.id}"]`
    );
    await expect(rowParent).toBeVisible();

    // Nie-admin nie widzi przycisku Usuń zadanie
    await expect(
      rowParent.getByRole('button', { name: `Usuń zadanie ${cancelParent.code}` })
    ).toHaveCount(0);

    // Otwórz modal anulowania
    await rowParent.getByRole('button', { name: `Anuluj zadanie ${cancelParent.code}` }).click();
    const modal = page.locator('[data-testid="cancel-task-modal"][role="dialog"]');
    await expect(modal).toBeVisible();

    // Trzy grupy z role="group"
    const groupRoot = modal.locator('[data-testid="task-removal-group-root"][role="group"]');
    const groupSubs = modal.locator('[data-testid="task-removal-group-subtasks"][role="group"]');
    const groupDeps = modal.locator('[data-testid="task-removal-group-dependents"][role="group"]');
    await expect(groupRoot).toBeVisible();
    await expect(groupSubs).toBeVisible();
    await expect(groupDeps).toBeVisible();

    // Domyślny wybór: rodzic i 3 podzadania zaznaczone, zależne odznaczone
    await expect(modal.getByTestId(`task-removal-checkbox-${cancelParent.id}`)).toBeChecked();
    await expect(modal.getByTestId(`task-removal-checkbox-${cancelSub1.id}`)).toBeChecked();
    await expect(modal.getByTestId(`task-removal-checkbox-${cancelSub2.id}`)).toBeChecked();
    await expect(modal.getByTestId(`task-removal-checkbox-${cancelSub3.id}`)).toBeChecked();
    await expect(modal.getByTestId(`task-removal-checkbox-${cancelDep.id}`)).not.toBeChecked();

    // Grupa B: kliknięcie w tło nie zamyka modalu
    await modal.click({ position: { x: 8, y: 8 } });
    await expect(modal).toBeVisible();

    // Esc zamyka modal
    await page.keyboard.press('Escape');
    await expect(modal).toHaveCount(0);

    // Ponownie otwórz modal anulowania
    await rowParent.getByRole('button', { name: `Anuluj zadanie ${cancelParent.code}` }).click();
    await expect(modal).toBeVisible();

    // Odznaczenie 1 podzadania odznacza i blokuje rodzica + aria-checked="mixed"
    await modal.getByTestId(`task-removal-checkbox-${cancelSub1.id}`).uncheck();

    const parentChk = modal.getByTestId(`task-removal-checkbox-${cancelParent.id}`);
    await expect(parentChk).not.toBeChecked();
    await expect(parentChk).toBeDisabled();
    await expect(modal.getByTestId(`task-removal-reason-${cancelParent.id}`)).toContainText(
      `Zostaje, ponieważ zostaje jego podzadanie ${cancelSub1.code}`
    );

    await expect(modal.getByTestId('task-removal-group-toggle-subtasks')).toHaveAttribute(
      'aria-checked',
      'mixed'
    );

    const summary = modal.getByTestId('task-removal-summary');
    await expect(summary).toContainText('Zostanie anulowanych: 2, pozostaje: 3');
    await expect(summary).toContainText(
      `Zostaje, ponieważ zostaje jego podzadanie ${cancelSub1.code}`
    );

    // Audyt WCAG / AxeBuilder z listą wyboru (nested-interactive i label)
    const axeResults = await new AxeBuilder({ page })
      .include('[data-testid="cancel-task-modal"]')
      .withTags(['wcag2a', 'wcag2aa'])
      .withRules(['nested-interactive', 'label'])
      .analyze();
    expect(axeResults.violations).toEqual([]);

    // Powód + zatwierdzenie tylko 2 podzadań
    await modal.getByLabel(/Powód anulowania/i).fill('Częściowe ograniczenie zakresu');
    await modal.getByRole('button', { name: 'Anuluj zaznaczone (2)', exact: true }).click();
    await expect(modal).toHaveCount(0);

    const toast = page.locator('[data-testid="notification-toast"][role="status"]');
    await expect(toast).toBeVisible();
    await expect(toast).toContainText(/Anulowano 2, odblokowano \d+, przesunięto \d+ terminów/);

    // Sprawdź stan w API: 2 podzadania anulowane, rodzic aktywny z przeliczonym postępem (60%)
    const tasks = await fetchStateTasks(baseUrl, adminCookie);
    const parentAfter = tasks.find((t) => t.id === cancelParent.id);
    const sub1After = tasks.find((t) => t.id === cancelSub1.id);
    const sub2After = tasks.find((t) => t.id === cancelSub2.id);
    const sub3After = tasks.find((t) => t.id === cancelSub3.id);

    expect(parentAfter?.status).not.toBe('cancelled');
    expect(parentAfter?.progress).toBe(60);
    expect(sub1After?.status).toBe('in_progress');
    expect(sub2After?.status).toBe('cancelled');
    expect(sub3After?.status).toBe('cancelled');

    await page.getByRole('button', { name: 'Wyloguj się z systemu' }).click();
  });

  test('Anulowanie z zaznaczonym zadaniem zależnym oraz odblokowanie niezaznaczonego zależnego', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl, DEV_EMAIL, DEV_PASS);

    const mainNav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await mainNav.getByRole('button', { name: 'Zadania', exact: true }).click();

    // 1. Zaznacz zależne -> anuluje się razem z rodzicem i podzadaniem
    const rowWithDep = page.locator(
      `[data-testid="task-list-row"][data-task-id="${withDepParent.id}"]`
    );
    await expect(rowWithDep).toBeVisible();
    await rowWithDep.getByRole('button', { name: `Anuluj zadanie ${withDepParent.code}` }).click();

    const modal = page.locator('[data-testid="cancel-task-modal"][role="dialog"]');
    await expect(modal).toBeVisible();
    await modal.getByTestId(`task-removal-checkbox-${withDepTarget.id}`).check();
    await expect(modal.getByTestId('task-removal-summary')).toContainText(
      'Zostanie anulowanych: 3, pozostaje: 0'
    );
    await modal.getByRole('button', { name: 'Anuluj zaznaczone (3)', exact: true }).click();
    await expect(modal).toHaveCount(0);

    const toast = page.locator('[data-testid="notification-toast"][role="status"]');
    await expect(toast).toContainText(/Anulowano 3, odblokowano 0, przesunięto \d+ terminów/);

    let tasks = await fetchStateTasks(baseUrl, adminCookie);
    expect(tasks.find((t) => t.id === withDepParent.id)?.status).toBe('cancelled');
    expect(tasks.find((t) => t.id === withDepSub.id)?.status).toBe('cancelled');
    const cancelledDep = tasks.find((t) => t.id === withDepTarget.id);
    expect(cancelledDep?.status).toBe('cancelled');
    expect(cancelledDep?.cancelledWithParentId).toBeFalsy();

    // 2. Pozostaw zależne odznaczone -> zostaje odblokowane do „Do zrobienia”
    const rowUnblock = page.locator(
      `[data-testid="task-list-row"][data-task-id="${unblockParent.id}"]`
    );
    await expect(rowUnblock).toBeVisible();
    await rowUnblock
      .getByRole('button', { name: `Anuluj zadanie ${unblockParent.code}` })
      .click();
    await expect(modal).toBeVisible();
    await expect(modal.getByTestId(`task-removal-checkbox-${unblockDep.id}`)).not.toBeChecked();
    await expect(modal.getByTestId('task-removal-summary')).toContainText(
      'Niezaznaczone zadania zależne zostaną odblokowane.'
    );
    await modal.getByRole('button', { name: 'Anuluj zaznaczone (1)', exact: true }).click();
    await expect(modal).toHaveCount(0);

    await expect(toast).toContainText(/Anulowano 1, odblokowano 1, przesunięto \d+ terminów/);

    const rowUnblockDep = page.locator(
      `[data-testid="task-list-row"][data-task-id="${unblockDep.id}"]`
    );
    await expect(rowUnblockDep).toBeVisible();
    await expect(rowUnblockDep).toContainText('Do zrobienia');

    tasks = await fetchStateTasks(baseUrl, adminCookie);
    expect(tasks.find((t) => t.id === unblockDep.id)?.status).toBe('to_do');

    await page.getByRole('button', { name: 'Wyloguj się z systemu' }).click();
  });

  test('Administrator usuwa wybrane podzadania (rodzic zostaje), a następnie całe drzewo do kosza', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS);

    const mainNav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await mainNav.getByRole('button', { name: 'Zadania', exact: true }).click();

    const rowParent = page.locator(
      `[data-testid="task-list-row"][data-task-id="${deleteParent.id}"]`
    );
    await expect(rowParent).toBeVisible();

    // Otwórz modal usuwania
    await rowParent.getByRole('button', { name: `Usuń zadanie ${deleteParent.code}` }).click();
    const modal = page.locator('[data-testid="delete-task-modal"][role="dialog"]');
    await expect(modal).toBeVisible();

    // Audyt WCAG / AxeBuilder z listą wyboru
    const axeResults = await new AxeBuilder({ page })
      .include('[data-testid="delete-task-modal"]')
      .withTags(['wcag2a', 'wcag2aa'])
      .withRules(['nested-interactive', 'label'])
      .analyze();
    expect(axeResults.violations).toEqual([]);

    // Grupa B: tło nie zamyka okna
    await modal.click({ position: { x: 8, y: 8 } });
    await expect(modal).toBeVisible();

    // Odznaczenie 1 podzadania odznacza i blokuje rodzica
    await modal.getByTestId(`task-removal-checkbox-${deleteSub1.id}`).uncheck();
    const parentChk = modal.getByTestId(`task-removal-checkbox-${deleteParent.id}`);
    await expect(parentChk).not.toBeChecked();
    await expect(parentChk).toBeDisabled();
    await expect(modal.getByTestId(`task-removal-reason-${deleteParent.id}`)).toContainText(
      `Zostaje, ponieważ zostaje jego podzadanie ${deleteSub1.code}`
    );

    // Usuń tylko 2 zaznaczone podzadania
    await modal.getByRole('button', { name: 'Usuń zaznaczone (2)', exact: true }).click();
    await expect(modal).toHaveCount(0);

    const toast = page.locator('[data-testid="notification-toast"][role="status"]');
    await expect(toast).toContainText(/Usunięto 2, odblokowano \d+, przesunięto \d+ terminów/);

    let trashCodes = await fetchTrashCodes(baseUrl, adminCookie);
    expect(trashCodes).toContain(deleteSub2.code);
    expect(trashCodes).toContain(deleteSub3.code);
    expect(trashCodes).not.toContain(deleteParent.code);
    expect(trashCodes).not.toContain(deleteSub1.code);

    // Ponowne otwarcie modalu usuwania: zaznacza rodzica i pozostałe podzadanie (zależne odznaczone)
    await rowParent.getByRole('button', { name: `Usuń zadanie ${deleteParent.code}` }).click();
    await expect(modal).toBeVisible();
    await expect(modal.getByTestId(`task-removal-checkbox-${deleteParent.id}`)).toBeChecked();
    await expect(modal.getByTestId(`task-removal-checkbox-${deleteSub1.id}`)).toBeChecked();
    await expect(modal.getByTestId(`task-removal-checkbox-${deleteDep.id}`)).not.toBeChecked();
    await expect(modal.getByTestId('task-removal-summary')).toContainText(
      'Zostanie usuniętych: 2, pozostaje: 1'
    );

    await modal.getByRole('button', { name: 'Usuń zaznaczone (2)', exact: true }).click();
    await expect(modal).toHaveCount(0);

    await expect(toast).toContainText(/Usunięto 2, odblokowano 1, przesunięto \d+ terminów/);

    trashCodes = await fetchTrashCodes(baseUrl, adminCookie);
    expect(trashCodes).toContain(deleteParent.code);
    expect(trashCodes).toContain(deleteSub1.code);
    expect(trashCodes).not.toContain(deleteDep.code);

    const tasks = await fetchStateTasks(baseUrl, adminCookie);
    expect(tasks.find((t) => t.id === deleteDep.id)?.status).toBe('to_do');
  });
});
