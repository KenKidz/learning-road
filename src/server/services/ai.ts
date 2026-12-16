import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  getQuestionByLang,
  needsTranslationTo,
  oppositeInterviewLang,
  type InterviewLang,
} from '../../shared/interview-lang';
import type { AppDb } from '../db/client';
import { interviewQuestions, interviewTopics } from '../db/schema';
import { AppError } from '../lib/errors';
import { addDays, todayInTimezone } from '../lib/dates';
import { ownerMatch, type OwnerId } from '../lib/owner';
import {
  PRIORITIES,
  TASK_TYPES,
  type AiInterviewReviewRequest,
  type AiInterviewReviewResponse,
  type AiInterviewTopicTranslateEvent,
  type AiInterviewTopicTranslateRequest,
  type AiInterviewTopicTranslateResponse,
  type AiInterviewTranslateRequest,
  type AiInterviewTranslateResponse,
  type AiStatus,
  type AiStudyPlanRequest,
  type AiStudyPlanResponse,
  type AiSuggestedTask,
  type AiTestRequest,
  type AiTestResponse,
  type AiWeeklyCoachRequest,
  type AiWeeklyCoachResponse,
  type InterviewQuestion,
} from '../../shared/types';
import {
  buildAiRequestHeaders,
  mergeDraftAiConfig,
  resolveAiConfig,
  resolveEnvAiConfig,
  type ResolvedAiConfig,
} from './ai-settings';
import { loadCourses, toCourseSummaries } from './courses';
import { buildDashboard } from './dashboard';
import { serializeInterviewQuestion } from './serializers';
import { getSettingsRow, serializeSettings } from './settings';
import { loadTaskDtos } from './tasks';

export interface AiChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface AiCompletionOptions {
  messages: AiChatMessage[];
  jsonMode?: boolean;
  temperature?: number | null;
  signal?: AbortSignal;
  config?: ResolvedAiConfig;
}

export interface AiProvider {
  complete(options: AiCompletionOptions): Promise<string>;
  stream(options: AiCompletionOptions): AsyncIterable<string>;
}

export function assertAiConfigured(config: ResolvedAiConfig): void {
  if (!config.enabled) {
    throw new AppError(
      503,
      'AI_NOT_CONFIGURED',
      'Tính năng AI chưa được cấu hình. Hãy thiết lập trong trang Cài đặt hoặc thêm AI_API_KEY vào file .env.',
    );
  }
}

function stripJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fenced?.[1]) return fenced[1].trim();
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

function combineSignals(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!external) return timeoutSignal;
  if ('any' in AbortSignal && typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timeoutSignal, external]);
  }
  return external;
}

async function readProviderError(response: Response): Promise<string> {
  try {
    const text = await response.text();
    if (!text) return `HTTP ${response.status}`;
    const parsed = JSON.parse(text) as { error?: { message?: string } | string };
    if (typeof parsed.error === 'string') return parsed.error;
    if (parsed.error?.message) return parsed.error.message;
    return text.slice(0, 200);
  } catch {
    return `HTTP ${response.status}`;
  }
}

export function isUnsupportedTemperatureError(detail: string): boolean {
  if (!/\btemperature\b/i.test(detail)) return false;
  return (
    /unsupported\s+(?:value|parameter)/i.test(detail) ||
    /(?:does\s+not|doesn't|not)\s+support/i.test(detail) ||
    /only\s+(?:the\s+)?default/i.test(detail) ||
    /may\s+only\s+be\s+set\s+to\s+1/i.test(detail)
  );
}

async function sendChatCompletionRequest(
  config: ResolvedAiConfig,
  payload: {
    messages: AiChatMessage[];
    temperature: number | null;
    jsonMode?: boolean;
    stream?: boolean;
  },
  signal?: AbortSignal,
): Promise<Response> {
  const url = `${config.baseUrl}/chat/completions`;
  const headers = buildAiRequestHeaders(config);
  const requestSignal = combineSignals(config.timeoutMs, signal);

  const buildBody = (includeTemperature: boolean): string =>
    JSON.stringify({
      model: config.model,
      messages: payload.messages,
      ...(includeTemperature && payload.temperature !== null
        ? { temperature: payload.temperature }
        : {}),
      ...(config.reasoningEffort ? { reasoning_effort: config.reasoningEffort } : {}),
      ...(payload.jsonMode ? { response_format: { type: 'json_object' } } : {}),
      ...(payload.stream ? { stream: true } : {}),
    });

  const performFetch = async (includeTemperature: boolean): Promise<Response> => {
    try {
      return await fetch(url, {
        method: 'POST',
        headers,
        body: buildBody(includeTemperature),
        signal: requestSignal,
      });
    } catch (error) {
      if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
        throw new AppError(504, 'AI_TIMEOUT', 'Yêu cầu tới AI quá thời gian chờ hoặc đã bị hủy.');
      }
      throw new AppError(
        502,
        'AI_PROVIDER_ERROR',
        'Không thể kết nối tới nhà cung cấp AI. Kiểm tra Base URL và kết nối mạng.',
      );
    }
  };

  const hasTemperature = payload.temperature !== null;
  let response = await performFetch(hasTemperature);
  if (!response.ok) {
    const detail = await readProviderError(response);
    if (response.status === 400 && hasTemperature && isUnsupportedTemperatureError(detail)) {
      response = await performFetch(false);
      if (!response.ok) {
        const retryDetail = await readProviderError(response);
        throw new AppError(
          502,
          'AI_PROVIDER_ERROR',
          `Nhà cung cấp AI trả lỗi (${response.status}): ${retryDetail}`,
        );
      }
      return response;
    }
    throw new AppError(
      502,
      'AI_PROVIDER_ERROR',
      `Nhà cung cấp AI trả lỗi (${response.status}): ${detail}`,
    );
  }

  return response;
}

