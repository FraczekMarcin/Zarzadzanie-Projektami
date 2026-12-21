import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT_DIR = process.cwd();
const FORBIDDEN_PATTERN = /open[\s_-]*project[\s_-]*hub/i;
const SELF_FILE = path.join('src', '__tests__', 'p136BrandName.test.ts');

function collectFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

describe('P136: nazwa aplikacji „Zarządzanie projektami” (brak „OpenProject Hub”)', () => {
  it('metadata.json ma nazwę „Zarządzanie projektami”', () => {
    const metadataRaw = fs.readFileSync(path.join(ROOT_DIR, 'metadata.json'), 'utf8');
    const metadata = JSON.parse(metadataRaw) as { name?: string };
    expect(metadata.name).toBe('Zarządzanie projektami');
  });

  it('nie zawiera „OpenProject Hub” w src/, metadata.json, index.html, README.md ani manifest.webmanifest', () => {
    const targets = [
      path.join(ROOT_DIR, 'metadata.json'),
      path.join(ROOT_DIR, 'index.html'),
      path.join(ROOT_DIR, 'README.md'),
      path.join(ROOT_DIR, 'public', 'manifest.webmanifest'),
      ...collectFiles(path.join(ROOT_DIR, 'src')),
    ];

    const hits: string[] = [];
    for (const filePath of targets) {
      const rel = path.relative(ROOT_DIR, filePath);
      if (rel === SELF_FILE) continue;
      if (!/\.(?:ts|tsx|js|jsx|mjs|cjs|json|html|md|css|webmanifest|svg)$/i.test(filePath)) {
        continue;
      }
      const content = fs.readFileSync(filePath, 'utf8');
      if (FORBIDDEN_PATTERN.test(content)) {
        hits.push(rel);
      }
    }

    expect(hits).toEqual([]);
  });
});
