// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { i18n, setLocale } from './index';

describe('i18n messages', () => {
  it('compiles app.emailPlaceholder without linked-format SyntaxError', () => {
    setLocale('vi');
    expect(i18n.global.t('app.emailPlaceholder')).toBe('you@example.com');

    setLocale('en');
    expect(i18n.global.t('app.emailPlaceholder')).toBe('you@example.com');
  });
});
