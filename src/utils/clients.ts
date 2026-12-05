import type { Client, ClientKind, Company, Project, Tender, User } from '../types/index.js';
import { hasForbiddenKeys } from './access.js';
import { can, type PermissionCheckContext } from './permissions.js';
import { LEGACY_SAMPLE_CLIENTS } from './variablesSchema.js';

export const CLIENT_LIMITS = {
  maxClients: 2000,
  nameMax: 200,
  shortNameMax: 60,
  nipMax: 20,
  fieldMax: 200,
  notesMax: 1000,
} as const;

export const CLIENT_KIND_LABELS: Record<ClientKind, string> = {
  public: 'Publiczny',
  private: 'Prywatny',
};

const CLIENT_ALLOWED_KEYS = new Set<string>([
  'name',
  'shortName',
  'kind',
  'nip',
  'address',
  'contactPerson',
  'email',
  'phone',
  'notes',
  'isActive',
]);

export function normalizeClientDisplayName(input: string): string {
  return String(input || '').trim().replace(/\s+/g, ' ');
}

export function normalizeClientUniqueKey(input: string): string {
  return String(input || '').replace(/\s+/g, '').toLowerCase();
}

export function normalizeClientSearchText(input: string): string {
  return String(input || '')
    .toLowerCase()
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function stripPolishDiacriticsPreserveCase(input: string): string {
  return String(input || '')
    .replace(/ł/g, 'l')
    .replace(/Ł/g, 'L')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Zwraca zakresy [start, end) w oryginalnym tekście pasujące do wyszukiwanej frazy
 * (bez rozróżniania wielkości liter i polskich znaków diakrytycznych).
 */
export function findClientMatchHighlightRanges(
  text: string,
  query: string
): Array<{ start: number; end: number }> {
  const source = String(text || '');
  const cleanQuery = normalizeClientSearchText(query);
  if (!source || !cleanQuery) return [];

  // Mapuj każdy indeks znakowy ze źródła na indeks znormalizowany (1-do-1 przy literach i spacjach)
  let folded = '';
  const origIndices: number[] = [];
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const base = stripPolishDiacriticsPreserveCase(ch).toLowerCase();
    for (let k = 0; k < base.length; k += 1) {
      folded += base[k];
      origIndices.push(i);
    }
  }

  const idx = folded.indexOf(cleanQuery);
  if (idx !== -1) {
    const start = origIndices[idx];
    const end = origIndices[idx + cleanQuery.length - 1] + 1;
    return [{ start, end }];
  }

  // Fallback tokenowy dla wielowyrazowych zapytań
  const tokens = cleanQuery.split(' ').filter(Boolean);
  if (tokens.length <= 1) return [];
  const ranges: Array<{ start: number; end: number }> = [];
  for (const tok of tokens) {
    const tIdx = folded.indexOf(tok);
    if (tIdx !== -1) {
      ranges.push({
        start: origIndices[tIdx],
        end: origIndices[tIdx + tok.length - 1] + 1,
      });
    }
  }
  return ranges.sort((a, b) => a.start - b.start);
}

export interface ValidateClientPayloadOptions {
  mode: 'create' | 'patch';
  existingClients: Client[];
  targetId?: string;
}

export type ValidateClientPayloadResult =
  | {
      ok: true;
      data: Partial<Omit<Client, 'id' | 'createdAt' | 'updatedAt'>> & {
        name?: string;
        kind?: ClientKind;
        isActive?: boolean;
      };
    }
  | {
      ok: false;
      status: number;
      error: string;
      field?: string;
    };

export function validateClientPayload(
  raw: unknown,
  options: ValidateClientPayloadOptions
): ValidateClientPayloadResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || hasForbiddenKeys(raw)) {
    return {
      ok: false,
      status: 400,
      error: 'Nieprawidłowy format danych zamawiającego.',
    };
  }

  const input = raw as Record<string, any>;
  for (const key of Object.keys(input)) {
    if (!CLIENT_ALLOWED_KEYS.has(key)) {
      return {
        ok: false,
        status: 400,
        error: `Nieznane pole "${key}" w danych zamawiającego.`,
        field: key,
      };
    }
  }

  if (options.mode === 'create' && options.existingClients.length >= CLIENT_LIMITS.maxClients) {
    return {
      ok: false,
      status: 400,
      error: `Osiągnięto maksymalny limit ${CLIENT_LIMITS.maxClients} zamawiających w bazie.`,
    };
  }

  const result: Record<string, any> = {};

  const hasName = Object.prototype.hasOwnProperty.call(input, 'name');
  if (options.mode === 'create' && (!hasName || typeof input.name !== 'string' || !input.name.trim())) {
    return {
      ok: false,
      status: 400,
      error: 'Nazwa zamawiającego jest wymagana.',
      field: 'name',
    };
  }
  if (hasName) {
    if (typeof input.name !== 'string' || !input.name.trim()) {
      return {
        ok: false,
        status: 400,
        error: 'Nazwa zamawiającego nie może być pusta.',
        field: 'name',
      };
    }
    const cleanName = normalizeClientDisplayName(input.name);
    if (cleanName.length > CLIENT_LIMITS.nameMax) {
      return {
        ok: false,
        status: 400,
        error: `Nazwa zamawiającego nie może przekraczać ${CLIENT_LIMITS.nameMax} znaków.`,
        field: 'name',
      };
    }
    const uniqueKey = normalizeClientUniqueKey(cleanName);
    const duplicate = options.existingClients.find(
      (c) => c && c.id !== options.targetId && normalizeClientUniqueKey(c.name) === uniqueKey
    );
    if (duplicate) {
      return {
        ok: false,
        status: 409,
        error: `Zamawiający o nazwie „${duplicate.name}” już istnieje w bazie.`,
        field: 'name',
      };
    }
    result.name = cleanName;
  }

  const hasShortName = Object.prototype.hasOwnProperty.call(input, 'shortName');
  if (hasShortName) {
    if (input.shortName === null || input.shortName === '') {
      result.shortName = undefined;
    } else if (typeof input.shortName !== 'string') {
      return {
        ok: false,
        status: 400,
        error: 'Nazwa skrócona zamawiającego musi być tekstem.',
        field: 'shortName',
      };
    } else {
      const cleanShort = normalizeClientDisplayName(input.shortName);
      if (cleanShort.length > CLIENT_LIMITS.shortNameMax) {
        return {
          ok: false,
          status: 400,
          error: `Nazwa skrócona zamawiającego nie może przekraczać ${CLIENT_LIMITS.shortNameMax} znaków.`,
          field: 'shortName',
        };
      }
      result.shortName = cleanShort || undefined;
    }
  }

  const hasKind = Object.prototype.hasOwnProperty.call(input, 'kind');
  if (hasKind) {
    if (input.kind !== 'public' && input.kind !== 'private') {
      return {
        ok: false,
        status: 400,
        error: 'Rodzaj zamawiającego musi mieć wartość "public" lub "private".',
        field: 'kind',
      };
    }
    result.kind = input.kind;
  } else if (options.mode === 'create') {
    result.kind = 'private';
  }

  const hasIsActive = Object.prototype.hasOwnProperty.call(input, 'isActive');
  if (hasIsActive) {
    if (typeof input.isActive !== 'boolean') {
      return {
        ok: false,
        status: 400,
        error: 'Pole isActive musi być wartością logiczną.',
        field: 'isActive',
      };
    }
    result.isActive = input.isActive;
  } else if (options.mode === 'create') {
    result.isActive = true;
  }

  const hasNip = Object.prototype.hasOwnProperty.call(input, 'nip');
  if (hasNip) {
    if (input.nip === null || input.nip === '') {
      result.nip = undefined;
    } else if (typeof input.nip !== 'string') {
      return {
        ok: false,
        status: 400,
        error: 'Numer NIP musi być tekstem.',
        field: 'nip',
      };
    } else {
      const trimmed = input.nip.trim();
      if (trimmed.length > CLIENT_LIMITS.nipMax) {
        return {
          ok: false,
          status: 400,
          error: `Numer NIP nie może przekraczać ${CLIENT_LIMITS.nipMax} znaków.`,
          field: 'nip',
        };
      }
      result.nip = trimmed || undefined;
    }
  }

  const textFields: Array<{ key: 'address' | 'contactPerson' | 'email' | 'phone'; label: string }> = [
    { key: 'address', label: 'Adres' },
    { key: 'contactPerson', label: 'Osoba kontaktowa' },
    { key: 'email', label: 'E-mail' },
    { key: 'phone', label: 'Telefon' },
  ];
  for (const { key, label } of textFields) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    const rawVal = input[key];
    if (rawVal === null || rawVal === '') {
      result[key] = undefined;
    } else if (typeof rawVal !== 'string') {
      return {
        ok: false,
        status: 400,
        error: `Pole „${label}” musi być tekstem.`,
        field: key,
      };
    } else {
      const trimmed = rawVal.trim();
      if (trimmed.length > CLIENT_LIMITS.fieldMax) {
        return {
          ok: false,
          status: 400,
          error: `Pole „${label}” nie może przekraczać ${CLIENT_LIMITS.fieldMax} znaków.`,
          field: key,
        };
      }
      result[key] = trimmed || undefined;
    }
  }

  if (Object.prototype.hasOwnProperty.call(input, 'notes')) {
    const rawNotes = input.notes;
    if (rawNotes === null || rawNotes === '') {
      result.notes = undefined;
    } else if (typeof rawNotes !== 'string') {
      return {
        ok: false,
        status: 400,
        error: 'Uwagi zamawiającego muszą być tekstem.',
        field: 'notes',
      };
    } else {
      const trimmed = rawNotes.trim();
      if (trimmed.length > CLIENT_LIMITS.notesMax) {
        return {
          ok: false,
          status: 400,
          error: `Uwagi zamawiającego nie mogą przekraczać ${CLIENT_LIMITS.notesMax} znaków.`,
          field: 'notes',
        };
      }
      result.notes = trimmed || undefined;
    }
  }

  return { ok: true, data: result };
}

