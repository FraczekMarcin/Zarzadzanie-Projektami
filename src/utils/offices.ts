import type { OfficeContact, OfficeRecord, Task } from '../types/index.js';
import { isValidEmail } from './settingsSchema.js';

export const OFFICE_LIMITS = {
  officesMax: 200,
  contactsMax: 50,
  idMax: 100,
  nameMax: 200,
  fieldMax: 200,
} as const;

export const OFFICE_ELIGIBLE_TASK_TYPES: ReadonlySet<string> = new Set([
  'urzad',
  'uzgodnienia',
]);

function hasForbiddenObjectKeys(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  return (
    Object.prototype.hasOwnProperty.call(value, '__proto__') ||
    Object.prototype.hasOwnProperty.call(value, 'constructor') ||
    Object.prototype.hasOwnProperty.call(value, 'prototype')
  );
}

export function isOfficeTaskEligible(
  task: Pick<Task, 'type' | 'isOfficialDeadline'> | null | undefined
): boolean {
  if (!task) return false;
  return Boolean(task.isOfficialDeadline) || OFFICE_ELIGIBLE_TASK_TYPES.has(String(task.type || ''));
}

export function getOfficeTelHref(phone?: string | null): string | null {
  if (typeof phone !== 'string') return null;
  const trimmed = phone.trim();
  if (!trimmed) return null;
  const cleaned = trimmed.replace(/[^\d+,;#*]/g, '');
  if (!/\d/.test(cleaned)) return null;
  return `tel:${cleaned}`;
}

export function getOfficeMailtoHref(email?: string | null): string | null {
  if (typeof email !== 'string') return null;
  const trimmed = email.trim();
  if (!trimmed || /[\r\n\s]/.test(trimmed)) return null;
  if (!isValidEmail(trimmed)) return null;
  return `mailto:${trimmed}`;
}

export function normalizeOfficeContacts(raw: unknown): OfficeContact[] {
  if (!Array.isArray(raw)) return [];
  const seenIds = new Set<string>();
  const result: OfficeContact[] = [];

  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item) || hasForbiddenObjectKeys(item)) {
      continue;
    }
    const name = typeof (item as any).name === 'string' ? (item as any).name.trim().slice(0, OFFICE_LIMITS.nameMax) : '';
    if (!name) continue;

    let id =
      typeof (item as any).id === 'string' && (item as any).id.trim()
        ? (item as any).id.trim().slice(0, OFFICE_LIMITS.idMax)
        : `oc-${i + 1}`;
    while (seenIds.has(id)) {
      id = `${id.slice(0, OFFICE_LIMITS.idMax - 10)}-${i + 1}`;
    }
    seenIds.add(id);

    const rec: OfficeContact = { id, name };
    const position = typeof (item as any).position === 'string' ? (item as any).position.trim().slice(0, OFFICE_LIMITS.fieldMax) : '';
    const phone = typeof (item as any).phone === 'string' ? (item as any).phone.trim().slice(0, OFFICE_LIMITS.fieldMax) : '';
    const email = typeof (item as any).email === 'string' ? (item as any).email.trim().slice(0, OFFICE_LIMITS.fieldMax) : '';
    if (position) rec.position = position;
    if (phone) rec.phone = phone;
    if (email) rec.email = email;
    result.push(rec);
    if (result.length >= OFFICE_LIMITS.contactsMax) break;
  }
  return result;
}

export function normalizeOfficesList(raw: unknown): OfficeRecord[] {
  if (!Array.isArray(raw)) return [];
  const seenIds = new Set<string>();
  const result: OfficeRecord[] = [];

  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item) || hasForbiddenObjectKeys(item)) {
      continue;
    }
    const name = typeof (item as any).name === 'string' ? (item as any).name.trim().slice(0, OFFICE_LIMITS.nameMax) : '';
    if (!name) continue;

    let id =
      typeof (item as any).id === 'string' && (item as any).id.trim()
        ? (item as any).id.trim().slice(0, OFFICE_LIMITS.idMax)
        : `off-${i + 1}`;
    while (seenIds.has(id)) {
      id = `${id.slice(0, OFFICE_LIMITS.idMax - 10)}-${i + 1}`;
    }
    seenIds.add(id);

    const rec: OfficeRecord = {
      id,
      name,
      contacts: normalizeOfficeContacts((item as any).contacts),
    };
    const address = typeof (item as any).address === 'string' ? (item as any).address.trim().slice(0, OFFICE_LIMITS.fieldMax) : '';
    const phone = typeof (item as any).phone === 'string' ? (item as any).phone.trim().slice(0, OFFICE_LIMITS.fieldMax) : '';
    const email = typeof (item as any).email === 'string' ? (item as any).email.trim().slice(0, OFFICE_LIMITS.fieldMax) : '';
    const createdAt = typeof (item as any).createdAt === 'string' ? (item as any).createdAt.trim().slice(0, 64) : '';
    const updatedAt = typeof (item as any).updatedAt === 'string' ? (item as any).updatedAt.trim().slice(0, 64) : '';
    if (address) rec.address = address;
    if (phone) rec.phone = phone;
    if (email) rec.email = email;
    if (createdAt) rec.createdAt = createdAt;
    if (updatedAt) rec.updatedAt = updatedAt;

    result.push(rec);
    if (result.length >= OFFICE_LIMITS.officesMax) break;
  }

  return result;
}

