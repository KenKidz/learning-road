// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import InterviewPracticeMode from './InterviewPracticeMode.vue';
import { i18n } from '../i18n';
import type { InterviewTopic } from '@shared/types';

const updateQuestionMock = vi.fn();
const aiInterviewTranslateMock = vi.fn();
const aiInterviewReviewMock = vi.fn();

vi.mock('../lib/api', () => ({
  ApiError: class extends Error {},
  api: {
    updateQuestion: (...args: unknown[]) => updateQuestionMock(...args),
    aiInterviewReview: (...args: unknown[]) => aiInterviewReviewMock(...args),
    aiInterviewTranslate: (...args: unknown[]) => aiInterviewTranslateMock(...args),
  },
}));

function makeTopics(): InterviewTopic[] {
  return [
    {
      id: 1,
      name: 'JavaScript Core',
      category: 'Frontend',
      status: 'reviewing',
      lastReviewedAt: null,
      notes: '',
      sortOrder: 0,
      isSeeded: true,
      createdAt: '2026-11-25T09:00:00.000Z',
      updatedAt: '2026-11-25T09:00:00.000Z',
      questions: [
        {
          id: 10,
          topicId: 1,
          question: 'Closure là gì?',
          answer: 'Closure ghi nhớ lexical scope.',
          questionVi: 'Closure là gì?',
          questionEn: 'What is a closure?',
          answerVi: 'Closure ghi nhớ lexical scope.',
          answerEn: 'A function bundled with its lexical scope.',
          confidenceLevel: null,
          lastReviewedAt: null,
          createdAt: '2026-11-25T09:00:00.000Z',
          updatedAt: '2026-11-25T09:00:00.000Z',
        },
      ],
    },
  ];
}

beforeEach(() => {
  window.localStorage.clear();
  updateQuestionMock.mockReset();
  aiInterviewTranslateMock.mockReset();
  aiInterviewReviewMock.mockReset();
});

describe('InterviewPracticeMode', () => {
  it('hides answer until flipped, switches VI/EN, and saves confidence rating', async () => {
    const topics = makeTopics();
    updateQuestionMock.mockResolvedValue({
      ...topics[0]!.questions[0]!,
      confidenceLevel: 4,
      lastReviewedAt: '2026-11-25T10:00:00.000Z',
    });

    const wrapper = mount(InterviewPracticeMode, {
      global: { plugins: [i18n] },
      props: { topics },
    });

    // Switch explicitly to English mode
    const enBtn = wrapper.findAll('button').find((b) => b.text().trim() === 'English');
    expect(enBtn).toBeTruthy();
    await enBtn!.trigger('click');

    expect(wrapper.text()).toContain('What is a closure?');
    expect(wrapper.text()).not.toContain('A function bundled with its lexical scope.');

    const flipBtn = wrapper
      .findAll('button')
      .find((b) => b.text().includes('Hiện đáp án') || b.text().includes('Show answer'));
    expect(flipBtn).toBeTruthy();
    await flipBtn!.trigger('click');

    expect(wrapper.text()).toContain('A function bundled with its lexical scope.');

    // Type draft and check overwrite checkbox -> saves strictly to answerEn
    await wrapper.find('#practice-draft').setValue('My refined English answer.');
    await wrapper.find('input[type="checkbox"]').setValue(true);

    const rate4Btn = wrapper.findAll('button').find((b) => b.text().includes('(14d)'));
    expect(rate4Btn).toBeTruthy();
    await rate4Btn!.trigger('click');

    expect(updateQuestionMock).toHaveBeenCalledWith(
      10,
      expect.objectContaining({
        confidenceLevel: 4,
        answerEn: 'My refined English answer.',
      }),
    );
    expect(updateQuestionMock.mock.calls[0]![1]).not.toHaveProperty('answerVi');
  });

  it('shows fallback notice and supports quick-translate without overwriting existing fields', async () => {
    const topics = makeTopics();
    topics[0]!.questions[0]!.questionEn = '';
    topics[0]!.questions[0]!.answerEn = '';

    aiInterviewTranslateMock.mockResolvedValue({
      questionId: 10,
      sourceLang: 'vi',
      targetLang: 'en',
      translatedQuestion: 'What is a closure?',
      translatedAnswer: 'A closure captures its lexical scope.',
      updatedFields: ['question', 'answer'],
      saved: true,
      question: {
        ...topics[0]!.questions[0]!,
        questionEn: 'What is a closure?',
        answerEn: 'A closure captures its lexical scope.',
      },
    });

    const wrapper = mount(InterviewPracticeMode, {
      global: { plugins: [i18n] },
      props: { topics },
    });

    const enBtn = wrapper.findAll('button').find((b) => b.text().trim() === 'English');
    await enBtn!.trigger('click');

    // Shows VI fallback question + quick translate button
    expect(wrapper.text()).toContain('Closure là gì?');
    const quickBtn = wrapper
      .findAll('button')
      .find((b) => b.text().includes('Dịch nhanh') || b.text().includes('Quick translate'));
    expect(quickBtn).toBeTruthy();
    await quickBtn!.trigger('click');
    await flushPromises();

    expect(aiInterviewTranslateMock).toHaveBeenCalledWith({
      questionId: 10,
      targetLang: 'en',
      save: true,
      overwrite: false,
    });
    expect(wrapper.text()).toContain('What is a closure?');
  });

  it('renders fenced code blocks in saved answers with syntax highlighting when flipped', async () => {
    const topics = makeTopics();
    topics[0]!.questions[0]!.answerVi = [
      'Ví dụ:',
      '```js',
      "console.log('A');",
      'Promise.resolve().then(() => {',
      "  console.log('promise');",
      '});',
      '```',
    ].join('\n');

    const wrapper = mount(InterviewPracticeMode, {
      global: { plugins: [i18n] },
      props: { topics },
    });

    const viBtn = wrapper.findAll('button').find((b) => b.text().trim() === 'Tiếng Việt');
    await viBtn!.trigger('click');

    const flipBtn = wrapper
      .findAll('button')
      .find((b) => b.text().includes('Hiện đáp án') || b.text().includes('Show answer'));
    await flipBtn!.trigger('click');

    const codeEl = wrapper.find('.feature-card .md-code-block pre code.language-js');
    expect(codeEl.exists()).toBe(true);
    expect(codeEl.text()).toContain("  console.log('promise');");
    expect(wrapper.findAll('.feature-card span[class^="hljs-"]').length).toBeGreaterThan(0);
  });
});
