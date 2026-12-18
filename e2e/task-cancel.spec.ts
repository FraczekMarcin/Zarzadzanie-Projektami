import { test, expect, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p120.e2e@example.pl';
const ADMIN_PASS = 'Katedra-Anulowanie-2026!';
const DEV_A_EMAIL = 'deva.p120.e2e@example.pl';
const DEV_A_PASS = 'Sosna-Anulowanie-2026!';
const DEV_B_EMAIL = 'devb.p120.e2e@example.pl';
const DEV_B_PASS = 'Brzoza-Anulowanie-2026!';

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
  throw new Error(`Serwer E2E P120 nie odpowiedział na ${baseUrl}/api/health`);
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

test.describe.serial('P120: Interfejs anulowania i przywracania zadań (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';

  let taskMainId = '';
  let taskMainCode = '';
  let taskDependentId = '';
  let taskDependentCode = '';
  let taskParentId = '';
  let taskParentCode = '';
  let taskChildId = '';
  let taskChildCode = '';
  let taskDoneId = '';
  let taskDoneCode = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p120-'));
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
        name: 'Administrator P120',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);
    const adminCookie = extractCookie(setupRes);
    const adminId = (await setupRes.json()).user.id as string;

    const devARes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projektant Przypisany P120',
        email: DEV_A_EMAIL,
        password: DEV_A_PASS,
        role: 'developer',
        department: 'Architektura',
      }),
    });
    if (!devARes.ok) throw new Error(`create DevA failed: ${devARes.status}`);
    const devAId = (await devARes.json()).user.id as string;

    const devBRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projektant Nieprzypisany P120',
        email: DEV_B_EMAIL,
        password: DEV_B_PASS,
        role: 'developer',
        department: 'Konstrukcja',
      }),
    });
    if (!devBRes.ok) throw new Error(`create DevB failed: ${devBRes.status}`);
    const devBId = (await devBRes.json()).user.id as string;

    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt P120 E2E',
        key: 'P120',
        ownerId: adminId,
        memberIds: [adminId, devAId, devBId],
        status: 'active',
        priority: 'normal',
      }),
    });
    if (!projRes.ok) throw new Error(`create project failed: ${projRes.status}`);
    const projectId = (await projRes.json()).project.id as string;

    const todayIso = new Date().toISOString().slice(0, 10);

    const mainRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId,
        title: 'Zadanie główne do anulowania',
        status: 'in_progress',
        priority: 'high',
        isOfficialDeadline: true,
        startDate: todayIso,
        dueDate: todayIso,
        durationDays: 3,
        assigneeId: devAId,
      }),
    });
    if (!mainRes.ok) throw new Error(`create taskMain failed: ${mainRes.status}`);
    const mainTask = (await mainRes.json()).task;
    taskMainId = mainTask.id;
    taskMainCode = mainTask.code;

    const depRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId,
        title: 'Zadanie zależne od głównego',
        status: 'blocked',
        startDate: todayIso,
        dueDate: todayIso,
        durationDays: 2,
        assigneeId: devAId,
        blockingTaskIds: [taskMainId],
        dependencies: [taskMainId],
      }),
    });
    if (!depRes.ok) throw new Error(`create taskDependent failed: ${depRes.status}`);
    const depTask = (await depRes.json()).task;
    taskDependentId = depTask.id;
    taskDependentCode = depTask.code;

    const parentRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId,
        title: 'Zadanie nadrzędne kaskady',
        status: 'in_progress',
        startDate: todayIso,
        dueDate: todayIso,
        durationDays: 4,
        assigneeId: devAId,
      }),
    });
    if (!parentRes.ok) throw new Error(`create taskParent failed: ${parentRes.status}`);
    const parentTask = (await parentRes.json()).task;
    taskParentId = parentTask.id;
    taskParentCode = parentTask.code;

    const childRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId,
        parentId: taskParentId,
        title: 'Podzadanie kaskady',
        status: 'to_do',
        startDate: todayIso,
        dueDate: todayIso,
        durationDays: 2,
        assigneeId: devAId,
      }),
    });
    if (!childRes.ok) throw new Error(`create taskChild failed: ${childRes.status}`);
    const childTask = (await childRes.json()).task;
    taskChildId = childTask.id;
    taskChildCode = childTask.code;

    const doneRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId,
        title: 'Zadanie już ukończone',
        status: 'done',
        progress: 100,
        startDate: todayIso,
        dueDate: todayIso,
        durationDays: 1,
        assigneeId: devAId,
      }),
    });
    if (!doneRes.ok) throw new Error(`create taskDone failed: ${doneRes.status}`);
    const doneTask = (await doneRes.json()).task;
    taskDoneId = doneTask.id;
    taskDoneCode = doneTask.code;
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill();
    }
    if (tempDataDir && fs.existsSync(tempDataDir)) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('Nieprzypisany projektant nie widzi przycisku Anuluj zadanie ani Usuń zadanie', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl, DEV_B_EMAIL, DEV_B_PASS);

    const mainNav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await mainNav.getByRole('button', { name: 'Zadania', exact: true }).click();

    const rowMain = page.locator(
      `[data-testid="task-list-row"][data-task-id="${taskMainId}"]`
    );
    await expect(rowMain).toBeVisible();
    await expect(
      rowMain.getByRole('button', { name: `Anuluj zadanie ${taskMainCode}` })
    ).toHaveCount(0);
    await expect(
      rowMain.getByRole('button', { name: `Usuń zadanie ${taskMainCode}` })
    ).toHaveCount(0);

    await rowMain.locator('button').first().click();
    const drawer = page.locator('[role="dialog"]').filter({ hasText: taskMainCode });
    await expect(drawer).toBeVisible();
    await expect(
      drawer.getByRole('button', { name: `Anuluj zadanie ${taskMainCode}` })
    ).toHaveCount(0);
    await expect(drawer.getByRole('button', { name: /Usuń zadanie/i })).toHaveCount(0);

    await drawer.getByRole('button', { name: 'Zamknij szczegóły zadania' }).click();
    await page.getByRole('button', { name: 'Wyloguj się z systemu' }).click();
  });

  test('Przypisany użytkownik anuluje z powodem, sprawdza widoki, dostępność WCAG, filtr i przywraca zadanie', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl, DEV_A_EMAIL, DEV_A_PASS);

    const mainNav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await mainNav.getByRole('button', { name: 'Zadania', exact: true }).click();

    // Ukończone zadanie nie ma przycisku Anuluj zadanie
    await page.getByRole('button', { name: 'Wszystkie' }).click();
    const rowDone = page.locator(
      `[data-testid="task-list-row"][data-task-id="${taskDoneId}"]`
    );
    await expect(rowDone).toBeVisible();
    await expect(
      rowDone.getByRole('button', { name: `Anuluj zadanie ${taskDoneCode}` })
    ).toHaveCount(0);
    await page.getByRole('button', { name: 'Aktywne' }).click();

    // Zadanie główne przypisane do Dev A ma przycisk Anuluj zadanie, ale bez Usuń zadanie (nie-admin)
    const rowMain = page.locator(
      `[data-testid="task-list-row"][data-task-id="${taskMainId}"]`
    );
    await expect(rowMain).toBeVisible();
    const rowCancelBtn = rowMain.getByRole('button', {
      name: `Anuluj zadanie ${taskMainCode}`,
    });
    await expect(rowCancelBtn).toBeVisible();
    await expect(
      rowMain.getByRole('button', { name: `Usuń zadanie ${taskMainCode}` })
    ).toHaveCount(0);

    // Otwórz modal anulowania i sprawdź zachowanie Grupy B (tło nie zamyka okna)
    await rowCancelBtn.click();
    const cancelModal = page.locator('[data-testid="cancel-task-modal"][role="dialog"]');
    await expect(cancelModal).toBeVisible();
    await expect(cancelModal).toContainText(`[${taskMainCode}]`);
    await expect(cancelModal).toContainText('Zostaną odblokowane: 1');

    // Kliknięcie poza panelem (tło modalu) NIE zamyka okna
    await cancelModal.click({ position: { x: 8, y: 8 } });
    await expect(cancelModal).toBeVisible();

    // Zamknięcie przyciskiem Zamknij bez zmian
    await cancelModal.getByRole('button', { name: 'Zamknij', exact: true }).click();
    await expect(cancelModal).toHaveCount(0);

    // Ponowne otwarcie, wpisanie powodu i audyt axe WCAG AA
    await rowCancelBtn.click();
    await expect(cancelModal).toBeVisible();
    const reasonText = 'Zmiana zakresu umowy z inwestorem';
    await cancelModal.getByLabel(/Powód anulowania/i).fill(reasonText);
    await expect(cancelModal.getByTestId('cancel-reason-counter')).toHaveText(
      `${reasonText.length}/300`
    );

    const axeCancelModal = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    expect(axeCancelModal.violations).toEqual([]);

    await cancelModal.getByRole('button', { name: 'Anuluj zadanie', exact: true }).click();
    await expect(cancelModal).toHaveCount(0);

    const toast = page.locator('[data-testid="notification-toast"][role="status"]');
    await expect(toast).toBeVisible();
    await expect(toast).toContainText(`Anulowano [${taskMainCode}]`);
    await expect(toast).toContainText('Odblokowano 1');

    // Anulowane zadanie pozostaje na liście z data-cancelled="true", bez mrugania, przekreślone
    await expect(rowMain).toBeVisible();
    await expect(rowMain).toHaveAttribute('data-cancelled', 'true');
    await expect(rowMain).toContainText('Anulowane');
    await expect(rowMain).not.toHaveClass(/animate-official-deadline/);

    // Zadanie zależne zostało odblokowane
    const rowDep = page.locator(
      `[data-testid="task-list-row"][data-task-id="${taskDependentId}"]`
    );
    await expect(rowDep).toBeVisible();
    await expect(rowDep).toContainText(taskDependentCode);
    await expect(rowDep).toContainText('Do zrobienia');

    const axeList = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
    expect(axeList.violations).toEqual([]);

    // Szuflada zadania anulowanego: baner, tryb tylko do odczytu, brak usuwania (dev), obecne Przywróć
    await rowMain.locator('button').first().click();
    const drawer = page.locator('[role="dialog"]').filter({ hasText: taskMainCode });
    await expect(drawer).toBeVisible();
    const banner = drawer.getByTestId('task-cancelled-banner');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('Zadanie anulowane');
    await expect(banner).toContainText('Zmiana zakresu umowy z inwestorem');
    await expect(drawer.getByRole('button', { name: 'Edytuj' })).toBeDisabled();
    await expect(drawer.getByRole('button', { name: /Usuń zadanie/i })).toHaveCount(0);
    await expect(
      drawer.getByRole('button', { name: `Przywróć zadanie ${taskMainCode}` })
    ).toBeVisible();

    const axeDrawer = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
    expect(axeDrawer.violations).toEqual([]);

    await drawer.getByRole('button', { name: 'Zamknij szczegóły zadania' }).click();
    await expect(drawer).toHaveCount(0);

    // Kanban: kolumna Anulowane tylko do odczytu bez menu Przenieś do…
    await mainNav.getByRole('button', { name: 'Tablica Kanban', exact: true }).click();
    const cancelledColumn = page.getByTestId('kanban-column-cancelled');
    await expect(cancelledColumn).toBeVisible();
    const cancelledKanbanCard = cancelledColumn.locator(
      `[data-testid="kanban-card"][data-cancelled="true"]`
    );
    await expect(cancelledKanbanCard).toContainText(taskMainCode);
    await expect(cancelledKanbanCard.getByRole('button', { name: 'Przenieś do…' })).toHaveCount(0);

    const axeKanban = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
    expect(axeKanban.violations).toEqual([]);

    // Gantt: zadanie anulowane widoczne oraz skan axe
    await mainNav.getByRole('button', { name: 'Harmonogram Gantta', exact: true }).click();
    await expect(page.locator('[data-cancelled="true"]').first()).toBeVisible();
    const axeGantt = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
    expect(axeGantt.violations).toEqual([]);

    // Przełącznik „Pokaż anulowane” zapisuje stan w localStorage i ukrywa/pokazuje zadanie
    await mainNav.getByRole('button', { name: 'Zadania', exact: true }).click();
    const toggle = page.getByTestId('toggle-show-cancelled-tasks');
    await expect(toggle).toBeChecked();
    await toggle.uncheck();
    await expect(rowMain).toHaveCount(0);

    await page.reload();
    await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
    await mainNav.getByRole('button', { name: 'Zadania', exact: true }).click();
    await expect(page.getByTestId('toggle-show-cancelled-tasks')).not.toBeChecked();
    await expect(rowMain).toHaveCount(0);

    await page.getByTestId('toggle-show-cancelled-tasks').check();
    await expect(rowMain).toBeVisible();

    // Przywracanie zadania głównego
    await rowMain.getByRole('button', { name: `Przywróć zadanie ${taskMainCode}` }).click();
    const restoreModal = page.locator('[data-testid="restore-task-modal"][role="dialog"]');
    await expect(restoreModal).toBeVisible();
    await restoreModal.getByRole('button', { name: 'Przywróć zadanie', exact: true }).click();
    await expect(restoreModal).toHaveCount(0);
    await expect(rowMain).not.toHaveAttribute('data-cancelled', 'true');
    await expect(rowMain).toContainText('Do zrobienia');

    // Kaskadowe anulowanie rodzica i próba przywrócenia dziecka przed rodzicem (błąd serwera w modalu)
    const rowParent = page.locator(
      `[data-testid="task-list-row"][data-task-id="${taskParentId}"]`
    );
    await rowParent.getByRole('button', { name: `Anuluj zadanie ${taskParentCode}` }).click();
    await expect(cancelModal).toBeVisible();
    await expect(cancelModal).toContainText('Podzadania do anulowania razem z zadaniem: 1');
    await cancelModal.getByRole('button', { name: 'Anuluj zadanie', exact: true }).click();
    await expect(cancelModal).toHaveCount(0);

    const rowChild = page.locator(
      `[data-testid="task-list-row"][data-task-id="${taskChildId}"]`
    );
    await expect(rowChild).toHaveAttribute('data-cancelled', 'true');

    await rowChild.getByRole('button', { name: `Przywróć zadanie ${taskChildCode}` }).click();
    await expect(restoreModal).toBeVisible();
    await expect(restoreModal).toContainText('Najpierw przywróć zadanie nadrzędne');
    await restoreModal.getByRole('button', { name: 'Przywróć zadanie', exact: true }).click();

    // Błąd inline role="alert" wewnątrz modalu bez jego zamknięcia
    await expect(restoreModal.locator('[role="alert"]')).toBeVisible();
    await restoreModal.getByRole('button', { name: 'Zamknij', exact: true }).click();
    await expect(restoreModal).toHaveCount(0);

    // Przywrócenie rodzica przywraca również podzadanie
    await rowParent.getByRole('button', { name: `Przywróć zadanie ${taskParentCode}` }).click();
    await expect(restoreModal).toBeVisible();
    await expect(restoreModal).toContainText(
      'Podzadania anulowane razem z tym zadaniem do przywrócenia: 1'
    );
    await restoreModal.getByRole('button', { name: 'Przywróć zadanie', exact: true }).click();
    await expect(restoreModal).toHaveCount(0);
    await expect(rowParent).not.toHaveAttribute('data-cancelled', 'true');
    await expect(rowChild).not.toHaveAttribute('data-cancelled', 'true');

    await page.getByRole('button', { name: 'Wyloguj się z systemu' }).click();
  });

  test('Administrator widzi zarówno Anuluj zadanie jak i Usuń zadanie oraz podpis stanu w Ustawieniach', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS);

    const mainNav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await mainNav.getByRole('button', { name: 'Zadania', exact: true }).click();

    const rowMain = page.locator(
      `[data-testid="task-list-row"][data-task-id="${taskMainId}"]`
    );
    await expect(rowMain).toBeVisible();
    await rowMain.locator('button').first().click();

    const drawer = page.locator('[role="dialog"]').filter({ hasText: taskMainCode });
    await expect(drawer).toBeVisible();
    await expect(
      drawer.getByRole('button', { name: `Anuluj zadanie ${taskMainCode}` })
    ).toBeVisible();
    await expect(
      drawer.getByRole('button', { name: `Usuń zadanie ${taskMainCode}` })
    ).toBeVisible();
    await drawer.getByRole('button', { name: 'Zamknij szczegóły zadania' }).click();

    // Ustawienia -> Zmienne & Terminy -> podpis dla stanu Anulowane
    await page.getByRole('button', { name: 'Ustawienia systemu' }).click();
    const settingsDialog = page.getByRole('dialog', { name: /Ustawienia Pracowni/i });
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.getByRole('tab', { name: /Zmienne & Terminy/i }).click();
    await expect(settingsDialog.getByText('Ustawiany tylko akcją Anuluj zadanie')).toBeVisible();
  });
});
