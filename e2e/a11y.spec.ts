import { test, expect, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_NAME = 'Administrator A11y';
const ADMIN_EMAIL = 'a11y.admin@example.pl';
const ADMIN_DEPT = 'Architektura';
const ADMIN_PASS = 'Katedra-Projekt-2026!';

const REPORT_PATH = path.resolve(process.cwd(), 'test-results', 'a11y-report.json');
const AXE_TAGS = ['wcag2a', 'wcag2aa'];

type ThemeKind = 'light' | 'dark';

interface A11yViolationNodeSummary {
  target: string[];
  failureSummary?: string;
}

interface A11yViolationEntry {
  id: string;
  impact: string;
  description: string;
  help: string;
  helpUrl: string;
  tags: string[];
  nodesCount: number;
  nodes: A11yViolationNodeSummary[];
}

interface A11yViewScanResult {
  view: string;
  label: string;
  theme: ThemeKind;
  totalViolations: number;
  seriousAndCriticalCount: number;
  violations: A11yViolationEntry[];
}

const SETTINGS_TABS: Array<{ key: string; name: string }> = [
  { key: 'settings-theme', name: 'Wygląd & Motyw' },
  { key: 'settings-variables', name: 'Zmienne & Terminy' },
  { key: 'settings-clients', name: 'Zamawiający' },
  { key: 'settings-templates', name: 'Szablony projektów' },
  { key: 'settings-companies', name: 'Firmy' },
  { key: 'settings-contractors', name: 'Kontrahenci' },
  { key: 'settings-users', name: 'Użytkownicy & Zgody' },
  { key: 'settings-permissions', name: 'Uprawnienia' },
  { key: 'settings-security', name: 'Dziennik bezpieczeństwa' },
  { key: 'settings-smtp', name: 'Poczta (SMTP)' },
  { key: 'settings-notifications', name: 'Powiadomienia' },
  { key: 'settings-access', name: 'Dostęp i sesje' },
  { key: 'settings-update', name: 'Aktualizacje' },
  { key: 'settings-docker', name: 'Wdrożenie Docker' },
  { key: 'settings-backup', name: 'Kopie Zapasowe' },
  { key: 'settings-calendar', name: 'Kalendarz Google' },
];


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
      if (res.ok) {
        return;
      }
    } catch {
      // Serwer jeszcze się uruchamia
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Izolowany serwer testowy A11y nie odpowiedział na ${baseUrl}/api/health`);
}

async function applyThemeForPage(page: Page, theme: ThemeKind): Promise<void> {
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

async function loginThroughUi(page: Page, baseUrl: string, theme: ThemeKind): Promise<void> {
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

async function scanView(
  page: Page,
  results: A11yViewScanResult[],
  view: string,
  label: string,
  theme: ThemeKind
): Promise<void> {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const analysis = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const violations: A11yViolationEntry[] = analysis.violations.map((v) => ({
    id: v.id,
    impact: v.impact || 'minor',
    description: v.description,
    help: v.help,
    helpUrl: v.helpUrl,
    tags: v.tags,
    nodesCount: v.nodes.length,
    nodes: v.nodes.slice(0, 10).map((n) => ({
      target: n.target.map((t) => String(t)),
      failureSummary: n.failureSummary,
    })),
  }));

  const seriousAndCriticalCount = violations.filter(
    (v) => v.impact === 'serious' || v.impact === 'critical'
  ).length;

  results.push({
    view,
    label,
    theme,
    totalViolations: violations.length,
    seriousAndCriticalCount,
    violations,
  });

  if (violations.length > 0) {
    const summaryList = violations.map((v) => `${v.id}[${v.impact}:${v.nodesCount}]`).join(', ');
    console.log(`[a11y][${theme}][${view}] Naruszenia (${violations.length}): ${summaryList}`);
  } else {
    console.log(`[a11y][${theme}][${view}] Brak naruszeń WCAG 2.x A/AA`);
  }
}

interface PageMonitor {
  consoleErrors: string[];
  pageErrors: string[];
  assertClean: () => Promise<void>;
}

async function attachErrorMonitor(page: Page): Promise<PageMonitor> {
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
    consoleErrors,
    pageErrors,
    assertClean: async () => {
      const cspViolations = await page.evaluate(() => {
        const win = window as unknown as { __cspViolations?: string[] };
        return win.__cspViolations || [];
      });
      expect(consoleErrors, 'Błędy konsoli przeglądarki').toEqual([]);
      expect(pageErrors, 'Nieobsłużone wyjątki pageerror').toEqual([]);
      expect(cspViolations, 'Naruszenia Content-Security-Policy').toEqual([]);
    },
  };
}

function writeReport(results: A11yViewScanResult[]): void {
  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
  const totalViolations = results.reduce((sum, r) => sum + r.totalViolations, 0);
  const viewsWithViolations = results.filter((r) => r.totalViolations > 0).length;
  const seriousViolations = results.reduce(
    (sum, r) => sum + r.violations.filter((v) => v.impact === 'serious').length,
    0
  );
  const criticalViolations = results.reduce(
    (sum, r) => sum + r.violations.filter((v) => v.impact === 'critical').length,
    0
  );

  const payload = {
    generatedAt: new Date().toISOString(),
    strictMode: process.env.A11Y_STRICT === 'true',
    tags: AXE_TAGS,
    summary: {
      totalScans: results.length,
      viewsWithViolations,
      totalViolations,
      seriousViolations,
      criticalViolations,
    },
    results,
  };

  fs.writeFileSync(REPORT_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf-8');
}

test.describe.serial('Audyt dostępności WCAG 2.0/2.1 (A/AA) w trybie jasnym i ciemnym', () => {
  let serverProcess: ChildProcess | null = null;
  let dataDir = '';
  let baseUrl = '';
  const scanResults: A11yViewScanResult[] = [];

  test.beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-a11y-data-'));
    const port = await findFreePort();
    baseUrl = `http://localhost:${port}`;
    const appSecret = crypto.randomBytes(32).toString('hex');

    serverProcess = spawn('node', ['dist/server.js'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: 'production',
        PORT: String(port),
        DATA_DIR: dataDir,
        APP_SECRET: appSecret,
      },
      stdio: 'pipe',
    });

    await waitForServerReady(baseUrl);
  });

  test.afterAll(async () => {
    if (scanResults.length > 0) {
      writeReport(scanResults);
    }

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

  test('1) konfiguracja danych testowych oraz skan ekranu logowania w trybie jasnym i ciemnym', async ({ page }) => {
    test.setTimeout(120_000);
    const monitor = await attachErrorMonitor(page);
    await page.goto(baseUrl);
    await expect(page.getByRole('heading', { name: 'Kreator Konfiguracji Administratora' })).toBeVisible();

    await page.getByLabel(/Imię i Nazwisko Administratora/i).fill(ADMIN_NAME);
    await page.getByLabel(/Adres e-mail/i).fill(ADMIN_EMAIL);
    await page.getByLabel(/Dział \/ Rola w Pracowni/i).fill(ADMIN_DEPT);
    await page.getByLabel(/Hasło Administratora/i).fill(ADMIN_PASS);
    await page.getByLabel(/Powtórz hasło/i).fill(ADMIN_PASS);

    const setupResPromise = page.waitForResponse(
      (res) => res.url().includes('/api/auth/setup-admin') && res.request().method() === 'POST'
    );
    await page.getByRole('button', { name: 'Utwórz konto Administratora i przejdź do systemu' }).click();
    expect((await setupResPromise).status()).toBe(200);
    await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();

    // Utworzenie zamawiającego wymaganego w formularzu nowego projektu (P128)
    const clientSeedStatus = await page.evaluate(async () => {
      const res = await fetch('/api/clients', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Gmina Referencyjna A11y', kind: 'public' }),
      });
      return res.status;
    });
    expect(clientSeedStatus).toBe(201);

    // Utworzenie projektu oraz 2 zadań (jedno aktywne o priorytecie krytycznym, drugie przeniesione do kosza)
    const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
    await nav.getByRole('button', { name: 'Projekty', exact: true }).click();
    await page.getByRole('button', { name: 'Zarejestruj nowy projekt' }).click();
    const refProjectDialog = page.getByRole('dialog', { name: /Rejestracja Nowego Projektu/i });
    await expect(refProjectDialog).toBeVisible();
    await refProjectDialog.locator('#project-name-input').fill('Projekt Referencyjny A11y');
    await refProjectDialog.locator('#project-client-combobox').click();
    await refProjectDialog.locator('#project-client-combobox').fill('Gmina Referencyjna A11y');
    await refProjectDialog.getByRole('option', { name: /Gmina Referencyjna A11y/i }).click();
    await refProjectDialog.locator('#project-due-date').fill('2026-12-15');
    const projResPromise = page.waitForResponse(
      (res) => res.url().includes('/api/projects') && res.request().method() === 'POST'
    );
    await refProjectDialog.getByRole('button', { name: 'Zarejestruj projekt' }).click();
    expect((await projResPromise).status()).toBe(201);

    await page.getByRole('button', { name: 'Nowe zadanie' }).first().click();
    await page.getByLabel(/Tytuł zadania/i).fill('Zadanie referencyjne A11y');
    await page.getByLabel(/Priorytet zadania/i).selectOption('critical');
    await page.getByTestId('task-duration-input').fill('5');
    const task1Promise = page.waitForResponse(
      (res) => res.url().includes('/api/tasks') && res.request().method() === 'POST'
    );
    await page.getByRole('button', { name: 'Utwórz zadanie' }).click();
    const task1Res = await task1Promise;
    expect(task1Res.status()).toBe(201);
    const task1Json = await task1Res.json();
    const refTaskId = String(task1Json?.task?.id || '');
    const refProjectId = String(task1Json?.task?.projectId || '');
    expect(refTaskId).toBeTruthy();

    // Dodaj komentarz, podzadanie (w toku, z terminem urzędowym) oraz zadanie ukończone, aby przetestować bogate stany kart Kanban
    const kanbanSeedStatus = await page.evaluate(
      async ({ parentId, projectId }) => {
        const commentRes = await fetch('/api/comments', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: parentId,
            content: 'Komentarz referencyjny A11y do zadania głównego.',
          }),
        });
        if (!commentRes.ok) return { step: 'comment', status: commentRes.status };

        const subtaskRes = await fetch('/api/tasks', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId,
            parentId,
            title: 'Etap podrzędny A11y',
            type: 'opis',
            status: 'in_progress',
            priority: 'high',
            startDate: '2026-04-01',
            dueDate: '2026-12-20',
            durationDays: 5,
            isOfficialDeadline: true,
          }),
        });
        if (!subtaskRes.ok) return { step: 'subtask', status: subtaskRes.status };

        const doneTaskRes = await fetch('/api/tasks', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId,
            title: 'Zadanie ukończone A11y',
            type: 'rysunek',
            status: 'done',
            priority: 'normal',
            startDate: '2026-04-01',
            dueDate: '2026-04-05',
            durationDays: 3,
            progress: 100,
          }),
        });
        if (!doneTaskRes.ok) return { step: 'doneTask', status: doneTaskRes.status };

        const stateBeforeRes = await fetch('/api/state', { credentials: 'same-origin' });
        if (!stateBeforeRes.ok) return { step: 'stateBefore', status: stateBeforeRes.status };
        const stateBeforeJson = await stateBeforeRes.json();
        const existingTaskStatuses = Array.isArray(stateBeforeJson?.state?.variables?.taskStatuses)
          ? stateBeforeJson.state.variables.taskStatuses
          : [];
        const varsRes = await fetch('/api/admin/variables', {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskStatuses: [
              ...existingTaskStatuses,
              {
                id: 'custom_qa_a11y',
                label: 'Kontrola A11y',
                color: 'indigo',
                order: existingTaskStatuses.length + 1,
                isDefault: false,
                isClosed: false,
              },
            ],
            offices: [
              {
                id: 'office_a11y_1',
                name: 'Urząd Miasta Referencyjny A11y',
                address: 'ul. Ratuszowa 1',
                phone: '+48 22 100 20 30',
                email: 'kontakt@urzad-a11y.pl',
                contacts: [
                  {
                    id: 'office_contact_a11y_1',
                    name: 'Maria Kowalska',
                    position: 'Inspektor',
                    phone: '+48 22 100 20 31',
                    email: 'm.kowalska@urzad-a11y.pl',
                  },
                ],
              },
            ],
          }),
        });
        if (!varsRes.ok) return { step: 'customTaskStatus', status: varsRes.status };

        const waitingTaskRes = await fetch('/api/tasks', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId,
            title: 'Etap oczekujący A11y',
            type: 'zadanie',
            status: 'waiting',
            priority: 'normal',
            durationDays: 5,
            progress: 0,
          }),
        });
        if (!waitingTaskRes.ok) return { step: 'waitingTask', status: waitingTaskRes.status };

        const customTaskRes = await fetch('/api/tasks', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId,
            title: 'Zadanie kontrolne A11y',
            type: 'zadanie',
            status: 'custom_qa_a11y',
            priority: 'normal',
            durationDays: 4,
            progress: 20,
          }),
        });
        if (!customTaskRes.ok) return { step: 'customTask', status: customTaskRes.status };

        const uzgodnieniaRes = await fetch('/api/tasks', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId,
            title: 'Uzgodnienia referencyjne A11y',
            type: 'uzgodnienia',
            status: 'in_progress',
            priority: 'normal',
            startDate: '2026-04-05',
            dueDate: '2026-04-20',
            durationDays: 15,
            progress: 30,
          }),
        });
        if (!uzgodnieniaRes.ok) return { step: 'uzgodnieniaTask', status: uzgodnieniaRes.status };
        const uzgData = await uzgodnieniaRes.json();
        const uzgEventRes = await fetch(`/api/tasks/${uzgData.task.id}/events`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/json',
            'If-Match': String(uzgData.task.revision ?? 1),
          },
          body: JSON.stringify({
            kind: 'pismo',
            date: '2026-04-12',
            title: 'Wezwanie referencyjne A11y',
            description: 'Proszę o uzupełnienie załącznika graficznego.',
            officer: 'Anna Nowak',
            phone: '+48 500 200 300',
            email: 'anna.nowak@urzad.pl',
            expectedRevision: uzgData.task.revision ?? 1,
          }),
        });
        if (!uzgEventRes.ok) return { step: 'uzgodnieniaEvent', status: uzgEventRes.status };

        return { step: 'ok', status: 201 };
      },
      { parentId: refTaskId, projectId: refProjectId }
    );
    expect(kanbanSeedStatus).toEqual({ step: 'ok', status: 201 });

    await page.getByRole('button', { name: 'Nowe zadanie' }).first().click();
    await page.getByLabel(/Tytuł zadania/i).fill('Zadanie do kosza A11y');
    await page.getByTestId('task-duration-input').fill('3');
    const task2Promise = page.waitForResponse(
      (res) => res.url().includes('/api/tasks') && res.request().method() === 'POST'
    );
    await page.getByRole('button', { name: 'Utwórz zadanie' }).click();
    expect((await task2Promise).status()).toBe(201);

    // Dodanie pozycji finansowych (transza, wycena, koszt), aby przetestować także otwarte formularze edycji
    await page.getByRole('button', { name: /Kosztorys i wyceny projektu/i }).first().click();
    const setupFinanceDialog = page.getByRole('dialog', { name: 'Projekt Referencyjny A11y' });
    await expect(setupFinanceDialog).toBeVisible();
    await setupFinanceDialog.locator('#fin-tranche-title').fill('Transza referencyjna A11y');
    await setupFinanceDialog.locator('#fin-tranche-net').fill('1000');
    await setupFinanceDialog.getByRole('button', { name: 'Dodaj transzę', exact: true }).click();
    await expect(setupFinanceDialog.getByText('Transza referencyjna A11y')).toBeVisible();

    await setupFinanceDialog.locator('#fin-quote-title').fill('Wycena referencyjna A11y');
    await setupFinanceDialog.locator('#fin-quote-price').fill('5000');
    await setupFinanceDialog.getByRole('button', { name: /Dodaj wycenę do listy/i }).click();
    await expect(setupFinanceDialog.getByText('Wycena referencyjna A11y')).toBeVisible();

    await setupFinanceDialog.getByRole('tab', { name: /Lista kosztów i zadania/i }).click();
    await setupFinanceDialog.locator('#fin-cost-title').fill('Koszt referencyjny A11y');
    await setupFinanceDialog.locator('#fin-cost-net').fill('500');
    await setupFinanceDialog.getByRole('button', { name: /Zapisz koszt/i }).click();
    await expect(setupFinanceDialog.getByText('Koszt referencyjny A11y')).toBeVisible();

    const financePatchPromise = page.waitForResponse(
      (res) => res.url().includes('/api/projects/') && res.request().method() === 'PATCH'
    );
    await setupFinanceDialog.getByRole('button', { name: 'Zapisz zmiany w projekcie i kosztorysie' }).click();
    expect((await financePatchPromise).status()).toBe(200);
    await expect(setupFinanceDialog).toHaveCount(0);

    // Przeniesienie drugiego zadania do kosza, aby widok Kosz miał aktywny wpis do audytu
    await nav.getByRole('button', { name: 'Zadania', exact: true }).click();
    const trashTargetLink = page.getByRole('button', { name: 'Zadanie do kosza A11y' });
    await expect(trashTargetLink).toBeVisible();
    const trashRow = page.locator('tr', { has: trashTargetLink });
    await trashRow.getByRole('button', { name: /^Usuń zadanie /i }).click();
    const deleteDialog = page.getByRole('dialog', { name: /Usuń zadanie/i });
    await expect(deleteDialog).toContainText('Zadanie trafi do kosza');
    const deleteResPromise = page.waitForResponse(
      (res) => res.url().includes('/api/tasks/') && res.request().method() === 'DELETE'
    );
    await deleteDialog.getByRole('button', { name: 'Usuń', exact: true }).click();
    expect((await deleteResPromise).status()).toBe(200);

    // Utworzenie przetargu referencyjnego do audytu dostępności widoku Przetargi i jego modali
    const tenderCreatedStatus = await page.evaluate(async () => {
      const res = await fetch('/api/tenders', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Przetarg Referencyjny A11y',
          contractingAuthority: 'Urząd Miasta A11y',
          referenceNumber: 'A11Y.271.1.2026',
          description: 'Opis postępowania referencyjnego do audytu WCAG.',
          url: 'https://example.pl/przetarg-a11y',
          announcementDate: '2026-04-01',
          submissionDeadline: '2026-04-20',
          resolutionDate: '2026-05-05',
          status: 'resolved',
          priceBasis: 'gross',
          authorityBudget: 250000,
          scopeQuantity: 10,
          scopeUnit: 'km',
          winnerBidderId: 'bid-a11y-1',
          bidders: [
            { id: 'bid-a11y-1', name: 'Nasza Pracownia A11y', price: 200000, isOurs: true },
            { id: 'bid-a11y-2', name: 'Konkurent A11y', price: 240000, isOurs: false },
          ],
        }),
      });
      return res.status;
    });
    expect(tenderCreatedStatus).toBe(201);

    // Utworzenie kontrahenta referencyjnego i kosztu-zamówienia do audytu modułu Kontrahenci
    const contractorCreatedStatus = await page.evaluate(async () => {
      const cRes = await fetch('/api/contractors', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Biuro Geodezyjne A11y',
          categoryIds: ['geodeta'],
          contactPerson: 'Jan Kowalski',
          email: 'geodezja@a11y.pl',
          phone: '+48 500 100 200',
        }),
      });
      if (!cRes.ok) return cRes.status;
      const { contractor } = await cRes.json();
      const stateRes = await fetch('/api/state', { credentials: 'same-origin' });
      if (!stateRes.ok) return stateRes.status;
      const stateData = await stateRes.json();
      const target = stateData?.state?.projects?.[0];
      if (!target) return 404;
      const patchRes = await fetch(`/api/projects/${target.id}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': `"${target.revision ?? 1}"`,
        },
        body: JSON.stringify({
          deliverables: [
            {
              id: 'del-a11y-1',
              name: 'Projekt budowlany A11y',
              copies: 6,
              unit: 'egz.',
              doneCopies: 2,
              isDone: false,
              ...(target.paymentTranches?.[0]?.id ? { trancheId: target.paymentTranches[0].id } : {}),
              subitems: [
                {
                  id: 'dsub-a11y-1',
                  name: 'Wydruk kolor',
                  copies: 4,
                  unit: 'egz.',
                  doneCopies: 2,
                  isDone: false,
                },
                {
                  id: 'dsub-a11y-2',
                  name: 'Wydruk czarno-biały',
                  copies: 2,
                  unit: 'egz.',
                  doneCopies: 0,
                  isDone: false,
                },
              ],
            },
          ],
          milestones: [
            ...(Array.isArray(target.milestones) ? target.milestones : []),
            {
              id: 'ms-a11y-1',
              name: 'Etap I: Mapa do celów projektowych A11y',
              amountNet: 3000,
              amountGross: 3690,
              plannedAcceptanceDate: '2026-12-22',
              isAccepted: false,
              source: 'manual',
            },
          ],
          costs: [
            ...(Array.isArray(target.costs) ? target.costs : []),
            {
              id: 'cost-ctr-a11y',
              projectId: target.id,
              title: 'Mapa do celów projektowych A11y',
              category: 'podwykonawca',
              contractorId: contractor.id,
              contractorName: contractor.name,
              orderStatus: 'ordered',
              deliveryDueDate: '2026-12-20',
              date: '2026-12-01',
              amountNet: 2500,
              amountGross: 3075,
              vatRate: 23,
              status: 'planned',
            },
          ],
        }),
      });
      return patchRes.status;
    });
    expect(contractorCreatedStatus).toBe(200);

    // Utworzenie firmy zwolnionej z VAT z globalnym rocznym limitem przychodu i projektem (>80%) do audytu WCAG w Ekonomii i Ustawieniach
    const vatLimitSeedStatus = await page.evaluate(async () => {
      const limitsGet = await fetch('/api/vat-limits', { credentials: 'same-origin' });
      if (!limitsGet.ok) return limitsGet.status;
      const limitsData = await limitsGet.json();
      const limitsPut = await fetch('/api/vat-limits', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': String(limitsData.revision ?? 0),
        },
        body: JSON.stringify({
          limits: [{ year: 2026, limitPln: 200000 }],
          expectedRevision: limitsData.revision ?? 0,
        }),
      });
      if (!limitsPut.ok) return limitsPut.status;

      const compRes = await fetch('/api/companies', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Biuro ZW A11y',
          letter: 'Z',
          isActive: true,
          vatPayer: false,
          vatExemptionBasis: 'art. 113 ust. 1 ustawy o VAT',
        }),
      });
      if (!compRes.ok) return compRes.status;
      const { company } = await compRes.json();
      const projRes = await fetch('/api/projects', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Projekt ZW A11y',
          companyId: company.id,
          startDate: '2026-04-01',
          dueDate: '2026-12-15',
          durationDays: 258,
          projectValue: 170000,
          projectValueGross: 170000,
          projectVatRate: 0,
        }),
      });
      return projRes.status;
    });
    expect(vatLimitSeedStatus).toBe(201);

    // Wylogowanie i skan ekranu logowania w trybie jasnym i ciemnym
    await page.getByRole('button', { name: 'Wyloguj się z systemu' }).click();
    await expect(page.getByRole('button', { name: 'Zaloguj do pracowni' })).toBeVisible();

    await applyThemeForPage(page, 'light');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('button', { name: 'Zaloguj do pracowni' })).toBeVisible();
    await scanView(page, scanResults, 'login', 'Ekran logowania', 'light');

    await applyThemeForPage(page, 'dark');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('button', { name: 'Zaloguj do pracowni' })).toBeVisible();
    await scanView(page, scanResults, 'login', 'Ekran logowania', 'dark');

    await monitor.assertClean();
  });

  for (const theme of ['light', 'dark'] as const) {
    const themeLabel = theme === 'light' ? 'trybie jasnym' : 'trybie ciemnym';

    test(`2) skan wszystkich widoków, szuflady, modali i zakładek Ustawień w ${themeLabel}`, async ({ page }) => {
      test.setTimeout(210_000);
      const monitor = await attachErrorMonitor(page);
      await loginThroughUi(page, baseUrl, theme);
      const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });

      // 1. Gantt
      await nav.getByRole('button', { name: 'Harmonogram Gantta', exact: true }).click();
      await expect(nav.getByRole('button', { name: 'Harmonogram Gantta', exact: true })).toHaveAttribute('aria-current', 'page');
      const ganttContainer = page.getByTestId('gantt-scroll-container');
      await expect(ganttContainer).toBeVisible();
      await expect(ganttContainer).toHaveAttribute('tabindex', '0');
      await scanView(page, scanResults, 'gantt', 'Harmonogram Gantta', theme);
      await page.getByRole('button', { name: 'Widok kompaktowy' }).click();
      await scanView(page, scanResults, 'gantt-compact', 'Harmonogram Gantta: Widok kompaktowy', theme);
      await page.getByRole('button', { name: 'Widok dni' }).click();

      // 1a. Okno potwierdzenia zmiany terminów na Gancie (P130)
      const draggableGanttBar = page.locator('[data-testid="gantt-task-bar"][data-draggable="true"]').first();
      if ((await draggableGanttBar.count()) > 0) {
        const dragTaskId = await draggableGanttBar.getAttribute('data-task-id');
        if (dragTaskId) {
          const rightEdge = page.getByTestId(`gantt-handle-right-${dragTaskId}`);
          const edgeBox = await rightEdge.boundingBox();
          if (edgeBox) {
            await page.mouse.move(edgeBox.x + edgeBox.width / 2, edgeBox.y + edgeBox.height / 2);
            await page.mouse.down();
            await page.mouse.move(edgeBox.x + edgeBox.width / 2 + 40, edgeBox.y + edgeBox.height / 2, { steps: 5 });
            await page.mouse.up();
            const rescheduleDialog = page.getByTestId('gantt-reschedule-dialog');
            if ((await rescheduleDialog.count()) > 0) {
              await expect(rescheduleDialog).toBeVisible();
              await scanView(page, scanResults, 'gantt-reschedule-dialog', 'Harmonogram Gantta: okno zmiany terminów', theme);
              await page.getByTestId('gantt-reschedule-close').click();
              await expect(rescheduleDialog).toHaveCount(0);
            }
          }
        }
      }

      // 1b. Wyszukiwarka projektów z listą podpowiedzi i przyciski firm w drugim wierszu (P135)
      const workspaceToolbar = page.getByTestId('workspace-toolbar');
      await expect(workspaceToolbar.locator('#workspace-project-select')).toHaveCount(0);
      await expect(page.locator('header').getByRole('combobox', { name: 'Szukaj projektu' })).toHaveCount(0);
      const workspaceFilters = workspaceToolbar.getByTestId('workspace-projects-filters-bar');
      await expect(workspaceFilters).toBeVisible();
      const workspaceSearch = workspaceFilters.getByTestId('workspace-project-search-input');
      await expect(workspaceSearch).toBeVisible();
      await expect(workspaceSearch).toHaveAttribute('role', 'combobox');
      await expect(workspaceFilters.getByTestId('workspace-company-filter')).toBeVisible();
      await scanView(page, scanResults, 'workspace-toolbar-filters', 'Filtry projektów w drugim wierszu aplikacji', theme);

      // Sprawdź dostępność otwartej listy podpowiedzi comboboxa
      await workspaceSearch.fill('A11y');
      await expect(workspaceFilters.getByTestId('workspace-project-search-listbox')).toBeVisible();
      await scanView(page, scanResults, 'workspace-toolbar-filters-active', 'Wyszukiwarka projektów z otwartą listą podpowiedzi', theme);
      await workspaceFilters.getByTestId('workspace-project-search-clear').click();

      // 2. Lista zadań
      await nav.getByRole('button', { name: 'Zadania', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Zadanie referencyjne A11y', exact: true })).toBeVisible();
      await scanView(page, scanResults, 'tasks', 'Lista zadań', theme);

      // 3. Szczegóły zadania (TaskDetailDrawer)
      await page.getByRole('button', { name: 'Zadanie referencyjne A11y', exact: true }).click();
      const drawer = page.getByRole('dialog', { name: 'Zadanie referencyjne A11y' });
      await expect(drawer).toBeVisible();
      await scanView(page, scanResults, 'task-detail', 'Szczegóły zadania', theme);
      await drawer.getByRole('button', { name: 'Zamknij szczegóły zadania' }).click();
      await expect(drawer).toHaveCount(0);

      // 3b. Szczegóły zadania typu uzgodnienia z sekcją Wydarzenia (P177)
      await page.getByRole('button', { name: 'Uzgodnienia referencyjne A11y', exact: true }).click();
      const eventsDrawer = page.getByRole('dialog', { name: 'Uzgodnienia referencyjne A11y' });
      await expect(eventsDrawer).toBeVisible();
      await expect(eventsDrawer.getByTestId('task-events-section')).toBeVisible();
      await scanView(page, scanResults, 'task-detail-events', 'Szczegóły zadania: Wydarzenia', theme);

      // 3c. Modal potwierdzenia ustawienia priorytetu krytycznego po dodaniu uzupełnienia (P178)
      const eventsSection = eventsDrawer.getByTestId('task-events-section');
      await eventsSection.getByTestId('task-event-add-button').click();
      await eventsSection.getByTestId('task-event-kind-input').selectOption('uzupelnienie');
      await eventsSection.getByTestId('task-event-date-input').fill('2026-04-14');
      await eventsSection.getByTestId('task-event-reply-days-input').fill('7');
      await eventsSection.getByTestId('task-event-title-input').fill(`Uzupełnienie A11y ${theme}`);
      await eventsSection.getByTestId('task-event-save-button').click();
      const priorityModal = page.getByTestId('task-event-priority-modal');
      await expect(priorityModal).toBeVisible();
      await scanView(
        page,
        scanResults,
        'task-event-priority-modal',
        'Dialog: Priorytet krytyczny (uzupełnienie)',
        theme
      );
      await priorityModal.getByTestId('task-event-priority-decline-button').click();
      await expect(priorityModal).toHaveCount(0);

      await eventsDrawer.getByRole('button', { name: 'Zamknij szczegóły zadania' }).click();
      await expect(eventsDrawer).toHaveCount(0);

      // 4. Okno zadania (TaskModal)
      await page.getByRole('button', { name: 'Nowe zadanie' }).first().click();
      const taskModal = page.getByRole('dialog', { name: 'Nowe Zadanie' });
      await expect(taskModal).toBeVisible();
      await scanView(page, scanResults, 'task-modal', 'Okno zadania', theme);
      await taskModal.getByRole('button', { name: 'Zamknij okno zadania' }).click();
      await expect(taskModal).toHaveCount(0);

      // 4b. Okno filtrowanych zadań (TaskFilterModal — zakładki Krytyczne i Zablokowane)
      await page.getByRole('button', { name: /\d+ krytycznych/i }).click();
      const taskFilterDialog = page.getByRole('dialog', { name: /Zadania o Priorytecie Krytycznym|Zadania Zablokowane/i });
      await expect(taskFilterDialog).toBeVisible();
      await scanView(page, scanResults, 'task-filter-critical', 'Filtrowane zadania: Krytyczne', theme);
      await taskFilterDialog.getByRole('tab', { name: /Zablokowane/i }).click();
      await expect(taskFilterDialog.getByRole('tab', { name: /Zablokowane/i })).toHaveAttribute('aria-selected', 'true');
      await scanView(page, scanResults, 'task-filter-blocked', 'Filtrowane zadania: Zablokowane', theme);
      await taskFilterDialog.getByRole('button', { name: 'Zamknij okno filtrowanych zadań' }).click();
      await expect(taskFilterDialog).toHaveCount(0);

      // 5. Kanban (tablica z kartami zawierającymi podzadanie/komentarz, otwarte menu „Przenieś do…” oraz zakładka Ukończone)
      await nav.getByRole('button', { name: 'Tablica Kanban', exact: true }).click();
      await expect(nav.getByRole('button', { name: 'Tablica Kanban', exact: true })).toHaveAttribute('aria-current', 'page');
      const refKanbanCard = page.locator('[data-testid="kanban-card"]').filter({ hasText: 'Zadanie referencyjne A11y' });
      await expect(refKanbanCard).toBeVisible();
      await expect(page.locator('[data-testid="kanban-card"]').filter({ hasText: 'Etap podrzędny A11y' })).toBeVisible();
      await scanView(page, scanResults, 'kanban', 'Tablica Kanban', theme);

      await refKanbanCard.hover();
      const moveTrigger = refKanbanCard.getByRole('button', { name: 'Przenieś do…' });
      await moveTrigger.click();
      const moveMenu = page.getByRole('menu', { name: /Przenieś zadanie Zadanie referencyjne A11y do statusu/i });
      await expect(moveMenu).toBeVisible();
      await scanView(page, scanResults, 'kanban-move-menu', 'Tablica Kanban: Menu Przenieś do…', theme);
      await page.keyboard.press('Escape');
      await expect(moveMenu).toBeHidden();
      await expect(moveTrigger).toBeFocused();

      await page.getByRole('tab', { name: /Wyróżnik: Ukończone/i }).click();
      await expect(page.getByRole('button', { name: 'Zadanie ukończone A11y' })).toBeVisible();
      await scanView(page, scanResults, 'kanban-completed', 'Tablica Kanban: Ukończone', theme);
      await page.getByRole('tab', { name: /Aktywne zadania/i }).click();

      // 5b. Drzewo zadań (+ okno przenoszenia zadania)
      await nav.getByRole('button', { name: 'Drzewo zadań', exact: true }).click();
      await expect(nav.getByRole('button', { name: 'Drzewo zadań', exact: true })).toHaveAttribute('aria-current', 'page');
      await expect(page.getByRole('heading', { name: 'Rozwijane Drzewo Zadań i Gałęzi' })).toBeVisible();
      await scanView(page, scanResults, 'tree', 'Drzewo zadań', theme);
      await page.getByRole('button', { name: /Przenieś zadanie/i }).first().click();
      const treeMoveDialog = page.getByRole('dialog', { name: /Przenieś zadanie/i });
      await expect(treeMoveDialog).toBeVisible();
      await scanView(page, scanResults, 'tree-move-modal', 'Drzewo zadań: Okno przenoszenia zadania', theme);
      await treeMoveDialog.getByRole('button', { name: 'Zamknij okno przenoszenia zadania' }).click();
      await expect(treeMoveDialog).toHaveCount(0);

      // 6. Przegląd projektów (widok kafelków, widok listy i wszystkie zakładki okna finansów)
      await nav.getByRole('button', { name: 'Projekty', exact: true }).click();
      await expect(nav.getByRole('button', { name: 'Projekty', exact: true })).toHaveAttribute('aria-current', 'page');
      await page.getByRole('button', { name: 'Kafelki', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Kafelki', exact: true })).toHaveAttribute('aria-pressed', 'true');
      await scanView(page, scanResults, 'projects-tiles', 'Przegląd projektów (Kafelki)', theme);
      await page.getByRole('button', { name: 'Lista', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Lista', exact: true })).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByRole('table')).toBeVisible();
      await scanView(page, scanResults, 'projects-list', 'Przegląd projektów (Lista)', theme);

      await page.getByRole('button', { name: 'Zarejestruj nowy projekt' }).click();
      const projectCreateDialog = page.getByRole('dialog', { name: /Rejestracja Nowego Projektu/i });
      await expect(projectCreateDialog).toBeVisible();
      const zwOptionVal = await projectCreateDialog
        .locator('#project-company-select option')
        .filter({ hasText: 'Z - Biuro ZW A11y' })
        .getAttribute('value');
      if (zwOptionVal) {
        await projectCreateDialog.locator('#project-company-select').selectOption(zwOptionVal);
        await projectCreateDialog.locator('#project-value-net').fill('50000');
        await expect(projectCreateDialog.getByTestId('project-vat-limit-info')).toBeVisible();
      }
      await scanView(
        page,
        scanResults,
        'project-create-vat-limit',
        'Projekty: Formularz z limitem VAT',
        theme
      );
      await projectCreateDialog.locator('#project-name-input').fill('Test walidacji A11y');
      await projectCreateDialog.getByRole('button', { name: 'Zarejestruj projekt' }).click();
      await expect(projectCreateDialog.getByTestId('project-client-combobox-error')).toBeVisible();
      await expect(projectCreateDialog.getByTestId('project-due-date-error')).toBeVisible();
      await scanView(
        page,
        scanResults,
        'project-create-required-errors',
        'Projekty: Komunikaty wymaganych pól',
        theme
      );
      await projectCreateDialog.getByRole('button', { name: 'Zamknij okno projektu' }).click();
      const discardBtn = page.getByRole('button', { name: 'Odrzuć zmiany', exact: true });
      if (await discardBtn.isVisible().catch(() => false)) {
        await discardBtn.click();
      }
      await expect(projectCreateDialog).toHaveCount(0);

      // Edycja projektu: sekcja „Aneksy do umowy” (P179)
      const editProjectBtn = page.getByRole('button', { name: /Edytuj projekt/i }).first();
      if (await editProjectBtn.isVisible().catch(() => false)) {
        await editProjectBtn.click();
        const annexesSection = page.getByTestId('contract-annexes-section');
        await expect(annexesSection).toBeVisible();
        const contractDateInput = page.getByTestId('contract-date-input');
        if (!(await contractDateInput.inputValue())) {
          await contractDateInput.fill('2026-02-01');
        }
        await page.getByTestId('contract-annex-add-btn').click();
        await expect(page.getByTestId('contract-annex-form')).toBeVisible();
        await scanView(
          page,
          scanResults,
          'project-edit-contract-annexes',
          'Projekty: Edycja i sekcja Aneksy do umowy',
          theme
        );
        await page.getByRole('button', { name: 'Zamknij okno projektu' }).click();
        const discardAfterEdit = page.getByRole('button', { name: 'Odrzuć zmiany', exact: true });
        if (await discardAfterEdit.isVisible().catch(() => false)) {
          await discardAfterEdit.click();
        }
      }

      const deliverablesTrigger = page.getByRole('button', {
        name: /Elementy do odbioru: Projekt Referencyjny A11y/i,
      });
      await expect(deliverablesTrigger).toBeVisible();
      await deliverablesTrigger.click();
      const deliverablesDialog = page.getByRole('dialog', {
        name: /Elementy do odbioru –/i,
      });
      await expect(deliverablesDialog).toBeVisible();
      await expect(deliverablesDialog.getByText('Projekt budowlany A11y')).toBeVisible();
      await scanView(
        page,
        scanResults,
        'project-deliverables-modal',
        'Projekty: Okno elementów do odbioru',
        theme
      );
      await deliverablesDialog.getByRole('button', { name: 'Zamknij', exact: true }).click();
      await expect(deliverablesDialog).toHaveCount(0);
      await expect(deliverablesTrigger).toBeFocused();

      await page.getByRole('button', { name: /Kosztorys i wyceny projektu/i }).first().click();
      const financialsModal = page.getByRole('dialog', { name: 'Projekt Referencyjny A11y' });
      await expect(financialsModal).toBeVisible();

      // Zakładka 1: Wyceny i Oferty (+ otwarte formularze edycji transzy i wyceny)
      await scanView(page, scanResults, 'project-financials-quotations', 'Okno finansów: Wyceny i Oferty', theme);
      await financialsModal.getByRole('button', { name: /Edytuj transzę/i }).first().click();
      await expect(financialsModal.getByRole('button', { name: 'Zapisz wiersz' })).toBeVisible();
      await scanView(page, scanResults, 'project-financials-edit-tranche', 'Okno finansów: Edycja transzy', theme);
      await financialsModal.getByRole('button', { name: 'Anuluj', exact: true }).first().click();

      await financialsModal.getByRole('button', { name: /Edytuj wycenę/i }).first().click();
      await expect(financialsModal.getByRole('button', { name: 'Zapisz wiersz' })).toBeVisible();
      await scanView(page, scanResults, 'project-financials-edit-quote', 'Okno finansów: Edycja wyceny', theme);
      await financialsModal.getByRole('button', { name: 'Anuluj', exact: true }).first().click();

      await financialsModal.getByRole('button', { name: /Pomiń transzę/i }).first().click();
      const skipDialog = page.getByRole('dialog', { name: /Pomiń transzę płatności/i });
      await expect(skipDialog).toBeVisible();
      await scanView(page, scanResults, 'project-financials-skip-tranche', 'Okno finansów: Potwierdzenie pominięcia transzy', theme);
      await skipDialog.getByRole('button', { name: 'Anuluj', exact: true }).click();
      await expect(skipDialog).toHaveCount(0);

      // Zakładka 2: Odbiory częściowe
      await financialsModal.getByRole('tab', { name: /Odbiory częściowe/i }).click();
      await expect(financialsModal.getByRole('tab', { name: /Odbiory częściowe/i })).toHaveAttribute('aria-selected', 'true');
      await scanView(page, scanResults, 'project-financials-milestones', 'Okno finansów: Odbiory częściowe', theme);

      // Zakładka 3: Lista kosztów i zadania (+ otwarty formularz edycji kosztu)
      await financialsModal.getByRole('tab', { name: /Lista kosztów i zadania/i }).click();
      await expect(financialsModal.getByRole('tab', { name: /Lista kosztów i zadania/i })).toHaveAttribute('aria-selected', 'true');
      await scanView(page, scanResults, 'project-financials-costs', 'Okno finansów: Koszty i zadania', theme);
      await financialsModal.getByRole('button', { name: /Edytuj koszt/i }).first().click();
      await expect(financialsModal.getByRole('button', { name: 'Zapisz wiersz' })).toBeVisible();
      await scanView(page, scanResults, 'project-financials-edit-cost', 'Okno finansów: Edycja kosztu', theme);
      await financialsModal.getByRole('button', { name: 'Anuluj', exact: true }).first().click();

      // Zakładka 3: Zamawiający, Dysk & Terminy
      await financialsModal.getByRole('tab', { name: /Zamawiający, Dysk & Terminy/i }).click();
      await expect(financialsModal.getByRole('tab', { name: /Zamawiający, Dysk & Terminy/i })).toHaveAttribute('aria-selected', 'true');
      await scanView(page, scanResults, 'project-financials-client', 'Okno finansów: Zamawiający, Dysk & Terminy', theme);

      // Zakładka 4: Podsumowanie
      await financialsModal.getByRole('tab', { name: /Podsumowanie/i }).click();
      await expect(financialsModal.getByRole('tab', { name: /Podsumowanie/i })).toHaveAttribute('aria-selected', 'true');
      await scanView(page, scanResults, 'project-financials-summary', 'Okno finansów: Podsumowanie', theme);

      await financialsModal.getByRole('button', { name: 'Zamknij finanse projektu' }).click();
      await expect(financialsModal).toHaveCount(0);

      await page.getByRole('button', { name: 'Kafelki', exact: true }).click();

      // 7. Ekonomia (lista i szczegóły projektu)
      await nav.getByRole('button', { name: 'Ekonomia', exact: true }).click();
      await expect(nav.getByRole('button', { name: 'Ekonomia', exact: true })).toHaveAttribute('aria-current', 'page');
      await expect(page.getByRole('heading', { name: 'Ekonomia i finanse firm' })).toBeVisible();
      await scanView(page, scanResults, 'economy', 'Ekonomia', theme);
      const economyRefBtn = page.getByRole('button', { name: 'Projekt Referencyjny A11y' });
      await economyRefBtn.evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await economyRefBtn.click();
      await expect(page.getByRole('heading', { name: /Projekt Referencyjny A11y/ })).toBeVisible();
      await scanView(page, scanResults, 'economy-detail', 'Ekonomia: Szczegóły projektu', theme);
      await page.getByRole('button', { name: 'Powrót do listy' }).click();
      await expect(page.getByRole('heading', { name: 'Ekonomia i finanse firm' })).toBeVisible();

      // 7b. Przetargi (+ szczegóły, formularz i kopiowanie do projektu)
      await nav.getByRole('button', { name: 'Przetargi', exact: true }).click();
      await expect(nav.getByRole('button', { name: 'Przetargi', exact: true })).toHaveAttribute('aria-current', 'page');
      await expect(page.getByRole('button', { name: 'Przetarg Referencyjny A11y' })).toBeVisible();
      await scanView(page, scanResults, 'tenders', 'Przetargi', theme);

      await page.getByRole('button', { name: 'Przetarg Referencyjny A11y' }).click();
      const tenderDetailDialog = page.getByRole('dialog', { name: 'Przetarg Referencyjny A11y' });
      await expect(tenderDetailDialog).toBeVisible();
      await scanView(page, scanResults, 'tender-detail', 'Przetargi: Szczegóły przetargu', theme);

      await tenderDetailDialog.getByRole('button', { name: 'Kopiuj jako projekt' }).click();
      const tenderCopyDialog = page.getByRole('dialog', { name: 'Kopiuj przetarg jako projekt' });
      await expect(tenderCopyDialog).toBeVisible();
      await scanView(page, scanResults, 'tender-copy-modal', 'Przetargi: Kopiuj jako projekt', theme);
      await tenderCopyDialog.getByRole('button', { name: 'Anuluj' }).click();
      await expect(tenderCopyDialog).toHaveCount(0);

      await tenderDetailDialog.getByRole('button', { name: 'Edytuj' }).click();
      const tenderFormDialog = page.getByRole('dialog', { name: 'Edycja przetargu' });
      await expect(tenderFormDialog).toBeVisible();
      await scanView(page, scanResults, 'tender-form-modal', 'Przetargi: Formularz przetargu', theme);
      await tenderFormDialog.getByRole('button', { name: 'Anuluj' }).click();
      await expect(tenderFormDialog).toHaveCount(0);

      await tenderDetailDialog.getByRole('button', { name: 'Zamknij szczegóły przetargu' }).click();
      await expect(tenderDetailDialog).toHaveCount(0);

      // 7c. Kontrahenci (lista, szczegóły kontrahenta oraz Wg terminów)
      await nav.getByRole('button', { name: 'Kontrahenci', exact: true }).click();
      await expect(nav.getByRole('button', { name: 'Kontrahenci', exact: true })).toHaveAttribute('aria-current', 'page');
      await expect(page.getByRole('button', { name: 'Biuro Geodezyjne A11y' })).toBeVisible();
      await scanView(page, scanResults, 'contractors-list', 'Kontrahenci: Lista kontrahentów', theme);

      await page.getByRole('button', { name: 'Biuro Geodezyjne A11y' }).click();
      const contractorDrawer = page.getByRole('dialog', { name: 'Biuro Geodezyjne A11y' });
      await expect(contractorDrawer).toBeVisible();
      await scanView(page, scanResults, 'contractor-detail-drawer', 'Kontrahenci: Szczegóły kontrahenta', theme);
      await contractorDrawer.getByRole('button', { name: 'Zamknij panel kontrahenta' }).click();
      await expect(contractorDrawer).toHaveCount(0);

      await page.getByRole('tab', { name: 'Wg terminów' }).click();
      await expect(page.locator('table tbody').getByText('Mapa do celów projektowych A11y')).toBeVisible();
      await scanView(page, scanResults, 'contractors-deadlines', 'Kontrahenci: Wg terminów', theme);

      // 8. Kosz
      await nav.getByRole('button', { name: 'Kosz', exact: true }).click();
      await expect(page.getByRole('heading', { name: /Kosz usuniętych zadań i projektów/i })).toBeVisible();
      await scanView(page, scanResults, 'trash', 'Kosz', theme);

      // 8. Każda zakładka Ustawień + Okno synchronizacji kalendarza
      await page.getByRole('button', { name: 'Ustawienia systemu' }).click();
      const settingsDialog = page.getByRole('dialog', { name: /Ustawienia Pracowni/i });
      await expect(settingsDialog).toBeVisible();

      for (const tabSpec of SETTINGS_TABS) {
        const escaped = tabSpec.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const tab = settingsDialog.getByRole('tab', { name: new RegExp(escaped, 'i') });
        await tab.click();
        await expect(tab).toHaveAttribute('aria-selected', 'true');
        await expect(settingsDialog.getByText('Ładowanie sekcji...')).toHaveCount(0);
        if (tabSpec.key === 'settings-notifications') {
          await expect(
            settingsDialog.getByRole('heading', { name: 'Podsumowanie tygodniowe', exact: true })
          ).toBeVisible();
        }
        if (tabSpec.key === 'settings-access') {
          await expect(
            settingsDialog.getByRole('heading', { name: 'Stan serwera i zajętość dysku', exact: true })
          ).toBeVisible();
        }
        if (tabSpec.key === 'settings-templates') {
          await expect(settingsDialog.getByText('Ładowanie szablonów...')).toHaveCount(0);
          await expect(settingsDialog.getByRole('button', { name: 'Utwórz z projektu' })).toBeVisible();
        }
        if (tabSpec.key === 'settings-permissions') {
          await expect(settingsDialog.getByText('Ładowanie konfiguracji uprawnień...')).toHaveCount(0);
          await expect(settingsDialog.getByRole('button', { name: 'Zapisz uprawnienia ról' })).toBeVisible();
        }
        if (tabSpec.key === 'settings-backup') {
          await expect(settingsDialog.getByRole('heading', { name: 'Stan', exact: true })).toBeVisible();
        }
        await scanView(page, scanResults, tabSpec.key, `Ustawienia: ${tabSpec.name}`, theme);

        if (tabSpec.key === 'settings-variables') {
          const officesSection = settingsDialog.getByTestId('settings-offices-section');
          await officesSection.scrollIntoViewIfNeeded();
          await expect(officesSection.getByTestId('office-list-item')).toHaveCount(1);
          await scanView(page, scanResults, 'settings-offices', 'Ustawienia: Urzędy', theme);
        }

        if (tabSpec.key === 'settings-backup') {
          await settingsDialog.getByRole('button', { name: 'Dodaj cel', exact: true }).click();
          const backupTargetDialog = page.getByRole('dialog', { name: /Dodaj cel kopii zapasowej/i });
          await expect(backupTargetDialog).toBeVisible();
          await scanView(page, scanResults, 'backup-target-modal', 'Kopie zapasowe: Dodaj cel', theme);
          await backupTargetDialog.getByRole('button', { name: 'Anuluj', exact: true }).click();
          await expect(backupTargetDialog).toHaveCount(0);

          await settingsDialog.getByRole('button', { name: 'Wyślij teraz', exact: true }).click();
          const backupConfirmDialog = page.getByRole('dialog', { name: /Wykonaj i wyślij kopię zapasową teraz/i });
          await expect(backupConfirmDialog).toBeVisible();
          await scanView(page, scanResults, 'backup-confirm-modal', 'Kopie zapasowe: Potwierdzenie wysyłki', theme);
          await backupConfirmDialog.getByRole('button', { name: 'Anuluj', exact: true }).click();
          await expect(backupConfirmDialog).toHaveCount(0);
        }

        if (tabSpec.key === 'settings-templates') {
          await settingsDialog.getByRole('button', { name: 'Duplikuj', exact: true }).first().click();
          const editBtn = settingsDialog.getByRole('button', { name: 'Edytuj', exact: true }).first();
          await expect(editBtn).toBeVisible();
          await editBtn.click();

          const templateEditorDialog = page.getByRole('dialog', { name: /Edytor szablonu:/i });
          await expect(templateEditorDialog).toBeVisible();
          await scanView(page, scanResults, 'template-editor-modal', 'Ustawienia: Edytor szablonu projektu', theme);
          await templateEditorDialog.getByRole('button', { name: 'Zamknij edytor szablonu' }).click();
          await expect(templateEditorDialog).toHaveCount(0);

          await settingsDialog.getByRole('button', { name: 'Usuń', exact: true }).first().click();
          await settingsDialog.getByRole('button', { name: 'Potwierdź usunięcie', exact: true }).click();
          await expect(settingsDialog.getByRole('button', { name: 'Edytuj', exact: true })).toHaveCount(0);
        }
      }

      // 9. Okno synchronizacji kalendarza (otwierane z aktywnej zakładki Kalendarz Google automatycznie zamyka Ustawienia)
      await settingsDialog.getByRole('button', { name: 'Konfiguracja subskrypcji iCal i tokenu' }).click();
      await expect(settingsDialog).toHaveCount(0);
      const calendarDialog = page.getByRole('dialog', { name: /Prywatna synchronizacja z kalendarzami/i });
      await expect(calendarDialog).toBeVisible();
      await scanView(page, scanResults, 'calendar-sync-modal', 'Okno synchronizacji kalendarza', theme);
      await calendarDialog.getByRole('button', { name: 'Zamknij okno synchronizacji z Kalendarzem Google' }).click();
      await expect(calendarDialog).toHaveCount(0);

      // 9b. Eksport danych widocznych dla mnie (CSV/JSON)
      await page.getByRole('button', { name: 'Ustawienia systemu' }).click();
      const settingsDialogArchive = page.getByRole('dialog', { name: /Ustawienia Pracowni/i });
      await expect(settingsDialogArchive).toBeVisible();
      await settingsDialogArchive.getByRole('button', { name: /Eksport danych widocznych dla mnie/i }).click();
      await expect(settingsDialogArchive).toHaveCount(0);

      const exportDialog = page.getByRole('dialog', { name: /Eksport danych widocznych dla mnie/i });
      await expect(exportDialog).toBeVisible();
      await expect(exportDialog.getByText(/To NIE jest kopia zapasowa systemu/i)).toBeVisible();
      await scanView(page, scanResults, 'archive-export-modal', 'Eksport danych widocznych dla użytkownika', theme);
      await exportDialog.getByRole('button', { name: 'Zamknij okno eksportu danych' }).click();
      await expect(exportDialog).toHaveCount(0);

      // 10. Okno konta użytkownika — zakładka Zaufane urządzenia
      await page.getByRole('button', { name: new RegExp(`Konto użytkownika: ${ADMIN_NAME}`, 'i') }).click();
      const accountDialog = page.getByRole('dialog', { name: /Uwierzytelnianie/i });
      await expect(accountDialog).toBeVisible();
      const devicesTab = accountDialog.getByRole('tab', { name: /Zaufane urządzenia/i });
      await devicesTab.click();
      await expect(devicesTab).toHaveAttribute('aria-selected', 'true');
      await expect(accountDialog.getByText('Ładowanie zaufanych urządzeń...')).toHaveCount(0);
      await expect(accountDialog.getByRole('columnheader', { name: 'Urządzenie' })).toBeVisible();
      await scanView(page, scanResults, 'account-trusted-devices', 'Konto: Zaufane urządzenia', theme);
      await accountDialog.getByRole('button', { name: 'Zamknij okno uwierzytelniania' }).click();
      await expect(accountDialog).toHaveCount(0);

      await monitor.assertClean();
    });
  }

  test('3) zapis raportu JSON, bezwzględna kontrola kontrastu oraz tryb A11Y_STRICT', async () => {
    expect(scanResults.length).toBeGreaterThanOrEqual(80);
    writeReport(scanResults);
    expect(fs.existsSync(REPORT_PATH)).toBe(true);

    const contrastViolations = scanResults.flatMap((entry) =>
      entry.violations
        .filter((v) => v.id === 'color-contrast')
        .map(
          (v) =>
            `[${entry.theme}][${entry.view}] color-contrast (węzłów: ${v.nodesCount}): ${v.nodes
              .map((n) => n.target.join(' '))
              .join(' | ')}`
        )
    );

    expect(
      contrastViolations,
      `Wykryto naruszenia kontrastu WCAG AA (color-contrast):\n${contrastViolations.join('\n')}`
    ).toEqual([]);

    const kanbanAndSettingsNestedInteractive = scanResults
      .filter((entry) =>
        [
          'kanban',
          'kanban-move-menu',
          'kanban-completed',
          'settings-variables',
          'project-financials-quotations',
          'project-financials-skip-tranche',
          'project-deliverables-modal',
        ].includes(entry.view)
      )
      .flatMap((entry) =>
        entry.violations
          .filter((v) => v.id === 'nested-interactive')
          .map(
            (v) =>
              `[${entry.theme}][${entry.view}] nested-interactive (węzłów: ${v.nodesCount}): ${v.nodes
                .map((n) => n.target.join(' '))
                .join(' | ')}`
          )
      );

    expect(
      kanbanAndSettingsNestedInteractive,
      `Wykryto naruszenia nested-interactive w Kanban/Ustawieniach/Finansach/Odbiorach:\n${kanbanAndSettingsNestedInteractive.join('\n')}`
    ).toEqual([]);

    const strict = process.env.A11Y_STRICT === 'true';
    const seriousOrCritical = scanResults.flatMap((entry) =>
      entry.violations
        .filter((v) => v.impact === 'serious' || v.impact === 'critical')
        .map((v) => `[${entry.theme}][${entry.view}] ${v.id} (${v.impact}, węzłów: ${v.nodesCount}): ${v.help}`)
    );

    if (strict) {
      expect(
        seriousOrCritical,
        `Tryb A11Y_STRICT=true wykrył naruszenia serious/critical:\n${seriousOrCritical.join('\n')}`
      ).toEqual([]);
    } else if (seriousOrCritical.length > 0) {
      console.log(
        `[a11y] Tryb raportowy (A11Y_STRICT=${process.env.A11Y_STRICT || 'false'}): znaleziono ${seriousOrCritical.length} naruszeń serious/critical zapisanych do ${REPORT_PATH}.`
      );
    }
  });
});
