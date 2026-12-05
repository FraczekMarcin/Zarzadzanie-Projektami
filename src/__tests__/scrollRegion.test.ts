import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Test statyczny dostępności przewijalnych kontenerów (reguła WCAG / axe `scrollable-region-focusable`).
 *
 * Każdy element JSX z klasą `overflow-auto`, `overflow-x-auto`, `overflow-y-auto`
 * (lub `overflow-*scroll*`) powinien być:
 *  - renderowany przez komponent `<ScrollRegion label="...">` z niepustym opisem po polsku, LUB
 *  - posiadać jawny atrybut `tabIndex` (np. `tabIndex={0}`), LUB
 *  - należeć do krótkiej, jawnie uzasadnionej listy wyjątków poniżej.
 */

const SRC_ROOT = path.resolve(process.cwd(), 'src');
const SCROLL_REGION_FILE = path.join(SRC_ROOT, 'components', 'ScrollRegion.tsx');

const OVERFLOW_SCROLL_RE = /\boverflow(?:-[xy])?-(?:auto|scroll)\b/;

interface FileException {
  /** Ścieżka względna od `src/` (np. `components/CalendarView.tsx`). */
  file: string;
  /** Nazwa znacznika JSX. */
  tag: string;
  /** Fragment `className` jednoznacznie identyfikujący element. */
  classFragment: string;
  /** Krótkie uzasadnienie wyjątku. */
  reason: string;
}

/**
 * Uzasadnione wyjątki na poziomie semantycznej roli lub znacznika:
 * - `role="tablist"`: paski zakładek wymagają roli `tablist` wg wzorca ARIA i zawsze zawierają focusowalne przyciski `role="tab"`.
 * - `role="listbox"`: listy podpowiedzi comboboxów obsługiwane klawiaturą z pola input przez `aria-activedescendant`.
 * - `<form>`: przewijalne formularze w oknach modalnych zachowują semantykę formularza i zawsze zawierają focusowalne pola oraz przyciski.
 */
const ALLOWED_SEMANTIC_ROLES = new Set(['tablist', 'listbox']);

/**
 * Jawna lista pojedynczych wyjątków wraz z uzasadnieniem.
 * Każdy wpis jest dodatkowo weryfikowany pod kątem aktualności (brak martwych wyjątków).
 */
const EXPLICIT_EXCEPTIONS: FileException[] = [
  {
    file: 'components/ProjectDetailModal.tsx',
    tag: 'div',
    classFragment: 'fixed inset-0 z-50',
    reason: 'Pełnoekranowe tło (backdrop) modalu otaczające role="dialog" z pułapką fokusu.',
  },
  {
    file: 'components/CalendarView.tsx',
    tag: 'div',
    classFragment: 'max-h-[85px]',
    reason:
      'Komórka dnia powtarzana 35–42 razy w siatce miesiąca (unikamy nadmiarowych landmarków); przepełnienie występuje wyłącznie przy zadaniach z role="button" i tabIndex={0}.',
  },
];

interface ScannedTag {
  file: string;
  line: number;
  tag: string;
  className: string;
  hasTabIndex: boolean;
  role: string | null;
  labelAttr: string | null;
}

function collectTsxFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules' || entry.name === 'dist') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsxFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.tsx')) {
      results.push(full);
    }
  }
  return results.sort();
}

