import crypto from 'node:crypto';
import zlib from 'node:zlib';

export interface StateResponseCacheEntry {
  key: string;
  json: string;
  rawBuffer: Buffer;
  gzipBuffer: Buffer | null;
  byteSize: number;
}

export interface StateResponseCacheOptions {
  maxEntries?: number;
  maxTotalBytes?: number;
  gzipThresholdBytes?: number;
}

export const DEFAULT_STATE_CACHE_MAX_ENTRIES = 32;
export const DEFAULT_STATE_CACHE_MAX_TOTAL_BYTES = 25 * 1024 * 1024;
export const DEFAULT_STATE_CACHE_GZIP_THRESHOLD_BYTES = 1024;

function hashCanonical(value: unknown): string {
  try {
    return crypto.createHash('sha256').update(JSON.stringify(value) ?? 'undefined').digest('hex').slice(0, 16);
  } catch {
    return '';
  }
}

export function buildStateCacheKey(params: {
  caller: any;
  revision: number;
  sanitizedUsers: unknown[];
  permissionConfig: unknown;
  progressWeighting: unknown;
  appTimezone: string;
}): string | null {
  const { caller, revision, sanitizedUsers, permissionConfig, progressWeighting, appTimezone } = params;
  if (!caller || typeof caller.id !== 'string' || !caller.id.trim()) {
    return null;
  }

  const callerFingerprint = hashCanonical({
    id: caller.id,
    role: caller.role ?? null,
    isApproved: caller.isApproved ?? null,
    groupIds: Array.isArray(caller.groupIds) ? caller.groupIds : null,
    companyIds: Array.isArray(caller.companyIds) ? caller.companyIds : null,
    permissionGrants: Array.isArray(caller.permissionGrants) ? caller.permissionGrants : null,
    permissionDenials: Array.isArray(caller.permissionDenials) ? caller.permissionDenials : null,
    effectivePermissions: Array.isArray(caller.effectivePermissions) ? caller.effectivePermissions : null,
  });
  const usersFingerprint = hashCanonical(sanitizedUsers);
  const permConfigFingerprint = hashCanonical(permissionConfig ?? null);
  const settingsFingerprint = hashCanonical({ progressWeighting: progressWeighting ?? null, appTimezone });

  if (!callerFingerprint || !usersFingerprint || !permConfigFingerprint || !settingsFingerprint) {
    return null;
  }

  return `${caller.id}|r:${revision}|c:${callerFingerprint}|u:${usersFingerprint}|p:${permConfigFingerprint}|s:${settingsFingerprint}`;
}

export class StateResponseCache {
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly gzipThresholdBytes: number;
  private readonly entries = new Map<string, StateResponseCacheEntry>();
  private totalBytes = 0;

  constructor(options: StateResponseCacheOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_STATE_CACHE_MAX_ENTRIES);
    this.maxTotalBytes = Math.max(1024, options.maxTotalBytes ?? DEFAULT_STATE_CACHE_MAX_TOTAL_BYTES);
    this.gzipThresholdBytes = Math.max(0, options.gzipThresholdBytes ?? DEFAULT_STATE_CACHE_GZIP_THRESHOLD_BYTES);
  }

  get(key: string): StateResponseCacheEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    // Odśwież pozycję LRU
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(key: string, json: string): StateResponseCacheEntry | null {
    const rawBuffer = Buffer.from(json, 'utf-8');
    if (rawBuffer.length > this.maxTotalBytes) {
      return null;
    }

    const existing = this.entries.get(key);
    if (existing) {
      this.totalBytes -= existing.byteSize;
      this.entries.delete(key);
    }

    const entry: StateResponseCacheEntry = {
      key,
      json,
      rawBuffer,
      gzipBuffer: null,
      byteSize: rawBuffer.length,
    };

    this.entries.set(key, entry);
    this.totalBytes += entry.byteSize;
    this.evictIfNeeded();
    return entry;
  }

  ensureGzip(entry: StateResponseCacheEntry): Buffer | null {
    if (entry.rawBuffer.length < this.gzipThresholdBytes) {
      return null;
    }
    if (entry.gzipBuffer) {
      return entry.gzipBuffer;
    }
    const gzipBuffer = zlib.gzipSync(entry.rawBuffer);
    if (this.entries.get(entry.key) === entry) {
      const nextByteSize = entry.rawBuffer.length + gzipBuffer.length;
      if (nextByteSize <= this.maxTotalBytes) {
        this.totalBytes += gzipBuffer.length;
        entry.gzipBuffer = gzipBuffer;
        entry.byteSize = nextByteSize;
        this.evictIfNeeded();
        return gzipBuffer;
      }
      return gzipBuffer;
    }
    return gzipBuffer;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  getStats(): { size: number; totalBytes: number } {
    return { size: this.entries.size, totalBytes: this.totalBytes };
  }

  private evictIfNeeded(): void {
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxTotalBytes) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) {
        this.totalBytes -= oldest.byteSize;
      }
    }
  }
}
