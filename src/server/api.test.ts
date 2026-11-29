import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { closeTestDb, createTestDb } from './db/client';
import { seedDatabase } from './db/seed';
import { createApp } from './app';
import { resetAiRateLimitForTests } from './routes/ai';
import { setAiProviderForTests } from './services/ai';
import type { AppDb } from './db/client';
import type {
  AiInterviewReviewResponse,
  AiInterviewTopicTranslateResponse,
  AiInterviewTranslateResponse,
  AiSettings,
  AiStatus,
  AiStudyPlanResponse,
  AiTestResponse,
  AiWeeklyCoachResponse,
  AnalyticsData,
  CourseDetail,
  CoursesResponse,
  DashboardData,
  ExportPayload,
  ImportPreviewResult,
  ImportResult,
  InterviewQuestion,
  InterviewResponse,
  JobsResponse,
  NotesResponse,
  ProjectsResponse,
  SearchResponse,
  SessionsResponse,
  TasksResponse,
} from '../shared/types';

let db: AppDb;
let app: Express;

beforeAll(async () => {
  db = await createTestDb();
  await seedDatabase(db);
  app = createApp(db);
});

afterAll(async () => {
  await closeTestDb();
});

async function dashboard(): Promise<DashboardData> {
  const response = await request(app).get('/api/dashboard').expect(200);
  return response.body as DashboardData;
}

describe('seed and dashboard', () => {
  it('seeds the roadmap with groups A/B/C and no fake progress', async () => {
    const response = await request(app).get('/api/courses').expect(200);
    const body = response.body as CoursesResponse;
    expect(body.courses.length).toBeGreaterThan(20);
    expect(new Set(body.courses.map((course) => course.category))).toEqual(
      new Set(['A', 'B', 'C']),
    );
    expect(body.courses.every((course) => course.progress === 0)).toBe(true);
    expect(body.courses.every((course) => course.status === 'not_started')).toBe(true);
    expect(body.courses.every((course) => course.studyMinutes === 0)).toBe(true);

    const data = await dashboard();
    expect(data.roadmap.progress).toBe(0);
    expect(data.study.totalMinutes).toBe(0);
    expect(data.tasks.today).toHaveLength(0);
    expect(data.jobs.total).toBe(0);
    expect(data.dataStatus.studySessions).toBe(false);
  });
});

describe('course tracker', () => {
  it('updates status, checklist and requires explicit completion', async () => {
    const courses = (await request(app).get('/api/courses').expect(200))
      .body as CoursesResponse;
    const course = courses.courses.find((item) => item.title === 'Learn TypeScript');
    expect(course).toBeDefined();
    const id = course!.id;

    const started = await request(app)
      .patch(`/api/courses/${id}`)
      .send({ status: 'in_progress' })
      .expect(200);
    const startedBody = started.body as CourseDetail;
    expect(startedBody.status).toBe('in_progress');
    expect(startedBody.startedAt).not.toBeNull();
    expect(startedBody.completedAt).toBeNull();

    const topics = startedBody.topics.filter((topic) => topic.kind === 'content');
    expect(topics.length).toBeGreaterThan(0);
    for (const topic of topics) {
      await request(app).patch(`/api/topics/${topic.id}`).send({ isCompleted: true }).expect(200);
    }

    const inProgress = (await request(app).get(`/api/courses/${id}`).expect(200))
      .body as CourseDetail;
    expect(inProgress.progress).toBeGreaterThan(0);
    expect(inProgress.progress).toBeLessThan(100);
    expect(inProgress.status).toBe('in_progress');
    expect(inProgress.completedAt).toBeNull();

    const completed = await request(app)
      .patch(`/api/courses/${id}`)
      .send({ status: 'completed' })
      .expect(200);
    const completedBody = completed.body as CourseDetail;
    expect(completedBody.status).toBe('completed');
    expect(completedBody.completedAt).not.toBeNull();

    const data = await dashboard();
    expect(data.roadmap.progress).toBeGreaterThan(0);
    expect(data.roadmap.byStatus.completed).toBe(1);
  });

  it('rejects manual progress when a checklist exists and validates input', async () => {
    const courses = (await request(app).get('/api/courses').expect(200))
      .body as CoursesResponse;
    const course = courses.courses.find((item) => item.title === 'Learn SQL')!;

    await request(app)
      .patch(`/api/courses/${course.id}`)
      .send({ progressManual: 80 })
      .expect(422);

    await request(app)
      .post('/api/courses')
      .send({ title: '', category: 'A' })
      .expect(422);

    const created = await request(app)
      .post('/api/courses')
      .send({
        title: 'Custom course for tests',
        category: 'B',
        durationHours: 5,
        progressManual: 40,
      })
      .expect(201);
    const createdBody = created.body as CourseDetail;
    expect(createdBody.progress).toBe(40);

    const withTopic = await request(app)
      .post(`/api/courses/${createdBody.id}/topics`)
      .send({ title: 'Topic mới' })
      .expect(201);
    expect(withTopic.body.kind).toBe('content');

    const refreshed = (await request(app).get(`/api/courses/${createdBody.id}`).expect(200))
      .body as CourseDetail;
    expect(refreshed.progressManual).toBeNull();
    expect(refreshed.progress).toBe(0);

    await request(app).delete(`/api/courses/${createdBody.id}`).expect(204);
  });
});

