# Design: Bilingual Interview Q&A & AI Translation (VI ↔ EN)

- **Date:** 2026-11-29
- **Status:** Draft (pending user approval)
- **Scope:** Full-stack feature (PostgreSQL/PGlite schema + migration, AI translation endpoints, Interview CRUD/Search/Export-Import, Interview UI & Practice Mode, i18n, tests)

---

## 1. Intent & Why

Users preparing for technical interviews need two distinct versions of each interview Q&A:

- **Vietnamese (`vi`)** to deeply understand underlying mechanisms, architecture, and trade-offs.
- **English (`en`)** phrased in natural, concise spoken interview style for live English technical interviews.

Today `interview_questions` only stores a single `question` and single `answer` column, while real data in `src/server/db/seed-data.ts` already mixes Vietnamese (36 questions) and English (71 questions). Adding bidirectional AI translation (`VI ↔ EN`) with dedicated bilingual storage lets the user study, refine, search, AI-review, and flashcard-practice in either language without losing their hand-edited phrasing or re-spending tokens on repeated translations.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
1. Store bilingual question and answer fields (`questionVi`, `questionEn`, `answerVi`, `answerEn`) per interview question while preserving shared spaced-repetition metadata (`confidenceLevel`, `lastReviewedAt`).
2. Automatically classify existing single-language rows into `vi` or `en` during DB migration with zero data loss, accurately handling English answers that contain trailing Vietnamese study notes (`--- Ghi chú: ...`).
3. Provide **1-click bidirectional AI translation (`VI ↔ EN`)** that translates both question and answer in a single LLM request using an interview-tuned prompt (natural spoken English for `VI → EN`; natural Vietnamese keeping English technical terms intact for `EN → VI`).
4. Support **single-question translation** (in-editor & inside Practice Mode) and **topic-level batch translation** for missing questions with live progress and cancellation (`AbortController`).
5. Support `VI`, `EN`, and `Song song` (side-by-side) viewing/editing in `InterviewView.vue`, including editable question text in both languages, dirty-state tracking, and safe overwrite preview when the target language already has content.
6. Make **AI Review**, **Practice Mode**, **Search** (local + `/api/search`), and **Export/Import** (`replace` + `merge`, backward-compatible with existing v1 backups) fully bilingual-aware.

### Non-Goals
- Translating `interview_topics` (`name`, `category`, `notes`), `interview_checklist`, courses, projects, tasks, or learning notes.
- Real-time auto-translation on keystroke (all AI translations are explicitly user-triggered, human-in-the-loop).
- Automatically switching the app's global `vue-i18n` locale when changing the interview card language.
- Pre-translating all 107 seeded questions inside `seed-data.ts` (seed data remains single-language per item; users translate on demand or per topic).

### Anti-Goals (Failure Conditions)
- Misclassifying existing English questions (especially the 5 seeded English Q&As containing Vietnamese `--- Lưu ý/Ghi chú:` footers) into Vietnamese during migration.
- Silently overwriting a user's hand-edited `VI` or `EN` answer when re-translating.
- Producing literal, awkward translations of standard software terms (e.g. translating *Closure*, *Event Loop*, *Hydration Mismatch*, *Stale Closure*, *Debounce* into unnatural Vietnamese).
- Breaking import of existing v1 JSON backup files that only have `question` and `answer`.
- Exhausting the `20 req / 5 min` AI rate limit midway through translating a topic.

---

## 3. Approaches Considered

1. **Dropped — Ephemeral on-the-fly translation (no DB changes):** Fast to build, but burns tokens repeatedly, prevents users from editing and saving their own English phrasing, and cannot power bilingual Practice Mode.
2. **Approach 1 — Answer-only bilingual (`answerVi`/`answerEn`), per-question translate:** Minimal schema/UI delta, keeps a single `question` column and translates only one question at a time. Trade-off: Practice Mode still shows Vietnamese prompts when practicing in English (and vice versa), and translating many existing questions requires repetitive clicking.
3. **Approach 2 — Full Q&A bilingual (`questionVi`/`questionEn` + `answerVi`/`answerEn`), side-by-side editor, & topic batch translate *(Selected)*:** Translating the `(question, answer)` pair in a single LLM call adds negligible cost/latency while making English Practice Mode completely coherent end-to-end. Topic-level batch translation with SSE progress and cancel handles the 107 existing questions smoothly without tripping per-request rate limits.

