import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createApp } from '../../server.js';
import {
  buildTaskEventHistoryEntry,
  getEventDateLabel,
  getTaskEventKindLabel,
  isTaskEventKind,
  shouldShowTaskEventsSection,
  supportsEventDeadline,
  TASK_EVENT_KINDS,
  validateImportedTaskEvents,
  validateTaskEventInput,
} from '../utils/taskEvents.js';
import { renderTaskEventKindIcon } from '../components/TaskEventsSection.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function extractSessionCookie(res: Response): string {
  const anyHeaders = res.headers as any;
  const setCookies: string[] =
    typeof anyHeaders.getSetCookie === 'function'
      ? anyHeaders.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie') as string]
        : [];
  for (const raw of setCookies) {
    const match = raw.match(/(?:__Host-zp_session|zp_session)=([^;]+)/);
    if (match) return raw.split(';')[0];
  }
  return '';
}

async function startTestServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p183-events-'));
  const instance = await createApp({
    dataDir,
    appSecret: TEST_APP_SECRET,
    port: 0,
    isProduction: true,
    allowSelfRegistration: true,
    setupToken: '',
    googleSyncDisableTimers: true,
    backupWatchDisableTimers: true,
    diskWatchDisableTimers: true,
    remindersDisableTimers: true,
    weeklySummaryDisableTimers: true,
    trustedDevicesDisableTimers: true,
  });
  const httpServer = http.createServer(instance.app);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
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
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

