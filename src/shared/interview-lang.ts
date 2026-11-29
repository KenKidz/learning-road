export const INTERVIEW_LANGS = ['vi', 'en'] as const;
export type InterviewLang = (typeof INTERVIEW_LANGS)[number];

export interface BilingualInterviewFields {
  questionVi: string;
  questionEn: string;
  answerVi: string;
  answerEn: string;
}

const VIETNAMESE_DIACRITIC_RE =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;

export function oppositeInterviewLang(lang: InterviewLang): InterviewLang {
  return lang === 'vi' ? 'en' : 'vi';
}

/**
 * Classifies a single-language interview Q&A pair as Vietnamese or English.
 * Checks the question and the answer body before the first `---` divider so
 * English answers with trailing Vietnamese study notes (`--- Ghi chú: ...`)
 * are still classified as English.
 */
export function detectInterviewLang(question: string, answer = ''): InterviewLang {
  if (VIETNAMESE_DIACRITIC_RE.test(question)) {
    return 'vi';
  }
  const normalizedAnswer = answer.replace(/\r\n/g, '\n');
  const answerBody = normalizedAnswer.split('\n---\n')[0] ?? normalizedAnswer;
  if (VIETNAMESE_DIACRITIC_RE.test(answerBody)) {
    return 'vi';
  }
  return 'en';
}

export function splitSingleLangFields(
  question: string,
  answer = '',
  explicitLang?: InterviewLang,
): BilingualInterviewFields {
  const lang = explicitLang ?? detectInterviewLang(question, answer);
  if (lang === 'vi') {
    return {
      questionVi: question,
      questionEn: '',
      answerVi: answer,
      answerEn: '',
    };
  }
  return {
    questionVi: '',
    questionEn: question,
    answerVi: '',
    answerEn: answer,
  };
}

export function getQuestionByLang(
  q: Pick<BilingualInterviewFields, 'questionVi' | 'questionEn'>,
  lang: InterviewLang,
): { text: string; isFallback: boolean; actualLang: InterviewLang } {
  const primary = lang === 'vi' ? q.questionVi : q.questionEn;
  if (primary.trim()) {
    return { text: primary, isFallback: false, actualLang: lang };
  }
  const otherLang = oppositeInterviewLang(lang);
  const fallback = otherLang === 'vi' ? q.questionVi : q.questionEn;
  if (fallback.trim()) {
    return { text: fallback, isFallback: true, actualLang: otherLang };
  }
  return { text: '', isFallback: false, actualLang: lang };
}

export function getAnswerByLang(
  q: Pick<BilingualInterviewFields, 'answerVi' | 'answerEn'>,
  lang: InterviewLang,
): { text: string; isFallback: boolean; actualLang: InterviewLang } {
  const primary = lang === 'vi' ? q.answerVi : q.answerEn;
  if (primary.trim()) {
    return { text: primary, isFallback: false, actualLang: lang };
  }
  const otherLang = oppositeInterviewLang(lang);
  const fallback = otherLang === 'vi' ? q.answerVi : q.answerEn;
  if (fallback.trim()) {
    return { text: fallback, isFallback: true, actualLang: otherLang };
  }
  return { text: '', isFallback: false, actualLang: lang };
}

export function getMissingFieldsForLang(
  q: BilingualInterviewFields,
  targetLang: InterviewLang,
): { needQuestion: boolean; needAnswer: boolean } {
  const sourceLang = oppositeInterviewLang(targetLang);
  const targetQuestion = targetLang === 'vi' ? q.questionVi : q.questionEn;
  const targetAnswer = targetLang === 'vi' ? q.answerVi : q.answerEn;
  const sourceQuestion = sourceLang === 'vi' ? q.questionVi : q.questionEn;
  const sourceAnswer = sourceLang === 'vi' ? q.answerVi : q.answerEn;

  return {
    needQuestion: !targetQuestion.trim() && Boolean(sourceQuestion.trim()),
    needAnswer: !targetAnswer.trim() && Boolean(sourceAnswer.trim()),
  };
}

export function needsTranslationTo(
  q: BilingualInterviewFields,
  targetLang: InterviewLang,
): boolean {
  const { needQuestion, needAnswer } = getMissingFieldsForLang(q, targetLang);
  return needQuestion || needAnswer;
}

export function hasCompleteLangVersion(
  q: BilingualInterviewFields,
  lang: InterviewLang,
): boolean {
  const otherLang = oppositeInterviewLang(lang);
  const questionText = lang === 'vi' ? q.questionVi : q.questionEn;
  const answerText = lang === 'vi' ? q.answerVi : q.answerEn;
  const otherAnswerText = otherLang === 'vi' ? q.answerVi : q.answerEn;

  return Boolean(questionText.trim()) && (Boolean(answerText.trim()) || !otherAnswerText.trim());
}
