import type { Task, TaskEvent, TaskEventKind } from '../types/index.js';
import { hasForbiddenKeys } from './access.js';
import { isBusinessDay } from './businessDays.js';
import { formatDateIso } from './polishHolidays.js';
import { getTodayIso } from './today.js';

export const TASK_EVENT_KINDS: readonly TaskEventKind[] = [
  'pismo',
  'uzupelnienie',
  'telefon_przychodzacy',
  'telefon_wychodzacy',
  'inne',
] as const;

export const TASK_EVENT_KIND_LABELS: Record<TaskEventKind, string> = {
  pismo: 'Pismo',
  uzupelnienie: 'Uzupełnienie',
  telefon_przychodzacy: 'Telefon przychodzący',
  telefon_wychodzacy: 'Telefon wychodzący',
  inne: 'Inne',
};

export const TASK_EVENT_REPLY_DAYS_MIN = 1;
export const TASK_EVENT_REPLY_DAYS_MAX = 365;
export const MAX_TASK_EVENTS = 100;

export const TASK_EVENT_LIMITS = {
  title: 200,
  description: 4000,
  officer: 150,
  phone: 40,
  email: 200,
  id: 200,
  createdAt: 100,
  createdBy: 200,
} as const;

export interface TaskEventInput {
  kind: TaskEventKind;
  date: string;
  dueDate?: string;
  replyDays?: number;
  title: string;
  description?: string;
  officer?: string;
  phone?: string;
  email?: string;
}

export interface TaskEventValidationResult {
  ok: boolean;
  value?: TaskEventInput;
  error?: string;
  field?:
    | 'kind'
    | 'date'
    | 'dueDate'
    | 'replyDays'
    | 'title'
    | 'description'
    | 'officer'
    | 'phone'
    | 'email';
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]{2,}$/;
const PHONE_ALLOWED_RE = /^[0-9+\-()./\s,;extw]+$/i;
const TASK_EVENT_KIND_SET = new Set<string>(TASK_EVENT_KINDS);

export function isTaskEventKind(value: unknown): value is TaskEventKind {
  return typeof value === 'string' && TASK_EVENT_KIND_SET.has(value);
}

export function isPhoneEventKind(kind: TaskEventKind | string | undefined): boolean {
  return kind === 'telefon_przychodzacy' || kind === 'telefon_wychodzacy';
}

export function supportsEventDeadline(kind: TaskEventKind | string | undefined): boolean {
  return kind === 'pismo' || kind === 'uzupelnienie';
}

export function getEventDateLabel(kind: TaskEventKind | string | undefined): string {
  return isPhoneEventKind(kind) ? 'Data rozmowy' : 'Data otrzymania';
}

export function getTaskEventKindLabel(kind: TaskEventKind | string | undefined): string {
  if (kind && isTaskEventKind(kind)) {
    return TASK_EVENT_KIND_LABELS[kind];
  }
  return 'Inne';
}

export function isValidEventDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!ISO_DATE_RE.test(trimmed)) return false;
  const [y, m, d] = trimmed.split('-').map((n) => Number(n));
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return (
    parsed.getUTCFullYear() === y &&
    parsed.getUTCMonth() === m - 1 &&
    parsed.getUTCDate() === d
  );
}

function parseIsoToLocalNoon(dateStr: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d, 12, 0, 0);
}

function parseIsoToUtcMidnightMs(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

/**
 * Liczy surową datę po dodaniu `replyDays` dni kalendarzowych od dnia następnego po dacie otrzymania
 * (bez przesuwania z weekendu lub święta).
 */
export function calculateEventRawDueDate(
  receivedDate: string,
  replyDays: number
): string | null {
  if (!isValidEventDate(receivedDate)) return null;
  if (
    !Number.isInteger(replyDays) ||
    replyDays < TASK_EVENT_REPLY_DAYS_MIN ||
    replyDays > TASK_EVENT_REPLY_DAYS_MAX
  ) {
    return null;
  }
  const cur = parseIsoToLocalNoon(receivedDate.trim());
  cur.setDate(cur.getDate() + replyDays);
  return formatDateIso(cur);
}

/**
 * Liczy termin uzupełnienia: `replyDays` dni kalendarzowych od dnia następnego po dacie otrzymania;
 * jeśli wynik wypada w sobotę, niedzielę lub polskie święto ustawowe, przesuwa go na najbliższy dzień roboczy.
 */
export function calculateEventDueDate(
  receivedDate: string,
  replyDays: number
): string | null {
  const rawDue = calculateEventRawDueDate(receivedDate, replyDays);
  if (!rawDue) return null;
  const cur = parseIsoToLocalNoon(rawDue);
  while (!isBusinessDay(cur)) {
    cur.setDate(cur.getDate() + 1);
  }
  return formatDateIso(cur);
}

export interface EventDeadlineStatus {
  daysRemaining: number;
  isOverdue: boolean;
  label: string;
}

function formatRemainingDaysPolish(days: number): string {
  if (days === 1) return 'pozostał 1 dzień';
  const mod10 = days % 10;
  const mod100 = days % 100;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
    return `pozostały ${days} dni`;
  }
  return `pozostało ${days} dni`;
}

