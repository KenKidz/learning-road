// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import type { InterviewTopic } from '@shared/types';
import InterviewView from './InterviewView.vue';
import { i18n } from '../i18n';

const {
  interviewMock,
  updateQuestionMock,
  createQuestionMock,
  aiInterviewReviewMock,
  aiInterviewTranslateMock,
} = vi.hoisted(() => ({
  interviewMock: vi.fn(),
  updateQuestionMock: vi.fn(),
  createQuestionMock: vi.fn(),
  aiInterviewReviewMock: vi.fn(),
  aiInterviewTranslateMock: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({ query: {} }),
  onBeforeRouteLeave: vi.fn(),
}));

vi.mock('../lib/api', () => ({
  ApiError: class extends Error {},
  streamAiInterviewTopicTranslate: vi.fn(),
  api: {
    interview: (...args: unknown[]) => interviewMock(...args),
    updateQuestion: (...args: unknown[]) => updateQuestionMock(...args),
    createQuestion: (...args: unknown[]) => createQuestionMock(...args),
    aiInterviewReview: (...args: unknown[]) => aiInterviewReviewMock(...args),
    aiInterviewTranslate: (...args: unknown[]) => aiInterviewTranslateMock(...args),
  },
}));

const SAMPLE_JS_ANSWER = [
  'Event Loop điều phối Call Stack và queues.',
  '',
  'Ví dụ:',
  '```js',
  "console.log('A');",
  "setTimeout(() => console.log('timer'), 0);",
  'Promise.resolve().then(() => {',
  "  console.log('promise');",
  '});',
  "console.log('B');",
  '```',
  '',
  'Kết quả là `A`, `B`, `promise`, `timer`.',
].join('\n');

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
          id: 101,
          topicId: 1,
          question: 'Giải thích Event Loop?',
          answer: SAMPLE_JS_ANSWER,
          questionVi: 'Giải thích Event Loop?',
          questionEn: 'Explain the Event Loop?',
          answerVi: SAMPLE_JS_ANSWER,
          answerEn: '```js\nconsole.log("EN");\n```',
          confidenceLevel: 4,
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
  vi.clearAllMocks();
  interviewMock.mockResolvedValue({
    topics: makeTopics(),
    checklist: [],
  });
});