---

## 4. Constraints

- **Database compatibility:** Migrations must work identically on both embedded **PGlite** (local dev & Vitest) and external **PostgreSQL** (production on Render/Neon), executed via Drizzle `migrate()` on startup (`src/server/db/client.ts`).
- **AI provider agnostic:** Must use the existing OpenAI-compatible `activeProvider.complete(...)` abstraction in `src/server/services/ai.ts` (with `jsonMode: true`, `parseStructuredOutput`, configurable `temperature`/retry fallback, `timeoutMs`, and `AbortSignal`).
- **Security & secrets:** API keys stay strictly server-side; all request bodies are validated with strict Zod schemas; rate limiting remains enforced on all AI endpoints.
- **Uncommitted workspace files:** Respect any existing local edits in `src/server/db/seed-data.ts` and `src/server/db/seed.ts`.

---

## 5. Architecture & Detailed Design

### 5.1 Shared Language Detection Helper (`src/shared/interview-lang.ts`)

Create a pure shared module used by server routes, seed logic, export/import, and frontend UI:

- `export type InterviewLang = 'vi' | 'en';`
- `export const INTERVIEW_LANGS = ['vi', 'en'] as const;`
- `detectInterviewLang(question: string, answer = ''): InterviewLang`:
  - Vietnamese diacritic regex: `/[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i`.
  - Split `answer` on `/\r?\n---\r?\n/` and inspect only the body before the first `---` divider (ignoring trailing Vietnamese study notes appended to English answers).
  - Return `'vi'` if `question` or `answerBody` matches the Vietnamese diacritic regex; otherwise `'en'`.
  - Verified against all 107 questions in `seed-data.ts` (36 VI, 71 EN, 0 misclassifications).
- Display & translation-status helpers:
  - `getQuestionByLang(q, lang)` → `{ text: string; isFallback: boolean; actualLang: InterviewLang }`: returns `q.questionVi` (or `q.questionEn`) when non-empty, otherwise falls back to the other language with `isFallback: true`.
  - `getAnswerByLang(q, lang)` → `{ text: string; isFallback: boolean; actualLang: InterviewLang }`.
  - `getMissingFieldsForLang(q, targetLang)` → `{ needQuestion: boolean; needAnswer: boolean }` where `sourceLang` is the opposite of `targetLang`:
    - `needQuestion = !q[questionTarget].trim() && Boolean(q[questionSource].trim())`
    - `needAnswer = !q[answerTarget].trim() && Boolean(q[answerSource].trim())`
  - `needsTranslationTo(q, targetLang)` → `needQuestion || needAnswer`.
  - `hasCompleteLangVersion(q, lang)` → `Boolean(q[questionLang].trim()) && (Boolean(q[answerLang].trim()) || !q[answerOther].trim())` (used for the topic bilingual coverage pills `VI x/total · EN y/total`).

### 5.2 Database Schema & Migration

**Table `interview_questions` (`src/server/db/schema.ts`):**
Replace `question` and `answer` columns with 4 canonical `text` columns:

```ts
questionVi: text('question_vi').notNull().default(''),
questionEn: text('question_en').notNull().default(''),
answerVi: text('answer_vi').notNull().default(''),
answerEn: text('answer_en').notNull().default(''),
```

**Drizzle Migration (`drizzle/0001_bilingual_interview_questions.sql` + updated `drizzle/meta/`):**
1. Add `question_vi`, `question_en`, `answer_vi`, `answer_en` (`text DEFAULT '' NOT NULL`).
2. Backfill existing rows using the exact same diacritic + `split_part(answer, E'\n---\n', 1)` rule:
   - Normalize CRLF before splitting (`split_part(replace("answer", E'\r\n', E'\n'), E'\n---\n', 1)`).
   - Rows matching Vietnamese diacritics → `question_vi = question`, `answer_vi = answer`.
   - All other rows → `question_en = question`, `answer_en = answer`.
3. Drop legacy `question` and `answer` columns.

*(Design call — settled by designer)* Keeping 4 canonical DB columns instead of 6 avoids sync drift between legacy `question`/`answer` and bilingual columns, while DTO serialization preserves backward-compatible derived `question`/`answer` fields.

### 5.3 Shared DTOs & Interview CRUD API