const defaultProvider: AiProvider = {
  async complete({ messages, jsonMode = false, temperature, signal, config: passedConfig }) {
    const config = passedConfig ?? resolveEnvAiConfig();
    assertAiConfigured(config);
    const effectiveTemperature = temperature !== undefined ? temperature : config.temperature;
    const response = await sendChatCompletionRequest(
      config,
      { messages, temperature: effectiveTemperature, jsonMode },
      signal,
    );

    const payload = (await response.json()) as {
      choices?: { message?: { content?: string | null } }[];
    };
    const content = payload.choices?.[0]?.message?.content;
    if (!content || typeof content !== 'string') {
      throw new AppError(502, 'AI_INVALID_OUTPUT', 'Nhà cung cấp AI trả về nội dung rỗng.');
    }
    return content;
  },

  async *stream({ messages, temperature, signal, config: passedConfig }) {
    const config = passedConfig ?? resolveEnvAiConfig();
    assertAiConfigured(config);
    const effectiveTemperature = temperature !== undefined ? temperature : config.temperature;
    const response = await sendChatCompletionRequest(
      config,
      { messages, temperature: effectiveTemperature, stream: true },
      signal,
    );

    if (!response.body) {
      throw new AppError(502, 'AI_INVALID_OUTPUT', 'Nhà cung cấp AI không hỗ trợ stream.');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data:')) continue;
          const data = trimmed.slice(5).trim();
          if (data === '[DONE]') return;
          try {
            const parsed = JSON.parse(data) as {
              choices?: { delta?: { content?: string | null }; message?: { content?: string | null } }[];
            };
            const chunk =
              parsed.choices?.[0]?.delta?.content ?? parsed.choices?.[0]?.message?.content ?? '';
            if (chunk) yield chunk;
          } catch {
            // Ignore malformed SSE keep-alive lines
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  },
};

let activeProvider: AiProvider = defaultProvider;

export function setAiProviderForTests(provider: AiProvider | null): void {
  activeProvider = provider ?? defaultProvider;
}

export async function getAiStatus(db: AppDb, ownerId: OwnerId = null): Promise<AiStatus> {
  const config = await resolveAiConfig(db, ownerId);
  return {
    enabled: config.enabled,
    model: config.model,
    baseUrl: config.baseUrl,
  };
}

export async function testAiConnection(
  db: AppDb,
  draft?: AiTestRequest,
  signal?: AbortSignal,
  ownerId: OwnerId = null,
): Promise<AiTestResponse> {
  const current = await resolveAiConfig(db, ownerId);
  const config = mergeDraftAiConfig(current, draft);
  assertAiConfigured(config);

  const startedAt = Date.now();
  const reply = await activeProvider.complete({
    config,
    messages: [
      { role: 'system', content: 'You are a connectivity test endpoint. Reply concisely with OK.' },
      { role: 'user', content: 'Ping' },
    ],
    jsonMode: false,
    temperature: config.temperature,
    signal,
  });

  return {
    ok: true,
    latencyMs: Math.max(1, Date.now() - startedAt),
    model: config.model,
    baseUrl: config.baseUrl,
    reply: reply.trim().slice(0, 120),
  };
}

function parseStructuredOutput<S extends z.ZodType>(schema: S, rawText: string): z.infer<S> {
  const cleaned = stripJsonFence(rawText);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(cleaned);
  } catch {
    throw new AppError(
      502,
      'AI_INVALID_OUTPUT',
      'AI trả về dữ liệu không phải JSON hợp lệ. Vui lòng thử lại.',
    );
  }

  const validated = schema.safeParse(parsedJson);
  if (!validated.success) {
    throw new AppError(
      502,
      'AI_INVALID_OUTPUT',
      'AI trả về cấu trúc JSON không khớp schema yêu cầu.',
      validated.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    );
  }
  return validated.data;
}

const interviewReviewOutputSchema = z.object({
  suggestedConfidence: z.number().int().min(1).max(5),
  summary: z.string().min(1).max(1500),
  strengths: z.array(z.string().min(1).max(500)).max(6).default([]),
  missingPoints: z.array(z.string().min(1).max(500)).max(6).default([]),
  improvedAnswer: z.string().min(1).max(4000),
  followUpQuestions: z.array(z.string().min(1).max(500)).min(1).max(5),
});

export async function reviewInterviewAnswer(
  db: AppDb,
  input: AiInterviewReviewRequest,
  ownerId: OwnerId = null,
): Promise<AiInterviewReviewResponse> {
  const config = await resolveAiConfig(db, ownerId);
  assertAiConfigured(config);

  const questionRows = await db
    .select()
    .from(interviewQuestions)
    .where(eq(interviewQuestions.id, input.questionId))
    .limit(1);
  const questionRow = questionRows[0];
  if (!questionRow) {
    throw AppError.notFound('Không tìm thấy câu hỏi phỏng vấn.');
  }

  const topicRows = await db
    .select()
    .from(interviewTopics)
    .where(and(eq(interviewTopics.id, questionRow.topicId), ownerMatch(interviewTopics.userId, ownerId)))
    .limit(1);
  const topicRow = topicRows[0];
  if (!topicRow) {
    throw AppError.notFound('Không tìm thấy chủ đề phỏng vấn.');
  }

  const siblingQuestions = await db
    .select({
      questionVi: interviewQuestions.questionVi,
      questionEn: interviewQuestions.questionEn,
    })
    .from(interviewQuestions)
    .where(eq(interviewQuestions.topicId, topicRow.id));

  const settings = serializeSettings(await getSettingsRow(db, ownerId));
  const answerLang: InterviewLang =
    input.answerLang ??
    input.locale ??
    (questionRow.questionVi.trim() || questionRow.answerVi.trim() ? 'vi' : 'en');
  const storedAnswer = answerLang === 'en' ? questionRow.answerEn : questionRow.answerVi;
  const candidateAnswer = (input.answer ?? storedAnswer).trim();
  const resolvedQuestion = getQuestionByLang(questionRow, answerLang).text;
  const feedbackLang = input.locale === 'en' ? 'English' : 'Vietnamese';
  const targetAnswerLangName = answerLang === 'en' ? 'English' : 'Vietnamese';

  const languageInstruction =
    feedbackLang === targetAnswerLangName
      ? `Respond in ${feedbackLang} and return ONLY a valid JSON object matching this exact schema:`
      : `Write "summary", "strengths", and "missingPoints" in ${feedbackLang}, and write "improvedAnswer" and "followUpQuestions" strictly in ${targetAnswerLangName}. Return ONLY a valid JSON object matching this exact schema:`;

  const systemPrompt = [
    `You are a strict, constructive Senior Technical Interviewer evaluating a candidate for the role "${settings.targetRole ?? 'Full-stack / Frontend Web Developer'}" (Level: ${settings.level ?? 'Junior-Middle'}, Experience: ${settings.experienceYears ?? 'unspecified'} years).`,
    languageInstruction,
    `{`,
    `  "suggestedConfidence": number (integer 1-5, where 1 = no answer/very weak, 3 = acceptable basics, 5 = production-ready depth with trade-offs),`,
    `  "summary": string (concise 1-2 sentence evaluation),`,
    `  "strengths": string[] (up to 4 bullet points of what the candidate answered well; empty array if the answer is blank),`,
    `  "missingPoints": string[] (up to 4 key technical concepts, edge cases, or real-world examples missing from the answer),`,
    `  "improvedAnswer": string (a crisp, interview-ready model answer in ${targetAnswerLangName} structured with concept, mechanism, and practical example; format any code snippets with Markdown fenced code blocks like \`\`\`js),`,
    `  "followUpQuestions": string[] (2-3 realistic follow-up questions in ${targetAnswerLangName} an interviewer would ask next, avoiding duplicates of existing questions)`,
    `}`,
  ].join('\n');

  const userPrompt = JSON.stringify({
    topic: topicRow.name,
    category: topicRow.category,
    answerLanguage: targetAnswerLangName,
    question: resolvedQuestion,
    candidateAnswer:
      candidateAnswer ||
      '(Candidate has not written an answer yet — provide key points to cover, suggestedConfidence = 1, and a strong model answer)',
    existingQuestionsInTopic: siblingQuestions.map(
      (row) => getQuestionByLang(row, answerLang).text,
    ),
  });

  const raw = await activeProvider.complete({
    config,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    jsonMode: true,
    temperature: config.temperature,
  });

  const parsed = parseStructuredOutput(interviewReviewOutputSchema, raw);
  return {
    questionId: questionRow.id,
    answerLang,
    suggestedConfidence: parsed.suggestedConfidence,
    summary: parsed.summary,
    strengths: parsed.strengths,
    missingPoints: parsed.missingPoints,
    improvedAnswer: parsed.improvedAnswer,
    followUpQuestions: parsed.followUpQuestions,
  };
}

export const MAX_TOPIC_TRANSLATE_ITEMS = 30;

function isFatalBatchTranslationError(error: unknown): boolean {
  if (!(error instanceof AppError)) return false;
  if (error.code === 'AI_NOT_CONFIGURED') return true;
  if (error.code === 'AI_PROVIDER_ERROR' && /\((401|403)\)/.test(error.message)) {
    return true;
  }
  return false;
}

export async function translateInterviewQuestion(
  db: AppDb,
  input: AiInterviewTranslateRequest,
  signal?: AbortSignal,
  ownerId: OwnerId = null,
): Promise<AiInterviewTranslateResponse> {
  const config = await resolveAiConfig(db, ownerId);
  assertAiConfigured(config);

  const targetLang = input.targetLang;
  const sourceLang = input.sourceLang ?? oppositeInterviewLang(targetLang);
  if (sourceLang === targetLang) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Ngôn ngữ nguồn và ngôn ngữ đích phải khác nhau.');
  }

  const [questionRow] = await db
    .select()
    .from(interviewQuestions)
    .where(eq(interviewQuestions.id, input.questionId))
    .limit(1);
  if (!questionRow) {
    throw AppError.notFound('Không tìm thấy câu hỏi phỏng vấn.');
  }

  const [topicRow] = await db
    .select()
    .from(interviewTopics)
    .where(and(eq(interviewTopics.id, questionRow.topicId), ownerMatch(interviewTopics.userId, ownerId)))
    .limit(1);
  if (!topicRow) {
    throw AppError.notFound('Không tìm thấy chủ đề phỏng vấn.');
  }

  const existingSourceQuestion =
    sourceLang === 'vi' ? questionRow.questionVi : questionRow.questionEn;
  const existingSourceAnswer = sourceLang === 'vi' ? questionRow.answerVi : questionRow.answerEn;
  const existingTargetQuestion =
    targetLang === 'vi' ? questionRow.questionVi : questionRow.questionEn;
  const existingTargetAnswer = targetLang === 'vi' ? questionRow.answerVi : questionRow.answerEn;

  const sourceQuestion = (input.questionText ?? existingSourceQuestion).trim();
  const sourceAnswer = (input.answerText ?? existingSourceAnswer).trim();
  const overwrite = input.overwrite === true;

  const translateQuestion = overwrite
    ? Boolean(sourceQuestion)
    : !existingTargetQuestion.trim() && Boolean(sourceQuestion);
  const translateAnswer = overwrite
    ? Boolean(sourceAnswer)
    : !existingTargetAnswer.trim() && Boolean(sourceAnswer);

  if (!translateQuestion && !translateAnswer) {
    if (!sourceQuestion && !sourceAnswer) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Chưa có nội dung nguồn để dịch.');
    }
    throw new AppError(422, 'VALIDATION_ERROR', 'Phiên bản ngôn ngữ đích đã có đủ nội dung.');
  }

  const settings = serializeSettings(await getSettingsRow(db, ownerId));
  const targetLangName = targetLang === 'en' ? 'English' : 'Vietnamese';
  const sourceLangName = sourceLang === 'en' ? 'English' : 'Vietnamese';

  const styleRules =
    targetLang === 'en'
      ? [
          'Target style (VI -> EN): Write natural, concise, interview-ready spoken English suitable for answering a technical interviewer clearly in 45-90 seconds.',
          'Preserve bullet points, numbered steps, code identifiers, APIs, and technical depth from the source without inventing facts not present in the source.',
          'Preserve Markdown formatting, inline backticks, and fenced code blocks (```lang ... ```) verbatim — keep code syntax intact and only translate prose or code comments when appropriate.',
          'If the source answer contains trailing study notes after a "---" divider (e.g. "Ghi chú:" / "Lưu ý:"), translate them concisely or keep the core answer clean.',
        ]
      : [
          'Target style (EN -> VI): Write natural Vietnamese as spoken by Vietnamese software engineers in technical interviews.',
          'KEEP standard English technical terminology, APIs, and code identifiers untranslated (e.g., Closure, Event Loop, Microtask Queue, Hydration Mismatch, SSR, Debounce, Stale Closure, AbortController, Promise.all) instead of awkward literal Vietnamese translations.',
          'Preserve bullet structure, numbered steps, Markdown formatting, inline backticks, and fenced code blocks (```lang ... ```) intact. If the English source ends with a Vietnamese study note after "---", keep it cleanly without duplication.',
        ];

  const fieldInstructions: string[] = [];
  if (translateQuestion) {
    fieldInstructions.push(
      `  "translatedQuestion": string (required, natural ${targetLangName} translation of sourceQuestion)`,
    );
  } else {
    fieldInstructions.push(`  "translatedQuestion": "" (must be empty string — not requested)`);
  }
  if (translateAnswer) {
    fieldInstructions.push(
      `  "translatedAnswer": string (required, natural ${targetLangName} interview-ready translation of sourceAnswer)`,
    );
  } else {
    fieldInstructions.push(
      `  "translatedAnswer": "" (must be empty string — do NOT invent or generate an answer)`,
    );
  }

  const systemPrompt = [
    `You are a Senior Technical Interview Coach & Bilingual Translator (${sourceLangName} -> ${targetLangName}) preparing a candidate for "${settings.targetRole ?? 'Full-stack / Frontend Web Developer'}" (Level: ${settings.level ?? 'Junior-Middle'}).`,
    ...styleRules,
    'Return ONLY a valid JSON object matching this exact schema:',
    '{',
    ...fieldInstructions,
    '}',
  ].join('\n');

  const userPrompt = JSON.stringify({
    topic: topicRow.name,
    category: topicRow.category,
    sourceLang,
    targetLang,
    requestedFields: {
      question: translateQuestion,
      answer: translateAnswer,
    },
    sourceQuestion: sourceQuestion || null,
    sourceAnswer: sourceAnswer || null,
    existingTargetContext: {
      question: !translateQuestion && existingTargetQuestion.trim() ? existingTargetQuestion : null,
      answer: !translateAnswer && existingTargetAnswer.trim() ? existingTargetAnswer : null,
    },
  });

  const raw = await activeProvider.complete({
    config,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    jsonMode: true,
    temperature: config.temperature,
    signal,
  });

  const outputSchema = z.object({
    translatedQuestion: translateQuestion
      ? z.string().trim().min(1).max(2000)
      : z.string().max(2000).optional().default(''),
    translatedAnswer: translateAnswer
      ? z.string().trim().min(1).max(20000)
      : z.string().max(20000).optional().default(''),
  });

  const parsed = parseStructuredOutput(outputSchema, raw);
  const finalQuestion = translateQuestion ? parsed.translatedQuestion.trim() : existingTargetQuestion;
  const finalAnswer = translateAnswer ? parsed.translatedAnswer.trim() : existingTargetAnswer;
  const updatedFields: ('question' | 'answer')[] = [];
  if (translateQuestion) updatedFields.push('question');
  if (translateAnswer) updatedFields.push('answer');

  let savedQuestion: InterviewQuestion | undefined;
  if (input.save === true) {
    const updates: Partial<typeof interviewQuestions.$inferInsert> = {
      updatedAt: new Date(),
    };
    if (translateQuestion) {
      if (targetLang === 'vi') updates.questionVi = finalQuestion;
      else updates.questionEn = finalQuestion;
    }
    if (translateAnswer) {
      if (targetLang === 'vi') updates.answerVi = finalAnswer;
      else updates.answerEn = finalAnswer;
    }

    const [savedRow] = await db
      .update(interviewQuestions)
      .set(updates)
      .where(eq(interviewQuestions.id, questionRow.id))
      .returning();
    if (savedRow) {
      savedQuestion = serializeInterviewQuestion(savedRow);
    }
  }

  return {
    questionId: questionRow.id,
    sourceLang,
    targetLang,
    translatedQuestion: finalQuestion,
    translatedAnswer: finalAnswer,
    updatedFields,
    saved: input.save === true,
    ...(savedQuestion ? { question: savedQuestion } : {}),
  };
}

