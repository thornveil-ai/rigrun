// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { normalizeMathNotation } from '../pipeline';

afterEach(() => {
  cleanup();
});

/** Extract rendered text outside `.katex` nodes to verify prose is never swallowed or corrupted. */
function proseOutsideKatex(container: HTMLElement): string {
  const clone = container.cloneNode(true) as HTMLElement;
  clone.querySelectorAll('.katex').forEach((el) => el.remove());
  return clone.textContent ?? '';
}

/** Extract the TeX source of each rendered `.katex` span from its MathML `<annotation>`. */
function renderedMathSources(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('.katex annotation')).map(
    (el) => el.textContent?.trim() ?? '',
  );
}

describe('BB1: inline math starting with a digit and plain-text KaTeX fallback', () => {
  it('renders $1 < e < \\phi(n)$ and $\\gcd(e, \\phi(n)) = 1$ as separate KaTeX spans without swallowing prose', () => {
    const md = 'Choose an integer $e$ such that $1 < e < \\phi(n)$ and $\\gcd(e, \\phi(n)) = 1$.';
    const { container } = render(<MarkdownRenderer content={md} />);

    expect(renderedMathSources(container)).toEqual([
      'e',
      '1 < e < \\phi(n)',
      '\\gcd(e, \\phi(n)) = 1',
    ]);
    expect(container.querySelector('.katex-error')).toBeNull();
    const prose = proseOutsideKatex(container);
    expect(prose).toContain('and');
    expect(prose).not.toContain('$');
    expect(prose).not.toContain('\\phi');
    expect(prose).not.toContain('\\gcd');
  });

  it('renders $3d \\equiv 1 \\pmod{20}$ and trailing digit-led math spans cleanly', () => {
    const md =
      'Step 5: Find $d$ such that $3d \\equiv 1 \\pmod{20}$. Here, $d = 7$ (since $3 \\times 7 = 21$, and $21 \\pmod{20} = 1$).';
    const { container } = render(<MarkdownRenderer content={md} />);

    expect(renderedMathSources(container)).toEqual([
      'd',
      '3d \\equiv 1 \\pmod{20}',
      'd = 7',
      '3 \\times 7 = 21',
      '21 \\pmod{20} = 1',
    ]);
    expect(container.querySelector('.katex-error')).toBeNull();
    const prose = proseOutsideKatex(container);
    expect(prose).toContain('Here,');
    expect(prose).not.toContain('$');
    expect(prose).not.toContain('\\equiv');
    expect(container.innerHTML).not.toMatch(/#cc0000|rgb\(204,\s*0,\s*0\)/i);
  });

  it('renders $31 \\equiv -2 \\pmod{33}$ without breaking surrounding prose', () => {
    const md = 'Note that $31 \\equiv -2 \\pmod{33}$, so $(-2)^7 = -128$. The original message is 4.';
    const { container } = render(<MarkdownRenderer content={md} />);

    expect(renderedMathSources(container)).toEqual([
      '31 \\equiv -2 \\pmod{33}',
      '(-2)^7 = -128',
    ]);
    expect(container.querySelector('.katex-error')).toBeNull();
    const prose = proseOutsideKatex(container);
    expect(prose).toContain('The original message is 4.');
    expect(prose).not.toContain('$');
    expect(prose).not.toContain('\\equiv');
    expect(container.innerHTML).not.toMatch(/#cc0000|rgb\(204,\s*0,\s*0\)/i);
  });

  it('keeps real currency sentence "$5 and $10" as ordinary text', () => {
    const md = 'Tickets cost $5 and $10, or $1.10 each at the door.';
    expect(normalizeMathNotation(md)).toBe('Tickets cost \\$5 and \\$10, or \\$1.10 each at the door.');

    const { container } = render(<MarkdownRenderer content={md} />);
    expect(container.querySelectorAll('.katex').length).toBe(0);
    expect(container.textContent).toContain('Tickets cost $5 and $10, or $1.10 each at the door.');
  });

  it('keeps currency comparisons and ranges like "$5 < $10" and "$500-$1,000" as ordinary text', () => {
    const md = 'Compare $5 < $10 or hardware budgets of $500-$1,000 vs $20/month cloud plans.';
    const { container } = render(<MarkdownRenderer content={md} />);

    expect(container.querySelectorAll('.katex').length).toBe(0);
    expect(container.textContent).toContain('$5 < $10');
    expect(container.textContent).toContain('$500-$1,000');
    expect(container.textContent).toContain('$20/month');
  });

  it('never renders KaTeX red error colour on malformed LaTeX, falling back to plain source', () => {
    const md = 'Malformed syntax: $\\frac{1}{$ and unknown macro: $\\notarealcommand{x}$.';
    const { container } = render(<MarkdownRenderer content={md} />);

    expect(container.querySelector('.katex-error')).toBeNull();
    expect(container.innerHTML).not.toMatch(/#cc0000|rgb\(204,\s*0,\s*0\)/i);
    expect(container.textContent).toContain('\\frac{1}{');
    expect(container.textContent).toContain('\\notarealcommand');
  });

  it('leaves fenced and inline code spans containing dollar signs untouched', () => {
    const md = 'Run `echo $100` or:\n```bash\necho $1 $3d\n```';
    expect(normalizeMathNotation(md)).toBe(md);
  });
});

const BSL = String.fromCharCode(92);

describe('inline math versus currency table', () => {
  const mathCases: Array<[string, string[]]> = [
    ['Solve BS(3xBS) for x', ['3x']],
    ['Take BS(5BS) apples', ['5']],
    ['BS[2x = 4BS]', ['2x = 4']],
    ['It is $5$ here', ['5']],
    ['It is $4$ here', ['4']],
    ['Then $2x$ follows', ['2x']],
    ['Then $3x+4$ follows', ['3x+4']],
    ['Then $1+2$ follows', ['1+2']],
    ['That is $2^{10}$ bytes', ['2^{10}']],
    [
      'Pick $1 < e < BSphi(n)$ and $BSgcd(e, BSphi(n)) = 1$',
      ['1 < e < BSphi(n)', 'BSgcd(e, BSphi(n)) = 1'],
    ],
    ['Find $3d BSequiv 1 BSpmod{20}$', ['3d BSequiv 1 BSpmod{20}']],
    ['Note $31 BSequiv -2 BSpmod{33}$', ['31 BSequiv -2 BSpmod{33}']],
    ['The original message $4$ is recovered.', ['4']],
  ].map(([md, src]) => [
    (md as string).replace(/BS/g, BSL),
    (src as string[]).map((x) => x.replace(/BS/g, BSL)),
  ]);
  it.each(mathCases)('renders %s as maths', (md, sources) => {
    const { container } = render(<MarkdownRenderer content={md} />);
    expect(renderedMathSources(container)).toEqual(sources);
    expect(container.querySelector('.katex-error')).toBeNull();
    expect(proseOutsideKatex(container)).not.toContain('$');
  });

  const priceCases = [
    'It costs $5 and $10 more',
    '$5 to $10',
    'between $1,000 and $2,000',
    'a $1 coin and a $2 coin',
    '$100 < $200',
    '$10 each (x2=$20)',
    '$5 (=$5.00)',
    'costs $5, or $10 with tax = $10.80',
    'only one $ here',
    'Run `echo $1 and $2` now',
  ];
  it.each(priceCases)('keeps %s as plain text', (md) => {
    const { container } = render(<MarkdownRenderer content={md} />);
    expect(container.querySelectorAll('.katex').length).toBe(0);
    expect(container.textContent).toContain(md.replace(/`/g, ''));
  });

  it('keeps an escaped dollar and fenced code dollars as plain text', () => {
    const { container } = render(<MarkdownRenderer content={'Pay BS$5 today'.replace('BS', BSL)} />);
    expect(container.querySelectorAll('.katex').length).toBe(0);
    expect(container.textContent).toContain('Pay $5 today');

    const fenced = ['```text', 'costs $1 and $2', '```'].join(String.fromCharCode(10));
    expect(normalizeMathNotation(fenced)).toBe(fenced);
  });

  it('never runs explicit delimiters through the currency heuristic', () => {
    expect(normalizeMathNotation('see BS(5BS) and BS[2x = 4BS]'.replace(/BS/g, BSL))).toBe(
      'see $5$ and $$2x = 4$$',
    );
  });
});
