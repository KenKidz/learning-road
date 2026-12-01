// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { renderMarkdown, stripMarkdownPreview } from './markdown';

describe('renderMarkdown', () => {
  it('renders fenced js code blocks with syntax highlighting, header label, copy button, and preserved indentation', () => {
    const input = [
      'Ví dụ:',
      '```js',
      "console.log('A');",
      "setTimeout(() => console.log('timer'), 0);",
      'Promise.resolve().then(() => {',
      "  console.log('promise');",
      "  queueMicrotask(() => console.log('microtask'));",
      '});',
      "console.log('B');",
      '```',
      '',
      'Kết quả là `A`, `B`, `promise`, `microtask`, `timer`.',
    ].join('\n');

    const html = renderMarkdown(input, { copyLabel: 'Sao chép' });
    const container = document.createElement('div');
    container.innerHTML = html;

    const block = container.querySelector('.md-code-block');
    expect(block).not.toBeNull();
    expect(block?.querySelector('.md-code-lang')?.textContent?.trim()).toBe('JavaScript');

    const copyBtn = block?.querySelector<HTMLButtonElement>('button[data-md-copy]');
    expect(copyBtn).not.toBeNull();
    expect(copyBtn?.textContent?.trim()).toBe('Sao chép');

    const codeEl = block?.querySelector('pre code');
    expect(codeEl).not.toBeNull();
    expect(codeEl?.classList.contains('hljs')).toBe(true);
    expect(codeEl?.classList.contains('language-js')).toBe(true);
    expect(codeEl?.querySelectorAll('span[class^="hljs-"]').length).toBeGreaterThan(0);

    // Preserves 2-space indentation inside the code block
    expect(codeEl?.textContent).toContain("  console.log('promise');");
    expect(codeEl?.textContent).toContain("  queueMicrotask(() => console.log('microtask'));");

    // Inline code stays inline inside paragraph
    const inlineCodes = Array.from(container.querySelectorAll('p code')).map((el) => el.textContent);
    expect(inlineCodes).toEqual(['A', 'B', 'promise', 'microtask', 'timer']);
  });

  it('preserves single line breaks in prose (breaks: true)', () => {
    const html = renderMarkdown('Line one\nLine two');
    expect(html).toContain('<br>');
  });

  it('handles unknown or missing code block languages safely by escaping HTML', () => {
    const input = '```unknownlang\n<script>alert(1)</script>\n```';
    const html = renderMarkdown(input);
    const container = document.createElement('div');
    container.innerHTML = html;

    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('.md-code-lang')?.textContent?.trim()).toBe('unknownlang');
    expect(container.querySelector('pre code')?.textContent?.trim()).toBe('<script>alert(1)</script>');
  });

  it('sanitizes XSS payloads outside code blocks', () => {
    const input = 'Hello <img src="x" onerror="alert(1)"><script>window.pwned=1</script>';
    const html = renderMarkdown(input);
    const container = document.createElement('div');
    container.innerHTML = html;

    expect(container.querySelector('script')).toBeNull();
    const img = container.querySelector('img');
    expect(img?.getAttribute('onerror')).toBeNull();
  });

  it('returns empty string for whitespace-only input', () => {
    expect(renderMarkdown('   \n  ')).toBe('');
  });

  it('preserves code block wrapper when markdown starts directly with a fenced block', () => {
    const html = renderMarkdown('```ts\nconst answer: number = 42;\n```');
    const container = document.createElement('div');
    container.innerHTML = html;

    expect(container.querySelector('.md-code-block')).not.toBeNull();
    expect(container.querySelector('.md-code-lang')?.textContent?.trim()).toBe('TypeScript');
    expect(container.querySelector('pre code.language-ts')?.textContent).toBe(
      'const answer: number = 42;',
    );
  });
});

describe('stripMarkdownPreview', () => {
  it('removes fenced code markers, inline code backticks, and emphasis for compact previews', () => {
    const input = [
      'Event Loop điều phối **JavaScript** với `Promise` và `setTimeout`.',
      '```js',
      "console.log('A');",
      '```',
    ].join('\n');

    const preview = stripMarkdownPreview(input);
    expect(preview).not.toContain('```');
    expect(preview).not.toContain('**');
    expect(preview).not.toContain('`');
    expect(preview).toContain('Event Loop điều phối JavaScript với Promise và setTimeout.');
  });
});
