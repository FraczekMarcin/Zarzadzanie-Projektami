import { test, expect, Page } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.odbior.e2e@example.pl';
const ADMIN_PASS = 'Katedra-Beton-2026!';
const VIEWER_EMAIL = 'obserwator.odbior.e2e@example.pl';
const VIEWER_PASS = 'Architektura-Beton-2026!';

function addDaysInWarsaw(days: number): string {
  const base = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Warsaw',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const d = new Date(`${base}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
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
  throw new Error(`Serwer E2E P108 nie odpowiedział na ${baseUrl}/api/health`);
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

test.describe.serial('P108: Elementy do odbioru — podkategorie, częściowe wykonanie, okno z listy projektów i szablony (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let viewerUserId = '';
  let project1Id = '';
  let project1Key = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p108-'));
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
        name: 'Administrator Odbiory',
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
        name: 'Jan Obserwator',
        email: VIEWER_EMAIL,
        role: 'viewer',
        password: VIEWER_PASS,
        department: 'Inwestor',
      }),
    });
    if (!viewerRes.ok) throw new Error(`create viewer failed: ${viewerRes.status}`);
    viewerUserId = (await viewerRes.json()).user.id;

    const clientRes = await fetch(`${baseUrl}/api/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Gmina P108 Test',
        kind: 'public',
      }),
    });
    if (!clientRes.ok) throw new Error(`create client failed: ${clientRes.status}`);
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
    }
    if (tempDataDir && fs.existsSync(tempDataDir)) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('1. Tworzenie projektu z podkategoriami odbioru oraz częściowe i pełne wykonanie w szczegółach projektu', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS);
    await page.getByRole('button', { name: 'Projekty', exact: true }).click();
    await page.getByRole('button', { name: 'Zarejestruj nowy projekt' }).click();

    const createDialog = page.getByRole('dialog', { name: /Rejestracja Nowego Projektu/i });
    await expect(createDialog).toBeVisible();
    await createDialog.locator('#project-name-input').fill('Osiedle Parkowe — Odbiory P108');
    await createDialog.locator('#project-client-combobox').click();
    await createDialog.locator('#project-client-combobox').fill('Gmina P108 Test');
    await createDialog.getByRole('option', { name: /Gmina P108 Test/i }).click();
    await createDialog.locator('#project-due-date').fill(addDaysInWarsaw(30));

    const delSection = createDialog.locator('#project-deliverables-section');
    await delSection.locator('#new-deliverable-name').fill('Projekt budowlany');
    await delSection.locator('#new-deliverable-copies').fill('1');
    await delSection.locator('#new-deliverable-unit').fill('egz.');
    await delSection.getByRole('button', { name: 'Dodaj', exact: true }).click();

    const parentRow = delSection.locator('[data-testid="deliverable-item-row"]', {
      has: page.locator('input[value="Projekt budowlany"]'),
    });
    await expect(parentRow).toBeVisible();

    // Dodaj 2 podkategorie bezpośrednio i uzupełnij inline: Wydruk kolor (4 egz.) i Wydruk czarno-biały (2 egz.)
    await parentRow.getByRole('button', { name: 'Dodaj podkategorię do: Projekt budowlany' }).click();
    const firstSubRow = parentRow.locator('[data-testid="deliverable-subitem-row"]').nth(0);
    await expect(firstSubRow).toBeVisible();
    await firstSubRow.getByRole('textbox', { name: /Nazwa podkategorii 1 elementu/i }).fill('Wydruk kolor');
    await firstSubRow.getByRole('spinbutton', { name: /Liczba egzemplarzy podkategorii/i }).fill('4');

    await parentRow.getByRole('button', { name: 'Dodaj kolejną podkategorię do: Projekt budowlany' }).click();
    const secondSubRow = parentRow.locator('[data-testid="deliverable-subitem-row"]').nth(1);
    await expect(secondSubRow).toBeVisible();
    await secondSubRow.getByRole('textbox', { name: /Nazwa podkategorii 2 elementu/i }).fill('Wydruk czarno-biały');
    await secondSubRow.getByRole('spinbutton', { name: /Liczba egzemplarzy podkategorii/i }).fill('2');

    await expect(parentRow.locator('[data-testid="deliverable-subitem-row"]')).toHaveCount(2);
    await expect(parentRow.getByText('Suma: 6 egz.')).toBeVisible();
    await expect(delSection.getByText('0/6 egz. (0/2 poz.)')).toBeVisible();

    // Przypisz obserwatora (viewer) jako członka projektu, by przetestować widok tylko do odczytu w teście 3
    await createDialog.getByRole('button', { name: /Jan Obserwator/i }).click();

    const createResPromise = page.waitForResponse(
      (res) => res.url().endsWith('/api/projects') && res.request().method() === 'POST'
    );
    await createDialog.getByRole('button', { name: 'Zarejestruj projekt' }).click();
    const createRes = await createResPromise;
    expect(createRes.status()).toBe(201);
    const created = (await createRes.json()).project;
    project1Id = created.id;
    project1Key = created.key;
    expect(created.deliverables).toHaveLength(1);
    expect(created.deliverables[0].copies).toBe(6);
    expect(created.deliverables[0].subitems).toHaveLength(2);
    expect(viewerUserId).toBeTruthy();
    await expect(createDialog).toBeHidden();

    // Otwórz szczegóły projektu i ustaw częściowe wykonanie 3/4 na „Wydruk kolor”
    await page.getByRole('button', { name: `Podgląd projektu ${project1Key}` }).click();
    const detailDialog = page.getByRole('dialog');
    await expect(detailDialog).toBeVisible();

    const colorSubRow = detailDialog.locator('[data-testid="deliverable-subitem-row"]').filter({
      has: page.getByRole('checkbox', { name: 'Wykonano wszystko: Wydruk kolor' }),
    });
    const bwSubRow = detailDialog.locator('[data-testid="deliverable-subitem-row"]').filter({
      has: page.getByRole('checkbox', { name: 'Wykonano wszystko: Wydruk czarno-biały' }),
    });

    const partialPatch = page.waitForResponse(
      (res) => res.url().includes('/deliverables/') && res.request().method() === 'PATCH'
    );
    const colorNumInput = colorSubRow.getByRole('spinbutton', {
      name: 'Liczba wykonanych dla: Wydruk kolor',
    });
    await colorNumInput.fill('3');
    await colorNumInput.press('Enter');
    expect((await partialPatch).status()).toBe(200);

    await expect(colorSubRow.getByText('Wykonano 3 z 4 egz.')).toBeVisible();
    await expect(colorSubRow.getByText('Częściowo', { exact: true })).toBeVisible();
    await expect(detailDialog.getByText('3/6 egz. (0/2 poz.)')).toBeVisible();

    // Odznacz pełne wykonanie dla obu podkategorii przez „Wykonano wszystko”
    const patchFull1 = page.waitForResponse(
      (res) => res.url().includes('/deliverables/') && res.request().method() === 'PATCH'
    );
    await colorSubRow.getByRole('checkbox', { name: 'Wykonano wszystko: Wydruk kolor' }).check();
    expect((await patchFull1).status()).toBe(200);

    const patchFull2 = page.waitForResponse(
      (res) => res.url().includes('/deliverables/') && res.request().method() === 'PATCH'
    );
    await bwSubRow.getByRole('checkbox', { name: 'Wykonano wszystko: Wydruk czarno-biały' }).check();
    expect((await patchFull2).status()).toBe(200);

    const parentItemRow = detailDialog.locator('[data-testid="deliverable-item-row"]').first();
    await expect(parentItemRow.getByRole('progressbar', { name: /Postęp elementu nadrzędnego/i })).toHaveAttribute(
      'aria-valuenow',
      '100'
    );
    await expect(detailDialog.getByText('6/6 egz. (2/2 poz.)')).toBeVisible();

    await detailDialog.getByRole('button', { name: 'Zamknij szczegóły projektu' }).click();
    await expect(detailDialog).toHaveCount(0);
  });

  test('2. Szybkie okno z kolumny „Odbiory” na liście projektów, aktualizacja bez przeładowania, potwierdzenie usunięcia i trwałość', async ({
    page,
  }) => {
    let confirmDialogFired = false;
    page.on('dialog', (d) => {
      confirmDialogFired = true;
      void d.dismiss();
    });

    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS);
    await page.getByRole('button', { name: 'Projekty', exact: true }).click();
    await page.getByRole('button', { name: 'Lista', exact: true }).click();

    const table = page.getByRole('table');
    await expect(table).toBeVisible();
    await expect(table.getByRole('columnheader', { name: 'Odbiory' })).toBeVisible();

    const projectRow = table.locator('tbody tr', { hasText: 'Osiedle Parkowe — Odbiory P108' });
    const odbioryBtn = projectRow.getByRole('button', {
      name: /Elementy do odbioru: Osiedle Parkowe — Odbiory P108/i,
    });
    await expect(odbioryBtn).toBeVisible();
    await expect(odbioryBtn).toContainText('6/6 egz. (2/2 poz.)');

    // Kliknięcie komórki Odbiory otwiera okno Grupy A i NIE przełącza widoku na Gantta
    await odbioryBtn.click();
    const quickDialog = page.getByRole('dialog', {
      name: new RegExp(`Elementy do odbioru – ${project1Key}`, 'i'),
    });
    await expect(quickDialog).toBeVisible();
    await expect(page.getByRole('button', { name: 'Projekty', exact: true })).toHaveAttribute(
      'aria-current',
      'page'
    );

    // Zmniejsz liczbę wykonanych o 1 w oknie („Wydruk kolor”: 4 -> 3)
    const colorRow = quickDialog.locator('[data-testid="deliverable-subitem-row"]').filter({
      has: page.getByRole('checkbox', { name: 'Wykonano wszystko: Wydruk kolor' }),
    });
    const stepDownPatch = page.waitForResponse(
      (res) => res.url().includes('/deliverables/') && res.request().method() === 'PATCH'
    );
    await colorRow.getByRole('button', { name: 'Zmniejsz liczbę wykonanych dla: Wydruk kolor' }).click();
    expect((await stepDownPatch).status()).toBe(200);
    await expect(colorRow.getByText('Wykonano 3 z 4 egz.')).toBeVisible();
    await expect(colorRow.getByText('Częściowo', { exact: true })).toBeVisible();

    // Dodaj tymczasowy element i usuń go z potwierdzeniem w oknie (bez window.confirm)
    await quickDialog.getByLabel('Nazwa nowego elementu do odbioru').fill('Tymczasowy załącznik');
    await quickDialog.getByLabel('Liczba egzemplarzy nowego elementu').fill('2');
    const addListPatch = page.waitForResponse(
      (res) => res.url().endsWith(`/api/projects/${project1Id}`) && res.request().method() === 'PATCH'
    );
    await quickDialog.getByRole('button', { name: 'Dodaj', exact: true }).click();
    expect((await addListPatch).status()).toBe(200);

    const tempRow = quickDialog.locator('[data-testid="deliverable-item-row"]', {
      hasText: 'Tymczasowy załącznik',
    });
    await expect(tempRow).toBeVisible();
    await tempRow.getByRole('button', { name: 'Usuń element "Tymczasowy załącznik"' }).click();
    await expect(tempRow.getByText(/Czy na pewno usunąć element/i)).toBeVisible();
    const delListPatch = page.waitForResponse(
      (res) => res.url().endsWith(`/api/projects/${project1Id}`) && res.request().method() === 'PATCH'
    );
    await tempRow.getByRole('button', { name: 'Potwierdź usunięcie elementu Tymczasowy załącznik' }).click();
    expect((await delListPatch).status()).toBe(200);
    await expect(tempRow).toHaveCount(0);
    expect(confirmDialogFired).toBe(false);

    // Zamknięcie Esc zwraca fokus do przycisku w kolumnie Odbiory i aktualizuje licznik bez przeładowania
    await page.keyboard.press('Escape');
    await expect(quickDialog).toHaveCount(0);
    await expect(odbioryBtn).toBeFocused();
    await expect(odbioryBtn).toContainText('5/6 egz. (1/2 poz.)');

    // Trwałość po przeładowaniu strony
    await page.reload();
    await page.getByRole('button', { name: 'Projekty', exact: true }).click();
    await page.getByRole('button', { name: 'Lista', exact: true }).click();
    await expect(
      page.getByRole('button', {
        name: /Elementy do odbioru: Osiedle Parkowe — Odbiory P108/i,
      })
    ).toContainText('5/6 egz. (1/2 poz.)');
  });

  test('3. Użytkownik bez uprawnienia projects.edit (viewer) widzi okno wyłącznie do odczytu', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const viewerPage = await context.newPage();
    try {
      await loginThroughUi(viewerPage, baseUrl, VIEWER_EMAIL, VIEWER_PASS);
      await viewerPage.getByRole('button', { name: 'Projekty', exact: true }).click();
      await viewerPage.getByRole('button', { name: 'Lista', exact: true }).click();

      const odbioryBtn = viewerPage.getByRole('button', {
        name: /Elementy do odbioru: Osiedle Parkowe — Odbiory P108/i,
      });
      await expect(odbioryBtn).toBeVisible();
      await odbioryBtn.click();

      const quickDialog = viewerPage.getByRole('dialog', {
        name: new RegExp(`Elementy do odbioru – ${project1Key}`, 'i'),
      });
      await expect(quickDialog).toBeVisible();
      await expect(quickDialog.getByText('Projekt budowlany')).toBeVisible();
      await expect(quickDialog.getByText('Wydruk kolor')).toBeVisible();
      await expect(quickDialog.getByText(/Tryb tylko do odczytu/i)).toBeVisible();

      // Brak kontrolek edycji w trybie tylko do odczytu
      await expect(quickDialog.getByRole('checkbox')).toHaveCount(0);
      await expect(quickDialog.getByRole('spinbutton')).toHaveCount(0);
      await expect(quickDialog.getByRole('button', { name: /Dodaj|Usuń|Zmniejsz|Zwiększ/i })).toHaveCount(0);

      await quickDialog.getByRole('button', { name: 'Zamknij', exact: true }).click();
      await expect(quickDialog).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test('4. Szablony: edycja podkategorii w TemplateEditorModal, „Utwórz z projektu” i dziedziczenie przy tworzeniu projektu', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl, ADMIN_EMAIL, ADMIN_PASS);

    // Dodaj zadanie do projektu 1, aby móc utworzyć z niego szablon
    const addTaskRes = await page.request.post(`${baseUrl}/api/tasks`, {
      data: {
        projectId: project1Id,
        title: 'Koordynacja wydruków',
        startDate: addDaysInWarsaw(1),
        dueDate: addDaysInWarsaw(6),
        durationDays: 5,
      },
    });
    expect(addTaskRes.status()).toBe(201);
    await page.reload();
    await expect(page.getByRole('button', { name: 'Ustawienia systemu' })).toBeVisible();

    await page.getByRole('button', { name: 'Ustawienia systemu' }).click();
    const settingsDialog = page.getByRole('dialog', { name: /Ustawienia Pracowni/i });
    await settingsDialog.getByRole('tab', { name: /Szablony projektów/i }).click();

    // Utwórz szablon z projektu 1 — powinien przenieść podkategorie bez stanu wykonania
    await settingsDialog.getByRole('button', { name: 'Utwórz z projektu' }).click();
    const fromProjDialog = page.getByRole('dialog', {
      name: /Utwórz szablon z istniejącego projektu/i,
    });
    await expect(fromProjDialog).toBeVisible();
    await expect(fromProjDialog.getByText(/w tym 2 podkat\.; bez stanu wykonania/i)).toBeVisible();
    await fromProjDialog.getByLabel(/Nazwa szablonu/i).fill('Szablon Odbiory P108');
    await fromProjDialog.getByRole('button', { name: 'Utwórz szablon' }).click();
    await expect(fromProjDialog).toBeHidden();

    // Edytuj szablon w TemplateEditorModal: dodaj podkategorię „Wersja PDF” (1 egz.) i sprawdź sumę 7
    const tplCard = settingsDialog
      .locator('div.p-4.rounded-xl', { hasText: 'Szablon Odbiory P108' })
      .first();
    await tplCard.getByRole('button', { name: 'Edytuj', exact: true }).click();
    const editorDialog = page.getByRole('dialog', {
      name: /Edytor szablonu: Szablon Odbiory P108/i,
    });
    await expect(editorDialog).toBeVisible();

    const tplDelRow = editorDialog.locator('[data-testid="template-deliverable-row"]').first();
    await expect(tplDelRow.locator('[data-testid="template-deliverable-subitem-row"]')).toHaveCount(2);
    await expect(
      tplDelRow.getByLabel('Suma egzemplarzy elementu 1: 6')
    ).toBeVisible();

    await tplDelRow.getByRole('button', { name: 'Dodaj podkategorię do Projekt budowlany' }).click();
    await tplDelRow.getByLabel('Nowa podkategoria').fill('Wersja PDF');
    await tplDelRow.getByLabel('Ilość').fill('1');
    await tplDelRow.getByRole('button', { name: 'Dodaj podkategorię', exact: true }).click();

    await expect(tplDelRow.locator('[data-testid="template-deliverable-subitem-row"]')).toHaveCount(3);
    await expect(tplDelRow.getByLabel('Suma egzemplarzy elementu 1: 7')).toBeVisible();

    const saveTplPromise = page.waitForResponse(
      (res) => res.url().includes('/api/templates/') && res.request().method() === 'PUT'
    );
    await editorDialog.getByRole('button', { name: 'Zapisz zmiany' }).click();
    expect((await saveTplPromise).status()).toBe(200);
    await expect(editorDialog).toHaveCount(0);

    await settingsDialog.getByRole('button', { name: 'Zamknij', exact: true }).click();
    await expect(settingsDialog).toHaveCount(0);

    // Utwórz nowy projekt z tego szablonu i sprawdź odziedziczone podkategorie oraz zerowy stan wykonania
    await page.getByRole('button', { name: 'Projekty', exact: true }).click();
    await page.getByRole('button', { name: 'Zarejestruj nowy projekt' }).click();
    const newProjDialog = page.getByRole('dialog', { name: /Rejestracja Nowego Projektu/i });
    const tplSelect = newProjDialog.getByLabel(/Użyj gotowego szablonu procesu/i);
    const tplVal = await tplSelect
      .locator('option', { hasText: 'Szablon Odbiory P108' })
      .getAttribute('value');
    expect(tplVal).toBeTruthy();
    await tplSelect.selectOption(tplVal!);

    const inheritedSection = newProjDialog.locator('#project-deliverables-section');
    await expect(inheritedSection).toContainText('0/7 egz. (0/3 poz.)');
    await expect(
      inheritedSection.locator('[data-testid="deliverable-subitem-row"]')
    ).toHaveCount(3);
    await newProjDialog.locator('#project-client-combobox').click();
    await newProjDialog.locator('#project-client-combobox').fill('Gmina P108 Test');
    await newProjDialog.getByRole('option', { name: /Gmina P108 Test/i }).click();
    await newProjDialog.locator('#project-due-date').fill(addDaysInWarsaw(30));

    const createFromTplRes = page.waitForResponse(
      (res) => res.url().endsWith('/api/projects') && res.request().method() === 'POST'
    );
    await newProjDialog.getByRole('button', { name: 'Zarejestruj projekt' }).click();
    const createdFromTpl = (await (await createFromTplRes).json()).project;
    expect(createdFromTpl.deliverables).toHaveLength(1);
    expect(createdFromTpl.deliverables[0].copies).toBe(7);
    expect(createdFromTpl.deliverables[0].doneCopies).toBe(0);
    expect(createdFromTpl.deliverables[0].subitems).toHaveLength(3);
    expect(
      createdFromTpl.deliverables[0].subitems.every(
        (s: { doneCopies?: number; isDone?: boolean }) => s.doneCopies === 0 && s.isDone === false
      )
    ).toBe(true);
  });
});
