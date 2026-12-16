import { Router } from 'express';
import { and, asc, desc, eq, ilike, or } from 'drizzle-orm';
import type { AppDb } from '../db/client';
import {
  courses,
  interviewQuestions,
  interviewTopics,
  jobApplications,
  learningNotes,
  projectFeatures,
  projects,
  tasks,
} from '../db/schema';
import type { SearchResponse, SearchResultItem } from '../../shared/types';
import { asyncHandler } from '../lib/async-handler';
import { getOwnerId, ownerMatch } from '../lib/owner';
import { optionalQueryInt, optionalQueryString } from './helpers';

export function searchRouter(db: AppDb): Router {
  const router = Router();

  router.get(
    '/',
    asyncHandler(async (req, res) => {
      const q = (optionalQueryString(req.query.q) ?? '').slice(0, 100);
      const rawLimit = optionalQueryInt(req.query.limit) ?? 5;
      const limit = Math.min(Math.max(rawLimit, 1), 15);

      if (!q) {
        const empty: SearchResponse = {
          query: '',
          courses: [],
          tasks: [],
          notes: [],
          projects: [],
          interviewTopics: [],
          interviewQuestions: [],
          jobs: [],
        };
        res.json(empty);
        return;
      }

      const ownerId = getOwnerId(res);
      const pattern = `%${q}%`;

      const [
        courseRows,
        taskRows,
        noteRows,
        projectRows,
        featureRows,
        topicRows,
        questionRows,
        jobRows,
      ] = await Promise.all([
        db
          .select()
          .from(courses)
          .where(and(ownerMatch(courses.userId, ownerId), or(ilike(courses.title, pattern), ilike(courses.description, pattern))))
          .orderBy(asc(courses.category), asc(courses.sortOrder))
          .limit(limit),
        db
          .select()
          .from(tasks)
          .where(and(ownerMatch(tasks.userId, ownerId), or(ilike(tasks.title, pattern), ilike(tasks.description, pattern))))
          .orderBy(desc(tasks.updatedAt))
          .limit(limit),
        db
          .select()
          .from(learningNotes)
          .where(
            and(
              ownerMatch(learningNotes.userId, ownerId),
              or(ilike(learningNotes.title, pattern), ilike(learningNotes.contentMarkdown, pattern)),
            ),
          )
          .orderBy(desc(learningNotes.updatedAt))
          .limit(limit),
        db
          .select()
          .from(projects)
          .where(and(ownerMatch(projects.userId, ownerId), or(ilike(projects.name, pattern), ilike(projects.description, pattern))))
          .orderBy(asc(projects.sortOrder))
          .limit(limit),
        db
          .select({
            id: projectFeatures.id,
            title: projectFeatures.title,
            description: projectFeatures.description,
            status: projectFeatures.status,
          })
          .from(projectFeatures)
          .innerJoin(projects, eq(projectFeatures.projectId, projects.id))
          .where(
            and(
              ownerMatch(projects.userId, ownerId),
              or(ilike(projectFeatures.title, pattern), ilike(projectFeatures.description, pattern)),
            ),
          )
          .orderBy(asc(projectFeatures.sortOrder))
          .limit(limit),
        db
          .select()
          .from(interviewTopics)
          .where(
            and(
              ownerMatch(interviewTopics.userId, ownerId),
              or(
                ilike(interviewTopics.name, pattern),
                ilike(interviewTopics.category, pattern),
                ilike(interviewTopics.notes, pattern),
              ),
            ),
          )
          .orderBy(asc(interviewTopics.sortOrder))
          .limit(limit),
        db
          .select({
            id: interviewQuestions.id,
            topicId: interviewQuestions.topicId,
            questionVi: interviewQuestions.questionVi,
            questionEn: interviewQuestions.questionEn,
            answerVi: interviewQuestions.answerVi,
            answerEn: interviewQuestions.answerEn,
            confidenceLevel: interviewQuestions.confidenceLevel,
          })
          .from(interviewQuestions)
          .innerJoin(interviewTopics, eq(interviewQuestions.topicId, interviewTopics.id))
          .where(
            and(
              ownerMatch(interviewTopics.userId, ownerId),
              or(
                ilike(interviewQuestions.questionVi, pattern),
                ilike(interviewQuestions.questionEn, pattern),
                ilike(interviewQuestions.answerVi, pattern),
                ilike(interviewQuestions.answerEn, pattern),
              ),
            ),
          )
          .orderBy(desc(interviewQuestions.updatedAt))
          .limit(limit),
        db
          .select()
          .from(jobApplications)
          .where(
            and(
              ownerMatch(jobApplications.userId, ownerId),
              or(
                ilike(jobApplications.company, pattern),
                ilike(jobApplications.position, pattern),
                ilike(jobApplications.notes, pattern),
              ),
            ),
          )
          .orderBy(desc(jobApplications.updatedAt))
          .limit(limit),
      ]);

      const projectResults: SearchResultItem[] = [
        ...projectRows.map((p) => ({
          id: p.id,
          title: p.name,
          subtitle: p.description.slice(0, 80) || undefined,
          badge: p.status,
          route: '/projects',
        })),
        ...featureRows.map((f) => ({
          id: f.id,
          title: f.title,
          subtitle: f.description.slice(0, 80) || undefined,
          badge: f.status,
          route: '/projects',
        })),
      ].slice(0, limit);

      const response: SearchResponse = {
        query: q,
        courses: courseRows.map((c) => ({
          id: c.id,
          title: c.title,
          subtitle: c.description.slice(0, 80) || undefined,
          badge: c.category,
          route: `/roadmap/${c.id}`,
        })),
        tasks: taskRows.map((t) => ({
          id: t.id,
          title: t.title,
          subtitle: t.plannedDate ?? undefined,
          badge: t.status,
          route: t.plannedDate ? `/planner?date=${t.plannedDate}` : '/planner',
        })),
        notes: noteRows.map((n) => ({
          id: n.id,
          title: n.title,
          subtitle: n.contentMarkdown.slice(0, 80) || undefined,
          badge: n.relatedType,
          route: `/notes?noteId=${n.id}`,
        })),
        projects: projectResults,
        interviewTopics: topicRows.map((t) => ({
          id: t.id,
          title: t.name,
          subtitle: t.category,
          badge: t.status,
          route: `/interview?topicId=${t.id}`,
        })),
        interviewQuestions: questionRows.map((question) => {
          const lowerQ = q.toLowerCase();
          const matchedEn =
            question.questionEn.toLowerCase().includes(lowerQ) ||
            question.answerEn.toLowerCase().includes(lowerQ);
          const matchedVi =
            question.questionVi.toLowerCase().includes(lowerQ) ||
            question.answerVi.toLowerCase().includes(lowerQ);
          const title =
            matchedEn && !matchedVi
              ? question.questionEn || question.questionVi
              : question.questionVi || question.questionEn;
          const answerText =
            matchedEn && !matchedVi
              ? question.answerEn || question.answerVi
              : question.answerVi || question.answerEn;
          return {
            id: question.id,
            title,
            subtitle: answerText ? answerText.slice(0, 80) : undefined,
            badge:
              question.confidenceLevel !== null ? `${question.confidenceLevel}/5` : undefined,
            route: `/interview?topicId=${question.topicId}`,
          };
        }),
        jobs: jobRows.map((j) => ({
          id: j.id,
          title: `${j.company} — ${j.position}`,
          subtitle: j.appliedAt ?? undefined,
          badge: j.status,
          route: '/jobs',
        })),
      };

      res.json(response);
    }),
  );

  return router;
}
