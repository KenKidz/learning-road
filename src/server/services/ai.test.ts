import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { PGlite } from '@electric-sql/pglite';
import { closeTestDb, createTestDb, type AppDb } from '../db/client';
import { seedDatabase } from '../db/seed';
import { interviewQuestions, interviewTopics } from '../db/schema';
import { resetAiSettings, updateAiSettings } from './ai-settings';
import {
  isUnsupportedTemperatureError,
  reviewInterviewAnswer,
  setAiProviderForTests,
  streamTranslateInterviewTopic,
  streamWeeklyCoaching,
  testAiConnection,
  translateInterviewQuestion,
} from './ai';

let db: AppDb;
let sampleQuestionId: number;

beforeAll(async () => {
  db = await createTestDb();
  await seedDatabase(db);
  const [question] = await db.select({ id: interviewQuestions.id }).from(interviewQuestions).limit(1);
  sampleQuestionId = question!.id;
});

afterEach(async () => {
  vi.unstubAllGlobals();
  setAiProviderForTests(null);
  await resetAiSettings(db);
});

afterAll(async () => {
  await closeTestDb();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`),
        );
      }
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('isUnsupportedTemperatureError', () => {
  it('matches provider errors where only default temperature is supported', () => {
    expect(
      isUnsupportedTemperatureError(
        "Unsupported value: 'temperature' does not support 0.25 with this model. Only the default (1) value is supported.",
      ),
    ).toBe(true);
    expect(
      isUnsupportedTemperatureError("Unsupported parameter: 'temperature' is not supported with this model."),
    ).toBe(true);
    expect(
      isUnsupportedTemperatureError('temperature may only be set to 1 when thinking is enabled'),
    ).toBe(true);
  });

  it('ignores unrelated or range errors', () => {
    expect(isUnsupportedTemperatureError('temperature must be between 0 and 1')).toBe(false);
    expect(isUnsupportedTemperatureError("Unsupported parameter: 'reasoning_effort'")).toBe(false);
  });
});

describe('AI request temperature handling', () => {
  it('omits temperature by default when unset in settings and env', async () => {
    const previousTemp = process.env.AI_TEMPERATURE;
    delete process.env.AI_TEMPERATURE;

    const capturedBodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return jsonResponse({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  suggestedConfidence: 4,
                  summary: 'Good explanation.',
                  strengths: ['Clear'],
                  missingPoints: ['Edge cases'],
                  improvedAnswer: 'Improved answer.',
                  followUpQuestions: ['Follow up?'],
                }),
              },
            },
          ],
        });
      }),
    );

    try {
      await updateAiSettings(db, {
        apiKey: 'sk-test-key',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-5-mini',
        temperature: null,
      });

      const result = await reviewInterviewAnswer(db, {
        questionId: sampleQuestionId,
        answer: 'Closures capture lexical scope.',
      });

      expect(result.suggestedConfidence).toBe(4);
      expect(capturedBodies).toHaveLength(1);
      expect('temperature' in capturedBodies[0]!).toBe(false);
    } finally {
      if (previousTemp !== undefined) process.env.AI_TEMPERATURE = previousTemp;
    }
  });

  it('sends configured temperature including 0 in completion and stream requests', async () => {
    const capturedBodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        capturedBodies.push(body);
        if (body.stream) {
          return sseResponse(['Hello ', 'world']);
        }
        return jsonResponse({ choices: [{ message: { content: 'OK' } }] });
      }),
    );

    await updateAiSettings(db, {
      apiKey: 'sk-test-key',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      temperature: 0,
    });

    await testAiConnection(db);
    const chunks: string[] = [];
    for await (const chunk of streamWeeklyCoaching(db, {})) {
      chunks.push(chunk);
    }

    expect(chunks.join('')).toBe('Hello world');
    expect(capturedBodies).toHaveLength(2);
    expect(capturedBodies[0]!.temperature).toBe(0);
    expect(capturedBodies[1]!.temperature).toBe(0);
  });

  it('retries without temperature when provider rejects custom temperature with 400 (complete & stream)', async () => {
    const capturedBodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        capturedBodies.push(body);
        if ('temperature' in body && body.temperature !== 1) {
          return jsonResponse(
            {
              error: {
                message:
                  "Unsupported value: 'temperature' does not support 0.25 with this model. Only the default (1) value is supported.",
              },
            },
            400,
          );
        }
        if (body.stream) {
          return sseResponse(['Streamed OK']);
        }
        return jsonResponse({ choices: [{ message: { content: 'OK' } }] });
      }),
    );

    await updateAiSettings(db, {
      apiKey: 'sk-test-key',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5-mini',
      temperature: 0.25,
    });

    const testResult = await testAiConnection(db);
    expect(testResult.ok).toBe(true);

    const chunks: string[] = [];
    for await (const chunk of streamWeeklyCoaching(db, {})) {
      chunks.push(chunk);
    }
    expect(chunks.join('')).toBe('Streamed OK');

    expect(capturedBodies).toHaveLength(4);
    expect(capturedBodies[0]!.temperature).toBe(0.25);
    expect('temperature' in capturedBodies[1]!).toBe(false);
    expect(capturedBodies[2]!.temperature).toBe(0.25);
    expect('temperature' in capturedBodies[3]!).toBe(false);
  });

  it('does not retry on unrelated 400 errors', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ error: { message: 'temperature must be between 0 and 1' } }, 400),
    );
    vi.stubGlobal('fetch', fetchMock);

    await updateAiSettings(db, {
      apiKey: 'sk-test-key',
      baseUrl: 'https://api.openai.com/v1',
      model: 'claude-sonnet',
      temperature: 1.5,
    });

    await expect(testAiConnection(db)).rejects.toThrow('temperature must be between 0 and 1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('bilingual interview translation & review', () => {
  it('translates VI -> EN, EN -> VI, respects empty answers, and preserves partial rows when overwrite=false', async () => {
    await updateAiSettings(db, {
      apiKey: 'sk-test-key',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    });

    const [topic] = await db
      .insert(interviewTopics)
      .values({ name: 'Bilingual Test Topic', category: 'Frontend', status: 'reviewing' })
      .returning();

    // 1. VI-only question with answer
    const [viOnly] = await db
      .insert(interviewQuestions)
      .values({
        topicId: topic!.id,
        questionVi: 'Closure là gì?',
        answerVi: 'Closure ghi nhớ lexical scope.',
      })
      .returning();

    // 2. Unanswered VI question (answer must NOT be fabricated)
    const [unanswered] = await db
      .insert(interviewQuestions)
      .values({
        topicId: topic!.id,
        questionVi: 'Hoisting hoạt động thế nào?',
        answerVi: '',
      })
      .returning();

    // 3. Partial row A: EN answer already hand-written, EN question missing
    const [partialAnswerExists] = await db
      .insert(interviewQuestions)
      .values({
        topicId: topic!.id,
        questionVi: 'Event Loop là gì?',
        answerVi: 'Event Loop điều phối call stack và queue.',
        questionEn: '',
        answerEn: 'My custom hand-written EN answer.',
      })
      .returning();

    // 4. Partial row B: EN question exists, EN answer missing
    const [partialQuestionExists] = await db
      .insert(interviewQuestions)
      .values({
        topicId: topic!.id,
        questionVi: 'Debounce khác Throttle ở điểm nào?',
        answerVi: 'Debounce trì hoãn, Throttle giới hạn tần suất.',
        questionEn: 'Custom EN question: Debounce vs Throttle?',
        answerEn: '',
      })
      .returning();

    const capturedPayloads: Record<string, unknown>[] = [];
    setAiProviderForTests({
      async complete({ messages }) {
        const userMsg = JSON.parse(messages.find((m) => m.role === 'user')!.content) as Record<
          string,
          unknown
        >;
        capturedPayloads.push(userMsg);
        const reqFields = userMsg.requestedFields as { question: boolean; answer: boolean };
        return JSON.stringify({
          translatedQuestion: reqFields.question ? `EN(${String(userMsg.sourceQuestion)})` : '',
          translatedAnswer: reqFields.answer ? `EN_ANS(${String(userMsg.sourceAnswer)})` : 'SHOULD_BE_IGNORED',
        });
      },
      async *stream() {
        yield '';
      },
    });

    try {
      // Translate VI -> EN with save=true
      const res1 = await translateInterviewQuestion(db, {
        questionId: viOnly!.id,
        targetLang: 'en',
        save: true,
      });
      expect(res1.saved).toBe(true);
      expect(res1.updatedFields).toEqual(['question', 'answer']);
      expect(res1.translatedQuestion).toBe('EN(Closure là gì?)');
      expect(res1.translatedAnswer).toBe('EN_ANS(Closure ghi nhớ lexical scope.)');
      expect(res1.question?.questionEn).toBe('EN(Closure là gì?)');
      expect(res1.question?.answerEn).toBe('EN_ANS(Closure ghi nhớ lexical scope.)');

      // Re-translating complete target with overwrite=false throws 422
      await expect(
        translateInterviewQuestion(db, { questionId: viOnly!.id, targetLang: 'en', overwrite: false }),
      ).rejects.toThrow('đã có đủ nội dung');

      // Preview re-translate with save=false, overwrite=true does NOT mutate DB
      const preview = await translateInterviewQuestion(db, {
        questionId: viOnly!.id,
        targetLang: 'en',
        questionText: 'Draft VI question',
        answerText: 'Draft VI answer',
        save: false,
        overwrite: true,
      });
      expect(preview.saved).toBe(false);
      expect(preview.translatedQuestion).toBe('EN(Draft VI question)');
      const [afterPreview] = await db
        .select()
        .from(interviewQuestions)
        .where(eq(interviewQuestions.id, viOnly!.id));
      expect(afterPreview?.questionEn).toBe('EN(Closure là gì?)');

      // Unanswered question must NOT fabricate an answer
      const resUnanswered = await translateInterviewQuestion(db, {
        questionId: unanswered!.id,
        targetLang: 'en',
        save: true,
      });
      expect(resUnanswered.updatedFields).toEqual(['question']);
      expect(resUnanswered.translatedQuestion).toBe('EN(Hoisting hoạt động thế nào?)');
      expect(resUnanswered.translatedAnswer).toBe('');
      expect(resUnanswered.question?.answerEn).toBe('');

      // Partial row A: fills ONLY questionEn, preserves hand-written answerEn
      const resPartialA = await translateInterviewQuestion(db, {
        questionId: partialAnswerExists!.id,
        targetLang: 'en',
        save: true,
        overwrite: false,
      });
      expect(resPartialA.updatedFields).toEqual(['question']);
      expect(resPartialA.question?.questionEn).toBe('EN(Event Loop là gì?)');
      expect(resPartialA.question?.answerEn).toBe('My custom hand-written EN answer.');

      // Partial row B: fills ONLY answerEn, preserves custom questionEn
      const resPartialB = await translateInterviewQuestion(db, {
        questionId: partialQuestionExists!.id,
        targetLang: 'en',
        save: true,
        overwrite: false,
      });
      expect(resPartialB.updatedFields).toEqual(['answer']);
      expect(resPartialB.question?.questionEn).toBe('Custom EN question: Debounce vs Throttle?');
      expect(resPartialB.question?.answerEn).toBe(
        'EN_ANS(Debounce trì hoãn, Throttle giới hạn tần suất.)',
      );
    } finally {
      await db.delete(interviewTopics).where(eq(interviewTopics.id, topic!.id));
    }
  });

  it('streams topic batch translation, skips complete rows, handles item errors, and supports abort', async () => {
    await updateAiSettings(db, {
      apiKey: 'sk-test-key',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    });

    const [topic] = await db
      .insert(interviewTopics)
      .values({ name: 'Batch Topic Test', category: 'Backend', status: 'reviewing' })
      .returning();

    const [alreadyComplete, q1, q2, q3] = await db
      .insert(interviewQuestions)
      .values([
        {
          topicId: topic!.id,
          questionVi: 'Đã đủ 2 bản',
          questionEn: 'Already complete',
          answerVi: 'Trả lời VI',
          answerEn: 'Answer EN',
        },
        {
          topicId: topic!.id,
          questionVi: 'Câu 1',
          answerVi: 'Đáp án 1',
        },
        {
          topicId: topic!.id,
          questionVi: 'Câu 2 lỗi JSON',
          answerVi: 'Đáp án 2',
        },
        {
          topicId: topic!.id,
          questionVi: 'Câu 3',
          answerVi: 'Đáp án 3',
        },
      ])
      .returning();

    expect(alreadyComplete).toBeTruthy();

    let callCount = 0;
    setAiProviderForTests({
      async complete({ messages }) {
        callCount += 1;
        const userMsg = JSON.parse(messages.find((m) => m.role === 'user')!.content) as {
          sourceQuestion: string;
          sourceAnswer: string;
        };
        if (userMsg.sourceQuestion.includes('lỗi JSON')) {
          return 'not-json';
        }
        return JSON.stringify({
          translatedQuestion: `EN: ${userMsg.sourceQuestion}`,
          translatedAnswer: `EN: ${userMsg.sourceAnswer}`,
        });
      },
      async *stream() {
        yield '';
      },
    });

    try {
      const events = [];
      for await (const ev of streamTranslateInterviewTopic(db, {
        topicId: topic!.id,
        targetLang: 'en',
        overwrite: false,
      })) {
        events.push(ev);
      }

      expect(callCount).toBe(3); // skipped alreadyComplete
      expect(events[0]).toEqual({ type: 'start', total: 3, skipped: 1, remaining: 0 });
      expect(events.filter((e) => e.type === 'progress')).toHaveLength(2);
      expect(events.filter((e) => e.type === 'item_error')).toHaveLength(1);
      expect(events[events.length - 1]).toEqual({
        type: 'done',
        translated: 2,
        failed: 1,
        skipped: 1,
        remaining: 0,
      });

      const [savedQ1] = await db.select().from(interviewQuestions).where(eq(interviewQuestions.id, q1!.id));
      const [savedQ2] = await db.select().from(interviewQuestions).where(eq(interviewQuestions.id, q2!.id));
      const [savedQ3] = await db.select().from(interviewQuestions).where(eq(interviewQuestions.id, q3!.id));
      expect(savedQ1?.questionEn).toBe('EN: Câu 1');
      expect(savedQ2?.questionEn).toBe('');
      expect(savedQ3?.questionEn).toBe('EN: Câu 3');

      // Test AbortController stopping mid-batch while preserving saved first item
      await db
        .update(interviewQuestions)
        .set({ questionEn: '', answerEn: '' })
        .where(eq(interviewQuestions.topicId, topic!.id));

      const controller = new AbortController();
      const abortEvents = [];
      for await (const ev of streamTranslateInterviewTopic(
        db,
        { topicId: topic!.id, targetLang: 'en', overwrite: false },
        controller.signal,
      )) {
        abortEvents.push(ev);
        if (ev.type === 'progress') {
          controller.abort();
        }
      }
      expect(abortEvents.filter((e) => e.type === 'progress')).toHaveLength(1);
      expect(abortEvents.some((e) => e.type === 'done')).toBe(false);
    } finally {
      await db.delete(interviewTopics).where(eq(interviewTopics.id, topic!.id));
    }
  });

  it('supports answerLang independently from UI locale in reviewInterviewAnswer', async () => {
    await updateAiSettings(db, {
      apiKey: 'sk-test-key',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    });

    let capturedSystem = '';
    setAiProviderForTests({
      async complete({ messages }) {
        capturedSystem = messages.find((m) => m.role === 'system')?.content ?? '';
        return JSON.stringify({
          suggestedConfidence: 4,
          summary: 'Trả lời tiếng Anh khá rõ ràng.',
          strengths: ['Đúng trọng tâm'],
          missingPoints: ['Thiếu ví dụ thực tế'],
          improvedAnswer: 'A closure captures its lexical scope even after the outer function returns.',
          followUpQuestions: ['How can closures cause memory leaks in SPAs?'],
        });
      },
      async *stream() {
        yield '';
      },
    });

    const result = await reviewInterviewAnswer(db, {
      questionId: sampleQuestionId,
      answer: 'Closures remember outer variables.',
      answerLang: 'en',
      locale: 'vi',
    });

    expect(result.answerLang).toBe('en');
    expect(capturedSystem).toContain('Vietnamese');
    expect(capturedSystem).toContain('strictly in English');
  });

  it('migrates legacy single-column interview_questions accurately via 0001 SQL migration', async () => {
    const client = new PGlite();
    await client.waitReady;
    try {
      const sql0 = fs.readFileSync(
        path.resolve(process.cwd(), 'drizzle/0000_fluffy_thena.sql'),
        'utf8',
      );
      const sql1 = fs.readFileSync(
        path.resolve(process.cwd(), 'drizzle/0001_bilingual_interview_questions.sql'),
        'utf8',
      );

      for (const stmt of sql0.split('--> statement-breakpoint')) {
        if (stmt.trim()) await client.exec(stmt);
      }

      await client.exec(
        `INSERT INTO interview_topics (name, category) VALUES ('Migration Topic', 'Frontend')`,
      );
      await client.query(
        `INSERT INTO interview_questions (topic_id, question, answer) VALUES
          (1, $1, $2),
          (1, $3, $4),
          (1, $5, $6),
          (1, $7, $8)`,
        [
          'Giải thích Closure?',
          'Closure là hàm giữ phạm vi từ vựng.',
          'What is Pinia?',
          'Pinia is a state management library for Vue.',
          'Tell me about yourself.',
          'Hello, I am a web developer.\n\n---\nGhi chú: Nói tự nhiên trong 1 phút.',
          'CORS?',
          'CORS kiểm soát chia sẻ tài nguyên khác nguồn.',
        ],
      );

      for (const stmt of sql1.split('--> statement-breakpoint')) {
        if (stmt.trim()) await client.exec(stmt);
      }

      const rows = (
        await client.query<{
          question_vi: string;
          question_en: string;
          answer_vi: string;
          answer_en: string;
        }>(
          `SELECT question_vi, question_en, answer_vi, answer_en FROM interview_questions ORDER BY id ASC`,
        )
      ).rows;

      expect(rows).toEqual([
        {
          question_vi: 'Giải thích Closure?',
          question_en: '',
          answer_vi: 'Closure là hàm giữ phạm vi từ vựng.',
          answer_en: '',
        },
        {
          question_vi: '',
          question_en: 'What is Pinia?',
          answer_vi: '',
          answer_en: 'Pinia is a state management library for Vue.',
        },
        {
          question_vi: '',
          question_en: 'Tell me about yourself.',
          answer_vi: '',
          answer_en: 'Hello, I am a web developer.\n\n---\nGhi chú: Nói tự nhiên trong 1 phút.',
        },
        {
          question_vi: 'CORS?',
          question_en: '',
          answer_vi: 'CORS kiểm soát chia sẻ tài nguyên khác nguồn.',
          answer_en: '',
        },
      ]);
    } finally {
      await client.close();
    }
  });
});