export async function* streamTranslateInterviewTopic(
  db: AppDb,
  input: AiInterviewTopicTranslateRequest,
  signal?: AbortSignal,
  ownerId: OwnerId = null,
): AsyncGenerator<AiInterviewTopicTranslateEvent, void, unknown> {
  const config = await resolveAiConfig(db, ownerId);
  assertAiConfigured(config);

  const [topicRow] = await db
    .select({ id: interviewTopics.id })
    .from(interviewTopics)
    .where(and(eq(interviewTopics.id, input.topicId), ownerMatch(interviewTopics.userId, ownerId)))
    .limit(1);
  if (!topicRow) {
    throw AppError.notFound('Không tìm thấy chủ đề phỏng vấn.');
  }

  const allQuestions = await db
    .select()
    .from(interviewQuestions)
    .where(eq(interviewQuestions.topicId, input.topicId))
    .orderBy(asc(interviewQuestions.id));

  const overwrite = input.overwrite === true;
  const sourceLang = oppositeInterviewLang(input.targetLang);

  const eligible = allQuestions.filter((row) => {
    if (overwrite) {
      const srcQ = sourceLang === 'vi' ? row.questionVi : row.questionEn;
      const srcA = sourceLang === 'vi' ? row.answerVi : row.answerEn;
      return Boolean(srcQ.trim() || srcA.trim());
    }
    return needsTranslationTo(row, input.targetLang);
  });

  const skipped = allQuestions.length - eligible.length;
  const batch = eligible.slice(0, MAX_TOPIC_TRANSLATE_ITEMS);
  const remaining = Math.max(0, eligible.length - batch.length);

  yield {
    type: 'start',
    total: batch.length,
    skipped,
    remaining,
  };

  let translated = 0;
  let failed = 0;

  for (let i = 0; i < batch.length; i += 1) {
    if (signal?.aborted) break;
    const row = batch[i]!;
    try {
      const result = await translateInterviewQuestion(
        db,
        {
          questionId: row.id,
          targetLang: input.targetLang,
          save: true,
          overwrite,
        },
        signal,
        ownerId,
      );
      if (result.question) {
        translated += 1;
        yield {
          type: 'progress',
          index: i + 1,
          total: batch.length,
          question: result.question,
        };
      }
    } catch (error) {
      if (signal?.aborted) break;
      if (isFatalBatchTranslationError(error)) {
        throw error;
      }
      failed += 1;
      yield {
        type: 'item_error',
        index: i + 1,
        total: batch.length,
        questionId: row.id,
        message: error instanceof Error ? error.message : 'Không thể dịch câu hỏi.',
      };
    }
  }

  if (!signal?.aborted) {
    yield {
      type: 'done',
      translated,
      failed,
      skipped,
      remaining,
    };
  }
}

