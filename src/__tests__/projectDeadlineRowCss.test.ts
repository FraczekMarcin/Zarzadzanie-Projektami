import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const INDEX_CSS_PATH = path.resolve(process.cwd(), 'src/index.css');

function extractBlock(css: string, headerPattern: RegExp): string {
  const match = headerPattern.exec(css);
  if (!match) {
    throw new Error(`Nie znaleziono bloku CSS dla wzorca: ${headerPattern}`);
  }
  let idx = match.index + match[0].length;
  let depth = 1;
  while (idx < css.length && depth > 0) {
    if (css[idx] === '{') depth += 1;
    else if (css[idx] === '}') depth -= 1;
    idx += 1;
  }
  return css.slice(match.index, idx);
}

describe('P109: Ciągła czerwona ramka wyróżnionego wiersza w src/index.css', () => {
  const css = fs.readFileSync(INDEX_CSS_PATH, 'utf-8');

  it('bloki @keyframes projectDeadlineBlink i projectDeadlineBlinkDark animują wyłącznie tło (bez box-shadow ani border)', () => {
    const lightKeyframes = extractBlock(css, /@keyframes\s+projectDeadlineBlink\s*\{/);
    const darkKeyframes = extractBlock(css, /@keyframes\s+projectDeadlineBlinkDark\s*\{/);

    expect(lightKeyframes).toContain('background-color');
    expect(lightKeyframes).not.toMatch(/box-shadow/i);
    expect(lightKeyframes).not.toMatch(/\bborder\b/i);

    expect(darkKeyframes).toContain('background-color');
    expect(darkKeyframes).not.toMatch(/box-shadow/i);
    expect(darkKeyframes).not.toMatch(/\bborder\b/i);
  });

  it('animacja tła jest przypisana do tr (.animate-project-deadline-row), a nie do > td, z cyklem 1.4s', () => {
    const lightRowBlock = extractBlock(css, /\.animate-project-deadline-row\s*\{/);
    const darkRowBlock = extractBlock(css, /html\.dark\s+\.animate-project-deadline-row\s*\{/);
    const lightTdBlock = extractBlock(css, /\.animate-project-deadline-row\s*>\s*td\s*\{/);
    const darkTdBlock = extractBlock(css, /html\.dark\s+\.animate-project-deadline-row\s*>\s*td\s*\{/);

    expect(lightRowBlock).toContain('projectDeadlineBlink 1.4s');
    expect(darkRowBlock).toContain('projectDeadlineBlinkDark 1.4s');
    expect(lightTdBlock).not.toMatch(/animation\s*:/i);
    expect(darkTdBlock).not.toMatch(/animation\s*:/i);
  });

  it('statyczna ramka wiersza migającego i statycznego rysuje krawędzie poziome na td, lewą na td:first-child oraz prawą na td:last-child w obu motywach', () => {
    const variants: Array<{
      label: string;
      prefix: string;
      color: string;
    }> = [
      { label: 'migający jasny', prefix: '\\.animate-project-deadline-row', color: '#dc2626' },
      { label: 'migający ciemny', prefix: 'html\\.dark\\s+\\.animate-project-deadline-row', color: '#f87171' },
      { label: 'statyczny jasny', prefix: '\\.project-deadline-static-row', color: '#dc2626' },
      { label: 'statyczny ciemny', prefix: 'html\\.dark\\s+\\.project-deadline-static-row', color: '#f87171' },
    ];

    for (const { label, prefix, color } of variants) {
      const tdBlock = extractBlock(css, new RegExp(`${prefix}\\s*>\\s*td\\s*\\{`));
      const firstBlock = extractBlock(css, new RegExp(`${prefix}\\s*>\\s*td:first-child\\s*\\{`));
      const lastBlock = extractBlock(css, new RegExp(`${prefix}\\s*>\\s*td:last-child\\s*\\{`));

      expect(tdBlock, `${label} > td`).toContain(`inset 0 2px 0 ${color}`);
      expect(tdBlock, `${label} > td`).toContain(`inset 0 -2px 0 ${color}`);
      expect(tdBlock, `${label} > td bez krawędzi pionowych`).not.toMatch(/inset\s+-?2px\s+0/);

      expect(firstBlock, `${label} > td:first-child lewa`).toContain(`inset 2px 0 0 ${color}`);
      expect(firstBlock, `${label} > td:first-child poziome`).toContain(`inset 0 2px 0 ${color}`);
      expect(firstBlock, `${label} > td:first-child poziome`).toContain(`inset 0 -2px 0 ${color}`);
      expect(firstBlock, `${label} > td:first-child bez prawej`).not.toContain('-2px 0 0');

      expect(lastBlock, `${label} > td:last-child prawa`).toContain(`inset -2px 0 0 ${color}`);
      expect(lastBlock, `${label} > td:last-child poziome`).toContain(`inset 0 2px 0 ${color}`);
      expect(lastBlock, `${label} > td:last-child poziome`).toContain(`inset 0 -2px 0 ${color}`);
      expect(lastBlock, `${label} > td:last-child bez lewej`).not.toMatch(/inset\s+2px\s+0\s+0/);
    }
  });
});