export function getEventDeadlineStatus(
  dueDate: string,
  todayIso: string = getTodayIso()
): EventDeadlineStatus {
  const safeToday = isValidEventDate(todayIso) ? todayIso : getTodayIso();
  if (!isValidEventDate(dueDate) || !isValidEventDate(safeToday)) {
    return { daysRemaining: 0, isOverdue: false, label: '' };
  }
  const daysRemaining = Math.round(
    (parseIsoToUtcMidnightMs(dueDate) - parseIsoToUtcMidnightMs(safeToday)) / 86400000
  );
  if (daysRemaining < 0) {
    const overdueDays = Math.abs(daysRemaining);
    return {
      daysRemaining,
      isOverdue: true,
      label: overdueDays === 1 ? 'po terminie o 1 dzień' : `po terminie o ${overdueDays} dni`,
    };
  }
  if (daysRemaining === 0) {
    return { daysRemaining: 0, isOverdue: false, label: 'termin dzisiaj' };
  }
  return {
    daysRemaining,
    isOverdue: false,
    label: formatRemainingDaysPolish(daysRemaining),
  };
}

export function isValidEventEmail(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > TASK_EVENT_LIMITS.email) return false;
  if (/[\r\n]/.test(trimmed)) return false;
  return EMAIL_RE.test(trimmed);
}

/**
 * Zwraca bezpieczną wartość dla atrybutu `href="tel:..."` albo `null`, jeśli numer nie zawiera poprawnych cyfr.
 */
export function sanitizePhoneForHref(phone: string | undefined | null): string | null {
  if (typeof phone !== 'string') return null;
  const trimmed = phone.trim();
  if (!trimmed) return null;
  const hasLeadingPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 3 || digits.length > 20) return null;
  return hasLeadingPlus ? `+${digits}` : digits;
}

/**
 * Zwraca bezpieczną wartość dla atrybutu `href="mailto:..."` albo `null`, jeśli e-mail jest niepoprawny.
 */
export function sanitizeEmailForHref(email: string | undefined | null): string | null {
  if (typeof email !== 'string') return null;
  const trimmed = email.trim();
  if (!isValidEventEmail(trimmed)) return null;
  return encodeURIComponent(trimmed).replace(/%40/g, '@');
}

function normalizeOptionalText(
  raw: unknown,
  field: 'description' | 'officer' | 'phone' | 'email',
  maxLength: number,
  label: string
): { ok: true; value?: string } | { ok: false; error: string; field: typeof field } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: `Pole „${label}” musi być tekstem.`, field };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: undefined };
  }
  if (trimmed.length > maxLength) {
    return {
      ok: false,
      error: `Pole „${label}” może mieć maksymalnie ${maxLength} znaków.`,
      field,
    };
  }
  return { ok: true, value: trimmed };
}

function parseReplyDays(
  raw: unknown
): { provided: false } | { provided: true; ok: true; value: number } | { provided: true; ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { provided: false };
  }
  let parsed: number;
  if (typeof raw === 'number') {
    parsed = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return { provided: false };
    if (!/^-?\d+$/.test(trimmed)) {
      return {
        provided: true,
        ok: false,
        error: `Liczba dni na uzupełnienie musi być liczbą całkowitą z zakresu ${TASK_EVENT_REPLY_DAYS_MIN}–${TASK_EVENT_REPLY_DAYS_MAX}.`,
      };
    }
    parsed = Number(trimmed);
  } else {
    return {
      provided: true,
      ok: false,
      error: `Liczba dni na uzupełnienie musi być liczbą całkowitą z zakresu ${TASK_EVENT_REPLY_DAYS_MIN}–${TASK_EVENT_REPLY_DAYS_MAX}.`,
    };
  }

  if (
    !Number.isFinite(parsed) ||
    !Number.isInteger(parsed) ||
    parsed < TASK_EVENT_REPLY_DAYS_MIN ||
    parsed > TASK_EVENT_REPLY_DAYS_MAX
  ) {
    return {
      provided: true,
      ok: false,
      error: `Liczba dni na uzupełnienie musi być liczbą całkowitą z zakresu ${TASK_EVENT_REPLY_DAYS_MIN}–${TASK_EVENT_REPLY_DAYS_MAX}.`,
    };
  }

  return { provided: true, ok: true, value: parsed };
}