type ClientFilterUser =
  | {
      id: string;
      role?: string;
      groupIds?: string[];
      companyIds?: string[];
      permissionGrants?: any[];
      permissionDenials?: any[];
      effectivePermissions?: any[];
    }
  | null
  | undefined;

export function canViewClientContacts(
  user: ClientFilterUser,
  context?: PermissionCheckContext
): boolean {
  if (!user || !user.role) return false;
  if (user.role === 'admin') return true;
  return (
    can(user, 'clients.edit', undefined, context) ||
    can(user, 'finance.view', undefined, context)
  );
}

/**
 * Filtruje dane zamawiającego w odpowiedzi API:
 * - metadane wyboru (id, name, shortName, kind, isActive) dostępne dla zalogowanych
 * - dane kontaktowe (nip, address, contactPerson, email, phone, notes) wyłącznie dla uprawnionych
 *   (`clients.edit` lub globalne `finance.view`).
 */
export function filterClientForUser(
  client: Client,
  user: ClientFilterUser,
  context?: PermissionCheckContext
): Client {
  const base: Client = {
    id: client.id,
    name: client.name,
    ...(client.shortName ? { shortName: client.shortName } : {}),
    kind: client.kind === 'public' ? 'public' : 'private',
    isActive: client.isActive !== false,
  };

  if (canViewClientContacts(user, context)) {
    if (client.nip) base.nip = client.nip;
    if (client.address) base.address = client.address;
    if (client.contactPerson) base.contactPerson = client.contactPerson;
    if (client.email) base.email = client.email;
    if (client.phone) base.phone = client.phone;
    if (client.notes) base.notes = client.notes;
    if (client.createdAt) base.createdAt = client.createdAt;
    if (client.updatedAt) base.updatedAt = client.updatedAt;
  }

  return base;
}