export async function translateInterviewTopic(
  db: AppDb,
  input: AiInterviewTopicTranslateRequest,
  signal?: AbortSignal,
  ownerId: OwnerId = null,
): Promise<AiInterviewTopicTranslateResponse> {
  let translated = 0;
  let failed = 0;
  let skipped = 0;
  let remaining = 0;
  const questions: InterviewQuestion[] = [];
  const errors: { questionId: number; message: string }[] = [];

  for await (const event of streamTranslateInterviewTopic(db, input, signal, ownerId)) {
    if (event.type === 'start') {
      skipped = event.skipped;
      remaining = event.remaining;
    } else if (event.type === 'progress') {
      questions.push(event.question);
    } else if (event.type === 'item_error') {
      errors.push({ questionId: event.questionId, message: event.message });
    } else if (event.type === 'done') {
      translated = event.translated;
      failed = event.failed;
      skipped = event.skipped;
      remaining = event.remaining;
    }
  }

  return {
    topicId: input.topicId,
    targetLang: input.targetLang,
    translated,
    failed,
    skipped,
    remaining,
    questions,
    errors,
  };
}

const studyPlanOutputSchema = z.object({
  summary: z.string().min(1).max(1500),
  tasks: z
    .array(
      z.object({
        title: z.string().min(1).max(200),
        description: z.string().max(1000).default(''),
        type: z.enum(TASK_TYPES).default('study'),
        relatedCourseId: z.number().int().positive().nullable().default(null),
        plannedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        estimatedMinutes: z.number().int().min(10).max(480),
        priority: z.enum(PRIORITIES).default('medium'),
      }),
    )
    .min(1)
    .max(10),
});