function countLinesUpTo(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

/**
 * Pomija literał łańcuchowy / szablonowy zaczynający się od `start` i zwraca indeks po znaku zamykającym.
 */
function skipStringOrTemplate(source: string, start: number): number {
  const quote = source[start];
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (quote === '`' && ch === '$' && source[i + 1] === '{') {
      i = skipBraced(source, i + 1);
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    i++;
  }
  return source.length;
}

/**
 * Pomija zrównoważony blok `{ ... }` zaczynający się od `start` (indeks `{`).
 */
function skipBraced(source: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      i = nl === -1 ? source.length : nl + 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipStringOrTemplate(source, i);
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return source.length;
}

/**
 * Wydobywa z pliku TSX otwierające znaczniki JSX zawierające klasę `overflow-*auto*` lub `overflow-*scroll*`.
 */
function scanScrollableJsxTags(relFile: string, source: string): ScannedTag[] {
  const results: ScannedTag[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i];

    // Komentarze JS/TS
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      i = nl === -1 ? len : nl + 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipStringOrTemplate(source, i);
      continue;
    }

    if (ch === '<' && source[i + 1] && /[A-Za-z]/.test(source[i + 1])) {
      // Odrzuć generyki TypeScript (np. useState<Foo>, Array<Bar>, forwardRef<HTMLDivElement>)
      let prevIdx = i - 1;
      while (prevIdx >= 0 && (source[prevIdx] === ' ' || source[prevIdx] === '\t')) prevIdx--;
      const prevCh = prevIdx >= 0 ? source[prevIdx] : undefined;
      if (isIdentChar(prevCh) || prevCh === ')' || prevCh === ']') {
        i++;
        continue;
      }

      const tagStart = i;
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_.-]/.test(source[j])) j++;
      const tagName = source.slice(i + 1, j);

      // Po nazwie znacznika JSX z atrybutami musi być biały znak
      if (j >= len || !/\s/.test(source[j])) {
        i = j;
        continue;
      }

      // Skanuj atrybuty do zamykającego `>` lub `/>`
      let k = j;
      let className = '';
      let hasTabIndex = false;
      let role: string | null = null;
      let labelAttr: string | null = null;
      let validTag = false;

      while (k < len) {
        while (k < len && /\s/.test(source[k])) k++;
        if (k >= len) break;

        if (source[k] === '/' && source[k + 1] === '>') {
          validTag = true;
          k += 2;
          break;
        }
        if (source[k] === '>') {
          validTag = true;
          k += 1;
          break;
        }
        // Spread props: {...props}
        if (source[k] === '{') {
          k = skipBraced(source, k);
          continue;
        }
        // Nazwa atrybutu
        if (!/[A-Za-z_]/.test(source[k])) {
          break;
        }
        const attrStart = k;
        while (k < len && /[A-Za-z0-9_:-]/.test(source[k])) k++;
        const attrName = source.slice(attrStart, k);
        while (k < len && /\s/.test(source[k])) k++;

        let attrValue: string | null = '';
        if (source[k] === '=') {
          k++;
          while (k < len && /\s/.test(source[k])) k++;
          if (source[k] === '"' || source[k] === "'") {
            const endStr = skipStringOrTemplate(source, k);
            attrValue = source.slice(k + 1, endStr - 1);
            k = endStr;
          } else if (source[k] === '{') {
            const endBrace = skipBraced(source, k);
            attrValue = source.slice(k + 1, endBrace - 1).trim();
            k = endBrace;
          } else {
            break;
          }
        }

        if (attrName === 'className' && attrValue) {
          className = attrValue;
        } else if (attrName === 'tabIndex') {
          hasTabIndex = true;
        } else if (attrName === 'role' && attrValue !== null) {
          role = attrValue.replace(/^['"]|['"]$/g, '');
        } else if (attrName === 'label' && attrValue !== null) {
          labelAttr = attrValue;
        }
      }

      if (validTag && OVERFLOW_SCROLL_RE.test(className)) {
        results.push({
          file: relFile,
          line: countLinesUpTo(source, tagStart),
          tag: tagName,
          className,
          hasTabIndex,
          role,
          labelAttr,
        });
        i = k;
        continue;
      }
    }

    i++;
  }

  return results;
}

describe('Dostępność przewijalnych obszarów (ScrollRegion / scrollable-region-focusable)', () => {
  it('komponent ScrollRegion definiuje tabIndex={0}, role="region", aria-label i widoczny focus-visible', () => {
    const content = fs.readFileSync(SCROLL_REGION_FILE, 'utf8');
    expect(content).toContain('tabIndex={0}');
    expect(content).toContain('role="region"');
    expect(content).toContain('aria-label={label}');
    expect(content).toMatch(/focus-visible:ring/);
  });

  it('każdy przewijalny kontener w src/ używa ScrollRegion, ma tabIndex lub jest uzasadnionym wyjątkiem', () => {
    const files = collectTsxFiles(SRC_ROOT).filter((f) => f !== SCROLL_REGION_FILE);
    const violations: string[] = [];
    const matchedExceptions = new Set<number>();

    for (const fullPath of files) {
      const relFile = path.relative(SRC_ROOT, fullPath).replace(/\\/g, '/');
      const source = fs.readFileSync(fullPath, 'utf8');
      if (!OVERFLOW_SCROLL_RE.test(source)) continue;

      const tags = scanScrollableJsxTags(relFile, source);
      for (const t of tags) {
        if (t.tag === 'ScrollRegion') {
          if (!t.labelAttr || t.labelAttr.trim().length === 0) {
            violations.push(`${t.file}:${t.line} — <ScrollRegion> bez niepustego atrybutu label`);
          }
          continue;
        }

        if (t.hasTabIndex) continue;
        if (t.tag === 'form') continue;
        if (t.role && ALLOWED_SEMANTIC_ROLES.has(t.role)) continue;

        const exIdx = EXPLICIT_EXCEPTIONS.findIndex(
          (ex) =>
            ex.file === t.file &&
            ex.tag === t.tag &&
            t.className.includes(ex.classFragment)
        );
        if (exIdx !== -1) {
          matchedExceptions.add(exIdx);
          continue;
        }

        const preview = t.className.replace(/\s+/g, ' ').slice(0, 100);
        violations.push(
          `${t.file}:${t.line} — <${t.tag} className="${preview}"> bez ScrollRegion ani tabIndex`
        );
      }
    }

    expect(
      violations,
      `Znaleziono przewijalne kontenery bez dostępu z klawiatury:\n${violations.join('\n')}`
    ).toEqual([]);

    // Upewnij się, że lista wyjątków nie zawiera nieaktualnych wpisów
    const stale = EXPLICIT_EXCEPTIONS.filter((_, idx) => !matchedExceptions.has(idx)).map(
      (ex) => `${ex.file} (<${ex.tag}> zawierający "${ex.classFragment}")`
    );
    expect(
      stale,
      `Nieaktualne wyjątki na liście EXPLICIT_EXCEPTIONS (usuń lub zaktualizuj):\n${stale.join('\n')}`
    ).toEqual([]);
  });
});
