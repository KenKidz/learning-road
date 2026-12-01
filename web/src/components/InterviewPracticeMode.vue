<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type {
  AiInterviewReviewResponse,
  InterviewLang,
  InterviewQuestion,
  InterviewTopic,
} from '@shared/types';
import {
  getQuestionByLang,
  needsTranslationTo,
  oppositeInterviewLang,
} from '@shared/interview-lang';
import {
  getReviewIntervalDays,
  isQuestionDue,
  sortDueQuestions,
} from '@shared/spaced-repetition';
import { currentLocale } from '../i18n';
import { api, ApiError } from '../lib/api';
import { formatDateTime } from '../lib/format';
import { useToast } from '../composables/useToast';
import EmptyState from './EmptyState.vue';
import ProgressBar from './ProgressBar.vue';
import MarkdownView from './MarkdownView.vue';
import Icon from './Icon.vue';

type PracticeScope = 'due' | 'weak' | 'all';

interface PracticeCard {
  topic: InterviewTopic;
  question: InterviewQuestion;
}

const PRACTICE_LANG_KEY = 'lr_practice_lang';

function readInitialPracticeLang(): InterviewLang {
  try {
    const saved = window.localStorage.getItem(PRACTICE_LANG_KEY);
    if (saved === 'vi' || saved === 'en') return saved;
  } catch {
    // Ignore storage errors
  }
  return currentLocale() === 'en' ? 'en' : 'vi';
}

const props = defineProps<{
  topics: InterviewTopic[];
}>();

const emit = defineEmits<{
  updated: [];
}>();

const { t } = useI18n();
const toast = useToast();

const scope = ref<PracticeScope>('due');
const selectedTopicId = ref<string>('all');
const practiceLang = ref<InterviewLang>(readInitialPracticeLang());
const queue = ref<PracticeCard[]>([]);
const cursor = ref(0);
const flipped = ref(false);
const showOtherLangAnswer = ref(false);
const draftAnswer = ref('');
const saveDraftOnRate = ref(false);
const saving = ref(false);
const aiReviewing = ref(false);
const aiTranslating = ref(false);
const aiReview = ref<AiInterviewReviewResponse | null>(null);
const reviewedRatings = ref<number[]>([]);
const roundDone = ref(false);

watch(practiceLang, (lang) => {
  showOtherLangAnswer.value = false;
  aiReview.value = null;
  try {
    window.localStorage.setItem(PRACTICE_LANG_KEY, lang);
  } catch {
    // Ignore storage errors
  }
});

const allCards = computed<PracticeCard[]>(() =>
  props.topics.flatMap((topic) =>
    topic.questions.map((question) => ({ topic, question })),
  ),
);

const dueTotalCount = computed(
  () => allCards.value.filter((item) => isQuestionDue(item.question)).length,
);

const weakTotalCount = computed(
  () =>
    allCards.value.filter(
      (item) => item.question.confidenceLevel === null || item.question.confidenceLevel <= 3,
    ).length,
);

function buildQueue() {
  const now = new Date();
  let pool = allCards.value;
  if (selectedTopicId.value !== 'all') {
    pool = pool.filter((item) => String(item.topic.id) === selectedTopicId.value);
  }
  if (scope.value === 'due') {
    pool = pool.filter((item) => isQuestionDue(item.question, now));
  } else if (scope.value === 'weak') {
    pool = pool.filter(
      (item) => item.question.confidenceLevel === null || item.question.confidenceLevel <= 3,
    );
  }
  const sortedQuestions = sortDueQuestions(
    pool.map((item) => item.question),
    now,
  );
  const byId = new Map(pool.map((item) => [item.question.id, item]));
  queue.value = sortedQuestions
    .map((q) => byId.get(q.id))
    .filter((item): item is PracticeCard => Boolean(item));
  cursor.value = 0;
  flipped.value = false;
  showOtherLangAnswer.value = false;
  draftAnswer.value = '';
  saveDraftOnRate.value = false;
  aiReview.value = null;
  reviewedRatings.value = [];
  roundDone.value = false;
}

