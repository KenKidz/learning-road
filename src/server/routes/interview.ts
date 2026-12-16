import { Router } from 'express';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { detectInterviewLang, splitSingleLangFields } from '../../shared/interview-lang';
import type { AppDb } from '../db/client';
import { interviewChecklist, interviewQuestions, interviewTopics } from '../db/schema';
import { asyncHandler } from '../lib/async-handler';
import { AppError } from '../lib/errors';
import { getOwnerId, ownerMatch, type OwnerId } from '../lib/owner';
import { parseInput } from '../lib/validate';
import {
  serializeInterviewChecklist,
  serializeInterviewQuestion,
  serializeInterviewTopic,
} from '../services/serializers';
import {
  interviewChecklistCreateSchema,
  interviewChecklistUpdateSchema,
  interviewQuestionCreateSchema,
  interviewQuestionUpdateSchema,
  interviewTopicCreateSchema,
  interviewTopicUpdateSchema,
} from './schemas';
import { idParam, toDate } from './helpers';

async function assertTopicExists(db: AppDb, id: number, ownerId: OwnerId): Promise<void> {
  const rows = await db
    .select({ id: interviewTopics.id })
    .from(interviewTopics)
    .where(and(eq(interviewTopics.id, id), ownerMatch(interviewTopics.userId, ownerId)))
    .limit(1);
  if (rows.length === 0) throw AppError.notFound('Không tìm thấy chủ đề phỏng vấn.');
}

async function assertQuestionOwned(db: AppDb, questionId: number, ownerId: OwnerId) {
  const rows = await db
    .select({ question: interviewQuestions })
    .from(interviewQuestions)
    .innerJoin(interviewTopics, eq(interviewQuestions.topicId, interviewTopics.id))
    .where(and(eq(interviewQuestions.id, questionId), ownerMatch(interviewTopics.userId, ownerId)))
    .limit(1);
  const existing = rows[0]?.question;
  if (!existing) throw AppError.notFound('Không tìm thấy câu hỏi.');
  return existing;
}

