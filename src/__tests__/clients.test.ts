import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';
import { createApp, CreateAppOptions } from '../../server.js';
import type { Client } from '../types/index.js';
import {
  DEFAULT_CLIENTS,
  DEFAULT_TASK_TYPES,
  DEFAULT_VAT_RATES,
  LEGACY_SAMPLE_CLIENTS,
} from '../utils/variablesSchema.js';
import {
  CLIENT_LIMITS,
  findClientMatchHighlightRanges,
  findTaskTypeUsage,
  findUnusedLegacySampleClients,
  findVatRateUsage,
  isUntouchedLegacySampleClient,
  migrateClientsOnStartup,
  normalizeClientSearchText,
  normalizeClientUniqueKey,
  parseClientsCsv,
  validateClientPayload,
} from '../utils/clients.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ADMIN_PASS = 'Księżyc-Wiosna-2026!';
const USER_PASS = 'Jesień-Kwiaty-2026!';

interface TestServerContext {
  baseUrl: string;
  dataDir: string;
  close: () => Promise<void>;
}

function extractSessionCookie(res: Response): string {
  const anyHeaders = res.headers as any;
  const setCookies: string[] =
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

async function startTestServer(overrides: Partial<CreateAppOptions> = {}): Promise<TestServerContext> {
  const dataDir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'zp-clients-'));
  const shouldCleanupDir = !overrides.dataDir;
  const instance = await createApp({
    dataDir,
    appSecret: TEST_APP_SECRET,
    port: 0,
    isProduction: true,
    setupToken: '',
    googleSyncDisableTimers: true,
    backupWatchDisableTimers: true,
    diskWatchDisableTimers: true,
    remindersDisableTimers: true,
    weeklySummaryDisableTimers: true,
    trustedDevicesDisableTimers: true,
    ...overrides,
  });

  const httpServer = http.createServer(instance.app);
  await new Promise<void>((resolve) => {
    httpServer.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = httpServer.address();
  if (!addr || typeof addr === 'string') {
    await instance.close();
    throw new Error('Brak portu testowego');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    dataDir,
    close: async () => {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await instance.close();
      if (shouldCleanupDir) {
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    },
  };
}

async function setupAdmin(baseUrl: string, email = 'admin@pracownia.pl') {
  const res = await fetch(`${baseUrl}/api/auth/setup-admin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Administrator',
      email,
      password: ADMIN_PASS,
    }),
  });
  expect(res.status).toBe(200);
  return { cookie: extractSessionCookie(res), data: await res.json() };
}

async function createAndLoginUser(
  baseUrl: string,
  adminCookie: string,
  email: string,
  role: 'project_manager' | 'developer' | 'viewer',
  name = `User ${role}`
): Promise<{ id: string; cookie: string }> {
  const createRes = await fetch(`${baseUrl}/api/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({
      name,
      email,
      password: USER_PASS,
      role,
      department: 'Architektura',
    }),
  });
  expect(createRes.status).toBe(200);
  const created = await createRes.json();

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: USER_PASS }),
  });
  expect(loginRes.status).toBe(200);
  return { id: created.user.id, cookie: extractSessionCookie(loginRes) };
}