**`InterviewQuestion` (`src/shared/types.ts` & `src/server/services/serializers.ts`):**
```ts
export interface InterviewQuestion {
  id: number;
  topicId: number;
  question: string;   // derived: questionVi.trim() || questionEn.trim()
  answer: string;     // derived: answerVi.trim() || answerEn.trim()
  questionVi: string;
  questionEn: string;
  answerVi: string;
  answerEn: string;
  confidenceLevel: number | null;
  lastReviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
}
```

**`POST /api/interview/topics/:id/questions` (`src/server/routes/interview.ts`, `schemas.ts`):**
- Accepts:
  - Bilingual fields: `questionVi?`, `questionEn?`, `answerVi?`, `answerEn?`
  - Legacy / quick-add convenience fields: `question?`, `answer?`, `lang?: 'vi' | 'en'`
  - Metadata: `confidenceLevel?`, `lastReviewedAt?`
- Resolution rule:
  - If explicit `questionVi`/`questionEn` are provided, use them directly (with `answerVi`/`answerEn` defaulting to `''`).
  - Else if legacy `question` is provided, determine target lang via `input.lang ?? detectInterviewLang(input.question, input.answer ?? '')` and populate that language's question & answer columns.
  - Reject with `422` if both resolved `questionVi.trim()` and `questionEn.trim()` are empty.

**`PATCH /api/interview/questions/:id`:**
- Accepts any subset of `questionVi`, `questionEn`, `answerVi`, `answerEn`, `confidenceLevel`, `lastReviewedAt`, plus optional legacy `question`, `answer`, `lang`.
- When legacy `question`/`answer` are passed without explicit `*Vi`/`*En` fields:
  - Use `input.lang` if given; otherwise update whichever language currently holds content (defaulting to `'vi'` if both exist, or `detectInterviewLang(...)` if empty).
- Load existing row before update to validate that the resulting row still has at least one non-empty question (`questionVi.trim() || questionEn.trim()`), otherwise return `422`.

**`src/server/db/seed.ts`:**
- `upsertSeedInterviews` classifies each seed item via `detectInterviewLang(item.question, item.answer)` and inserts into `(questionVi, answerVi)` or `(questionEn, answerEn)`.
- `hasUserAnswers` checks `q.answerVi.trim().length > 0 || q.answerEn.trim().length > 0 || q.confidenceLevel !== null || q.lastReviewedAt !== null`.
- Duplicate question check matches against both `q.questionVi` and `q.questionEn`.

### 5.4 AI Translation Service & Routes

#### A. Single Question Translation — `POST /api/ai/interview-translate`

**Request (`AiInterviewTranslateRequest`):**
```ts
{
  questionId: number;
  targetLang: 'vi' | 'en';
  sourceLang?: 'vi' | 'en';  // defaults to opposite of targetLang
  questionText?: string;     // optional unsaved draft override from UI editor
  answerText?: string;       // optional unsaved draft override from UI editor
  save?: boolean;            // default false; true persists targetLang fields immediately
  overwrite?: boolean;       // default false; when false, fills ONLY empty target fields (never overwrites non-empty target text)
}
```

**Response (`AiInterviewTranslateResponse`):**
```ts
{
  questionId: number;
  sourceLang: 'vi' | 'en';
  targetLang: 'vi' | 'en';
  translatedQuestion: string;
  translatedAnswer: string;
  updatedFields: ('question' | 'answer')[];
  saved: boolean;
  question?: InterviewQuestion; // present when saved === true
}
```

**Behavior (Fill-Missing-Only vs Overwrite):**
1. Validates `sourceLang !== targetLang` (422 otherwise) and loads `questionRow` + `topicRow`.
2. Resolves `sourceQuestion = (input.questionText ?? existingSourceQuestion).trim()` and `sourceAnswer = (input.answerText ?? existingSourceAnswer).trim()`.
3. Determines which target fields to translate:
   - **When `overwrite === false` (default — fill-missing-only mode):**
     - `translateQuestion = !existingTargetQuestion.trim() && Boolean(sourceQuestion)`
     - `translateAnswer = !existingTargetAnswer.trim() && Boolean(sourceAnswer)`
     - If `!translateQuestion && !translateAnswer`, throws `422 VALIDATION_ERROR` (either source is empty or target already has all translatable fields).
   - **When `overwrite === true` (full re-translate / preview mode):**
     - `translateQuestion = Boolean(sourceQuestion)`
     - `translateAnswer = Boolean(sourceAnswer)`
     - If `!translateQuestion && !translateAnswer`, throws `422 VALIDATION_ERROR` ("Chưa có nội dung nguồn để dịch.").