export async function generateStudyPlan(
  db: AppDb,
  input: AiStudyPlanRequest,
  ownerId: OwnerId = null,
): Promise<AiStudyPlanResponse> {
  const config = await resolveAiConfig(db, ownerId);
  assertAiConfigured(config);

  const settings = serializeSettings(await getSettingsRow(db, ownerId));
  const today = todayInTimezone(settings.timezone);
  const startDate = input.startDate ?? today;
  const days = Math.min(Math.max(input.days ?? 3, 1), 7);

  const [courseBundles, allTasks] = await Promise.all([
    loadCourses(db, undefined, ownerId),
    loadTaskDtos(db, [], ownerId),
  ]);
  const courseSummaries = toCourseSummaries(courseBundles);
  const courseById = new Map(courseSummaries.map((course) => [course.id, course]));

  if (input.courseId !== undefined && input.courseId !== null) {
    if (!courseById.has(input.courseId)) {
      throw AppError.notFound('Không tìm thấy khóa học được chọn.');
    }
  }

  const relevantBundles =
    input.courseId !== undefined && input.courseId !== null
      ? courseBundles.filter((bundle) => bundle.course.id === input.courseId)
      : [
          ...courseBundles.filter((bundle) => bundle.course.status === 'in_progress'),
          ...courseBundles.filter(
            (bundle) =>
              bundle.course.status === 'not_started' &&
              (bundle.course.category === 'A' || bundle.course.category === 'B'),
          ),
        ].slice(0, 5);

  const openTasks = allTasks
    .filter((task) => task.status === 'todo' || task.status === 'in_progress')
    .slice(0, 15);

  const dateWindow = Array.from({ length: days }, (_, index) => addDays(startDate, index));
  const lang = input.locale === 'en' ? 'English' : 'Vietnamese';

  const systemPrompt = [
    `You are a Practical Study Planner Copilot for a developer following the roadmap "Frontend -> Full-stack -> AI-powered Web Developer".`,
    `Generate a concrete, realistic daily task plan across the requested date window (${dateWindow.join(', ')}).`,
    `Respect the user's daily study goal (${settings.dailyGoalMinutes} minutes/day) and break down incomplete course checklist items into verifiable study/practice tasks.`,
    `Do NOT mark anything completed. Only propose new tasks to be reviewed by the user.`,
    `Respond in ${lang} and return ONLY a valid JSON object matching this exact schema:`,
    `{`,
    `  "summary": string (brief explanation of how this plan fits the user's current progress and daily goal),`,
    `  "tasks": [`,
    `    {`,
    `      "title": string (actionable task title, max 120 chars),`,
    `      "description": string (what concrete output/exercise to complete),`,
    `      "type": "study" | "practice" | "project" | "interview" | "application" | "other",`,
    `      "relatedCourseId": number | null (must be one of the provided course IDs or null),`,
    `      "plannedDate": "YYYY-MM-DD" (must be within ${startDate} to ${dateWindow[dateWindow.length - 1]}),`,
    `      "estimatedMinutes": number (integer between 15 and 240),`,
    `      "priority": "low" | "medium" | "high"`,
    `    }`,
    `  ]`,
    `}`,
  ].join('\n');

  const userPrompt = JSON.stringify({
    startDate,
    days,
    dateWindow,
    dailyGoalMinutes: settings.dailyGoalMinutes,
    studyWindow: settings.studyWindow,
    targetRole: settings.targetRole,
    level: settings.level,
    focusNote: input.focusNote?.trim() || null,
    courses: relevantBundles.map((bundle) => ({
      id: bundle.course.id,
      title: bundle.course.title,
      category: bundle.course.category,
      status: bundle.course.status,
      priority: bundle.course.priority,
      incompleteTopics: bundle.topics
        .filter((topic) => !topic.isCompleted)
        .slice(0, 6)
        .map((topic) => ({
          title: topic.title,
          kind: topic.kind,
          description: topic.description,
        })),
    })),
    existingOpenTasks: openTasks.map((task) => ({
      title: task.title,
      plannedDate: task.plannedDate,
      estimatedMinutes: task.estimatedMinutes,
      courseTitle: task.courseTitle,
    })),
  });

  const raw = await activeProvider.complete({
    config,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    jsonMode: true,
    temperature: config.temperature,
  });

  const parsed = parseStructuredOutput(studyPlanOutputSchema, raw);
  const validDates = new Set(dateWindow);

  const normalizedTasks: AiSuggestedTask[] = parsed.tasks.map((task) => {
    const matchedCourse =
      task.relatedCourseId !== null ? courseById.get(task.relatedCourseId) ?? null : null;
    const plannedDate = validDates.has(task.plannedDate) ? task.plannedDate : startDate;
    return {
      title: task.title.trim(),
      description: task.description.trim(),
      type: task.type,
      relatedCourseId: matchedCourse ? matchedCourse.id : null,
      courseTitle: matchedCourse ? matchedCourse.title : null,
      plannedDate,
      estimatedMinutes: Math.min(Math.max(Math.round(task.estimatedMinutes), 15), 240),
      priority: task.priority,
    };
  });

  return {
    summary: parsed.summary,
    tasks: normalizedTasks,
  };
}