watch([scope, selectedTopicId], buildQueue, { immediate: true });

watch(
  () => props.topics,
  () => {
    if (queue.value.length === 0 && !roundDone.value) {
      buildQueue();
    }
  },
);

const currentCard = computed<PracticeCard | null>(() =>
  !roundDone.value ? queue.value[cursor.value] ?? null : null,
);

const otherLang = computed<InterviewLang>(() => oppositeInterviewLang(practiceLang.value));

const currentQuestionInfo = computed(() => {
  if (!currentCard.value) return { text: '', isFallback: false, actualLang: practiceLang.value };
  return getQuestionByLang(currentCard.value.question, practiceLang.value);
});

const activeSavedAnswer = computed(() => {
  if (!currentCard.value) return '';
  return practiceLang.value === 'en'
    ? currentCard.value.question.answerEn
    : currentCard.value.question.answerVi;
});

const otherSavedAnswer = computed(() => {
  if (!currentCard.value) return '';
  return otherLang.value === 'en'
    ? currentCard.value.question.answerEn
    : currentCard.value.question.answerVi;
});

const canQuickTranslateCurrent = computed(() => {
  if (!currentCard.value) return false;
  return needsTranslationTo(currentCard.value.question, practiceLang.value);
});

const progressPercent = computed(() => {
  if (queue.value.length === 0) return 0;
  const doneCount = roundDone.value ? queue.value.length : cursor.value;
  return Math.round((doneCount / queue.value.length) * 100);
});

const avgRating = computed(() => {
  if (reviewedRatings.value.length === 0) return 0;
  const sum = reviewedRatings.value.reduce((acc, n) => acc + n, 0);
  return (sum / reviewedRatings.value.length).toFixed(1);
});

function flipCard() {
  if (!currentCard.value) return;
  flipped.value = !flipped.value;
}

async function quickTranslateCard() {
  if (!currentCard.value || aiTranslating.value) return;
  const targetLang = practiceLang.value;
  aiTranslating.value = true;
  try {
    const result = await api.aiInterviewTranslate({
      questionId: currentCard.value.question.id,
      targetLang,
      save: true,
      overwrite: false,
    });
    if (result.question) {
      Object.assign(currentCard.value.question, result.question);
      toast.success(t('ai.translateSavedToast', { lang: targetLang.toUpperCase() }));
      emit('updated');
    }
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : t('errors.unexpected'));
  } finally {
    aiTranslating.value = false;
  }
}

async function runAiReview() {
  if (!currentCard.value || aiReviewing.value) return;
  aiReviewing.value = true;
  try {
    const answerText = draftAnswer.value.trim() || activeSavedAnswer.value;
    aiReview.value = await api.aiInterviewReview({
      questionId: currentCard.value.question.id,
      answer: answerText,
      answerLang: practiceLang.value,
    });
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : t('errors.unexpected'));
  } finally {
    aiReviewing.value = false;
  }
}

async function applyAiImprovedAnswer() {
  if (!currentCard.value || !aiReview.value) return;
  try {
    const targetLang = aiReview.value.answerLang;
    const payload =
      targetLang === 'en'
        ? {
            answerEn: aiReview.value.improvedAnswer,
            confidenceLevel: aiReview.value.suggestedConfidence,
          }
        : {
            answerVi: aiReview.value.improvedAnswer,
            confidenceLevel: aiReview.value.suggestedConfidence,
          };
    const updated = await api.updateQuestion(currentCard.value.question.id, payload);
    Object.assign(currentCard.value.question, updated);
    toast.success(t('ai.interviewAppliedToast'));
    emit('updated');
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : t('errors.unexpected'));
  }
}

