import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const ROOT_DIR = path.resolve(__dirname, '..', '..');

interface ParsedComposeApp {
  rawSection: string;
  image?: string;
  hasBuild: boolean;
  environment: Record<string, string>;
  volumes: string[];
  ports: string[];
  healthcheck: Record<string, string>;
  logging: Record<string, string>;
  tmpfs: string[];
  security_opt: string[];
  cap_drop: string[];
  networks: string[];
  scalars: Record<string, string>;
  topLevelVolumes: Record<string, string>;
  topLevelNetworks: Record<string, string>;
}

function stripCommentsAndEmpty(content: string): string[] {
  return content
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed.length > 0 && !trimmed.startsWith('#');
    });
}

function extractBlock(lines: string[], startIndex: number, parentIndent: number): string[] {
  const block: string[] = [];
  for (let i = startIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    const indent = line.search(/\S/);
    if (indent <= parentIndent) break;
    block.push(line);
  }
  return block;
}

function parseMappingBlock(block: string[], baseIndent: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < block.length; i++) {
    const line = block[i];
    const indent = line.search(/\S/);
    if (indent !== baseIndent) continue;
    const trimmed = line.trim();
    const sep = trimmed.indexOf(':');
    if (sep === -1) continue;
    const key = trimmed.slice(0, sep).trim();
    const val = trimmed.slice(sep + 1).trim();
    if (val) {
      out[key] = val.replace(/^['"]|['"]$/g, '');
    } else {
      const nested = extractBlock(block, i, indent);
      out[key] = nested.map((n) => n.trim()).join('\n');
    }
  }
  return out;
}

function parseListBlock(block: string[]): string[] {
  return block
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '))
    .map((line) => line.slice(2).trim().replace(/^['"]|['"]$/g, ''));
}

function parseComposeApp(fileName: string): ParsedComposeApp {
  const content = fs.readFileSync(path.join(ROOT_DIR, fileName), 'utf-8');
  const lines = stripCommentsAndEmpty(content);

  const servicesIdx = lines.findIndex((l) => l.trim() === 'services:');
  expect(servicesIdx, `${fileName} musi zawierać sekcję services:`).toBeGreaterThanOrEqual(0);
  const servicesBlock = extractBlock(lines, servicesIdx, 0);

  const appIdx = servicesBlock.findIndex((l) => /^  app:\s*$/.test(l));
  expect(appIdx, `${fileName} musi zawierać usługę app:`).toBeGreaterThanOrEqual(0);
  const appBlock = extractBlock(servicesBlock, appIdx, 2);

  const result: ParsedComposeApp = {
    rawSection: appBlock.join('\n'),
    hasBuild: false,
    environment: {},
    volumes: [],
    ports: [],
    healthcheck: {},
    logging: {},
    tmpfs: [],
    security_opt: [],
    cap_drop: [],
    networks: [],
    scalars: {},
    topLevelVolumes: {},
    topLevelNetworks: {},
  };

  for (let i = 0; i < appBlock.length; i++) {
    const line = appBlock[i];
    const indent = line.search(/\S/);
    if (indent !== 4) continue;
    const trimmed = line.trim();
    const sep = trimmed.indexOf(':');
    if (sep === -1) continue;
    const key = trimmed.slice(0, sep).trim();
    const val = trimmed.slice(sep + 1).trim();
    const nested = val ? [] : extractBlock(appBlock, i, 4);

    if (key === 'image') {
      result.image = val.replace(/^['"]|['"]$/g, '');
    } else if (key === 'build') {
      result.hasBuild = true;
    } else if (key === 'environment') {
      result.environment = parseMappingBlock(nested, 6);
    } else if (key === 'volumes') {
      result.volumes = parseListBlock(nested);
    } else if (key === 'ports') {
      result.ports = parseListBlock(nested);
    } else if (key === 'healthcheck') {
      result.healthcheck = parseMappingBlock(nested, 6);
    } else if (key === 'logging') {
      result.logging = parseMappingBlock(nested, 6);
    } else if (key === 'tmpfs') {
      result.tmpfs = parseListBlock(nested);
    } else if (key === 'security_opt') {
      result.security_opt = parseListBlock(nested);
    } else if (key === 'cap_drop') {
      result.cap_drop = parseListBlock(nested);
    } else if (key === 'networks') {
      result.networks = parseListBlock(nested);
    } else {
      result.scalars[key] = val.replace(/^['"]|['"]$/g, '');
    }
  }

  const topVolIdx = lines.findIndex((l) => l.trim() === 'volumes:');
  if (topVolIdx >= 0) {
    result.topLevelVolumes = parseMappingBlock(extractBlock(lines, topVolIdx, 0), 2);
  }
  const topNetIdx = lines.findIndex((l) => l.trim() === 'networks:');
  if (topNetIdx >= 0) {
    result.topLevelNetworks = parseMappingBlock(extractBlock(lines, topNetIdx, 0), 2);
  }

  return result;
}

describe('P190: Zgodność docker-compose.nas.yml z docker-compose.yml i workflow nas-release.yml', () => {
  it('docker-compose.nas.yml używa gotowego obrazu GHCR z APP_IMAGE_TAG (domyślnie latest-nas) zamiast build', () => {
    const standard = parseComposeApp('docker-compose.yml');
    const nas = parseComposeApp('docker-compose.nas.yml');

    expect(standard.hasBuild).toBe(true);
    expect(nas.hasBuild).toBe(false);
    expect(nas.image).toBe(
      'ghcr.io/fraczekmarcin/zarzadzanie-projektami:${APP_IMAGE_TAG:-latest-nas}'
    );
  });

  it('docker-compose.nas.yml zachowuje identyczne zmienne środowiskowe, wolumeny, porty, healthcheck, limity i zabezpieczenia', () => {
    const standard = parseComposeApp('docker-compose.yml');
    const nas = parseComposeApp('docker-compose.nas.yml');

    expect(nas.environment).toEqual(standard.environment);
    expect(nas.volumes).toEqual(standard.volumes);
    expect(nas.ports).toEqual(standard.ports);
    expect(nas.healthcheck).toEqual(standard.healthcheck);
    expect(nas.logging).toEqual(standard.logging);
    expect(nas.tmpfs).toEqual(standard.tmpfs);
    expect(nas.security_opt).toEqual(standard.security_opt);
    expect(nas.cap_drop).toEqual(standard.cap_drop);
    expect(nas.networks).toEqual(standard.networks);
    expect(nas.scalars).toEqual(standard.scalars);
    expect(nas.topLevelVolumes).toEqual(standard.topLevelVolumes);
    expect(nas.topLevelNetworks).toEqual(standard.topLevelNetworks);

    // Upewnij się, że kluczowe zabezpieczenia, limity i wolumeny faktycznie istnieją
    expect(Object.keys(nas.environment).sort()).toEqual([
      'APP_SECRET',
      'BACKUP_DIR',
      'DATA_DIR',
      'NODE_ENV',
      'PORT',
    ]);
    expect(nas.volumes).toHaveLength(3);
    expect(nas.scalars.read_only).toBe('true');
    expect(nas.scalars.mem_limit).toBe('512m');
    expect(nas.scalars.pids_limit).toBe('200');
    expect(nas.cap_drop).toEqual(['ALL']);
    expect(nas.security_opt).toEqual(['no-new-privileges:true']);
  });

  it('.github/workflows/nas-release.yml spełnia wymagania bezpieczeństwa, tagów i kolejności zadań', () => {
    const workflow = fs.readFileSync(
      path.join(ROOT_DIR, '.github', 'workflows', 'nas-release.yml'),
      'utf-8'
    );

    // Wyzwalacze: tag v* i workflow_dispatch
    expect(workflow).toMatch(/tags:\s*\n\s*-\s*'v\*'/);
    expect(workflow).toMatch(/^\s{2}workflow_dispatch:/m);

    // Minimalne uprawnienia globalne (bez contents: write na poziomie workflow)
    const topPermissionsMatch = workflow.match(/^permissions:\s*\n((?:\s{2}.+\n)+)/m);
    expect(topPermissionsMatch).not.toBeNull();
    expect(topPermissionsMatch![1]).toContain('contents: read');
    expect(topPermissionsMatch![1]).not.toContain('write');

    // Nazwa obrazu małymi literami + obie architektury + tagi -nas
    expect(workflow).toContain('ghcr.io/fraczekmarcin/zarzadzanie-projektami');
    expect(workflow).toContain('platforms: linux/amd64,linux/arm64');
    expect(workflow).toContain('-nas');
    expect(workflow).toContain(':latest-nas');

    // Sprawdzanie zgodności tagu z plikiem VERSION
    expect(workflow).toContain('VERSION');
    expect(workflow).toContain('EXPECTED_TAG="v${SEMVER}"');

    // Publikacja zależy od verify (nie od e2e) i ma packages: write
    const publishBlock = workflow.match(/^  publish:\n([\s\S]*?)(?=^  release:)/m);
    expect(publishBlock).not.toBeNull();
    expect(publishBlock![1]).toContain('needs: verify');
    expect(publishBlock![1]).not.toContain('e2e');
    expect(publishBlock![1]).toContain('packages: write');
    expect(publishBlock![1]).not.toContain('contents: write');

    // Release ma contents: write, uruchamia się tylko dla tagu i dołącza archiwum NAS.zip
    const releaseBlock = workflow.match(/^  release:\n([\s\S]*)$/m);
    expect(releaseBlock).not.toBeNull();
    expect(releaseBlock![1]).toContain("if: startsWith(github.ref, 'refs/tags/v')");
    expect(releaseBlock![1]).toContain('contents: write');
    expect(releaseBlock![1]).toContain('zarzadzanie-projektami-${SEMVER}-NAS.zip');
  });
});