export function validateTaskEventInput(raw: unknown): TaskEventValidationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Nieprawidłowe dane wydarzenia.' };
  }
  if (hasForbiddenKeys(raw)) {
    return { ok: false, error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' };
  }

  const obj = raw as Record<string, unknown>;

  if (!isTaskEventKind(obj.kind)) {
    return {
      ok: false,
      field: 'kind',
      error:
        'Wybierz prawidłowy rodzaj wydarzenia (pismo, uzupełnienie, telefon przychodzący, telefon wychodzący lub inne).',
    };
  }

  const dateLabel = getEventDateLabel(obj.kind);
  if (typeof obj.date !== 'string' || !obj.date.trim()) {
    return {
      ok: false,
      field: 'date',
      error: `${dateLabel} jest wymagana.`,
    };
  }
  const date = obj.date.trim();
  if (!isValidEventDate(date)) {
    return {
      ok: false,
      field: 'date',
      error: 'Podaj poprawną datę w formacie RRRR-MM-DD.',
    };
  }

  const hasRawDueDate =
    obj.dueDate !== undefined &&
    obj.dueDate !== null &&
    (typeof obj.dueDate !== 'string' || obj.dueDate.trim().length > 0);
  const replyDaysRes = parseReplyDays(obj.replyDays);

  let resolvedDueDate: string | undefined;
  let resolvedReplyDays: number | undefined;

  if (!supportsEventDeadline(obj.kind)) {
    if (replyDaysRes.provided) {
      return {
        ok: false,
        field: 'replyDays',
        error: 'Termin uzupełnienia jest dostępny wyłącznie dla rodzaju „Pismo” lub „Uzupełnienie”.',
      };
    }
    if (hasRawDueDate) {
      return {
        ok: false,
        field: 'dueDate',
        error: 'Termin uzupełnienia jest dostępny wyłącznie dla rodzaju „Pismo” lub „Uzupełnienie”.',
      };
    }
  } else if (replyDaysRes.provided) {
    if (!replyDaysRes.ok) {
      return {
        ok: false,
        field: 'replyDays',
        error: replyDaysRes.error,
      };
    }
    const computedDue = calculateEventDueDate(date, replyDaysRes.value);
    if (!computedDue) {
      return {
        ok: false,
        field: 'replyDays',
        error: 'Nie udało się wyliczyć terminu uzupełnienia na podstawie podanej liczby dni.',
      };
    }
    resolvedReplyDays = replyDaysRes.value;
    resolvedDueDate = computedDue;
  } else if (hasRawDueDate) {
    if (typeof obj.dueDate !== 'string') {
      return {
        ok: false,
        field: 'dueDate',
        error: 'Pole „Uzupełnić do” musi być datą w formacie RRRR-MM-DD.',
      };
    }
    const trimmedDue = obj.dueDate.trim();
    if (!isValidEventDate(trimmedDue)) {
      return {
        ok: false,
        field: 'dueDate',
        error: 'Podaj poprawną datę terminu uzupełnienia w formacie RRRR-MM-DD.',
      };
    }
    if (trimmedDue < date) {
      return {
        ok: false,
        field: 'dueDate',
        error: 'Termin uzupełnienia nie może być wcześniejszy niż data otrzymania.',
      };
    }
    resolvedDueDate = trimmedDue;
  }

  if (typeof obj.title !== 'string' || !obj.title.trim()) {
    return {
      ok: false,
      field: 'title',
      error: 'Tytuł wydarzenia jest wymagany.',
    };
  }
  const title = obj.title.trim();
  if (title.length > TASK_EVENT_LIMITS.title) {
    return {
      ok: false,
      field: 'title',
      error: `Tytuł wydarzenia może mieć maksymalnie ${TASK_EVENT_LIMITS.title} znaków.`,
    };
  }

  const descRes = normalizeOptionalText(
    obj.description,
    'description',
    TASK_EVENT_LIMITS.description,
    'Opis'
  );
  if (!descRes.ok) return descRes;

  const officerRes = normalizeOptionalText(
    obj.officer,
    'officer',
    TASK_EVENT_LIMITS.officer,
    'Prowadzący'
  );
  if (!officerRes.ok) return officerRes;

  const phoneRes = normalizeOptionalText(
    obj.phone,
    'phone',
    TASK_EVENT_LIMITS.phone,
    'Telefon'
  );
  if (!phoneRes.ok) return phoneRes;
  if (phoneRes.value !== undefined) {
    if (!PHONE_ALLOWED_RE.test(phoneRes.value) || !sanitizePhoneForHref(phoneRes.value)) {
      return {
        ok: false,
        field: 'phone',
        error: 'Podaj poprawny numer telefonu.',
      };
    }
  }

  const emailRes = normalizeOptionalText(
    obj.email,
    'email',
    TASK_EVENT_LIMITS.email,
    'E-mail'
  );
  if (!emailRes.ok) return emailRes;
  if (emailRes.value !== undefined && !isValidEventEmail(emailRes.value)) {
    return {
      ok: false,
      field: 'email',
      error: 'Podaj poprawny adres e-mail.',
    };
  }

  return {
    ok: true,
    value: {
      kind: obj.kind,
      date,
      title,
      ...(resolvedDueDate !== undefined ? { dueDate: resolvedDueDate } : {}),
      ...(resolvedReplyDays !== undefined ? { replyDays: resolvedReplyDays } : {}),
      ...(descRes.value !== undefined ? { description: descRes.value } : {}),
      ...(officerRes.value !== undefined ? { officer: officerRes.value } : {}),
      ...(phoneRes.value !== undefined ? { phone: phoneRes.value } : {}),
      ...(emailRes.value !== undefined ? { email: emailRes.value } : {}),
    },
  };
}