export interface OfficesValidationResult {
  ok: boolean;
  errors: string[];
  offices: OfficeRecord[];
}

export function validateOfficesList(raw: unknown): OfficesValidationResult {
  const errors: string[] = [];
  const normalized: OfficeRecord[] = [];

  if (!Array.isArray(raw)) {
    return { ok: false, errors: ['Pole offices musi być tablicą.'], offices: [] };
  }
  if (raw.length > OFFICE_LIMITS.officesMax) {
    return {
      ok: false,
      errors: [`Lista urzędów może zawierać maksymalnie ${OFFICE_LIMITS.officesMax} pozycji.`],
      offices: [],
    };
  }

  const seenIds = new Set<string>();
  const seenNames = new Set<string>();

  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item) || hasForbiddenObjectKeys(item)) {
      errors.push(`Nieprawidłowy format urzędu na pozycji ${i + 1}.`);
      break;
    }

    if (typeof (item as any).name !== 'string' || !(item as any).name.trim()) {
      errors.push(`Nazwa urzędu na pozycji ${i + 1} nie może być pusta.`);
      break;
    }
    const name = (item as any).name.trim();
    if (name.length > OFFICE_LIMITS.nameMax) {
      errors.push(`Nazwa urzędu nie może przekraczać ${OFFICE_LIMITS.nameMax} znaków.`);
      break;
    }
    const nameKey = name.toLowerCase().replace(/\s+/g, ' ');
    if (seenNames.has(nameKey)) {
      errors.push(`Nazwa urzędu „${name}” musi być unikalna.`);
      break;
    }
    seenNames.add(nameKey);

    let id =
      typeof (item as any).id === 'string' && (item as any).id.trim()
        ? (item as any).id.trim().slice(0, OFFICE_LIMITS.idMax)
        : `off-${Date.now()}-${i + 1}`;
    if (seenIds.has(id)) {
      errors.push(`Duplikat identyfikatora urzędu „${id}”.`);
      break;
    }
    seenIds.add(id);

    const optionalFields = ['address', 'phone', 'email'] as const;
    const cleaned: Partial<Record<(typeof optionalFields)[number], string>> = {};
    let fieldErr: string | null = null;
    for (const f of optionalFields) {
      const val = (item as any)[f];
      if (val !== undefined && val !== null) {
        if (typeof val !== 'string') {
          fieldErr = `Pole „${f}” urzędu „${name}” musi być tekstem.`;
          break;
        }
        const trimmed = val.trim();
        if (trimmed.length > OFFICE_LIMITS.fieldMax) {
          fieldErr = `Pole „${f}” urzędu „${name}” nie może przekraczać ${OFFICE_LIMITS.fieldMax} znaków.`;
          break;
        }
        if (trimmed) {
          if (f === 'email' && !isValidEmail(trimmed)) {
            fieldErr = `Nieprawidłowy adres e-mail urzędu „${name}”.`;
            break;
          }
          cleaned[f] = trimmed;
        }
      }
    }
    if (fieldErr) {
      errors.push(fieldErr);
      break;
    }

    const rawContacts = (item as any).contacts;
    const contacts: OfficeContact[] = [];
    if (rawContacts !== undefined && rawContacts !== null) {
      if (!Array.isArray(rawContacts)) {
        errors.push(`Pole contacts w urzędzie „${name}” musi być tablicą.`);
        break;
      }
      if (rawContacts.length > OFFICE_LIMITS.contactsMax) {
        errors.push(
          `Urząd „${name}” może zawierać maksymalnie ${OFFICE_LIMITS.contactsMax} osób kontaktowych.`
        );
        break;
      }

      const seenContactIds = new Set<string>();
      let contactErr: string | null = null;
      for (let j = 0; j < rawContacts.length; j += 1) {
        const c = rawContacts[j];
        if (!c || typeof c !== 'object' || Array.isArray(c) || hasForbiddenObjectKeys(c)) {
          contactErr = `Nieprawidłowy format osoby kontaktowej na pozycji ${j + 1} w urzędzie „${name}”.`;
          break;
        }
        if (typeof (c as any).name !== 'string' || !(c as any).name.trim()) {
          contactErr = `Imię i nazwisko osoby kontaktowej na pozycji ${j + 1} w urzędzie „${name}” jest wymagane.`;
          break;
        }
        const cName = (c as any).name.trim();
        if (cName.length > OFFICE_LIMITS.nameMax) {
          contactErr = `Imię i nazwisko osoby kontaktowej w urzędzie „${name}” nie może przekraczać ${OFFICE_LIMITS.nameMax} znaków.`;
          break;
        }

        const cId =
          typeof (c as any).id === 'string' && (c as any).id.trim()
            ? (c as any).id.trim().slice(0, OFFICE_LIMITS.idMax)
            : `oc-${Date.now()}-${i + 1}-${j + 1}`;
        if (seenContactIds.has(cId)) {
          contactErr = `Duplikat identyfikatora osoby kontaktowej „${cId}” w urzędzie „${name}”.`;
          break;
        }
        seenContactIds.add(cId);

        const cRec: OfficeContact = { id: cId, name: cName };
        const cFields = ['position', 'phone', 'email'] as const;
        for (const cf of cFields) {
          const val = (c as any)[cf];
          if (val !== undefined && val !== null) {
            if (typeof val !== 'string') {
              contactErr = `Pole „${cf}” osoby „${cName}” w urzędzie „${name}” musi być tekstem.`;
              break;
            }
            const trimmed = val.trim();
            if (trimmed.length > OFFICE_LIMITS.fieldMax) {
              contactErr = `Pole „${cf}” osoby „${cName}” w urzędzie „${name}” nie może przekraczać ${OFFICE_LIMITS.fieldMax} znaków.`;
              break;
            }
            if (trimmed) {
              if (cf === 'email' && !isValidEmail(trimmed)) {
                contactErr = `Nieprawidłowy adres e-mail osoby „${cName}” w urzędzie „${name}”.`;
                break;
              }
              cRec[cf] = trimmed;
            }
          }
        }
        if (contactErr) break;
        contacts.push(cRec);
      }
      if (contactErr) {
        errors.push(contactErr);
        break;
      }
    }

    const rec: OfficeRecord = {
      id,
      name,
      contacts,
      createdAt:
        typeof (item as any).createdAt === 'string' && (item as any).createdAt.trim()
          ? (item as any).createdAt.trim().slice(0, 64)
          : new Date().toISOString(),
      updatedAt:
        typeof (item as any).updatedAt === 'string' && (item as any).updatedAt.trim()
          ? (item as any).updatedAt.trim().slice(0, 64)
          : new Date().toISOString(),
    };
    if (cleaned.address) rec.address = cleaned.address;
    if (cleaned.phone) rec.phone = cleaned.phone;
    if (cleaned.email) rec.email = cleaned.email;
    normalized.push(rec);
  }

  return { ok: errors.length === 0, errors, offices: normalized };
}