describe('P183 — wydarzenia na każdym typie zadania i rodzaj E-mail', () => {
  let ctx: Awaited<ReturnType<typeof startTestServer>> | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('obsługuje rodzaj email (etykieta, data wiadomości, brak terminu uzupełnienia, ikony Mail vs FileText)', () => {
    expect(TASK_EVENT_KINDS).toContain('email');
    expect(isTaskEventKind('email')).toBe(true);
    expect(getTaskEventKindLabel('email')).toBe('E-mail');
    expect(getEventDateLabel('email')).toBe('Data wiadomości');
    expect(supportsEventDeadline('email')).toBe(false);

    // E-mail bez daty podaje właściwą etykietę błędu
    const missingDate = validateTaskEventInput({
      kind: 'email',
      date: '',
      title: 'Wiadomość bez daty',
    });
    expect(missingDate.ok).toBe(false);
    expect(missingDate.field).toBe('date');
    expect(missingDate.error).toContain('Data wiadomości');

    // E-mail z kompletem opcjonalnych pól (bez terminu uzupełnienia)
    const validEmail = validateTaskEventInput({
      kind: 'email',
      date: '2026-04-15',
      title: 'Uwagi od inwestora',
      officer: 'Jan Kowalski',
      phone: '+48 600 100 200',
      email: 'jan.kowalski@inwestor.pl',
      description: 'Treść maila z uwagami do rysunku.',
    });
    expect(validEmail.ok).toBe(true);
    expect(validEmail.value).toEqual({
      kind: 'email',
      date: '2026-04-15',
      title: 'Uwagi od inwestora',
      officer: 'Jan Kowalski',
      phone: '+48 600 100 200',
      email: 'jan.kowalski@inwestor.pl',
      description: 'Treść maila z uwagami do rysunku.',
    });

    // Odrzuca termin uzupełnienia (dueDate / replyDays) dla rodzaju email
    const withDueDate = validateTaskEventInput({
      kind: 'email',
      date: '2026-04-15',
      dueDate: '2026-04-20',
      title: 'E-mail z niedozwolonym dueDate',
    });
    expect(withDueDate.ok).toBe(false);
    expect(withDueDate.field).toBe('dueDate');

    const withReplyDays = validateTaskEventInput({
      kind: 'email',
      date: '2026-04-15',
      replyDays: 7,
      title: 'E-mail z niedozwolonym replyDays',
    });
    expect(withReplyDays.ok).toBe(false);
    expect(withReplyDays.field).toBe('replyDays');

    // Walidacja importu app_state.json akceptuje email i odrzuca email z terminem
    expect(
      validateImportedTaskEvents(
        [
          {
            id: 'ev-email-1',
            kind: 'email',
            date: '2026-04-15',
            title: 'Importowany e-mail',
            createdAt: '2026-04-15T10:00:00.000Z',
            createdBy: 'u1',
          },
        ],
        'tasks[0]'
      )
    ).toBeNull();
    expect(
      validateImportedTaskEvents(
        [
          {
            id: 'ev-email-bad',
            kind: 'email',
            date: '2026-04-15',
            dueDate: '2026-04-20',
            title: 'Importowany e-mail z terminem',
          },
        ],
        'tasks[0]'
      )
    ).not.toBeNull();

    // Historia nie zawiera telefonu ani adresu e-mail, ale zawiera rodzaj „E-mail”
    const hist = buildTaskEventHistoryEntry('Ala', 'PRJ-01', 'added', validEmail.value!);
    expect(hist.details).toContain('E-mail');
    expect(hist.details).not.toContain('jan.kowalski@inwestor.pl');
    expect(hist.details).not.toContain('+48 600 100 200');

    // Ikony: email -> koperta (Mail), pismo -> dokument (FileText)
    const emailIconHtml = renderToStaticMarkup(
      React.createElement(React.Fragment, null, renderTaskEventKindIcon('email'))
    );
    const letterIconHtml = renderToStaticMarkup(
      React.createElement(React.Fragment, null, renderTaskEventKindIcon('pismo'))
    );
    expect(emailIconHtml).toContain('lucide-mail');
    expect(letterIconHtml).toContain('lucide-file-text');
    expect(letterIconHtml).not.toContain('lucide-mail');
  });

  it('pokazuje sekcję Wydarzenia dla każdego typu zadania', () => {
    expect(shouldShowTaskEventsSection(null)).toBe(false);
    expect(shouldShowTaskEventsSection(undefined)).toBe(false);
    for (const type of ['rysunek', 'opis', 'obliczenia', 'uzgodnienia', 'inne'] as const) {
      expect(shouldShowTaskEventsSection({ type, events: [] }), `type=${type}`).toBe(true);
    }
  });

  it('HTTP: pozwala dodawać, edytować i usuwać wydarzenia (w tym email) w zadaniach różnych typów', async () => {
    ctx = await startTestServer();

    const setupRes = await fetch(`${ctx.baseUrl}/api/auth/setup-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Admin P183 Events',
        email: 'admin-p183-events@pracownia.pl',
        password: 'StrongPassword-2026!',
      }),
    });
    expect(setupRes.status).toBe(200);
    const cookie = extractSessionCookie(setupRes);
    const adminId = (await setupRes.json()).user.id as string;

    const projRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Projekt P183 Wydarzenia',
        ownerId: adminId,
        startDate: '2026-04-01',
        dueDate: '2026-05-30',
        durationDays: 59,
      }),
    });
    expect(projRes.status).toBe(201);
    const projectId = (await projRes.json()).project.id as string;

    for (const taskType of ['rysunek', 'opis', 'obliczenia', 'uzgodnienia'] as const) {
      const taskRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          projectId,
          title: `Zadanie ${taskType}`,
          type: taskType,
          startDate: '2026-04-05',
          dueDate: '2026-04-20',
          durationDays: 15,
        }),
      });
      expect(taskRes.status).toBe(201);
      const task = (await taskRes.json()).task;

      // E-mail z replyDays -> 400
      const badRes = await fetch(`${ctx.baseUrl}/api/tasks/${task.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          kind: 'email',
          date: '2026-04-10',
          replyDays: 5,
          title: 'Błędny e-mail',
        }),
      });
      expect(badRes.status).toBe(400);

      // Poprawny e-mail -> 201
      const addRes = await fetch(`${ctx.baseUrl}/api/tasks/${task.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          kind: 'email',
          date: '2026-04-10',
          title: `Wiadomość dla ${taskType}`,
          officer: 'Anna Nowak',
          email: 'anna@example.pl',
        }),
      });
      expect(addRes.status).toBe(201);
      const addData = await addRes.json();
      expect(addData.event.kind).toBe('email');
      expect(addData.event.dueDate).toBeUndefined();

      // Edycja -> 200
      const editRes = await fetch(`${ctx.baseUrl}/api/tasks/${task.id}/events/${addData.event.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          kind: 'email',
          date: '2026-04-11',
          title: `Wiadomość zmieniona (${taskType})`,
        }),
      });
      expect(editRes.status).toBe(200);
      expect((await editRes.json()).event.title).toBe(`Wiadomość zmieniona (${taskType})`);

      // Usunięcie -> 200
      const delRes = await fetch(`${ctx.baseUrl}/api/tasks/${task.id}/events/${addData.event.id}`, {
        method: 'DELETE',
        headers: { Cookie: cookie },
      });
      expect(delRes.status).toBe(200);
    }
  });
});
