import type { Contractor, Project, User } from '../types/index.js';
import {
  isValidIsoCalendarDate,
  normalizeContractorReminderDaysBefore,
} from './contractors.js';
import { getProjectDisplayName } from './projectMeta.js';
import {
  computeNextScheduledAt,
  escapeHtml,
  isValidIanaTimezone,
  localDateString,
  localHour,
} from './reminders.js';
import { isValidEmail } from './settingsSchema.js';

export interface ContractorReminderSettings {
  sendHour: number;
  timezone: string;
  appBaseUrl: string;
  ccOwner: boolean;
}

export interface PersistedContractorReminderSentRecord {
  key: string;
  contractorId: string;
  projectId: string;
  costId: string;
  kind: 'upcoming' | 'overdue';
  daysOffset: number;
  targetDate: string;
  recipientEmail: string;
  sentAt: string;
}

export interface PersistedContractorReminderState {
  lastRunDate: string | null;
  lastRunAt: string | null;
  sentCount: number;
  skippedCount: number;
  errorCount: number;
  lastError: string | null;
  sentContractorIdsDate: string | null;
  sentContractorIdsToday: string[];
  sentRecords: PersistedContractorReminderSentRecord[];
}

export interface ContractorReminderDigestItem {
  recordKey: string;
  projectId: string;
  projectKey: string;
  projectName: string;
  projectShortName?: string;
  costId: string;
  orderTitle: string;
  deliveryDueDate: string;
  kind: 'upcoming' | 'overdue';
  daysOffset: number;
  orderStatus?: string;
  ownerName?: string;
  ownerEmail?: string;
}

