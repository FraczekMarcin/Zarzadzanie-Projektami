import type { PermissionConfig, Tender, User } from '../types/index.js';
import { can, PermissionCheckContext } from './permissions.js';
import {
  computeNextScheduledAt,
  escapeHtml,
  isValidIanaTimezone,
  localDateString,
  localHour,
} from './reminders.js';

export const ALLOWED_TENDER_REMINDER_DAYS: readonly number[] = [30, 14, 7, 3, 1, 0] as const;
export const DEFAULT_TENDER_REMINDER_DAYS: readonly number[] = [14, 7, 3, 1, 0] as const;

export interface TenderReminderSettings {
  enabled: boolean;
  daysBefore: number[];
  includeResolution: boolean;
  sendHour: number;
  timezone: string;
  appBaseUrl: string;
}

export const DEFAULT_TENDER_REMINDER_SETTINGS: TenderReminderSettings = {
  enabled: true,
  daysBefore: [...DEFAULT_TENDER_REMINDER_DAYS],
  includeResolution: false,
  sendHour: 8,
  timezone: 'Europe/Warsaw',
  appBaseUrl: '',
};

export interface PersistedTenderReminderSentRecord {
  key: string;
  tenderId: string;
  userId: string;
  daysBefore: number;
  kind: 'submission' | 'resolution';
  targetDate: string;
  sentAt: string;
}

export interface PersistedTenderReminderState {
  lastRunDate: string | null;
  lastRunAt: string | null;
  sentCount: number;
  skippedCount: number;
  errorCount: number;
  lastError: string | null;
  sentUserIdsDate: string | null;
  sentUserIdsToday: string[];
  sentRecords: PersistedTenderReminderSentRecord[];
}

export interface TenderUpcomingItem {
  id: string;
  name: string;
  contractingAuthority: string;
  referenceNumber?: string;
  submissionDeadline: string;
  resolutionDate: string;
  diffDays: number;
  hasOurOffer: boolean;
}

export interface TenderUpcomingSummary {
  badgeCount7d: number;
  upcoming30d: TenderUpcomingItem[];
  todayStr: string;
  timezone: string;
}

export interface TenderReminderDigestItem {
  recordKey: string;
  tenderId: string;
  tenderName: string;
  contractingAuthority: string;
  referenceNumber?: string;
  kind: 'submission' | 'resolution';
  targetDate: string;
  daysBefore: number;
}

