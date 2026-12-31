import { test, expect, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const ADMIN_EMAIL = 'admin.p141.e2e@example.pl';
const ADMIN_PASS = 'Wiosna-Katowice-2026!';
const AXE_TAGS = ['wcag2a', 'wcag2aa'];

function getTodayIsoWarsaw(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Warsaw',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function addDaysIso(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function getCurrentYearWarsaw(): number {
  return Number(getTodayIsoWarsaw().slice(0, 4));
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
  throw new Error(`Serwer E2E P141 nie odpowiedział na ${baseUrl}/api/health`);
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

async function loginThroughUi(page: Page, baseUrl: string): Promise<void> {
  await page.goto(baseUrl);
  await expect(page.getByRole('button', { name: 'Zaloguj do pracowni' })).toBeVisible();
  await page.getByLabel(/Adres e-mail/i).fill(ADMIN_EMAIL);
  await page.getByLabel(/Hasło dostępu/i).fill(ADMIN_PASS);
  await page.getByRole('button', { name: 'Zaloguj do pracowni' }).click();
  await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
}

test.describe.serial('P141: Ekonomia — płatności i zestawienie (E2E)', () => {
  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';
  const todayIso = getTodayIsoWarsaw();
  const currentYear = getCurrentYearWarsaw();
  const isDec31 = todayIso === `${currentYear}-12-31`;
  const isJanEarly = todayIso <= `${currentYear}-01-10`;
  const costBPlanDate = todayIso;
  const trPlanDate = isDec31 ? todayIso : addDaysIso(todayIso, 1);
  const overdueDate = isJanEarly ? addDaysIso(todayIso, -5) : `${currentYear}-01-02`;
  const overdueLaterDate = isJanEarly ? addDaysIso(todayIso, -1) : `${currentYear}-01-10`;
  const expectedPlannedAsc = trPlanDate > costBPlanDate ? ['cost-b-plan', 'tr-plan'] : ['tr-plan', 'cost-b-plan'];
  let compAId = '';
  let compBId = '';

  test.beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-e2e-p141-'));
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
        name: 'Admin P141',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);
    const adminCookie = extractCookie(setupRes);

    const compARes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Alfa VAT E2E', letter: 'A', vatPayer: true }),
    });
    compAId = (await compARes.json()).company.id as string;

    const compBRes = await fetch(`${baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Beta ZW E2E', letter: 'B', vatPayer: false }),
    });
    compBId = (await compBRes.json()).company.id as string;

    await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Alfa E2E',
        companyId: compAId,
        startDate: `${currentYear}-01-01`,
        dueDate: `${currentYear}-12-31`,
        projectValue: 20_000,
        paymentTranches: [
          {
            id: 'tr-paid',
            title: 'Zaliczka Potwierdzona',
            amountNet: 10_000,
            amountGross: 12_300,
            dueDate: `${currentYear}-01-15`,
            isPaid: true,
            paidAt: `${currentYear}-01-12`,
          },
          {
            id: 'tr-paid-later',
            title: 'Druga Potwierdzona',
            amountNet: 3_000,
            amountGross: 3_690,
            dueDate: `${currentYear}-02-10`,
            isPaid: true,
            paidAt: `${currentYear}-02-10`,
          },
          {
            id: 'tr-overdue',
            title: 'Rata Zaległa Alfa',
            amountNet: 4_000,
            amountGross: 4_920,
            dueDate: overdueDate,
            isPaid: false,
          },
          {
            id: 'tr-overdue-later',
            title: 'Rata Zaległa Nowsza',
            amountNet: 1_500,
            amountGross: 1_845,
            dueDate: overdueLaterDate,
            isPaid: false,
          },
          {
            id: 'tr-plan',
            title: 'Rata Przyszła Alfa',
            amountNet: 6_000,
            amountGross: 7_380,
            dueDate: trPlanDate,
            isPaid: false,
          },
          {
            id: 'tr-prev-year',
            title: 'Płatność Zeszły Rok',
            amountNet: 5_000,
            amountGross: 6_150,
            dueDate: `${currentYear - 1}-05-15`,
            isPaid: true,
            paidAt: `${currentYear - 1}-05-15`,
          },
        ],
      }),
    });

    await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Beta E2E',
        companyId: compBId,
        startDate: `${currentYear - 2}-01-01`,
        dueDate: `${currentYear}-12-31`,
        projectValue: 10_000,
        costs: [
          {
            id: 'cost-b-plan',
            title: 'Geodeta Beta',
            category: 'mapa',
            amountNet: 2_000,
            amountGross: 2_460,
            date: `${currentYear}-02-01`,
            dueDate: costBPlanDate,
            status: 'planned',
            isPaid: false,
          },
          {
            id: 'cost-b-old-year',
            title: 'Archiwalny Koszt Beta',
            category: 'mapa',
            amountNet: 1_000,
            amountGross: 1_230,
            date: `${currentYear - 2}-08-20`,
            dueDate: `${currentYear - 2}-08-20`,
            status: 'planned',
            isPaid: false,
          },
        ],
      }),
    });

    // Uprawnienia do economy.view wyłącznie dla przypisanej firmy (do testu izolacji lat)
    const permRes = await fetch(`${baseUrl}/api/admin/permissions`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        companyMemberPermissions: ['economy.view'],
        currentPassword: ADMIN_PASS,
      }),
    });
    if (!permRes.ok) throw new Error(`permissions update failed: ${permRes.status}`);

    const userRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Scoped Alfa P162',
        email: 'scoped.p162.e2e@example.pl',
        password: ADMIN_PASS,
        role: 'viewer',
      }),
    });
    if (!userRes.ok) throw new Error(`create scoped user failed: ${userRes.status}`);
    const scopedUserId = (await userRes.json()).user.id as string;

    const accessRes = await fetch(`${baseUrl}/api/admin/users/${scopedUserId}/access`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ companyIds: [compAId] }),
    });
    if (!accessRes.ok) throw new Error(`assign scoped user company failed: ${accessRes.status}`);
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
    }
    if (tempDataDir) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('przełącza zakładki, filtruje firmę, pokazuje sekcję Zaległe, eksportuje CSV i przechodzi axe w obu motywach', async ({
    page,
  }) => {
    await loginThroughUi(page, baseUrl);
    await page.getByRole('button', { name: 'Ekonomia' }).click();

    const section = page.getByTestId('economy-payments-section');
    await expect(section).toBeVisible();

    // Sekcja Zaległe i kierunek tekstowy
    await expect(page.getByTestId('economy-payments-overdue-section')).toBeVisible();
    await expect(page.getByTestId('economy-payments-overdue-section')).toContainText('Zaległe');
    await expect(page.getByTestId('economy-payments-overdue-table')).toContainText('Wpływ');
    await expect(page.getByTestId('economy-payments-planned-table')).toContainText('Wydatek');

    // Axe w obu motywach dla widoku Nadchodzące
    await applyTheme(page, 'light');
    expect(
      (
        await new AxeBuilder({ page })
          .include('[data-testid="economy-payments-section"]')
          .withTags(AXE_TAGS)
          .analyze()
      ).violations
    ).toEqual([]);
    await applyTheme(page, 'dark');
    expect(
      (
        await new AxeBuilder({ page })
          .include('[data-testid="economy-payments-section"]')
          .withTags(AXE_TAGS)
          .analyze()
      ).violations
    ).toEqual([]);

    // Filtr firmy
    await page.getByTestId(`economy-payments-company-btn-${compBId}`).click();
    await expect(page.getByTestId('economy-payments-overdue-section')).toBeHidden();
    await expect(page.getByTestId('economy-payments-planned-table')).toContainText('Geodeta Beta');
    await expect(page.getByTestId('economy-payments-planned-table')).not.toContainText('Rata Przyszła Alfa');
    await page.getByTestId('economy-payments-company-btn-all').click();
    await expect(page.getByTestId('economy-payments-overdue-section')).toBeVisible();

    // Eksport CSV z widoku nadchodzących
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('economy-payments-export-csv').click(),
    ]);
    expect(download.suggestedFilename()).toContain('ekonomia-platnosci-nadchodzace');
    const dlPath = await download.path();
    if (dlPath) {
      const content = fs.readFileSync(dlPath, 'utf-8');
      expect(content.startsWith('\uFEFF')).toBe(true);
      expect(content).toContain('Rata Zaległa Alfa');
      expect(content).toContain('2460,00');
    }

    // Zakładka Wykonane (potwierdzone) + axe
    await page.getByTestId('economy-payments-tab-confirmed').click();
    await expect(page.getByTestId('economy-payments-confirmed-table')).toContainText(
      'Zaliczka Potwierdzona'
    );
    await applyTheme(page, 'light');
    expect(
      (
        await new AxeBuilder({ page })
          .include('[data-testid="economy-payments-section"]')
          .withTags(AXE_TAGS)
          .analyze()
      ).violations
    ).toEqual([]);
    await applyTheme(page, 'dark');
    expect(
      (
        await new AxeBuilder({ page })
          .include('[data-testid="economy-payments-section"]')
          .withTags(AXE_TAGS)
          .analyze()
      ).violations
    ).toEqual([]);

    // Zakładka Zestawienie + axe
    await page.getByTestId('economy-payments-tab-summary').click();
    await expect(page.getByTestId('economy-payments-summary-card-potwierdzone')).toBeVisible();
    await expect(page.getByTestId('economy-payments-months-table')).toBeVisible();
    await expect(page.getByTestId('economy-payments-companies-table')).toBeVisible();
    await applyTheme(page, 'light');
    expect(
      (
        await new AxeBuilder({ page })
          .include('[data-testid="economy-payments-section"]')
          .withTags(AXE_TAGS)
          .analyze()
      ).violations
    ).toEqual([]);
    await applyTheme(page, 'dark');
    expect(
      (
        await new AxeBuilder({ page })
          .include('[data-testid="economy-payments-section"]')
          .withTags(AXE_TAGS)
          .analyze()
      ).violations
    ).toEqual([]);
  });

  test('P162: sortuje listy domyślnie od najnowszej, przełącza kierunek na desktopie i wąskim ekranie, obsługuje wyszukiwalny wybór roku i „Niestandardowy” oraz izoluje lata firm', async ({
    page,
  }) => {
    const getRowIds = async (tableTestId: string): Promise<string[]> => {
      return page
        .getByTestId(tableTestId)
        .locator('button[data-payment-id]')
        .evaluateAll((els) => els.map((el) => el.getAttribute('data-payment-id') || ''));
    };

    await loginThroughUi(page, baseUrl);
    await page.getByRole('button', { name: 'Ekonomia' }).click();
    await expect(page.getByTestId('economy-payments-section')).toBeVisible();

    // 1. Domyślne sortowanie od najnowszej (Zaległe i Zaplanowane)
    expect(await getRowIds('economy-payments-overdue-table')).toEqual([
      'tr-overdue-later',
      'tr-overdue',
    ]);
    expect(await getRowIds('economy-payments-planned-table')).toEqual([
      'tr-plan',
      'cost-b-plan',
    ]);

    const overdueSortBtn = page.getByTestId('economy-payments-overdue-table-sort-date');
    await expect(overdueSortBtn).toHaveAttribute('data-sort-direction', 'desc');
    await expect(overdueSortBtn).toHaveAttribute(
      'aria-label',
      'Sortowanie według daty: od najnowszych. Przełącz na od najstarszych.'
    );

    // 2. Przełączenie na od najstarszych na desktopie
    await overdueSortBtn.click();
    await expect(overdueSortBtn).toHaveAttribute('data-sort-direction', 'asc');
    await expect(overdueSortBtn).toHaveAttribute(
      'aria-label',
      'Sortowanie według daty: od najstarszych. Przełącz na od najnowszych.'
    );
    expect(await getRowIds('economy-payments-overdue-table')).toEqual([
      'tr-overdue',
      'tr-overdue-later',
    ]);
    expect(await getRowIds('economy-payments-planned-table')).toEqual(expectedPlannedAsc);

    // 3. Zakładka Wykonane (potwierdzone) — ten sam przełącznik kierunku i powrót na desc
    await page.getByTestId('economy-payments-tab-confirmed').click();
    expect(await getRowIds('economy-payments-confirmed-table')).toEqual([
      'tr-paid',
      'tr-paid-later',
    ]);
    const confirmedSortBtn = page.getByTestId('economy-payments-confirmed-table-sort-date');
    await confirmedSortBtn.click();
    await expect(confirmedSortBtn).toHaveAttribute('data-sort-direction', 'desc');
    expect(await getRowIds('economy-payments-confirmed-table')).toEqual([
      'tr-paid-later',
      'tr-paid',
    ]);

    // 4. Wybór roku z wyszukiwaniem (SearchableSelect)
    const yearInput = page.getByTestId('economy-payments-filter-year');
    await expect(yearInput).toHaveValue(String(currentYear));
    await yearInput.click();
    const listbox = page.getByRole('listbox', { name: 'Opcje wyboru' });
    await expect(listbox).toBeVisible();
    const optionValues = await listbox
      .getByRole('option')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-value') || ''));
    expect(optionValues).toEqual([
      String(currentYear),
      String(currentYear - 1),
      String(currentYear - 2),
    ]);

    await yearInput.fill(String(currentYear - 1));
    await listbox.getByRole('option', { name: String(currentYear - 1) }).dispatchEvent('mousedown');
    await expect(page.getByTestId('economy-payments-filter-from')).toHaveValue(
      `${currentYear - 1}-01-01`
    );
    await expect(page.getByTestId('economy-payments-filter-to')).toHaveValue(
      `${currentYear - 1}-12-31`
    );
    await expect(page.getByTestId('economy-payments-confirmed-table')).toContainText(
      'Płatność Zeszły Rok'
    );

    // 5. Ręczna zmiana dat -> „Niestandardowy”
    await page.getByTestId('economy-payments-filter-from').fill(`${currentYear}-01-01`);
    await page.getByTestId('economy-payments-filter-to').fill(`${currentYear}-06-30`);
    await expect(yearInput).toHaveValue('Niestandardowy');

    // Przywróć bieżący rok przez listę Rok i sprawdź przycisk sortowania na wąskim ekranie
    await yearInput.click();
    await page
      .getByRole('listbox', { name: 'Opcje wyboru' })
      .getByRole('option', { name: String(currentYear) })
      .dispatchEvent('mousedown');
    await expect(page.getByTestId('economy-payments-filter-from')).toHaveValue(
      `${currentYear}-01-01`
    );
    await expect(page.getByTestId('economy-payments-filter-to')).toHaveValue(
      `${currentYear}-12-31`
    );

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByTestId('economy-payments-tab-upcoming').click();
    await expect(page.getByTestId('economy-payments-planned-table-sort-date')).toBeHidden();
    const mobileSortBtn = page.getByTestId('economy-payments-planned-table-sort-date-mobile');
    await expect(mobileSortBtn).toBeVisible();
    await expect(mobileSortBtn).toHaveAttribute('data-sort-direction', 'desc');
    expect(await getRowIds('economy-payments-planned-table')).toEqual([
      'tr-plan',
      'cost-b-plan',
    ]);
    await mobileSortBtn.click();
    await expect(mobileSortBtn).toHaveAttribute('data-sort-direction', 'asc');
    expect(await getRowIds('economy-payments-planned-table')).toEqual(expectedPlannedAsc);

    // 6. Izolacja lat dla użytkownika z dostępem tylko do Firmy A (brak currentYear - 2 z Firmy B)
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'scoped.p162.e2e@example.pl', password: ADMIN_PASS }),
    });
    expect(loginRes.ok).toBe(true);
    const scopedCookie = extractCookie(loginRes);
    const scopedRes = await fetch(`${baseUrl}/api/economy/payments`, {
      headers: { Cookie: scopedCookie },
    });
    expect(scopedRes.status).toBe(200);
    const scopedJson = await scopedRes.json();
    expect(scopedJson.availableYears).toEqual([currentYear, currentYear - 1]);
    expect(scopedJson.availableYears).not.toContain(currentYear - 2);
  });
});