describe('P81: Wspólna baza zamawiających — funkcje czyste i migracja', () => {
  it('normalizuje polskie znaki, wielkość liter i spacje oraz wyznacza zakresy podświetlenia <mark>', () => {
    expect(normalizeClientSearchText('  GDDKiA   Oddział   Łódź  ')).toBe('gddkia oddzial lodz');
    expect(normalizeClientUniqueKey('  Gmina   Miasto   Kraków  ')).toBe('gminamiastokraków');
    expect(normalizeClientUniqueKey('Gmina Miasto Kraków')).toBe(
      normalizeClientUniqueKey('gmina miasto   kraków')
    );

    const ranges = findClientMatchHighlightRanges('Zarząd Dróg Wojewódzkich Łódź', 'lodz');
    expect(ranges).toEqual([{ start: 25, end: 29 }]);

    const multiToken = findClientMatchHighlightRanges('Gmina Miejska Łódź-Wschód', 'gmina lodz');
    expect(multiToken).toEqual([
      { start: 0, end: 5 },
      { start: 14, end: 18 },
    ]);
  });

  it('waliduje limit 2000 klientów, duplikaty nazwy bez wielkości liter/spacji i niedozwolone klucze', () => {
    const existing: Client[] = [
      { id: 'c1', name: 'Gmina Miasto Kraków', kind: 'public', isActive: true },
    ];

    const dup = validateClientPayload(
      { name: '  gmina   miasto kraków ' },
      { mode: 'create', existingClients: existing }
    );
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.status).toBe(409);

    const maxList: Client[] = Array.from({ length: CLIENT_LIMITS.maxClients }, (_, idx) => ({
      id: `c-${idx}`,
      name: `Klient ${idx}`,
      kind: 'private',
      isActive: true,
    }));
    const overLimit = validateClientPayload(
      { name: 'Klient Nadmiarowy' },
      { mode: 'create', existingClients: maxList }
    );
    expect(overLimit.ok).toBe(false);
    if (!overLimit.ok) expect(overLimit.status).toBe(400);

    const protoObj = JSON.parse('{"name":"Test","__proto__":{"x":1}}');
    expect(
      validateClientPayload(protoObj, { mode: 'create', existingClients: [] }).ok
    ).toBe(false);
  });

  it('parsuje CSV z wykrywaniem separatora, walidacją wierszy i wykrywaniem duplikatów', () => {
    const existing: Client[] = [
      { id: 'c1', name: 'Istniejąca Gmina', kind: 'public', isActive: true },
    ];
    const csv = [
      'nazwa;skrót;rodzaj;nip;e-mail',
      'Nowy Inwestor Sp. z o.o.;NI;prywatny;1234567890;biuro@ni.pl',
      'Zarząd Dróg;ZD;publiczny;9998887776;',
      ';;publiczny;;',
      'istniejąca gmina;;publiczny;;',
      'Nowy Inwestor Sp. z o.o.;;prywatny;;',
      'Błędny Rodzaj;;korporacja;;',
    ].join('\n');

    const parsed = parseClientsCsv(csv, existing);
    expect(parsed.delimiter).toBe(';');
    expect(parsed.validPayloads).toHaveLength(2);
    expect(parsed.validPayloads[0]).toMatchObject({
      name: 'Nowy Inwestor Sp. z o.o.',
      shortName: 'NI',
      kind: 'private',
      nip: '1234567890',
    });
    expect(parsed.validPayloads[1].kind).toBe('public');
    expect(parsed.errors).toHaveLength(4);
    expect(parsed.rows.map((r) => Boolean(r.error))).toEqual([
      false,
      false,
      true,
      true,
      true,
      true,
    ]);
  });

  it('migrateClientsOnStartup idempotentnie scala variables.clients, projekty, kosz i przetargi oraz awansuje do public', () => {
    const state: any = {
      clients: [],
      variables: {
        clients: [
          {
            id: 'legacy-1',
            name: 'Gmina Testowa',
            nip: '1112223344',
            email: 'urzad@gmina.pl',
          },
        ],
      },
      projects: [
        {
          id: 'p1',
          key: '2026-1_A',
          name: 'Droga Gminna',
          clientName: '  gmina   testowa ',
          clientPhone: '+48 123 456',
        },
        {
          id: 'p2',
          key: '2026-2_A',
          name: 'Hala Prywatna',
          clientName: 'Prywatny Inwestor Sp. z o.o.',
          clientAddress: 'ul. Długa 5',
        },
      ],
      trash: [
        {
          id: 'tr1',
          type: 'project',
          payload: {
            project: {
              id: 'p3',
              key: '2025-1_A',
              name: 'Projekt w koszu',
              clientName: 'Prywatny Inwestor Sp. z o.o.',
            },
          },
        },
      ],
      tenders: [
        {
          id: 't1',
          name: 'Przetarg Gminny',
          contractingAuthority: 'Gmina Testowa',
        },
        {
          id: 't2',
          name: 'Przetarg GDDKiA',
          contractingAuthority: 'GDDKiA Oddział Kraków',
        },
      ],
    };

    const first = migrateClientsOnStartup(state);
    expect(first.changed).toBe(true);
    expect(first.totalClients).toBe(3);
    expect(first.createdFromVariables).toBe(1);
    expect(first.createdFromProjects).toBe(1);
    expect(first.createdFromTenders).toBe(1);
    expect(first.promotedToPublic).toBe(1);
    expect(first.linkedProjects).toBe(2);
    expect(first.linkedTrash).toBe(1);
    expect(first.linkedTenders).toBe(2);

    const gmina = state.clients.find((c: Client) => c.id === 'legacy-1');
    expect(gmina.kind).toBe('public');
    expect(gmina.nip).toBe('1112223344');
    expect(gmina.phone).toBe('+48 123 456');
    expect(state.projects[0].clientId).toBe('legacy-1');
    expect(state.projects[0].clientName).toBe('Gmina Testowa');
    expect(state.projects[0].clientNip).toBe('1112223344');
    expect(state.tenders[0].clientId).toBe('legacy-1');

    const second = migrateClientsOnStartup(state);
    expect(second.changed).toBe(false);
    expect(second.totalClients).toBe(3);
    expect(second.createdFromVariables).toBe(0);
    expect(second.createdFromProjects).toBe(0);
    expect(second.createdFromTenders).toBe(0);
  });

  it('findVatRateUsage i findTaskTypeUsage wykrywają użycie w projektach, ofertach, kosztach, zadaniach i koszu', () => {
    const companies = [
      { id: 'c-vat', name: 'A', letter: 'A', isActive: true, vatPayer: true },
      { id: 'c-zw', name: 'B', letter: 'B', isActive: true, vatPayer: false },
    ];
    const appState = {
      companies,
      projects: [
        {
          id: 'p1',
          key: '2026-1_A',
          name: 'Projekt 23%',
          companyId: 'c-vat',
          projectVatRate: 23,
          quotations: [{ id: 'q1', vatRate: 8, taxType: 'vat' }],
          costs: [{ id: 'k1', vatRate: 5 }],
        },
        {
          id: 'p2',
          key: '2026-2_B',
          name: 'Projekt ZW',
          companyId: 'c-zw',
          projectVatRate: 0,
        },
      ],
      tasks: [{ id: 'tsk-1', projectId: 'p1', type: 'milestone' }],
      trash: [
        {
          id: 'tr1',
          type: 'task',
          payload: { task: { id: 'tsk-2', type: 'bug' } },
        },
      ],
    };

    expect(findVatRateUsage({ value: 23 }, appState).totalCount).toBe(1);
    expect(findVatRateUsage({ value: 8 }, appState).totalCount).toBe(1);
    expect(findVatRateUsage({ value: 5 }, appState).totalCount).toBe(1);
    expect(findVatRateUsage({ value: 0, isExempt: true }, appState).totalCount).toBe(1);
    expect(findVatRateUsage({ value: 0, isExempt: false }, appState).totalCount).toBe(0);

    expect(findTaskTypeUsage('milestone', appState).tasksCount).toBe(1);
    expect(findTaskTypeUsage('bug', appState).trashCount).toBe(1);
    expect(findTaskTypeUsage('feature', appState).totalCount).toBe(0);
  });
});