export interface TenderReminderDigest {
  user: {
    id: string;
    name: string;
    email: string;
    role?: string;
  };
  date: string;
  timezone: string;
  items: TenderReminderDigestItem[];
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const SIMPLE_EMAIL_REGEX = /^[^\s@<>()[\]\\,;:\"]+@[^\s@<>()[\]\\,;:\"]+\.[^\s@<>()[\]\\,;:\"]+$/;

function toDate(now: Date | number): Date {
  return now instanceof Date ? now : new Date(now);
}

function parseDateOnlyUtcMs(dateStr: unknown): number | null {
  if (typeof dateStr !== 'string' || !DATE_ONLY_REGEX.test(dateStr.trim())) return null;
  const trimmed = dateStr.trim();
  const [yStr, mStr, dStr] = trimmed.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  return dt.getTime();
}

export function normalizeTenderReminderDaysBefore(rawDays: unknown): number[] {
  if (!Array.isArray(rawDays)) return [];
  const validSet = new Set<number>();
  for (const item of rawDays) {
    const n = typeof item === 'number' ? item : Number(item);
    if (Number.isInteger(n) && ALLOWED_TENDER_REMINDER_DAYS.includes(n)) {
      validSet.add(n);
    }
  }
  return Array.from(validSet).sort((a, b) => b - a);
}

export function makeTenderReminderRecordKey(
  tenderId: string,
  userId: string,
  daysBefore: number,
  kind: 'submission' | 'resolution' = 'submission'
): string {
  return kind === 'resolution'
    ? `${tenderId}::${userId}::res::${daysBefore}`
    : `${tenderId}::${userId}::${daysBefore}`;
}

export function formatTenderReminderDaysLabel(daysBefore: number): string {
  if (daysBefore === 0) return 'dziś mija termin';
  if (daysBefore === 1) return 'za 1 dzień';
  return `za ${daysBefore} dni`;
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

export function selectUpcomingTenders(
  tenders: Tender[] | null | undefined,
  user:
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
    | undefined,
  permissionConfig: PermissionConfig | PermissionCheckContext | undefined,
  now: Date | number = Date.now(),
  timezone: string = 'Europe/Warsaw'
): TenderUpcomingSummary {
  const safeTz = isValidIanaTimezone(timezone) ? timezone.trim() : 'Europe/Warsaw';
  const todayStr = localDateString(now, safeTz);
  const todayUtcMs = parseDateOnlyUtcMs(todayStr);
  if (!user || todayUtcMs === null || !Array.isArray(tenders)) {
    return { badgeCount7d: 0, upcoming30d: [], todayStr, timezone: safeTz };
  }

  let badgeCount7d = 0;
  const within30d: TenderUpcomingItem[] = [];

  for (const tender of tenders) {
    if (!tender || tender.status !== 'announced') continue;
    if (!can(user, 'tenders.view', { type: 'tender', tender }, permissionConfig)) continue;
    const deadlineMs = parseDateOnlyUtcMs(tender.submissionDeadline);
    if (deadlineMs === null) continue;

    const diffDays = Math.round((deadlineMs - todayUtcMs) / MS_PER_DAY);
    if (diffDays < 0) continue;

    if (diffDays <= 7) {
      badgeCount7d += 1;
    }

    if (diffDays <= 30) {
      const hasOurOffer =
        Array.isArray(tender.bidders) && tender.bidders.some((b) => Boolean(b && b.isOurs));
      within30d.push({
        id: tender.id,
        name: tender.name,
        contractingAuthority: tender.contractingAuthority || '',
        ...(tender.referenceNumber ? { referenceNumber: tender.referenceNumber } : {}),
        submissionDeadline: tender.submissionDeadline!.trim(),
        resolutionDate: tender.resolutionDate,
        diffDays,
        hasOurOffer,
      });
    }
  }

  within30d.sort((a, b) => {
    if (a.diffDays !== b.diffDays) return a.diffDays - b.diffDays;
    const dCmp = a.submissionDeadline.localeCompare(b.submissionDeadline);
    if (dCmp !== 0) return dCmp;
    return a.name.localeCompare(b.name, 'pl', { sensitivity: 'base' });
  });

  return {
    badgeCount7d,
    upcoming30d: within30d.slice(0, 5),
    todayStr,
    timezone: safeTz,
  };
}

export function buildTenderReminderDigests(params: {
  tenders: Tender[];
  users: User[];
  permissionConfig?: PermissionConfig | PermissionCheckContext;
  now: Date | number;
  settings: TenderReminderSettings;
  sentRecordKeys?: Set<string>;
  force?: boolean;
}): TenderReminderDigest[] {
  const {
    tenders,
    users,
    permissionConfig,
    now,
    settings,
    sentRecordKeys = new Set<string>(),
    force = false,
  } = params;

  const safeTz = isValidIanaTimezone(settings.timezone) ? settings.timezone.trim() : 'Europe/Warsaw';
  const todayStr = localDateString(now, safeTz);
  const todayUtcMs = parseDateOnlyUtcMs(todayStr);
  if (todayUtcMs === null) return [];

  const allowedDaysSet = new Set(normalizeTenderReminderDaysBefore(settings.daysBefore));
  if (allowedDaysSet.size === 0) return [];

  const announcedTenders = (Array.isArray(tenders) ? tenders : []).filter(
    (t) => t && t.status === 'announced'
  );
  if (announcedTenders.length === 0) return [];

  const digests: TenderReminderDigest[] = [];

  for (const u of users || []) {
    if (!u || !u.id) continue;
    if (u.isApproved === false) continue;
    if (u.tenderReminders === false) continue;

    const cleanEmail = typeof u.email === 'string' ? u.email.trim() : '';
    if (!cleanEmail || !SIMPLE_EMAIL_REGEX.test(cleanEmail)) continue;

    const items: TenderReminderDigestItem[] = [];

    for (const tender of announcedTenders) {
      if (!can(u, 'tenders.view', { type: 'tender', tender }, permissionConfig)) {
        continue;
      }

      const subMs = parseDateOnlyUtcMs(tender.submissionDeadline);
      if (subMs !== null) {
        const diffDays = Math.round((subMs - todayUtcMs) / MS_PER_DAY);
        if (allowedDaysSet.has(diffDays)) {
          const recordKey = makeTenderReminderRecordKey(tender.id, u.id, diffDays, 'submission');
          if (force || !sentRecordKeys.has(recordKey)) {
            items.push({
              recordKey,
              tenderId: tender.id,
              tenderName: tender.name || '(Bez nazwy)',
              contractingAuthority: tender.contractingAuthority || '',
              ...(tender.referenceNumber ? { referenceNumber: tender.referenceNumber } : {}),
              kind: 'submission',
              targetDate: tender.submissionDeadline!.trim(),
              daysBefore: diffDays,
            });
          }
        }
      }

      if (settings.includeResolution) {
        const resMs = parseDateOnlyUtcMs(tender.resolutionDate);
        if (resMs !== null) {
          const diffDays = Math.round((resMs - todayUtcMs) / MS_PER_DAY);
          if (allowedDaysSet.has(diffDays)) {
            const recordKey = makeTenderReminderRecordKey(tender.id, u.id, diffDays, 'resolution');
            if (force || !sentRecordKeys.has(recordKey)) {
              items.push({
                recordKey,
                tenderId: tender.id,
                tenderName: tender.name || '(Bez nazwy)',
                contractingAuthority: tender.contractingAuthority || '',
                ...(tender.referenceNumber ? { referenceNumber: tender.referenceNumber } : {}),
                kind: 'resolution',
                targetDate: tender.resolutionDate.trim(),
                daysBefore: diffDays,
              });
            }
          }
        }
      }
    }

    if (items.length === 0) continue;

    items.sort((a, b) => {
      if (a.daysBefore !== b.daysBefore) return a.daysBefore - b.daysBefore;
      if (a.targetDate !== b.targetDate) return a.targetDate.localeCompare(b.targetDate);
      const nameCmp = a.tenderName.localeCompare(b.tenderName, 'pl', { sensitivity: 'base' });
      if (nameCmp !== 0) return nameCmp;
      return a.kind.localeCompare(b.kind);
    });

    digests.push({
      user: {
        id: u.id,
        name: u.name || cleanEmail,
        email: cleanEmail,
        role: u.role,
      },
      date: todayStr,
      timezone: safeTz,
      items,
    });
  }

  return digests;
}

/**
 * Renderuje wiadomość e-mail z przypomnieniem o terminach przetargów.
 * Ze względów bezpieczeństwa w treści i tytule NIE umieszczamy żadnych cen ani kwot ofert.
 */
export function renderTenderReminderDigestEmail(
  digest: TenderReminderDigest,
  appBaseUrl: string
): { subject: string; text: string; html: string } {
  const cleanBaseUrl = normalizeSafeBaseUrl(appBaseUrl);
  const subject = `Przypomnienie o terminach przetargów (${digest.items.length}) — ${digest.date}`;

  const textLines: string[] = [
    `Dzień dobry, ${digest.user.name}!`,
    '',
    `Zbliżają się terminy postępowań przetargowych (stan na ${digest.date}, strefa ${digest.timezone}):`,
    '',
  ];

  const htmlRows: string[] = [];

  for (const item of digest.items) {
    const daysLabel = formatTenderReminderDaysLabel(item.daysBefore);
    const kindLabel =
      item.kind === 'resolution' ? 'Planowane rozstrzygnięcie' : 'Termin składania ofert';
    const tenderUrl = cleanBaseUrl
      ? `${cleanBaseUrl}/?view=tenders&tender=${encodeURIComponent(item.tenderId)}`
      : '';

    const refPart = item.referenceNumber ? ` [${item.referenceNumber}]` : '';
    const textParts = [
      `• ${item.tenderName}${refPart}`,
      `Zamawiający: ${item.contractingAuthority || '—'}`,
      `${kindLabel}: ${item.targetDate} (${daysLabel})`,
    ];
    if (tenderUrl) {
      textParts.push(`Link: ${tenderUrl}`);
    }
    textLines.push(textParts.join(' | '));

    const escapedTitle = escapeHtml(item.tenderName);
    const escapedRef = item.referenceNumber ? escapeHtml(item.referenceNumber) : '';
    const escapedAuth = escapeHtml(item.contractingAuthority || '—');
    const escapedDate = escapeHtml(item.targetDate);
    const escapedKind = escapeHtml(kindLabel);
    const escapedDaysLabel = escapeHtml(daysLabel);

    const badgeColor =
      item.daysBefore === 0
        ? '#be123c'
        : item.daysBefore <= 3
        ? '#b45309'
        : '#0369a1';

    const titleHtml = tenderUrl
      ? `<a href="${escapeHtml(tenderUrl)}" style="color:#0369a1;text-decoration:none;font-weight:600;">${escapedTitle}</a>`
      : `<span style="color:#0f172a;font-weight:600;">${escapedTitle}</span>`;

    htmlRows.push(
      `<li style="padding:10px 12px;border:1px solid #e2e8f0;border-radius:8px;margin-bottom:8px;background:#ffffff;list-style:none;">
        <div style="font-size:14px;line-height:1.4;">
          ${titleHtml}${escapedRef ? ` <span style="font-family:monospace;font-size:12px;color:#475569;">(${escapedRef})</span>` : ''}
        </div>
        <div style="font-size:12px;color:#475569;margin-top:4px;">
          Zamawiający: <strong>${escapedAuth}</strong> &middot;
          ${escapedKind}: <strong>${escapedDate}</strong>
          <span style="color:${badgeColor};font-weight:600;">(${escapedDaysLabel})</span>
        </div>
      </li>`
    );
  }

  const footerText =
    'Aby wyłączyć przypomnienia o terminach przetargów, zaloguj się do aplikacji Zarządzanie Projektami i zmień preferencję w ustawieniach swojego konta.';
  textLines.push('', '---', footerText);

  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:640px;margin:0 auto;padding:24px;color:#1e293b;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;">
    <div style="margin-bottom:16px;">
      <h2 style="margin:0 0 6px 0;font-size:18px;color:#0f172a;">Zarządzanie Projektami — przypomnienie o przetargach</h2>
      <p style="margin:0;font-size:13px;color:#475569;">
        Dzień dobry, <strong>${escapeHtml(digest.user.name)}</strong>! Poniżej znajduje się zestawienie zbliżających się terminów przetargów na dzień <strong>${escapeHtml(digest.date)}</strong> (${escapeHtml(digest.timezone)}).
      </p>
    </div>
    <ul style="margin:0;padding:0;">
      ${htmlRows.join('\n')}
    </ul>
    <div style="margin-top:20px;padding-top:12px;border-top:1px solid #cbd5e1;font-size:11px;color:#64748b;line-height:1.5;">
      ${escapeHtml(footerText)}
    </div>
  </div>`;

  return {
    subject,
    text: textLines.join('\n'),
    html,
  };
}

export function shouldRunTenderRemindersNow(
  now: Date | number,
  settings: TenderReminderSettings,
  lastRunDate?: string | null
): boolean {
  if (!settings.enabled) return false;
  const safeTz = isValidIanaTimezone(settings.timezone) ? settings.timezone.trim() : 'Europe/Warsaw';
  const todayStr = localDateString(toDate(now), safeTz);
  if (lastRunDate && lastRunDate >= todayStr) {
    return false;
  }
  const hour = localHour(toDate(now), safeTz);
  return hour >= settings.sendHour;
}

export function computeNextTenderRemindersAt(
  now: Date | number,
  settings: TenderReminderSettings,
  lastRunDate?: string | null
): string | null {
  return computeNextScheduledAt(
    now,
    {
      enabled: settings.enabled,
      sendHour: settings.sendHour,
      timezone: settings.timezone,
      daysBefore: settings.daysBefore,
      notifyOverdue: false,
      appBaseUrl: settings.appBaseUrl,
    },
    lastRunDate
  );
}