describe('study sessions', () => {
  it('records real study time and reflects it in the dashboard', async () => {
    const before = await dashboard();
    const courses = (await request(app).get('/api/courses').expect(200))
      .body as CoursesResponse;
    const course = courses.courses.find((item) => item.title === 'Learn Docker')!;

    const created = await request(app)
      .post('/api/study-sessions')
      .send({
        courseId: course.id,
        startedAt: new Date(Date.now() - 90 * 60 * 1000).toISOString(),
        durationMinutes: 90,
        notes: 'Docker compose practice',
      })
      .expect(201);
    const session = created.body as { id: number; durationMinutes: number; courseTitle: string };
    expect(session.durationMinutes).toBe(90);
    expect(session.courseTitle).toBe('Learn Docker');

    const sessions = (await request(app).get('/api/study-sessions').expect(200))
      .body as SessionsResponse;
    expect(sessions.sessions.length).toBe(1);
    expect(sessions.totalMinutes).toBe(90);

    const after = await dashboard();
    expect(after.study.totalMinutes).toBe(before.study.totalMinutes + 90);
    expect(after.study.todayMinutes).toBeGreaterThanOrEqual(90);
    expect(after.study.streakDays).toBeGreaterThanOrEqual(1);
    expect(after.dataStatus.studySessions).toBe(true);

    await request(app)
      .post('/api/study-sessions')
      .send({ startedAt: new Date().toISOString(), endedAt: new Date(Date.now() - 3600000).toISOString() })
      .expect(422);

    await request(app).delete(`/api/study-sessions/${session.id}`).expect(204);
  });
});

describe('daily planner', () => {
  it('creates tasks, completes them explicitly and keeps overdue tasks open', async () => {
    const data = await dashboard();
    const today = data.today;
    const yesterday = new Date(`${today}T00:00:00Z`);
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);
    const yesterdayString = yesterday.toISOString().slice(0, 10);

    const task = await request(app)
      .post('/api/tasks')
      .send({
        title: 'Ôn TypeScript generics',
        type: 'study',
        plannedDate: today,
        estimatedMinutes: 45,
      })
      .expect(201);
    const taskBody = task.body as { id: number; status: string };
    expect(taskBody.status).toBe('todo');

    const overdue = await request(app)
      .post('/api/tasks')
      .send({ title: 'Task quá hạn', plannedDate: yesterdayString })
      .expect(201);
    const overdueBody = overdue.body as { id: number; status: string };
    expect(overdueBody.status).toBe('todo');

    const todayList = (await request(app).get(`/api/tasks?scope=today&date=${today}`).expect(200))
      .body as TasksResponse;
    expect(todayList.tasks.some((item) => item.id === taskBody.id)).toBe(true);

    const overdueList = (await request(app).get('/api/tasks?scope=overdue').expect(200))
      .body as TasksResponse;
    const overdueItem = overdueList.tasks.find((item) => item.id === overdueBody.id);
    expect(overdueItem?.status).toBe('todo');
    expect(overdueItem?.completedAt).toBeNull();

    await request(app)
      .patch(`/api/tasks/${taskBody.id}`)
      .send({ status: 'done', actualMinutes: 40 })
      .expect(200);

    const afterData = await dashboard();
    const completed = afterData.tasks.today.find((item) => item.id === taskBody.id);
    expect(completed?.status).toBe('done');
    expect(completed?.completedAt).not.toBeNull();
    expect(afterData.tasks.completedToday).toBeGreaterThanOrEqual(1);

    await request(app)
      .post(`/api/tasks/${overdueBody.id}/reschedule`)
      .send({ plannedDate: today })
      .expect(200);
    const rescheduled = (await request(app).get(`/api/tasks?scope=today&date=${today}`).expect(200))
      .body as TasksResponse;
    expect(rescheduled.tasks.some((item) => item.id === overdueBody.id)).toBe(true);

    await request(app).post('/api/tasks').send({ title: '' }).expect(422);
    await request(app)
      .post('/api/tasks')
      .send({ title: 'Invalid completed', completedAt: new Date().toISOString(), status: 'todo' })
      .expect(422);

    await request(app).delete(`/api/tasks/${taskBody.id}`).expect(204);
    await request(app).delete(`/api/tasks/${overdueBody.id}`).expect(204);
  });
});