export function sortTaskEventsNewestFirst(events: readonly TaskEvent[] | undefined | null): TaskEvent[] {
  if (!Array.isArray(events) || events.length === 0) return [];
  return [...events].sort((a, b) => {
    const dateCmp = String(b.date || '').localeCompare(String(a.date || ''));
    if (dateCmp !== 0) return dateCmp;
    const createdCmp = String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    if (createdCmp !== 0) return createdCmp;
    return String(b.id || '').localeCompare(String(a.id || ''));
  });
}

export function shouldShowTaskEventsSection(task: Pick<Task, 'type' | 'events'> | null | undefined): boolean {
  if (!task) return false;
  if (task.type === 'uzgodnienia') return true;
  return Array.isArray(task.events) && task.events.length > 0;
}

export interface TaskEventTooltipPreview {
  items: TaskEvent[];
  remainingCount: number;
  totalCount: number;
}

/**
 * Zwraca podgląd maksymalnie `maxItems` wydarzeń do chmurki harmonogramu.
 * Wydarzenia z nadchodzącym terminem uzupełnienia (`dueDate >= todayIso`) mają pierwszeństwo,
 * dzięki czemu nie wypadają poza limit 3 pozycji.
 */
export function formatTaskEventTooltipPreview(
  events: readonly TaskEvent[] | undefined | null,
  maxItems = 3,
  todayIso: string = getTodayIso()
): TaskEventTooltipPreview {
  const sortedNewest = sortTaskEventsNewestFirst(events);
  const safeMax = Math.max(0, Math.floor(maxItems));
  const safeToday = isValidEventDate(todayIso) ? todayIso : getTodayIso();

  const upcomingDeadlines: TaskEvent[] = [];
  const overdueDeadlines: TaskEvent[] = [];
  const others: TaskEvent[] = [];

  for (const ev of sortedNewest) {
    if (ev && isValidEventDate(ev.dueDate)) {
      if (ev.dueDate >= safeToday) {
        upcomingDeadlines.push(ev);
      } else {
        overdueDeadlines.push(ev);
      }
    } else {
      others.push(ev);
    }
  }

  upcomingDeadlines.sort((a, b) => {
    const cmp = String(a.dueDate).localeCompare(String(b.dueDate));
    if (cmp !== 0) return cmp;
    return String(b.date || '').localeCompare(String(a.date || ''));
  });

  overdueDeadlines.sort((a, b) => {
    const cmp = String(b.dueDate).localeCompare(String(a.dueDate));
    if (cmp !== 0) return cmp;
    return String(b.date || '').localeCompare(String(a.date || ''));
  });

  const prioritized = [...upcomingDeadlines, ...overdueDeadlines, ...others];
  const items = prioritized.slice(0, safeMax);
  return {
    items,
    remainingCount: Math.max(0, sortedNewest.length - items.length),
    totalCount: sortedNewest.length,
  };
}

export interface GroupedTaskEventsByDate {
  date: string;
  events: TaskEvent[];
}

