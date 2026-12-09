import { test, expect, Page, Locator } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.viewshell@example.pl';
const ADMIN_PASS = 'Bezpieczne-Haslo-Pracowni-2026!';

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
  throw new Error(`Izolowany serwer E2E ViewShell nie odpowiedział na ${baseUrl}/api/health`);
}

function extractCookie(res: Response): string {
  const anyHeaders = res.headers as unknown as { getSetCookie?: () => string[] };
  const setCookies =
    typeof anyHeaders.getSetCookie === 'function'
      ? anyHeaders.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie') as string]
        : [];
  const cookie = setCookies.find((c) => /(?:__Host-zp_session|zp_session)=/.test(c))?.split(';')[0] || '';
  if (!cookie) throw new Error('Brak ciasteczka sesji po logowaniu admina');
  return cookie;
}

function addDaysIso(baseDate: Date, days: number): string {
  const dt = new Date(baseDate.getTime() + days * 86_400_000);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function isOpaqueCssColor(color: string): boolean {
  const trimmed = color.trim().toLowerCase();
  if (!trimmed || trimmed === 'transparent') return false;
  if (trimmed.startsWith('rgba(') || trimmed.startsWith('hsla(')) {
    const parts = trimmed.slice(trimmed.indexOf('(') + 1, -1).split(',');
    const alpha = parseFloat((parts[3] ?? '1').trim());
    return !Number.isNaN(alpha) && alpha >= 0.99;
  }
  return true;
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

async function assertNoDocumentScroll(page: Page, contextLabel: string): Promise<void> {
  const docMetrics = await page.evaluate(() => {
    window.scrollTo(0, 500);
    const se = document.scrollingElement || document.documentElement;
    const afterAttempt = se.scrollTop;
    if (afterAttempt !== 0) window.scrollTo(0, 0);
    const rootDiv = document.querySelector('#root > div') as HTMLElement | null;
    const main = document.querySelector('main') as HTMLElement | null;
    const content = document.querySelector('[data-testid="view-shell-content"]') as HTMLElement | null;
    return {
      scrollTop: afterAttempt,
      scrollHeight: se.scrollHeight,
      clientHeight: se.clientHeight,
      innerHeight: window.innerHeight,
      rootDiv: rootDiv
        ? {
            h: rootDiv.getBoundingClientRect().height,
            sh: rootDiv.scrollHeight,
            ov: getComputedStyle(rootDiv).overflowY,
          }
        : null,
      main: main
        ? {
            h: main.getBoundingClientRect().height,
            sh: main.scrollHeight,
            ov: getComputedStyle(main).overflowY,
          }
        : null,
      content: content
        ? {
            h: content.getBoundingClientRect().height,
            sh: content.scrollHeight,
            ov: getComputedStyle(content).overflowY,
          }
        : null,
    };
  });
  expect(docMetrics.scrollTop, `${contextLabel}: document.scrollingElement.scrollTop`).toBe(0);
  expect(
    docMetrics.scrollHeight,
    `${contextLabel}: document scrollHeight nie powinien przekraczać viewportu (${JSON.stringify(docMetrics)})`
  ).toBeLessThanOrEqual(docMetrics.innerHeight + 2);
}

async function assertViewShellStickyAndScroll(
  page: Page,
  options: {
    label: string;
    hasTable?: boolean;
    hasTfoot?: boolean;
    tableLocator?: Locator;
  }
): Promise<void> {
  const header = page.getByTestId('view-shell-header').first();
  const content = page.getByTestId('view-shell-content').first();
  await expect(header).toBeVisible();
  await expect(content).toBeVisible();

  await assertNoDocumentScroll(page, `${options.label} (przed przewinięciem)`);

  const headerBefore = await header.boundingBox();
  expect(headerBefore, `${options.label}: view-shell-header boundingBox`).not.toBeNull();

  // Upewnij się, że treść jest rzeczywiście przewijalna pionowo
  const dims = await content.evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  }));
  expect(
    dims.scrollHeight,
    `${options.label}: view-shell-content powinien być przewijalny pionowo (scrollHeight=${dims.scrollHeight}, clientHeight=${dims.clientHeight})`
  ).toBeGreaterThan(dims.clientHeight + 40);

  // Przewiń zawartość ViewShell w dół
  const targetScroll = Math.min(420, Math.max(120, Math.floor((dims.scrollHeight - dims.clientHeight) * 0.6)));
  await content.evaluate((el, y) => {
    el.scrollTop = y;
  }, targetScroll);

  await expect
    .poll(async () => content.evaluate((el) => el.scrollTop), {
      message: `${options.label}: oczekiwano scrollTop > 80 w view-shell-content`,
    })
    .toBeGreaterThan(80);

  await assertNoDocumentScroll(page, `${options.label} (po przewinięciu)`);

  // Nagłówek widoku pozostaje nieruchomy
  const headerAfter = await header.boundingBox();
  expect(headerAfter).not.toBeNull();
  expect(
    Math.abs((headerAfter?.y ?? 0) - (headerBefore?.y ?? 0)),
    `${options.label}: view-shell-header nie może się przesuwać podczas przewijania`
  ).toBeLessThanOrEqual(1.5);

  if (options.hasTable) {
    const table = options.tableLocator ?? content.locator('table').first();
    await expect(table).toBeVisible();
    const thead = table.locator('thead').first();
    await expect(thead).toBeVisible();

    const contentBox = await content.boundingBox();
    const theadBox = await thead.boundingBox();
    expect(contentBox).not.toBeNull();
    expect(theadBox).not.toBeNull();

    const theadStyles = await thead.evaluate((el) => {
      const st = window.getComputedStyle(el);
      const trBg = el.querySelector('tr') ? window.getComputedStyle(el.querySelector('tr')!).backgroundColor : '';
      const thBg = el.querySelector('th') ? window.getComputedStyle(el.querySelector('th')!).backgroundColor : '';
      return {
        position: st.position,
        bg: st.backgroundColor,
        trBg,
        thBg,
      };
    });

    expect(theadStyles.position, `${options.label}: thead position`).toBe('sticky');
    const hasOpaqueHead =
      isOpaqueCssColor(theadStyles.bg) ||
      isOpaqueCssColor(theadStyles.trBg) ||
      isOpaqueCssColor(theadStyles.thBg);
    expect(hasOpaqueHead, `${options.label}: thead musi mieć nieprzezroczyste tło`).toBe(true);

    // Sticky thead musi przylegać do górnej krawędzi przewijanego kontenera (z tolerancją na obramowanie)
    expect(
      Math.abs((theadBox?.y ?? 0) - (contentBox?.y ?? 0)),
      `${options.label}: sticky thead top (${theadBox?.y}) powinien przylegać do content top (${contentBox?.y})`
    ).toBeLessThanOrEqual(4);

    if (options.hasTfoot) {
      const tfoot = table.locator('tfoot').first();
      await expect(tfoot).toBeVisible();
      const tfootBox = await tfoot.boundingBox();
      expect(tfootBox).not.toBeNull();
      const contentBottom = (contentBox?.y ?? 0) + (contentBox?.height ?? 0);
      const tfootBottom = (tfootBox?.y ?? 0) + (tfootBox?.height ?? 0);
      expect(
        Math.abs(tfootBottom - contentBottom),
        `${options.label}: sticky tfoot bottom (${tfootBottom}) powinien przylegać do content bottom (${contentBottom})`
      ).toBeLessThanOrEqual(4);
    }
  }
}