describe('InterviewView Markdown preview & edit flow', () => {
  it('defaults filled answers to formatted Markdown preview with highlighted code blocks, and toggles into edit mode', async () => {
    const updatedAnswer = 'Updated:\n```ts\nconst x: number = 42;\n```';
    const baseQ = makeTopics()[0]!.questions[0]!;
    updateQuestionMock.mockResolvedValue({
      ...baseQ,
      answer: updatedAnswer,
      answerVi: updatedAnswer,
    });

    const wrapper = mount(InterviewView, {
      global: { plugins: [i18n] },
    });
    await flushPromises();

    // Default state: rendered Markdown preview with highlighted code block, no textarea yet
    expect(wrapper.find('#answer-101-vi').exists()).toBe(false);
    expect(wrapper.find('.question-answer-view .md-code-block').exists()).toBe(true);
    expect(wrapper.find('.question-answer-view pre code.language-js').exists()).toBe(true);
    expect(wrapper.findAll('.question-answer-view span[class^="hljs-"]').length).toBeGreaterThan(0);

    // Click Edit button -> switches into editor mode with textarea
    const editBtn = wrapper
      .findAll('.question-lang-toolbar button')
      .find((b) => /^(Sửa|Edit)$/i.test(b.text().trim()));
    expect(editBtn).toBeTruthy();
    await editBtn!.trigger('click');

    const textarea = wrapper.find('#answer-101-vi');
    expect(textarea.exists()).toBe(true);
    await textarea.setValue(updatedAnswer);

    // Save returns back to Markdown read mode with TypeScript code block
    const saveBtn = wrapper
      .findAll('.question-footer-right button')
      .find((b) => /Lưu câu trả lời|Save answer/i.test(b.text()));
    expect(saveBtn).toBeTruthy();
    await saveBtn!.trigger('click');
    await flushPromises();

    expect(updateQuestionMock).toHaveBeenCalledWith(
      101,
      expect.objectContaining({ answerVi: updatedAnswer }),
    );
    expect(wrapper.find('#answer-101-vi').exists()).toBe(false);
    expect(wrapper.find('.question-answer-view pre code.language-ts').exists()).toBe(true);
  });

  it('opens newly added question directly in edit mode', async () => {
    createQuestionMock.mockResolvedValue({
      id: 202,
      topicId: 1,
      question: 'What is hoisting?',
      answer: '',
      questionVi: 'What is hoisting?',
      questionEn: '',
      answerVi: '',
      answerEn: '',
      confidenceLevel: null,
      lastReviewedAt: null,
      createdAt: '2026-11-26T09:00:00.000Z',
      updatedAt: '2026-11-26T09:00:00.000Z',
    });

    const wrapper = mount(InterviewView, {
      global: { plugins: [i18n] },
    });
    await flushPromises();

    const addInput = wrapper.find('.quick-add-bar input');
    await addInput.setValue('What is hoisting?');
    await wrapper.find('.quick-add-bar').trigger('submit');
    await flushPromises();

    expect(wrapper.find('#answer-202-vi').exists()).toBe(true);
  });

  it('renders Markdown code blocks in AI review improvedAnswer and AI translate preview', async () => {
    aiInterviewReviewMock.mockResolvedValue({
      questionId: 101,
      answerLang: 'vi',
      suggestedConfidence: 5,
      summary: 'Good explanation.',
      strengths: ['Clear order'],
      missingPoints: [],
      improvedAnswer: 'Model:\n```js\nqueueMicrotask(() => {});\n```',
      followUpQuestions: ['What causes microtask starvation?'],
    });
    aiInterviewTranslateMock.mockResolvedValue({
      questionId: 101,
      sourceLang: 'vi',
      targetLang: 'en',
      translatedQuestion: 'Explain the Event Loop?',
      translatedAnswer: 'Example:\n```js\nconsole.log("translated");\n```',
      updatedFields: ['question', 'answer'],
      saved: false,
    });

    const wrapper = mount(InterviewView, {
      global: { plugins: [i18n] },
    });
    await flushPromises();

    const reviewBtn = wrapper
      .findAll('.question-footer-right button')
      .find((b) => /AI Đánh giá|AI Review/i.test(b.text()));
    expect(reviewBtn).toBeTruthy();
    await reviewBtn!.trigger('click');
    await flushPromises();

    expect(wrapper.find('.ai-review-box .md-code-block pre code.language-js').exists()).toBe(true);

    const translateBtn = wrapper
      .findAll('.question-lang-toolbar button')
      .find((b) => /Dịch lại EN|Re-translate EN/i.test(b.text()));
    expect(translateBtn).toBeTruthy();
    await translateBtn!.trigger('click');
    await flushPromises();

    expect(wrapper.find('.ai-translate-preview .md-code-block pre code.language-js').exists()).toBe(true);
  });

  it('cancels editing and reverts unsaved question, answer, and confidence edits back to saved snapshot', async () => {
    const wrapper = mount(InterviewView, {
      global: { plugins: [i18n] },
    });
    await flushPromises();

    // Cancel button is hidden when viewing clean card
    const findCancelBtn = () =>
      wrapper
        .findAll('.question-footer-right button')
        .find((b) => /Hủy sửa|Cancel/i.test(b.text().trim()));
    expect(findCancelBtn()).toBeUndefined();

    // Enter edit mode
    const editBtn = wrapper
      .findAll('.question-lang-toolbar button')
      .find((b) => /^(Sửa|Edit)$/i.test(b.text().trim()));
    await editBtn!.trigger('click');

    // Modify question, answer, and confidence level
    await wrapper.find('.question-prompt-input').setValue('Edited title');
    await wrapper.find('#answer-101-vi').setValue('Temporary unsaved draft');
    const level1Pill = wrapper
      .findAll('.confidence-pill')
      .find((b) => b.text().trim() === '1');
    await level1Pill!.trigger('click');

    expect(wrapper.find('.question-card.is-dirty').exists()).toBe(true);

    // Click Cancel -> reverts everything and exits edit mode without calling save API
    const cancelBtn = findCancelBtn();
    expect(cancelBtn).toBeTruthy();
    await cancelBtn!.trigger('click');

    expect(updateQuestionMock).not.toHaveBeenCalled();
    expect(wrapper.find('#answer-101-vi').exists()).toBe(false);
    expect(wrapper.find('.question-card.is-dirty').exists()).toBe(false);
    expect(wrapper.find('.question-title-text').text()).toContain('Giải thích Event Loop?');
    expect(wrapper.find('.question-answer-view pre code.language-js').exists()).toBe(true);
    expect(wrapper.find('.question-head-actions').text()).toContain('4/5');
    expect(findCancelBtn()).toBeUndefined();
  });
});
