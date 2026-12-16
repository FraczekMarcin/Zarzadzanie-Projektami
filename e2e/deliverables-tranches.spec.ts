import { test, expect, Page } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p114.e2e@example.pl';
const ADMIN_PASS = 'Katedra-Beton-2026!';
const VIEWER_EMAIL = 'obserwator.p114.e2e@example.pl';
const VIEWER_PASS = 'Architektura-Beton-2026!';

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
  throw new Error(`Serwer E2E P114 nie odpowiedział na ${baseUrl}/api/health`);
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

test.describe.serial('P114: Podkategorie z sugerowaną ilością, odbiory przy transzach i pominięcie transzy (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let viewerUserId = '';
  let projectId = '';
  let projectKey = '';
  const projectName = 'Hala Logistyczna P114';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p114-'));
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
        name: 'Admin Transze P114',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);
    const adminCookie = extractCookie(setupRes);

    const viewerRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Ewa Obserwator',
        email: VIEWER_EMAIL,
        role: 'viewer',
        password: VIEWER_PASS,
        department: 'Inwestor',
      }),
    });
    if (!viewerRes.ok) throw new Error(`create viewer failed: ${viewerRes.status}`);
    viewerUserId = (await viewerRes.json()).user.id;

    // Utwórz projekt startowy z transzami (opłacona, I transza, II transza) i 2 elementami do odbioru
    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: projectName,
        memberIds: [viewerUserId],
        projectValue: 12000,
        projectValueGross: 14760,
        projectVatRate: 23,
        paymentTranches: [
          {
            id: 'trn-p114-paid',
            title: 'Zaliczka opłacona',
            amountNet: 2000,
            amountGross: 2460,
            dueDate: '2026-10-01',
            isPaid: true,
            paidAt: '2026-09-28',
          },
          {
            id: 'trn-p114-1',
            title: 'I transza',
            amountNet: 6000,
            amountGross: 7380,
            dueDate: '2026-11-15',
            isPaid: false,
          },
          {
            id: 'trn-p114-2',
            title: 'II transza',
            amountNet: 4000,
            amountGross: 4920,
            dueDate: '2026-12-20',
            isPaid: false,
          },
        ],
        deliverables: [
          {
            id: 'del-p114-tech',
            name: 'Projekt techniczny',
            copies: 5,
            unit: 'egz.',
            isDone: false,
          },
          {
            id: 'del-p114-unassigned',
            name: 'Mapa pomocnicza',
            copies: 1,
            unit: 'kpl.',
            isDone: false,
          },
        ],
      }),
    });
    if (!projRes.ok) throw new Error(`create project failed: ${projRes.status}`);
    const created = (await projRes.json()).project;
    projectId = created.id;
    projectKey = created.key;
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
    }
    if (tempDataDir && fs.existsSync(tempDataDir)) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('1. Kolejne podkategorie z sugerowaną ilością, fokus, edycja baseCopies i powiązanie z transzą', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS);
    await page.getByRole('button', { name: 'Projekty', exact: true }).click();
    await page.getByRole('button', { name: 'Lista', exact: true }).click();

    const table = page.getByRole('table');
    const projectRow = table.locator('tbody tr', { hasText: projectName });
    await projectRow
      .getByRole('button', { name: new RegExp(`Elementy do odbioru: ${projectName}`, 'i') })
      .click();

    const delDialog = page.getByRole('dialog', {
      name: new RegExp(`Elementy do odbioru – ${projectKey}`, 'i'),
    });
    await expect(delDialog).toBeVisible();

    const techRow = delDialog.locator('[data-testid="deliverable-item-row"][data-deliverable-id="del-p114-tech"]');
    await expect(techRow).toBeVisible();

    // Pierwsza podkategoria dziedziczy copies = 5 i fokusuje pole nazwy
    const patch1 = page.waitForResponse(
      (res) => res.url().endsWith(`/api/projects/${projectId}`) && res.request().method() === 'PATCH'
    );
    await techRow.getByRole('button', { name: 'Dodaj podkategorię do: Projekt techniczny' }).click();
    expect((await patch1).status()).toBe(200);

    const subRows = techRow.locator('[data-testid="deliverable-subitem-row"]');
    await expect(subRows).toHaveCount(1);
    const sub1Name = subRows.nth(0).getByRole('textbox', { name: /Nazwa podkategorii 1 elementu/i });
    await expect(sub1Name).toHaveValue('Podkategoria 1');
    await expect(sub1Name).toBeFocused();
    await expect(
      subRows.nth(0).getByRole('spinbutton', { name: /Liczba egzemplarzy podkategorii/i })
    ).toHaveValue('5');

    // Przycisk "Dodaj kolejną podkategorię" pozostaje widoczny pod ostatnią podkategorią
    const addNextBtn = techRow.getByRole('button', {
      name: 'Dodaj kolejną podkategorię do: Projekt techniczny',
    });
    await expect(addNextBtn).toBeVisible();

    // Dodanie 2. i 3. podkategorii — licznik 3/20 i sugerowana ilość 5
    const patch2 = page.waitForResponse(
      (res) => res.url().endsWith(`/api/projects/${projectId}`) && res.request().method() === 'PATCH'
    );
    await addNextBtn.click();
    expect((await patch2).status()).toBe(200);

    const patch3 = page.waitForResponse(
      (res) => res.url().endsWith(`/api/projects/${projectId}`) && res.request().method() === 'PATCH'
    );
    await addNextBtn.click();
    expect((await patch3).status()).toBe(200);

    await expect(subRows).toHaveCount(3);
    await expect(techRow.getByText('3/20 podkategorii')).toBeVisible();
    await expect(techRow.getByText('Sugerowana ilość jak w kategorii głównej: 5')).toBeVisible();
    await expect(subRows.nth(1).getByRole('textbox', { name: /Nazwa podkategorii 2/i })).toHaveValue('Podkategoria 2');
    await expect(subRows.nth(2).getByRole('textbox', { name: /Nazwa podkategorii 3/i })).toHaveValue('Podkategoria 3');
    await expect(subRows.nth(2).getByRole('textbox', { name: /Nazwa podkategorii 3/i })).toBeFocused();

    // Edycja ilości sugerowanej (baseCopies) na 8 wpływa na 4. podkategorię
    const baseCopiesInput = techRow.getByLabel('Ilość sugerowana dla podkategorii:');
    const patchBase = page.waitForResponse(
      (res) => res.url().endsWith(`/api/projects/${projectId}`) && res.request().method() === 'PATCH'
    );
    await baseCopiesInput.fill('8');
    await baseCopiesInput.press('Enter');
    expect((await patchBase).status()).toBe(200);
    await expect(techRow.getByText('Sugerowana ilość jak w kategorii głównej: 8')).toBeVisible();

    const patch4 = page.waitForResponse(
      (res) => res.url().endsWith(`/api/projects/${projectId}`) && res.request().method() === 'PATCH'
    );
    await addNextBtn.click();
    expect((await patch4).status()).toBe(200);
    await expect(subRows).toHaveCount(4);
    await expect(
      subRows.nth(3).getByRole('spinbutton', { name: /Liczba egzemplarzy podkategorii/i })
    ).toHaveValue('8');

    // Usuń 4. podkategorię (wracamy do 3 x 5 = 15 egz.)
    await subRows.nth(3).getByRole('button', { name: 'Usuń podkategorię "Podkategoria 4"' }).click();
    const patchDel4 = page.waitForResponse(
      (res) => res.url().endsWith(`/api/projects/${projectId}`) && res.request().method() === 'PATCH'
    );
    await subRows.nth(3).getByRole('button', { name: 'Potwierdź usunięcie podkategorii Podkategoria 4' }).click();
    expect((await patchDel4).status()).toBe(200);
    await expect(subRows).toHaveCount(3);
    await expect(techRow.getByText('Wykonano 0 z 15 egz.')).toBeVisible();

    // Powiąż „Projekt techniczny” z transzą „I transza”
    const patchLink = page.waitForResponse(
      (res) => res.url().endsWith(`/api/projects/${projectId}`) && res.request().method() === 'PATCH'
    );
    await techRow.getByLabel('Transza płatności:').selectOption('trn-p114-1');
    expect((await patchLink).status()).toBe(200);

    // Oznacz wszystkie 3 podkategorie jako wykonane
    for (let i = 0; i < 3; i += 1) {
      const donePatch = page.waitForResponse(
        (res) => res.url().includes('/deliverables/') && res.request().method() === 'PATCH'
      );
      await subRows.nth(i).getByRole('checkbox', { name: /Wykonano wszystko/i }).check();
      expect((await donePatch).status()).toBe(200);
    }

    await delDialog.getByRole('button', { name: 'Zamknij', exact: true }).click();
    await expect(delDialog).toHaveCount(0);
  });

  test('2. Odbiory przy transzach, pominięcie i przywrócenie transzy oraz aktualizacja Ekonomia', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS);
    await page.getByRole('button', { name: 'Projekty', exact: true }).click();
    await page.getByRole('button', { name: 'Lista', exact: true }).click();

    const projectRow = page.getByRole('table').locator('tbody tr', { hasText: projectName });
    await projectRow.getByRole('button', { name: /Kosztorys i wyceny projektu/i }).click();

    const finDialog = page.getByRole('dialog', { name: projectName });
    await expect(finDialog).toBeVisible();

    // Scoped sprawdzenie transzy I: odbiór „Projekt techniczny”, 15 z 15 egz. (100%) i „Gotowa do rozliczenia”
    const tranche1Row = finDialog.locator('[data-testid="tranche-row"][data-tranche-id="trn-p114-1"]');
    await expect(tranche1Row).toBeVisible();
    await expect(tranche1Row).toContainText('Projekt techniczny');
    await expect(tranche1Row).toContainText('15 z 15 egz. (100%)');
    await expect(tranche1Row).toContainText('Gotowa do rozliczenia');

    // Informacja o nieprzypisanych elementach do odbioru
    const unassignedInfo = finDialog.locator('[data-testid="unassigned-deliverables-info"]');
    await expect(unassignedInfo).toBeVisible();
    await expect(unassignedInfo).toContainText('Mapa pomocnicza');

    // Opłacona transza nie może zostać pominięta
    const paidSkipBtn = finDialog
      .locator('[data-testid="tranche-row"][data-tranche-id="trn-p114-paid"]')
      .getByRole('button', { name: /Pomiń transzę/i });
    await expect(paidSkipBtn).toBeDisabled();
    await expect(paidSkipBtn).toHaveAttribute('title', 'Nie można pominąć zapłaconej transzy');

    // Pominięcie II transzy przez okno potwierdzenia w aplikacji
    const tranche2Row = finDialog.locator('[data-testid="tranche-row"][data-tranche-id="trn-p114-2"]');
    await tranche2Row.getByRole('button', { name: /Pomiń transzę/i }).click();

    const skipDialog = page.getByRole('dialog', { name: /Pomiń transzę płatności/i });
    await expect(skipDialog).toBeVisible();
    await skipDialog.getByLabel(/Powód pominięcia/i).fill('Rezygnacja inwestora z etapu II');

    const skipPatch = page.waitForResponse(
      (res) => res.url().endsWith(`/api/projects/${projectId}`) && res.request().method() === 'PATCH'
    );
    await skipDialog.getByRole('button', { name: 'Potwierdź pominięcie' }).click();
    expect((await skipPatch).status()).toBe(200);
    await expect(skipDialog).toHaveCount(0);

    // Wiersz II transzy oznaczony jako Pominięta z powodem i przyciskiem Przywróć transzę
    await expect(tranche2Row).toContainText('Pominięta');
    await expect(tranche2Row).toContainText('Powód: Rezygnacja inwestora z etapu II');
    await expect(tranche2Row.getByRole('button', { name: /Przywróć transzę/i })).toBeVisible();

    // Górny pasek statystyk pokazuje efektywny przychód (12000 - 4000 = 8000)
    await expect(finDialog.getByTestId('finance-total-revenue')).toContainText('8 000,00 PLN');
    await expect(finDialog.getByText(/Pominięte transze: −4 000,00 zł \(1\)/i).first()).toBeVisible();

    // Zakładka Podsumowanie uwzględnia pominięcie
    await finDialog.getByRole('tab', { name: /Podsumowanie/i }).click();
    await expect(finDialog.getByText('Przychód efektywny: 8 000,00 PLN netto')).toBeVisible();
    await expect(
      finDialog.getByText(/Przychód efektywny i bilans uwzględniają pominięcie wycofanych transz/i)
    ).toBeVisible();

    await finDialog.getByRole('button', { name: 'Zamknij finanse projektu' }).click();
    await expect(finDialog).toHaveCount(0);

    // Widok Ekonomia odzwierciedla pominiętą transzę
    await page.getByRole('button', { name: 'Ekonomia', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Ekonomia i finanse firm' })).toBeVisible();

    const ecoRow = page.getByRole('table').locator('tbody tr', { hasText: projectName });
    await expect(ecoRow).toBeVisible();
    await expect(ecoRow).toContainText('Pominięte');
    await expect(ecoRow).toContainText('8 000,00 zł');
    await expect(ecoRow).toContainText('wpływy: 6 000,00 zł');

    // Szczegóły projektu w Ekonomii pokazują pominiętą transzę i ukryte akcje planowania/opłacenia
    await ecoRow.getByRole('button', { name: projectName }).click();
    await expect(page.getByRole('heading', { name: new RegExp(projectName) })).toBeVisible();
    await expect(page.getByText(/Pominięte transze: −4 000,00 zł \(1\)/i)).toBeVisible();
    await expect(page.getByText('Rezygnacja inwestora z etapu II')).toBeVisible();

    await page.getByRole('button', { name: 'Powrót do listy' }).click();

    // Przywrócenie II transzy z poziomu okna finansów przywraca wartość projektu
    await page.getByRole('button', { name: 'Projekty', exact: true }).click();
    await page.getByRole('button', { name: 'Lista', exact: true }).click();
    await page
      .getByRole('table')
      .locator('tbody tr', { hasText: projectName })
      .getByRole('button', { name: /Kosztorys i wyceny projektu/i })
      .click();

    const finDialog2 = page.getByRole('dialog', { name: projectName });
    const restorePatch = page.waitForResponse(
      (res) => res.url().endsWith(`/api/projects/${projectId}`) && res.request().method() === 'PATCH'
    );
    await finDialog2
      .locator('[data-testid="tranche-row"][data-tranche-id="trn-p114-2"]')
      .getByRole('button', { name: /Przywróć transzę/i })
      .click();
    expect((await restorePatch).status()).toBe(200);
    await expect(finDialog2.getByTestId('finance-total-revenue')).toContainText('12 000,00 PLN');
    await finDialog2.getByRole('button', { name: 'Zamknij finanse projektu' }).click();
  });

  test('3. Użytkownik tylko do odczytu (viewer) nie widzi kontrolek dodawania, wiązania transzy ani pomijania', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const viewerPage = await context.newPage();
    try {
      await loginThroughUi(viewerPage, baseUrl, VIEWER_EMAIL, VIEWER_PASS);
      await viewerPage.getByRole('button', { name: 'Projekty', exact: true }).click();
      await viewerPage.getByRole('button', { name: 'Lista', exact: true }).click();

      const projectRow = viewerPage.getByRole('table').locator('tbody tr', { hasText: projectName });
      await projectRow
        .getByRole('button', { name: new RegExp(`Elementy do odbioru: ${projectName}`, 'i') })
        .click();

      const delDialog = viewerPage.getByRole('dialog', {
        name: new RegExp(`Elementy do odbioru – ${projectKey}`, 'i'),
      });
      await expect(delDialog).toBeVisible();
      await expect(delDialog.getByText(/Transza płatności:/i).first()).toBeVisible();
      await expect(delDialog.getByText('Powiązana z transzą płatności').first()).toBeVisible();
      await expect(delDialog.locator('select')).toHaveCount(0);
      await expect(delDialog.getByRole('button', { name: /Dodaj/i })).toHaveCount(0);
      await delDialog.getByRole('button', { name: 'Zamknij', exact: true }).click();

      // Użytkownik viewer bez finance.view nie ma przycisku Kosztorys i wyceny projektu
      await expect(projectRow.getByRole('button', { name: /Kosztorys i wyceny projektu/i })).toHaveCount(0);
    } finally {
      await context.close();
    }
  });
});
