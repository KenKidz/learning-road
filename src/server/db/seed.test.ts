import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeTestDb, createTestDb } from './client';
import { appMeta, interviewQuestions, interviewTopics } from './schema';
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

    expect(redisKafkaQs).toHaveLength(10);
    expect(workPulseQs).toHaveLength(4);
    expect(k8sQs).toHaveLength(4);
    expect(sysDesignQs).toHaveLength(4);

    // Superseded v5 questions must not appear as duplicates
    const superseded = new Set([
      'What is the difference between Kafka and Redis Pub/Sub?',
      'What is the Transactional Outbox Pattern?',
      'What is multi-tenancy?',
    ]);
    for (const q of questions) {
      expect(superseded.has(q.questionEn)).toBe(false);
      expect(superseded.has(q.questionVi)).toBe(false);
    }

    // Q4, Q5, Q16 are bilingual and Q5/Q16 include Markdown comparison tables
    const q5 = redisKafkaQs.find((q) => q.questionVi.includes('CFD WebTrade'));
    const q4 = workPulseQs.find((q) => q.questionVi.includes('Transactional Outbox'));
    const q16 = sysDesignQs.find((q) => q.questionVi.includes('Multi-tenant'));

    expect(q5?.questionEn).toContain('CFD WebTrade');
    expect(q5?.answerVi).toContain('| Tiêu chí | Kafka | Redis Pub/Sub |');
    expect(q5?.answerEn).toContain('| Criteria | Kafka | Redis Pub/Sub |');

    expect(q4?.questionEn).toContain('Transactional Outbox');
    expect(q4?.answerVi).toContain('Debezium CDC');
    expect(q4?.answerEn).toContain('Debezium CDC');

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
    expect(workPulseAfter).toHaveLength(4);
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
    expect(meta?.value).toBe('7');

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

    expect(feArchQs).toHaveLength(8);
    expect(redisKafkaQs).toHaveLength(10);
    expect(introQs).toHaveLength(11);
    expect(problemQs).toHaveLength(13);

    expect(introQs.some((q) => q.questionVi.includes('Framework nội bộ'))).toBe(true);
    expect(problemQs.some((q) => q.questionVi.includes('bug gấp từ QA'))).toBe(true);
    expect(feArchQs.some((q) => q.questionVi.includes('React và Vue 3'))).toBe(true);
    expect(feArchQs.some((q) => q.questionVi.includes('postMessage'))).toBe(true);
    expect(redisKafkaQs.some((q) => q.questionVi.includes('FastStream'))).toBe(true);

    // No superseded titles duplicated
    expect(questions.filter((q) => q.questionEn === 'What is your experience with backend development?')).toHaveLength(0);
    expect(questions.filter((q) => q.questionEn === 'How would you prevent duplicate payment transactions?')).toHaveLength(0);
  });
});