describe('P81: API /api/clients, synchronizacja kopii, przetargi, scalanie, CSV oraz ochrona VAT/typów zadań', () => {
  let ctx: TestServerContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('egzekwuje RBAC dla bazy zamawiających, widoczność danych kontaktowych, unikalność oraz propagację edycji i ochronę przed usunięciem', async () => {
    ctx = await startTestServer();
    const { cookie: adminCookie } = await setupAdmin(ctx.baseUrl);
    const pm = await createAndLoginUser(ctx.baseUrl, adminCookie, 'pm@pracownia.pl', 'project_manager');
    const dev = await createAndLoginUser(ctx.baseUrl, adminCookie, 'dev@pracownia.pl', 'developer');

    // Developer i PM bez clients.edit nie mogą dodawać zamawiającego -> 403
    const devCreateRes = await fetch(`${ctx.baseUrl}/api/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: dev.cookie },
      body: JSON.stringify({ name: 'Nieautoryzowany', kind: 'public' }),
    });
    expect(devCreateRes.status).toBe(403);

    const pmBeforeGrantRes = await fetch(`${ctx.baseUrl}/api/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: pm.cookie },
      body: JSON.stringify({ name: 'Nieautoryzowany PM', kind: 'public' }),
    });
    expect(pmBeforeGrantRes.status).toBe(403);

    // Nadaj PM uprawnienie clients.edit
    await fetch(`${ctx.baseUrl}/api/admin/users/${pm.id}/access`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ permissionGrants: ['clients.edit'] }),
    });

    // PM z clients.edit może dodać zamawiającego
    const createPubRes = await fetch(`${ctx.baseUrl}/api/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: pm.cookie },
      body: JSON.stringify({
        name: 'Gmina Miasto Wrocław',
        shortName: 'GMW',
        kind: 'public',
        nip: '897-138-35-51',
        address: 'pl. Nowy Targ 1-8',
        contactPerson: 'Janina Nowak',
        email: 'kontakt@um.wroc.pl',
        phone: '+48 71 777 77 77',
        notes: 'Poufna notatka zamawiającego',
      }),
    });
    expect(createPubRes.status).toBe(201);
    const createdPub = (await createPubRes.json()).client as Client;
    expect(createdPub.nip).toBe('897-138-35-51');

    // Duplikat różniący się spacjami i wielkością liter -> 409
    const dupRes = await fetch(`${ctx.baseUrl}/api/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: '  gmina   MIASTO wrocław ', kind: 'private' }),
    });
    expect(dupRes.status).toBe(409);

    // Dodaj zamawiającego prywatnego
    const createPrivRes = await fetch(`${ctx.baseUrl}/api/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Deweloper Poludniowy Sp. z o.o.',
        kind: 'private',
        nip: '123-456-78-90',
        contactPerson: 'Piotr Zieliński',
        email: 'piotr@deweloper.pl',
        phone: '+48 600 111 222',
      }),
    });
    expect(createPrivRes.status).toBe(201);
    const createdPriv = (await createPrivRes.json()).client as Client;

    // Widoczność danych kontaktowych w GET /api/clients i GET /api/state:
    // Developer (bez clients.edit i global finance.view) widzi nazwę/skrót/kind, ale bez NIP i danych kontaktowych
    const devClientsRes = await fetch(`${ctx.baseUrl}/api/clients`, {
      headers: { Cookie: dev.cookie },
    });
    expect(devClientsRes.status).toBe(200);
    const devClientsJson = await devClientsRes.json();
    const devPubView = devClientsJson.clients.find((c: Client) => c.id === createdPub.id);
    expect(devPubView.name).toBe('Gmina Miasto Wrocław');
    expect(devPubView.shortName).toBe('GMW');
    expect(devPubView.kind).toBe('public');
    expect(devPubView.nip).toBeUndefined();
    expect(devPubView.email).toBeUndefined();
    expect(devPubView.phone).toBeUndefined();
    expect(devPubView.contactPerson).toBeUndefined();
    expect(devPubView.notes).toBeUndefined();

    // Użytkownik z globalnym finance.view widzi kontakty nawet bez clients.edit
    const viewerFinance = await createAndLoginUser(ctx.baseUrl, adminCookie, 'fin@pracownia.pl', 'viewer');
    await fetch(`${ctx.baseUrl}/api/admin/users/${viewerFinance.id}/access`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ permissionGrants: ['finance.view'] }),
    });
    const finClientsJson = await (
      await fetch(`${ctx.baseUrl}/api/clients`, { headers: { Cookie: viewerFinance.cookie } })
    ).json();
    const finPubView = finClientsJson.clients.find((c: Client) => c.id === createdPub.id);
    expect(finPubView.nip).toBe('897-138-35-51');
    expect(finPubView.contactPerson).toBe('Janina Nowak');

    // Przetarg odrzuca prywatnego zamawiającego (400), akceptuje publicznego (201) i kopiuje dane do projektu
    const badTenderRes = await fetch(`${ctx.baseUrl}/api/tenders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Przetarg prywatny',
        clientId: createdPriv.id,
        resolutionDate: '2026-11-20',
      }),
    });
    expect(badTenderRes.status).toBe(400);

    const compRes = await fetch(`${ctx.baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Biuro A', letter: 'A', isActive: true, vatPayer: true }),
    });
    const companyA = (await compRes.json()).company;

    const okTenderRes = await fetch(`${ctx.baseUrl}/api/tenders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Przetarg Wrocław',
        clientId: createdPub.id,
        resolutionDate: '2026-11-20',
        status: 'resolved',
        bidders: [{ id: 'b1', name: 'Biuro A', isOurs: true, companyId: companyA.id, price: 123000 }],
        winnerBidderId: 'b1',
      }),
    });
    expect(okTenderRes.status).toBe(201);
    const createdTender = (await okTenderRes.json()).tender;
    expect(createdTender.contractingAuthority).toBe('Gmina Miasto Wrocław');

    const copyProjRes = await fetch(`${ctx.baseUrl}/api/tenders/${createdTender.id}/create-project`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({}),
    });
    expect(copyProjRes.status).toBe(201);
    const copiedProj = (await copyProjRes.json()).project;
    expect(copiedProj.clientId).toBe(createdPub.id);
    expect(copiedProj.clientName).toBe('Gmina Miasto Wrocław');
    expect(copiedProj.clientNip).toBe('897-138-35-51');
    expect(copiedProj.clientEmail).toBe('kontakt@um.wroc.pl');

    // Próba zmiany rodzaju na 'private' przy powiązanym przetargu -> 409
    const demoteRes = await fetch(`${ctx.baseUrl}/api/clients/${createdPub.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ kind: 'private' }),
    });
    expect(demoteRes.status).toBe(409);

    // Próba usunięcia powiązanego zamawiającego -> 409
    const blockedDelRes = await fetch(`${ctx.baseUrl}/api/clients/${createdPub.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(blockedDelRes.status).toBe(409);

    // Edycja nazwy i danych kontaktowych propaguje się do powiązanego projektu i przetargu
    const patchClientRes = await fetch(`${ctx.baseUrl}/api/clients/${createdPub.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Urząd Miejski Wrocławia',
        email: 'nowy@um.wroc.pl',
      }),
    });
    expect(patchClientRes.status).toBe(200);
    const patchStats = await patchClientRes.json();
    expect(patchStats.syncStats).toMatchObject({ projectsUpdated: 1, tendersUpdated: 1 });

    const refreshedState = await (
      await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: adminCookie } })
    ).json();
    const syncedProj = refreshedState.state.projects.find((p: any) => p.id === copiedProj.id);
    expect(syncedProj.clientName).toBe('Urząd Miejski Wrocławia');
    expect(syncedProj.clientEmail).toBe('nowy@um.wroc.pl');

    const refreshedTender = await (
      await fetch(`${ctx.baseUrl}/api/tenders/${createdTender.id}`, { headers: { Cookie: adminCookie } })
    ).json();
    expect(refreshedTender.tender.contractingAuthority).toBe('Urząd Miejski Wrocławia');

    // Czyszczenie clientId w projekcie (PATCH /api/projects/:id z clientId: null) usuwa kopie danych
    const clearClientRes = await fetch(`${ctx.baseUrl}/api/projects/${copiedProj.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ clientId: null }),
    });
    expect(clearClientRes.status).toBe(200);
    const clearedProj = (await clearClientRes.json()).project;
    expect(clearedProj.clientId).toBeUndefined();
    expect(clearedProj.clientName).toBeUndefined();
    expect(clearedProj.clientNip).toBeUndefined();

    // Niepowiązany zamawiający prywatny może zostać usunięty -> 200
    const deletePrivRes = await fetch(`${ctx.baseUrl}/api/clients/${createdPriv.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(deletePrivRes.status).toBe(200);

    // Dziennik bezpieczeństwa zawiera client_created, client_updated, client_deleted
    const secEvents = await (
      await fetch(`${ctx.baseUrl}/api/security/events?limit=50`, { headers: { Cookie: adminCookie } })
    ).json();
    const eventTypes = secEvents.events.map((e: any) => e.type);
    expect(eventTypes).toContain('client_created');
    expect(eventTypes).toContain('client_updated');
    expect(eventTypes).toContain('client_deleted');
  });

  it('scala duplikaty (POST /api/clients/merge) i wykonuje podgląd oraz import CSV (POST /api/clients/import)', async () => {
    ctx = await startTestServer();
    const { cookie: adminCookie } = await setupAdmin(ctx.baseUrl);

    const cSrc = (
      await (
        await fetch(`${ctx.baseUrl}/api/clients`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            name: 'GDDKiA Oddział A (duplikat)',
            kind: 'public',
            nip: '526-26-05-735',
          }),
        })
      ).json()
    ).client as Client;

    const cDst = (
      await (
        await fetch(`${ctx.baseUrl}/api/clients`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            name: 'Generalna Dyrekcja Dróg Krajowych i Autostrad',
            shortName: 'GDDKiA',
            kind: 'private', // zostanie awansowany przy przeniesieniu przetargu
          }),
        })
      ).json()
    ).client as Client;

    // Projekt i przetarg powiązane ze źródłem
    const pRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        key: '2026-1_A',
        name: 'Projekt dla duplikatu',
        clientId: cSrc.id,
      }),
    });
    expect(pRes.status).toBe(201);
    const project = (await pRes.json()).project;
    expect(project.clientName).toBe('GDDKiA Oddział A (duplikat)');

    const tRes = await fetch(`${ctx.baseUrl}/api/tenders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Przetarg duplikatu',
        clientId: cSrc.id,
        resolutionDate: '2026-11-18',
      }),
    });
    expect(tRes.status).toBe(201);
    const tender = (await tRes.json()).tender;

    // Scalanie źródła do celu
    const mergeRes = await fetch(`${ctx.baseUrl}/api/clients/merge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ sourceId: cSrc.id, targetId: cDst.id }),
    });
    expect(mergeRes.status).toBe(200);
    const mergeData = await mergeRes.json();
    expect(mergeData.merged).toMatchObject({
      sourceId: cSrc.id,
      targetId: cDst.id,
      projectsMoved: 1,
      tendersMoved: 1,
    });
    expect(mergeData.target.kind).toBe('public');
    expect(mergeData.target.nip).toBe('526-26-05-735');

    // Sprawdź przeniesione powiązania w stanie i przetargu
    const stateAfter = (
      await (await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: adminCookie } })).json()
    ).state;
    expect(stateAfter.clients.some((c: Client) => c.id === cSrc.id)).toBe(false);
    const movedProj = stateAfter.projects.find((p: any) => p.id === project.id);
    expect(movedProj.clientId).toBe(cDst.id);
    expect(movedProj.clientName).toBe('Generalna Dyrekcja Dróg Krajowych i Autostrad');
    expect(movedProj.clientNip).toBe('526-26-05-735');

    const movedTender = (
      await (
        await fetch(`${ctx.baseUrl}/api/tenders/${tender.id}`, { headers: { Cookie: adminCookie } })
      ).json()
    ).tender;
    expect(movedTender.clientId).toBe(cDst.id);
    expect(movedTender.contractingAuthority).toBe('Generalna Dyrekcja Dróg Krajowych i Autostrad');

    // Import CSV: dryRun i zapis właściwy
    const csvPayload = [
      'nazwa;skrót;rodzaj;nip',
      'Miasto Poznań;UMP;publiczny;2090001440',
      'Generalna Dyrekcja Dróg Krajowych i Autostrad;;publiczny;',
    ].join('\n');

    const dryRes = await fetch(`${ctx.baseUrl}/api/clients/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ csvText: csvPayload, dryRun: true }),
    });
    expect(dryRes.status).toBe(200);
    const dryJson = await dryRes.json();
    expect(dryJson.validCount).toBe(1);
    expect(dryJson.errorCount).toBe(1);

    const commitRes = await fetch(`${ctx.baseUrl}/api/clients/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ csvText: csvPayload, dryRun: false }),
    });
    expect(commitRes.status).toBe(201);
    const commitJson = await commitRes.json();
    expect(commitJson.importedCount).toBe(1);
    expect(commitJson.clients[0].name).toBe('Miasto Poznań');
    expect(commitJson.clients[0].kind).toBe('public');

    // Dziennik bezpieczeństwa zawiera client_merged
    const secEvents = await (
      await fetch(`${ctx.baseUrl}/api/security/events?type=client_merged`, {
        headers: { Cookie: adminCookie },
      })
    ).json();
    expect(secEvents.events).toHaveLength(1);
  });

  it('PUT /api/admin/variables zwraca 409 przy próbie usunięcia używanej stawki VAT lub typu zadania', async () => {
    ctx = await startTestServer();
    const { cookie: adminCookie } = await setupAdmin(ctx.baseUrl);

    const compRes = await fetch(`${ctx.baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Firma A', letter: 'A', isActive: true, vatPayer: true }),
    });
    const comp = (await compRes.json()).company;

    // Utwórz projekt z VAT 23% i zadaniem typu 'uzgodnienia'
    const projRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt VAT 23',
        companyId: comp.id,
        projectVatRate: 23,
      }),
    });
    expect(projRes.status).toBe(201);
    const proj = (await projRes.json()).project;

    const taskRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId: proj.id,
        title: 'Uzgodnienie ZUD',
        type: 'uzgodnienia',
      }),
    });
    expect(taskRes.status).toBe(201);

    // Próba usunięcia stawki 23% -> 409
    const delVatRes = await fetch(`${ctx.baseUrl}/api/admin/variables`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        vatRates: DEFAULT_VAT_RATES.filter((v) => v.value !== 23 || v.isExempt),
      }),
    });
    expect(delVatRes.status).toBe(409);
    const delVatJson = await delVatRes.json();
    expect(delVatJson.field).toBe('vatRates');

    // Próba usunięcia typu zadania 'uzgodnienia' -> 409
    const delTaskTypeRes = await fetch(`${ctx.baseUrl}/api/admin/variables`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        taskTypes: DEFAULT_TASK_TYPES.filter((t) => t.id !== 'uzgodnienia'),
      }),
    });
    expect(delTaskTypeRes.status).toBe(409);
    const delTypeJson = await delTaskTypeRes.json();
    expect(delTypeJson.field).toBe('taskTypes');
  });

  it('P89: DEFAULT_CLIENTS jest puste, a migrateClientsOnStartup pomija nieużywane przykłady i zachowuje użyte oraz zmodyfikowane', () => {
    expect(DEFAULT_CLIENTS).toEqual([]);
    expect(LEGACY_SAMPLE_CLIENTS).toHaveLength(3);

    const [nordic, tarasy, pgl] = LEGACY_SAMPLE_CLIENTS;
    expect(isUntouchedLegacySampleClient(nordic)).toBe(true);
    expect(isUntouchedLegacySampleClient({ ...nordic, kind: 'private', isActive: true })).toBe(true);
    // Jakakolwiek zmiana użytkownika wyklucza rekord z przykładów
    expect(isUntouchedLegacySampleClient({ ...nordic, phone: '+48 22 000 00 00' })).toBe(false);
    expect(isUntouchedLegacySampleClient({ ...nordic, notes: 'Ważny klient' })).toBe(false);
    expect(isUntouchedLegacySampleClient({ ...nordic, shortName: 'NI' })).toBe(false);
    expect(isUntouchedLegacySampleClient({ ...nordic, kind: 'public' })).toBe(false);
    expect(isUntouchedLegacySampleClient({ ...nordic, isActive: false })).toBe(false);

    // Scenariusz 1: czysta migracja ze wszystkimi 3 nieużywanymi przykładami -> wszystkie pominięte
    const unusedState: any = {
      clients: [],
      variables: { clients: LEGACY_SAMPLE_CLIENTS.map((c) => ({ ...c })) },
      projects: [],
      trash: [],
      tenders: [],
    };
    const r1 = migrateClientsOnStartup(unusedState);
    expect(r1.createdFromVariables).toBe(0);
    expect(r1.skippedSampleVariables).toBe(3);
    expect(unusedState.clients).toEqual([]);

    // Scenariusz 2: nordic użyty w projekcie, tarasy użyte w przetargu, pgl nieużywany (pominięty)
    const mixedState: any = {
      clients: [],
      variables: {
        clients: [
          { ...nordic },
          { ...tarasy },
          { ...pgl },
        ],
      },
      projects: [
        {
          id: 'p-1',
          key: '2026-1_A',
          name: 'Inwestycja Nordic',
          clientName: '  nordic invest sp. z o.o. ',
        },
      ],
      trash: [],
      tenders: [
        {
          id: 't-1',
          name: 'Przetarg Tarasy',
          contractingAuthority: tarasy.name,
        },
      ],
    };
    const r2 = migrateClientsOnStartup(mixedState);
    expect(r2.createdFromVariables).toBe(2);
    expect(r2.skippedSampleVariables).toBe(1);
    expect(mixedState.clients.map((c: Client) => c.name).sort()).toEqual(
      [nordic.name, tarasy.name].sort()
    );
    const migratedNordic = mixedState.clients.find((c: Client) => c.name === nordic.name);
    expect(migratedNordic.nip).toBe(nordic.nip);
    expect(migratedNordic.email).toBe(nordic.email);
    const migratedTarasy = mixedState.clients.find((c: Client) => c.name === tarasy.name);
    expect(migratedTarasy.kind).toBe('public');

    // Scenariusz 3: pgl użyty w koszu projektów, a nordic zmodyfikowany przez użytkownika -> oba zachowane
    const editedAndTrashState: any = {
      clients: [],
      variables: {
        clients: [
          { ...nordic, notes: 'Zmienione przez użytkownika' },
          { ...tarasy },
          { ...pgl },
        ],
      },
      projects: [],
      trash: [
        {
          id: 'tr-1',
          type: 'project',
          payload: { project: { id: 'p-old', name: 'Stary', clientId: 'cli-3' } },
        },
      ],
      tenders: [],
    };
    const r3 = migrateClientsOnStartup(editedAndTrashState);
    expect(r3.createdFromVariables).toBe(2);
    expect(r3.skippedSampleVariables).toBe(1);
    expect(editedAndTrashState.clients.map((c: Client) => c.name).sort()).toEqual(
      [nordic.name, pgl.name].sort()
    );

    expect(findUnusedLegacySampleClients(editedAndTrashState)).toEqual([]);
  });

  it('P89: nowa baza nie ma przykładowych zamawiających, a POST /api/clients/cleanup-samples usuwa tylko nieużywane, nietknięte przykłady i loguje client_deleted', async () => {
    const [nordic, tarasy, pgl] = LEGACY_SAMPLE_CLIENTS;

    // 1. Nowa instalacja -> pusta lista zamawiających
    ctx = await startTestServer();
    const { cookie: freshAdminCookie } = await setupAdmin(ctx.baseUrl);
    const freshList = await (
      await fetch(`${ctx.baseUrl}/api/clients?withCounts=true`, {
        headers: { Cookie: freshAdminCookie },
      })
    ).json();
    expect(freshList.clients).toEqual([]);
    await ctx.close();
    ctx = null;

    // 2. Istniejąca baza z dawnymi przykładami zmigrowanymi do state.clients:
    //    - nordic: nietknięty, nieużywany -> do usunięcia
    //    - tarasy: nietknięty, ale powiązany z projektem -> ZACHOWANY
    //    - pgl: zmieniony przez użytkownika (inne uwagi), nieużywany -> ZACHOWANY
    //    - realClient: zwykły klient użytkownika -> ZACHOWANY
    const seededDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-clients-p89-'));
    try {
      const initialState = {
        initialized: false,
        revision: 1,
        companies: [{ id: 'comp-a', name: 'Firma A', letter: 'A', isActive: true, vatPayer: true }],
        clients: [
          { ...nordic, kind: 'private', isActive: true },
          { ...tarasy, kind: 'private', isActive: true },
          { ...pgl, kind: 'private', isActive: true, notes: 'Zaktualizowano kontakt' },
          {
            id: 'cli-real',
            name: 'Prawdziwy Inwestor Sp. z o.o.',
            kind: 'private',
            isActive: true,
            createdAt: '2026-11-01T10:00:00Z',
          },
        ],
        variables: {
          clients: LEGACY_SAMPLE_CLIENTS.map((c) => ({ ...c })),
          initialized: true,
        },
        projects: [
          {
            id: 'prj-tarasy',
            key: '2026-1_A',
            name: 'Osiedle Tarasy',
            companyId: 'comp-a',
            clientId: tarasy.id,
            clientName: tarasy.name,
          },
        ],
        tasks: [],
        tenders: [],
        users: [],
        comments: [],
        activityLogs: [],
        trash: [],
      };
      fs.writeFileSync(
        path.join(seededDir, 'app_state.json'),
        JSON.stringify(initialState, null, 2),
        'utf-8'
      );

      ctx = await startTestServer({ dataDir: seededDir });
      const { cookie: adminCookie } = await setupAdmin(ctx.baseUrl);
      const dev = await createAndLoginUser(ctx.baseUrl, adminCookie, 'dev@pracownia.pl', 'developer');

      // Sprawdź flagi isSample w GET /api/clients?withCounts=true
      const beforeRes = await fetch(`${ctx.baseUrl}/api/clients?withCounts=true`, {
        headers: { Cookie: adminCookie },
      });
      expect(beforeRes.status).toBe(200);
      const beforeJson = await beforeRes.json();
      const byId = new Map<string, any>(beforeJson.clients.map((c: any) => [c.id, c]));
      expect(byId.get(nordic.id)?.isSample).toBe(true);
      expect(byId.get(nordic.id)?.totalCount).toBe(0);
      expect(byId.get(tarasy.id)?.isSample).toBe(true);
      expect(byId.get(tarasy.id)?.totalCount).toBe(1);
      expect(byId.get(pgl.id)?.isSample).toBe(false);
      expect(byId.get('cli-real')?.isSample).toBe(false);

      // Brak uprawnień clients.edit -> 403
      const forbiddenRes = await fetch(`${ctx.baseUrl}/api/clients/cleanup-samples`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: dev.cookie },
        body: JSON.stringify({}),
      });
      expect(forbiddenRes.status).toBe(403);

      // Admin wykonuje czyszczenie -> usuwa wyłącznie nordic
      const cleanRes = await fetch(`${ctx.baseUrl}/api/clients/cleanup-samples`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({}),
      });
      expect(cleanRes.status).toBe(200);
      const cleanJson = await cleanRes.json();
      expect(cleanJson.deletedCount).toBe(1);
      expect(cleanJson.deleted).toEqual([{ id: nordic.id, name: nordic.name }]);

      // Pozostają: tarasy (użyty), pgl (zmodyfikowany), cli-real
      const afterJson = await (
        await fetch(`${ctx.baseUrl}/api/clients?withCounts=true`, {
          headers: { Cookie: adminCookie },
        })
      ).json();
      expect(afterJson.clients.map((c: any) => c.id).sort()).toEqual(
        [tarasy.id, pgl.id, 'cli-real'].sort()
      );

      // Zdarzenie client_deleted w dzienniku bezpieczeństwa
      const eventsJson = await (
        await fetch(`${ctx.baseUrl}/api/security/events?type=client_deleted`, {
          headers: { Cookie: adminCookie },
        })
      ).json();
      expect(
        eventsJson.events.some(
          (e: any) =>
            e.type === 'client_deleted' &&
            e.details?.clientId === nordic.id &&
            e.details?.reason === 'sample_cleanup'
        )
      ).toBe(true);

      // Drugie wywołanie jest idempotentne
      const secondClean = await (
        await fetch(`${ctx.baseUrl}/api/clients/cleanup-samples`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({}),
        })
      ).json();
      expect(secondClean.deletedCount).toBe(0);

      // Restart serwera: mimo obecności dawnych przykładów w variables.clients, nordic nie wraca
      await ctx.close();
      ctx = await startTestServer({ dataDir: seededDir });
      const loginRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'admin@pracownia.pl', password: ADMIN_PASS }),
      });
      const reloginCookie = loginRes.headers.get('set-cookie')?.split(';')[0] || '';
      const afterRestartJson = await (
        await fetch(`${ctx.baseUrl}/api/clients`, {
          headers: { Cookie: reloginCookie },
        })
      ).json();
      expect(afterRestartJson.clients.map((c: any) => c.id).sort()).toEqual(
        [tarasy.id, pgl.id, 'cli-real'].sort()
      );
    } finally {
      if (ctx) {
        await ctx.close();
        ctx = null;
      }
      fs.rmSync(seededDir, { recursive: true, force: true });
    }
  });
});