4. Calls `activeProvider.complete({ config, messages, jsonMode: true, temperature: config.temperature, signal })` with an interview-specialized prompt:
   - Includes user profile (`targetRole`, `level`), topic (`name`, `category`), and tells the LLM which fields (`translatedQuestion`, `translatedAnswer`) are requested (passing any preserved target field as read-only context so terminology stays consistent).
   - **`VI → EN` rules:** Natural, spoken technical interview English, crisp and structured (45–90s speakable clarity), preserving bullet/step structure, code identifiers, and technical accuracy. Never invent technical claims absent from the source.
   - **`EN → VI` rules:** Natural Vietnamese used by software engineers in technical interviews. **Preserve standard English technical terminology, APIs, and code identifiers** (e.g., *Closure, Event Loop, Microtask Queue, Hydration Mismatch, SSR, Debounce, Stale Closure, AbortController*) rather than translating them literally. If the source English answer ends with a Vietnamese `--- Ghi chú/Lưu ý:` note, keep/integrate the note cleanly without duplicating it.
   - **Empty answer rule:** When `translateAnswer === false`, instructs LLM to return `""` (or omit) and enforces preserving `existingTargetAnswer` (in fill-missing mode) or `""` (when `sourceAnswer` is empty) in code so AI never fabricates an answer or overwrites existing text.
5. Validates JSON output via Zod (`translatedQuestion` required & `min(1).max(2000)` when `translateQuestion === true`; `translatedAnswer` `max(20000)` when `translateAnswer === true`).
6. Computes final values:
   - `finalQuestion = translateQuestion ? parsed.translatedQuestion : existingTargetQuestion`
   - `finalAnswer = translateAnswer ? parsed.translatedAnswer : existingTargetAnswer`
   - `updatedFields` lists `'question'` (if `translateQuestion`) and/or `'answer'` (if `translateAnswer`).
7. If `input.save === true`, persists ONLY the columns in `updatedFields` for `targetLang` + `updatedAt` in DB (guaranteeing existing non-empty target fields are never overwritten when `overwrite === false`) and returns the serialized `InterviewQuestion`.
8. Supports request cancellation via `res.on('close', () => abortController.abort())`.

*(Design call — settled by designer)* Fill-missing-only semantics (`overwrite: false` by default) guarantees that partial rows (e.g. a question translated earlier before an answer was written, or an English answer written via Practice Mode / AI Review before translating the question) can be safely completed by single-click translate, Practice Mode quick-translate, and Topic Batch Translate without ever silently overwriting existing user-authored text.

#### B. Topic Batch Translation — `POST /api/ai/interview-translate-topic`

**Request (`AiInterviewTopicTranslateRequest`):**
```ts
{
  topicId: number;
  targetLang: 'vi' | 'en';
  overwrite?: boolean; // default false: only translates questions where needsTranslationTo(q, targetLang) is true
  stream?: boolean;    // default true when Accept includes text/event-stream, else false
}
```

**Behavior & Rate-Limit Safeguards:**
- Counts as **1 request** against the AI rate limiter (`checkAiRateLimit`), solving the 20 req / 5 min bottleneck for multi-question topics.
- Enforces an in-memory per-client concurrency guard (`activeTopicTranslateClients: Set<string>`) so a client cannot run two overlapping topic batch jobs at once (`409 AI_BATCH_IN_PROGRESS`).
- Caps candidates at **30 questions per call** (if more exist, translates the first 30 and reports `remaining` in the `done` event so the user can click again).
- Processes eligible questions **sequentially** (1 LLM call per question via `translateInterviewQuestion(..., { save: true, overwrite: Boolean(input.overwrite) })`) and saves each translated question to DB immediately as it succeeds:
  - When `overwrite === false` (default), partial rows only fill whichever target field (`question` or `answer`) is currently empty — existing user-authored target text is never overwritten.
  - Cancelling via `AbortController` stops before the next question while preserving all already-saved translations.
  - Per-question non-fatal error (e.g. malformed JSON on 1 item) emits `item_error` and continues to remaining questions.
  - Fatal provider error (`AI_NOT_CONFIGURED`, auth 401/403) aborts the batch and emits `error`.
