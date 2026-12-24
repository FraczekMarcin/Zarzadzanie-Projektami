import { test, expect, Page } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

// Wszystkie dane w tym pliku są w 100% fikcyjne (brak prawdziwych nazw, osób, adresów i kwot).
const ADMIN_EMAIL = 'anna.nowak@pracownia.example';
const ADMIN_PASS = 'Demo-Pracownia-2026!';
const SCREENSHOTS_DIR = path.resolve(process.cwd(), 'docs', 'screenshots');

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
  throw new Error(`Serwer screenshotów nie odpowiedział na ${baseUrl}/api/health`);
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

function addDaysIsoLocal(days: number): string {
  const dt = new Date(Date.now() + days * 86_400_000);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

async function dismissSetupBannersAndToast(page: Page): Promise<void> {
  const labels = [
    'Zamknij powiadomienie',
    'Zamknij informację o migracji kopii zapasowych',
    'Zamknij podpowiedź o konfiguracji poczty na 7 dni',
  ];
  for (const label of labels) {
    const btn = page.getByRole('button', { name: label });
    if (await btn.isVisible().catch(() => false)) {
      await btn.click();
    }
  }
}

async function loginThroughUi(page: Page, baseUrl: string): Promise<void> {
  await page.goto(baseUrl);
  await expect(page.getByRole('button', { name: 'Zaloguj do pracowni' })).toBeVisible();
  await page.getByLabel(/Adres e-mail/i).fill(ADMIN_EMAIL);
  await page.getByLabel(/Hasło dostępu/i).fill(ADMIN_PASS);
  await page.getByRole('button', { name: 'Zaloguj do pracowni' }).click();
  await expect(page.getByRole('button', { name: 'Wyloguj się z systemu' })).toBeVisible();
  await dismissSetupBannersAndToast(page);
}

async function settleView(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle').catch(() => undefined);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 250)))
      )
  );
}

async function saveShot(page: Page, fileName: string): Promise<void> {
  await settleView(page);
  await dismissSetupBannersAndToast(page);
  await settleView(page);
  await page.screenshot({
    path: path.join(SCREENSHOTS_DIR, `${fileName}.png`),
    fullPage: false,
    animations: 'disabled',
  });
}