export function interviewRouter(db: AppDb): Router {
  const router = Router();

  router.get(
    '/',
    asyncHandler(async (_req, res) => {
      const ownerId = getOwnerId(res);
      const [topicRows, checklistRows] = await Promise.all([
        db
          .select()
          .from(interviewTopics)
          .where(ownerMatch(interviewTopics.userId, ownerId))
          .orderBy(asc(interviewTopics.sortOrder), asc(interviewTopics.id)),
        db
          .select()
          .from(interviewChecklist)
          .where(ownerMatch(interviewChecklist.userId, ownerId))
          .orderBy(asc(interviewChecklist.sortOrder), asc(interviewChecklist.id)),
      ]);
      const topicIds = topicRows.map((t) => t.id);
      const questionRows = topicIds.length
        ? await db
            .select()
            .from(interviewQuestions)
            .where(inArray(interviewQuestions.topicId, topicIds))
            .orderBy(asc(interviewQuestions.id))
        : [];

      res.json({
        topics: topicRows.map((topic) =>
          serializeInterviewTopic(
            topic,
            questionRows.filter((question) => question.topicId === topic.id),
          ),
        ),
        checklist: checklistRows.map(serializeInterviewChecklist),
      });
    }),
  );

  router.post(
    '/topics',
    asyncHandler(async (req, res) => {
      const ownerId = getOwnerId(res);
      const input = parseInput(interviewTopicCreateSchema, req.body);
      const [row] = await db
        .insert(interviewTopics)
        .values({
          userId: ownerId,
          name: input.name,
          category: input.category,
          status: input.status,
          notes: input.notes,
          lastReviewedAt: toDate(input.lastReviewedAt),
          sortOrder: input.sortOrder,
          isSeeded: false,
        })
        .returning();
      if (!row) throw new Error('Failed to insert interview topic');
      res.status(201).json(serializeInterviewTopic(row, []));
    }),
  );

  router.patch(
    '/topics/:id',
    asyncHandler(async (req, res) => {
      const ownerId = getOwnerId(res);
      const id = idParam(req.params.id);
      await assertTopicExists(db, id, ownerId);
      const input = parseInput(interviewTopicUpdateSchema, req.body);
      const updates: Partial<typeof interviewTopics.$inferInsert> = { updatedAt: new Date() };
      if (input.name !== undefined) updates.name = input.name;
      if (input.category !== undefined) updates.category = input.category;
      if (input.notes !== undefined) updates.notes = input.notes;
      if (input.sortOrder !== undefined) updates.sortOrder = input.sortOrder;
      if (input.status !== undefined) {
        updates.status = input.status;
        if (input.status !== 'not_reviewed' && input.lastReviewedAt === undefined) {
          updates.lastReviewedAt = new Date();
        }
      }
      if (input.lastReviewedAt !== undefined) updates.lastReviewedAt = toDate(input.lastReviewedAt);

      const [row] = await db
        .update(interviewTopics)
        .set(updates)
        .where(and(eq(interviewTopics.id, id), ownerMatch(interviewTopics.userId, ownerId)))
        .returning();
      if (!row) throw new Error('Failed to update interview topic');
      const questionRows = await db
        .select()
        .from(interviewQuestions)
        .where(eq(interviewQuestions.topicId, id));
      res.json(serializeInterviewTopic(row, questionRows));
    }),
  );

  router.delete(
    '/topics/:id',
    asyncHandler(async (req, res) => {
      const ownerId = getOwnerId(res);
      const id = idParam(req.params.id);
      const [deleted] = await db
        .delete(interviewTopics)
        .where(and(eq(interviewTopics.id, id), ownerMatch(interviewTopics.userId, ownerId)))
        .returning({ id: interviewTopics.id });
      if (!deleted) throw AppError.notFound('Không tìm thấy chủ đề phỏng vấn.');
      res.status(204).end();
    }),
  );

  router.post(
    '/topics/:id/questions',
    asyncHandler(async (req, res) => {
      const topicId = idParam(req.params.id);
      await assertTopicExists(db, topicId, getOwnerId(res));
      const input = parseInput(interviewQuestionCreateSchema, req.body);

      const hasExplicitBilingualQuestion =
        input.questionVi !== undefined || input.questionEn !== undefined;
      const baseFields = hasExplicitBilingualQuestion
        ? {
            questionVi: input.questionVi ?? '',
            questionEn: input.questionEn ?? '',
            answerVi: input.answerVi ?? '',
            answerEn: input.answerEn ?? '',
          }
        : splitSingleLangFields(input.question ?? '', input.answer ?? '', input.lang);

      const questionVi = input.questionVi !== undefined ? input.questionVi : baseFields.questionVi;
      const questionEn = input.questionEn !== undefined ? input.questionEn : baseFields.questionEn;
      const answerVi = input.answerVi !== undefined ? input.answerVi : baseFields.answerVi;
      const answerEn = input.answerEn !== undefined ? input.answerEn : baseFields.answerEn;

      if (!questionVi.trim() && !questionEn.trim()) {
        throw new AppError(422, 'VALIDATION_ERROR', 'Cần có ít nhất một phiên bản câu hỏi (VI hoặc EN).');
      }

      const [row] = await db
        .insert(interviewQuestions)
        .values({
          topicId,
          questionVi,
          questionEn,
          answerVi,
          answerEn,
          confidenceLevel: input.confidenceLevel,
          lastReviewedAt: toDate(input.lastReviewedAt),
        })
        .returning();
      if (!row) throw new Error('Failed to insert interview question');
      res.status(201).json(serializeInterviewQuestion(row));
    }),
  );

  router.patch(
    '/questions/:id',
    asyncHandler(async (req, res) => {
      const id = idParam(req.params.id);
      const input = parseInput(interviewQuestionUpdateSchema, req.body);
      const existing = await assertQuestionOwned(db, id, getOwnerId(res));

      let nextQuestionVi = input.questionVi !== undefined ? input.questionVi : existing.questionVi;
      let nextQuestionEn = input.questionEn !== undefined ? input.questionEn : existing.questionEn;
      let nextAnswerVi = input.answerVi !== undefined ? input.answerVi : existing.answerVi;
      let nextAnswerEn = input.answerEn !== undefined ? input.answerEn : existing.answerEn;

      if (
        input.question !== undefined &&
        input.questionVi === undefined &&
        input.questionEn === undefined
      ) {
        const targetLang =
          input.lang ??
          (existing.questionVi.trim()
            ? 'vi'
            : existing.questionEn.trim()
              ? 'en'
              : detectInterviewLang(input.question, input.answer ?? ''));
        if (targetLang === 'vi') nextQuestionVi = input.question;
        else nextQuestionEn = input.question;
      }

      if (
        input.answer !== undefined &&
        input.answerVi === undefined &&
        input.answerEn === undefined
      ) {
        const targetLang =
          input.lang ??
          (existing.answerVi.trim()
            ? 'vi'
            : existing.answerEn.trim()
              ? 'en'
              : existing.questionVi.trim()
                ? 'vi'
                : existing.questionEn.trim()
                  ? 'en'
                  : detectInterviewLang('', input.answer));
        if (targetLang === 'vi') nextAnswerVi = input.answer;
        else nextAnswerEn = input.answer;
      }

      if (!nextQuestionVi.trim() && !nextQuestionEn.trim()) {
        throw new AppError(
          422,
          'VALIDATION_ERROR',
          'Cần có ít nhất một phiên bản câu hỏi (VI hoặc EN).',
        );
      }

      const updates: Partial<typeof interviewQuestions.$inferInsert> = {
        questionVi: nextQuestionVi,
        questionEn: nextQuestionEn,
        answerVi: nextAnswerVi,
        answerEn: nextAnswerEn,
        updatedAt: new Date(),
      };
      if (input.confidenceLevel !== undefined) updates.confidenceLevel = input.confidenceLevel;
      if (input.lastReviewedAt !== undefined) updates.lastReviewedAt = toDate(input.lastReviewedAt);

      const [row] = await db
        .update(interviewQuestions)
        .set(updates)
        .where(eq(interviewQuestions.id, id))
        .returning();
      if (!row) throw AppError.notFound('Không tìm thấy câu hỏi.');
      res.json(serializeInterviewQuestion(row));
    }),
  );

  router.delete(
    '/questions/:id',
    asyncHandler(async (req, res) => {
      const id = idParam(req.params.id);
      await assertQuestionOwned(db, id, getOwnerId(res));
      const [deleted] = await db
        .delete(interviewQuestions)
        .where(eq(interviewQuestions.id, id))
        .returning({ id: interviewQuestions.id });
      if (!deleted) throw AppError.notFound('Không tìm thấy câu hỏi.');
      res.status(204).end();
    }),
  );

  router.post(
    '/checklist',
    asyncHandler(async (req, res) => {
      const ownerId = getOwnerId(res);
      const input = parseInput(interviewChecklistCreateSchema, req.body);
      const [row] = await db
        .insert(interviewChecklist)
        .values({
          userId: ownerId,
          title: input.title,
          category: input.category,
          isCompleted: input.isCompleted ?? false,
          notes: input.notes,
          sortOrder: input.sortOrder,
          isSeeded: false,
        })
        .returning();
      if (!row) throw new Error('Failed to insert checklist item');
      res.status(201).json(serializeInterviewChecklist(row));
    }),
  );

  router.patch(
    '/checklist/:id',
    asyncHandler(async (req, res) => {
      const ownerId = getOwnerId(res);
      const id = idParam(req.params.id);
      const input = parseInput(interviewChecklistUpdateSchema, req.body);
      const updates: Partial<typeof interviewChecklist.$inferInsert> = {};
      if (input.title !== undefined) updates.title = input.title;
      if (input.category !== undefined) updates.category = input.category;
      if (input.isCompleted !== undefined) updates.isCompleted = input.isCompleted;
      if (input.notes !== undefined) updates.notes = input.notes;
      if (input.sortOrder !== undefined) updates.sortOrder = input.sortOrder;
      if (Object.keys(updates).length === 0) {
        throw new AppError(422, 'VALIDATION_ERROR', 'Không có trường nào để cập nhật.');
      }
      const [row] = await db
        .update(interviewChecklist)
        .set(updates)
        .where(and(eq(interviewChecklist.id, id), ownerMatch(interviewChecklist.userId, ownerId)))
        .returning();
      if (!row) throw AppError.notFound('Không tìm thấy mục checklist.');
      res.json(serializeInterviewChecklist(row));
    }),
  );

  router.delete(
    '/checklist/:id',
    asyncHandler(async (req, res) => {
      const ownerId = getOwnerId(res);
      const id = idParam(req.params.id);
      const [deleted] = await db
        .delete(interviewChecklist)
        .where(and(eq(interviewChecklist.id, id), ownerMatch(interviewChecklist.userId, ownerId)))
        .returning({ id: interviewChecklist.id });
      if (!deleted) throw AppError.notFound('Không tìm thấy mục checklist.');
      res.status(204).end();
    }),
  );

  return router;
}