describe('portfolio, interview, notes and jobs', () => {
  it('tracks project features and interview preparation from real data', async () => {
    const projects = (await request(app).get('/api/projects').expect(200))
      .body as ProjectsResponse;
    expect(projects.projects.length).toBe(1);
    const project = projects.projects[0]!;
    expect(project.features.length).toBeGreaterThan(5);
    const feature = project.features[0]!;

    const updated = await request(app)
      .patch(`/api/features/${feature.id}`)
      .send({
        status: 'in_progress',
        checklist: feature.checklist.map((item, index) => ({ ...item, done: index === 0 })),
      })
      .expect(200);
    expect(updated.body.status).toBe('in_progress');

    const interview = (await request(app).get('/api/interview').expect(200))
      .body as InterviewResponse;
    expect(interview.topics.length).toBeGreaterThan(5);
    expect(interview.checklist.length).toBeGreaterThan(5);
    const topic = interview.topics.find((item) => item.name === 'JavaScript')!;
    expect(topic.questions.length).toBeGreaterThan(0);

    await request(app)
      .patch(`/api/interview/topics/${topic.id}`)
      .send({ status: 'reviewing' })
      .expect(200);

    await request(app)
      .patch(`/api/interview/questions/${topic.questions[0]!.id}`)
      .send({ confidenceLevel: 4, answer: 'Câu trả lời thử nghiệm' })
      .expect(200);

    const note = await request(app)
      .post('/api/notes')
      .send({
        title: 'Ghi chú TypeScript',
        contentMarkdown: 'Generic là gì?',
        relatedType: 'project',
        relatedId: project.id,
      })
      .expect(201);
    expect(note.body.relatedType).toBe('project');
    await request(app).delete(`/api/notes/${note.body.id}`).expect(204);

    const jobs = await request(app)
      .post('/api/jobs')
      .send({ company: 'Acme', position: 'Frontend Developer', status: 'applied' })
      .expect(201);
    await request(app)
      .patch(`/api/jobs/${jobs.body.id}`)
      .send({ status: 'interviewing', followUpAt: '2000-01-01' })
      .expect(200);

    const jobList = (await request(app).get('/api/jobs').expect(200)).body as JobsResponse;
    expect(jobList.summary.interviewing).toBe(1);
    const data = await dashboard();
    expect(data.jobs.byStatus.interviewing).toBe(1);
    expect(data.jobs.followUps.some((job) => job.company === 'Acme')).toBe(true);

    const notes = (await request(app).get('/api/notes').expect(200)).body as NotesResponse;
    expect(notes.notes.length).toBe(0);
  });
});

describe('settings, export and import', () => {
  it('updates settings and validates them', async () => {
    await request(app)
      .patch('/api/settings')
      .send({ timezone: 'Not/AZone' })
      .expect(422);

    const updated = await request(app)
      .patch('/api/settings')
      .send({
        timezone: 'Asia/Ho_Chi_Minh',
        dailyGoalMinutes: 120,
        weeklyGoalMinutes: 600,
        roadmapStartDate: '2026-12-01',
        preferredStudyDays: [1, 2, 3, 4, 5, 6],
      })
      .expect(200);
    expect(updated.body.dailyGoalMinutes).toBe(120);
    expect(updated.body.roadmapStartDate).toBe('2026-12-01');
  });

  it('exports and restores a backup without losing real data', async () => {
    const before = (await request(app).get('/api/export').expect(200)).body as ExportPayload;
    expect(before.app).toBe('learning-road');
    expect(before.data.courses.length).toBeGreaterThan(20);

    await request(app)
      .post('/api/tasks')
      .send({ title: 'Task chỉ tồn tại trước khi import' })
      .expect(201);

    const importResponse = await request(app)
      .post('/api/import')
      .send(before)
      .expect(200);
    expect(importResponse.body.imported.courses).toBe(before.data.courses.length);

    const tasks = (await request(app).get('/api/tasks').expect(200)).body as TasksResponse;
    expect(tasks.tasks.some((task) => task.title === 'Task chỉ tồn tại trước khi import')).toBe(false);

    const after = (await request(app).get('/api/export').expect(200)).body as ExportPayload;
    expect(after.data.studySessions.length).toBe(before.data.studySessions.length);
    expect(after.data.courses.length).toBe(before.data.courses.length);

    const created = await request(app)
      .post('/api/tasks')
      .send({ title: 'Task sau import' })
      .expect(201);
    expect(created.body.id).toBeGreaterThan(0);

    await request(app)
      .post('/api/import')
      .send({ app: 'learning-road', version: 1, data: {} })
      .expect(422);
  });
});

