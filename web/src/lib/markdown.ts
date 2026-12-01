import { Marked, type Tokens } from 'marked';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/core';
import javascript from 'highlight.js/lib/languages/javascript';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import css from 'highlight.js/lib/languages/css';
import scss from 'highlight.js/lib/languages/scss';
import json from 'highlight.js/lib/languages/json';
import sql from 'highlight.js/lib/languages/sql';
import bash from 'highlight.js/lib/languages/bash';
import python from 'highlight.js/lib/languages/python';
import yaml from 'highlight.js/lib/languages/yaml';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import diff from 'highlight.js/lib/languages/diff';
import markdown from 'highlight.js/lib/languages/markdown';
import http from 'highlight.js/lib/languages/http';

hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('css', css);
hljs.registerLanguage('scss', scss);
hljs.registerLanguage('json', json);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('bash', bash);
hljs.registerLanguage('python', python);
hljs.registerLanguage('yaml', yaml);
hljs.registerLanguage('dockerfile', dockerfile);
hljs.registerLanguage('diff', diff);
hljs.registerLanguage('markdown', markdown);
hljs.registerLanguage('http', http);

const LANGUAGE_ALIASES: Record<string, string> = {
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  html: 'xml',
  vue: 'xml',
  svg: 'xml',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  py: 'python',
  yml: 'yaml',
  docker: 'dockerfile',
  md: 'markdown',
};

const LANGUAGE_LABELS: Record<string, string> = {
  js: 'JavaScript',
  javascript: 'JavaScript',
  jsx: 'JSX',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  ts: 'TypeScript',
  typescript: 'TypeScript',
  tsx: 'TSX',
  html: 'HTML',
  xml: 'XML',
  vue: 'Vue',
  svg: 'SVG',
  css: 'CSS',
  scss: 'SCSS',
  json: 'JSON',
  sql: 'SQL',
  bash: 'Bash',
  sh: 'Shell',
  shell: 'Shell',
  zsh: 'Zsh',
  py: 'Python',
  python: 'Python',
  yaml: 'YAML',
  yml: 'YAML',
  dockerfile: 'Dockerfile',
  docker: 'Dockerfile',
  diff: 'Diff',
  md: 'Markdown',
  markdown: 'Markdown',
  http: 'HTTP',
  plaintext: 'Text',
  text: 'Text',
  txt: 'Text',
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeLangToken(rawLang: string | undefined): string {
  const firstToken = (rawLang ?? '').trim().split(/\s+/)[0] ?? '';
  return firstToken.replace(/[^a-zA-Z0-9_+-]/g, '');
}

function resolveHighlightLanguage(rawToken: string): string | null {
  if (!rawToken) return null;
  const lower = rawToken.toLowerCase();
  const mapped = LANGUAGE_ALIASES[lower] ?? lower;
  return hljs.getLanguage(mapped) ? mapped : null;
}

function formatLanguageLabel(rawToken: string): string {
  if (!rawToken) return 'Code';
  const lower = rawToken.toLowerCase();
  return LANGUAGE_LABELS[lower] ?? rawToken;
}

const parserCache = new Map<string, Marked>();

function getMarkdownParser(copyLabel: string): Marked {
  const cached = parserCache.get(copyLabel);
  if (cached) return cached;

  const escapedCopyLabel = escapeHtml(copyLabel);
  const instance = new Marked({
    gfm: true,
    breaks: true,
    renderer: {
      code({ text, lang }: Tokens.Code): string {
        const cleanCode = text.replace(/\n$/, '');
        const rawToken = sanitizeLangToken(lang);
        const hljsLang = resolveHighlightLanguage(rawToken);
        const displayLabel = escapeHtml(formatLanguageLabel(rawToken));

        let highlightedHtml: string;
        if (hljsLang) {
          try {
            highlightedHtml = hljs.highlight(cleanCode, {
              language: hljsLang,
              ignoreIllegals: true,
            }).value;
          } catch {
            highlightedHtml = escapeHtml(cleanCode);
          }
        } else {
          highlightedHtml = escapeHtml(cleanCode);
        }

        const langClass = rawToken
          ? `hljs language-${escapeHtml(rawToken.toLowerCase())}`
          : 'hljs';

        return (
          `<div class="md-code-block">` +
          `<div class="md-code-header">` +
          `<span class="md-code-lang">${displayLabel}</span>` +
          `<button type="button" class="md-code-copy" data-md-copy aria-label="${escapedCopyLabel}">${escapedCopyLabel}</button>` +
          `</div>` +
          `<pre><code class="${langClass}">${highlightedHtml}</code></pre>` +
          `</div>\n`
        );
      },
    },
  });

  parserCache.set(copyLabel, instance);
  return instance;
}

export interface RenderMarkdownOptions {
  copyLabel?: string;
}

export function renderMarkdown(content: string, options: RenderMarkdownOptions = {}): string {
  if (!content.trim()) return '';
  const copyLabel = options.copyLabel ?? 'Copy';
  const raw = getMarkdownParser(copyLabel).parse(content, { async: false });
  return DOMPurify.sanitize(raw, {
    USE_PROFILES: { html: true },
    ADD_ATTR: ['data-md-copy'],
  });
}

export function stripMarkdownPreview(markdownText: string): string {
  return markdownText
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/^>\s?/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}
