// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import MarkdownView from './MarkdownView.vue';
import { i18n } from '../i18n';

describe('MarkdownView', () => {
  const writeTextMock = vi.fn();

  beforeEach(() => {
    writeTextMock.mockReset();
    writeTextMock.mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextMock },
      configurable: true,
    });
  });

  it('renders highlighted code block and copies exact code on copy button click', async () => {
    const content = [
      'Ví dụ:',
      '```js',
      "console.log('A');",
      'Promise.resolve().then(() => {',
      "  console.log('promise');",
      '});',
      '```',
    ].join('\n');

    const wrapper = mount(MarkdownView, {
      global: { plugins: [i18n] },
      props: { content },
    });

    const copyBtn = wrapper.find('button[data-md-copy]');
    expect(copyBtn.exists()).toBe(true);

    await copyBtn.trigger('click');
    await flushPromises();

    expect(writeTextMock).toHaveBeenCalledTimes(1);
    expect(writeTextMock).toHaveBeenCalledWith(
      ["console.log('A');", 'Promise.resolve().then(() => {', "  console.log('promise');", '});'].join('\n'),
    );
    expect(copyBtn.classes()).toContain('is-copied');
  });

  it('renders custom empty text when content is blank', () => {
    const wrapper = mount(MarkdownView, {
      global: { plugins: [i18n] },
      props: { content: '   ', emptyText: 'Chưa có nội dung' },
    });

    expect(wrapper.text()).toContain('Chưa có nội dung');
    expect(wrapper.find('.markdown').exists()).toBe(false);
  });
});