- **SSE event contract (`text/event-stream`):**
  - `data: {"type":"start","total":N,"skipped":S,"remaining":R}\n\n`
  - `data: {"type":"progress","index":i,"total":N,"question":{...InterviewQuestion}}\n\n`
  - `data: {"type":"item_error","index":i,"total":N,"questionId":id,"message":"..."}\n\n`
  - `data: {"type":"done","translated":T,"failed":F,"skipped":S,"remaining":R}\n\n`
  - `data: {"type":"error","code":"...","message":"..."}\n\n`
- **Non-streaming JSON mode (`stream: false`):** Returns `{ topicId, targetLang, translated, failed, skipped, remaining, questions: InterviewQuestion[], errors: { questionId: number; message: string }[] }`.

*(Design call — settled by designer)* Sequential 1-question-per-LLM-call over SSE was chosen over packing 10 questions into one giant JSON prompt because it prevents output truncation/timeouts, streams live progress per card, and persists each card immediately if the user hits Stop.

#### C. Language-Aware AI Review — `POST /api/ai/interview-review`

- Extend `AiInterviewReviewRequest` with optional `answerLang?: 'vi' | 'en'` (defaults to `input.locale ?? 'vi'`).
- Extend `AiInterviewReviewResponse` with `answerLang: 'vi' | 'en'`.
- `reviewInterviewAnswer`:
  - Uses `questionRow` text for `answerLang` (fallback to other lang if blank) and `input.answer ?? questionRow[answerLangCol]`.
  - Instructs LLM: write `summary`, `strengths`, `missingPoints` in UI `locale` (`vi` or `en`), and write `improvedAnswer` and `followUpQuestions` strictly in `answerLang` (`vi` or `en`).
  - Sibling questions passed to avoid duplicate follow-ups are read from `answerLang` (with fallback).
  - Adding a follow-up question from AI Review stores it in `question[answerLang]`.

### 5.5 Frontend UX Design

#### A. Interview Topics View (`web/src/views/InterviewView.vue`)

1. **Global View Mode Switcher (Topics Toolbar):**
   - Compact segmented control `[ VI | EN | Song song ]` next to Expand All / Collapse All, persisted in `localStorage` (`lr_interview_lang_mode`, defaulting to current `vue-i18n` locale `'vi'` or `'en'`).
   - Switching the global selector resets per-card overrides so users can flip all cards between VI, EN, and Side-by-Side in one click.
   - Each card can also override its own mode locally (`perCardMode[question.id]`).

2. **Topic-Level Bilingual Status & Batch Translate (inside expanded Topic body, above the question list):**
   - Shows a compact bilingual toolbar:
     - Coverage pills: `VI x/total` · `EN y/total`
     - Action buttons when missing translations exist:
       - `✨ Dịch thiếu sang EN (k)` (when `k > 0` questions satisfy `needsTranslationTo(q, 'en')`)
       - `✨ Dịch thiếu sang VI (m)` (when `m > 0` questions satisfy `needsTranslationTo(q, 'vi')`)
     - While running: displays inline progress bar (`Đang dịch 2/5 câu…`), disables starting another batch, and shows a **`Dừng`** button wired to `AbortController`. Each `progress` event updates that question in-place (preserving any other dirty edits) and refreshes its saved snapshot.