async function rateCard(level: number) {
  if (!currentCard.value || saving.value) return;
  saving.value = true;
  try {
    const payload: Record<string, unknown> = {
      confidenceLevel: level,
      lastReviewedAt: new Date().toISOString(),
    };
    if (saveDraftOnRate.value && draftAnswer.value.trim()) {
      if (practiceLang.value === 'en') {
        payload.answerEn = draftAnswer.value.trim();
      } else {
        payload.answerVi = draftAnswer.value.trim();
      }
    }
    const updated = await api.updateQuestion(currentCard.value.question.id, payload);
    Object.assign(currentCard.value.question, updated);
    reviewedRatings.value.push(level);
    emit('updated');

    if (cursor.value + 1 < queue.value.length) {
      cursor.value += 1;
      flipped.value = false;
      showOtherLangAnswer.value = false;
      draftAnswer.value = '';
      saveDraftOnRate.value = false;
      aiReview.value = null;
    } else {
      roundDone.value = true;
    }
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : t('errors.unexpected'));
  } finally {
    saving.value = false;
  }
}

function handleKeydown(event: KeyboardEvent) {
  const tag = (event.target as HTMLElement | null)?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (!currentCard.value) return;

  if (event.code === 'Space') {
    event.preventDefault();
    flipCard();
  } else if (flipped.value && ['1', '2', '3', '4', '5'].includes(event.key)) {
    event.preventDefault();
    void rateCard(Number(event.key));
  }
}

onMounted(() => window.addEventListener('keydown', handleKeydown));
onBeforeUnmount(() => window.removeEventListener('keydown', handleKeydown));
</script>