export function filterClientsForUser(
  clients: Client[] | null | undefined,
  user: ClientFilterUser,
  context?: PermissionCheckContext
): Client[] {
  if (!user || !user.role || !Array.isArray(clients)) return [];
  return clients
    .filter((c): c is Client => Boolean(c && typeof c.id === 'string' && typeof c.name === 'string'))
    .map((c) => filterClientForUser(c, user, context));
}

export interface ClientUsageSummary {
  projectsCount: number;
  trashCount: number;
  tendersCount: number;
  totalCount: number;
  projects: Array<{ id: string; key: string; name: string }>;
  tenders: Array<{ id: string; name: string }>;
}

export function findClientUsage(
  appState: { projects?: any[]; trash?: any[]; tenders?: any[] },
  clientId: string
): ClientUsageSummary {
  const projects: Array<{ id: string; key: string; name: string }> = [];
  const tenders: Array<{ id: string; name: string }> = [];
  let trashCount = 0;

  for (const p of Array.isArray(appState.projects) ? appState.projects : []) {
    if (p && p.clientId === clientId) {
      projects.push({ id: p.id || '', key: p.key || '', name: p.name || '' });
    }
  }
  for (const entry of Array.isArray(appState.trash) ? appState.trash : []) {
    if (entry?.type === 'project' && entry?.payload?.project?.clientId === clientId) {
      trashCount += 1;
    }
  }
  for (const t of Array.isArray(appState.tenders) ? appState.tenders : []) {
    if (t && t.clientId === clientId) {
      tenders.push({ id: t.id || '', name: t.name || '' });
    }
  }

  return {
    projectsCount: projects.length,
    trashCount,
    tendersCount: tenders.length,
    totalCount: projects.length + trashCount + tenders.length,
    projects,
    tenders,
  };
}

/**
 * Zastosowuje zaktualizowane pola zamawiającego jako kopie do wyświetlania na powiązanych
 * projektach (aktywnych i w koszu) oraz przetargach.
 */
export function applyClientCopyToProject(project: Record<string, any>, client: Client): boolean {
  let changed = false;
  const setOrDelete = (key: string, nextVal: string | undefined) => {
    const clean = typeof nextVal === 'string' && nextVal.trim() ? nextVal.trim() : undefined;
    if (clean === undefined) {
      if (project[key] !== undefined) {
        delete project[key];
        changed = true;
      }
    } else if (project[key] !== clean) {
      project[key] = clean;
      changed = true;
    }
  };

  setOrDelete('clientName', client.name);
  setOrDelete('clientNip', client.nip);
  setOrDelete('clientAddress', client.address);
  setOrDelete('clientContactPerson', client.contactPerson);
  setOrDelete('clientEmail', client.email);
  setOrDelete('clientPhone', client.phone);

  return changed;
}

export function syncClientCopiesInState(
  appState: { projects?: any[]; trash?: any[]; tenders?: any[] },
  client: Client
): { projectsUpdated: number; trashUpdated: number; tendersUpdated: number } {
  let projectsUpdated = 0;
  let trashUpdated = 0;
  let tendersUpdated = 0;

  for (const p of Array.isArray(appState.projects) ? appState.projects : []) {
    if (p && p.clientId === client.id) {
      if (applyClientCopyToProject(p, client)) {
        projectsUpdated += 1;
      }
    }
  }

  for (const entry of Array.isArray(appState.trash) ? appState.trash : []) {
    if (entry?.type === 'project' && entry?.payload?.project?.clientId === client.id) {
      if (applyClientCopyToProject(entry.payload.project, client)) {
        trashUpdated += 1;
      }
    }
  }

  for (const t of Array.isArray(appState.tenders) ? appState.tenders : []) {
    if (t && t.clientId === client.id && t.contractingAuthority !== client.name) {
      t.contractingAuthority = client.name;
      tendersUpdated += 1;
    }
  }

  return { projectsUpdated, trashUpdated, tendersUpdated };
}