export interface ContractorReminderDigest {
  contractor: {
    id: string;
    name: string;
    email: string;
    contactPerson?: string;
  };
  date: string;
  timezone: string;
  items: ContractorReminderDigestItem[];
  ownerEmails: string[];
  studioContacts: Array<{ name: string; email?: string }>;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const OVERDUE_MAX_DAYS = 3;

function toDate(now: Date | number): Date {
  return now instanceof Date ? now : new Date(now);
}

function parseDateOnlyUtcMs(dateStr: unknown): number | null {
  if (!isValidIsoCalendarDate(dateStr)) return null;
  const [y, m, d] = dateStr.trim().split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function normalizeSafeBaseUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function makeContractorReminderRecordKey(
  contractorId: string,
  projectId: string,
  costId: string,
  kind: 'upcoming' | 'overdue',
  daysOffsetOrDate: number | string,
  recipientEmail: string
): string {
  const cleanEmail = String(recipientEmail || '').trim().toLowerCase();
  return `${contractorId}::${projectId}::${costId}::${kind}::${daysOffsetOrDate}::${cleanEmail}`;
}

export function formatContractorReminderDaysLabel(daysOffset: number): string {
  if (daysOffset === 0) return 'dziś mija termin wykonania';
  if (daysOffset === 1) return 'za 1 dzień';
  if (daysOffset > 1) return `za ${daysOffset} dni`;
  const overdueDays = Math.abs(daysOffset);
  if (overdueDays === 1) return 'po terminie o 1 dzień';
  return `po terminie o ${overdueDays} dni`;
}

export function buildContractorReminderDigests(params: {
  contractors: Contractor[];
  projects: Project[];
  users: User[];
  now: Date | number;
  settings: Pick<ContractorReminderSettings, 'timezone'>;
  sentRecordKeys?: Set<string>;
  force?: boolean;
}): ContractorReminderDigest[] {
  const {
    contractors,
    projects,
    users,
    now,
    settings,
    sentRecordKeys = new Set<string>(),
    force = false,
  } = params;

  const safeTz = isValidIanaTimezone(settings.timezone) ? settings.timezone.trim() : 'Europe/Warsaw';
  const todayStr = localDateString(now, safeTz);
  const todayUtcMs = parseDateOnlyUtcMs(todayStr);
  if (todayUtcMs === null) return [];

  const usersById = new Map<string, User>();
  for (const u of Array.isArray(users) ? users : []) {
    if (u && u.id) usersById.set(u.id, u);
  }

  const activeProjects = (Array.isArray(projects) ? projects : []).filter(
    (p) => p && !p.isArchived
  );
  if (activeProjects.length === 0) return [];

  const digests: ContractorReminderDigest[] = [];

  for (const contractor of Array.isArray(contractors) ? contractors : []) {
    if (!contractor || !contractor.id) continue;
    if (contractor.isActive === false) continue;
    const remCfg = contractor.reminders;
    if (remCfg && remCfg.enabled === false) continue;

    const cleanEmail = typeof contractor.email === 'string' ? contractor.email.trim() : '';
    if (!cleanEmail || !isValidEmail(cleanEmail)) continue;

    const daysBeforeSet = new Set(
      normalizeContractorReminderDaysBefore(remCfg ? remCfg.daysBefore : undefined)
    );
    const includeOverdue = remCfg ? remCfg.includeOverdue !== false : true;
    if (daysBeforeSet.size === 0 && !includeOverdue) continue;

    const items: ContractorReminderDigestItem[] = [];
    const ownerEmailsSet = new Set<string>();
    const studioContactsMap = new Map<string, { name: string; email?: string }>();

    for (const proj of activeProjects) {
      const costs = Array.isArray(proj.costs) ? proj.costs : [];
      if (costs.length === 0) continue;

      const owner = proj.ownerId ? usersById.get(proj.ownerId) : undefined;
      const ownerName = owner?.name?.trim() || undefined;
      const rawOwnerEmail = typeof owner?.email === 'string' ? owner.email.trim() : '';
      const ownerEmail = rawOwnerEmail && isValidEmail(rawOwnerEmail) ? rawOwnerEmail : undefined;

      for (const cost of costs) {
        if (!cost || !cost.id) continue;
        if (cost.contractorId !== contractor.id) continue;
        if (cost.orderStatus === 'delivered' || cost.orderStatus === 'accepted') continue;
        if (cost.remindersMuted === true) continue;
        if (!isValidIsoCalendarDate(cost.deliveryDueDate)) continue;

        const dueMs = parseDateOnlyUtcMs(cost.deliveryDueDate);
        if (dueMs === null) continue;

        const diffDays = Math.round((dueMs - todayUtcMs) / MS_PER_DAY);
        let kind: 'upcoming' | 'overdue' | null = null;
        let recordKey = '';

        if (diffDays >= 0 && daysBeforeSet.has(diffDays)) {
          kind = 'upcoming';
          recordKey = makeContractorReminderRecordKey(
            contractor.id,
            proj.id,
            cost.id,
            'upcoming',
            diffDays,
            cleanEmail
          );
        } else if (includeOverdue && diffDays <= -1 && diffDays >= -OVERDUE_MAX_DAYS) {
          kind = 'overdue';
          recordKey = makeContractorReminderRecordKey(
            contractor.id,
            proj.id,
            cost.id,
            'overdue',
            todayStr,
            cleanEmail
          );
        }

        if (!kind) continue;
        if (!force && sentRecordKeys.has(recordKey)) continue;

        if (ownerEmail) {
          ownerEmailsSet.add(ownerEmail);
        }
        if (ownerName || ownerEmail) {
          const contactKey = `${ownerName || ''}::${ownerEmail || ''}`;
          if (!studioContactsMap.has(contactKey)) {
            studioContactsMap.set(contactKey, {
              name: ownerName || ownerEmail || 'Pracownia projektowa',
              ...(ownerEmail ? { email: ownerEmail } : {}),
            });
          }
        }

        items.push({
          recordKey,
          projectId: proj.id,
          projectKey: proj.key || '',
          projectName: getProjectDisplayName(proj) || proj.name || '',
          ...(proj.shortName ? { projectShortName: proj.shortName } : {}),
          costId: cost.id,
          orderTitle: cost.title || '(Bez tytułu)',
          deliveryDueDate: cost.deliveryDueDate.trim(),
          kind,
          daysOffset: diffDays,
          ...(cost.orderStatus ? { orderStatus: cost.orderStatus } : {}),
          ...(ownerName ? { ownerName } : {}),
          ...(ownerEmail ? { ownerEmail } : {}),
        });
      }
    }

    if (items.length === 0) continue;

    items.sort((a, b) => {
      if (a.daysOffset !== b.daysOffset) return a.daysOffset - b.daysOffset;
      if (a.deliveryDueDate !== b.deliveryDueDate) {
        return a.deliveryDueDate.localeCompare(b.deliveryDueDate);
      }
      const pCmp = a.projectKey.localeCompare(b.projectKey, 'pl', { sensitivity: 'base' });
      if (pCmp !== 0) return pCmp;
      return a.orderTitle.localeCompare(b.orderTitle, 'pl', { sensitivity: 'base' });
    });

    digests.push({
      contractor: {
        id: contractor.id,
        name: contractor.name,
        email: cleanEmail,
        ...(contractor.contactPerson ? { contactPerson: contractor.contactPerson } : {}),
      },
      date: todayStr,
      timezone: safeTz,
      items,
      ownerEmails: Array.from(ownerEmailsSet),
      studioContacts: Array.from(studioContactsMap.values()),
    });
  }

  return digests;
}

export type ManualContractorReminderDigestResult =
  | {
      ok: true;
      digest: ContractorReminderDigest;
      subject: string;
      text: string;
      html: string;
      cc: string[];
      replyTo?: string;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

export function buildManualContractorReminderDigest(params: {
  contractor: Contractor;
  projects: Project[];
  users: User[];
  now: Date | number;
  settings: Pick<ContractorReminderSettings, 'timezone' | 'appBaseUrl' | 'ccOwner'>;
}): ManualContractorReminderDigestResult {
  const { contractor, projects, users, now, settings } = params;
  const cleanEmail = typeof contractor.email === 'string' ? contractor.email.trim() : '';
  if (!cleanEmail || !isValidEmail(cleanEmail)) {
    return {
      ok: false,
      status: 400,
      error: 'Kontrahent nie ma ustawionego prawidłowego adresu e-mail.',
    };
  }

  const safeTz = isValidIanaTimezone(settings.timezone) ? settings.timezone.trim() : 'Europe/Warsaw';
  const todayStr = localDateString(now, safeTz);
  const todayUtcMs = parseDateOnlyUtcMs(todayStr);
  if (todayUtcMs === null) {
    return {
      ok: false,
      status: 400,
      error: 'Nie udało się określić bieżącej daty w strefie czasowej systemu.',
    };
  }

  const usersById = new Map<string, User>();
  for (const u of Array.isArray(users) ? users : []) {
    if (u && u.id) usersById.set(u.id, u);
  }

  const activeProjects = (Array.isArray(projects) ? projects : []).filter(
    (p) => p && !p.isArchived
  );

  const items: ContractorReminderDigestItem[] = [];
  const ownerEmailsSet = new Set<string>();
  const studioContactsMap = new Map<string, { name: string; email?: string }>();

  for (const proj of activeProjects) {
    const costs = Array.isArray(proj.costs) ? proj.costs : [];
    if (costs.length === 0) continue;

    const owner = proj.ownerId ? usersById.get(proj.ownerId) : undefined;
    const ownerName = owner?.name?.trim() || undefined;
    const rawOwnerEmail = typeof owner?.email === 'string' ? owner.email.trim() : '';
    const ownerEmail = rawOwnerEmail && isValidEmail(rawOwnerEmail) ? rawOwnerEmail : undefined;

    for (const cost of costs) {
      if (!cost || !cost.id) continue;
      if (cost.contractorId !== contractor.id) continue;
      if (cost.orderStatus === 'delivered' || cost.orderStatus === 'accepted') continue;
      if (cost.remindersMuted === true) continue;
      if (!isValidIsoCalendarDate(cost.deliveryDueDate)) continue;

      const dueMs = parseDateOnlyUtcMs(cost.deliveryDueDate);
      if (dueMs === null) continue;

      const diffDays = Math.round((dueMs - todayUtcMs) / MS_PER_DAY);
      const kind: 'upcoming' | 'overdue' = diffDays < 0 ? 'overdue' : 'upcoming';
      const recordKey = `manual::${contractor.id}::${proj.id}::${cost.id}::${todayStr}::${cleanEmail.toLowerCase()}`;

      if (ownerEmail) {
        ownerEmailsSet.add(ownerEmail);
      }
      if (ownerName || ownerEmail) {
        const contactKey = `${ownerName || ''}::${ownerEmail || ''}`;
        if (!studioContactsMap.has(contactKey)) {
          studioContactsMap.set(contactKey, {
            name: ownerName || ownerEmail || 'Pracownia projektowa',
            ...(ownerEmail ? { email: ownerEmail } : {}),
          });
        }
      }

      items.push({
        recordKey,
        projectId: proj.id,
        projectKey: proj.key || '',
        projectName: getProjectDisplayName(proj) || proj.name || '',
        ...(proj.shortName ? { projectShortName: proj.shortName } : {}),
        costId: cost.id,
        orderTitle: cost.title || '(Bez tytułu)',
        deliveryDueDate: cost.deliveryDueDate.trim(),
        kind,
        daysOffset: diffDays,
        ...(cost.orderStatus ? { orderStatus: cost.orderStatus } : {}),
        ...(ownerName ? { ownerName } : {}),
        ...(ownerEmail ? { ownerEmail } : {}),
      });
    }
  }

  if (items.length === 0) {
    return {
      ok: false,
      status: 400,
      error:
        'Brak otwartych, niewyciszonych zamówień z ustawionym terminem wykonania dla tego kontrahenta.',
    };
  }

  items.sort((a, b) => {
    if (a.daysOffset !== b.daysOffset) return a.daysOffset - b.daysOffset;
    if (a.deliveryDueDate !== b.deliveryDueDate) {
      return a.deliveryDueDate.localeCompare(b.deliveryDueDate);
    }
    const pCmp = a.projectKey.localeCompare(b.projectKey, 'pl', { sensitivity: 'base' });
    if (pCmp !== 0) return pCmp;
    return a.orderTitle.localeCompare(b.orderTitle, 'pl', { sensitivity: 'base' });
  });

  const digest: ContractorReminderDigest = {
    contractor: {
      id: contractor.id,
      name: contractor.name,
      email: cleanEmail,
      ...(contractor.contactPerson ? { contactPerson: contractor.contactPerson } : {}),
    },
    date: todayStr,
    timezone: safeTz,
    items,
    ownerEmails: Array.from(ownerEmailsSet),
    studioContacts: Array.from(studioContactsMap.values()),
  };

  const rendered = renderContractorReminderEmail(digest, settings.appBaseUrl);
  const recipientLower = cleanEmail.toLowerCase();
  const cc = settings.ccOwner
    ? digest.ownerEmails.filter((e) => e.toLowerCase() !== recipientLower)
    : [];
  const replyTo = digest.ownerEmails.length > 0 ? digest.ownerEmails[0] : undefined;

  return {
    ok: true,
    digest,
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
    cc,
    ...(replyTo ? { replyTo } : {}),
  };
}

/**
 * Renderuje wiadomość e-mail z przypomnieniem o terminach zleceń dla kontrahenta.
 * KRYTYCZNE: W treści i tytule NIGDY nie umieszczamy żadnych kwot, cen, stawek VAT ani wartości umów.
 */
export function renderContractorReminderEmail(
  digest: ContractorReminderDigest,
  appBaseUrl: string
): { subject: string; text: string; html: string } {
  normalizeSafeBaseUrl(appBaseUrl);
  const greetingName = digest.contractor.contactPerson || digest.contractor.name;
  const subject = `Przypomnienie o terminach realizacji zleceń (${digest.items.length}) — ${digest.date}`;

  const textLines: string[] = [
    `Dzień dobry, ${greetingName}!`,
    '',
    `Przypominamy o zbliżających się lub bieżących terminach realizacji zleceń dla firmy ${digest.contractor.name} (stan na ${digest.date}, strefa ${digest.timezone}):`,
    '',
  ];

  const htmlRows: string[] = [];

  for (const item of digest.items) {
    const daysLabel = formatContractorReminderDaysLabel(item.daysOffset);
    const projectLabel = item.projectKey
      ? `[${item.projectKey}] ${item.projectShortName || item.projectName}`
      : item.projectShortName || item.projectName;
    const contactText = item.ownerName
      ? item.ownerEmail
        ? `${item.ownerName} (${item.ownerEmail})`
        : item.ownerName
      : item.ownerEmail || 'Zespół prowadzący projekt';

    textLines.push(
      `• ${projectLabel} — ${item.orderTitle} | Termin wykonania: ${item.deliveryDueDate} (${daysLabel}) | Kontakt w pracowni: ${contactText}`
    );

    const escapedProject = escapeHtml(projectLabel);
    const escapedOrder = escapeHtml(item.orderTitle);
    const escapedDueDate = escapeHtml(item.deliveryDueDate);
    const escapedDaysLabel = escapeHtml(daysLabel);
    const escapedContact = escapeHtml(contactText);

    const badgeColor =
      item.daysOffset < 0
        ? '#be123c'
        : item.daysOffset === 0
        ? '#c2410c'
        : item.daysOffset <= 1
        ? '#b45309'
        : '#0369a1';

    htmlRows.push(
      `<li style="padding:10px 12px;border:1px solid #e2e8f0;border-radius:8px;margin-bottom:8px;background:#ffffff;list-style:none;">
        <div style="font-size:14px;line-height:1.4;color:#0f172a;font-weight:600;">
          ${escapedOrder}
        </div>
        <div style="font-size:12px;color:#334155;margin-top:3px;">
          Projekt: <strong>${escapedProject}</strong>
        </div>
        <div style="font-size:12px;color:#475569;margin-top:3px;">
          Termin wykonania: <strong>${escapedDueDate}</strong>
          <span style="color:${badgeColor};font-weight:600;">(${escapedDaysLabel})</span>
        </div>
        <div style="font-size:12px;color:#475569;margin-top:3px;">
          Kontakt w pracowni: <strong>${escapedContact}</strong>
        </div>
      </li>`
    );
  }

  const replyContactLine =
    digest.studioContacts.length > 0
      ? `W odpowiedzi prosimy o informację zwrotną (status realizacji, przekazanie materiałów lub ewentualną propozycję zmiany terminu) poprzez odpowiedź na tę wiadomość albo bezpośredni kontakt: ${digest.studioContacts
          .map((c) => (c.email ? `${c.name} <${c.email}>` : c.name))
          .join(', ')}.`
      : 'W razie pytań lub konieczności aktualizacji terminu prosimy odpowiedzieć bezpośrednio na tę wiadomość.';

  textLines.push('', '---', replyContactLine);

  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:640px;margin:0 auto;padding:24px;color:#1e293b;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;">
    <div style="margin-bottom:16px;">
      <h2 style="margin:0 0 6px 0;font-size:18px;color:#0f172a;">Przypomnienie o terminach realizacji zleceń</h2>
      <p style="margin:0;font-size:13px;color:#475569;">
        Dzień dobry, <strong>${escapeHtml(greetingName)}</strong>! Poniżej znajduje się zestawienie aktualnych terminów zleceń dla firmy <strong>${escapeHtml(digest.contractor.name)}</strong> na dzień <strong>${escapeHtml(digest.date)}</strong> (${escapeHtml(digest.timezone)}).
      </p>
    </div>
    <ul style="margin:0;padding:0;">
      ${htmlRows.join('\n')}
    </ul>
    <div style="margin-top:20px;padding-top:12px;border-top:1px solid #cbd5e1;font-size:12px;color:#475569;line-height:1.5;">
      ${escapeHtml(replyContactLine)}
    </div>
  </div>`;

  return {
    subject,
    text: textLines.join('\n'),
    html,
  };
}

export function shouldRunContractorRemindersNow(
  now: Date | number,
  settings: Pick<ContractorReminderSettings, 'sendHour' | 'timezone'>,
  lastRunDate?: string | null
): boolean {
  const safeTz = isValidIanaTimezone(settings.timezone) ? settings.timezone.trim() : 'Europe/Warsaw';
  const todayStr = localDateString(toDate(now), safeTz);
  if (lastRunDate && lastRunDate >= todayStr) {
    return false;
  }
  const hour = localHour(toDate(now), safeTz);
  return hour >= settings.sendHour;
}

export function computeNextContractorRemindersAt(
  now: Date | number,
  settings: ContractorReminderSettings,
  lastRunDate?: string | null
): string | null {
  return computeNextScheduledAt(
    now,
    {
      enabled: true,
      sendHour: settings.sendHour,
      timezone: settings.timezone,
      daysBefore: [3, 1, 0],
      notifyOverdue: true,
      appBaseUrl: settings.appBaseUrl,
    },
    lastRunDate
  );
}