<template>
  <div class="stack">
    <div class="card compact">
      <div class="row-between wrap" style="gap: 10px">
        <div class="tabs tabs-full">
          <button
            type="button"
            class="tab"
            :class="{ active: scope === 'due' }"
            @click="scope = 'due'"
          >
            {{ $t('practice.scopeDue') }}
            <span class="badge badge-info tabular" style="margin-left: 4px">{{ dueTotalCount }}</span>
          </button>
          <button
            type="button"
            class="tab"
            :class="{ active: scope === 'weak' }"
            @click="scope = 'weak'"
          >
            {{ $t('practice.scopeWeak') }} ({{ weakTotalCount }})
          </button>
          <button
            type="button"
            class="tab"
            :class="{ active: scope === 'all' }"
            @click="scope = 'all'"
          >
            {{ $t('common.all') }} ({{ allCards.length }})
          </button>
        </div>

        <div class="filter-controls" style="gap: 8px">
          <div class="lang-segmented" role="group" :aria-label="$t('practice.langAria')">
            <button
              type="button"
              class="lang-seg-btn"
              :class="{ active: practiceLang === 'vi' }"
              :aria-pressed="practiceLang === 'vi'"
              @click="practiceLang = 'vi'"
            >
              {{ $t('interview.langVi') }}
            </button>
            <button
              type="button"
              class="lang-seg-btn"
              :class="{ active: practiceLang === 'en' }"
              :aria-pressed="practiceLang === 'en'"
              @click="practiceLang = 'en'"
            >
              {{ $t('interview.langEn') }}
            </button>
          </div>
          <select
            v-model="selectedTopicId"
            class="select input-sm filter-select"
            :aria-label="$t('practice.filterTopic')"
          >
            <option value="all">{{ $t('practice.allTopics') }}</option>
            <option v-for="topic in topics" :key="topic.id" :value="String(topic.id)">
              {{ topic.name }} ({{ topic.questions.length }})
            </option>
          </select>
          <button type="button" class="btn btn-sm" @click="buildQueue">
            <Icon name="refresh" :size="14" /> {{ $t('practice.restart') }}
          </button>
        </div>
      </div>
    </div>

    <div v-if="allCards.length === 0" class="card">
      <EmptyState
        :title="$t('interview.noQuestionsTitle')"
        :text="$t('interview.noQuestionsText')"
        icon="interview"
      />
    </div>

    <div v-else-if="queue.length === 0" class="card">
      <EmptyState
        :title="$t('practice.emptyDueTitle')"
        :text="$t('practice.emptyDueText')"
        icon="check-circle"
      >
        <button
          v-if="scope !== 'all'"
          type="button"
          class="btn btn-primary btn-sm"
          @click="scope = 'all'"
        >
          {{ $t('practice.practiceAll') }}
        </button>
      </EmptyState>
    </div>

    <div v-else-if="roundDone" class="card">
      <EmptyState
        :title="$t('practice.completeTitle')"
        :text="$t('practice.completeText', { count: reviewedRatings.length, avg: avgRating })"
        icon="check-circle"
      >
        <button type="button" class="btn btn-primary btn-sm" @click="buildQueue">
          {{ $t('practice.anotherRound') }}
        </button>
      </EmptyState>
    </div>

    <article v-else-if="currentCard" class="card flashcard">
      <div class="row-between wrap" style="gap: 8px">
        <div class="row wrap" style="gap: 6px">
          <span class="badge badge-info">{{ currentCard.topic.category }}</span>
          <span class="badge badge-outline">{{ currentCard.topic.name }}</span>
          <span class="badge badge-neutral">{{ practiceLang.toUpperCase() }}</span>
          <span class="badge badge-neutral tabular">
            {{
              currentCard.question.confidenceLevel
                ? $t('interview.confidenceValue', { level: currentCard.question.confidenceLevel })
                : $t('interview.notRated')
            }}
          </span>
        </div>
        <span class="muted tabular">
          {{ $t('practice.cardCounter', { current: cursor + 1, total: queue.length }) }}
        </span>
      </div>

      <div class="mt-12">
        <ProgressBar :value="progressPercent" size="sm" tone="accent" />
      </div>

      <h2 class="flashcard-question mt-16">{{ currentQuestionInfo.text }}</h2>

      <div v-if="currentQuestionInfo.isFallback" class="practice-lang-notice mt-12">
        <span class="muted">
          {{
            $t('practice.missingQuestionNotice', {
              target: practiceLang.toUpperCase(),
              fallback: currentQuestionInfo.actualLang.toUpperCase(),
            })
          }}
        </span>
        <button
          v-if="canQuickTranslateCurrent"
          type="button"
          class="btn btn-sm"
          :disabled="aiTranslating"
          @click="quickTranslateCard"
        >
          <span v-if="aiTranslating" class="spinner" />
          <Icon v-else name="languages" :size="14" />
          {{
            aiTranslating
              ? $t('ai.translating')
              : $t('practice.quickTranslateTo', { lang: practiceLang.toUpperCase() })
          }}
        </button>
      </div>

      <p class="card-hint mt-8 tabular">
        {{ $t('interview.questionReviewed', { date: formatDateTime(currentCard.question.lastReviewedAt) }) }}
      </p>

      <div class="field mt-16">
        <label class="field-label" for="practice-draft">
          {{ $t('practice.draftLabel') }} ({{ practiceLang.toUpperCase() }})
        </label>
        <textarea
          id="practice-draft"
          v-model="draftAnswer"
          class="textarea"
          :placeholder="$t('practice.draftPlaceholder')"
        />
      </div>

      <div class="row wrap mt-16" style="gap: 8px">
        <button type="button" class="btn btn-primary" @click="flipCard">
          <Icon name="flip" :size="15" />
          {{ flipped ? $t('practice.hideAnswer') : $t('practice.showAnswer') }}
        </button>
        <button
          type="button"
          class="btn"
          :disabled="aiReviewing"
          @click="runAiReview"
        >
          <span v-if="aiReviewing" class="spinner" />
          <Icon v-else name="sparkles" :size="15" />
          {{
            aiReviewing
              ? $t('ai.interviewReviewing')
              : `${$t('ai.interviewReviewBtn')} (${practiceLang.toUpperCase()})`
          }}
        </button>
        <span class="kbd kbd-desktop-only" style="margin-left: auto">{{ $t('practice.shortcutHint') }}</span>
      </div>

      <div v-if="flipped" class="feature-card mt-16">
        <div class="row-between wrap" style="gap: 8px">
          <div class="field-label">
            {{ $t('practice.savedAnswerTitle') }} ({{ practiceLang.toUpperCase() }})
          </div>
          <button
            v-if="otherSavedAnswer.trim()"
            type="button"
            class="link-btn"
            @click="showOtherLangAnswer = !showOtherLangAnswer"
          >
            {{
              showOtherLangAnswer
                ? $t('practice.hideOtherAnswer', { lang: otherLang.toUpperCase() })
                : $t('practice.showOtherAnswer', { lang: otherLang.toUpperCase() })
            }}
          </button>
        </div>

        <div v-if="activeSavedAnswer.trim()" class="mt-8">
          <MarkdownView :content="activeSavedAnswer" />
        </div>
        <div v-else class="practice-lang-notice mt-8">
          <span class="muted">
            {{ $t('practice.missingAnswerNotice', { target: practiceLang.toUpperCase() }) }}
          </span>
          <button
            v-if="canQuickTranslateCurrent"
            type="button"
            class="btn btn-sm"
            :disabled="aiTranslating"
            @click="quickTranslateCard"
          >
            <span v-if="aiTranslating" class="spinner" />
            <Icon v-else name="languages" :size="14" />
            {{
              aiTranslating
                ? $t('ai.translating')
                : $t('practice.quickTranslateTo', { lang: practiceLang.toUpperCase() })
            }}
          </button>
        </div>

        <div v-if="showOtherLangAnswer && otherSavedAnswer.trim()" class="practice-alt-answer">
          <div class="field-label">{{ otherLang.toUpperCase() }}</div>
          <div class="mt-4">
            <MarkdownView :content="otherSavedAnswer" />
          </div>
        </div>

        <label v-if="draftAnswer.trim()" class="check-item mt-12" style="border: 0; padding: 4px 0">
          <input v-model="saveDraftOnRate" type="checkbox" />
          <span class="check-label">
            {{ $t('practice.overwriteWithDraftLang', { lang: practiceLang.toUpperCase() }) }}
          </span>
        </label>
      </div>

      <div v-if="aiReview" class="ai-review-box mt-16">
        <div class="row-between wrap" style="gap: 8px">
          <strong>
            {{ $t('ai.interviewResultTitleLang', { lang: aiReview.answerLang.toUpperCase() }) }}
          </strong>
          <span class="badge badge-info tabular">
            {{ $t('ai.interviewSuggestedConfidence', { level: aiReview.suggestedConfidence }) }}
          </span>
        </div>
        <p class="mt-8">{{ aiReview.summary }}</p>
        <div v-if="aiReview.missingPoints.length > 0" class="ai-callout missing mt-12">
          <div class="field-label">{{ $t('ai.interviewMissing') }}</div>
          <ul class="stack-sm mt-8">
            <li v-for="(point, idx) in aiReview.missingPoints" :key="idx" class="text-soft">
              • {{ point }}
            </li>
          </ul>
        </div>
        <div class="mt-12">
          <div class="row-between wrap" style="gap: 8px">
            <span class="field-label">
              {{ $t('ai.interviewImprovedAnswer') }} ({{ aiReview.answerLang.toUpperCase() }})
            </span>
            <button type="button" class="btn btn-sm" @click="applyAiImprovedAnswer">
              {{ $t('ai.interviewApplyAnswer') }}
            </button>
          </div>
          <div class="mt-8">
            <MarkdownView :content="aiReview.improvedAnswer" />
          </div>
        </div>
      </div>

      <div v-if="flipped" class="divider" />

      <div v-if="flipped" class="stack-sm">
        <div class="field-label">{{ $t('practice.ratePrompt') }}</div>
        <div class="practice-rating-grid">
          <button
            v-for="level in [1, 2, 3, 4, 5]"
            :key="level"
            type="button"
            class="btn btn-sm"
            :disabled="saving"
            @click="rateCard(level)"
          >
            <strong class="tabular">{{ level }}</strong>
            <span class="muted tabular">({{ getReviewIntervalDays(level) }}d)</span>
          </button>
        </div>
      </div>
    </article>
  </div>
</template>