describe('ai integration', () => {
  it('reports disabled status and returns 503 when AI_API_KEY is not configured', async () => {
    const previousKey = process.env.AI_API_KEY;
    delete process.env.AI_API_KEY;
    resetAiRateLimitForTests();

    try {
      const status = (await request(app).get('/api/ai/status').expect(200)).body as AiStatus;
      expect(status.enabled).toBe(false);

      const res = await request(app)
        .post('/api/ai/interview-review')
        .send({ questionId: 1, answer: 'Closure giữ lexical scope.' })
        .expect(503);
      expect(res.body.error.code).toBe('AI_NOT_CONFIGURED');
    } finally {
      if (previousKey !== undefined) process.env.AI_API_KEY = previousKey;
    }
  });

  it('validates structured outputs, supports SSE streaming and keeps user data human-in-the-loop', async () => {
    const previousKey = process.env.AI_API_KEY;
    const previousModel = process.env.AI_MODEL;
    process.env.AI_API_KEY = 'test-key-not-exposed';
    process.env.AI_MODEL = 'gpt-4o-mini-test';
    resetAiRateLimitForTests();

    const courses = (await request(app).get('/api/courses').expect(200)).body as CoursesResponse;
    const sqlCourse = courses.courses.find((c) => c.title === 'Learn SQL')!;
    const interview = (await request(app).get('/api/interview').expect(200))
      .body as InterviewResponse;
    const jsTopic = interview.topics.find((t) => t.name === 'JavaScript')!;
    const question = jsTopic.questions[0]!;

    setAiProviderForTests({
      async complete({ messages, jsonMode }) {
        const userMessage = messages.find((m) => m.role === 'user')?.content ?? '';
        if (jsonMode && userMessage.includes('"question"')) {
          return [
            '```json',
            JSON.stringify({
              suggestedConfidence: 4,
              summary: 'Giải thích đúng bản chất lexical environment.',
              strengths: ['Nêu rõ phạm vi biến'],
              missingPoints: ['Cần thêm ví dụ về memory leak'],
              improvedAnswer: 'Closure là hàm ghi nhớ lexical scope ngay cả khi hàm cha đã kết thúc.',
              followUpQuestions: ['Khi nào Closure gây rò rỉ bộ nhớ trong SPA?'],
            }),
            '```',
          ].join('\n');
        }
        if (jsonMode && userMessage.includes('"dailyGoalMinutes"')) {
          return JSON.stringify({
            summary: 'Lịch học 3 ngày tập trung vào SQL JOIN và Index.',
            tasks: [
              {
                title: 'Thực hành INNER JOIN và LEFT JOIN',
                description: 'Viết 5 truy vấn JOIN trên bảng courses và tasks',
                type: 'practice',
                relatedCourseId: sqlCourse.id,
                plannedDate: '2026-12-01',
                estimatedMinutes: 60,
                priority: 'high',
              },
            ],
          });
        }
        return '### 1. Đánh giá nhịp độ\nBạn đã duy trì tiến độ tốt trong tuần này.';
      },
      async *stream() {
        yield '### 1. Đánh giá nhịp độ\n';
        yield 'Tiến độ thật từ database.';
      },
    });

    try {
      const status = (await request(app).get('/api/ai/status').expect(200)).body as AiStatus;
      expect(status.enabled).toBe(true);
      expect(status.model).toBe('gpt-4o-mini-test');

      await request(app)
        .post('/api/ai/interview-review')
        .send({ questionId: -5 })
        .expect(422);

      const reviewRes = await request(app)
        .post('/api/ai/interview-review')
        .send({ questionId: question.id, answer: 'Closure truy cập biến bên ngoài.' })
        .expect(200);
      const review = reviewRes.body as AiInterviewReviewResponse;
      expect(review.questionId).toBe(question.id);
      expect(review.suggestedConfidence).toBe(4);
      expect(review.followUpQuestions.length).toBe(1);

      const tasksBefore = (await request(app).get('/api/tasks').expect(200)).body as TasksResponse;
      const planRes = await request(app)
        .post('/api/ai/study-plan')
        .send({ courseId: sqlCourse.id, startDate: '2026-12-01', days: 3 })
        .expect(200);
      const plan = planRes.body as AiStudyPlanResponse;
      expect(plan.tasks).toHaveLength(1);
      expect(plan.tasks[0]!.courseTitle).toBe('Learn SQL');
      expect(plan.tasks[0]!.plannedDate).toBe('2026-12-01');

      const tasksAfter = (await request(app).get('/api/tasks').expect(200)).body as TasksResponse;
      expect(tasksAfter.tasks.length).toBe(tasksBefore.tasks.length);

      const coachJson = await request(app)
        .post('/api/ai/weekly-coaching')
        .send({ stream: false, focusNote: 'Tập trung backend' })
        .expect(200);
      expect((coachJson.body as AiWeeklyCoachResponse).markdown).toContain('Đánh giá nhịp độ');

      const coachStream = await request(app)
        .post('/api/ai/weekly-coaching')
        .set('Accept', 'text/event-stream')
        .send({ stream: true })
        .expect(200);
      expect(coachStream.headers['content-type']).toContain('text/event-stream');
      expect(coachStream.text).toContain('"chunk":"### 1. Đánh giá nhịp độ\\n"');
      expect(coachStream.text).toContain('"done":true');

      setAiProviderForTests({
        async complete() {
          return '{"wrong":"schema"}';
        },
        async *stream() {
          yield '';
        },
      });

      const invalidOutput = await request(app)
        .post('/api/ai/interview-review')
        .send({ questionId: question.id })
        .expect(502);
      expect(invalidOutput.body.error.code).toBe('AI_INVALID_OUTPUT');
    } finally {
      setAiProviderForTests(null);
      if (previousKey === undefined) delete process.env.AI_API_KEY;
      else process.env.AI_API_KEY = previousKey;
      if (previousModel === undefined) delete process.env.AI_MODEL;
      else process.env.AI_MODEL = previousModel;
    }
  });

  it('allows configuring, testing, masking, preserving and resetting AI settings via UI API without leaking to export', async () => {
    const previousKey = process.env.AI_API_KEY;
    const previousBaseUrl = process.env.AI_BASE_URL;
    const previousModel = process.env.AI_MODEL;
    const previousTemperature = process.env.AI_TEMPERATURE;
    const previousReasoning = process.env.AI_REASONING_EFFORT;
    const previousSessionId = process.env.AI_SESSION_ID;

    delete process.env.AI_API_KEY;
    process.env.AI_BASE_URL = 'https://api.openai.com/v1';
    process.env.AI_MODEL = 'env-default-model';
    process.env.AI_TEMPERATURE = '0.6';
    process.env.AI_REASONING_EFFORT = 'max';
    process.env.AI_SESSION_ID = 'ses_env_default';
    resetAiRateLimitForTests();

    try {
      const initial = (await request(app).get('/api/ai/settings').expect(200)).body as AiSettings;
      expect(initial.enabled).toBe(false);
      expect(initial.hasCustomConfig).toBe(false);
      expect(initial.apiKeySource).toBe('none');
      expect(initial.hasApiKey).toBe(false);
      expect(initial.maskedApiKey).toBeNull();
      expect(initial.model).toBe('env-default-model');
      expect(initial.temperature).toBe(0.6);
      expect(initial.envDefaults.temperature).toBe(0.6);
      expect(initial.reasoningEffort).toBe('max');
      expect(initial.customHeaders).toEqual([
        { key: 'x-opencode-session', value: 'ses_env_default' },
      ]);

      await request(app)
        .patch('/api/ai/settings')
        .send({ baseUrl: 'ftp://invalid.example.com' })
        .expect(422);

      await request(app)
        .patch('/api/ai/settings')
        .send({ temperature: -0.1 })
        .expect(422);

      await request(app)
        .patch('/api/ai/settings')
        .send({ temperature: 2.5 })
        .expect(422);

      await request(app)
        .patch('/api/ai/settings')
        .send({ timeoutMs: 250 })
        .expect(422);

      await request(app)
        .patch('/api/ai/settings')
        .send({ customHeaders: [{ key: 'Authorization', value: 'Bearer evil' }] })
        .expect(422);

      await request(app)
        .patch('/api/ai/settings')
        .send({
          customHeaders: [
            { key: 'X-Title', value: 'A' },
            { key: 'x-title', value: 'B' },
          ],
        })
        .expect(422);

      await request(app)
        .patch('/api/ai/settings')
        .send({ customHeaders: [{ key: 'Bad Header!', value: 'val' }] })
        .expect(422);

      const saved = (
        await request(app)
          .patch('/api/ai/settings')
          .send({
            apiKey: 'sk-ui-secret-9999',
            baseUrl: 'https://openrouter.ai/api/v1///',
            model: 'openai/gpt-4o-mini',
            temperature: 0.35,
            reasoningEffort: '',
            customHeaders: [
              { key: 'x-opencode-session', value: 'ses_custom_session' },
              { key: 'X-Title', value: 'Learning Road' },
            ],
            timeoutMs: 45000,
          })
          .expect(200)
      ).body as AiSettings;

      expect(saved.enabled).toBe(true);
      expect(saved.hasCustomConfig).toBe(true);
      expect(saved.apiKeySource).toBe('ui');
      expect(saved.hasApiKey).toBe(true);
      expect(saved.maskedApiKey).toBe('sk-u••••9999');
      expect(JSON.stringify(saved)).not.toContain('sk-ui-secret-9999');
      expect(saved.baseUrl).toBe('https://openrouter.ai/api/v1');
      expect(saved.model).toBe('openai/gpt-4o-mini');
      expect(saved.temperature).toBe(0.35);
      expect(saved.reasoningEffort).toBe('');
      expect(saved.customHeaders).toEqual([
        { key: 'x-opencode-session', value: 'ses_custom_session' },
        { key: 'X-Title', value: 'Learning Road' },
      ]);
      expect(saved.timeoutMs).toBe(45000);
      expect(saved.updatedAt).not.toBeNull();

      const statusAfterSave = (await request(app).get('/api/ai/status').expect(200))
        .body as AiStatus;
      expect(statusAfterSave).toEqual({
        enabled: true,
        model: 'openai/gpt-4o-mini',
        baseUrl: 'https://openrouter.ai/api/v1',
      });

      const exported = (await request(app).get('/api/export').expect(200)).body as ExportPayload;
      expect(JSON.stringify(exported)).not.toContain('sk-ui-secret-9999');

      // Updating model without sending apiKey or temperature preserves the stored values
      const updatedModel = (
        await request(app)
          .patch('/api/ai/settings')
          .send({ model: 'google/gemini-2.5-flash' })
          .expect(200)
      ).body as AiSettings;
      expect(updatedModel.enabled).toBe(true);
      expect(updatedModel.apiKeySource).toBe('ui');
      expect(updatedModel.maskedApiKey).toBe('sk-u••••9999');
      expect(updatedModel.model).toBe('google/gemini-2.5-flash');
      expect(updatedModel.temperature).toBe(0.35);
      expect(updatedModel.reasoningEffort).toBe('');
      expect(updatedModel.customHeaders).toEqual([
        { key: 'x-opencode-session', value: 'ses_custom_session' },
        { key: 'X-Title', value: 'Learning Road' },
      ]);

      const capturedConfigs: Array<{
        apiKey: string;
        baseUrl: string;
        model: string;
        temperature: number | null;
        reasoningEffort: string;
        customHeaders: Array<{ key: string; value: string }>;
        timeoutMs: number;
      }> = [];

      setAiProviderForTests({
        async complete({ config }) {
          if (config) {
            capturedConfigs.push({
              apiKey: config.apiKey,
              baseUrl: config.baseUrl,
              model: config.model,
              temperature: config.temperature,
              reasoningEffort: config.reasoningEffort,
              customHeaders: config.customHeaders,
              timeoutMs: config.timeoutMs,
            });
          }
          return 'OK';
        },
        async *stream() {
          yield 'OK';
        },
      });

      // Test saved config
      const testSaved = (await request(app).post('/api/ai/test').send({}).expect(200))
        .body as AiTestResponse;
      expect(testSaved.ok).toBe(true);
      expect(testSaved.model).toBe('google/gemini-2.5-flash');
      expect(testSaved.baseUrl).toBe('https://openrouter.ai/api/v1');
      expect(capturedConfigs[0]).toEqual({
        apiKey: 'sk-ui-secret-9999',
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'google/gemini-2.5-flash',
        temperature: 0.35,
        reasoningEffort: '',
        customHeaders: [
          { key: 'x-opencode-session', value: 'ses_custom_session' },
          { key: 'X-Title', value: 'Learning Road' },
        ],
        timeoutMs: 45000,
      });

      // Test unsaved draft config with temperature=null and custom headers without mutating stored settings
      const testDraft = (
        await request(app)
          .post('/api/ai/test')
          .send({
            apiKey: 'sk-draft-key-7777',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
            model: 'gemini-2.5-pro',
            temperature: null,
            reasoningEffort: 'low',
            customHeaders: [{ key: 'HTTP-Referer', value: 'http://localhost:3000' }],
            timeoutMs: 15000,
          })
          .expect(200)
      ).body as AiTestResponse;
      expect(testDraft.ok).toBe(true);
      expect(testDraft.model).toBe('gemini-2.5-pro');
      expect(testDraft.baseUrl).toBe('https://generativelanguage.googleapis.com/v1beta/openai');
      expect(capturedConfigs[1]).toEqual({
        apiKey: 'sk-draft-key-7777',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        model: 'gemini-2.5-pro',
        temperature: null,
        reasoningEffort: 'low',
        customHeaders: [{ key: 'HTTP-Referer', value: 'http://localhost:3000' }],
        timeoutMs: 15000,
      });

      // Explicitly clearing temperature to null overrides .env AI_TEMPERATURE
      const clearedTemp = (
        await request(app).patch('/api/ai/settings').send({ temperature: null }).expect(200)
      ).body as AiSettings;
      expect(clearedTemp.temperature).toBeNull();

      // Explicitly setting temperature to 0 preserves 0 (not treated as unset)
      const zeroTemp = (
        await request(app).patch('/api/ai/settings').send({ temperature: 0 }).expect(200)
      ).body as AiSettings;
      expect(zeroTemp.temperature).toBe(0);

      // Clearing customHeaders explicitly overrides env default to empty list
      const clearedHeaders = (
        await request(app).patch('/api/ai/settings').send({ customHeaders: [] }).expect(200)
      ).body as AiSettings;
      expect(clearedHeaders.customHeaders).toEqual([]);

      // Clearing only the UI API key disables AI when .env has no key
      const clearedKey = (
        await request(app).patch('/api/ai/settings').send({ apiKey: null }).expect(200)
      ).body as AiSettings;
      expect(clearedKey.enabled).toBe(false);
      expect(clearedKey.apiKeySource).toBe('none');
      expect(clearedKey.maskedApiKey).toBeNull();
      expect(clearedKey.model).toBe('google/gemini-2.5-flash');

      // When .env provides a key, clearing UI key falls back to .env
      process.env.AI_API_KEY = 'sk-env-fallback-1111';
      const fallbackToEnvKey = (await request(app).get('/api/ai/settings').expect(200))
        .body as AiSettings;
      expect(fallbackToEnvKey.enabled).toBe(true);
      expect(fallbackToEnvKey.apiKeySource).toBe('env');
      expect(fallbackToEnvKey.maskedApiKey).toBe('sk-e••••1111');
      expect(fallbackToEnvKey.model).toBe('google/gemini-2.5-flash');

      // Resetting reverts everything back to .env defaults
      const reset = (await request(app).delete('/api/ai/settings').expect(200)).body as AiSettings;
      expect(reset.hasCustomConfig).toBe(false);
      expect(reset.enabled).toBe(true);
      expect(reset.apiKeySource).toBe('env');
      expect(reset.baseUrl).toBe('https://api.openai.com/v1');
      expect(reset.model).toBe('env-default-model');
      expect(reset.temperature).toBe(0.6);
      expect(reset.reasoningEffort).toBe('max');
      expect(reset.customHeaders).toEqual([
        { key: 'x-opencode-session', value: 'ses_env_default' },
      ]);
    } finally {
      setAiProviderForTests(null);
      await request(app).delete('/api/ai/settings');
      if (previousKey === undefined) delete process.env.AI_API_KEY;
      else process.env.AI_API_KEY = previousKey;
      if (previousBaseUrl === undefined) delete process.env.AI_BASE_URL;
      else process.env.AI_BASE_URL = previousBaseUrl;
      if (previousModel === undefined) delete process.env.AI_MODEL;
      else process.env.AI_MODEL = previousModel;
      if (previousTemperature === undefined) delete process.env.AI_TEMPERATURE;
      else process.env.AI_TEMPERATURE = previousTemperature;
      if (previousReasoning === undefined) delete process.env.AI_REASONING_EFFORT;
      else process.env.AI_REASONING_EFFORT = previousReasoning;
      if (previousSessionId === undefined) delete process.env.AI_SESSION_ID;
      else process.env.AI_SESSION_ID = previousSessionId;
    }
  });

  it('supports universal search, study analytics, due questions count, and safe merge import', async () => {
    const emptySearch = (await request(app).get('/api/search?q=').expect(200))
      .body as SearchResponse;
    expect(emptySearch.courses).toEqual([]);

    const sqlSearch = (await request(app).get('/api/search?q=SQL').expect(200))
      .body as SearchResponse;
    expect(sqlSearch.courses.some((c) => c.title.includes('SQL'))).toBe(true);

    const analyticsEmpty = (await request(app).get('/api/analytics?days=90').expect(200))
      .body as AnalyticsData;
    expect(analyticsEmpty.days).toBe(90);
    expect(analyticsEmpty.heatmap).toHaveLength(90);
    expect(analyticsEmpty.weeklyTrend).toHaveLength(12);
    expect(analyticsEmpty.activeDaysCount).toBe(0);
    expect(analyticsEmpty.paceForecast.estimatedWeeksToFinish).toBeNull();

    const coursesRes = (await request(app).get('/api/courses').expect(200)).body as CoursesResponse;
    const firstCourse = coursesRes.courses[0]!;
    const createdSession = await request(app)
      .post('/api/study-sessions')
      .send({
        courseId: firstCourse.id,
        startedAt: new Date(Date.now() - 45 * 60 * 1000).toISOString(),
        durationMinutes: 45,
        notes: 'Analytics session test',
      })
      .expect(201);

    const createdTask = await request(app)
      .post('/api/tasks')
      .send({
        title: 'Analytics accuracy task',
        type: 'study',
        estimatedMinutes: 60,
        actualMinutes: 45,
        status: 'done',
      })
      .expect(201);

    const analyticsAfter = (await request(app).get('/api/analytics?days=90').expect(200))
      .body as AnalyticsData;
    expect(analyticsAfter.activeDaysCount).toBe(1);
    expect(analyticsAfter.taskAccuracy.completedWithEstimate).toBeGreaterThanOrEqual(1);
    expect(analyticsAfter.taskAccuracy.ratioPercent).not.toBeNull();

    await request(app).delete(`/api/study-sessions/${createdSession.body.id}`).expect(204);
    await request(app).delete(`/api/tasks/${createdTask.body.id}`).expect(204);

    const dashBefore = await dashboard();
    expect(dashBefore.interview.dueQuestionsCount).toBeGreaterThan(0);

    const interview = (await request(app).get('/api/interview').expect(200))
      .body as InterviewResponse;
    const targetQuestion = interview.topics[0]!.questions[0]!;
    await request(app)
      .patch(`/api/interview/questions/${targetQuestion.id}`)
      .send({ confidenceLevel: 5, lastReviewedAt: new Date().toISOString() })
      .expect(200);

    const dashAfter = await dashboard();
    expect(dashAfter.interview.dueQuestionsCount).toBeLessThan(
      dashBefore.interview.dueQuestionsCount,
    );

    const exported = (await request(app).get('/api/export').expect(200)).body as ExportPayload;
    const previewSame = (
      await request(app).post('/api/import/preview').send(exported).expect(200)
    ).body as ImportPreviewResult;
    expect(previewSame.merge.courses.toAdd).toBe(0);
    expect(previewSame.merge.tasks.toAdd).toBe(0);

    const newBackup: ExportPayload = {
      ...exported,
      data: {
        ...exported.data,
        learningNotes: [
          ...exported.data.learningNotes,
          {
            id: 9999,
            title: 'Merged Note From Backup',
            contentMarkdown: 'Restored cleanly via merge mode',
            relatedType: 'general',
            relatedId: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      },
    };

    const previewWithNew = (
      await request(app).post('/api/import/preview').send(newBackup).expect(200)
    ).body as ImportPreviewResult;
    expect(previewWithNew.merge.learningNotes.toAdd).toBe(1);

    const merged = (
      await request(app).post('/api/import?mode=merge').send(newBackup).expect(200)
    ).body as ImportResult;
    expect(merged.mode).toBe('merge');
    expect(merged.imported.learningNotes).toBe(1);

    const mergedSecondRun = (
      await request(app).post('/api/import?mode=merge').send(newBackup).expect(200)
    ).body as ImportResult;
    expect(mergedSecondRun.imported.learningNotes).toBe(0);

    await request(app).post('/api/import?mode=invalid').send(newBackup).expect(400);
  });

  it('supports bilingual interview CRUD, search, legacy v1 import, and AI translation endpoints', async () => {
    const previousKey = process.env.AI_API_KEY;
    process.env.AI_API_KEY = 'test-key-bilingual';
    resetAiRateLimitForTests();

    const topicRes = await request(app)
      .post('/api/interview/topics')
      .send({ name: 'Bilingual API Topic', category: 'Frontend', status: 'reviewing' })
      .expect(201);
    const topicId = topicRes.body.id as number;

    setAiProviderForTests({
      async complete({ messages }) {
        const userMsg = JSON.parse(messages.find((m) => m.role === 'user')!.content) as {
          sourceQuestion: string | null;
          sourceAnswer: string | null;
          targetLang: 'vi' | 'en';
          requestedFields?: { question: boolean; answer: boolean };
        };
        const prefix = userMsg.targetLang === 'en' ? 'EN:' : 'VI:';
        return JSON.stringify({
          translatedQuestion: userMsg.requestedFields?.question
            ? `${prefix} ${userMsg.sourceQuestion ?? ''}`.trim()
            : '',
          translatedAnswer: userMsg.requestedFields?.answer
            ? `${prefix} ${userMsg.sourceAnswer ?? ''}`.trim()
            : '',
        });
      },
      async *stream() {
        yield '';
      },
    });

    try {
      // Create bilingual question explicitly
      const createdBi = (
        await request(app)
          .post(`/api/interview/topics/${topicId}/questions`)
          .send({
            questionVi: 'Giải thích Virtual DOM?',
            questionEn: '',
            answerVi: 'Virtual DOM là bản sao nhẹ của DOM thật.',
            answerEn: '',
          })
          .expect(201)
      ).body as InterviewQuestion;
      expect(createdBi.questionVi).toBe('Giải thích Virtual DOM?');
      expect(createdBi.questionEn).toBe('');

      // Create via legacy single-lang field (English auto-detected)
      const createdEn = (
        await request(app)
          .post(`/api/interview/topics/${topicId}/questions`)
          .send({
            question: 'What is Hydration?',
            answer: 'Hydration attaches event listeners to SSR HTML.',
          })
          .expect(201)
      ).body as InterviewQuestion;
      expect(createdEn.questionEn).toBe('What is Hydration?');
      expect(createdEn.questionVi).toBe('');

      // Clearing both questionVi and questionEn is rejected with 422
      await request(app)
        .patch(`/api/interview/questions/${createdBi.id}`)
        .send({ questionVi: '   ', questionEn: '' })
        .expect(422);

      // Single translate VI -> EN with save=true
      const translated = (
        await request(app)
          .post('/api/ai/interview-translate')
          .send({ questionId: createdBi.id, targetLang: 'en', save: true })
          .expect(200)
      ).body as AiInterviewTranslateResponse;
      expect(translated.saved).toBe(true);
      expect(translated.question?.questionEn).toBe('EN: Giải thích Virtual DOM?');
      expect(translated.question?.answerEn).toBe('EN: Virtual DOM là bản sao nhẹ của DOM thật.');

      // Search finds both VI and EN terms
      const searchEn = (
        await request(app).get('/api/search?q=Hydration').expect(200)
      ).body as SearchResponse;
      expect(searchEn.interviewQuestions.some((item) => item.id === createdEn.id)).toBe(true);

      // Topic batch translate via SSE (translates createdEn -> VI, skips createdBi which already has VI)
      const sseRes = await request(app)
        .post('/api/ai/interview-translate-topic')
        .set('Accept', 'text/event-stream')
        .send({ topicId, targetLang: 'vi', stream: true })
        .expect(200);
      expect(sseRes.headers['content-type']).toContain('text/event-stream');
      expect(sseRes.text).toContain('"type":"start","total":1,"skipped":1');
      expect(sseRes.text).toContain('"type":"progress","index":1,"total":1');
      expect(sseRes.text).toContain('"type":"done","translated":1,"failed":0,"skipped":1');

      // Non-streaming JSON mode when nothing left to translate
      const jsonBatch = (
        await request(app)
          .post('/api/ai/interview-translate-topic')
          .send({ topicId, targetLang: 'vi', stream: false })
          .expect(200)
      ).body as AiInterviewTopicTranslateResponse;
      expect(jsonBatch.translated).toBe(0);
      expect(jsonBatch.skipped).toBe(2);

      // Backward-compatible legacy v1 backup import (merge mode)
      const exported = (await request(app).get('/api/export').expect(200)).body as ExportPayload;
      const legacyImportPayload = {
        ...exported,
        data: {
          ...exported.data,
          interviewTopics: [
            {
              id: 8888,
              name: 'Legacy Backup Topic',
              category: 'Backend',
              status: 'reviewing',
              lastReviewedAt: null,
              notes: '',
              sortOrder: 99,
              isSeeded: false,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              questions: [
                {
                  id: 88881,
                  topicId: 8888,
                  question: 'What is ACID in PostgreSQL?',
                  answer: 'Atomicity, Consistency, Isolation, Durability.',
                  confidenceLevel: 4,
                  lastReviewedAt: null,
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                },
              ],
            },
          ],
        },
      };

      await request(app).post('/api/import?mode=merge').send(legacyImportPayload).expect(200);
      const afterImport = (await request(app).get('/api/interview').expect(200))
        .body as InterviewResponse;
      const importedTopic = afterImport.topics.find((t) => t.name === 'Legacy Backup Topic');
      expect(importedTopic).toBeTruthy();
      expect(importedTopic?.questions[0]?.questionEn).toBe('What is ACID in PostgreSQL?');
      expect(importedTopic?.questions[0]?.questionVi).toBe('');

      if (importedTopic) {
        await request(app).delete(`/api/interview/topics/${importedTopic.id}`).expect(204);
      }
    } finally {
      await request(app).delete(`/api/interview/topics/${topicId}`).expect(204);
      setAiProviderForTests(null);
      if (previousKey === undefined) delete process.env.AI_API_KEY;
      else process.env.AI_API_KEY = previousKey;
    }
  });
});