export type MergeClientsResult =
  | {
      ok: true;
      source: Client;
      target: Client;
      projectsMoved: number;
      trashMoved: number;
      tendersMoved: number;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

export function mergeClientsInState(
  appState: { clients?: Client[]; projects?: any[]; trash?: any[]; tenders?: any[] },
  sourceId: string,
  targetId: string
): MergeClientsResult {
  if (!sourceId || !targetId) {
    return { ok: false, status: 400, error: 'Wskaż obu zamawiających do scalenia.' };
  }
  if (sourceId === targetId) {
    return {
      ok: false,
      status: 400,
      error: 'Nie można scalić tego samego zamawiającego ze samym sobą.',
    };
  }

  const clients = Array.isArray(appState.clients) ? appState.clients : [];
  const sourceIdx = clients.findIndex((c) => c && c.id === sourceId);
  const target = clients.find((c) => c && c.id === targetId);
  if (sourceIdx === -1 || !target) {
    return {
      ok: false,
      status: 404,
      error: 'Jeden ze wskazanych zamawiających nie istnieje w bazie.',
    };
  }

  const source = clients[sourceIdx];
  // Jeśli przetarg był powiązany ze źródłem, cel musi mieć rodzaj 'public'
  let tendersMoved = 0;
  let projectsMoved = 0;
  let trashMoved = 0;

  for (const t of Array.isArray(appState.tenders) ? appState.tenders : []) {
    if (t && t.clientId === source.id) {
      t.clientId = target.id;
      t.contractingAuthority = target.name;
      tendersMoved += 1;
    }
  }

  if (tendersMoved > 0 && target.kind !== 'public') {
    target.kind = 'public';
  }

  // Uzupełnij brakujące dane kontaktowe na rekordzie docelowym z rekordu źródłowego
  if (!target.shortName && source.shortName) target.shortName = source.shortName;
  if (!target.nip && source.nip) target.nip = source.nip;
  if (!target.address && source.address) target.address = source.address;
  if (!target.contactPerson && source.contactPerson) target.contactPerson = source.contactPerson;
  if (!target.email && source.email) target.email = source.email;
  if (!target.phone && source.phone) target.phone = source.phone;
  if (!target.notes && source.notes) target.notes = source.notes;
  target.updatedAt = new Date().toISOString();

  for (const p of Array.isArray(appState.projects) ? appState.projects : []) {
    if (p && p.clientId === source.id) {
      p.clientId = target.id;
      applyClientCopyToProject(p, target);
      projectsMoved += 1;
    }
  }

  for (const entry of Array.isArray(appState.trash) ? appState.trash : []) {
    if (entry?.type === 'project' && entry?.payload?.project?.clientId === source.id) {
      entry.payload.project.clientId = target.id;
      applyClientCopyToProject(entry.payload.project, target);
      trashMoved += 1;
    }
  }

  clients.splice(sourceIdx, 1);
  appState.clients = clients;
  syncClientCopiesInState(appState, target);

  return {
    ok: true,
    source,
    target,
    projectsMoved,
    trashMoved,
    tendersMoved,
  };
}

export interface CsvClientPreviewRow {
  rowNumber: number;
  name: string;
  shortName?: string;
  kind: ClientKind;
  nip?: string;
  address?: string;
  contactPerson?: string;
  email?: string;
  phone?: string;
  notes?: string;
  error?: string;
}

export interface ParseClientsCsvResult {
  delimiter: ';' | ',';
  rows: CsvClientPreviewRow[];
  validPayloads: Array<{
    name: string;
    shortName?: string;
    kind: ClientKind;
    nip?: string;
    address?: string;
    contactPerson?: string;
    email?: string;
    phone?: string;
    notes?: string;
    isActive: true;
  }>;
  errors: Array<{ rowNumber: number; message: string }>;
}

function splitCsvLinesWithQuotes(text: string, delimiter: ';' | ','): string[][] {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(current);
      current = '';
    } else if (ch === '\r') {
      if (clean[i + 1] === '\n') i += 1;
      row.push(current);
      rows.push(row);
      row = [];
      current = '';
    } else if (ch === '\n') {
      row.push(current);
      rows.push(row);
      row = [];
      current = '';
    } else {
      current += ch;
    }
  }

  if (current.length > 0 || row.length > 0) {
    row.push(current);
    rows.push(row);
  }

  return rows.filter((r) => r.some((cell) => cell.trim() !== ''));
}

function stripCsvFormulaGuard(val: string): string {
  // Nie przechowuj zbędnego apostrofu ucieczki CSV podczas importu? Nie, zostaw surową wartość użytkownika bez ingerencji poza trimowaniem.
  return val.trim();
}

function mapCsvHeaderToField(
  header: string
): 'name' | 'shortName' | 'kind' | 'nip' | 'address' | 'contactPerson' | 'email' | 'phone' | 'notes' | null {
  const norm = normalizeClientSearchText(header).replace(/[:*]/g, '').trim();
  if (norm === 'nazwa' || norm === 'name' || norm === 'zamawiajacy' || norm === 'inwestor' || norm === 'klient') {
    return 'name';
  }
  if (norm === 'skrot' || norm === 'nazwa skrocona' || norm === 'shortname' || norm === 'short_name') {
    return 'shortName';
  }
  if (norm === 'rodzaj' || norm === 'typ' || norm === 'kind' || norm === 'kategoria') {
    return 'kind';
  }
  if (norm === 'nip' || norm === 'nr nip') {
    return 'nip';
  }
  if (norm === 'adres' || norm === 'address' || norm === 'siedziba') {
    return 'address';
  }
  if (norm === 'osoba kontaktowa' || norm === 'osoba' || norm === 'kontakt' || norm === 'contactperson' || norm === 'contact_person') {
    return 'contactPerson';
  }
  if (norm === 'email' || norm === 'e-mail' || norm === 'mail' || norm === 'adres e-mail' || norm === 'adres email') {
    return 'email';
  }
  if (norm === 'telefon' || norm === 'tel' || norm === 'phone' || norm === 'nr telefonu') {
    return 'phone';
  }
  if (norm === 'uwagi' || norm === 'notatki' || norm === 'notes' || norm === 'opis') {
    return 'notes';
  }
  return null;
}

function parseCsvKindValue(rawKind: string): { ok: true; kind: ClientKind } | { ok: false; error: string } {
  const norm = normalizeClientSearchText(rawKind);
  if (!norm) {
    return { ok: true, kind: 'private' };
  }
  if (
    norm === 'public' ||
    norm === 'publiczny' ||
    norm === 'publiczna' ||
    norm === 'zamowienia publiczne' ||
    norm === 'przetarg' ||
    norm === 'przetargowy'
  ) {
    return { ok: true, kind: 'public' };
  }
  if (norm === 'private' || norm === 'prywatny' || norm === 'prywatna') {
    return { ok: true, kind: 'private' };
  }
  return {
    ok: false,
    error: `Nieprawidłowa wartość rodzaju „${rawKind}” (dozwolone: publiczny / prywatny).`,
  };
}