export function groupTaskEventsByDate(
  events: readonly TaskEvent[] | undefined | null
): GroupedTaskEventsByDate[] {
  const sorted = sortTaskEventsNewestFirst(events);
  const byDate = new Map<string, TaskEvent[]>();
  for (const ev of sorted) {
    if (!ev || !isValidEventDate(ev.date)) continue;
    const existing = byDate.get(ev.date);
    if (existing) {
      existing.push(ev);
    } else {
      byDate.set(ev.date, [ev]);
    }
  }
  return Array.from(byDate.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, list]) => ({ date, events: list }));
}

export function groupTaskEventDeadlinesByDate(
  events: readonly TaskEvent[] | undefined | null
): GroupedTaskEventsByDate[] {
  const sorted = sortTaskEventsNewestFirst(events);
  const byDate = new Map<string, TaskEvent[]>();
  for (const ev of sorted) {
    if (!ev || !isValidEventDate(ev.dueDate)) continue;
    const existing = byDate.get(ev.dueDate);
    if (existing) {
      existing.push(ev);
    } else {
      byDate.set(ev.dueDate, [ev]);
    }
  }
  return Array.from(byDate.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, list]) => ({ date, events: list }));
}

/**
 * Buduje wpis do historii zmian zadania dla wydarzenia — BEZ telefonu i adresu e-mail.
 */
export function buildTaskEventHistoryEntry(
  actorName: string,
  taskCode: string,
  verb: 'added' | 'updated' | 'deleted',
  event: Pick<TaskEvent, 'kind' | 'date' | 'dueDate' | 'replyDays' | 'title' | 'officer'>
): { action: string; details: string } {
  const safeActor = (actorName || 'Użytkownik').trim();
  const safeCode = (taskCode || 'zadanie').trim();
  const kindLabel = getTaskEventKindLabel(event.kind);
  const verbLabel =
    verb === 'added'
      ? 'dodał wydarzenie do zadania'
      : verb === 'updated'
      ? 'zaktualizował wydarzenie w zadaniu'
      : 'usunął wydarzenie z zadania';

  const detailsParts = [`${event.date}`, kindLabel, event.title];
  if (event.dueDate && isValidEventDate(event.dueDate)) {
    detailsParts.push(
      event.replyDays
        ? `Uzupełnić do: ${event.dueDate} (${event.replyDays} dni)`
        : `Uzupełnić do: ${event.dueDate}`
    );
  }
  if (event.officer && event.officer.trim()) {
    detailsParts.push(`Prowadzący: ${event.officer.trim()}`);
  }

  return {
    action: `${safeActor} ${verbLabel} [${safeCode}]`,
    details: detailsParts.join(' · '),
  };
}

/**
 * Waliduje tablicę `task.events` podczas importu stanu `app_state.json`.
 * Zwraca komunikat błędu lub `null`, gdy dane są poprawne.
 */
export function validateImportedTaskEvents(
  rawEvents: unknown,
  taskLabel: string
): string | null {
  if (rawEvents === undefined) return null;
  if (!Array.isArray(rawEvents)) {
    return `Nieprawidłowy typ pola „${taskLabel}.events”: oczekiwano tablicy wydarzeń.`;
  }
  if (rawEvents.length > MAX_TASK_EVENTS) {
    return `Pole „${taskLabel}.events” przekracza maksymalną liczbę wydarzeń (${MAX_TASK_EVENTS}, otrzymano ${rawEvents.length}).`;
  }

  for (let i = 0; i < rawEvents.length; i += 1) {
    const entry = rawEvents[i];
    const label = `${taskLabel}.events[${i}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return `Nieprawidłowy element „${label}”: oczekiwano obiektu wydarzenia.`;
    }
    if (hasForbiddenKeys(entry)) {
      return `Wykryto niedozwolony klucz prototypowy w „${label}”.`;
    }
    const obj = entry as Record<string, unknown>;
    if (typeof obj.id !== 'string' || !obj.id.trim() || obj.id.length > TASK_EVENT_LIMITS.id) {
      return `Nieprawidłowy identyfikator „${label}.id”.`;
    }
    const check = validateTaskEventInput(obj);
    if (!check.ok) {
      return `Nieprawidłowe wydarzenie „${label}”: ${check.error}`;
    }
    if (
      obj.createdAt !== undefined &&
      (typeof obj.createdAt !== 'string' || obj.createdAt.length > TASK_EVENT_LIMITS.createdAt)
    ) {
      return `Nieprawidłowe pole „${label}.createdAt”.`;
    }
    if (
      obj.createdBy !== undefined &&
      (typeof obj.createdBy !== 'string' || obj.createdBy.length > TASK_EVENT_LIMITS.createdBy)
    ) {
      return `Nieprawidłowe pole „${label}.createdBy”.`;
    }
  }

  return null;
}
