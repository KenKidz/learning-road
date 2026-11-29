import { describe, expect, it } from 'vitest';
import {
  detectInterviewLang,
  getAnswerByLang,
  getMissingFieldsForLang,
  getQuestionByLang,
  hasCompleteLangVersion,
  needsTranslationTo,
  oppositeInterviewLang,
  splitSingleLangFields,
} from './interview-lang';

describe('interview-lang helpers', () => {
  it('detects Vietnamese questions and answers accurately', () => {
    expect(detectInterviewLang('Giải thích Closure và ứng dụng thực tế.', '')).toBe('vi');
    expect(detectInterviewLang('CORS?', 'CORS là cơ chế bảo mật của trình duyệt.')).toBe('vi');
  });

  it('detects English questions even when answer ends with a Vietnamese study note after ---', () => {
    const answerWithFooter = [
      'Hello, my name is Nguyen Khoi Nguyen.',
      '',
      'I am a Software Developer with nearly four years of experience.',
      '',
      '---',
      'Ghi chú: Nói tự nhiên trong ~1 phút, không đọc quá nhanh.',
    ].join('\n');

    expect(detectInterviewLang('Tell me about yourself.', answerWithFooter)).toBe('en');
    expect(detectInterviewLang('What is Pinia?', 'Pinia is a state management library.')).toBe('en');
  });

  it('handles CRLF line endings before --- divider', () => {
    const crlfAnswer = 'Debounce delays execution.\r\n\r\n---\r\nLưu ý: Nêu thêm ví dụ search input.';
    expect(detectInterviewLang('What is debounce?', crlfAnswer)).toBe('en');
  });

  it('splits single-language input cleanly', () => {
    expect(splitSingleLangFields('What is SSR?', 'Server-side rendering')).toEqual({
      questionVi: '',
      questionEn: 'What is SSR?',
      answerVi: '',
      answerEn: 'Server-side rendering',
    });
    expect(splitSingleLangFields('SSR là gì?', 'Render phía server')).toEqual({
      questionVi: 'SSR là gì?',
      questionEn: '',
      answerVi: 'Render phía server',
      answerEn: '',
    });
    expect(splitSingleLangFields('CORS', 'Cross-Origin', 'vi')).toEqual({
      questionVi: 'CORS',
      questionEn: '',
      answerVi: 'Cross-Origin',
      answerEn: '',
    });
  });

  it('resolves primary text and falls back to opposite language when empty', () => {
    const viOnly = {
      questionVi: 'Closure là gì?',
      questionEn: '',
      answerVi: 'Hàm giữ lexical scope.',
      answerEn: '',
    };
    expect(getQuestionByLang(viOnly, 'vi')).toEqual({
      text: 'Closure là gì?',
      isFallback: false,
      actualLang: 'vi',
    });
    expect(getQuestionByLang(viOnly, 'en')).toEqual({
      text: 'Closure là gì?',
      isFallback: true,
      actualLang: 'vi',
    });
    expect(getAnswerByLang(viOnly, 'en')).toEqual({
      text: 'Hàm giữ lexical scope.',
      isFallback: true,
      actualLang: 'vi',
    });
  });

  it('computes missing fields accurately for partial rows', () => {
    // Question translated earlier, answer added in VI later
    const qEnOnly = {
      questionVi: 'Closure là gì?',
      questionEn: 'What is a closure?',
      answerVi: 'Hàm giữ lexical scope.',
      answerEn: '',
    };
    expect(getMissingFieldsForLang(qEnOnly, 'en')).toEqual({
      needQuestion: false,
      needAnswer: true,
    });
    expect(needsTranslationTo(qEnOnly, 'en')).toBe(true);
    expect(hasCompleteLangVersion(qEnOnly, 'en')).toBe(false);
    expect(hasCompleteLangVersion(qEnOnly, 'vi')).toBe(true);

    // User wrote EN answer (e.g. via Practice Mode or AI Review) without EN question
    const aEnOnly = {
      questionVi: 'Closure là gì?',
      questionEn: '',
      answerVi: 'Hàm giữ lexical scope.',
      answerEn: 'A function bundled with its lexical scope.',
    };
    expect(getMissingFieldsForLang(aEnOnly, 'en')).toEqual({
      needQuestion: true,
      needAnswer: false,
    });
    expect(needsTranslationTo(aEnOnly, 'en')).toBe(true);
    expect(hasCompleteLangVersion(aEnOnly, 'en')).toBe(false);

    // Unanswered question translated in both languages -> complete
    const unansweredBoth = {
      questionVi: 'Closure là gì?',
      questionEn: 'What is a closure?',
      answerVi: '',
      answerEn: '',
    };
    expect(needsTranslationTo(unansweredBoth, 'en')).toBe(false);
    expect(needsTranslationTo(unansweredBoth, 'vi')).toBe(false);
    expect(hasCompleteLangVersion(unansweredBoth, 'en')).toBe(true);
    expect(hasCompleteLangVersion(unansweredBoth, 'vi')).toBe(true);
  });

  it('returns opposite language', () => {
    expect(oppositeInterviewLang('vi')).toBe('en');
    expect(oppositeInterviewLang('en')).toBe('vi');
  });
});