export function parseClientsCsv(csvText: string, existingClients: Client[]): ParseClientsCsvResult {
  const firstLine = String(csvText || '').replace(/^\uFEFF/, '').split(/\r?\n/)[0] || '';
  const semiCount = (firstLine.match(/;/g) || []).length;
  const commaCount = (firstLine.match(/,/g) || []).length;
  const delimiter: ';' | ',' = semiCount >= commaCount ? ';' : ',';

  const matrix = splitCsvLinesWithQuotes(csvText, delimiter);
  if (matrix.length === 0) {
    return {
      delimiter,
      rows: [],
      validPayloads: [],
      errors: [{ rowNumber: 1, message: 'Plik CSV jest pusty.' }],
    };
  }

  const rawHeaders = matrix[0];
  const mappedHeaders = rawHeaders.map(mapCsvHeaderToField);
  const nameColIdx = mappedHeaders.indexOf('name');
  if (nameColIdx === -1) {
    return {
      delimiter,
      rows: [],
      validPayloads: [],
      errors: [
        {
          rowNumber: 1,
          message: 'Brak wymaganej kolumny „nazwa” w nagłówku pliku CSV.',
        },
      ],
    };
  }

  const existingKeys = new Set(existingClients.map((c) => normalizeClientUniqueKey(c.name)));
  const fileSeenKeys = new Map<string, number>();
  const rows: CsvClientPreviewRow[] = [];
  const validPayloads: ParseClientsCsvResult['validPayloads'] = [];
  const errors: Array<{ rowNumber: number; message: string }> = [];

  for (let i = 1; i < matrix.length; i += 1) {
    const rawRow = matrix[i];
    const rowNumber = i + 1;
    const rawFields: Record<string, string> = {};
    for (let c = 0; c < mappedHeaders.length; c += 1) {
      const targetField = mappedHeaders[c];
      if (targetField && rawRow[c] !== undefined) {
        rawFields[targetField] = stripCsvFormulaGuard(rawRow[c]);
      }
    }

    const cleanName = normalizeClientDisplayName(rawFields.name || '');
    const kindParsed = parseCsvKindValue(rawFields.kind || '');
    const resolvedKind: ClientKind = kindParsed.ok ? kindParsed.kind : 'private';

    let rowError: string | undefined;
    if (!cleanName) {
      rowError = 'Brak nazwy zamawiającego.';
    } else if (cleanName.length > CLIENT_LIMITS.nameMax) {
      rowError = `Nazwa przekracza ${CLIENT_LIMITS.nameMax} znaków.`;
    } else if (!kindParsed.ok) {
      rowError = kindParsed.error;
    } else if (rawFields.shortName && rawFields.shortName.length > CLIENT_LIMITS.shortNameMax) {
      rowError = `Nazwa skrócona przekracza ${CLIENT_LIMITS.shortNameMax} znaków.`;
    } else if (rawFields.nip && rawFields.nip.length > CLIENT_LIMITS.nipMax) {
      rowError = `NIP przekracza ${CLIENT_LIMITS.nipMax} znaków.`;
    } else {
      for (const f of ['address', 'contactPerson', 'email', 'phone'] as const) {
        if (rawFields[f] && rawFields[f].length > CLIENT_LIMITS.fieldMax) {
          rowError = `Pole „${f}” przekracza ${CLIENT_LIMITS.fieldMax} znaków.`;
          break;
        }
      }
    }

    if (!rowError && rawFields.notes && rawFields.notes.length > CLIENT_LIMITS.notesMax) {
      rowError = `Uwagi przekraczają ${CLIENT_LIMITS.notesMax} znaków.`;
    }

    if (!rowError) {
      const uniqueKey = normalizeClientUniqueKey(cleanName);
      if (existingKeys.has(uniqueKey)) {
        rowError = `Zamawiający „${cleanName}” już istnieje w bazie.`;
      } else if (fileSeenKeys.has(uniqueKey)) {
        rowError = `Duplikat w pliku CSV (występuje też w wierszu ${fileSeenKeys.get(uniqueKey)}).`;
      } else if (existingClients.length + validPayloads.length >= CLIENT_LIMITS.maxClients) {
        rowError = `Przekroczono limit ${CLIENT_LIMITS.maxClients} zamawiających w bazie.`;
      } else {
        fileSeenKeys.set(uniqueKey, rowNumber);
      }
    }

    const previewRow: CsvClientPreviewRow = {
      rowNumber,
      name: cleanName || rawFields.name || '',
      ...(rawFields.shortName ? { shortName: rawFields.shortName } : {}),
      kind: resolvedKind,
      ...(rawFields.nip ? { nip: rawFields.nip } : {}),
      ...(rawFields.address ? { address: rawFields.address } : {}),
      ...(rawFields.contactPerson ? { contactPerson: rawFields.contactPerson } : {}),
      ...(rawFields.email ? { email: rawFields.email } : {}),
      ...(rawFields.phone ? { phone: rawFields.phone } : {}),
      ...(rawFields.notes ? { notes: rawFields.notes } : {}),
      ...(rowError ? { error: rowError } : {}),
    };
    rows.push(previewRow);

    if (rowError) {
      errors.push({ rowNumber, message: rowError });
    } else {
      validPayloads.push({
        name: cleanName,
        ...(rawFields.shortName ? { shortName: normalizeClientDisplayName(rawFields.shortName) } : {}),
        kind: resolvedKind,
        ...(rawFields.nip ? { nip: rawFields.nip } : {}),
        ...(rawFields.address ? { address: rawFields.address } : {}),
        ...(rawFields.contactPerson ? { contactPerson: rawFields.contactPerson } : {}),
        ...(rawFields.email ? { email: rawFields.email } : {}),
        ...(rawFields.phone ? { phone: rawFields.phone } : {}),
        ...(rawFields.notes ? { notes: rawFields.notes } : {}),
        isActive: true,
      });
    }
  }

  return {
    delimiter,
    rows,
    validPayloads,
    errors,
  };
}

