import { test, expect, Page, Locator } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.marza.e2e@example.pl';
const ADMIN_PASS = 'Atrium-Beton-74!';
const AXE_TAGS = ['wcag2a', 'wcag2aa'];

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
      // Serwer jeszcze startuje
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Serwer E2E Marża nie odpowiedział na ${baseUrl}/api/health`);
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

async function applyTheme(page: Page, theme: 'light' | 'dark'): Promise<void> {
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

async function loginAndOpenEconomy(page: Page, baseUrl: string): Promise<void> {
  await page.goto(baseUrl);
  await expect(page.getByRole('button', { name: 'Zaloguj do pracowni' })).toBeVisible();
  await page.getByLabel(/Adres e-mail/i).fill(ADMIN_EMAIL);
  await page.getByLabel(/Hasło dostępu/i).fill(ADMIN_PASS);
  await page.getByRole('button', { name: 'Zaloguj do pracowni' }).click();
  await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
  const nav = page.getByRole('navigation', { name: 'Główna nawigacja' });
  await nav.getByRole('button', { name: 'Ekonomia', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Ekonomia i finanse firm' })).toBeVisible();
}

async function getHeaderLabels(table: Locator): Promise<string[]> {
  const ths = table.locator('thead tr').first().locator('th');
  const count = await ths.count();
  const labels: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const raw = (await ths.nth(i).innerText()).trim().replace(/\s+/g, ' ');
    labels.push(raw);
  }
  return labels;
}

test.describe.serial('Ekonomia — kolumna Marża w tabeli projektów i firm (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  let companyAId = '';
  let companyBId = '';
  let project1Id = '';
  let project2Id = '';
  let project3Id = '';
  let project4Id = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-economy-margin-'));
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
        name: 'Admin Marża E2E',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);
    const adminCookie = extractCookie(setupRes);
    const adminJson = await setupRes.json();
    const adminId = adminJson.user.id as string;

    // Firma A: płatnik VAT
    const compARes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        letter: 'A',
        name: 'Studio Marża VAT',
        color: 'blue',
        isActive: true,
        vatPayer: true,
      }),
    });
    if (!compARes.ok) throw new Error(`create company A failed: ${compARes.status}`);
    companyAId = (await compARes.json()).company.id as string;

    // Firma B: zwolniona z VAT
    const compBRes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        letter: 'B',
        name: 'Pracownia Marża ZW',
        color: 'emerald',
        isActive: true,
        isVatPayer: false,
        vatExemptionBasis: 'art. 113 ust. 1 ustawy o VAT',
      }),
    });
    if (!compBRes.ok) throw new Error(`create company B failed: ${compBRes.status}`);
    companyBId = (await compBRes.json()).company.id as string;

    // Projekt 1 (Firma A): netto 10000 (brutto 12300), koszt 2000 (VAT 0% -> brutto 2000)
    // Marża netto = +8000 / 10000 = 80,0 %, Marża brutto = +10300 / 12300 = 83,7 %
    const p1Res = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Wysoka Marża',
        companyId: companyAId,
        clientName: 'Inwestor Alfa',
        ownerId: adminId,
        status: 'active',
        startDate: '2026-03-01',
        dueDate: '2026-10-01',
        projectValue: 10000,
        projectVatRate: 23,
        costs: [
          {
            id: 'cost-m1',
            title: 'Koszt projektowy',
            category: 'inne',
            amountNet: 2000,
            amountGross: 2000,
            vatRate: 0,
            status: 'paid',
            isPaid: true,
            date: '2026-04-01',
          },
        ],
      }),
    });
    if (!p1Res.ok) throw new Error(`create project 1 failed: ${p1Res.status}`);
    project1Id = (await p1Res.json()).project.id as string;

    // Projekt 2 (Firma A): netto 4000 (brutto 4920), koszt 5000 (VAT 0% -> brutto 5000)
    // Marża netto = -1000 / 4000 = −25,0 %, Marża brutto = -80 / 4920 = −1,6 %
    const p2Res = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Ujemna Marża',
        companyId: companyAId,
        clientName: 'Inwestor Beta',
        ownerId: adminId,
        status: 'active',
        startDate: '2026-03-05',
        dueDate: '2026-10-15',
        projectValue: 4000,
        projectVatRate: 23,
        costs: [
          {
            id: 'cost-m2',
            title: 'Koszt przekraczający wartość',
            category: 'inne',
            amountNet: 5000,
            amountGross: 5000,
            vatRate: 0,
            status: 'paid',
            isPaid: true,
            date: '2026-04-05',
          },
        ],
      }),
    });
    if (!p2Res.ok) throw new Error(`create project 2 failed: ${p2Res.status}`);
    project2Id = (await p2Res.json()).project.id as string;

    // Projekt 3 (Firma B ZW): wartość 6000 ZW, koszt 1000 netto + 23% VAT = 1230 brutto
    // Bilans = +4770, Marża = 4770 / 6000 = 79,5 % (netto i brutto identyczne dla ZW)
    const p3Res = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt ZW Średnia Marża',
        companyId: companyBId,
        clientName: 'Inwestor Gamma',
        ownerId: adminId,
        status: 'active',
        startDate: '2026-03-10',
        dueDate: '2026-11-01',
        projectValue: 6000,
        projectVatRate: 23,
        costs: [
          {
            id: 'cost-m3',
            title: 'Koszt z VAT',
            category: 'podwykonawca',
            amountNet: 1000,
            amountGross: 1230,
            vatRate: 23,
            status: 'paid',
            isPaid: true,
            date: '2026-04-10',
          },
        ],
      }),
    });
    if (!p3Res.ok) throw new Error(`create project 3 failed: ${p3Res.status}`);
    project3Id = (await p3Res.json()).project.id as string;

    // Projekt 4 (Firma B ZW): wartość 0, koszt 500 -> brak marży ('—' z aria-label)
    const p4Res = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Bez Wartości',
        companyId: companyBId,
        clientName: 'Inwestor Delta',
        ownerId: adminId,
        status: 'planning',
        startDate: '2026-03-15',
        dueDate: '2026-11-15',
        projectValue: 0,
        projectVatRate: 23,
        costs: [
          {
            id: 'cost-m4',
            title: 'Koszt wstępny',
            category: 'inne',
            amountNet: 500,
            amountGross: 500,
            vatRate: 0,
            status: 'paid',
            isPaid: true,
            date: '2026-04-15',
          },
        ],
      }),
    });
    if (!p4Res.ok) throw new Error(`create project 4 failed: ${p4Res.status}`);
    project4Id = (await p4Res.json()).project.id as string;
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
    }
    if (tempDataDir) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('kolumna Marża znajduje się za Bilansem w obu tabelach, obliczenia netto/brutto, sortowanie i wiersz Razem', async ({
    page,
  }) => {
    await loginAndOpenEconomy(page, baseUrl);
    await applyTheme(page, 'light');

    const projectsTable = page.getByRole('table', {
      name: /Zestawienie ekonomiczne projektów/i,
    });
    await expect(projectsTable).toBeVisible();

    const companySummarySection = page.getByTestId('economy-company-summary');
    const companyTable = companySummarySection.getByRole('table');
    await expect(companyTable).toBeVisible();

    // 1. Kolejność kolumn w obu tabelach: "Marża" bezpośrednio po "Bilans"
    const projHeaders = await getHeaderLabels(projectsTable);
    const projBilansIdx = projHeaders.findIndex((h) => h === 'Bilans');
    expect(projBilansIdx).toBeGreaterThan(-1);
    expect(projHeaders[projBilansIdx + 1]).toContain('Marża');

    const compHeaders = await getHeaderLabels(companyTable);
    const compBilansIdx = compHeaders.findIndex((h) => h === 'Bilans');
    expect(compBilansIdx).toBeGreaterThan(-1);
    expect(compHeaders[compBilansIdx + 1]).toContain('Marża');

    // 2. Poprawne wartości marży w trybie Netto
    const p1Row = projectsTable.getByTestId(`economy-project-row-${project1Id}`);
    const p2Row = projectsTable.getByTestId(`economy-project-row-${project2Id}`);
    const p3Row = projectsTable.getByTestId(`economy-project-row-${project3Id}`);
    const p4Row = projectsTable.getByTestId(`economy-project-row-${project4Id}`);
    const projTotalsRow = projectsTable.getByTestId('economy-projects-total-row');

    const projMarginIdx = projBilansIdx + 1;
    await expect(p1Row.locator('td').nth(projMarginIdx)).toContainText('80,0 %');
    await expect(p2Row.locator('td').nth(projMarginIdx)).toContainText('−25,0 %');
    await expect(p3Row.locator('td').nth(projMarginIdx)).toContainText('79,5 %');
    await expect(p4Row.locator('td').nth(projMarginIdx)).toContainText('—');
    await expect(
      p4Row.locator('td').nth(projMarginIdx).getByLabel('Brak marży: wartość projektu wynosi zero')
    ).toBeVisible();

    // Wiersz sum w tabeli projektów (foot ma th[colSpan=4] + td..., więc indeks td = projMarginIdx - 4)
    const projFooterMarginTdIdx = projMarginIdx - 4;
    await expect(projTotalsRow.locator('td').nth(projFooterMarginTdIdx)).toContainText('56,4 %');

    // 3. Tabela Podsumowanie wg firm: łączna marża per firma i łączna w wierszu Razem (nie średnia z wierszy)
    const compMarginIdx = compBilansIdx + 1;
    const compARow = companyTable.getByTestId(`economy-company-row-${companyAId}`);
    const compBRow = companyTable.getByTestId(`economy-company-row-${companyBId}`);
    const compTotalRow = companyTable.getByTestId('economy-company-summary-total');

    await expect(compARow.locator('td').nth(compMarginIdx)).toContainText('50,0 %');
    await expect(compBRow.locator('td').nth(compMarginIdx)).toContainText('71,2 %');
    // Wiersz Razem ma th (Firma) + td (indeks compMarginIdx - 1)
    await expect(compTotalRow.locator('td').nth(compMarginIdx - 1)).toContainText('56,4 %');

    // 4. Sortowanie po kolumnie Marża: rosnąco, potem malejąco; wartości null zawsze na końcu
    const marginSortTh = projectsTable.locator('thead th').nth(projMarginIdx);
    const marginSortBtn = marginSortTh.getByRole('button', { name: /Marża/i });

    await marginSortBtn.click();
    await expect(marginSortTh).toHaveAttribute('aria-sort', 'ascending');
    const ascIds = await projectsTable
      .locator('tbody tr')
      .evaluateAll((rows) => rows.map((r) => r.getAttribute('data-testid')));
    expect(ascIds).toEqual([
      `economy-project-row-${project2Id}`,
      `economy-project-row-${project3Id}`,
      `economy-project-row-${project1Id}`,
      `economy-project-row-${project4Id}`,
    ]);

    await marginSortBtn.click();
    await expect(marginSortTh).toHaveAttribute('aria-sort', 'descending');
    const descIds = await projectsTable
      .locator('tbody tr')
      .evaluateAll((rows) => rows.map((r) => r.getAttribute('data-testid')));
    expect(descIds).toEqual([
      `economy-project-row-${project1Id}`,
      `economy-project-row-${project3Id}`,
      `economy-project-row-${project2Id}`,
      `economy-project-row-${project4Id}`,
    ]);

    // 5. Przełączenie Netto -> Brutto przelicza wartości marży w obu tabelach
    await page.getByRole('button', { name: 'Brutto', exact: true }).click();
    await expect(p1Row.locator('td').nth(projMarginIdx)).toContainText('83,7 %');
    await expect(p2Row.locator('td').nth(projMarginIdx)).toContainText('−1,6 %');
    await expect(p3Row.locator('td').nth(projMarginIdx)).toContainText('79,5 %');
    await expect(projTotalsRow.locator('td').nth(projFooterMarginTdIdx)).toContainText('62,4 %');

    await expect(compARow.locator('td').nth(compMarginIdx)).toContainText('59,3 %');
    await expect(compBRow.locator('td').nth(compMarginIdx)).toContainText('71,2 %');
    await expect(compTotalRow.locator('td').nth(compMarginIdx - 1)).toContainText('62,4 %');

    // 6. Kontrola kontrastu i dostępności WCAG AA w trybie jasnym i ciemnym (obie tabele)
    const lightScan = await new AxeBuilder({ page })
      .include('#main-content')
      .withTags(AXE_TAGS)
      .analyze();
    expect(lightScan.violations).toEqual([]);

    await applyTheme(page, 'dark');
    const darkScan = await new AxeBuilder({ page })
      .include('#main-content')
      .withTags(AXE_TAGS)
      .analyze();
    expect(darkScan.violations).toEqual([]);
  });
});