3. **Question Card Layout:**
```text
┌──────────────────────────────────────────────────────────────────────┐
│ 01  Giải thích Closure và ứng dụng thực tế...       [3/5]  ✓  ▾  🗑 │
│     EN: Explain Closures and practical use cases...                  │
├──────────────────────────────────────────────────────────────────────┤
│  [ Tiếng Việt ● ] [ English ○ ] [ Song song ]      [✨ Dịch sang EN] │
│  ┌────────────────────────────────────────────────────────────────┐  │
│  │ Câu hỏi (VI): [Giải thích Closure và ứng dụng thực tế...     ] │  │
│  │ ┌────────────────────────────────────────────────────────────┐ │  │
│  │ │ - Khái niệm: Closure là khi một hàm bên trong...           │ │  │
│  │ └────────────────────────────────────────────────────────────┘ │  │
│  └────────────────────────────────────────────────────────────────┘  │
│  Độ tự tin: [1][2][3][4][5]  · 115 từ (~53s)   [✨ AI Review] [Lưu] │
└──────────────────────────────────────────────────────────────────────┘
```
   - **Header:** Displays active language question text (or fallback with subtle `VI`/`EN` fallback pill). In single-language mode, if the other language's question exists, renders a muted 1-line subtitle beneath it.
   - **Collapsed preview:** Shows `answer[activeLang]` (or fallback with badge), or `noAnswerYet`.
   - **Card Mode Bar:**
     - `[ Tiếng Việt ●/○ ]` `[ English ●/○ ]` `[ Song song ]` — filled dot `●` when that language has a non-empty answer, hollow dot `○` when empty.
     - Single-language mode translate button:
       - If current tab has content: `✨ Dịch sang EN` / `✨ Dịch sang VI` (or `✨ Dịch lại sang ...` if target already has content).
       - If current tab is empty and the other language has content: `✨ Dịch từ EN → VI` / `✨ Dịch từ VI → EN`.
     - Side-by-side (`Song song`) mode: 2-column responsive grid (`grid cols-2`, stacks vertically below 768px) with `Tiếng Việt` on the left and `English` on the right; each column has its own question input, autosize answer textarea, speaking-time stats, and header translate action (`✨ Dịch từ EN` / `✨ Dịch từ VI`).
   - **Overwrite Protection (Human-in-the-loop):**
     - **Target language has missing field(s)** (`needsTranslationTo(question, targetLang)` is `true` — e.g. both target fields empty, or only one half missing): calls `/api/ai/interview-translate` with `save: true, overwrite: false`, filling ONLY the empty target field(s) while preserving any existing target text, updates the card & target snapshot fields (keeping any unsaved edits in the source language dirty), switches to the target tab (if in single-language mode), and shows a success toast.
     - **Target language is already complete** (`needsTranslationTo(question, targetLang)` is `false`): button reads `✨ Dịch lại sang EN/VI` and calls `/api/ai/interview-translate` with `save: false, overwrite: true`, rendering an inline **Translation Preview Box** inside the card (visually aligned with `ai-review-box`) displaying `translatedQuestion` and `translatedAnswer` with **"Áp dụng & Lưu"** (overwrites target fields via `PATCH`) and **"Đóng"** buttons.
   - **Editable Question Input:** Inside the expanded card, users can edit `questionVi` and/or `questionEn` via a compact single-line input above the answer textarea.
   - **Dirty State & Save:** `savedQuestionSnapshots[id]` tracks `{ questionVi, questionEn, answerVi, answerEn, confidenceLevel }`. Clicking Save (`Ctrl/Cmd+Enter`) saves all 5 fields in one `PATCH /api/interview/questions/:id`.
   - **AI Review:**
     - In `VI` mode: reviews `answerLang = 'vi'` (`AI Review (VI)`).
     - In `EN` mode: reviews `answerLang = 'en'` (`AI Review (EN)`).
     - In `Song song` mode: displays two compact trigger buttons or a language pill next to AI Review (`AI Review VI` / `AI Review EN`) — *(Design call: show compact `VI` / `EN` language pill inside the footer right next to `AI Review` when in `Song song` mode, defaulting to `'en'` if EN answer exists else `'vi'`, keeping the footer uncluttered)*.
     - Clicking "Áp dụng câu trả lời & mức tự tin" updates ONLY `answerVi` or `answerEn` according to `review.answerLang`, never touching the other language.
   - **Quick-Add Question:** Uses `detectInterviewLang` on server (or passes active global lang if single mode and ambiguous), and opens focus on the matching language's answer textarea.

#### B. Practice Mode (`web/src/components/InterviewPracticeMode.vue`)

1. **Practice Language Toggle:** Segmented pill `[ Tiếng Việt | English ]` in the top control bar (persisted in `localStorage` key `lr_practice_lang`, defaulting to current `vue-i18n` locale).
2. **Card Front:**
   - Shows `question[practiceLang]`.
   - If missing, falls back to `question[otherLang]` with a subtle badge (`Chưa có bản EN — đang hiện bản VI`) and a compact **"✨ Dịch sang EN"** button (calls `POST /api/ai/interview-translate` with `save: true, overwrite: false` so any existing `answer[practiceLang]` is strictly preserved).
3. **Card Back (Flipped):**
   - Shows `answer[practiceLang]`.
   - Includes a secondary link/toggle **"Xem bản VI / EN"** when the other language's answer exists so the user can peek and compare while studying.
   - If `answer[practiceLang]` is missing, displays a friendly empty notice + **"✨ Dịch ngay từ bản VI/EN"** button (calls `POST /api/ai/interview-translate` with `save: true, overwrite: false`, updates the card in-place without touching any existing `question[practiceLang]`, and emits `updated`).
   - Checkbox "Lưu nháp này làm câu trả lời chính thức" writes strictly to `answerVi` or `answerEn` matching `practiceLang`.