function normalizeOptionalSampleField(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Sprawdza, czy rekord klienta/zamawiającego jest dokładnym, nietkniętym
 * odpowiednikiem jednego z dawnych domyślnych wpisów przykładowych (`LEGACY_SAMPLE_CLIENTS`).
 * Jakakolwiek zmiana nazwy, skrótu, rodzaju (`public`), NIP, adresu, osoby kontaktowej,
 * e-maila, telefonu, uwag lub dezaktywacja (`isActive === false`) zwraca `false`.
 */
export function isUntouchedLegacySampleClient(record: unknown): boolean {
  if (!record || typeof record !== 'object') return false;
  const r = record as Record<string, unknown>;
  if (typeof r.name !== 'string') return false;
  if (r.kind !== undefined && r.kind !== 'private') return false;
  if (r.isActive !== undefined && r.isActive !== true) return false;
  if (normalizeOptionalSampleField(r.shortName) !== '') return false;
  if (normalizeOptionalSampleField(r.notes) !== '') return false;

  const name = r.name.trim();
  const nip = normalizeOptionalSampleField(r.nip);
  const address = normalizeOptionalSampleField(r.address);
  const contactPerson = normalizeOptionalSampleField(r.contactPerson);
  const email = normalizeOptionalSampleField(r.email);
  const phone = normalizeOptionalSampleField(r.phone);

  return LEGACY_SAMPLE_CLIENTS.some(
    (sample) =>
      name === sample.name &&
      nip === normalizeOptionalSampleField(sample.nip) &&
      address === normalizeOptionalSampleField(sample.address) &&
      contactPerson === normalizeOptionalSampleField(sample.contactPerson) &&
      email === normalizeOptionalSampleField(sample.email) &&
      phone === normalizeOptionalSampleField(sample.phone)
  );
}

/**
 * Zwraca listę nietkniętych przykładowych zamawiających z `appState.clients`,
 * którzy nie są powiązani z żadnym projektem (aktywnym ani w koszu) ani przetargiem.
 */
export function findUnusedLegacySampleClients(appState: {
  clients?: Client[];
  projects?: any[];
  trash?: any[];
  tenders?: any[];
}): Client[] {
  const clients = Array.isArray(appState.clients) ? appState.clients : [];
  return clients.filter((c) => {
    if (!c || !isUntouchedLegacySampleClient(c)) return false;
    return findClientUsage(appState, c.id).totalCount === 0;
  });
}

export interface ClientStartupMigrationReport {
  changed: boolean;
  createdFromVariables: number;
  skippedSampleVariables: number;
  createdFromProjects: number;
  createdFromTenders: number;
  promotedToPublic: number;
  linkedProjects: number;
  linkedTrash: number;
  linkedTenders: number;
  totalClients: number;
}

/**
 * Idempotentna migracja zamawiających uruchamiana przy starcie serwera:
 * 1) Przenosi variables.clients -> state.clients (domyślnie kind='private') z deduplikacją.
 * 2) Łączy projekty (aktywne i w koszu) z clientName -> istniejący/nowy Client ('private') i ustawia clientId.
 * 3) Łączy przetargi (tenders) z contractingAuthority -> istniejący (awansując do 'public')/nowy Client ('public') i ustawia clientId.
 */
export function migrateClientsOnStartup(appState: {
  clients?: Client[];
  variables?: { clients?: any[] };
  projects?: any[];
  trash?: any[];
  tenders?: any[];
}): ClientStartupMigrationReport {
  let changed = false;
  let createdFromVariables = 0;
  let skippedSampleVariables = 0;
  let createdFromProjects = 0;
  let createdFromTenders = 0;
  let promotedToPublic = 0;
  let linkedProjects = 0;
  let linkedTrash = 0;
  let linkedTenders = 0;

  if (!Array.isArray(appState.clients)) {
    appState.clients = [];
    changed = true;
  }

  const byKey = new Map<string, Client>();
  const byId = new Map<string, Client>();
  const normalizedList: Client[] = [];

  const registerNormalizedClient = (raw: any): Client | null => {
    if (!raw || typeof raw !== 'object') return null;
    const rawName = typeof raw.name === 'string' ? normalizeClientDisplayName(raw.name) : '';
    if (!rawName) return null;
    const key = normalizeClientUniqueKey(rawName);
    if (!key) return null;
    let id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `cli-${normalizedList.length + 1}`;
    while (byId.has(id)) {
      id = `${id}-${Math.random().toString(36).slice(2, 6)}`;
    }
    const client: Client = {
      id,
      name: rawName.slice(0, CLIENT_LIMITS.nameMax),
      ...(typeof raw.shortName === 'string' && raw.shortName.trim()
        ? { shortName: normalizeClientDisplayName(raw.shortName).slice(0, CLIENT_LIMITS.shortNameMax) }
        : {}),
      kind: raw.kind === 'public' ? 'public' : 'private',
      ...(typeof raw.nip === 'string' && raw.nip.trim() ? { nip: raw.nip.trim().slice(0, CLIENT_LIMITS.nipMax) } : {}),
      ...(typeof raw.address === 'string' && raw.address.trim()
        ? { address: raw.address.trim().slice(0, CLIENT_LIMITS.fieldMax) }
        : {}),
      ...(typeof raw.contactPerson === 'string' && raw.contactPerson.trim()
        ? { contactPerson: raw.contactPerson.trim().slice(0, CLIENT_LIMITS.fieldMax) }
        : {}),
      ...(typeof raw.email === 'string' && raw.email.trim()
        ? { email: raw.email.trim().slice(0, CLIENT_LIMITS.fieldMax) }
        : {}),
      ...(typeof raw.phone === 'string' && raw.phone.trim()
        ? { phone: raw.phone.trim().slice(0, CLIENT_LIMITS.fieldMax) }
        : {}),
      ...(typeof raw.notes === 'string' && raw.notes.trim()
        ? { notes: raw.notes.trim().slice(0, CLIENT_LIMITS.notesMax) }
        : {}),
      isActive: raw.isActive !== false,
      ...(typeof raw.createdAt === 'string' && raw.createdAt ? { createdAt: raw.createdAt } : {}),
      ...(typeof raw.updatedAt === 'string' && raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
    };
    byKey.set(key, client);
    byId.set(client.id, client);
    normalizedList.push(client);
    return client;
  };

  for (const existing of appState.clients) {
    if (!existing || typeof existing !== 'object' || typeof existing.name !== 'string') {
      changed = true;
      continue;
    }
    const key = normalizeClientUniqueKey(existing.name);
    if (!key) {
      changed = true;
      continue;
    }
    if (byKey.has(key)) {
      changed = true;
      continue;
    }
    const clean = registerNormalizedClient(existing);
    if (
      clean &&
      (clean.kind !== existing.kind ||
        clean.isActive !== existing.isActive ||
        clean.name !== existing.name)
    ) {
      changed = true;
    }
  }

  appState.clients = normalizedList;

  const ensureClientForData = (opts: {
    rawName: string;
    defaultKind: ClientKind;
    forcePublic?: boolean;
    preferredId?: string;
    nip?: string;
    address?: string;
    contactPerson?: string;
    email?: string;
    phone?: string;
    notes?: string;
    createdAt?: string;
  }): { client: Client; created: boolean; promoted: boolean } | null => {
    const cleanName = normalizeClientDisplayName(opts.rawName).slice(0, CLIENT_LIMITS.nameMax);
    if (!cleanName) return null;
    const key = normalizeClientUniqueKey(cleanName);
    const existing = byKey.get(key);
    if (existing) {
      let promoted = false;
      if (opts.forcePublic && existing.kind !== 'public') {
        existing.kind = 'public';
        promoted = true;
      }
      if (!existing.nip && opts.nip?.trim()) existing.nip = opts.nip.trim().slice(0, CLIENT_LIMITS.nipMax);
      if (!existing.address && opts.address?.trim()) existing.address = opts.address.trim().slice(0, CLIENT_LIMITS.fieldMax);
      if (!existing.contactPerson && opts.contactPerson?.trim()) {
        existing.contactPerson = opts.contactPerson.trim().slice(0, CLIENT_LIMITS.fieldMax);
      }
      if (!existing.email && opts.email?.trim()) existing.email = opts.email.trim().slice(0, CLIENT_LIMITS.fieldMax);
      if (!existing.phone && opts.phone?.trim()) existing.phone = opts.phone.trim().slice(0, CLIENT_LIMITS.fieldMax);
      if (!existing.notes && opts.notes?.trim()) existing.notes = opts.notes.trim().slice(0, CLIENT_LIMITS.notesMax);
      return { client: existing, created: false, promoted };
    }

    if (appState.clients!.length >= CLIENT_LIMITS.maxClients) {
      return null;
    }

    const baseId =
      typeof opts.preferredId === 'string' && opts.preferredId.trim() && !byId.has(opts.preferredId.trim())
        ? opts.preferredId.trim()
        : `cli-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

    const created = registerNormalizedClient({
      id: baseId,
      name: cleanName,
      kind: opts.forcePublic ? 'public' : opts.defaultKind,
      nip: opts.nip,
      address: opts.address,
      contactPerson: opts.contactPerson,
      email: opts.email,
      phone: opts.phone,
      notes: opts.notes,
      isActive: true,
      createdAt: opts.createdAt || new Date().toISOString(),
    });
    if (!created) return null;
    return { client: created, created: true, promoted: false };
  };

  // Zbierz referencje z projektów (aktywnych i w koszu) oraz przetargów,
  // aby nie importować nietkniętych dawnych przykładów, chyba że są realnie używane.
  const referencedClientIds = new Set<string>();
  const referencedClientKeys = new Set<string>();
  const recordProjectRef = (proj: Record<string, any> | null | undefined) => {
    if (!proj || typeof proj !== 'object') return;
    if (typeof proj.clientId === 'string' && proj.clientId.trim()) {
      referencedClientIds.add(proj.clientId.trim());
    }
    if (typeof proj.clientName === 'string' && proj.clientName.trim()) {
      const k = normalizeClientUniqueKey(proj.clientName);
      if (k) referencedClientKeys.add(k);
    }
  };
  for (const p of Array.isArray(appState.projects) ? appState.projects : []) {
    recordProjectRef(p);
  }
  for (const entry of Array.isArray(appState.trash) ? appState.trash : []) {
    if (entry?.type === 'project' && entry?.payload?.project) {
      recordProjectRef(entry.payload.project);
    }
  }
  for (const t of Array.isArray(appState.tenders) ? appState.tenders : []) {
    if (!t || typeof t !== 'object') continue;
    if (typeof t.clientId === 'string' && t.clientId.trim()) {
      referencedClientIds.add(t.clientId.trim());
    }
    if (typeof t.contractingAuthority === 'string' && t.contractingAuthority.trim()) {
      const k = normalizeClientUniqueKey(t.contractingAuthority);
      if (k) referencedClientKeys.add(k);
    }
  }

  // Krok 1: variables.clients -> state.clients (z pominięciem nieużywanych przykładów domyślnych)
  for (const legacyClient of Array.isArray(appState.variables?.clients) ? appState.variables!.clients : []) {
    if (!legacyClient || typeof legacyClient.name !== 'string') continue;
    if (isUntouchedLegacySampleClient(legacyClient)) {
      const legacyId = typeof legacyClient.id === 'string' ? legacyClient.id.trim() : '';
      const legacyKey = normalizeClientUniqueKey(legacyClient.name);
      const isReferenced =
        (legacyId !== '' && referencedClientIds.has(legacyId)) ||
        (legacyKey !== '' && referencedClientKeys.has(legacyKey));
      if (!isReferenced) {
        skippedSampleVariables += 1;
        continue;
      }
    }
    const res = ensureClientForData({
      rawName: legacyClient.name,
      defaultKind: legacyClient.kind === 'public' ? 'public' : 'private',
      preferredId: legacyClient.id,
      nip: legacyClient.nip,
      address: legacyClient.address,
      contactPerson: legacyClient.contactPerson,
      email: legacyClient.email,
      phone: legacyClient.phone,
      notes: legacyClient.notes,
      createdAt: legacyClient.createdAt,
    });
    if (res?.created) {
      createdFromVariables += 1;
      changed = true;
    }
  }

  // Krok 2: Projekty aktywne oraz projekty w koszu
  const migrateProjectRecord = (proj: Record<string, any>): { linked: boolean; created: boolean } => {
    if (!proj || typeof proj !== 'object') return { linked: false, created: false };
    if (typeof proj.clientId === 'string' && proj.clientId.trim()) {
      const foundById = byId.get(proj.clientId.trim());
      if (foundById) {
        const copyChanged = applyClientCopyToProject(proj, foundById);
        if (copyChanged) changed = true;
        return { linked: false, created: false };
      }
    }
    const rawName = typeof proj.clientName === 'string' ? proj.clientName.trim() : '';
    if (!rawName) return { linked: false, created: false };
    const res = ensureClientForData({
      rawName,
      defaultKind: 'private',
      nip: proj.clientNip,
      address: proj.clientAddress,
      contactPerson: proj.clientContactPerson,
      email: proj.clientEmail,
      phone: proj.clientPhone,
    });
    if (!res) return { linked: false, created: false };
    proj.clientId = res.client.id;
    applyClientCopyToProject(proj, res.client);
    changed = true;
    return { linked: true, created: res.created };
  };

  for (const p of Array.isArray(appState.projects) ? appState.projects : []) {
    const r = migrateProjectRecord(p);
    if (r.linked) linkedProjects += 1;
    if (r.created) createdFromProjects += 1;
  }

  for (const entry of Array.isArray(appState.trash) ? appState.trash : []) {
    if (entry?.type === 'project' && entry?.payload?.project) {
      const r = migrateProjectRecord(entry.payload.project);
      if (r.linked) linkedTrash += 1;
      if (r.created) createdFromProjects += 1;
    }
  }

  // Krok 3: Przetargi -> klient publiczny (kind: 'public')
  for (const t of Array.isArray(appState.tenders) ? appState.tenders : []) {
    if (!t || typeof t !== 'object') continue;
    if (typeof t.clientId === 'string' && t.clientId.trim()) {
      const foundById = byId.get(t.clientId.trim());
      if (foundById) {
        if (foundById.kind !== 'public') {
          foundById.kind = 'public';
          promotedToPublic += 1;
          changed = true;
        }
        if (t.contractingAuthority !== foundById.name) {
          t.contractingAuthority = foundById.name;
          changed = true;
        }
        continue;
      }
    }

    const rawAuth = typeof t.contractingAuthority === 'string' ? t.contractingAuthority.trim() : '';
    if (!rawAuth) continue;
    const res = ensureClientForData({
      rawName: rawAuth,
      defaultKind: 'public',
      forcePublic: true,
      createdAt: t.createdAt,
    });
    if (!res) continue;
    if (res.created) createdFromTenders += 1;
    if (res.promoted) promotedToPublic += 1;
    t.clientId = res.client.id;
    t.contractingAuthority = res.client.name;
    linkedTenders += 1;
    changed = true;
  }

  return {
    changed,
    createdFromVariables,
    skippedSampleVariables,
    createdFromProjects,
    createdFromTenders,
    promotedToPublic,
    linkedProjects,
    linkedTrash,
    linkedTenders,
    totalClients: appState.clients.length,
  };
}

export interface VatRateUsageResult {
  projects: Array<{ id: string; key: string; name: string }>;
  trashCount: number;
  totalCount: number;
}

export function findVatRateUsage(
  vatOption: { value?: number; rate?: number; isExempt?: boolean },
  appState: { projects?: any[]; trash?: any[]; companies?: Company[] }
): VatRateUsageResult {
  const rateVal = vatOption.value ?? vatOption.rate ?? 0;
  const isExempt = Boolean(vatOption.isExempt);
  const companyMap = new Map<string, Company>();
  for (const c of Array.isArray(appState.companies) ? appState.companies : []) {
    if (c && c.id) companyMap.set(c.id, c);
  }

  const projectUsesVat = (proj: Record<string, any> | null | undefined): boolean => {
    if (!proj || typeof proj !== 'object') return false;
    const comp = proj.companyId ? companyMap.get(proj.companyId) : undefined;
    const isCompExempt = comp?.vatPayer === false;

    if (isExempt) {
      if (isCompExempt && (proj.projectVatRate === 0 || proj.projectVatRate === undefined)) {
        return true;
      }
    } else if (!isCompExempt && proj.projectVatRate === rateVal) {
      return true;
    }

    for (const q of Array.isArray(proj.quotations) ? proj.quotations : []) {
      if (!q) continue;
      if (isExempt) {
        if (q.taxType === 'zwolniony') return true;
      } else if (q.taxType !== 'zwolniony' && q.vatRate === rateVal) {
        return true;
      }
    }

    if (!isExempt) {
      for (const cost of Array.isArray(proj.costs) ? proj.costs : []) {
        if (cost && cost.vatRate === rateVal) return true;
      }
    }
    return false;
  };

  const projects: Array<{ id: string; key: string; name: string }> = [];
  for (const p of Array.isArray(appState.projects) ? appState.projects : []) {
    if (projectUsesVat(p)) {
      projects.push({ id: p.id || '', key: p.key || '', name: p.name || '' });
    }
  }

  let trashCount = 0;
  for (const entry of Array.isArray(appState.trash) ? appState.trash : []) {
    if (entry?.type === 'project' && projectUsesVat(entry?.payload?.project)) {
      trashCount += 1;
    }
  }

  return {
    projects,
    trashCount,
    totalCount: projects.length + trashCount,
  };
}

export interface TaskTypeUsageResult {
  tasksCount: number;
  trashCount: number;
  totalCount: number;
  projectIds: string[];
}

export function findTaskTypeUsage(
  taskTypeId: string,
  appState: { tasks?: any[]; trash?: any[] }
): TaskTypeUsageResult {
  let tasksCount = 0;
  let trashCount = 0;
  const projectIds = new Set<string>();

  for (const t of Array.isArray(appState.tasks) ? appState.tasks : []) {
    if (t && t.type === taskTypeId) {
      tasksCount += 1;
      if (t.projectId) projectIds.add(t.projectId);
    }
  }

  for (const entry of Array.isArray(appState.trash) ? appState.trash : []) {
    if (entry?.type === 'task' && entry?.payload?.task?.type === taskTypeId) {
      trashCount += 1;
    } else if (entry?.type === 'project' && Array.isArray(entry?.payload?.tasks)) {
      for (const t of entry.payload.tasks) {
        if (t && t.type === taskTypeId) {
          trashCount += 1;
        }
      }
    }
  }

  return {
    tasksCount,
    trashCount,
    totalCount: tasksCount + trashCount,
    projectIds: Array.from(projectIds),
  };
}