test.describe.serial('P166: generowanie zrzutów ekranu do README', () => {
  test.skip(process.env.SCREENSHOTS !== '1', 'Uruchamiany wyłącznie przy SCREENSHOTS=1');

  let serverProc: ChildProcess | null = null;
  let tempDataDir = '';
  let baseUrl = '';

  test.beforeAll(async () => {
    fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-screenshots-'));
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
        name: 'Anna Nowak',
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
      }),
    });
    if (!setupRes.ok) throw new Error(`setup-admin failed: ${setupRes.status}`);
    const adminCookie = extractCookie(setupRes);
    const adminUserId = ((await setupRes.json()).user?.id ?? '') as string;

    const createUser = async (
      name: string,
      email: string,
      role: string,
      department: string
    ): Promise<string> => {
      const res = await fetch(`${baseUrl}/api/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name,
          email,
          role,
          department,
          password: crypto.randomBytes(12).toString('hex') + 'A1!',
        }),
      });
      if (!res.ok) throw new Error(`create user ${name} failed: ${res.status}`);
      return (await res.json()).user.id;
    };

    const userPm = await createUser('Marek Kowalski', 'marek.kowalski@pracownia.example', 'project_manager', 'Architektura');
    const userKonstr = await createUser('Zofia Zielińska', 'zofia.zielinska@pracownia.example', 'developer', 'Konstrukcja');
    const userInst = await createUser('Tomasz Wiśniewski', 'tomasz.wisniewski@pracownia.example', 'developer', 'Instalacje');
    const userDrogi = await createUser('Katarzyna Wójcik', 'katarzyna.wojcik@pracownia.example', 'developer', 'Drogownictwo');

    const createCompany = async (body: Record<string, unknown>): Promise<string> => {
      const res = await fetch(`${baseUrl}/api/companies`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`create company failed: ${res.status} ${await res.text()}`);
      return (await res.json()).company.id;
    };

    const compA = await createCompany({
      name: 'Atelier Kwadrat Sp. z o.o.',
      letter: 'A',
      isActive: true,
      vatPayer: true,
    });
    const compB = await createCompany({
      name: 'Studio Linia Biuro Projektowe',
      letter: 'B',
      isActive: true,
      vatPayer: false,
      vatExemptionBasis: 'art. 113 ust. 1 ustawy o VAT',
    });

    const createClient = async (body: Record<string, unknown>): Promise<string> => {
      const res = await fetch(`${baseUrl}/api/clients`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`create client failed: ${res.status} ${await res.text()}`);
      return (await res.json()).client.id;
    };

    const cliGmina = await createClient({ name: 'Gmina Przykładowa', shortName: 'GP', kind: 'public' });
    const cliDrogi = await createClient({ name: 'Powiatowy Zarząd Dróg w Miasteczku', shortName: 'PZDM', kind: 'public' });
    const cliSport = await createClient({ name: 'Miejski Ośrodek Sportu Północ', shortName: 'MOSP', kind: 'public' });
    const cliWms = await createClient({ name: 'Wspólnota Mieszkaniowa Słoneczna', shortName: 'WMS', kind: 'private' });

    const createContractor = async (name: string, email: string, contactPerson: string): Promise<string> => {
      const res = await fetch(`${baseUrl}/api/contractors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ name, email, contactPerson, isActive: true }),
      });
      if (!res.ok) throw new Error(`create contractor ${name} failed: ${res.status} ${await res.text()}`);
      return (await res.json()).contractor.id;
    };

    const ctrGeo = await createContractor('GeoPomiar Przykładowy', 'geodezja@pracownia.example', 'Jan Przykładowy');
    const ctrGrunt = await createContractor('GruntoTest Laboratorium', 'geologia@pracownia.example', 'Ewa Testowa');
    const ctrKonstr = await createContractor('KonstruktoBiuro Demo', 'konstrukcja@pracownia.example', 'Piotr Demo');
    const ctrInst = await createContractor('InstalProjekt Test', 'instalacje@pracownia.example', 'Magda Wzór');
    const ctrDrogi = await createContractor('DrogProjekt Przykład', 'drogi@pracownia.example', 'Adam Nowakowski');

    const createProject = async (body: Record<string, unknown>): Promise<{ id: string; revision: number }> => {
      const res = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`create project failed: ${res.status} ${await res.text()}`);
      const p = (await res.json()).project;
      return { id: p.id, revision: p.revision ?? 1 };
    };

    const projDom = await createProject({
      name: 'Przebudowa Domu Kultury w Miasteczku',
      shortName: 'Dom Kultury',
      companyId: compA,
      clientId: cliGmina,
      ownerId: userPm,
      status: 'active',
      priority: 'high',
      startDate: addDaysIsoLocal(-20),
      dueDate: addDaysIsoLocal(45),
      projectValue: 180_000,
      projectVatRate: 23,
      paymentTranches: [
        {
          id: 'tr-demo-1',
          title: 'I transza – koncepcja',
          amountNet: 50_000,
          amountGross: 61_500,
          dueDate: addDaysIsoLocal(-10),
          isPaid: true,
          paidAt: addDaysIsoLocal(-12),
        },
        {
          id: 'tr-demo-2',
          title: 'II transza – projekt budowlany',
          amountNet: 70_000,
          amountGross: 86_100,
          dueDate: addDaysIsoLocal(18),
          isPaid: false,
        },
        {
          id: 'tr-demo-3',
          title: 'III transza – projekt wykonawczy',
          amountNet: 60_000,
          amountGross: 73_800,
          dueDate: addDaysIsoLocal(45),
          isPaid: false,
        },
      ],
      costs: [
        {
          id: 'cost-demo-1',
          title: 'Mapa do celów projektowych',
          category: 'mapa',
          date: addDaysIsoLocal(-18),
          amountNet: 8_500,
          amountGross: 10_455,
          status: 'paid',
          isPaid: true,
          contractorId: ctrGeo,
          orderStatus: 'accepted',
          deliveryDueDate: addDaysIsoLocal(-8),
        },
        {
          id: 'cost-demo-2',
          title: 'Badania geotechniczne gruntu',
          category: 'geologia',
          date: addDaysIsoLocal(-10),
          amountNet: 12_000,
          amountGross: 14_760,
          status: 'planned',
          isPaid: false,
          dueDate: addDaysIsoLocal(12),
          contractorId: ctrGrunt,
          orderStatus: 'in_progress',
          deliveryDueDate: addDaysIsoLocal(3),
        },
        {
          id: 'cost-demo-3',
          title: 'Projekt konstrukcji dachu',
          category: 'podwykonawca',
          date: addDaysIsoLocal(-5),
          amountNet: 26_000,
          amountGross: 31_980,
          status: 'planned',
          isPaid: false,
          dueDate: addDaysIsoLocal(25),
          contractorId: ctrKonstr,
          orderStatus: 'ordered',
          deliveryDueDate: addDaysIsoLocal(-2),
        },
      ],
    });

    const projDroga = await createProject({
      name: 'Rozbudowa drogi gminnej nr 12',
      shortName: 'Droga 12',
      companyId: compA,
      clientId: cliDrogi,
      ownerId: adminUserId,
      status: 'active',
      priority: 'normal',
      startDate: addDaysIsoLocal(-30),
      dueDate: addDaysIsoLocal(60),
      projectValue: 240_000,
      projectVatRate: 23,
      paymentTranches: [
        {
          id: 'tr-demo-4',
          title: 'Zaliczka na prace geodezyjne',
          amountNet: 80_000,
          amountGross: 98_400,
          dueDate: addDaysIsoLocal(-15),
          isPaid: true,
          paidAt: addDaysIsoLocal(-16),
        },
        {
          id: 'tr-demo-5',
          title: 'Odbiór projektu drogowego',
          amountNet: 160_000,
          amountGross: 196_800,
          dueDate: addDaysIsoLocal(55),
          isPaid: false,
        },
      ],
      costs: [
        {
          id: 'cost-demo-4',
          title: 'Opracowanie organizacji ruchu',
          category: 'podwykonawca',
          date: addDaysIsoLocal(-12),
          amountNet: 18_000,
          amountGross: 22_140,
          status: 'planned',
          isPaid: false,
          dueDate: addDaysIsoLocal(15),
          contractorId: ctrDrogi,
          orderStatus: 'in_progress',
          deliveryDueDate: addDaysIsoLocal(5),
        },
      ],
    });

    const projHala = await createProject({
      name: 'Projekt hali sportowej przy liceum',
      shortName: 'Hala sportowa',
      companyId: compA,
      clientId: cliSport,
      ownerId: userPm,
      status: 'active',
      priority: 'high',
      startDate: addDaysIsoLocal(-12),
      dueDate: addDaysIsoLocal(80),
      projectValue: 320_000,
      projectVatRate: 23,
      paymentTranches: [
        {
          id: 'tr-demo-6',
          title: 'I transza – projekt koncepcyjny',
          amountNet: 90_000,
          amountGross: 110_700,
          dueDate: addDaysIsoLocal(14),
          isPaid: false,
        },
      ],
      costs: [
        {
          id: 'cost-demo-5',
          title: 'Projekt instalacji HVAC',
          category: 'podwykonawca',
          date: addDaysIsoLocal(-4),
          amountNet: 34_000,
          amountGross: 41_820,
          status: 'planned',
          isPaid: false,
          dueDate: addDaysIsoLocal(30),
          contractorId: ctrInst,
          orderStatus: 'ordered',
          deliveryDueDate: addDaysIsoLocal(20),
        },
      ],
    });

    await createProject({
      name: 'Termomodernizacja budynku wielorodzinnego',
      shortName: 'Termomodernizacja',
      companyId: compB,
      clientId: cliWms,
      ownerId: adminUserId,
      status: 'active',
      priority: 'low',
      startDate: addDaysIsoLocal(-15),
      dueDate: addDaysIsoLocal(32),
      projectValue: 95_000,
      paymentTranches: [
        {
          id: 'tr-demo-7',
          title: 'Audyt energetyczny i projekt',
          amountNet: 45_000,
          amountGross: 45_000,
          dueDate: addDaysIsoLocal(22),
          isPaid: false,
        },
      ],
      costs: [
        {
          id: 'cost-demo-6',
          title: 'Obliczenia cieplno-wilgotnościowe',
          category: 'inne',
          date: addDaysIsoLocal(-6),
          amountNet: 9_000,
          amountGross: 11_070,
          status: 'incurred',
          isPaid: false,
          dueDate: addDaysIsoLocal(-1),
          contractorId: ctrInst,
          orderStatus: 'delivered',
          deliveryDueDate: addDaysIsoLocal(-3),
        },
      ],
    });

    const createTask = async (body: Record<string, unknown>): Promise<string> => {
      const res = await fetch(`${baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`create task failed: ${res.status} ${await res.text()}`);
      return (await res.json()).task.id;
    };

    // Hierarchia WBS dla projektu „Dom Kultury” (ładny widok Gantta)
    const phase1 = await createTask({
      projectId: projDom.id,
      title: 'Koncepcja i inwentaryzacja',
      type: 'phase',
      status: 'in_progress',
      assigneeId: userPm,
      startDate: addDaysIsoLocal(-20),
      dueDate: addDaysIsoLocal(3),
    });
    await createTask({
      projectId: projDom.id,
      parentId: phase1,
      title: 'Inwentaryzacja budowlana',
      status: 'done',
      progress: 100,
      assigneeId: userKonstr,
      startDate: addDaysIsoLocal(-20),
      dueDate: addDaysIsoLocal(-12),
    });
    const tMap = await createTask({
      projectId: projDom.id,
      parentId: phase1,
      title: 'Mapa do celów projektowych',
      status: 'done',
      progress: 100,
      assigneeId: userDrogi,
      startDate: addDaysIsoLocal(-17),
      dueDate: addDaysIsoLocal(-7),
    });
    await createTask({
      projectId: projDom.id,
      parentId: phase1,
      title: 'Badania geotechniczne gruntu',
      status: 'in_progress',
      progress: 65,
      assigneeId: userKonstr,
      startDate: addDaysIsoLocal(-10),
      dueDate: addDaysIsoLocal(3),
    });

    const phase2 = await createTask({
      projectId: projDom.id,
      title: 'Projekt budowlany (PAB / PZT)',
      type: 'phase',
      status: 'in_progress',
      assigneeId: userPm,
      startDate: addDaysIsoLocal(-5),
      dueDate: addDaysIsoLocal(25),
    });
    await createTask({
      projectId: projDom.id,
      parentId: phase2,
      title: 'Koncepcja architektoniczna',
      status: 'review',
      progress: 90,
      assigneeId: userPm,
      startDate: addDaysIsoLocal(-5),
      dueDate: addDaysIsoLocal(6),
    });
    await createTask({
      projectId: projDom.id,
      parentId: phase2,
      title: 'Projekt zagospodarowania terenu',
      status: 'in_progress',
      progress: 45,
      assigneeId: userDrogi,
      startDate: addDaysIsoLocal(-1),
      dueDate: addDaysIsoLocal(14),
      dependencies: [tMap],
    });
    await createTask({
      projectId: projDom.id,
      parentId: phase2,
      title: 'Rozwiązania konstrukcyjne',
      status: 'to_do',
      progress: 20,
      assigneeId: userKonstr,
      startDate: addDaysIsoLocal(4),
      dueDate: addDaysIsoLocal(18),
    });
    await createTask({
      projectId: projDom.id,
      parentId: phase2,
      title: 'Uzgodnienia PPOŻ i Sanepid',
      status: 'blocked',
      progress: 0,
      isOfficialDeadline: true,
      assigneeId: adminUserId,
      startDate: addDaysIsoLocal(14),
      dueDate: addDaysIsoLocal(25),
    });

    const phase3 = await createTask({
      projectId: projDom.id,
      title: 'Projekt techniczny i wykonawczy',
      type: 'phase',
      status: 'to_do',
      assigneeId: userInst,
      startDate: addDaysIsoLocal(19),
      dueDate: addDaysIsoLocal(44),
    });
    await createTask({
      projectId: projDom.id,
      parentId: phase3,
      title: 'Instalacje sanitarne i wentylacja',
      status: 'to_do',
      progress: 0,
      assigneeId: userInst,
      startDate: addDaysIsoLocal(19),
      dueDate: addDaysIsoLocal(35),
    });
    await createTask({
      projectId: projDom.id,
      parentId: phase3,
      title: 'Instalacje elektryczne',
      status: 'to_do',
      progress: 0,
      assigneeId: userInst,
      startDate: addDaysIsoLocal(22),
      dueDate: addDaysIsoLocal(38),
    });

    // Dodatkowe zadania dla tablicy Kanban
    await createTask({
      projectId: projDroga.id,
      title: 'Projekt stałej organizacji ruchu',
      status: 'in_progress',
      progress: 50,
      assigneeId: userDrogi,
      startDate: addDaysIsoLocal(-6),
      dueDate: addDaysIsoLocal(10),
    });
    await createTask({
      projectId: projDroga.id,
      title: 'Uzgodnienie zjazdów z posesji',
      status: 'review',
      progress: 85,
      assigneeId: userDrogi,
      startDate: addDaysIsoLocal(-8),
      dueDate: addDaysIsoLocal(4),
    });
    await createTask({
      projectId: projHala.id,
      title: 'Układ funkcjonalny trybun',
      status: 'to_do',
      progress: 10,
      assigneeId: userPm,
      startDate: addDaysIsoLocal(2),
      dueDate: addDaysIsoLocal(16),
    });
    await createTask({
      projectId: projHala.id,
      title: 'Opinia konserwatorska działki',
      status: 'blocked',
      progress: 0,
      isOfficialDeadline: true,
      assigneeId: adminUserId,
      startDate: addDaysIsoLocal(0),
      dueDate: addDaysIsoLocal(12),
    });

    const createTender = async (body: Record<string, unknown>): Promise<void> => {
      const res = await fetch(`${baseUrl}/api/tenders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`create tender failed: ${res.status} ${await res.text()}`);
    };

    await createTender({
      name: 'Dokumentacja projektowa ścieżki pieszo-rowerowej',
      referenceNumber: 'ZP/01/2026',
      status: 'announced',
      participation: 'bidding',
      clientId: cliDrogi,
      companyId: compA,
      submissionDeadline: addDaysIsoLocal(9),
      resolutionDate: addDaysIsoLocal(14),
      authorityBudget: 150_000,
      scopeQuantity: 3.2,
      scopeUnit: 'km',
      bidders: [
        { id: 'bid-demo-1', name: 'Atelier Kwadrat Sp. z o.o.', price: 138_000, isOurs: true, companyId: compA },
      ],
    });

    await createTender({
      name: 'Projekt przebudowy placu miejskiego',
      referenceNumber: 'ZP/02/2026',
      status: 'resolved',
      participation: 'bidding',
      clientId: cliGmina,
      companyId: compA,
      submissionDeadline: addDaysIsoLocal(-20),
      resolutionDate: addDaysIsoLocal(-12),
      authorityBudget: 220_000,
      scopeQuantity: 4500,
      scopeUnit: 'm2',
      winnerBidderId: 'bid-demo-2',
      bidders: [
        { id: 'bid-demo-2', name: 'Atelier Kwadrat Sp. z o.o.', price: 196_000, isOurs: true, companyId: compA },
        { id: 'bid-demo-3', name: 'Pracownia Północ Demo', price: 214_000, isOurs: false },
        { id: 'bid-demo-4', name: 'Biuro Projektowe Przykład', price: 229_000, isOurs: false },
      ],
    });

    await createTender({
      name: 'Modernizacja oświetlenia boiska szkolnego',
      referenceNumber: 'ZP/03/2026',
      status: 'resolved',
      participation: 'bidding',
      clientId: cliSport,
      companyId: compB,
      submissionDeadline: addDaysIsoLocal(-36),
      resolutionDate: addDaysIsoLocal(-28),
      authorityBudget: 85_000,
      scopeQuantity: 1,
      scopeUnit: 'kpl.',
      winnerBidderId: 'bid-demo-5',
      bidders: [
        { id: 'bid-demo-5', name: 'ElektroStudio Przykład', price: 78_000, isOurs: false },
        { id: 'bid-demo-6', name: 'Studio Linia Biuro Projektowe', price: 82_000, isOurs: true, companyId: compB },
      ],
    });

    await createTender({
      name: 'Projekt chodnika wzdłuż ulicy Parkowej',
      referenceNumber: 'ZP/04/2026',
      status: 'announced',
      participation: 'watching',
      clientId: cliDrogi,
      companyId: compA,
      submissionDeadline: addDaysIsoLocal(21),
      resolutionDate: addDaysIsoLocal(25),
      authorityBudget: 110_000,
      scopeQuantity: 1.4,
      scopeUnit: 'km',
    });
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

  test('zapisuje 6 zrzutów ekranu 1440x900 w docs/screenshots', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await loginThroughUi(page, baseUrl);

    const desktopNav = page.getByRole('navigation', { name: 'Główna nawigacja' });

    const main = page.locator('main');

    // 1. Gantt
    await desktopNav.getByRole('button', { name: 'Harmonogram Gantta' }).click();
    await expect(main.getByText('Koncepcja i inwentaryzacja').first()).toBeVisible();
    await saveShot(page, 'gantt');

    // 2. Projekty
    await desktopNav.getByRole('button', { name: 'Projekty' }).click();
    await expect(main.getByText('Dom Kultury').first()).toBeVisible();
    await saveShot(page, 'projekty');

    // 3. Kanban
    await desktopNav.getByRole('button', { name: 'Tablica Kanban' }).click();
    await expect(main.getByText('Koncepcja architektoniczna').first()).toBeVisible();
    await saveShot(page, 'kanban');

    // 4. Ekonomia
    await desktopNav.getByRole('button', { name: 'Ekonomia' }).click();
    await expect(page.getByTestId('economy-kpi-expected-inflow')).toBeVisible();
    await saveShot(page, 'ekonomia');

    // 5. Kontrahenci
    await desktopNav.getByRole('button', { name: 'Kontrahenci' }).click();
    await expect(page.getByRole('heading', { name: /Kontrahenci i podwykonawcy/i })).toBeVisible();
    await expect(main.getByText('GeoPomiar Przykładowy').first()).toBeVisible();
    await saveShot(page, 'kontrahenci');

    // 6. Przetargi
    await desktopNav.getByRole('button', { name: 'Przetargi' }).click();
    await expect(page.getByRole('button', { name: 'Projekt przebudowy placu miejskiego', exact: true })).toBeVisible();
    await saveShot(page, 'przetargi');

    for (const name of ['gantt', 'projekty', 'kanban', 'ekonomia', 'kontrahenci', 'przetargi']) {
      const fullPath = path.join(SCREENSHOTS_DIR, `${name}.png`);
      expect(fs.existsSync(fullPath)).toBe(true);
      expect(fs.statSync(fullPath).size).toBeGreaterThan(10_000);
    }
  });
});