4. **AI Review in Practice Mode:** Sends `answerLang: practiceLang`; applying the improved answer saves strictly to `answer[practiceLang]`.

### 5.6 Search, Export & Import

- **Local search (`InterviewView.vue`):** Matches `topicSearch` against `questionVi`, `questionEn`, `answerVi`, `answerEn` (plus topic `name`, `category`, `notes`).
- **Global search (`src/server/routes/search.ts`):** `GET /api/search` queries `ilike` across `questionVi`, `questionEn`, `answerVi`, `answerEn`. Returns `title` preferring the matched language (or `questionVi || questionEn`) and `subtitle` snippet from the matched answer.
- **Export (`src/server/routes/export.ts`):**
  - Keeps `version: 1`.
  - Each exported question includes `question`, `answer` (derived fallback for compatibility) AND `questionVi`, `questionEn`, `answerVi`, `answerEn`.
- **Import (`src/server/routes/export.ts` — both `replace` and `merge`):**
  - Zod `importQuestion` accepts `question?: string`, `answer?: string`, `questionVi?: string`, `questionEn?: string`, `answerVi?: string`, `answerEn?: string` (requiring at least one non-empty question field).
  - If an old backup file only supplies `question` and `answer` (no `*Vi`/`*En`), classifies them automatically via `detectInterviewLang(q.question, q.answer)`.
  - In `mergeRestore`, deduplication considers a question existing if its normalized non-empty `questionVi` OR `questionEn` already exists in that topic.

---

## 6. Verification & Testing Strategy

- **Unit tests (`src/shared/interview-lang.test.ts`):** Language detection across VI, EN, mixed-with-`---`-footer, ambiguous tech terms, fallback helpers, `needsTranslationTo`.
- **DB & Migration tests (`src/server/api.test.ts`):**
  - Creating/updating bilingual questions (both explicit `*Vi`/`*En` and legacy `{ question, answer }`).
  - Rejecting updates that clear both `questionVi` and `questionEn` (422).
  - Bilingual `/api/search` matching English and Vietnamese queries.
  - Exporting bilingual questions + importing BOTH new bilingual backups and legacy v1 backups (in `replace` and `merge` modes).
  - SQL migration test verifying existing `interview_questions` rows (including EN with Vietnamese `--- Ghi chú:` footer) migrate into the correct columns.
- **AI Service & Route tests (`src/server/services/ai.test.ts`, `src/server/api.test.ts`):**
  - `translateInterviewQuestion` (VI→EN, EN→VI, empty answer does not fabricate answer, `save: false` vs `save: true`, fill-missing-only `overwrite: false` preserving existing target answer when only question is missing and preserving existing target question when only answer is missing, invalid JSON handling, 422 on empty source).
  - `translateInterviewTopic` (SSE streaming events `start` -> `progress` -> `done`, skipping already-bilingual items, fill-missing-only preservation on partial rows, non-fatal `item_error` continuation, `AbortController` cancellation, concurrent 409 guard, 1 rate-limit hit for batch).
  - `reviewInterviewAnswer` with `answerLang: 'en'` & `locale: 'vi'`.
- **Frontend component tests (`web/src/components/InterviewPracticeMode.test.ts` + new tests):**
  - Language switcher in Practice Mode (VI/EN prompt, fallback display, quick-translate updating card in-place, draft overwrite saving only to active language).
  - Typecheck (`npm run typecheck`), lint (`npm run lint`), and full suite (`npm run test`).

---

## 7. Left to the Builder

- Exact CSS styling details for the segmented language pill, bilingual coverage badge, side-by-side column responsive rules, and translation preview card in `web/src/styles.css` (consistent with existing `.tabs`, `.ai-review-box`, `.question-card`, and dark/light theme variables).
- Adding a compact `translate` / `languages` icon path to `web/src/components/Icon.vue`.
- Exact Vietnamese and English copy keys in `web/src/i18n/vi.ts` and `web/src/i18n/en.ts`.
- Adding API client functions `aiInterviewTranslate` and `streamAiInterviewTopicTranslate` in `web/src/lib/api.ts` following the existing `streamAiWeeklyCoaching` SSE helper pattern.
