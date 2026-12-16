import { Router } from 'express';
import { asc, inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { AppDb } from '../db/client';
import {
  courseTopics,
  courses,
  interviewChecklist,
  interviewQuestions,
  interviewTopics,
  jobApplications,
  learningNotes,
  projectFeatures,
  projects,
  studySessions,
  tasks,
  userSettings,
} from '../db/schema';
import type {
  ExportPayload,
  ImportMode,
  ImportPreviewResult,
  ImportResult,
} from '../../shared/types';
import {
  COURSE_CATEGORIES,
  COURSE_STATUSES,
  FEATURE_STATUSES,
  INTERVIEW_STATUSES,
  JOB_STATUSES,
  NOTE_RELATED_TYPES,
  PRIORITIES,
  PROJECT_STATUSES,
  TASK_STATUSES,
  TASK_TYPES,
  TOPIC_KINDS,
} from '../../shared/types';
import { splitSingleLangFields } from '../../shared/interview-lang';
import { asyncHandler } from '../lib/async-handler';
import { AppError } from '../lib/errors';
import { isValidDateString } from '../lib/dates';
import { getOwnerId, ownerMatch, type OwnerId } from '../lib/owner';
import { parseInput } from '../lib/validate';
import { serializeCourse, serializeInterviewQuestion, serializeTopic } from '../services/serializers';
import { loadCourses } from '../services/courses';
import { loadSessionDtos, loadTaskDtos } from '../services/tasks';
import { getSettingsRow, serializeSettings } from '../services/settings';

const dateOnly = z.string().refine(isValidDateString, 'Ngày không hợp lệ.');
const dateTime = z.string().refine((value) => !Number.isNaN(Date.parse(value)), 'Thời gian không hợp lệ.');
const nullableDate = dateOnly.nullable();
const nullableDateTime = dateTime.nullable();

const importTopic = z.object({
  id: z.number().int().positive(),
  courseId: z.number().int().positive(),
  title: z.string().min(1).max(500),
  description: z.string().max(5000),
  kind: z.enum(TOPIC_KINDS),
  isCompleted: z.boolean(),
  sortOrder: z.number().int(),
});

const importCourse = z.object({
  id: z.number().int().positive(),
  title: z.string().min(1).max(300),
  category: z.enum(COURSE_CATEGORIES),
  priority: z.enum(PRIORITIES),
  durationHours: z.number().int().nullable(),
  description: z.string(),
  objectives: z.array(z.string()),
  status: z.enum(COURSE_STATUSES),
  progressManual: z.number().int().nullable(),
  weight: z.number().int(),
  sortOrder: z.number().int(),
  isSeeded: z.boolean(),
  link: z.string().nullable(),
  notes: z.string(),
  startedAt: nullableDateTime,
  completedAt: nullableDateTime,
  createdAt: dateTime,
  updatedAt: dateTime,
  topics: z.array(importTopic),
});

const importTask = z.object({
  id: z.number().int().positive(),
  title: z.string().min(1).max(500),
  description: z.string(),
  type: z.enum(TASK_TYPES),
  relatedCourseId: z.number().int().positive().nullable(),
  relatedProjectId: z.number().int().positive().nullable(),
  plannedDate: nullableDate,
  dueDate: nullableDate,
  estimatedMinutes: z.number().int().nullable(),
  actualMinutes: z.number().int(),
  status: z.enum(TASK_STATUSES),
  priority: z.enum(PRIORITIES),
  completedAt: nullableDateTime,
  createdAt: dateTime,
  updatedAt: dateTime,
});

const importSession = z.object({
  id: z.number().int().positive(),
  courseId: z.number().int().positive().nullable(),
  taskId: z.number().int().positive().nullable(),
  startedAt: dateTime,
  endedAt: nullableDateTime,
  durationMinutes: z.number().int().positive(),
  notes: z.string(),
  createdAt: dateTime,
});

const importFeature = z.object({
  id: z.number().int().positive(),
  projectId: z.number().int().positive(),
  title: z.string().min(1).max(500),
  description: z.string(),
  status: z.enum(FEATURE_STATUSES),
  priority: z.enum(PRIORITIES),
  checklist: z.array(z.object({ label: z.string(), done: z.boolean() })),
  targetDate: nullableDate,
  notes: z.string(),
  sortOrder: z.number().int(),
  createdAt: dateTime,
  updatedAt: dateTime,
});

const importProject = z.object({
  id: z.number().int().positive(),
  name: z.string().min(1).max(300),
  description: z.string(),
  status: z.enum(PROJECT_STATUSES),
  startedAt: nullableDateTime,
  targetDate: nullableDate,
  completedAt: nullableDateTime,
  isSeeded: z.boolean(),
  sortOrder: z.number().int(),
  createdAt: dateTime,
  updatedAt: dateTime,
  features: z.array(importFeature),
});

const importQuestion = z
  .object({
    id: z.number().int().positive(),
    topicId: z.number().int().positive(),
    question: z.string().optional(),
    answer: z.string().optional(),
    questionVi: z.string().optional(),
    questionEn: z.string().optional(),
    answerVi: z.string().optional(),
    answerEn: z.string().optional(),
    confidenceLevel: z.number().int().min(0).max(5).nullable(),
    lastReviewedAt: nullableDateTime,
    createdAt: dateTime,
    updatedAt: dateTime,
  })
  .refine(
    (q) =>
      Boolean(q.question?.trim()) ||
      Boolean(q.questionVi?.trim()) ||
      Boolean(q.questionEn?.trim()),
    { message: 'Câu hỏi không được để trống.' },
  );

function normalizeImportedQuestion(q: z.infer<typeof importQuestion>): {
  questionVi: string;
  questionEn: string;
  answerVi: string;
  answerEn: string;
} {
  if (
    q.questionVi !== undefined ||
    q.questionEn !== undefined ||
    q.answerVi !== undefined ||
    q.answerEn !== undefined
  ) {
    return {
      questionVi: q.questionVi ?? '',
      questionEn: q.questionEn ?? '',
      answerVi: q.answerVi ?? '',
      answerEn: q.answerEn ?? '',
    };
  }
  return splitSingleLangFields(q.question ?? '', q.answer ?? '');
}

const importInterviewTopic = z.object({
  id: z.number().int().positive(),
  name: z.string().min(1).max(300),
  category: z.string().min(1).max(100),
  status: z.enum(INTERVIEW_STATUSES),
  lastReviewedAt: nullableDateTime,
  notes: z.string(),
  sortOrder: z.number().int(),
  isSeeded: z.boolean(),
  createdAt: dateTime,
  updatedAt: dateTime,
  questions: z.array(importQuestion),
});

const importChecklist = z.object({
  id: z.number().int().positive(),
  title: z.string().min(1).max(500),
  category: z.string().min(1).max(100),
  isCompleted: z.boolean(),
  notes: z.string(),
  sortOrder: z.number().int(),
  isSeeded: z.boolean(),
  createdAt: dateTime,
});

const importJob = z.object({
  id: z.number().int().positive(),
  company: z.string().min(1).max(300),
  position: z.string().min(1).max(300),
  jobUrl: z.string().nullable(),
  appliedAt: nullableDate,
  status: z.enum(JOB_STATUSES),
  contactPerson: z.string().nullable(),
  followUpAt: nullableDate,
  notes: z.string(),
  cvVersion: z.string().nullable(),
  createdAt: dateTime,
  updatedAt: dateTime,
});

const importNote = z.object({
  id: z.number().int().positive(),
  title: z.string().min(1).max(500),
  contentMarkdown: z.string().max(100000),
  relatedType: z.enum(NOTE_RELATED_TYPES),
  relatedId: z.number().int().positive().nullable(),
  createdAt: dateTime,
  updatedAt: dateTime,
});

const importSettings = z.object({
  id: z.number().int().positive(),
  timezone: z.string().min(1).max(100),
  roadmapStartDate: nullableDate,
  dailyGoalMinutes: z.number().int(),
  weeklyGoalMinutes: z.number().int(),
  preferredStudyDays: z.array(z.number().int().min(0).max(6)),
  studyWindow: z.string(),
  experienceYears: z.number().int().nullable(),
  level: z.string().nullable(),
  targetRole: z.string().nullable(),
  backendLevel: z.string().nullable(),
  typescriptLevel: z.string().nullable(),
  sqlLevel: z.string().nullable(),
  gitLevel: z.string().nullable(),
  updatedAt: dateTime,
});

const importSchema = z.object({
  app: z.literal('learning-road'),
  version: z.literal(1),
  exportedAt: z.string(),
  data: z.object({
    settings: importSettings,
    courses: z.array(importCourse),
    tasks: z.array(importTask),
    studySessions: z.array(importSession),
    projects: z.array(importProject),
    interviewTopics: z.array(importInterviewTopic),
    interviewChecklist: z.array(importChecklist),
    jobApplications: z.array(importJob),
    learningNotes: z.array(importNote),
  }),
});

type ImportData = z.infer<typeof importSchema>['data'];

const toDate = (value: string | null): Date | null => (value ? new Date(value) : null);

async function buildExport(db: AppDb, ownerId: OwnerId): Promise<ExportPayload> {
  const [settingsRow, courseBundles, taskDtos, sessionDtos, projectRows] = await Promise.all([
    getSettingsRow(db, ownerId),
    loadCourses(db, undefined, ownerId),
    loadTaskDtos(db, [], ownerId),
    loadSessionDtos(db, [], ownerId),
    db
      .select()
      .from(projects)
      .where(ownerMatch(projects.userId, ownerId))
      .orderBy(asc(projects.sortOrder), asc(projects.id)),
  ]);

  const projectIds = projectRows.map((p) => p.id);
  const [featureRows, topicRows, checklistRows, jobRows, noteRows] = await Promise.all([
    projectIds.length
      ? db
          .select()
          .from(projectFeatures)
          .where(inArray(projectFeatures.projectId, projectIds))
          .orderBy(asc(projectFeatures.sortOrder), asc(projectFeatures.id))
      : [],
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
    db
      .select()
      .from(jobApplications)
      .where(ownerMatch(jobApplications.userId, ownerId))
      .orderBy(asc(jobApplications.id)),
    db
      .select()
      .from(learningNotes)
      .where(ownerMatch(learningNotes.userId, ownerId))
      .orderBy(asc(learningNotes.id)),
  ]);

  const topicIds = topicRows.map((t) => t.id);
  const questionRows = topicIds.length
    ? await db
        .select()
        .from(interviewQuestions)
        .where(inArray(interviewQuestions.topicId, topicIds))
        .orderBy(asc(interviewQuestions.id))
    : [];

  const topics = topicRows.map((topic) => ({
    id: topic.id,
    name: topic.name,
    category: topic.category,
    status: topic.status,
    lastReviewedAt: topic.lastReviewedAt ? topic.lastReviewedAt.toISOString() : null,
    notes: topic.notes,
    sortOrder: topic.sortOrder,
    isSeeded: topic.isSeeded,
    createdAt: topic.createdAt.toISOString(),
    updatedAt: topic.updatedAt.toISOString(),
    questions: questionRows
      .filter((question) => question.topicId === topic.id)
      .map(serializeInterviewQuestion),
  }));

  return {
    app: 'learning-road',
    version: 1,
    exportedAt: new Date().toISOString(),
    data: {
      settings: serializeSettings(settingsRow),
      courses: courseBundles.map((bundle) => ({
        ...serializeCourse(bundle.course, bundle.topics, bundle.studyMinutes),
        topics: bundle.topics.map(serializeTopic),
      })),
      tasks: taskDtos,
      studySessions: sessionDtos,
      projects: projectRows.map((project) => ({
        id: project.id,
        name: project.name,
        description: project.description,
        status: project.status,
        startedAt: project.startedAt ? project.startedAt.toISOString() : null,
        targetDate: project.targetDate,
        completedAt: project.completedAt ? project.completedAt.toISOString() : null,
        isSeeded: project.isSeeded,
        sortOrder: project.sortOrder,
        createdAt: project.createdAt.toISOString(),
        updatedAt: project.updatedAt.toISOString(),
        features: featureRows
          .filter((feature) => feature.projectId === project.id)
          .map((feature) => ({
            id: feature.id,
            projectId: feature.projectId,
            title: feature.title,
            description: feature.description,
            status: feature.status,
            priority: feature.priority,
            checklist: feature.checklist,
            targetDate: feature.targetDate,
            notes: feature.notes,
            sortOrder: feature.sortOrder,
            createdAt: feature.createdAt.toISOString(),
            updatedAt: feature.updatedAt.toISOString(),
          })),
      })),
      interviewTopics: topics,
      interviewChecklist: checklistRows.map((item) => ({
        id: item.id,
        title: item.title,
        category: item.category,
        isCompleted: item.isCompleted,
        notes: item.notes,
        sortOrder: item.sortOrder,
        isSeeded: item.isSeeded,
        createdAt: item.createdAt.toISOString(),
      })),
      jobApplications: jobRows.map((job) => ({
        id: job.id,
        company: job.company,
        position: job.position,
        jobUrl: job.jobUrl,
        appliedAt: job.appliedAt,
        status: job.status,
        contactPerson: job.contactPerson,
        followUpAt: job.followUpAt,
        notes: job.notes,
        cvVersion: job.cvVersion,
        createdAt: job.createdAt.toISOString(),
        updatedAt: job.updatedAt.toISOString(),
      })),
      learningNotes: noteRows.map((note) => ({
        id: note.id,
        title: note.title,
        contentMarkdown: note.contentMarkdown,
        relatedType: note.relatedType,
        relatedId: note.relatedId,
        createdAt: note.createdAt.toISOString(),
        updatedAt: note.updatedAt.toISOString(),
      })),
    },
  };
}

async function restore(db: AppDb, data: ImportData, ownerId: OwnerId): Promise<ImportResult> {
  await db.transaction(async (tx) => {
    await tx.delete(learningNotes).where(ownerMatch(learningNotes.userId, ownerId));
    await tx.delete(jobApplications).where(ownerMatch(jobApplications.userId, ownerId));
    await tx.delete(interviewChecklist).where(ownerMatch(interviewChecklist.userId, ownerId));
    await tx.delete(interviewTopics).where(ownerMatch(interviewTopics.userId, ownerId));
    await tx.delete(projects).where(ownerMatch(projects.userId, ownerId));
    await tx.delete(studySessions).where(ownerMatch(studySessions.userId, ownerId));
    await tx.delete(tasks).where(ownerMatch(tasks.userId, ownerId));
    await tx.delete(courses).where(ownerMatch(courses.userId, ownerId));
    await tx.delete(userSettings).where(ownerMatch(userSettings.userId, ownerId));

    await tx.insert(userSettings).values({
      userId: ownerId,
      timezone: data.settings.timezone,
      roadmapStartDate: data.settings.roadmapStartDate,
      dailyGoalMinutes: data.settings.dailyGoalMinutes,
      weeklyGoalMinutes: data.settings.weeklyGoalMinutes,
      preferredStudyDays: data.settings.preferredStudyDays,
      studyWindow: data.settings.studyWindow,
      experienceYears: data.settings.experienceYears,
      level: data.settings.level,
      targetRole: data.settings.targetRole,
      backendLevel: data.settings.backendLevel,
      typescriptLevel: data.settings.typescriptLevel,
      sqlLevel: data.settings.sqlLevel,
      gitLevel: data.settings.gitLevel,
      updatedAt: new Date(data.settings.updatedAt),
    });

    const courseIdMap = new Map<number, number>();
    for (const course of data.courses) {
      const [inserted] = await tx
        .insert(courses)
        .values({
          userId: ownerId,
          title: course.title,
          category: course.category,
          priority: course.priority,
          durationHours: course.durationHours,
          description: course.description,
          objectives: course.objectives,
          status: course.status,
          progressManual: course.progressManual,
          weight: course.weight,
          sortOrder: course.sortOrder,
          isSeeded: course.isSeeded,
          link: course.link,
          notes: course.notes,
          startedAt: toDate(course.startedAt),
          completedAt: toDate(course.completedAt),
          createdAt: new Date(course.createdAt),
          updatedAt: new Date(course.updatedAt),
        })
        .returning({ id: courses.id });
      const targetCourseId = inserted!.id;
      courseIdMap.set(course.id, targetCourseId);
      if (course.topics.length > 0) {
        await tx.insert(courseTopics).values(
          course.topics.map((topic) => ({
            courseId: targetCourseId,
            title: topic.title,
            description: topic.description,
            kind: topic.kind,
            isCompleted: topic.isCompleted,
            sortOrder: topic.sortOrder,
          })),
        );
      }
    }

    const projectIdMap = new Map<number, number>();
    for (const project of data.projects) {
      const [inserted] = await tx
        .insert(projects)
        .values({
          userId: ownerId,
          name: project.name,
          description: project.description,
          status: project.status,
          startedAt: toDate(project.startedAt),
          targetDate: project.targetDate,
          completedAt: toDate(project.completedAt),
          isSeeded: project.isSeeded,
          sortOrder: project.sortOrder,
          createdAt: new Date(project.createdAt),
          updatedAt: new Date(project.updatedAt),
        })
        .returning({ id: projects.id });
      const targetProjectId = inserted!.id;
      projectIdMap.set(project.id, targetProjectId);
      if (project.features.length > 0) {
        await tx.insert(projectFeatures).values(
          project.features.map((feature) => ({
            projectId: targetProjectId,
            title: feature.title,
            description: feature.description,
            status: feature.status,
            priority: feature.priority,
            checklist: feature.checklist,
            targetDate: feature.targetDate,
            notes: feature.notes,
            sortOrder: feature.sortOrder,
            createdAt: new Date(feature.createdAt),
            updatedAt: new Date(feature.updatedAt),
          })),
        );
      }
    }

    const taskIdMap = new Map<number, number>();
    for (const task of data.tasks) {
      const mappedCourseId =
        task.relatedCourseId !== null ? courseIdMap.get(task.relatedCourseId) ?? null : null;
      const mappedProjectId =
        task.relatedProjectId !== null ? projectIdMap.get(task.relatedProjectId) ?? null : null;
      const [inserted] = await tx
        .insert(tasks)
        .values({
          userId: ownerId,
          title: task.title,
          description: task.description,
          type: task.type,
          relatedCourseId: mappedCourseId,
          relatedProjectId: mappedProjectId,
          plannedDate: task.plannedDate,
          dueDate: task.dueDate,
          estimatedMinutes: task.estimatedMinutes,
          actualMinutes: task.actualMinutes,
          status: task.status,
          priority: task.priority,
          completedAt: toDate(task.completedAt),
          createdAt: new Date(task.createdAt),
          updatedAt: new Date(task.updatedAt),
        })
        .returning({ id: tasks.id });
      taskIdMap.set(task.id, inserted!.id);
    }

    for (const session of data.studySessions) {
      await tx.insert(studySessions).values({
        userId: ownerId,
        courseId: session.courseId !== null ? courseIdMap.get(session.courseId) ?? null : null,
        taskId: session.taskId !== null ? taskIdMap.get(session.taskId) ?? null : null,
        startedAt: new Date(session.startedAt),
        endedAt: toDate(session.endedAt),
        durationMinutes: session.durationMinutes,
        notes: session.notes,
        createdAt: new Date(session.createdAt),
      });
    }

    const topicIdMap = new Map<number, number>();
    for (const topic of data.interviewTopics) {
      const [inserted] = await tx
        .insert(interviewTopics)
        .values({
          userId: ownerId,
          name: topic.name,
          category: topic.category,
          status: topic.status,
          lastReviewedAt: toDate(topic.lastReviewedAt),
          notes: topic.notes,
          sortOrder: topic.sortOrder,
          isSeeded: topic.isSeeded,
          createdAt: new Date(topic.createdAt),
          updatedAt: new Date(topic.updatedAt),
        })
        .returning({ id: interviewTopics.id });
      const targetTopicId = inserted!.id;
      topicIdMap.set(topic.id, targetTopicId);
      if (topic.questions.length > 0) {
        await tx.insert(interviewQuestions).values(
          topic.questions.map((question) => {
            const fields = normalizeImportedQuestion(question);
            return {
              topicId: targetTopicId,
              questionVi: fields.questionVi,
              questionEn: fields.questionEn,
              answerVi: fields.answerVi,
              answerEn: fields.answerEn,
              confidenceLevel: question.confidenceLevel,
              lastReviewedAt: toDate(question.lastReviewedAt),
              createdAt: new Date(question.createdAt),
              updatedAt: new Date(question.updatedAt),
            };
          }),
        );
      }
    }

    if (data.interviewChecklist.length > 0) {
      await tx.insert(interviewChecklist).values(
        data.interviewChecklist.map((item) => ({
          userId: ownerId,
          title: item.title,
          category: item.category,
          isCompleted: item.isCompleted,
          notes: item.notes,
          sortOrder: item.sortOrder,
          isSeeded: item.isSeeded,
          createdAt: new Date(item.createdAt),
        })),
      );
    }

    for (const job of data.jobApplications) {
      await tx.insert(jobApplications).values({
        userId: ownerId,
        company: job.company,
        position: job.position,
        jobUrl: job.jobUrl,
        appliedAt: job.appliedAt,
        status: job.status,
        contactPerson: job.contactPerson,
        followUpAt: job.followUpAt,
        notes: job.notes,
        cvVersion: job.cvVersion,
        createdAt: new Date(job.createdAt),
        updatedAt: new Date(job.updatedAt),
      });
    }

    for (const note of data.learningNotes) {
      let mappedRelatedType = note.relatedType;
      let mappedRelatedId: number | null = null;
      if (note.relatedType === 'course' && note.relatedId !== null) {
        mappedRelatedId = courseIdMap.get(note.relatedId) ?? null;
      } else if (note.relatedType === 'task' && note.relatedId !== null) {
        mappedRelatedId = taskIdMap.get(note.relatedId) ?? null;
      } else if (note.relatedType === 'project' && note.relatedId !== null) {
        mappedRelatedId = projectIdMap.get(note.relatedId) ?? null;
      } else if (note.relatedType === 'interview_topic' && note.relatedId !== null) {
        mappedRelatedId = topicIdMap.get(note.relatedId) ?? null;
      }
      if (mappedRelatedType !== 'general' && mappedRelatedId === null) {
        mappedRelatedType = 'general';
      }
      await tx.insert(learningNotes).values({
        userId: ownerId,
        title: note.title,
        contentMarkdown: note.contentMarkdown,
        relatedType: mappedRelatedType,
        relatedId: mappedRelatedId,
        createdAt: new Date(note.createdAt),
        updatedAt: new Date(note.updatedAt),
      });
    }
  });

  return {
    imported: {
      courses: data.courses.length,
      tasks: data.tasks.length,
      studySessions: data.studySessions.length,
      projects: data.projects.length,
      interviewTopics: data.interviewTopics.length,
      jobApplications: data.jobApplications.length,
      learningNotes: data.learningNotes.length,
    },
  };
}

const norm = (value: string): string => value.trim().toLowerCase();

function courseKey(title: string, category: string): string {
  return `${norm(title)}::${category}`;
}
function courseTopicKey(courseId: number, title: string, kind: string): string {
  return `${courseId}::${norm(title)}::${kind}`;
}
function projectFeatureKey(projectId: number, title: string): string {
  return `${projectId}::${norm(title)}`;
}
function taskKey(
  title: string,
  plannedDate: string | null,
  type: string,
  courseId: number | null,
  projectId: number | null,
): string {
  return `${norm(title)}::${plannedDate ?? ''}::${type}::${courseId ?? 0}::${projectId ?? 0}`;
}
function sessionKey(
  startedAtIso: string,
  durationMinutes: number,
  courseId: number | null,
  taskId: number | null,
): string {
  return `${new Date(startedAtIso).toISOString()}::${durationMinutes}::${courseId ?? 0}::${taskId ?? 0}`;
}
function interviewTopicKey(name: string, category: string): string {
  return `${norm(name)}::${norm(category)}`;
}
function interviewQuestionKey(topicId: number, question: string): string {
  return `${topicId}::${norm(question)}`;
}
function interviewChecklistKey(title: string, category: string): string {
  return `${norm(title)}::${norm(category)}`;
}
function jobKey(company: string, position: string, appliedAt: string | null): string {
  return `${norm(company)}::${norm(position)}::${appliedAt ?? ''}`;
}
function noteKey(title: string, relatedType: string, relatedId: number | null): string {
  return `${norm(title)}::${relatedType}::${relatedId ?? 0}`;
}

function diffCount(incoming: number, toAdd: number) {
  return { incoming, toAdd, toSkip: Math.max(0, incoming - toAdd) };
}

async function previewMerge(
  db: AppDb,
  payload: z.infer<typeof importSchema>,
  ownerId: OwnerId,
): Promise<ImportPreviewResult> {
  const data = payload.data;
  const [
    existingCourses,
    existingTasks,
    existingSessions,
    existingProjects,
    existingTopics,
    existingChecklist,
    existingJobs,
    existingNotes,
  ] = await Promise.all([
    db.select().from(courses).where(ownerMatch(courses.userId, ownerId)),
    db.select().from(tasks).where(ownerMatch(tasks.userId, ownerId)),
    db.select().from(studySessions).where(ownerMatch(studySessions.userId, ownerId)),
    db.select().from(projects).where(ownerMatch(projects.userId, ownerId)),
    db.select().from(interviewTopics).where(ownerMatch(interviewTopics.userId, ownerId)),
    db.select().from(interviewChecklist).where(ownerMatch(interviewChecklist.userId, ownerId)),
    db.select().from(jobApplications).where(ownerMatch(jobApplications.userId, ownerId)),
    db.select().from(learningNotes).where(ownerMatch(learningNotes.userId, ownerId)),
  ]);

  const existingCourseByKey = new Map(
    existingCourses.map((c) => [courseKey(c.title, c.category), c.id]),
  );
  const courseIdMap = new Map<number, number>();
  let coursesToAdd = 0;
  for (const c of data.courses) {
    const matchId = existingCourseByKey.get(courseKey(c.title, c.category));
    if (matchId !== undefined) courseIdMap.set(c.id, matchId);
    else coursesToAdd += 1;
  }

  const existingProjectByKey = new Map(existingProjects.map((p) => [norm(p.name), p.id]));
  const projectIdMap = new Map<number, number>();
  let projectsToAdd = 0;
  for (const p of data.projects) {
    const matchId = existingProjectByKey.get(norm(p.name));
    if (matchId !== undefined) projectIdMap.set(p.id, matchId);
    else projectsToAdd += 1;
  }

  const existingTaskByKey = new Map(
    existingTasks.map((t) => [
      taskKey(t.title, t.plannedDate, t.type, t.relatedCourseId, t.relatedProjectId),
      t.id,
    ]),
  );
  const taskIdMap = new Map<number, number>();
  let tasksToAdd = 0;
  for (const t of data.tasks) {
    const mappedCourseId =
      t.relatedCourseId !== null ? courseIdMap.get(t.relatedCourseId) ?? null : null;
    const mappedProjectId =
      t.relatedProjectId !== null ? projectIdMap.get(t.relatedProjectId) ?? null : null;
    const matchId = existingTaskByKey.get(
      taskKey(t.title, t.plannedDate, t.type, mappedCourseId, mappedProjectId),
    );
    if (matchId !== undefined) taskIdMap.set(t.id, matchId);
    else tasksToAdd += 1;
  }

  const existingSessionKeys = new Set(
    existingSessions.map((s) =>
      sessionKey(s.startedAt.toISOString(), s.durationMinutes, s.courseId, s.taskId),
    ),
  );
  let sessionsToAdd = 0;
  for (const s of data.studySessions) {
    const mappedCourseId = s.courseId !== null ? courseIdMap.get(s.courseId) ?? null : null;
    const mappedTaskId = s.taskId !== null ? taskIdMap.get(s.taskId) ?? null : null;
    if (!existingSessionKeys.has(sessionKey(s.startedAt, s.durationMinutes, mappedCourseId, mappedTaskId))) {
      sessionsToAdd += 1;
    }
  }

  const existingTopicByKey = new Map(
    existingTopics.map((t) => [interviewTopicKey(t.name, t.category), t.id]),
  );
  const interviewTopicIdMap = new Map<number, number>();
  let topicsToAdd = 0;
  for (const t of data.interviewTopics) {
    const matchId = existingTopicByKey.get(interviewTopicKey(t.name, t.category));
    if (matchId !== undefined) interviewTopicIdMap.set(t.id, matchId);
    else topicsToAdd += 1;
  }

  const existingChecklistKeys = new Set(
    existingChecklist.map((c) => interviewChecklistKey(c.title, c.category)),
  );
  const checklistToAdd = data.interviewChecklist.filter(
    (c) => !existingChecklistKeys.has(interviewChecklistKey(c.title, c.category)),
  ).length;

  const existingJobKeys = new Set(
    existingJobs.map((j) => jobKey(j.company, j.position, j.appliedAt)),
  );
  const jobsToAdd = data.jobApplications.filter(
    (j) => !existingJobKeys.has(jobKey(j.company, j.position, j.appliedAt)),
  ).length;

  const existingNoteKeys = new Set(
    existingNotes.map((n) => noteKey(n.title, n.relatedType, n.relatedId)),
  );
  let notesToAdd = 0;
  for (const n of data.learningNotes) {
    let mappedRelatedId: number | null = null;
    if (n.relatedType === 'course' && n.relatedId !== null) {
      mappedRelatedId = courseIdMap.get(n.relatedId) ?? null;
    } else if (n.relatedType === 'task' && n.relatedId !== null) {
      mappedRelatedId = taskIdMap.get(n.relatedId) ?? null;
    } else if (n.relatedType === 'project' && n.relatedId !== null) {
      mappedRelatedId = projectIdMap.get(n.relatedId) ?? null;
    } else if (n.relatedType === 'interview_topic' && n.relatedId !== null) {
      mappedRelatedId = interviewTopicIdMap.get(n.relatedId) ?? null;
    }
    if (!existingNoteKeys.has(noteKey(n.title, n.relatedType, mappedRelatedId))) {
      notesToAdd += 1;
    }
  }

  return {
    exportedAt: payload.exportedAt,
    existing: {
      courses: existingCourses.length,
      tasks: existingTasks.length,
      studySessions: existingSessions.length,
      projects: existingProjects.length,
      interviewTopics: existingTopics.length,
      interviewChecklist: existingChecklist.length,
      jobApplications: existingJobs.length,
      learningNotes: existingNotes.length,
    },
    merge: {
      courses: diffCount(data.courses.length, coursesToAdd),
      tasks: diffCount(data.tasks.length, tasksToAdd),
      studySessions: diffCount(data.studySessions.length, sessionsToAdd),
      projects: diffCount(data.projects.length, projectsToAdd),
      interviewTopics: diffCount(data.interviewTopics.length, topicsToAdd),
      interviewChecklist: diffCount(data.interviewChecklist.length, checklistToAdd),
      jobApplications: diffCount(data.jobApplications.length, jobsToAdd),
      learningNotes: diffCount(data.learningNotes.length, notesToAdd),
    },
  };
}

async function mergeRestore(db: AppDb, data: ImportData, ownerId: OwnerId): Promise<ImportResult> {
  const imported = {
    courses: 0,
    tasks: 0,
    studySessions: 0,
    projects: 0,
    interviewTopics: 0,
    jobApplications: 0,
    learningNotes: 0,
  };
  const skipped = {
    courses: 0,
    tasks: 0,
    studySessions: 0,
    projects: 0,
    interviewTopics: 0,
    jobApplications: 0,
    learningNotes: 0,
  };

  await db.transaction(async (tx) => {
    const [
      existingCourses,
      existingProjects,
      existingTasks,
      existingSessions,
      existingTopics,
      existingChecklist,
      existingJobs,
      existingNotes,
    ] = await Promise.all([
      tx.select().from(courses).where(ownerMatch(courses.userId, ownerId)),
      tx.select().from(projects).where(ownerMatch(projects.userId, ownerId)),
      tx.select().from(tasks).where(ownerMatch(tasks.userId, ownerId)),
      tx.select().from(studySessions).where(ownerMatch(studySessions.userId, ownerId)),
      tx.select().from(interviewTopics).where(ownerMatch(interviewTopics.userId, ownerId)),
      tx.select().from(interviewChecklist).where(ownerMatch(interviewChecklist.userId, ownerId)),
      tx.select().from(jobApplications).where(ownerMatch(jobApplications.userId, ownerId)),
      tx.select().from(learningNotes).where(ownerMatch(learningNotes.userId, ownerId)),
    ]);

    const courseIds = existingCourses.map((c) => c.id);
    const projectIds = existingProjects.map((p) => p.id);
    const topicIds = existingTopics.map((t) => t.id);
    const [existingCourseTopics, existingFeatures, existingQuestions] = await Promise.all([
      courseIds.length
        ? tx.select().from(courseTopics).where(inArray(courseTopics.courseId, courseIds))
        : [],
      projectIds.length
        ? tx.select().from(projectFeatures).where(inArray(projectFeatures.projectId, projectIds))
        : [],
      topicIds.length
        ? tx.select().from(interviewQuestions).where(inArray(interviewQuestions.topicId, topicIds))
        : [],
    ]);

    const courseByKey = new Map(existingCourses.map((c) => [courseKey(c.title, c.category), c.id]));
    const existingTopicKeys = new Set(
      existingCourseTopics.map((t) => courseTopicKey(t.courseId, t.title, t.kind)),
    );
    const courseIdMap = new Map<number, number>();

    for (const course of data.courses) {
      const key = courseKey(course.title, course.category);
      let targetCourseId = courseByKey.get(key);
      if (targetCourseId === undefined) {
        const [inserted] = await tx
          .insert(courses)
          .values({
            userId: ownerId,
            title: course.title,
            category: course.category,
            priority: course.priority,
            durationHours: course.durationHours,
            description: course.description,
            objectives: course.objectives,
            status: course.status,
            progressManual: course.progressManual,
            weight: course.weight,
            sortOrder: course.sortOrder,
            isSeeded: course.isSeeded,
            link: course.link,
            notes: course.notes,
            startedAt: toDate(course.startedAt),
            completedAt: toDate(course.completedAt),
            createdAt: new Date(course.createdAt),
            updatedAt: new Date(course.updatedAt),
          })
          .returning({ id: courses.id });
        targetCourseId = inserted!.id;
        courseByKey.set(key, targetCourseId);
        imported.courses += 1;
      } else {
        skipped.courses += 1;
      }
      courseIdMap.set(course.id, targetCourseId);

      for (const topic of course.topics) {
        const tKey = courseTopicKey(targetCourseId, topic.title, topic.kind);
        if (!existingTopicKeys.has(tKey)) {
          await tx.insert(courseTopics).values({
            courseId: targetCourseId,
            title: topic.title,
            description: topic.description,
            kind: topic.kind,
            isCompleted: topic.isCompleted,
            sortOrder: topic.sortOrder,
          });
          existingTopicKeys.add(tKey);
        }
      }
    }

    const projectByKey = new Map(existingProjects.map((p) => [norm(p.name), p.id]));
    const existingFeatureKeys = new Set(
      existingFeatures.map((f) => projectFeatureKey(f.projectId, f.title)),
    );
    const projectIdMap = new Map<number, number>();

    for (const project of data.projects) {
      const key = norm(project.name);
      let targetProjectId = projectByKey.get(key);
      if (targetProjectId === undefined) {
        const [inserted] = await tx
          .insert(projects)
          .values({
            userId: ownerId,
            name: project.name,
            description: project.description,
            status: project.status,
            startedAt: toDate(project.startedAt),
            targetDate: project.targetDate,
            completedAt: toDate(project.completedAt),
            isSeeded: project.isSeeded,
            sortOrder: project.sortOrder,
            createdAt: new Date(project.createdAt),
            updatedAt: new Date(project.updatedAt),
          })
          .returning({ id: projects.id });
        targetProjectId = inserted!.id;
        projectByKey.set(key, targetProjectId);
        imported.projects += 1;
      } else {
        skipped.projects += 1;
      }
      projectIdMap.set(project.id, targetProjectId);

      for (const feature of project.features) {
        const fKey = projectFeatureKey(targetProjectId, feature.title);
        if (!existingFeatureKeys.has(fKey)) {
          await tx.insert(projectFeatures).values({
            projectId: targetProjectId,
            title: feature.title,
            description: feature.description,
            status: feature.status,
            priority: feature.priority,
            checklist: feature.checklist,
            targetDate: feature.targetDate,
            notes: feature.notes,
            sortOrder: feature.sortOrder,
            createdAt: new Date(feature.createdAt),
            updatedAt: new Date(feature.updatedAt),
          });
          existingFeatureKeys.add(fKey);
        }
      }
    }

    const taskByKey = new Map(
      existingTasks.map((t) => [
        taskKey(t.title, t.plannedDate, t.type, t.relatedCourseId, t.relatedProjectId),
        t.id,
      ]),
    );
    const taskIdMap = new Map<number, number>();

    for (const task of data.tasks) {
      const mappedCourseId =
        task.relatedCourseId !== null ? courseIdMap.get(task.relatedCourseId) ?? null : null;
      const mappedProjectId =
        task.relatedProjectId !== null ? projectIdMap.get(task.relatedProjectId) ?? null : null;
      const key = taskKey(task.title, task.plannedDate, task.type, mappedCourseId, mappedProjectId);
      let targetTaskId = taskByKey.get(key);
      if (targetTaskId === undefined) {
        const [inserted] = await tx
          .insert(tasks)
          .values({
            userId: ownerId,
            title: task.title,
            description: task.description,
            type: task.type,
            relatedCourseId: mappedCourseId,
            relatedProjectId: mappedProjectId,
            plannedDate: task.plannedDate,
            dueDate: task.dueDate,
            estimatedMinutes: task.estimatedMinutes,
            actualMinutes: task.actualMinutes,
            status: task.status,
            priority: task.priority,
            completedAt: toDate(task.completedAt),
            createdAt: new Date(task.createdAt),
            updatedAt: new Date(task.updatedAt),
          })
          .returning({ id: tasks.id });
        targetTaskId = inserted!.id;
        taskByKey.set(key, targetTaskId);
        imported.tasks += 1;
      } else {
        skipped.tasks += 1;
      }
      taskIdMap.set(task.id, targetTaskId);
    }

    const existingSessionKeys = new Set(
      existingSessions.map((s) =>
        sessionKey(s.startedAt.toISOString(), s.durationMinutes, s.courseId, s.taskId),
      ),
    );
    for (const session of data.studySessions) {
      const mappedCourseId =
        session.courseId !== null ? courseIdMap.get(session.courseId) ?? null : null;
      const mappedTaskId = session.taskId !== null ? taskIdMap.get(session.taskId) ?? null : null;
      const sKey = sessionKey(
        session.startedAt,
        session.durationMinutes,
        mappedCourseId,
        mappedTaskId,
      );
      if (!existingSessionKeys.has(sKey)) {
        await tx.insert(studySessions).values({
          userId: ownerId,
          courseId: mappedCourseId,
          taskId: mappedTaskId,
          startedAt: new Date(session.startedAt),
          endedAt: toDate(session.endedAt),
          durationMinutes: session.durationMinutes,
          notes: session.notes,
          createdAt: new Date(session.createdAt),
        });
        existingSessionKeys.add(sKey);
        imported.studySessions += 1;
      } else {
        skipped.studySessions += 1;
      }
    }

    const topicByKey = new Map(
      existingTopics.map((t) => [interviewTopicKey(t.name, t.category), t.id]),
    );
    const existingQuestionKeys = new Set<string>();
    for (const q of existingQuestions) {
      if (q.questionVi.trim()) existingQuestionKeys.add(interviewQuestionKey(q.topicId, q.questionVi));
      if (q.questionEn.trim()) existingQuestionKeys.add(interviewQuestionKey(q.topicId, q.questionEn));
    }
    const interviewTopicIdMap = new Map<number, number>();

    for (const topic of data.interviewTopics) {
      const key = interviewTopicKey(topic.name, topic.category);
      let targetTopicId = topicByKey.get(key);
      if (targetTopicId === undefined) {
        const [inserted] = await tx
          .insert(interviewTopics)
          .values({
            userId: ownerId,
            name: topic.name,
            category: topic.category,
            status: topic.status,
            lastReviewedAt: toDate(topic.lastReviewedAt),
            notes: topic.notes,
            sortOrder: topic.sortOrder,
            isSeeded: topic.isSeeded,
            createdAt: new Date(topic.createdAt),
            updatedAt: new Date(topic.updatedAt),
          })
          .returning({ id: interviewTopics.id });
        targetTopicId = inserted!.id;
        topicByKey.set(key, targetTopicId);
        imported.interviewTopics += 1;
      } else {
        skipped.interviewTopics += 1;
      }
      interviewTopicIdMap.set(topic.id, targetTopicId);

      for (const question of topic.questions) {
        const fields = normalizeImportedQuestion(question);
        const candidateKeys = [fields.questionVi, fields.questionEn]
          .filter((text) => text.trim().length > 0)
          .map((text) => interviewQuestionKey(targetTopicId, text));
        const alreadyExists = candidateKeys.some((qKey) => existingQuestionKeys.has(qKey));
        if (!alreadyExists) {
          await tx.insert(interviewQuestions).values({
            topicId: targetTopicId,
            questionVi: fields.questionVi,
            questionEn: fields.questionEn,
            answerVi: fields.answerVi,
            answerEn: fields.answerEn,
            confidenceLevel: question.confidenceLevel,
            lastReviewedAt: toDate(question.lastReviewedAt),
            createdAt: new Date(question.createdAt),
            updatedAt: new Date(question.updatedAt),
          });
          for (const qKey of candidateKeys) {
            existingQuestionKeys.add(qKey);
          }
        }
      }
    }

    const existingChecklistKeys = new Set(
      existingChecklist.map((c) => interviewChecklistKey(c.title, c.category)),
    );
    for (const item of data.interviewChecklist) {
      const cKey = interviewChecklistKey(item.title, item.category);
      if (!existingChecklistKeys.has(cKey)) {
        await tx.insert(interviewChecklist).values({
          userId: ownerId,
          title: item.title,
          category: item.category,
          isCompleted: item.isCompleted,
          notes: item.notes,
          sortOrder: item.sortOrder,
          isSeeded: item.isSeeded,
          createdAt: new Date(item.createdAt),
        });
        existingChecklistKeys.add(cKey);
      }
    }

    const existingJobKeys = new Set(
      existingJobs.map((j) => jobKey(j.company, j.position, j.appliedAt)),
    );
    for (const job of data.jobApplications) {
      const jKey = jobKey(job.company, job.position, job.appliedAt);
      if (!existingJobKeys.has(jKey)) {
        await tx.insert(jobApplications).values({
          userId: ownerId,
          company: job.company,
          position: job.position,
          jobUrl: job.jobUrl,
          appliedAt: job.appliedAt,
          status: job.status,
          contactPerson: job.contactPerson,
          followUpAt: job.followUpAt,
          notes: job.notes,
          cvVersion: job.cvVersion,
          createdAt: new Date(job.createdAt),
          updatedAt: new Date(job.updatedAt),
        });
        existingJobKeys.add(jKey);
        imported.jobApplications += 1;
      } else {
        skipped.jobApplications += 1;
      }
    }

    const existingNoteKeys = new Set(
      existingNotes.map((n) => noteKey(n.title, n.relatedType, n.relatedId)),
    );
    for (const note of data.learningNotes) {
      let mappedRelatedType = note.relatedType;
      let mappedRelatedId: number | null = null;
      if (note.relatedType === 'course' && note.relatedId !== null) {
        mappedRelatedId = courseIdMap.get(note.relatedId) ?? null;
      } else if (note.relatedType === 'task' && note.relatedId !== null) {
        mappedRelatedId = taskIdMap.get(note.relatedId) ?? null;
      } else if (note.relatedType === 'project' && note.relatedId !== null) {
        mappedRelatedId = projectIdMap.get(note.relatedId) ?? null;
      } else if (note.relatedType === 'interview_topic' && note.relatedId !== null) {
        mappedRelatedId = interviewTopicIdMap.get(note.relatedId) ?? null;
      }
      if (mappedRelatedType !== 'general' && mappedRelatedId === null) {
        mappedRelatedType = 'general';
      }
      const nKey = noteKey(note.title, mappedRelatedType, mappedRelatedId);
      if (!existingNoteKeys.has(nKey)) {
        await tx.insert(learningNotes).values({
          userId: ownerId,
          title: note.title,
          contentMarkdown: note.contentMarkdown,
          relatedType: mappedRelatedType,
          relatedId: mappedRelatedId,
          createdAt: new Date(note.createdAt),
          updatedAt: new Date(note.updatedAt),
        });
        existingNoteKeys.add(nKey);
        imported.learningNotes += 1;
      } else {
        skipped.learningNotes += 1;
      }
    }
  });

  return {
    mode: 'merge',
    imported,
    skipped,
  };
}

export function exportRouter(db: AppDb): Router {
  const router = Router();

  router.get(
    '/export',
    asyncHandler(async (_req, res) => {
      const payload = await buildExport(db, getOwnerId(res));
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="learning-road-backup-${payload.exportedAt.slice(0, 10)}.json"`,
      );
      res.json(payload);
    }),
  );

  router.post(
    '/import/preview',
    asyncHandler(async (req, res) => {
      const input = parseInput(importSchema, req.body);
      const preview = await previewMerge(db, input, getOwnerId(res));
      res.json(preview);
    }),
  );

  router.post(
    '/import',
    asyncHandler(async (req, res) => {
      const ownerId = getOwnerId(res);
      const rawMode = typeof req.query.mode === 'string' ? req.query.mode : 'replace';
      if (rawMode !== 'replace' && rawMode !== 'merge') {
        throw new AppError(400, 'INVALID_QUERY', 'Chế độ import phải là replace hoặc merge.');
      }
      const mode: ImportMode = rawMode;
      const input = parseInput(importSchema, req.body);
      try {
        const result =
          mode === 'merge'
            ? await mergeRestore(db, input.data, ownerId)
            : await restore(db, input.data, ownerId);
        res.json({ mode, ...result });
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === '23503' || code === '23505' || code === '22P02') {
          throw new AppError(
            422,
            'IMPORT_CONFLICT',
            'File import có dữ liệu không hợp lệ hoặc quan hệ bị thiếu. Không có thay đổi nào được lưu.',
          );
        }
        throw error;
      }
    }),
  );

  return router;
}