test.describe.serial('P94: ViewShell — stały nagłówek i przewijana zawartość we wszystkich zakładkach', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-viewshell-'));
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
        name: 'Admin ViewShell',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) {
      throw new Error(`setup-admin failed: ${setupRes.status} ${await setupRes.text()}`);
    }

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASS }),
    });
    if (!loginRes.ok) throw new Error(`login failed: ${loginRes.status}`);
    const cookie = extractCookie(loginRes);

    // Firma + Zamawiający
    const compRes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Pracownia Architektoniczna Alfa',
        letter: 'A',
        isActive: true,
        vatPayer: true,
      }),
    });
    if (!compRes.ok) throw new Error(`POST /api/companies failed: ${compRes.status}`);
    const companyId = ((await compRes.json()) as { company: { id: string } }).company.id;

    const cliRes = await fetch(`${baseUrl}/api/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Gmina Stołeczna E2E',
        shortName: 'GSE2E',
        kind: 'public',
      }),
    });
    if (!cliRes.ok) throw new Error(`POST /api/clients failed: ${cliRes.status}`);
    const clientId = ((await cliRes.json()) as { client: { id: string } }).client.id;

    // 45 kontrahentów
    const now = new Date();
    const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const contractorIds: Array<{ id: string; name: string }> = [];

    for (let i = 1; i <= 45; i++) {
      const name = `Podwykonawca Branżowy #${String(i).padStart(2, '0')}`;
      const ctrRes = await fetch(`${baseUrl}/api/contractors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name,
          email: `ctr${i}@example.pl`,
          isActive: true,
        }),
      });
      if (!ctrRes.ok) {
        throw new Error(`POST /api/contractors #${i} failed: ${ctrRes.status} ${await ctrRes.text()}`);
      }
      const ctrJson = (await ctrRes.json()) as { contractor: { id: string; name: string } };
      contractorIds.push({ id: ctrJson.contractor.id, name: ctrJson.contractor.name });
    }

    // 45 projektów (w tym 45 pozycji kosztów z kontrahentami do zakładki "Wg terminów")
    const projectIds: string[] = [];
    for (let i = 1; i <= 45; i++) {
      const ctr = contractorIds[i - 1];
      const projRes = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: `Obiekt Architektoniczny ViewShell #${String(i).padStart(2, '0')}`,
          shortName: `Obiekt VS #${String(i).padStart(2, '0')}`,
          companyId,
          clientId,
          status: i % 5 === 0 ? 'completed' : 'active',
          contractBudget: 100_000 + i * 2500,
          dueDate: addDaysIso(todayUtc, 10 + (i % 45)),
          costs: [
            {
              id: `cost-vs-${i}`,
              title: `Zlecenie branżowe #${String(i).padStart(2, '0')}`,
              category: 'podwykonawca',
              status: 'incurred',
              contractorId: ctr.id,
              contractorName: ctr.name,
              amountNet: 5000 + i * 100,
              amountGross: Math.round((5000 + i * 100) * 1.23 * 100) / 100,
              vatRate: 23,
              deliveryDueDate: addDaysIso(todayUtc, (i % 28) - 5),
              orderStatus: i % 3 === 0 ? 'delivered' : i % 2 === 0 ? 'in_progress' : 'ordered',
            },
          ],
        }),
      });
      if (!projRes.ok) {
        throw new Error(`POST /api/projects #${i} failed: ${projRes.status} ${await projRes.text()}`);
      }
      const projJson = (await projRes.json()) as { project: { id: string } };
      projectIds.push(projJson.project.id);
    }

    const mainProjectId = projectIds[0];

    // 48 zadań (po 12 w każdej z 4 kolumn Kanban oraz w bieżącym miesiącu dla Kalendarza)
    const kanbanStatuses = ['to_do', 'in_progress', 'blocked', 'done'] as const;
    for (let i = 1; i <= 48; i++) {
      const status = kanbanStatuses[(i - 1) % kanbanStatuses.length];
      const dayOfMonth = ((i - 1) % 25) + 1;
      const monthStr = String(todayUtc.getUTCMonth() + 1).padStart(2, '0');
      const yearStr = String(todayUtc.getUTCFullYear());
      const dateStr = `${yearStr}-${monthStr}-${String(dayOfMonth).padStart(2, '0')}`;
      const taskRes = await fetch(`${baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          projectId: mainProjectId,
          title: `Zadanie ViewShell #${String(i).padStart(2, '0')}`,
          type: 'rysunek',
          status,
          priority: i % 6 === 0 ? 'high' : 'normal',
          startDate: dateStr,
          dueDate: dateStr,
          estimatedHours: 8,
        }),
      });
      if (!taskRes.ok) {
        throw new Error(`POST /api/tasks #${i} failed: ${taskRes.status}`);
      }
    }

    // 45 usuniętych zadań do Kosza
    for (let i = 1; i <= 45; i++) {
      const createRes = await fetch(`${baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          projectId: mainProjectId,
          title: `Usunięte zadanie Kosz #${String(i).padStart(2, '0')}`,
          type: 'rysunek',
          status: 'to_do',
          priority: 'normal',
          startDate: addDaysIso(todayUtc, 0),
          dueDate: addDaysIso(todayUtc, 2),
          estimatedHours: 4,
        }),
      });
      if (!createRes.ok) throw new Error(`POST trash task #${i} failed: ${createRes.status}`);
      const created = (await createRes.json()) as { task: { id: string } };
      const delRes = await fetch(`${baseUrl}/api/tasks/${created.task.id}`, {
        method: 'DELETE',
        headers: { Cookie: cookie },
      });
      if (!delRes.ok) throw new Error(`DELETE trash task #${i} failed: ${delRes.status}`);
    }

    // 45 przetargów
    for (let i = 1; i <= 45; i++) {
      const tndRes = await fetch(`${baseUrl}/api/tenders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: `Przetarg Publiczny ViewShell #${String(i).padStart(2, '0')}`,
          clientId,
          submissionDeadline: addDaysIso(todayUtc, 3 + (i % 30)),
          resolutionDate: addDaysIso(todayUtc, 10 + (i % 30)),
          status: i % 4 === 0 ? 'resolved' : 'announced',
        }),
      });
      if (!tndRes.ok) {
        throw new Error(`POST /api/tenders #${i} failed: ${tndRes.status} ${await tndRes.text()}`);
      }
    }
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          serverProc?.kill('SIGKILL');
          resolve();
        }, 3_000);
        serverProc?.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (tempDataDir && fs.existsSync(tempDataDir)) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  for (const theme of ['light', 'dark'] as const) {
    test(`Desktop (${theme}): stały nagłówek i sticky tabele we wszystkich widokach`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width: 1280, height: 800 });
      await loginThroughUi(page, baseUrl, theme);

      const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });

      // 1. Lista zadań
      await nav.getByRole('button', { name: 'Zadania', exact: true }).click();
      await assertViewShellStickyAndScroll(page, {
        label: `Zadania (${theme})`,
        hasTable: true,
      });

      // 2. Drzewo zadań
      await nav.getByRole('button', { name: 'Drzewo zadań', exact: true }).click();
      await assertViewShellStickyAndScroll(page, {
        label: `Drzewo zadań (${theme})`,
      });

      // 3. Tablica Kanban (nagłówki kolumn stałe, kolumny przewijane niezależnie)
      await nav.getByRole('button', { name: 'Tablica Kanban', exact: true }).click();
      await expect(page.getByTestId('view-shell-header')).toBeVisible();
      await assertNoDocumentScroll(page, `Kanban (${theme}) przed`);
      const kanbanHeaderBefore = await page.getByTestId('view-shell-header').boundingBox();
      const firstKanbanCol = page.getByTestId('kanban-col-scroll-to_do');
      await expect(firstKanbanCol).toBeVisible();
      const colDims = await firstKanbanCol.evaluate((el) => ({
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      }));
      expect(colDims.scrollHeight, `Kanban (${theme}): pierwsza kolumna powinna przewijać się pionowo`).toBeGreaterThan(
        colDims.clientHeight + 20
      );
      await firstKanbanCol.evaluate((el) => {
        el.scrollTop = 250;
      });
      await expect
        .poll(async () => firstKanbanCol.evaluate((el) => el.scrollTop))
        .toBeGreaterThan(50);
      const kanbanHeaderAfter = await page.getByTestId('view-shell-header').boundingBox();
      expect(
        Math.abs((kanbanHeaderAfter?.y ?? 0) - (kanbanHeaderBefore?.y ?? 0)),
        `Kanban (${theme}): view-shell-header nieruchomy`
      ).toBeLessThanOrEqual(1.5);
      await assertNoDocumentScroll(page, `Kanban (${theme}) po`);

      // 4. Terminarz (Kalendarz)
      await nav.getByRole('button', { name: 'Terminarz', exact: true }).click();
      await assertViewShellStickyAndScroll(page, {
        label: `Terminarz (${theme})`,
      });

      // 5. Projekty (Kafelki + Lista)
      await nav.getByRole('button', { name: 'Projekty', exact: true }).click();
      await assertViewShellStickyAndScroll(page, {
        label: `Projekty Kafelki (${theme})`,
      });
      await page.getByRole('button', { name: 'Lista', exact: true }).click();
      await assertViewShellStickyAndScroll(page, {
        label: `Projekty Lista (${theme})`,
        hasTable: true,
      });

      // 6. Ekonomia (sticky thead + sticky tfoot)
      await nav.getByRole('button', { name: 'Ekonomia', exact: true }).click();
      await assertViewShellStickyAndScroll(page, {
        label: `Ekonomia (${theme})`,
        hasTable: true,
        hasTfoot: true,
      });

      // 7. Przetargi
      await nav.getByRole('button', { name: /^Przetargi/ }).click();
      await assertViewShellStickyAndScroll(page, {
        label: `Przetargi (${theme})`,
        hasTable: true,
      });

      // 8. Kontrahenci (Lista + Wg terminów)
      await nav.getByRole('button', { name: 'Kontrahenci', exact: true }).click();
      await assertViewShellStickyAndScroll(page, {
        label: `Kontrahenci Lista (${theme})`,
        hasTable: true,
      });
      await page.getByRole('tab', { name: /Wg terminów/i }).click();
      await assertViewShellStickyAndScroll(page, {
        label: `Kontrahenci Wg terminów (${theme})`,
        hasTable: true,
      });

      // 9. Kosz
      await nav.getByRole('button', { name: 'Kosz', exact: true }).click();
      await assertViewShellStickyAndScroll(page, {
        label: `Kosz (${theme})`,
      });
    });
  }

  test('Mobile (<768px): zwijane filtry (<= 40% wysokości), jeden pasek przewijania i brak przewijania dokumentu', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 390, height: 844 });
    await loginThroughUi(page, baseUrl, 'light');

    const mobileViews = [
      { btnName: /^Zadania$/, checkTable: true },
      { btnName: /^Drzewo$/, checkTable: false },
      { btnName: /^Kanban$/, checkTable: false },
      { btnName: /^Ekonomia$/, checkTable: true },
      { btnName: /^Przetargi/, checkTable: true },
      { btnName: /^Kontrahenci$/, checkTable: true },
      { btnName: /^Kosz$/, checkTable: false },
    ];

    for (const view of mobileViews) {
      await page.getByRole('button', { name: view.btnName }).first().click();

      const header = page.getByTestId('view-shell-header').first();
      const content = page.getByTestId('view-shell-content').first();
      await expect(header).toBeVisible();
      await expect(content).toBeVisible();

      // Jeśli jest przycisk Filtry na mobile, powinien domyślnie zwijać filtry i rozwijać po kliknięciu
      const filterToggle = header.getByRole('button', { name: /Filtry/i });
      if ((await filterToggle.count()) > 0) {
        await expect(filterToggle.first()).toHaveAttribute('aria-expanded', 'false');
        const collapsedBox = await header.boundingBox();
        expect(collapsedBox).not.toBeNull();
        expect(
          collapsedBox!.height,
          `Mobile ${view.btnName}: zwinięty nagłówek <= 40% wysokości ekranu (337 px)`
        ).toBeLessThanOrEqual(Math.round(844 * 0.4));

        // Rozwiń i zwiń ponownie
        await filterToggle.first().click();
        await expect(filterToggle.first()).toHaveAttribute('aria-expanded', 'true');
        await filterToggle.first().click();
        await expect(filterToggle.first()).toHaveAttribute('aria-expanded', 'false');
      }

      // W całym widoku na mobile może istnieć co najwyżej jeden pionowy kontener przewijania
      const verticalScrollablesCount = await page.evaluate(() => {
        const all = Array.from(document.querySelectorAll<HTMLElement>('*'));
        return all.filter((el) => {
          const st = window.getComputedStyle(el);
          const isScrollableY = st.overflowY === 'auto' || st.overflowY === 'scroll';
          return isScrollableY && el.scrollHeight > el.clientHeight + 4;
        }).length;
      });
      expect(
        verticalScrollablesCount,
        `Mobile ${view.btnName}: maksymalnie 1 pionowy kontener przewijania`
      ).toBeLessThanOrEqual(1);

      await assertNoDocumentScroll(page, `Mobile ${view.btnName}`);

      // Przewiń zawartość
      await content.evaluate((el) => {
        el.scrollTop = 200;
      });
      await assertNoDocumentScroll(page, `Mobile ${view.btnName} po przewinięciu`);

      if (view.checkTable) {
        const thead = content.locator('table thead').first();
        if ((await thead.count()) > 0) {
          const pos = await thead.evaluate((el) => window.getComputedStyle(el).position);
          expect(pos).toBe('sticky');
        }
      }
    }
  });
});
