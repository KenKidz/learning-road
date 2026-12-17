import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeTestDb, createTestDb } from './client';
import { appMeta, interviewQuestions, interviewTopics, users } from './schema';
import { SEED_VERSION, seedDatabase, shouldUpgradeSeedQuestion } from './seed';

afterEach(async () => {
  await closeTestDb();
});

describe('seedDatabase interview topics and v5->v6 upgrade', () => {
  it('seeds all 16 new/upgraded questions without duplicates on a fresh database', async () => {
    const db = await createTestDb();
    const result = await seedDatabase(db);
    expect(result.seeded).toBe(true);

    const topics = await db.select().from(interviewTopics);
    const questions = await db.select().from(interviewQuestions);

    const byName = new Map(topics.map((t) => [t.name, t]));
    const redisKafka = byName.get('Redis & Kafka');
    const workPulse = byName.get('WorkPulse – Personal Project & System Design');
    const k8s = byName.get('Kubernetes (K8s)');
    const sysDesign = byName.get('System Design (Fintech & Banking)');

    expect(redisKafka).toBeDefined();
    expect(workPulse).toBeDefined();
    expect(k8s?.category).toBe('DevOps');
    expect(sysDesign?.category).toBe('System Design');

    const redisKafkaQs = questions.filter((q) => q.topicId === redisKafka!.id);
    const workPulseQs = questions.filter((q) => q.topicId === workPulse!.id);
    const k8sQs = questions.filter((q) => q.topicId === k8s!.id);
    const sysDesignQs = questions.filter((q) => q.topicId === sysDesign!.id);

    expect(redisKafkaQs).toHaveLength(11);
    expect(workPulseQs).toHaveLength(17);
    expect(k8sQs).toHaveLength(4);
    expect(sysDesignQs).toHaveLength(4);

    // Superseded v5/v7 questions must not appear as duplicates
    const superseded = new Set([
      'What is the difference between Kafka and Redis Pub/Sub?',
      'What is the Transactional Outbox Pattern?',
      'What is multi-tenancy?',
      'Can you introduce your WorkPulse project?',
      'What is Debezium?',
    ]);
    for (const q of questions) {
      expect(superseded.has(q.questionEn)).toBe(false);
      expect(superseded.has(q.questionVi)).toBe(false);
    }

    // Q4, Q5, Q6, Q16 are bilingual and Q5/Q16 include Markdown comparison tables
    const q5 = redisKafkaQs.find((q) => q.questionVi.includes('CFD WebTrade'));
    const q4 = workPulseQs.find((q) => q.questionVi.includes('Transactional Outbox'));
    const q6 = workPulseQs.find((q) => q.questionVi.includes('Debezium CDC'));
    const q16 = sysDesignQs.find((q) => q.questionVi.includes('Multi-tenant'));

    expect(q5?.questionEn).toContain('CFD WebTrade');
    expect(q5?.answerVi).toContain('| Tiêu chí | Kafka | Redis Pub/Sub |');
    expect(q5?.answerEn).toContain('| Criteria | Kafka | Redis Pub/Sub |');

    expect(q4?.questionEn).toContain('Transactional Outbox');
    expect(q4?.answerVi).toContain('UUIDv7');
    expect(q4?.answerEn).toContain('workers/relay');

    expect(q6?.questionEn).toContain('Debezium CDC');
    expect(q6?.answerVi).toContain('ClickHouse');
    expect(q6?.answerEn).toContain('ClickHouse');

    expect(q16?.questionEn).toContain('Multi-tenant');
    expect(q16?.answerVi).toContain('| Mô hình | Cách tổ chức |');
    expect(q16?.answerEn).toContain('| Model | Organization |');
  });

  it('upgrades overlapping v5 questions in-place, migrates multi-tenancy, and preserves user progress', async () => {
    const db = await createTestDb();

    // Simulate an existing v5 database state with user progress and custom edits
    await db.insert(appMeta).values({ key: 'seed_version', value: '5' });

    const [redisKafkaTopic] = await db
      .insert(interviewTopics)
      .values({
        name: 'Redis & Kafka',
        category: 'Backend',
        status: 'reviewing',
        notes: '',
        sortOrder: 130,
        isSeeded: true,
      })
      .returning();

    const [workPulseTopic] = await db
      .insert(interviewTopics)
      .values({
        name: 'WorkPulse – Personal Project & System Design',
        category: 'Backend',
        status: 'not_reviewed',
        notes: '',
        sortOrder: 160,
        isSeeded: true,
      })
      .returning();

    const reviewedAt = new Date('2026-11-30T10:00:00.000Z');

    const [oldRedis] = await db
      .insert(interviewQuestions)
      .values({
        topicId: redisKafkaTopic!.id,
        questionVi: '',
        questionEn: 'What is Redis?',
        answerVi: '',
        answerEn: 'My custom user-edited Redis answer.',
        confidenceLevel: 5,
      })
      .returning();

    const [oldQ5] = await db
      .insert(interviewQuestions)
      .values({
        topicId: redisKafkaTopic!.id,
        questionVi: '',
        questionEn: 'What is the difference between Kafka and Redis Pub/Sub?',
        answerVi: '',
        answerEn: 'Old short answer.',
        confidenceLevel: 3,
      })
      .returning();

    const [oldQ4] = await db
      .insert(interviewQuestions)
      .values({
        topicId: workPulseTopic!.id,
        questionVi: '',
        questionEn: 'What is the Transactional Outbox Pattern?',
        answerVi: '',
        answerEn: 'Old outbox answer.',
        confidenceLevel: 4,
      })
      .returning();

    const [oldQ16] = await db
      .insert(interviewQuestions)
      .values({
        topicId: workPulseTopic!.id,
        questionVi: '',
        questionEn: 'What is multi-tenancy?',
        answerVi: '',
        answerEn: 'Old multi-tenancy answer.',
        confidenceLevel: 2,
        lastReviewedAt: reviewedAt,
      })
      .returning();

    const upgradeResult = await seedDatabase(db);
    expect(upgradeResult.seeded).toBe(true);

    const [meta] = await db.select().from(appMeta).where(eq(appMeta.key, 'seed_version'));
    expect(meta?.value).toBe(SEED_VERSION);

    const topics = await db.select().from(interviewTopics);
    const sysDesignTopic = topics.find((t) => t.name === 'System Design (Fintech & Banking)');
    expect(sysDesignTopic).toBeDefined();

    const allQuestions = await db.select().from(interviewQuestions);

    // Untouched user-edited question keeps its custom answer and confidence
    const redisAfter = allQuestions.find((q) => q.id === oldRedis!.id);
    expect(redisAfter?.answerEn).toBe('My custom user-edited Redis answer.');
    expect(redisAfter?.confidenceLevel).toBe(5);

    // Q5 upgraded in-place with same ID and confidenceLevel
    const q5After = allQuestions.find((q) => q.id === oldQ5!.id);
    expect(q5After?.topicId).toBe(redisKafkaTopic!.id);
    expect(q5After?.confidenceLevel).toBe(3);
    expect(q5After?.questionVi).toContain('CFD WebTrade');
    expect(q5After?.questionEn).toContain('CFD WebTrade');
    expect(q5After?.answerVi).toContain('Redis Pub/Sub');
    expect(q5After?.answerEn).toContain('Redis Pub/Sub');

    // Q4 upgraded in-place with same ID and confidenceLevel
    const q4After = allQuestions.find((q) => q.id === oldQ4!.id);
    expect(q4After?.topicId).toBe(workPulseTopic!.id);
    expect(q4After?.confidenceLevel).toBe(4);
    expect(q4After?.questionVi).toContain('Transactional Outbox');
    expect(q4After?.questionEn).toContain('Transactional Outbox');

    // Q16 upgraded in-place and migrated from WorkPulse to System Design (Fintech & Banking)
    const q16After = allQuestions.find((q) => q.id === oldQ16!.id);
    expect(q16After?.topicId).toBe(sysDesignTopic!.id);
    expect(q16After?.confidenceLevel).toBe(2);
    expect(q16After?.lastReviewedAt?.toISOString()).toBe(reviewedAt.toISOString());
    expect(q16After?.questionVi).toContain('Multi-tenant');
    expect(q16After?.questionEn).toContain('Multi-tenant');

    // No leftover old multi-tenancy question in WorkPulse and no duplicates
    const workPulseAfter = allQuestions.filter((q) => q.topicId === workPulseTopic!.id);
    expect(workPulseAfter).toHaveLength(17);
    expect(
      allQuestions.filter((q) => q.questionEn === 'What is multi-tenancy?'),
    ).toHaveLength(0);

    // Subsequent re-run after user edits Q5 must NOT overwrite the user's edit
    await db
      .update(interviewQuestions)
      .set({ answerVi: 'User customized Q5 answer.' })
      .where(eq(interviewQuestions.id, oldQ5!.id));
    await db
      .update(appMeta)
      .set({ value: '5' })
      .where(eq(appMeta.key, 'seed_version'));

    await seedDatabase(db);
    const [q5ReRun] = await db
      .select()
      .from(interviewQuestions)
      .where(eq(interviewQuestions.id, oldQ5!.id));
    expect(q5ReRun?.answerVi).toBe('User customized Q5 answer.');
  });

  it('evaluates shouldUpgradeSeedQuestion boundaries accurately', () => {
    expect(shouldUpgradeSeedQuestion(6, '7')).toBe(true);
    expect(shouldUpgradeSeedQuestion(7, '7')).toBe(false);
    expect(shouldUpgradeSeedQuestion(8, '7')).toBe(false);
    expect(shouldUpgradeSeedQuestion(7, '8')).toBe(true);
    expect(shouldUpgradeSeedQuestion(8, '8')).toBe(false);
    expect(shouldUpgradeSeedQuestion(8, '9')).toBe(true);
    expect(shouldUpgradeSeedQuestion(9, '9')).toBe(false);
    expect(shouldUpgradeSeedQuestion(9, '10')).toBe(true);
    expect(shouldUpgradeSeedQuestion(10, '10')).toBe(false);
    expect(shouldUpgradeSeedQuestion(6, undefined)).toBe(false);
  });

  it('upgrades v6 JITS overlapping questions in-place, inserts 5 new questions, and preserves progress', async () => {
    const db = await createTestDb();
    await db.insert(appMeta).values({ key: 'seed_version', value: '6' });

    const [jsTopic] = await db
      .insert(interviewTopics)
      .values({ name: 'JavaScript', category: 'Frontend', sortOrder: 10, isSeeded: true })
      .returning();
    const [introTopic] = await db
      .insert(interviewTopics)
      .values({
        name: 'AI Interview: Intro, Experience & Fit',
        category: 'AI Interview',
        sortOrder: 170,
        isSeeded: true,
      })
      .returning();
    const [fintechTopic] = await db
      .insert(interviewTopics)
      .values({ name: 'Fintech & Payment Systems', category: 'Fintech', sortOrder: 150, isSeeded: true })
      .returning();
    const [feArchTopic] = await db
      .insert(interviewTopics)
      .values({
        name: 'Frontend Architecture & Security',
        category: 'Frontend',
        sortOrder: 140,
        isSeeded: true,
      })
      .returning();
    const [testingTopic] = await db
      .insert(interviewTopics)
      .values({ name: 'Testing', category: 'Testing', sortOrder: 110, isSeeded: true })
      .returning();
    const [hrTopic] = await db
      .insert(interviewTopics)
      .values({ name: 'HR & Situational Interview', category: 'HR', sortOrder: 190, isSeeded: true })
      .returning();

    const [eventLoopRow] = await db
      .insert(interviewQuestions)
      .values({
        topicId: jsTopic!.id,
        questionVi:
          'Giải thích chi tiết Event Loop, Call Stack, Microtask Queue và Macrotask Queue bằng ví dụ thực tế.',
        questionEn: '',
        answerVi: 'Old Event Loop answer',
        answerEn: '',
        confidenceLevel: 4,
      })
      .returning();

    const [introRow] = await db
      .insert(interviewQuestions)
      .values({
        topicId: introTopic!.id,
        questionVi: 'Hãy giới thiệu về bản thân bạn.',
        questionEn: 'Tell me about yourself.',
        answerVi: 'Old intro VI',
        answerEn: 'Old intro EN',
      })
      .returning();

    const [whyJitsRow] = await db
      .insert(interviewQuestions)
      .values({
        topicId: introTopic!.id,
        questionVi: '',
        questionEn: 'Why are you interested in Jits Innovation Labs?',
        answerVi: '',
        answerEn: 'Old why JITS',
      })
      .returning();

    const [backendExpRow] = await db
      .insert(interviewQuestions)
      .values({
        topicId: introTopic!.id,
        questionVi: '',
        questionEn: 'What is your experience with backend development?',
        answerVi: '',
        answerEn: 'Old backend exp',
      })
      .returning();

    const [dupPayRow] = await db
      .insert(interviewQuestions)
      .values({
        topicId: fintechTopic!.id,
        questionVi: '',
        questionEn: 'How would you prevent duplicate payment transactions?',
        answerVi: '',
        answerEn: 'Old duplicate payment answer',
        confidenceLevel: 3,
      })
      .returning();

    const [xssRow] = await db
      .insert(interviewQuestions)
      .values({
        topicId: feArchTopic!.id,
        questionVi: '',
        questionEn: 'What are XSS and CSRF?',
        answerVi: '',
        answerEn: 'Old XSS/CSRF',
      })
      .returning();

    const [rwdRow] = await db
      .insert(interviewQuestions)
      .values({
        topicId: feArchTopic!.id,
        questionVi: '',
        questionEn: 'How do you implement responsive web design?',
        answerVi: '',
        answerEn: 'Old RWD',
      })
      .returning();

    const [playwrightRow] = await db
      .insert(interviewQuestions)
      .values({
        topicId: testingTopic!.id,
        questionVi: '',
        questionEn: 'How did you use Playwright in your project?',
        answerVi: '',
        answerEn: 'Old Playwright',
      })
      .returning();

    const [reverseQsRow] = await db
      .insert(interviewQuestions)
      .values({
        topicId: hrTopic!.id,
        questionVi: '',
        questionEn: 'Do you have any questions for us?',
        answerVi: '',
        answerEn: 'Old reverse questions',
      })
      .returning();

    const result = await seedDatabase(db);
    expect(result.seeded).toBe(true);

    const [meta] = await db.select().from(appMeta).where(eq(appMeta.key, 'seed_version'));
    expect(meta?.value).toBe(SEED_VERSION);

    const topics = await db.select().from(interviewTopics);
    const questions = await db.select().from(interviewQuestions);
    const topicByName = new Map(topics.map((t) => [t.name, t]));

    // Upgraded rows keep their exact IDs and confidenceLevel
    const eventLoopAfter = questions.find((q) => q.id === eventLoopRow!.id);
    expect(eventLoopAfter?.confidenceLevel).toBe(4);
    expect(eventLoopAfter?.answerVi).toContain('Microtask Queue');
    expect(eventLoopAfter?.answerVi).toContain('Web APIs');

    const dupPayAfter = questions.find((q) => q.id === dupPayRow!.id);
    expect(dupPayAfter?.confidenceLevel).toBe(3);
    expect(dupPayAfter?.questionVi).toContain('trừ tiền 2 lần');
    expect(dupPayAfter?.answerEn).toContain('Idempotency-Key');

    expect(questions.find((q) => q.id === introRow!.id)?.answerVi).toContain('Trần Khôi Nguyên');
    expect(questions.find((q) => q.id === introRow!.id)?.answerEn).toContain('TriPlayZ');
    expect(questions.find((q) => q.id === whyJitsRow!.id)?.questionVi).toContain('JITS Innovation Labs');
    expect(questions.find((q) => q.id === backendExpRow!.id)?.questionVi).toContain('thành thạo');
    expect(questions.find((q) => q.id === xssRow!.id)?.questionVi).toContain('XSS, CSRF');
    expect(questions.find((q) => q.id === rwdRow!.id)?.questionVi).toContain('Fintech');
    expect(questions.find((q) => q.id === playwrightRow!.id)?.questionVi).toContain('flaky');
    expect(questions.find((q) => q.id === reverseQsRow!.id)?.answerVi).toContain('Framework nội bộ');

    // All 5 new questions inserted in their target topics
    const feArchQs = questions.filter((q) => q.topicId === topicByName.get('Frontend Architecture & Security')!.id);
    const redisKafkaQs = questions.filter((q) => q.topicId === topicByName.get('Redis & Kafka')!.id);
    const introQs = questions.filter((q) => q.topicId === topicByName.get('AI Interview: Intro, Experience & Fit')!.id);
    const problemQs = questions.filter(
      (q) => q.topicId === topicByName.get('AI Interview: Problem-Solving, Process & Teamwork')!.id,
    );

    expect(feArchQs).toHaveLength(13);
    expect(redisKafkaQs).toHaveLength(11);
    expect(introQs).toHaveLength(13);
    expect(problemQs).toHaveLength(15);

    expect(introQs.some((q) => q.questionVi.includes('Framework nội bộ'))).toBe(true);
    expect(problemQs.some((q) => q.questionVi.includes('bug gấp từ QA'))).toBe(true);
    expect(feArchQs.some((q) => q.questionVi.includes('React và Vue 3'))).toBe(true);
    expect(feArchQs.some((q) => q.questionVi.includes('postMessage'))).toBe(true);
    expect(redisKafkaQs.some((q) => q.questionVi.includes('FastStream'))).toBe(true);

    // No superseded titles duplicated
    expect(questions.filter((q) => q.questionEn === 'What is your experience with backend development?')).toHaveLength(0);
    expect(questions.filter((q) => q.questionEn === 'How would you prevent duplicate payment transactions?')).toHaveLength(0);
  });

  it('upgrades v7 WorkPulse questions in-place, inserts 13 new questions, updates topic notes, and preserves user progress', async () => {
    const db = await createTestDb();
    await db.insert(appMeta).values({ key: 'seed_version', value: '7' });

    const [workPulseTopic] = await db
      .insert(interviewTopics)
      .values({
        name: 'WorkPulse – Personal Project & System Design',
        category: 'Backend',
        status: 'reviewing',
        notes: 'Old v7 notes',
        sortOrder: 160,
        isSeeded: true,
      })
      .returning();

    const reviewedAt = new Date('2026-12-06T09:00:00.000Z');

    const [introRow] = await db
      .insert(interviewQuestions)
      .values({
        topicId: workPulseTopic!.id,
        questionVi: '',
        questionEn: 'Can you introduce your WorkPulse project?',
        answerVi: '',
        answerEn: 'Old WorkPulse intro.',
        confidenceLevel: 4,
        lastReviewedAt: reviewedAt,
      })
      .returning();

    const [outboxRow] = await db
      .insert(interviewQuestions)
      .values({
        topicId: workPulseTopic!.id,
        questionVi:
          'Tại sao trong dự án WorkPulse bạn lại dùng Transactional Outbox kết hợp Debezium CDC thay vì ghi DB xong rồi gọi `kafka.send()` luôn?',
        questionEn:
          'Why did you use Transactional Outbox with Debezium CDC in WorkPulse instead of calling `kafka.send()` right after writing to the DB?',
        answerVi: 'Old Outbox VI',
        answerEn: 'Old Outbox EN',
        confidenceLevel: 3,
        lastReviewedAt: reviewedAt,
      })
      .returning();

    const [debeziumRow] = await db
      .insert(interviewQuestions)
      .values({
        topicId: workPulseTopic!.id,
        questionVi: '',
        questionEn: 'What is Debezium?',
        answerVi: '',
        answerEn: 'Old Debezium answer.',
        confidenceLevel: 2,
      })
      .returning();

    const [p95Row] = await db
      .insert(interviewQuestions)
      .values({
        topicId: workPulseTopic!.id,
        questionVi: '',
        questionEn: 'What does p95 latency below 300 milliseconds mean?',
        answerVi: '',
        answerEn: 'My custom user-edited p95 note.',
        confidenceLevel: 5,
        lastReviewedAt: reviewedAt,
      })
      .returning();

    const result = await seedDatabase(db);
    expect(result.seeded).toBe(true);

    const [meta] = await db.select().from(appMeta).where(eq(appMeta.key, 'seed_version'));
    expect(meta?.value).toBe(SEED_VERSION);

    const [updatedTopic] = await db
      .select()
      .from(interviewTopics)
      .where(eq(interviewTopics.id, workPulseTopic!.id));
    expect(updatedTopic?.status).toBe('reviewing');
    expect(updatedTopic?.notes).toContain('60–90 giây');
    expect(updatedTopic?.notes).toContain('SessionDep');

    const workPulseQs = await db
      .select()
      .from(interviewQuestions)
      .where(eq(interviewQuestions.topicId, workPulseTopic!.id));
    expect(workPulseQs).toHaveLength(17);

    // 3 overlapping questions upgraded in-place with preserved IDs & progress
    const introAfter = workPulseQs.find((q) => q.id === introRow!.id);
    expect(introAfter?.confidenceLevel).toBe(4);
    expect(introAfter?.lastReviewedAt?.toISOString()).toBe(reviewedAt.toISOString());
    expect(introAfter?.questionVi).toContain('1–2 phút');
    expect(introAfter?.answerVi).toContain('ADR 0002');
    expect(introAfter?.answerEn).toContain('ADR 0002');

    const outboxAfter = workPulseQs.find((q) => q.id === outboxRow!.id);
    expect(outboxAfter?.confidenceLevel).toBe(3);
    expect(outboxAfter?.lastReviewedAt?.toISOString()).toBe(reviewedAt.toISOString());
    expect(outboxAfter?.questionVi).toContain('ADR 0012');
    expect(outboxAfter?.answerVi).toContain('UUIDv7');
    expect(outboxAfter?.answerEn).toContain('SELECT ... FOR UPDATE SKIP LOCKED');

    const debeziumAfter = workPulseQs.find((q) => q.id === debeziumRow!.id);
    expect(debeziumAfter?.confidenceLevel).toBe(2);
    expect(debeziumAfter?.questionVi).toContain('ADR 0024');
    expect(debeziumAfter?.answerVi).toContain('ReplacingMergeTree');
    expect(debeziumAfter?.answerEn).toContain('test_cdc_config.py');

    // Untouched p95 question preserves custom answer & progress
    const p95After = workPulseQs.find((q) => q.id === p95Row!.id);
    expect(p95After?.answerEn).toBe('My custom user-edited p95 note.');
    expect(p95After?.confidenceLevel).toBe(5);
    expect(p95After?.lastReviewedAt?.toISOString()).toBe(reviewedAt.toISOString());

    // Superseded v7 titles must not appear as duplicates
    const supersededTitles = new Set([
      'Can you introduce your WorkPulse project?',
      'What is Debezium?',
      'Why did you use Transactional Outbox with Debezium CDC in WorkPulse instead of calling `kafka.send()` right after writing to the DB?',
    ]);
    for (const q of workPulseQs) {
      expect(supersededTitles.has(q.questionEn)).toBe(false);
      expect(supersededTitles.has(q.questionVi)).toBe(false);
    }

    // All 16 bilingual WorkPulse Q&As have non-empty VI and EN questions & answers
    const bilingualQs = workPulseQs.filter((q) => q.id !== p95Row!.id);
    expect(bilingualQs).toHaveLength(16);
    for (const q of bilingualQs) {
      expect(q.questionVi.trim().length).toBeGreaterThan(0);
      expect(q.answerVi.trim().length).toBeGreaterThan(0);
      expect(q.questionEn.trim().length).toBeGreaterThan(0);
      expect(q.answerEn.trim().length).toBeGreaterThan(0);
    }

    // Re-running seedDatabase is a no-op
    const secondRun = await seedDatabase(db);
    expect(secondRun.seeded).toBe(false);
  });

  it('upgrades v8 NTT DATA VDS overlapping questions in-place, adds Full-Stack Troubleshooting topic & new questions, and preserves user progress', async () => {
    const db = await createTestDb();
    await db.insert(appMeta).values({ key: 'seed_version', value: '8' });

    const [reactTopic] = await db
      .insert(interviewTopics)
      .values({ name: 'React', category: 'Frontend', sortOrder: 50, isSeeded: true })
      .returning();
    const [dbTopic] = await db
      .insert(interviewTopics)
      .values({ name: 'Database', category: 'Database', sortOrder: 80, isSeeded: true })
      .returning();
    const [redisKafkaTopic] = await db
      .insert(interviewTopics)
      .values({ name: 'Redis & Kafka', category: 'Backend', sortOrder: 130, isSeeded: true })
      .returning();
    const [introTopic] = await db
      .insert(interviewTopics)
      .values({
        name: 'AI Interview: Intro, Experience & Fit',
        category: 'AI Interview',
        notes: 'Old v8 notes',
        sortOrder: 170,
        isSeeded: true,
      })
      .returning();
    const [problemTopic] = await db
      .insert(interviewTopics)
      .values({
        name: 'AI Interview: Problem-Solving, Process & Teamwork',
        category: 'AI Interview',
        sortOrder: 180,
        isSeeded: true,
      })
      .returning();
    const [hrTopic] = await db
      .insert(interviewTopics)
      .values({
        name: 'HR & Situational Interview',
        category: 'HR',
        sortOrder: 190,
        isSeeded: true,
      })
      .returning();

    const reviewedAt = new Date('2026-12-08T10:00:00.000Z');

    const [useEffectRow] = await db
      .insert(interviewQuestions)
      .values({
        topicId: reactTopic!.id,
        questionVi:
          'Những lỗi phổ biến nhất khi dùng useEffect là gì và cách phòng tránh (Stale Closure, Race Condition, Cascading Renders)?',
        questionEn: '',
        answerVi: 'Old useEffect answer',
        answerEn: '',
        confidenceLevel: 4,
        lastReviewedAt: reviewedAt,
      })
      .returning();

    const [stateMgmtRow] = await db
      .insert(interviewQuestions)
      .values({
        topicId: reactTopic!.id,
        questionVi: '',
        questionEn: 'When do you use Context, Zustand, and TanStack Query?',
        answerVi: '',
        answerEn: 'Old state management answer',
        confidenceLevel: 3,
      })
      .returning();

    const [nPlusOneRow] = await db
      .insert(interviewQuestions)
      .values({
        topicId: dbTopic!.id,
        questionVi:
          'Lỗi N+1 Query là gì, thường phát sinh khi nào và cách khắc phục trong ORM (Drizzle / Prisma / SQLAlchemy)?',
        questionEn: '',
        answerVi: 'Old N+1 answer',
        answerEn: '',
        confidenceLevel: 5,
      })
      .returning();

    const [notifRow] = await db
      .insert(interviewQuestions)
      .values({
        topicId: redisKafkaTopic!.id,
        questionVi:
          'Giải thích luồng Event-Driven Notification trong CV của bạn (Kafka -> FastStream -> PostgreSQL -> Redis -> Socket.IO). Tại sao cần Redis Pub/Sub?',
        questionEn: '',
        answerVi: 'Old notification answer',
        answerEn: '',
        confidenceLevel: 3,
      })
      .returning();

    const [socketIoRow] = await db
      .insert(interviewQuestions)
      .values({
        topicId: problemTopic!.id,
        questionVi: 'Xử lý dữ liệu Real-time (Socket.IO / WebSockets) sao cho ổn định và không giật lag UI?',
        questionEn: 'How do you handle real-time data (Socket.IO / WebSockets) reliably without causing UI lag?',
        answerVi: 'Old Socket.IO VI',
        answerEn: 'Old Socket.IO EN',
        confidenceLevel: 4,
      })
      .returning();

    const [piniaRow] = await db
      .insert(interviewQuestions)
      .values({
        topicId: problemTopic!.id,
        questionVi: '',
        questionEn: 'How did you optimize API requests in your previous project?',
        answerVi: '',
        answerEn: 'Old Pinia answer',
        confidenceLevel: 4,
      })
      .returning();

    const [conflictRow] = await db
      .insert(interviewQuestions)
      .values({
        topicId: problemTopic!.id,
        questionVi: '',
        questionEn: 'How do you handle conflicts with teammates?',
        answerVi: '',
        answerEn: 'Old conflict answer',
        confidenceLevel: 2,
      })
      .returning();

    const [learnLangRow] = await db
      .insert(interviewQuestions)
      .values({
        topicId: hrTopic!.id,
        questionVi: '',
        questionEn: 'Are you willing to learn Java or Node.js if the project requires it?',
        answerVi: '',
        answerEn: 'Old learn lang answer',
        confidenceLevel: 5,
      })
      .returning();

    const [reverseQsRow] = await db
      .insert(interviewQuestions)
      .values({
        topicId: hrTopic!.id,
        questionVi: 'Bạn có câu hỏi nào dành cho nhà tuyển dụng không? (Câu hỏi ngược lại ghi điểm cuối buổi)',
        questionEn: 'Do you have any questions for us?',
        answerVi: 'Old reverse VI',
        answerEn: 'Old reverse EN',
        confidenceLevel: 3,
      })
      .returning();

    const result = await seedDatabase(db);
    expect(result.seeded).toBe(true);

    const [meta] = await db.select().from(appMeta).where(eq(appMeta.key, 'seed_version'));
    expect(meta?.value).toBe(SEED_VERSION);

    const topics = await db.select().from(interviewTopics);
    const questions = await db.select().from(interviewQuestions);
    const topicByName = new Map(topics.map((t) => [t.name, t]));

    // Overlapping v8 rows upgraded in-place with exact IDs & progress preserved
    const useEffectAfter = questions.find((q) => q.id === useEffectRow!.id);
    expect(useEffectAfter?.confidenceLevel).toBe(4);
    expect(useEffectAfter?.lastReviewedAt?.toISOString()).toBe(reviewedAt.toISOString());
    expect(useEffectAfter?.answerVi).toContain('Infinite Loop');
    expect(useEffectAfter?.answerEn).toContain('TanStack Query');

    const stateMgmtAfter = questions.find((q) => q.id === stateMgmtRow!.id);
    expect(stateMgmtAfter?.confidenceLevel).toBe(3);
    expect(stateMgmtAfter?.answerVi).toContain('URL State');
    expect(stateMgmtAfter?.answerEn).toContain('URL State');

    const nPlusOneAfter = questions.find((q) => q.id === nPlusOneRow!.id);
    expect(nPlusOneAfter?.confidenceLevel).toBe(5);
    expect(nPlusOneAfter?.answerVi).toContain('MissingGreenlet');
    expect(nPlusOneAfter?.answerEn).toContain('selectinload');

    const notifAfter = questions.find((q) => q.id === notifRow!.id);
    expect(notifAfter?.confidenceLevel).toBe(3);
    expect(notifAfter?.answerVi).toContain('ON CONFLICT DO NOTHING');
    expect(notifAfter?.answerEn).toContain('user:{userId}');

    const socketIoAfter = questions.find((q) => q.id === socketIoRow!.id);
    expect(socketIoAfter?.confidenceLevel).toBe(4);
    expect(socketIoAfter?.answerVi).toContain('series.update()');
    expect(socketIoAfter?.answerEn).toContain('Lightweight Charts');

    const piniaAfter = questions.find((q) => q.id === piniaRow!.id);
    expect(piniaAfter?.confidenceLevel).toBe(4);
    expect(piniaAfter?.answerVi).toContain('SignalR');
    expect(piniaAfter?.answerEn).toContain('In-Flight Deduplication');

    const conflictAfter = questions.find((q) => q.id === conflictRow!.id);
    expect(conflictAfter?.confidenceLevel).toBe(2);
    expect(conflictAfter?.questionVi).toContain('code review');
    expect(conflictAfter?.questionEn).toContain('harsh code review');

    const learnLangAfter = questions.find((q) => q.id === learnLangRow!.id);
    expect(learnLangAfter?.confidenceLevel).toBe(5);
    expect(learnLangAfter?.questionVi).toContain('Spring Boot');
    expect(learnLangAfter?.answerEn).toContain('Go');

    const reverseQsAfter = questions.find((q) => q.id === reverseQsRow!.id);
    expect(reverseQsAfter?.confidenceLevel).toBe(3);
    expect(reverseQsAfter?.answerVi).toContain('NTT DATA VDS');
    expect(reverseQsAfter?.answerVi).toContain('Framework nội bộ');
    expect(reverseQsAfter?.answerEn).toContain('NTT DATA VDS');

    // Updated Intro topic notes include the 4 CV-vs-JD watchpoints
    const updatedIntroTopic = topicByName.get('AI Interview: Intro, Experience & Fit');
    expect(updatedIntroTopic?.id).toBe(introTopic!.id);
    expect(updatedIntroTopic?.notes).toContain('NTT DATA VDS');
    expect(updatedIntroTopic?.notes).toContain('07/2024–11/2026');

    // New topic Full-Stack Troubleshooting with 3 bilingual scenarios
    const troubleshootingTopic = topicByName.get('Full-Stack Troubleshooting');
    expect(troubleshootingTopic).toBeDefined();
    expect(troubleshootingTopic?.category).toBe('Backend');
    const troubleshootingQs = questions.filter((q) => q.topicId === troubleshootingTopic!.id);
    expect(troubleshootingQs).toHaveLength(3);
    expect(troubleshootingQs.some((q) => q.questionVi.includes('5 giây'))).toBe(true);
    expect(troubleshootingQs.some((q) => q.questionVi.includes('Submit'))).toBe(true);
    expect(troubleshootingQs.some((q) => q.questionVi.includes('Staging/Production'))).toBe(true);

    // All new questions present in target topics
    const httpQs = questions.filter((q) => q.topicId === topicByName.get('HTTP')!.id);
    const dbQs = questions.filter((q) => q.topicId === topicByName.get('Database')!.id);
    const fastapiQs = questions.filter((q) => q.topicId === topicByName.get('Python & FastAPI')!.id);
    const aiQs = questions.filter((q) => q.topicId === topicByName.get('AI')!.id);
    const introQs = questions.filter((q) => q.topicId === updatedIntroTopic!.id);
    const problemQs = questions.filter((q) => q.topicId === problemTopic!.id);

    expect(httpQs.some((q) => q.questionVi.includes('Cursor'))).toBe(true);
    expect(dbQs.some((q) => q.answerVi.includes('Leftmost Prefix'))).toBe(true);
    expect(fastapiQs.some((q) => q.answerVi.includes('app.dependency_overrides'))).toBe(true);
    expect(aiQs.some((q) => q.questionVi.includes('code do AI sinh ra'))).toBe(true);
    expect(aiQs.some((q) => q.questionVi.includes('phức tạp và khó đọc'))).toBe(true);
    expect(introQs.some((q) => q.questionVi.includes('07/2024 đến 02/2026'))).toBe(true);
    expect(introQs.some((q) => q.answerEn.includes('NTT DATA VDS'))).toBe(true);
    expect(problemQs.some((q) => q.questionVi.includes('chưa rõ ràng'))).toBe(true);

    // No superseded titles duplicated
    const superseded = [
      'When do you use Context, Zustand, and TanStack Query?',
      'Giải thích luồng Event-Driven Notification trong CV của bạn (Kafka -> FastStream -> PostgreSQL -> Redis -> Socket.IO). Tại sao cần Redis Pub/Sub?',
      'How did you optimize API requests in your previous project?',
      'How do you handle conflicts with teammates?',
      'Are you willing to learn Java or Node.js if the project requires it?',
    ];
    for (const title of superseded) {
      expect(questions.filter((q) => q.questionVi === title || q.questionEn === title)).toHaveLength(0);
    }

    // Re-running seedDatabase is a no-op
    const secondRun = await seedDatabase(db);
    expect(secondRun.seeded).toBe(false);
  });

  it('upgrades v9 to v10 with 10 new bilingual questions in system workspace only and preserves existing progress and user isolation', async () => {
    const db = await createTestDb();
    await db.insert(appMeta).values({ key: 'seed_version', value: '9' });

    const [aiTopic] = await db
      .insert(interviewTopics)
      .values({ name: 'AI', category: 'AI', sortOrder: 120, isSeeded: true })
      .returning();
    const [redisKafkaTopic] = await db
      .insert(interviewTopics)
      .values({ name: 'Redis & Kafka', category: 'Backend', sortOrder: 130, isSeeded: true })
      .returning();
    const [problemTopic] = await db
      .insert(interviewTopics)
      .values({
        name: 'AI Interview: Problem-Solving, Process & Teamwork',
        category: 'AI Interview',
        sortOrder: 180,
        isSeeded: true,
      })
      .returning();
    const [pythonTopic] = await db
      .insert(interviewTopics)
      .values({ name: 'Python & FastAPI', category: 'Backend', sortOrder: 90, isSeeded: true })
      .returning();
    const [feArchTopic] = await db
      .insert(interviewTopics)
      .values({
        name: 'Frontend Architecture & Security',
        category: 'Frontend',
        sortOrder: 140,
        isSeeded: true,
      })
      .returning();

    const reviewedAt = new Date('2026-12-16T08:00:00.000Z');
    const [customSystemQ] = await db
      .insert(interviewQuestions)
      .values({
        topicId: aiTopic!.id,
        questionVi: 'Prompt Injection (Direct & Indirect) là gì? Nếu AI Agent của bạn có quyền gọi Tool/Function truy cập Database, bạn bảo vệ hệ thống như thế nào?',
        questionEn: '',
        answerVi: 'My custom user-edited Prompt Injection note.',
        answerEn: '',
        confidenceLevel: 4,
        lastReviewedAt: reviewedAt,
      })
      .returning();

    // Create a registered user with a private topic to verify seedDatabase only touches userId: null
    const [registeredUser] = await db
      .insert(users)
      .values({
        email: 'member@example.com',
        name: 'Member',
        passwordHash: 'salt:hash',
      })
      .returning();
    const [privateUserTopic] = await db
      .insert(interviewTopics)
      .values({
        userId: registeredUser!.id,
        name: 'AI',
        category: 'AI',
        sortOrder: 10,
        isSeeded: false,
      })
      .returning();

    const result = await seedDatabase(db);
    expect(result.seeded).toBe(true);

    const [meta] = await db.select().from(appMeta).where(eq(appMeta.key, 'seed_version'));
    expect(meta?.value).toBe('10');

    const allQuestions = await db.select().from(interviewQuestions);

    // Existing custom answer & progress in system workspace preserved
    const customAfter = allQuestions.find((q) => q.id === customSystemQ!.id);
    expect(customAfter?.answerVi).toBe('My custom user-edited Prompt Injection note.');
    expect(customAfter?.confidenceLevel).toBe(4);
    expect(customAfter?.lastReviewedAt?.toISOString()).toBe(reviewedAt.toISOString());

    // Registered user's private topic remains untouched
    const privateUserQs = allQuestions.filter((q) => q.topicId === privateUserTopic!.id);
    expect(privateUserQs).toHaveLength(0);

    // Verify exact total counts per target system topic
    const aiQs = allQuestions.filter((q) => q.topicId === aiTopic!.id);
    const redisKafkaQs = allQuestions.filter((q) => q.topicId === redisKafkaTopic!.id);
    const problemQs = allQuestions.filter((q) => q.topicId === problemTopic!.id);
    const pythonQs = allQuestions.filter((q) => q.topicId === pythonTopic!.id);
    const feArchQs = allQuestions.filter((q) => q.topicId === feArchTopic!.id);

    expect(aiQs).toHaveLength(8);
    expect(redisKafkaQs).toHaveLength(11);
    expect(problemQs).toHaveLength(15);
    expect(pythonQs).toHaveLength(8);
    expect(feArchQs).toHaveLength(13);

    // Verify all 10 new questions are bilingual and contain expected markers
    const newQuestionMarkers = [
      { qs: aiQs, marker: 'Spec-Driven Engineering' },
      { qs: redisKafkaQs, marker: 'EventSource' },
      { qs: problemQs, marker: '5 bước khép kín' },
      { qs: pythonQs, marker: 'create_async_engine' },
      { qs: pythonQs, marker: 'selectinload' },
      { qs: feArchQs, marker: 'TERMINAL_READY' },
      { qs: feArchQs, marker: 'CurrencyInput' },
      { qs: feArchQs, marker: 'Dependency Rule' },
      { qs: feArchQs, marker: 'wallet-transfer' },
      { qs: feArchQs, marker: 'Over-engineering' },
    ];

    for (const { qs, marker } of newQuestionMarkers) {
      const match = qs.find((q) => q.questionVi.includes(marker) || q.answerVi.includes(marker));
      expect(match).toBeDefined();
      expect(match?.questionVi.trim().length).toBeGreaterThan(0);
      expect(match?.answerVi.trim().length).toBeGreaterThan(0);
      expect(match?.questionEn.trim().length).toBeGreaterThan(0);
      expect(match?.answerEn.trim().length).toBeGreaterThan(0);
    }

    // Re-running seedDatabase is a no-op
    const secondRun = await seedDatabase(db);
    expect(secondRun.seeded).toBe(false);
  });
});
