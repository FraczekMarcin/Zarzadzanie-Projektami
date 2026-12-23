import express from 'express';
import crypto from 'crypto';
import type { Client } from '../../types/index.js';
import { hasForbiddenKeys } from '../../utils/access.js';
import { can } from '../../utils/permissions.js';
import {
  CLIENT_LIMITS,
  filterClientForUser,
  filterClientsForUser,
  findClientUsage,
  findUnusedLegacySampleClients,
  isUntouchedLegacySampleClient,
  mergeClientsInState,
  parseClientsCsv,
  syncClientCopiesInState,
  validateClientPayload,
} from '../../utils/clients.js';
import { getClientIp, SecurityContext } from '../security.js';
import { DISK_FULL_ERROR_MESSAGE, isDiskFullError, StateStore } from '../state.js';
import { SessionStore } from '../sessions.js';
import { logger } from '../logger.js';

const MAX_CSV_IMPORT_LENGTH = 2 * 1024 * 1024;

export function registerClientRoutes(
  app: express.Express,
  deps: { stateStore: StateStore; sessionStore: SessionStore; security: SecurityContext }
): void {
  const { stateStore, sessionStore, security } = deps;
  const { requireAuth } = sessionStore;
  const { securityLogger } = stateStore;
  const { directoryBulkOpLimiter } = security;

  const checkDirectoryBulkLimit = (callerId: string, res: express.Response): boolean => {
    const limitCheck = directoryBulkOpLimiter.hit(callerId);
    if (!limitCheck.allowed) {
      res.setHeader('Retry-After', limitCheck.retryAfterSeconds.toString());
      res.status(429).json({
        error: 'Przekroczono limit operacji importu i scalania zamawiających oraz kontrahentów (maks. 30 łącznie na godzinę). Spróbuj ponownie później.',
        retryAfter: limitCheck.retryAfterSeconds,
      });
      return false;
    }
    return true;
  };

  // GET /api/clients
  app.get('/api/clients', requireAuth, (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      const kindParam =
        typeof req.query.kind === 'string' && req.query.kind.trim()
          ? req.query.kind.trim()
          : '';
      if (kindParam && kindParam !== 'public' && kindParam !== 'private') {
        return res.status(400).json({ error: 'Nieprawidłowy parametr kind (dozwolone: public, private).' });
      }
      const activeOnly = req.query.activeOnly === 'true' || req.query.activeOnly === '1';
      const withCounts = req.query.withCounts === 'true' || req.query.withCounts === '1';

      let list = filterClientsForUser(appState.clients || [], caller, permConfig);
      if (kindParam) {
        list = list.filter((c) => c.kind === kindParam);
      }
      if (activeOnly) {
        list = list.filter((c) => c.isActive !== false);
      }

      if (withCounts) {
        const rawById = new Map<string, Client>();
        for (const rawClient of Array.isArray(appState.clients) ? appState.clients : []) {
          if (rawClient && typeof rawClient.id === 'string') {
            rawById.set(rawClient.id, rawClient);
          }
        }
        const enriched = list.map((c) => {
          const usage = findClientUsage(appState, c.id);
          const rawClient = rawById.get(c.id);
          return {
            ...c,
            projectsCount: usage.projectsCount,
            trashCount: usage.trashCount,
            tendersCount: usage.tendersCount,
            totalCount: usage.totalCount,
            isSample: rawClient ? isUntouchedLegacySampleClient(rawClient) : false,
          };
        });
        return res.json({ clients: enriched, total: enriched.length });
      }

      return res.json({ clients: list, total: list.length });
    } catch (err: any) {
      logger.error('[Clients] Błąd pobierania listy zamawiających:', err?.message || err);
      return res.status(500).json({ error: 'Nie udało się pobrać listy zamawiających.' });
    }
  });

  // POST /api/clients
  app.post('/api/clients', requireAuth, async (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      if (!can(caller, 'clients.edit', undefined, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do zarządzania bazą zamawiających.',
        });
      }
      if (hasForbiddenKeys(req.body)) {
        return res.status(400).json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }

      const existingClients: Client[] = Array.isArray(appState.clients) ? appState.clients : [];
      const validation = validateClientPayload(req.body || {}, {
        mode: 'create',
        existingClients,
      });
      if (!validation.ok) {
        return res.status(validation.status).json({
          error: validation.error,
          ...(validation.field ? { field: validation.field } : {}),
        });
      }

      const nowIso = new Date().toISOString();
      const newClient: Client = {
        id: `cli-${crypto.randomUUID().slice(0, 12)}`,
        name: validation.data.name!,
        ...(validation.data.shortName ? { shortName: validation.data.shortName } : {}),
        kind: validation.data.kind === 'public' ? 'public' : 'private',
        ...(validation.data.nip ? { nip: validation.data.nip } : {}),
        ...(validation.data.address ? { address: validation.data.address } : {}),
        ...(validation.data.contactPerson ? { contactPerson: validation.data.contactPerson } : {}),
        ...(validation.data.email ? { email: validation.data.email } : {}),
        ...(validation.data.phone ? { phone: validation.data.phone } : {}),
        ...(validation.data.notes ? { notes: validation.data.notes } : {}),
        isActive: validation.data.isActive !== false,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const prevClients = [...existingClients];
      const prevRev = appState.revision || 0;
      let newRev: number;
      try {
        existingClients.push(newClient);
        appState.clients = existingClients;
        newRev = stateStore.bumpStateRevision();
        await stateStore.saveStateAtomicAsync();
      } catch (saveErr) {
        appState.clients = prevClients;
        appState.revision = prevRev;
        throw saveErr;
      }

      await securityLogger
        .record('client_created', {
          userId: caller.id,
          ip: getClientIp(req),
          userAgent: (req.headers['user-agent'] || '').slice(0, 100),
          details: { clientId: newClient.id, name: newClient.name, kind: newClient.kind },
        })
        .catch(() => {});

      return res.status(201).json({
        success: true,
        client: filterClientForUser(newClient, caller, permConfig),
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Clients] Błąd tworzenia zamawiającego:', err?.message || err);
      return res.status(500).json({ error: err?.message || 'Nie udało się utworzyć zamawiającego.' });
    }
  });

  // POST /api/clients/merge
  app.post('/api/clients/merge', requireAuth, async (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      if (!can(caller, 'clients.edit', undefined, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do scalania zamawiających.',
        });
      }
      if (!checkDirectoryBulkLimit(caller.id, res)) {
        return;
      }
      if (hasForbiddenKeys(req.body)) {
        return res.status(400).json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }

      const sourceId = typeof req.body?.sourceId === 'string' ? req.body.sourceId.trim() : '';
      const targetId = typeof req.body?.targetId === 'string' ? req.body.targetId.trim() : '';

      const prevClients = structuredClone(appState.clients || []);
      const prevProjects = structuredClone(appState.projects || []);
      const prevTrash = structuredClone(appState.trash || []);
      const prevTenders = structuredClone(appState.tenders || []);
      const prevRev = appState.revision || 0;

      const mergeRes = mergeClientsInState(appState, sourceId, targetId);
      if (!mergeRes.ok) {
        return res.status(mergeRes.status).json({ error: mergeRes.error });
      }

      let newRev: number;
      try {
        newRev = stateStore.bumpStateRevision();
        await stateStore.saveStateAtomicAsync();
      } catch (saveErr) {
        appState.clients = prevClients;
        appState.projects = prevProjects;
        appState.trash = prevTrash;
        appState.tenders = prevTenders;
        appState.revision = prevRev;
        throw saveErr;
      }

      await securityLogger
        .record('client_merged', {
          userId: caller.id,
          ip: getClientIp(req),
          userAgent: (req.headers['user-agent'] || '').slice(0, 100),
          details: {
            sourceId: mergeRes.source.id,
            sourceName: mergeRes.source.name,
            targetId: mergeRes.target.id,
            targetName: mergeRes.target.name,
            projectsMoved: mergeRes.projectsMoved,
            trashMoved: mergeRes.trashMoved,
            tendersMoved: mergeRes.tendersMoved,
          },
        })
        .catch(() => {});

      return res.json({
        success: true,
        target: filterClientForUser(mergeRes.target, caller, permConfig),
        merged: {
          sourceId: mergeRes.source.id,
          sourceName: mergeRes.source.name,
          targetId: mergeRes.target.id,
          targetName: mergeRes.target.name,
          projectsMoved: mergeRes.projectsMoved,
          trashMoved: mergeRes.trashMoved,
          tendersMoved: mergeRes.tendersMoved,
        },
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Clients] Błąd scalania zamawiających:', err?.message || err);
      return res.status(500).json({ error: err?.message || 'Nie udało się scalić zamawiających.' });
    }
  });

  // POST /api/clients/import
  app.post('/api/clients/import', requireAuth, async (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      if (!can(caller, 'clients.edit', undefined, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do importu zamawiających.',
        });
      }
      if (!checkDirectoryBulkLimit(caller.id, res)) {
        return;
      }
      if (hasForbiddenKeys(req.body)) {
        return res.status(400).json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }

      const csvText = typeof req.body?.csvText === 'string' ? req.body.csvText : '';
      const dryRun = Boolean(req.body?.dryRun);
      if (!csvText.trim()) {
        return res.status(400).json({ error: 'Przekaż zawartość pliku CSV do zaimportowania.' });
      }
      if (csvText.length > MAX_CSV_IMPORT_LENGTH) {
        return res.status(400).json({ error: 'Plik CSV jest zbyt duży (maks. 2 MB).' });
      }

      const existingClients: Client[] = Array.isArray(appState.clients) ? appState.clients : [];
      const parsed = parseClientsCsv(csvText, existingClients);

      if (dryRun) {
        return res.json({
          success: true,
          dryRun: true,
          delimiter: parsed.delimiter,
          totalRows: parsed.rows.length,
          validCount: parsed.validPayloads.length,
          errorCount: parsed.errors.length,
          rows: parsed.rows,
          errors: parsed.errors,
        });
      }

      if (existingClients.length + parsed.validPayloads.length > CLIENT_LIMITS.maxClients) {
        return res.status(400).json({
          error: `Import przekracza maksymalny limit ${CLIENT_LIMITS.maxClients} zamawiających w bazie.`,
        });
      }

      const nowIso = new Date().toISOString();
      const created: Client[] = [];
      for (const payload of parsed.validPayloads) {
        created.push({
          id: `cli-${crypto.randomUUID().slice(0, 12)}`,
          name: payload.name,
          ...(payload.shortName ? { shortName: payload.shortName } : {}),
          kind: payload.kind,
          ...(payload.nip ? { nip: payload.nip } : {}),
          ...(payload.address ? { address: payload.address } : {}),
          ...(payload.contactPerson ? { contactPerson: payload.contactPerson } : {}),
          ...(payload.email ? { email: payload.email } : {}),
          ...(payload.phone ? { phone: payload.phone } : {}),
          ...(payload.notes ? { notes: payload.notes } : {}),
          isActive: true,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
      }

      let newRev = appState.revision || 0;
      if (created.length > 0) {
        const prevClients = [...existingClients];
        const prevRev = appState.revision || 0;
        try {
          existingClients.push(...created);
          appState.clients = existingClients;
          newRev = stateStore.bumpStateRevision();
          await stateStore.saveStateAtomicAsync();
        } catch (saveErr) {
          appState.clients = prevClients;
          appState.revision = prevRev;
          throw saveErr;
        }

        await securityLogger
          .record('client_created', {
            userId: caller.id,
            ip: getClientIp(req),
            userAgent: (req.headers['user-agent'] || '').slice(0, 100),
            details: {
              source: 'csv_import',
              importedCount: created.length,
              errorCount: parsed.errors.length,
            },
          })
          .catch(() => {});
      }

      return res.status(created.length > 0 ? 201 : 200).json({
        success: true,
        dryRun: false,
        importedCount: created.length,
        errorCount: parsed.errors.length,
        rows: parsed.rows,
        errors: parsed.errors,
        clients: created.map((c) => filterClientForUser(c, caller, permConfig)),
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Clients] Błąd importu CSV zamawiających:', err?.message || err);
      return res.status(500).json({ error: err?.message || 'Nie udało się zaimportować zamawiających.' });
    }
  });

  // POST /api/clients/cleanup-samples
  app.post('/api/clients/cleanup-samples', requireAuth, async (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      if (!can(caller, 'clients.edit', undefined, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do usuwania zamawiających.',
        });
      }
      if (req.body && hasForbiddenKeys(req.body)) {
        return res.status(400).json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }

      const existingClients: Client[] = Array.isArray(appState.clients) ? appState.clients : [];
      const targets = findUnusedLegacySampleClients(appState);

      if (targets.length === 0) {
        return res.json({
          success: true,
          deletedCount: 0,
          deleted: [],
          revision: appState.revision || 0,
        });
      }

      const targetIds = new Set(targets.map((t) => t.id));
      const prevClients = [...existingClients];
      const prevRev = appState.revision || 0;
      let newRev: number;
      try {
        appState.clients = existingClients.filter((c) => !c || !targetIds.has(c.id));
        newRev = stateStore.bumpStateRevision();
        await stateStore.saveStateAtomicAsync();
      } catch (saveErr) {
        appState.clients = prevClients;
        appState.revision = prevRev;
        throw saveErr;
      }

      const ip = getClientIp(req);
      const userAgent = (req.headers['user-agent'] || '').slice(0, 100);
      for (const target of targets) {
        await securityLogger
          .record('client_deleted', {
            userId: caller.id,
            ip,
            userAgent,
            details: {
              clientId: target.id,
              name: target.name,
              kind: target.kind,
              reason: 'sample_cleanup',
            },
          })
          .catch(() => {});
      }

      return res.json({
        success: true,
        deletedCount: targets.length,
        deleted: targets.map((t) => ({ id: t.id, name: t.name })),
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Clients] Błąd usuwania przykładowych zamawiających:', err?.message || err);
      return res.status(500).json({ error: err?.message || 'Nie udało się usunąć przykładowych zamawiających.' });
    }
  });

  // PATCH /api/clients/:id
  app.patch('/api/clients/:id', requireAuth, async (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      if (!can(caller, 'clients.edit', undefined, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do edycji zamawiających.',
        });
      }
      if (hasForbiddenKeys(req.body)) {
        return res.status(400).json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }

      const existingClients: Client[] = Array.isArray(appState.clients) ? appState.clients : [];
      const index = existingClients.findIndex((c) => c && c.id === req.params.id);
      if (index === -1) {
        return res.status(404).json({ error: `Zamawiający o ID "${req.params.id}" nie został znaleziony.` });
      }

      const existing = existingClients[index];
      const validation = validateClientPayload(req.body || {}, {
        mode: 'patch',
        existingClients,
        targetId: existing.id,
      });
      if (!validation.ok) {
        return res.status(validation.status).json({
          error: validation.error,
          ...(validation.field ? { field: validation.field } : {}),
        });
      }

      if (validation.data.kind === 'private' && existing.kind === 'public') {
        const usage = findClientUsage(appState, existing.id);
        if (usage.tendersCount > 0) {
          return res.status(409).json({
            error: `Nie można zmienić rodzaju na „Prywatny”, ponieważ zamawiający jest powiązany z przetargami (${usage.tendersCount}).`,
            field: 'kind',
            tendersCount: usage.tendersCount,
          });
        }
      }

      const prevClients = structuredClone(appState.clients || []);
      const prevProjects = structuredClone(appState.projects || []);
      const prevTrash = structuredClone(appState.trash || []);
      const prevTenders = structuredClone(appState.tenders || []);
      const prevRev = appState.revision || 0;

      const updated: Client = {
        ...existing,
        updatedAt: new Date().toISOString(),
      };
      for (const [k, v] of Object.entries(validation.data)) {
        if (v === undefined) {
          delete (updated as any)[k];
        } else {
          (updated as any)[k] = v;
        }
      }

      let syncStats: { projectsUpdated: number; trashUpdated: number; tendersUpdated: number };
      let newRev: number;
      try {
        existingClients[index] = updated;
        appState.clients = existingClients;
        syncStats = syncClientCopiesInState(appState, updated);
        newRev = stateStore.bumpStateRevision();
        await stateStore.saveStateAtomicAsync();
      } catch (saveErr) {
        appState.clients = prevClients;
        appState.projects = prevProjects;
        appState.trash = prevTrash;
        appState.tenders = prevTenders;
        appState.revision = prevRev;
        throw saveErr;
      }

      await securityLogger
        .record('client_updated', {
          userId: caller.id,
          ip: getClientIp(req),
          userAgent: (req.headers['user-agent'] || '').slice(0, 100),
          details: {
            clientId: updated.id,
            name: updated.name,
            kind: updated.kind,
            isActive: updated.isActive,
            syncStats,
          },
        })
        .catch(() => {});

      return res.json({
        success: true,
        client: filterClientForUser(updated, caller, permConfig),
        syncStats,
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Clients] Błąd aktualizacji zamawiającego:', err?.message || err);
      return res.status(500).json({ error: err?.message || 'Nie udało się zaktualizować zamawiającego.' });
    }
  });

  // DELETE /api/clients/:id
  app.delete('/api/clients/:id', requireAuth, async (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      if (!can(caller, 'clients.edit', undefined, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do usuwania zamawiających.',
        });
      }

      const existingClients: Client[] = Array.isArray(appState.clients) ? appState.clients : [];
      const index = existingClients.findIndex((c) => c && c.id === req.params.id);
      if (index === -1) {
        return res.status(404).json({ error: `Zamawiający o ID "${req.params.id}" nie został znaleziony.` });
      }

      const target = existingClients[index];
      const usage = findClientUsage(appState, target.id);
      if (usage.totalCount > 0) {
        const parts: string[] = [];
        if (usage.projectsCount > 0) parts.push(`projekty: ${usage.projectsCount}`);
        if (usage.trashCount > 0) parts.push(`kosz projektów: ${usage.trashCount}`);
        if (usage.tendersCount > 0) parts.push(`przetargi: ${usage.tendersCount}`);
        return res.status(409).json({
          error: `Nie można usunąć zamawiającego „${target.name}”, ponieważ jest powiązany (${parts.join(', ')}). Możesz oznaczyć go jako nieaktywnego.`,
          usage,
        });
      }

      const prevClients = [...existingClients];
      const prevRev = appState.revision || 0;
      let newRev: number;
      try {
        existingClients.splice(index, 1);
        appState.clients = existingClients;
        newRev = stateStore.bumpStateRevision();
        await stateStore.saveStateAtomicAsync();
      } catch (saveErr) {
        appState.clients = prevClients;
        appState.revision = prevRev;
        throw saveErr;
      }

      await securityLogger
        .record('client_deleted', {
          userId: caller.id,
          ip: getClientIp(req),
          userAgent: (req.headers['user-agent'] || '').slice(0, 100),
          details: { clientId: target.id, name: target.name, kind: target.kind },
        })
        .catch(() => {});

      return res.json({
        success: true,
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Clients] Błąd usuwania zamawiającego:', err?.message || err);
      return res.status(500).json({ error: err?.message || 'Nie udało się usunąć zamawiającego.' });
    }
  });
}
