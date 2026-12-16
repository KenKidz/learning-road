import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { closeTestDb, createTestDb, type AppDb } from './db/client';
import { seedDatabase } from './db/seed';
import { createApp } from './app';
import { resetAuthRateLimitForTests } from './routes/auth';
import { getCourseSummaries } from './services/courses';
import type {
  AiSettings,
  AuthStatus,
  CourseDetail,
  CoursesResponse,
  DashboardData,
  ExportPayload,
  InterviewResponse,
  ProjectsResponse,
  SearchResponse,
  UserSettings,
} from '../shared/types';

let db: AppDb;
let app: Express;

beforeAll(async () => {
  db = await createTestDb();
  await seedDatabase(db);
  app = createApp(db);
});

beforeEach(() => {
  resetAuthRateLimitForTests();
});

afterAll(async () => {
  await closeTestDb();
});

describe('auth register & login', () => {
  it('allows unauthenticated access to seeded system workspace when no users exist and APP_PASSWORD is unset', async () => {
    const statusRes = await request(app).get('/api/auth/status').expect(200);
    const status = statusRes.body as AuthStatus;
    expect(status).toEqual({
      required: false,
      authenticated: true,
      hasUsers: false,
      passwordAuthEnabled: false,
      user: null,
    });

    const dash = (await request(app).get('/api/dashboard').expect(200)).body as DashboardData;
    expect(dash.roadmap.totalCourses).toBeGreaterThan(20);
  });

  it('rejects invalid email and short password on register', async () => {
    const badEmail = await request(app)
      .post('/api/auth/register')
      .send({ email: 'not-an-email', password: 'password123' })
      .expect(422);
    expect(badEmail.body.error.code).toBe('VALIDATION_ERROR');

    const shortPw = await request(app)
      .post('/api/auth/register')
      .send({ email: 'user@example.com', password: 'short' })
      .expect(422);
    expect(shortPw.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('registers a user, enforces auth guard, rejects duplicates, and supports logout/login', async () => {
    const registerRes = await request(app)
      .post('/api/auth/register')
      .send({ email: '  Learner@Example.COM ', password: 'password123', name: 'Khoi' })
      .expect(201);

    const registered = registerRes.body as AuthStatus;
    expect(registered.required).toBe(true);
    expect(registered.authenticated).toBe(true);
    expect(registered.hasUsers).toBe(true);
    expect(registered.user).toEqual({
      id: expect.any(Number),
      email: 'learner@example.com',
      name: 'Khoi',
    });
    expect((registered.user as unknown as Record<string, unknown>).passwordHash).toBeUndefined();

    const rawCookies = registerRes.headers['set-cookie'] as string | string[] | undefined;
    const cookies = Array.isArray(rawCookies) ? rawCookies : rawCookies ? [rawCookies] : [];
    expect(cookies.some((c) => c.startsWith('lr_session='))).toBe(true);

    const dupRes = await request(app)
      .post('/api/auth/register')
      .send({ email: 'LEARNER@example.com', password: 'password123' })
      .expect(409);
    expect(dupRes.body.error.code).toBe('EMAIL_ALREADY_REGISTERED');

    const unauthDashboard = await request(app).get('/api/dashboard').expect(401);
    expect(unauthDashboard.body.error.code).toBe('UNAUTHORIZED');

    const authedAgent = request.agent(app);
    await authedAgent
      .post('/api/auth/login')
      .send({ email: 'learner@example.com', password: 'wrong-password' })
      .expect(401);

    const loginRes = await authedAgent
      .post('/api/auth/login')
      .send({ email: 'Learner@Example.com', password: 'password123' })
      .expect(200);
    expect((loginRes.body as AuthStatus).authenticated).toBe(true);
    expect((loginRes.body as AuthStatus).user?.email).toBe('learner@example.com');

    await authedAgent.get('/api/dashboard').expect(200);
    const statusAfterLogin = await authedAgent.get('/api/auth/status').expect(200);
    expect((statusAfterLogin.body as AuthStatus).user?.email).toBe('learner@example.com');

    await authedAgent.post('/api/auth/logout').expect(204);
    await authedAgent.get('/api/dashboard').expect(401);
  });

  it('isolates newly registered users with blank workspace + default settings only', async () => {
    const systemCoursesBefore = await getCourseSummaries(db, null);
    expect(systemCoursesBefore.length).toBeGreaterThan(20);

    const alice = request.agent(app);
    await alice
      .post('/api/auth/register')
      .send({ email: 'alice@example.com', password: 'password123', name: 'Alice' })
      .expect(201);

    const [aliceDash, aliceCourses, aliceProjects, aliceInterview, aliceSettings] = await Promise.all([
      alice.get('/api/dashboard').expect(200),
      alice.get('/api/courses').expect(200),
      alice.get('/api/projects').expect(200),
      alice.get('/api/interview').expect(200),
      alice.get('/api/settings').expect(200),
    ]);

    expect((aliceDash.body as DashboardData).roadmap.totalCourses).toBe(0);
    expect((aliceCourses.body as CoursesResponse).courses).toEqual([]);
    expect((aliceProjects.body as ProjectsResponse).projects).toEqual([]);
    expect((aliceInterview.body as InterviewResponse).topics).toEqual([]);
    expect((aliceInterview.body as InterviewResponse).checklist).toEqual([]);
    expect((aliceSettings.body as UserSettings).timezone).toBe('Asia/Ho_Chi_Minh');

    const aliceCourse = (
      await alice
        .post('/api/courses')
        .send({
          title: 'Alice Private Course',
          category: 'A',
          topics: [{ title: 'Alice Private Topic', kind: 'content' }],
        })
        .expect(201)
    ).body as CourseDetail;
    const aliceTask = (
      await alice
        .post('/api/tasks')
        .send({ title: 'Alice Private Task', relatedCourseId: aliceCourse.id })
        .expect(201)
    ).body as { id: number };
    const aliceNote = (
      await alice
        .post('/api/notes')
        .send({
          title: 'Alice Private Note',
          relatedType: 'course',
          relatedId: aliceCourse.id,
        })
        .expect(201)
    ).body as { id: number };
    await alice.patch('/api/ai/settings').send({ model: 'alice-model' }).expect(200);

    const bob = request.agent(app);
    await bob
      .post('/api/auth/register')
      .send({ email: 'bob@example.com', password: 'password123', name: 'Bob' })
      .expect(201);

    const [bobCourses, bobAiSettings, bobSearch] = await Promise.all([
      bob.get('/api/courses').expect(200),
      bob.get('/api/ai/settings').expect(200),
      bob.get('/api/search?q=Alice').expect(200),
    ]);

    expect((bobCourses.body as CoursesResponse).courses).toEqual([]);
    expect((bobAiSettings.body as AiSettings).model).not.toBe('alice-model');
    expect((bobAiSettings.body as AiSettings).hasCustomConfig).toBe(false);
    expect((bobSearch.body as SearchResponse).courses).toEqual([]);
    expect((bobSearch.body as SearchResponse).tasks).toEqual([]);
    expect((bobSearch.body as SearchResponse).notes).toEqual([]);

    // Cross-user IDOR attempts return 404
    await bob.get(`/api/courses/${aliceCourse.id}`).expect(404);
    await bob.patch(`/api/topics/${aliceCourse.topics[0]!.id}`).send({ isCompleted: true }).expect(404);
    await bob.patch(`/api/tasks/${aliceTask.id}`).send({ title: 'Hijack' }).expect(404);
    await bob.delete(`/api/notes/${aliceNote.id}`).expect(404);

    // Replace-mode import by Bob only replaces Bob's workspace, leaving Alice & system intact
    const bobBackup = (await bob.get('/api/export').expect(200)).body as ExportPayload;
    await bob.post('/api/import?mode=replace').send(bobBackup).expect(200);

    const aliceCoursesAfter = (await alice.get('/api/courses').expect(200)).body as CoursesResponse;
    expect(aliceCoursesAfter.courses.map((c) => c.title)).toEqual(['Alice Private Course']);

    await seedDatabase(db);
    const systemCoursesAfter = await getCourseSummaries(db, null);
    expect(systemCoursesAfter.length).toBe(systemCoursesBefore.length);
  });
});