export interface OfficeUsageSummary {
  tasksCount: number;
  trashCount: number;
  totalCount: number;
  sampleTasks: Array<{ id: string; code: string; title: string }>;
}

export function findOfficeUsage(
  officeId: string,
  sources: { tasks?: readonly any[]; trash?: readonly any[] }
): OfficeUsageSummary {
  const tasks = Array.isArray(sources.tasks) ? sources.tasks : [];
  const trash = Array.isArray(sources.trash) ? sources.trash : [];

  const matchedTasks = tasks.filter((t) => t && t.officeId === officeId);
  let trashCount = 0;
  for (const entry of trash) {
    if (!entry || !entry.payload) continue;
    if (entry.type === 'task' && entry.payload.task?.officeId === officeId) {
      trashCount += 1;
    } else if (entry.type === 'project' && Array.isArray(entry.payload.tasks)) {
      trashCount += entry.payload.tasks.filter((t: any) => t && t.officeId === officeId).length;
    }
  }

  return {
    tasksCount: matchedTasks.length,
    trashCount,
    totalCount: matchedTasks.length + trashCount,
    sampleTasks: matchedTasks.slice(0, 5).map((t) => ({
      id: String(t.id || ''),
      code: String(t.code || ''),
      title: String(t.title || ''),
    })),
  };
}

export function resolveTaskOfficeInfo(
  task: Pick<Task, 'officeId' | 'officeContactId'> | null | undefined,
  offices: readonly OfficeRecord[]
): { office: OfficeRecord | null; contact: OfficeContact | null } {
  if (!task || !task.officeId) return { office: null, contact: null };
  const office = offices.find((o) => o && o.id === task.officeId) || null;
  if (!office) return { office: null, contact: null };
  const contact = task.officeContactId
    ? office.contacts.find((c) => c && c.id === task.officeContactId) || null
    : null;
  return { office, contact };
}

export function doesTaskMatchOfficeFilter(
  task: Pick<Task, 'officeId'> | null | undefined,
  officeFilter: string
): boolean {
  if (!officeFilter || officeFilter === 'all') return true;
  if (!task) return false;
  return task.officeId === officeFilter;
}

export function matchesTaskOfficeSearch(
  task: Pick<Task, 'officeId' | 'officeContactId'> | null | undefined,
  query: string,
  offices: readonly OfficeRecord[]
): boolean {
  const q = query.trim().toLowerCase();
  if (!q || !task?.officeId) return false;
  const { office, contact } = resolveTaskOfficeInfo(task, offices);
  if (!office) return false;
  if (office.name.toLowerCase().includes(q)) return true;
  if (contact && contact.name.toLowerCase().includes(q)) return true;
  return false;
}

export function validateImportedOffices(raw: unknown, label = 'variables.offices'): string | null {
  if (raw === undefined || raw === null) return null;
  const res = validateOfficesList(raw);
  if (!res.ok) {
    return `Nieprawidłowe pole „${label}”: ${res.errors.join(' ')}`;
  }
  return null;
}