async function buildCoachingMessages(
  db: AppDb,
  input: AiWeeklyCoachRequest,
  ownerId: OwnerId = null,
): Promise<AiChatMessage[]> {
  const [dashboard, courseBundles] = await Promise.all([
    buildDashboard(db, ownerId),
    loadCourses(db, undefined, ownerId),
  ]);
  const activeCourses = courseBundles
    .filter((bundle) => bundle.course.status === 'in_progress')
    .map((bundle) => ({
      title: bundle.course.title,
      category: bundle.course.category,
      studyMinutes: bundle.studyMinutes,
      completedTopics: bundle.topics.filter((t) => t.isCompleted).length,
      totalTopics: bundle.topics.length,
      nextTopics: bundle.topics
        .filter((t) => !t.isCompleted)
        .slice(0, 3)
        .map((t) => t.title),
    }));

  const lang = input.locale === 'en' ? 'English' : 'Vietnamese';

  const systemPrompt = [
    `You are an honest, data-driven Engineering Career & Study Coach for the user's personal "Learning Road" tracker.`,
    `Analyze ONLY the real metrics provided below. Never invent fake progress or assume a course is done if its status is not completed.`,
    `Write a concise, actionable Markdown report in ${lang} structured into 3 short sections:`,
    `1. **Đánh giá nhịp độ & Tiến độ thật** (Current Momentum & Bottlenecks based on actual study minutes vs goals, streak, and overdue tasks)`,
    `2. **Trọng tâm ưu tiên tiếp theo** (Top 2-3 highest-leverage actions across Group A/B courses, portfolio features, or interview prep)`,
    `3. **Chiến thuật tìm việc & Phỏng vấn** (Concrete advice tailored to their target role "${dashboard.settings.targetRole ?? 'Full-stack / AI-powered Web Developer'}" and current job funnel).`,
  ].join('\n');

  const userPrompt = JSON.stringify({
    today: dashboard.today,
    focusNote: input.focusNote?.trim() || null,
    profile: {
      level: dashboard.settings.level,
      targetRole: dashboard.settings.targetRole,
      experienceYears: dashboard.settings.experienceYears,
      dailyGoalMinutes: dashboard.settings.dailyGoalMinutes,
      weeklyGoalMinutes: dashboard.settings.weeklyGoalMinutes,
    },
    roadmap: dashboard.roadmap,
    study: dashboard.study,
    tasks: {
      openCount: dashboard.tasks.openCount,
      completedToday: dashboard.tasks.completedToday,
      weekCompleted: dashboard.tasks.weekCompleted,
      todayTasks: dashboard.tasks.today.map((t) => ({
        title: t.title,
        status: t.status,
        estimatedMinutes: t.estimatedMinutes,
      })),
      overdueTasks: dashboard.tasks.overdue.slice(0, 8).map((t) => ({
        title: t.title,
        plannedDate: t.plannedDate,
        courseTitle: t.courseTitle,
      })),
    },
    activeCourses,
    portfolio: dashboard.projects,
    interview: dashboard.interview,
    jobs: {
      total: dashboard.jobs.total,
      byStatus: dashboard.jobs.byStatus,
      dueFollowUpsCount: dashboard.jobs.followUps.length,
    },
  });

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];
}

export async function generateWeeklyCoaching(
  db: AppDb,
  input: AiWeeklyCoachRequest,
  signal?: AbortSignal,
  ownerId: OwnerId = null,
): Promise<AiWeeklyCoachResponse> {
  const config = await resolveAiConfig(db, ownerId);
  assertAiConfigured(config);
  const messages = await buildCoachingMessages(db, input, ownerId);
  const markdown = await activeProvider.complete({
    config,
    messages,
    jsonMode: false,
    temperature: config.temperature,
    signal,
  });
  return {
    markdown: markdown.trim(),
    generatedAt: new Date().toISOString(),
  };
}

export async function* streamWeeklyCoaching(
  db: AppDb,
  input: AiWeeklyCoachRequest,
  signal?: AbortSignal,
  ownerId: OwnerId = null,
): AsyncGenerator<string, void, unknown> {
  const config = await resolveAiConfig(db, ownerId);
  assertAiConfigured(config);
  const messages = await buildCoachingMessages(db, input, ownerId);
  for await (const chunk of activeProvider.stream({
    config,
    messages,
    temperature: config.temperature,
    signal,
  })) {
    yield chunk;
  }
}
