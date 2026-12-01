<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute } from 'vue-router';
import type {
  AiInterviewReviewResponse,
  AiInterviewTranslateResponse,
  InterviewChecklistItem,
  InterviewLang,
  InterviewQuestion,
  InterviewStatus,
  InterviewTopic,
} from '@shared/types';
import { INTERVIEW_STATUSES } from '@shared/types';
import {
  getAnswerByLang,
  getQuestionByLang,
  hasCompleteLangVersion,
  needsTranslationTo,
  oppositeInterviewLang,
} from '@shared/interview-lang';
import { isQuestionDue } from '@shared/spaced-repetition';
import { currentLocale } from '../i18n';
import { api, ApiError, streamAiInterviewTopicTranslate } from '../lib/api';
import { formatDate, formatDateTime } from '../lib/format';
import { interviewStatusLabels } from '../lib/labels';
import { stripMarkdownPreview } from '../lib/markdown';
import { useToast } from '../composables/useToast';
import { confirmAction } from '../composables/useConfirm';
import { useUnsavedGuard } from '../composables/useUnsavedGuard';
import PageHeader from '../components/PageHeader.vue';
import StatCard from '../components/StatCard.vue';
import EmptyState from '../components/EmptyState.vue';
import BaseModal from '../components/BaseModal.vue';
import ProgressBar from '../components/ProgressBar.vue';
import InterviewPracticeMode from '../components/InterviewPracticeMode.vue';
import MarkdownView from '../components/MarkdownView.vue';
import Icon from '../components/Icon.vue';

type CardLangMode = 'vi' | 'en' | 'both';

interface QuestionSnapshot {
  questionVi: string;
  questionEn: string;
  answerVi: string;
  answerEn: string;
  confidenceLevel: number | null;
}

const LANG_MODE_STORAGE_KEY = 'lr_interview_lang_mode';

function readInitialLangMode(): CardLangMode {
  try {
    const saved = window.localStorage.getItem(LANG_MODE_STORAGE_KEY);
    if (saved === 'vi' || saved === 'en' || saved === 'both') return saved;
  } catch {
    // Ignore storage errors
  }
  return currentLocale() === 'en' ? 'en' : 'vi';
}

const route = useRoute();
const toast = useToast();
const { t } = useI18n();

const topics = ref<InterviewTopic[]>([]);
const checklist = ref<InterviewChecklistItem[]>([]);
const loading = ref(true);
const hasLoaded = ref(false);
const refreshing = ref(false);
const error = ref('');
const busy = ref(false);
const formError = ref('');
const tab = ref<'topics' | 'practice' | 'checklist'>('topics');
const showTopicModal = ref(false);
const editingTopic = ref<InterviewTopic | null>(null);
const newQuestion = reactive<Record<number, string>>({});
const addingQuestionTopicId = ref<number | null>(null);
const savingQuestionIds = reactive<Record<number, boolean>>({});
const aiReviews = reactive<Record<number, AiInterviewReviewResponse>>({});
const aiReviewingId = ref<number | null>(null);
const aiTranslatingId = ref<number | null>(null);
const aiTranslatingTarget = ref<InterviewLang | null>(null);
const aiTranslatePreviews = reactive<Record<number, AiInterviewTranslateResponse>>({});
const globalLangMode = ref<CardLangMode>(readInitialLangMode());
const perCardLangMode = reactive<Record<number, CardLangMode>>({});
const perCardReviewLang = reactive<Record<number, InterviewLang>>({});
const topicBatch = ref<{
  topicId: number;
  targetLang: InterviewLang;
  current: number;
  total: number;
} | null>(null);
let topicBatchAbort: AbortController | null = null;

const checklistForm = reactive({ title: '', category: 'General' });
const topicForm = reactive({
  name: '',
  category: 'Frontend',
  status: 'not_reviewed' as InterviewStatus,
  notes: '',
});

const topicSearch = ref('');
const categoryFilter = ref('all');
const statusFilter = ref<'all' | InterviewStatus>('all');
const expandedTopicIds = ref<Set<number>>(new Set());
const expandedNoteTopicIds = ref<Set<number>>(new Set());
const collapsedQuestionIds = ref<Set<number>>(new Set());
const editingQuestionIds = ref<Set<number>>(new Set());
const savedQuestionSnapshots = reactive<Record<number, QuestionSnapshot>>({});

watch(globalLangMode, (mode) => {
  try {
    window.localStorage.setItem(LANG_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors
  }
});

function setGlobalLangMode(mode: CardLangMode) {
  globalLangMode.value = mode;
  for (const key of Object.keys(perCardLangMode)) {
    delete perCardLangMode[Number(key)];
  }
}

function getCardMode(question: InterviewQuestion): CardLangMode {
  return perCardLangMode[question.id] ?? globalLangMode.value;
}

function setCardMode(questionId: number, mode: CardLangMode) {
  perCardLangMode[questionId] = mode;
}

function getDisplayLang(question: InterviewQuestion): InterviewLang {
  const mode = getCardMode(question);
  return mode === 'en' ? 'en' : 'vi';
}

function getActiveReviewLang(question: InterviewQuestion): InterviewLang {
  const mode = getCardMode(question);
  if (mode === 'vi' || mode === 'en') return mode;
  return perCardReviewLang[question.id] ?? (question.answerEn.trim() ? 'en' : 'vi');
}

function setCardReviewLang(questionId: number, lang: InterviewLang) {
  perCardReviewLang[questionId] = lang;
}

const categories = computed(() => {
  const counts = new Map<string, number>();
  for (const topic of topics.value) {
    counts.set(topic.category, (counts.get(topic.category) ?? 0) + 1);
  }
  return Array.from(counts.entries()).map(([name, count]) => ({ name, count }));
});

const filteredTopics = computed(() => {
  const query = topicSearch.value.trim().toLowerCase();
  return topics.value.filter((topic) => {
    if (categoryFilter.value !== 'all' && topic.category !== categoryFilter.value) return false;
    if (statusFilter.value !== 'all' && topic.status !== statusFilter.value) return false;
    if (query) {
      const qMatch = topic.questions.some(
        (q) =>
          q.questionVi.toLowerCase().includes(query) ||
          q.questionEn.toLowerCase().includes(query) ||
          q.answerVi.toLowerCase().includes(query) ||
          q.answerEn.toLowerCase().includes(query),
      );
      const haystack = `${topic.name} ${topic.category} ${topic.notes}`.toLowerCase();
      if (!haystack.includes(query) && !qMatch) return false;
    }
    return true;
  });
});

const groupedChecklist = computed(() => {
  const groups = new Map<string, InterviewChecklistItem[]>();
  for (const item of checklist.value) {
    const key = item.category || 'General';
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }
  return Array.from(groups.entries()).map(([category, items]) => ({
    category,
    items,
    done: items.filter((item) => item.isCompleted).length,
  }));
});

const questionCount = computed(() =>
  topics.value.reduce((total, topic) => total + topic.questions.length, 0),
);
const masteredCount = computed(
  () => topics.value.filter((topic) => topic.status === 'mastered').length,
);
const reviewingCount = computed(
  () => topics.value.filter((topic) => topic.status === 'reviewing').length,
);
const checklistDone = computed(() => checklist.value.filter((item) => item.isCompleted).length);
const dueQuestionCount = computed(() =>
  topics.value.reduce(
    (total, topic) => total + topic.questions.filter((q) => isQuestionDue(q)).length,
    0,
  ),
);
const checklistProgress = computed(() =>
  checklist.value.length ? Math.round((checklistDone.value / checklist.value.length) * 100) : 0,
);

const topicBatchPercent = computed(() => {
  if (!topicBatch.value || topicBatch.value.total === 0) return 0;
  return Math.round((topicBatch.value.current / topicBatch.value.total) * 100);
});

function topicCoverage(topic: InterviewTopic) {
  const total = topic.questions.length;
  let viDone = 0;
  let enDone = 0;
  let missingVi = 0;
  let missingEn = 0;
  for (const q of topic.questions) {
    if (hasCompleteLangVersion(q, 'vi')) viDone += 1;
    if (hasCompleteLangVersion(q, 'en')) enDone += 1;
    if (needsTranslationTo(q, 'vi')) missingVi += 1;
    if (needsTranslationTo(q, 'en')) missingEn += 1;
  }
  return { total, viDone, enDone, missingVi, missingEn };
}

function makeSnapshot(q: InterviewQuestion): QuestionSnapshot {
  return {
    questionVi: q.questionVi,
    questionEn: q.questionEn,
    answerVi: q.answerVi,
    answerEn: q.answerEn,
    confidenceLevel: q.confidenceLevel ?? null,
  };
}

function syncSnapshots(list: InterviewTopic[]) {
  for (const topic of list) {
    for (const q of topic.questions) {
      savedQuestionSnapshots[q.id] = makeSnapshot(q);
    }
  }
}

function isQuestionDirty(question: InterviewQuestion): boolean {
  const snap = savedQuestionSnapshots[question.id];
  if (!snap) return false;
  return (
    snap.questionVi !== question.questionVi ||
    snap.questionEn !== question.questionEn ||
    snap.answerVi !== question.answerVi ||
    snap.answerEn !== question.answerEn ||
    (snap.confidenceLevel ?? null) !== (question.confidenceLevel ?? null)
  );
}

const hasDirtyQuestions = computed(() =>
  topics.value.some((topic) => topic.questions.some((q) => isQuestionDirty(q))),
);

useUnsavedGuard(hasDirtyQuestions);

function isTopicExpanded(topicId: number): boolean {
  return expandedTopicIds.value.has(topicId);
}

function toggleTopic(topicId: number) {
  const next = new Set(expandedTopicIds.value);
  if (next.has(topicId)) next.delete(topicId);
  else next.add(topicId);
  expandedTopicIds.value = next;
}

function expandAllTopics() {
  expandedTopicIds.value = new Set(filteredTopics.value.map((item) => item.id));
}

function collapseAllTopics() {
  expandedTopicIds.value = new Set();
}

function isNoteExpanded(topicId: number): boolean {
  return expandedNoteTopicIds.value.has(topicId);
}

function toggleNoteExpand(topicId: number) {
  const next = new Set(expandedNoteTopicIds.value);
  if (next.has(topicId)) next.delete(topicId);
  else next.add(topicId);
  expandedNoteTopicIds.value = next;
}

function isLongNote(notes: string): boolean {
  return notes.split('\n').length > 2 || notes.length > 210;
}

function isQuestionCollapsed(questionId: number): boolean {
  return collapsedQuestionIds.value.has(questionId);
}

function toggleQuestionCollapse(questionId: number) {
  const next = new Set(collapsedQuestionIds.value);
  if (next.has(questionId)) next.delete(questionId);
  else next.add(questionId);
  collapsedQuestionIds.value = next;
}

function isQuestionEditing(questionId: number): boolean {
  return editingQuestionIds.value.has(questionId);
}

async function startEditingQuestion(question: InterviewQuestion, focusLang?: InterviewLang) {
  const next = new Set(editingQuestionIds.value);
  next.add(question.id);
  editingQuestionIds.value = next;
  await nextTick();
  await resizeQuestionTextareas(question.id);
  const lang = focusLang ?? (getCardMode(question) === 'en' ? 'en' : 'vi');
  const el = document.getElementById(`answer-${question.id}-${lang}`) as HTMLTextAreaElement | null;
  if (el) {
    el.focus({ preventScroll: true });
  }
}

function stopEditingQuestion(questionId: number) {
  if (!editingQuestionIds.value.has(questionId)) return;
  const next = new Set(editingQuestionIds.value);
  next.delete(questionId);
  editingQuestionIds.value = next;
}

function toggleQuestionEdit(question: InterviewQuestion) {
  if (isQuestionEditing(question.id)) {
    stopEditingQuestion(question.id);
  } else {
    void startEditingQuestion(question);
  }
}

function cancelEditingQuestion(question: InterviewQuestion) {
  const snap = savedQuestionSnapshots[question.id];
  if (snap) {
    question.questionVi = snap.questionVi;
    question.questionEn = snap.questionEn;
    question.answerVi = snap.answerVi;
    question.answerEn = snap.answerEn;
    question.confidenceLevel = snap.confidenceLevel;
  }
  stopEditingQuestion(question.id);
}

async function insertMarkdownSnippet(
  question: InterviewQuestion,
  lang: InterviewLang,
  before: string,
  after = '',
  placeholder = '',
) {
  const field = lang === 'en' ? 'answerEn' : 'answerVi';
  const current = question[field];
  const el = document.getElementById(`answer-${question.id}-${lang}`) as HTMLTextAreaElement | null;

  if (!el) {
    question[field] = `${current}${before}${placeholder}${after}`;
    return;
  }

  const start = el.selectionStart ?? current.length;
  const end = el.selectionEnd ?? start;
  const selected = current.slice(start, end) || placeholder;
  question[field] = current.slice(0, start) + before + selected + after + current.slice(end);

  await nextTick();
  el.focus();
  const selStart = start + before.length;
  const selEnd = selStart + selected.length;
  el.setSelectionRange(selStart, selEnd);
  resizeTextarea(el);
}

async function onAnswerKeydown(
  event: KeyboardEvent,
  question: InterviewQuestion,
  lang: InterviewLang,
) {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault();
    void saveQuestion(question);
    return;
  }
  if (event.key === 'Escape' && !isQuestionDirty(question)) {
    event.preventDefault();
    stopEditingQuestion(question.id);
    return;
  }
  if (event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
    event.preventDefault();
    const el = event.target as HTMLTextAreaElement | null;
    const field = lang === 'en' ? 'answerEn' : 'answerVi';
    const current = question[field];
    if (!el) return;
    const start = el.selectionStart ?? current.length;
    const end = el.selectionEnd ?? start;
    question[field] = `${current.slice(0, start)}  ${current.slice(end)}`;
    await nextTick();
    el.setSelectionRange(start + 2, start + 2);
    resizeTextarea(el);
  }
}

function ratedQuestionCount(topic: InterviewTopic): number {
  return topic.questions.filter((q) => q.confidenceLevel !== null && q.confidenceLevel > 0).length;
}

function resizeTextarea(el: HTMLTextAreaElement) {
  const scrollY = window.scrollY;
  el.style.height = 'auto';
  const nextHeight = Math.min(Math.max(el.scrollHeight + 2, 104), 360);
  el.style.height = `${nextHeight}px`;
  if (window.scrollY !== scrollY) {
    window.scrollTo({ top: scrollY });
  }
}

const vAutosize = {
  mounted(el: HTMLTextAreaElement) {
    resizeTextarea(el);
  },
  updated(el: HTMLTextAreaElement) {
    if (document.activeElement !== el) {
      resizeTextarea(el);
    }
  },
};

function onTextareaInput(event: Event) {
  const el = event.target as HTMLTextAreaElement | null;
  if (el) resizeTextarea(el);
}

function answerStats(answer: string): string {
  const trimmed = answer.trim();
  if (!trimmed) return '';
  const words = trimmed.split(/\s+/).filter(Boolean).length;
  if (words >= 20) {
    const seconds = Math.max(5, Math.round(words / 2.15));
    return t('interview.wordSpeakStats', { words, seconds });
  }
  return t('interview.wordCountOnly', { words });
}

function confidenceBadgeClass(level: number | null): string {
  if (!level) return 'badge-neutral';
  if (level >= 4) return 'badge-success';
  if (level === 3) return 'badge-info';
  return 'badge-warning';
}

function confidencePillClass(level: number): string {
  if (level >= 4) return 'level-high';
  if (level === 3) return 'level-mid';
  return 'level-low';
}

function headerTitleInfo(question: InterviewQuestion) {
  const displayLang = getDisplayLang(question);
  const primary = getQuestionByLang(question, displayLang);
  const otherLang = oppositeInterviewLang(displayLang);
  const otherText = otherLang === 'vi' ? question.questionVi.trim() : question.questionEn.trim();
  const showAltSubtitle =
    getCardMode(question) !== 'both' && !primary.isFallback && otherText.length > 0;
  return {
    text: primary.text,
    isFallback: primary.isFallback,
    actualLang: primary.actualLang.toUpperCase(),
    altLang: otherLang.toUpperCase(),
    altText: showAltSubtitle ? otherText : '',
  };
}

function collapsedPreviewText(question: InterviewQuestion): string {
  const displayLang = getDisplayLang(question);
  const info = getAnswerByLang(question, displayLang);
  if (!info.text.trim()) return t('interview.noAnswerYet');
  return stripMarkdownPreview(info.text) || t('interview.noAnswerYet');
}

function getSingleTranslateAction(question: InterviewQuestion): {
  targetLang: InterviewLang;
  label: string;
  canTranslate: boolean;
} {
  const mode = getCardMode(question);
  const activeLang: InterviewLang = mode === 'en' ? 'en' : 'vi';
  const otherLang = oppositeInterviewLang(activeLang);

  if (needsTranslationTo(question, activeLang)) {
    return {
      targetLang: activeLang,
      label: activeLang === 'en' ? t('ai.translateFromVi') : t('ai.translateFromEn'),
      canTranslate: true,
    };
  }

  const activeHasSource =
    activeLang === 'vi'
      ? Boolean(question.questionVi.trim() || question.answerVi.trim())
      : Boolean(question.questionEn.trim() || question.answerEn.trim());

  if (needsTranslationTo(question, otherLang)) {
    return {
      targetLang: otherLang,
      label: otherLang === 'en' ? t('ai.translateToEn') : t('ai.translateToVi'),
      canTranslate: activeHasSource,
    };
  }

  return {
    targetLang: otherLang,
    label: otherLang === 'en' ? t('ai.retranslateToEn') : t('ai.retranslateToVi'),
    canTranslate: activeHasSource,
  };
}

function canTranslateSide(question: InterviewQuestion, targetLang: InterviewLang): boolean {
  const sourceLang = oppositeInterviewLang(targetLang);
  return sourceLang === 'vi'
    ? Boolean(question.questionVi.trim() || question.answerVi.trim())
    : Boolean(question.questionEn.trim() || question.answerEn.trim());
}

function sideTranslateLabel(question: InterviewQuestion, targetLang: InterviewLang): string {
  if (needsTranslationTo(question, targetLang)) {
    return targetLang === 'en' ? t('ai.translateFromVi') : t('ai.translateFromEn');
  }
  return targetLang === 'en' ? t('ai.retranslateToEn') : t('ai.retranslateToVi');
}

function applySavedTargetLangToLocal(
  question: InterviewQuestion,
  updated: InterviewQuestion,
  targetLang: InterviewLang,
) {
  if (targetLang === 'vi') {
    question.questionVi = updated.questionVi;
    question.answerVi = updated.answerVi;
  } else {
    question.questionEn = updated.questionEn;
    question.answerEn = updated.answerEn;
  }
  question.question = updated.question;
  question.answer = updated.answer;
  question.updatedAt = updated.updatedAt;

  const snap = savedQuestionSnapshots[question.id] ?? makeSnapshot(updated);
  savedQuestionSnapshots[question.id] = {
    ...snap,
    ...(targetLang === 'vi'
      ? { questionVi: updated.questionVi, answerVi: updated.answerVi }
      : { questionEn: updated.questionEn, answerEn: updated.answerEn }),
  };
}

async function resizeQuestionTextareas(questionId: number) {
  await nextTick();
  for (const suffix of ['vi', 'en']) {
    const el = document.getElementById(`answer-${questionId}-${suffix}`) as HTMLTextAreaElement | null;
    if (el) resizeTextarea(el);
  }
}

async function load(initExpand = false) {
  if (!hasLoaded.value) {
    loading.value = true;
  } else {
    refreshing.value = true;
  }
  error.value = '';
  try {
    const response = await api.interview();
    topics.value = response.topics;
    checklist.value = response.checklist;
    syncSnapshots(response.topics);
    if (initExpand) {
      const reviewing = response.topics.filter((topic) => topic.status === 'reviewing');
      if (reviewing.length > 0) {
        expandedTopicIds.value = new Set(reviewing.map((item) => item.id));
      } else if (response.topics[0]) {
        expandedTopicIds.value = new Set([response.topics[0].id]);
      }
    }
    hasLoaded.value = true;
  } catch (err) {
    const message = err instanceof ApiError ? err.message : t('errors.interviewLoad');
    if (!hasLoaded.value) {
      error.value = message;
    } else {
      toast.error(message);
    }
  } finally {
    loading.value = false;
    refreshing.value = false;
  }
}

function openTopicCreate() {
  editingTopic.value = null;
  topicForm.name = '';
  topicForm.category = categoryFilter.value !== 'all' ? categoryFilter.value : 'Frontend';
  topicForm.status = 'not_reviewed';
  topicForm.notes = '';
  formError.value = '';
  showTopicModal.value = true;
}

function openTopicEdit(topic: InterviewTopic) {
  editingTopic.value = topic;
  topicForm.name = topic.name;
  topicForm.category = topic.category;
  topicForm.status = topic.status;
  topicForm.notes = topic.notes;
  formError.value = '';
  showTopicModal.value = true;
}

async function saveTopic() {
  if (!topicForm.name.trim() || !topicForm.category.trim()) {
    formError.value = t('interview.nameRequired');
    return;
  }
  busy.value = true;
  formError.value = '';
  try {
    const payload = {
      name: topicForm.name.trim(),
      category: topicForm.category.trim(),
      status: topicForm.status,
      notes: topicForm.notes.trim(),
    };
    if (editingTopic.value) {
      const updated = await api.updateInterviewTopic(editingTopic.value.id, payload);
      const target = topics.value.find((item) => item.id === updated.id);
      if (target) {
        target.name = updated.name;
        target.category = updated.category;
        target.status = updated.status;
        target.notes = updated.notes;
        target.lastReviewedAt = updated.lastReviewedAt;
        target.updatedAt = updated.updatedAt;
      }
      toast.success(t('interview.topicSaved'));
    } else {
      const created = await api.createInterviewTopic(payload);
      topics.value = [...topics.value, created];
      expandedTopicIds.value = new Set([...expandedTopicIds.value, created.id]);
      toast.success(t('interview.topicCreated'));
      await nextTick();
      document.getElementById(`interview-topic-${created.id}`)?.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest',
      });
    }
    showTopicModal.value = false;
  } catch (err) {
    formError.value = err instanceof ApiError ? err.message : t('errors.unexpected');
  } finally {
    busy.value = false;
  }
}

async function removeTopic(topic: InterviewTopic) {
  const confirmed = await confirmAction({
    title: t('interview.deleteTopicTitle'),
    message: t('interview.deleteTopicText', { name: topic.name }),
    confirmLabel: t('jobs.delete'),
    danger: true,
  });
  if (!confirmed) return;
  try {
    await api.deleteInterviewTopic(topic.id);
    for (const q of topic.questions) {
      delete savedQuestionSnapshots[q.id];
      delete aiReviews[q.id];
      delete aiTranslatePreviews[q.id];
      delete perCardLangMode[q.id];
      delete perCardReviewLang[q.id];
      stopEditingQuestion(q.id);
    }
    topics.value = topics.value.filter((item) => item.id !== topic.id);
    toast.success(t('interview.topicDeleted'));
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : t('errors.unexpected'));
  }
}

async function changeTopicStatus(topic: InterviewTopic, event: Event) {
  const status = (event.target as HTMLSelectElement).value as InterviewStatus;
  if (status === topic.status) return;
  try {
    const updated = await api.updateInterviewTopic(topic.id, { status });
    topic.status = updated.status;
    topic.lastReviewedAt = updated.lastReviewedAt;
    topic.updatedAt = updated.updatedAt;
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : t('errors.unexpected'));
  }
}

async function markReviewed(topic: InterviewTopic) {
  try {
    const updated = await api.updateInterviewTopic(topic.id, {
      lastReviewedAt: new Date().toISOString(),
    });
    topic.lastReviewedAt = updated.lastReviewedAt;
    topic.updatedAt = updated.updatedAt;
    toast.success(t('interview.reviewedDateSaved', { name: topic.name }));
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : t('errors.unexpected'));
  }
}

function setConfidence(question: InterviewQuestion, level: number) {
  question.confidenceLevel = question.confidenceLevel === level ? null : level;
}

async function saveQuestion(question: InterviewQuestion) {
  if (savingQuestionIds[question.id]) return;
  if (!question.questionVi.trim() && !question.questionEn.trim()) {
    toast.error(t('interview.questionRequired'));
    return;
  }
  savingQuestionIds[question.id] = true;
  try {
    const confidence =
      question.confidenceLevel === null || question.confidenceLevel === undefined
        ? null
        : Number(question.confidenceLevel);
    const updated = await api.updateQuestion(question.id, {
      questionVi: question.questionVi,
      questionEn: question.questionEn,
      answerVi: question.answerVi,
      answerEn: question.answerEn,
      confidenceLevel: confidence,
    });
    question.question = updated.question;
    question.answer = updated.answer;
    question.questionVi = updated.questionVi;
    question.questionEn = updated.questionEn;
    question.answerVi = updated.answerVi;
    question.answerEn = updated.answerEn;
    question.confidenceLevel = updated.confidenceLevel;
    question.lastReviewedAt = updated.lastReviewedAt;
    question.updatedAt = updated.updatedAt;
    savedQuestionSnapshots[question.id] = makeSnapshot(updated);
    stopEditingQuestion(question.id);
    toast.success(t('interview.answerSaved'));
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : t('errors.unexpected'));
  } finally {
    savingQuestionIds[question.id] = false;
  }
}

async function markQuestionReviewed(question: InterviewQuestion) {
  try {
    const updated = await api.updateQuestion(question.id, {
      lastReviewedAt: new Date().toISOString(),
    });
    question.lastReviewedAt = updated.lastReviewedAt;
    question.updatedAt = updated.updatedAt;
    toast.success(t('interview.questionReviewedSaved'));
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : t('errors.unexpected'));
  }
}

async function addQuestion(topic: InterviewTopic) {
  const text = (newQuestion[topic.id] ?? '').trim();
  if (!text || addingQuestionTopicId.value === topic.id) return;
  addingQuestionTopicId.value = topic.id;
  try {
    const created = await api.createQuestion(topic.id, { question: text, answer: '' });
    topic.questions.push(created);
    savedQuestionSnapshots[created.id] = makeSnapshot(created);
    newQuestion[topic.id] = '';
    expandedTopicIds.value = new Set([...expandedTopicIds.value, topic.id]);

    const detectedLang: InterviewLang = created.questionVi.trim() ? 'vi' : 'en';
    if (getCardMode(created) !== 'both' && getCardMode(created) !== detectedLang) {
      setCardMode(created.id, detectedLang);
    }

    toast.success(t('interview.questionAdded'));
    await startEditingQuestion(created, detectedLang);
    const textarea = document.getElementById(
      `answer-${created.id}-${detectedLang}`,
    ) as HTMLTextAreaElement | null;
    if (textarea) {
      textarea.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : t('errors.unexpected'));
  } finally {
    addingQuestionTopicId.value = null;
  }
}

async function removeQuestion(topic: InterviewTopic, question: InterviewQuestion) {
  const confirmed = await confirmAction({
    title: t('interview.deleteQuestionTitle'),
    message: t('interview.deleteQuestionText'),
    confirmLabel: t('jobs.delete'),
    danger: true,
  });
  if (!confirmed) return;
  try {
    await api.deleteQuestion(question.id);
    topic.questions = topic.questions.filter((item) => item.id !== question.id);
    delete savedQuestionSnapshots[question.id];
    delete aiReviews[question.id];
    delete aiTranslatePreviews[question.id];
    delete perCardLangMode[question.id];
    delete perCardReviewLang[question.id];
    stopEditingQuestion(question.id);
    toast.success(t('interview.questionDeleted'));
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : t('errors.unexpected'));
  }
}

async function toggleChecklistItem(item: InterviewChecklistItem) {
  try {
    const updated = await api.updateChecklistItem(item.id, { isCompleted: !item.isCompleted });
    item.isCompleted = updated.isCompleted;
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : t('errors.unexpected'));
  }
}

async function addChecklistItem() {
  if (!checklistForm.title.trim()) return;
  try {
    const created = await api.createChecklistItem({
      title: checklistForm.title.trim(),
      category: checklistForm.category.trim() || 'General',
    });
    checklist.value = [...checklist.value, created];
    checklistForm.title = '';
    toast.success(t('interview.knowledgeAdded'));
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : t('errors.unexpected'));
  }
}

async function removeChecklistItem(item: InterviewChecklistItem) {
  const confirmed = await confirmAction({
    title: t('interview.deleteKnowledgeTitle'),
    message: item.title,
    confirmLabel: t('jobs.delete'),
    danger: true,
  });
  if (!confirmed) return;
  try {
    await api.deleteChecklistItem(item.id);
    checklist.value = checklist.value.filter((entry) => entry.id !== item.id);
    toast.success(t('interview.knowledgeDeleted'));
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : t('errors.unexpected'));
  }
}

function confidenceLabel(level: number | null): string {
  if (!level) return t('interview.notRated');
  return t('interview.confidenceValue', { level });
}

async function translateQuestion(question: InterviewQuestion, targetLang: InterviewLang) {
  if (aiTranslatingId.value !== null || topicBatch.value !== null) return;
  const sourceLang = oppositeInterviewLang(targetLang);
  const questionText = sourceLang === 'vi' ? question.questionVi : question.questionEn;
  const answerText = sourceLang === 'vi' ? question.answerVi : question.answerEn;
  const isFillMissing = needsTranslationTo(question, targetLang);

  aiTranslatingId.value = question.id;
  aiTranslatingTarget.value = targetLang;
  try {
    const result = await api.aiInterviewTranslate({
      questionId: question.id,
      targetLang,
      sourceLang,
      questionText,
      answerText,
      save: isFillMissing,
      overwrite: !isFillMissing,
    });

    if (isFillMissing && result.question) {
      applySavedTargetLangToLocal(question, result.question, targetLang);
      delete aiTranslatePreviews[question.id];
      if (getCardMode(question) !== 'both') {
        setCardMode(question.id, targetLang);
      }
      toast.success(t('ai.translateSavedToast', { lang: targetLang.toUpperCase() }));
      await resizeQuestionTextareas(question.id);
    } else {
      aiTranslatePreviews[question.id] = result;
    }
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : t('errors.unexpected'));
  } finally {
    aiTranslatingId.value = null;
    aiTranslatingTarget.value = null;
  }
}

async function applyTranslationPreview(question: InterviewQuestion) {
  const preview = aiTranslatePreviews[question.id];
  if (!preview) return;
  try {
    const targetLang = preview.targetLang;
    const payload =
      targetLang === 'vi'
        ? {
            questionVi: preview.translatedQuestion,
            answerVi: preview.translatedAnswer,
          }
        : {
            questionEn: preview.translatedQuestion,
            answerEn: preview.translatedAnswer,
          };
    const updated = await api.updateQuestion(question.id, payload);
    applySavedTargetLangToLocal(question, updated, targetLang);
    delete aiTranslatePreviews[question.id];
    if (getCardMode(question) !== 'both') {
      setCardMode(question.id, targetLang);
    }
    toast.success(t('ai.translateAppliedToast', { lang: targetLang.toUpperCase() }));
    await resizeQuestionTextareas(question.id);
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : t('errors.unexpected'));
  }
}

function dismissTranslationPreview(questionId: number) {
  delete aiTranslatePreviews[questionId];
}

async function translateTopicMissing(topic: InterviewTopic, targetLang: InterviewLang) {
  if (topicBatch.value !== null || aiTranslatingId.value !== null) return;
  const cov = topicCoverage(topic);
  const expectedTotal = targetLang === 'en' ? cov.missingEn : cov.missingVi;
  if (expectedTotal === 0) return;

  const controller = new AbortController();
  topicBatchAbort = controller;
  topicBatch.value = {
    topicId: topic.id,
    targetLang,
    current: 0,
    total: expectedTotal,
  };

  try {
    await streamAiInterviewTopicTranslate(
      {
        topicId: topic.id,
        targetLang,
        overwrite: false,
      },
      {
        signal: controller.signal,
        onEvent(event) {
          if (!topicBatch.value) return;
          if (event.type === 'start') {
            topicBatch.value = {
              ...topicBatch.value,
              total: event.total,
              current: 0,
            };
          } else if (event.type === 'progress') {
            topicBatch.value = {
              ...topicBatch.value,
              current: event.index,
              total: event.total,
            };
            const targetQuestion = topic.questions.find((q) => q.id === event.question.id);
            if (targetQuestion) {
              applySavedTargetLangToLocal(targetQuestion, event.question, targetLang);
              delete aiTranslatePreviews[targetQuestion.id];
            }
          } else if (event.type === 'item_error') {
            topicBatch.value = {
              ...topicBatch.value,
              current: event.index,
              total: event.total,
            };
          } else if (event.type === 'done') {
            const langLabel = targetLang.toUpperCase();
            if (event.failed > 0) {
              toast.info(
                t('ai.translateTopicDonePartial', {
                  translated: event.translated,
                  failed: event.failed,
                  lang: langLabel,
                }),
              );
            } else {
              toast.success(
                t('ai.translateTopicDone', {
                  translated: event.translated,
                  lang: langLabel,
                }),
              );
            }
            if (event.remaining > 0) {
              toast.info(t('ai.translateTopicRemaining', { remaining: event.remaining }));
            }
          }
        },
      },
    );
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      toast.info(t('ai.translateTopicStopped'));
    } else {
      toast.error(err instanceof ApiError ? err.message : t('errors.unexpected'));
    }
  } finally {
    if (topicBatchAbort === controller) {
      topicBatchAbort = null;
    }
    topicBatch.value = null;
  }
}

function stopTopicTranslate() {
  if (topicBatchAbort) {
    topicBatchAbort.abort();
    topicBatchAbort = null;
  }
}

async function reviewWithAi(question: InterviewQuestion) {
  if (aiReviewingId.value !== null) return;
  const answerLang = getActiveReviewLang(question);
  const answer = answerLang === 'en' ? question.answerEn : question.answerVi;
  aiReviewingId.value = question.id;
  try {
    const result = await api.aiInterviewReview({
      questionId: question.id,
      answer,
      answerLang,
    });
    aiReviews[question.id] = result;
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : t('errors.unexpected'));
  } finally {
    aiReviewingId.value = null;
  }
}

async function applyAiReview(question: InterviewQuestion) {
  const review = aiReviews[question.id];
  if (!review) return;
  try {
    const targetLang = review.answerLang;
    const payload =
      targetLang === 'en'
        ? { answerEn: review.improvedAnswer, confidenceLevel: review.suggestedConfidence }
        : { answerVi: review.improvedAnswer, confidenceLevel: review.suggestedConfidence };
    const updated = await api.updateQuestion(question.id, payload);
    applySavedTargetLangToLocal(question, updated, targetLang);
    question.confidenceLevel = updated.confidenceLevel;
    question.lastReviewedAt = updated.lastReviewedAt;
    if (savedQuestionSnapshots[question.id]) {
      savedQuestionSnapshots[question.id]!.confidenceLevel = updated.confidenceLevel ?? null;
    }
    toast.success(t('ai.interviewAppliedToast'));
    await resizeQuestionTextareas(question.id);
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : t('errors.unexpected'));
  }
}

async function addFollowUpQuestion(
  topic: InterviewTopic,
  followUp: string,
  lang: InterviewLang,
) {
  const trimmed = followUp.trim();
  if (!trimmed) return;
  try {
    const created = await api.createQuestion(topic.id, {
      question: trimmed,
      answer: '',
      lang,
    });
    topic.questions.push(created);
    savedQuestionSnapshots[created.id] = makeSnapshot(created);
    toast.success(t('interview.questionAdded'));
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : t('errors.unexpected'));
  }
}

async function applyRouteQuery() {
  if (route.query.tab === 'practice') {
    tab.value = 'practice';
  } else if (route.query.tab === 'checklist') {
    tab.value = 'checklist';
  }
  const queryTopicId =
    typeof route.query.topicId === 'string' ? Number(route.query.topicId) : null;
  if (queryTopicId && Number.isFinite(queryTopicId)) {
    tab.value = 'topics';
    expandedTopicIds.value = new Set([...expandedTopicIds.value, queryTopicId]);
    await nextTick();
    document.getElementById(`interview-topic-${queryTopicId}`)?.scrollIntoView({
      behavior: 'smooth',
      block: 'start',
    });
  }
}

watch(
  () => route.query,
  () => {
    void applyRouteQuery();
  },
);

onMounted(async () => {
  await load(true);
  await applyRouteQuery();
});

onBeforeUnmount(() => {
  if (topicBatchAbort) {
    topicBatchAbort.abort();
    topicBatchAbort = null;
  }
});
</script>

<template>
  <PageHeader
    :title="$t('nav.interview')"
    :subtitle="$t('interview.subtitle')"
  >
    <template #actions>
      <button type="button" class="btn" :disabled="loading || refreshing" @click="load()">
        <Icon name="refresh" :size="16" :class="{ spin: refreshing }" /> {{ $t('common.refresh') }}
      </button>
      <button type="button" class="btn btn-primary" @click="openTopicCreate">
        <Icon name="plus" :size="16" /> {{ $t('interview.addTopic') }}
      </button>
    </template>
  </PageHeader>

  <div v-if="loading" class="stack">
    <div class="skeleton skeleton-card" />
    <div class="skeleton" style="height: 320px" />
  </div>

  <div v-else-if="error" class="card">
    <EmptyState :title="$t('errors.interviewLoad')" :text="error" icon="alert">
      <button type="button" class="btn btn-primary" @click="load(true)">{{ $t('common.retry') }}</button>
    </EmptyState>
  </div>

  <template v-else>
    <div class="grid stats-grid">
      <StatCard
        :label="$t('interview.mastered')"
        :value="`${masteredCount}/${topics.length}`"
        icon="check-circle"
        tone="success"
      />
      <StatCard
        :label="$t('dashboard.reviewing')"
        :value="reviewingCount"
        icon="interview"
        tone="info"
      />
      <StatCard
        :label="$t('dashboard.questions')"
        :value="questionCount"
        icon="book"
      />
      <StatCard
        :label="$t('interview.checklist')"
        :value="`${checklistDone}/${checklist.length}`"
        :progress="checklistProgress"
        :tone="checklistProgress === 100 ? 'success' : 'accent'"
      />
    </div>

    <div class="row-between wrap mt-16" style="gap: 10px">
      <div class="tabs tabs-full">
        <button type="button" class="tab" :class="{ active: tab === 'topics' }" @click="tab = 'topics'">
          {{ $t('interview.topicsTab') }}
        </button>
        <button type="button" class="tab" :class="{ active: tab === 'practice' }" @click="tab = 'practice'">
          {{ $t('interview.practiceTab') }}
          <span v-if="dueQuestionCount > 0" class="badge badge-info tabular" style="margin-left: 4px">
            {{ dueQuestionCount }}
          </span>
        </button>
        <button type="button" class="tab" :class="{ active: tab === 'checklist' }" @click="tab = 'checklist'">
          {{ $t('interview.checklist') }}
        </button>
      </div>

      <div v-if="tab === 'topics' && topics.length > 0" class="row wrap" style="gap: 8px">
        <div class="lang-segmented" role="group" :aria-label="$t('interview.langViewAria')">
          <button
            type="button"
            class="lang-seg-btn"
            :class="{ active: globalLangMode === 'vi' }"
            :aria-pressed="globalLangMode === 'vi'"
            @click="setGlobalLangMode('vi')"
          >
            {{ $t('interview.langVi') }}
          </button>
          <button
            type="button"
            class="lang-seg-btn"
            :class="{ active: globalLangMode === 'en' }"
            :aria-pressed="globalLangMode === 'en'"
            @click="setGlobalLangMode('en')"
          >
            {{ $t('interview.langEn') }}
          </button>
          <button
            type="button"
            class="lang-seg-btn"
            :class="{ active: globalLangMode === 'both' }"
            :aria-pressed="globalLangMode === 'both'"
            @click="setGlobalLangMode('both')"
          >
            <Icon name="columns" :size="13" /> {{ $t('interview.langBoth') }}
          </button>
        </div>
        <button type="button" class="btn btn-sm" @click="expandAllTopics">{{ $t('common.expandAll') }}</button>
        <button type="button" class="btn btn-sm" @click="collapseAllTopics">{{ $t('common.collapseAll') }}</button>
      </div>
    </div>

    <div v-if="tab === 'topics'" class="stack mt-16">
      <div v-if="topics.length > 0" class="card compact">
        <div class="filter-controls" style="gap: 10px">
          <div class="input-wrap filter-search">
            <Icon name="search" :size="15" class="input-icon-left" />
            <input
              v-model="topicSearch"
              class="input input-sm input-has-left"
              :class="{ 'input-has-right': topicSearch }"
              type="search"
              :placeholder="$t('interview.searchPlaceholder')"
              :aria-label="$t('interview.searchPlaceholder')"
            />
            <button
              v-if="topicSearch"
              type="button"
              class="input-action-right"
              :aria-label="$t('common.clear')"
              @click="topicSearch = ''"
            >
              <Icon name="close" :size="13" />
            </button>
          </div>
          <select v-model="statusFilter" class="select input-sm filter-select">
            <option value="all">{{ $t('interview.allStatuses') }}</option>
            <option v-for="status in INTERVIEW_STATUSES" :key="status" :value="status">
              {{ interviewStatusLabels[status] }}
            </option>
          </select>
          <button
            v-if="topicSearch || categoryFilter !== 'all' || statusFilter !== 'all'"
            type="button"
            class="link-btn"
            @click="
              topicSearch = '';
              categoryFilter = 'all';
              statusFilter = 'all';
            "
          >
            {{ $t('common.clear') }}
          </button>
        </div>

        <div v-if="categories.length > 1" class="filter-pills-row">
          <button
            type="button"
            class="chip"
            :class="{ active: categoryFilter === 'all' }"
            @click="categoryFilter = 'all'"
          >
            {{ $t('common.all') }} ({{ topics.length }})
          </button>
          <button
            v-for="cat in categories"
            :key="cat.name"
            type="button"
            class="chip"
            :class="{ active: categoryFilter === cat.name }"
            @click="categoryFilter = cat.name"
          >
            {{ cat.name }} ({{ cat.count }})
          </button>
        </div>
      </div>

      <div v-if="topics.length === 0" class="card">
        <EmptyState :title="$t('interview.noTopicsTitle')" :text="$t('interview.noTopicsText')" icon="interview">
          <button type="button" class="btn btn-primary btn-sm" @click="openTopicCreate">{{ $t('interview.addTopic') }}</button>
        </EmptyState>
      </div>

      <div v-else-if="filteredTopics.length === 0" class="card">
        <EmptyState :title="$t('common.noItems')" icon="search">
          <button
            type="button"
            class="btn btn-sm"
            @click="
              topicSearch = '';
              categoryFilter = 'all';
              statusFilter = 'all';
            "
          >
            {{ $t('common.clear') }}
          </button>
        </EmptyState>
      </div>

      <section
        v-for="topic in filteredTopics"
        :id="`interview-topic-${topic.id}`"
        :key="topic.id"
        class="accordion-card"
        :class="`status-${topic.status}`"
      >
        <div class="accordion-head">
          <button
            type="button"
            class="accordion-toggle"
            :aria-expanded="isTopicExpanded(topic.id)"
            @click="toggleTopic(topic.id)"
          >
            <Icon
              :name="isTopicExpanded(topic.id) ? 'chevron-down' : 'chevron-right'"
              :size="17"
              class="accordion-chevron"
            />
            <div class="grow">
              <div class="row wrap" style="gap: 7px">
                <h2>{{ topic.name }}</h2>
                <span class="badge badge-outline">{{ topic.category }}</span>
                <span
                  class="badge"
                  :class="`badge-${topic.status === 'mastered' ? 'success' : topic.status === 'reviewing' ? 'info' : 'neutral'}`"
                >
                  {{ interviewStatusLabels[topic.status] }}
                </span>
              </div>
              <p class="card-hint tabular">
                {{ $t('interview.lastReviewed', { date: formatDate(topic.lastReviewedAt) }) }}
                · {{ $t('interview.questionCount', { count: topic.questions.length }) }}
                <template v-if="topic.questions.length > 0">
                  · {{ $t('interview.ratedCount', { rated: ratedQuestionCount(topic), total: topic.questions.length }) }}
                </template>
              </p>
            </div>
          </button>

          <div class="accordion-actions">
            <select
              class="select input-sm"
              style="width: 126px"
              :value="topic.status"
              :aria-label="$t('interview.statusAria', { name: topic.name })"
              @change="changeTopicStatus(topic, $event)"
            >
              <option v-for="status in INTERVIEW_STATUSES" :key="status" :value="status">
                {{ interviewStatusLabels[status] }}
              </option>
            </select>
            <button type="button" class="btn btn-sm" @click="markReviewed(topic)">
              <Icon name="check" :size="13" /> {{ $t('interview.reviewed') }}
            </button>
            <span class="accordion-actions-sep" aria-hidden="true" />
            <button
              type="button"
              class="btn btn-ghost btn-icon btn-sm"
              :title="$t('interview.editTopic')"
              :aria-label="$t('interview.editTopic')"
              @click="openTopicEdit(topic)"
            >
              <Icon name="edit" :size="15" />
            </button>
            <button
              type="button"
              class="btn btn-ghost btn-icon btn-sm btn-danger-hover"
              :title="$t('interview.deleteTopic')"
              :aria-label="$t('interview.deleteTopic')"
              @click="removeTopic(topic)"
            >
              <Icon name="trash" :size="15" />
            </button>
          </div>
        </div>

        <div v-if="isTopicExpanded(topic.id)" class="accordion-body">
          <div v-if="topic.notes" class="topic-notes-callout">
            <div class="topic-notes-head">
              <span class="topic-notes-title">
                <Icon name="info" :size="13" /> {{ $t('interview.notesLabel') }}
              </span>
              <button
                v-if="isLongNote(topic.notes)"
                type="button"
                class="link-btn"
                @click="toggleNoteExpand(topic.id)"
              >
                {{ isNoteExpanded(topic.id) ? $t('interview.hideNotes') : $t('interview.showNotes') }}
              </button>
            </div>
            <p
              class="topic-notes-body"
              :class="{ 'is-clamped': isLongNote(topic.notes) && !isNoteExpanded(topic.id) }"
            >
              {{ topic.notes }}
            </p>
          </div>

          <div v-if="topic.questions.length > 0" class="topic-bilingual-bar">
            <div class="row wrap" style="gap: 6px">
              <span class="badge badge-neutral tabular">
                <Icon name="languages" :size="12" />
                {{ $t('interview.coverageVi', { done: topicCoverage(topic).viDone, total: topicCoverage(topic).total }) }}
              </span>
              <span class="badge badge-neutral tabular">
                {{ $t('interview.coverageEn', { done: topicCoverage(topic).enDone, total: topicCoverage(topic).total }) }}
              </span>
            </div>

            <div class="row wrap" style="gap: 6px">
              <button
                v-if="topicCoverage(topic).missingEn > 0"
                type="button"
                class="btn btn-sm"
                :disabled="topicBatch !== null || aiTranslatingId !== null"
                @click="translateTopicMissing(topic, 'en')"
              >
                <Icon name="languages" :size="13" />
                {{ $t('ai.translateTopicMissingEn', { count: topicCoverage(topic).missingEn }) }}
              </button>
              <button
                v-if="topicCoverage(topic).missingVi > 0"
                type="button"
                class="btn btn-sm"
                :disabled="topicBatch !== null || aiTranslatingId !== null"
                @click="translateTopicMissing(topic, 'vi')"
              >
                <Icon name="languages" :size="13" />
                {{ $t('ai.translateTopicMissingVi', { count: topicCoverage(topic).missingVi }) }}
              </button>
            </div>
          </div>

          <div v-if="topicBatch && topicBatch.topicId === topic.id" class="topic-translate-progress">
            <div class="row-between wrap" style="gap: 8px">
              <div class="row" style="gap: 8px">
                <span class="spinner" />
                <strong class="tabular">
                  {{
                    $t('ai.translateTopicProgress', {
                      lang: topicBatch.targetLang.toUpperCase(),
                      current: topicBatch.current,
                      total: topicBatch.total,
                    })
                  }}
                </strong>
              </div>
              <button type="button" class="btn btn-sm" @click="stopTopicTranslate">
                <Icon name="stop" :size="12" /> {{ $t('ai.translateTopicStop') }}
              </button>
            </div>
            <ProgressBar :value="topicBatchPercent" size="sm" tone="accent" />
          </div>

          <div v-if="topic.questions.length === 0">
            <EmptyState :title="$t('interview.noQuestionsTitle')" :text="$t('interview.noQuestionsText')" icon="interview" />
          </div>

          <div v-else class="question-list">
            <article
              v-for="(question, qIndex) in topic.questions"
              :key="question.id"
              class="question-card"
              :class="{ 'is-dirty': isQuestionDirty(question) }"
            >
              <div class="question-head">
                <button
                  type="button"
                  class="question-title-btn"
                  :aria-expanded="!isQuestionCollapsed(question.id)"
                  @click="toggleQuestionCollapse(question.id)"
                >
                  <span class="question-index tabular">{{ String(qIndex + 1).padStart(2, '0') }}</span>
                  <span class="question-title-stack">
                    <span class="question-title-text">
                      {{ headerTitleInfo(question).text }}
                      <span
                        v-if="headerTitleInfo(question).isFallback"
                        class="badge badge-neutral"
                        style="margin-left: 6px; vertical-align: middle"
                      >
                        {{ $t('interview.fallbackBadge', { lang: headerTitleInfo(question).actualLang }) }}
                      </span>
                    </span>
                    <span v-if="headerTitleInfo(question).altText" class="question-subtitle-alt">
                      {{ headerTitleInfo(question).altLang }}: {{ headerTitleInfo(question).altText }}
                    </span>
                  </span>
                </button>

                <div class="question-head-actions">
                  <span v-if="isQuestionDirty(question)" class="badge badge-warning">
                    {{ $t('common.unsaved') }}
                  </span>
                  <span class="badge tabular" :class="confidenceBadgeClass(question.confidenceLevel)">
                    {{ confidenceLabel(question.confidenceLevel) }}
                  </span>
                  <button
                    type="button"
                    class="btn btn-ghost btn-icon btn-sm"
                    :title="$t('interview.reviewQuestion')"
                    :aria-label="$t('interview.reviewQuestion')"
                    @click="markQuestionReviewed(question)"
                  >
                    <Icon name="check" :size="14" />
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost btn-icon btn-sm"
                    :title="isQuestionCollapsed(question.id) ? $t('interview.expandQuestion') : $t('interview.collapseQuestion')"
                    :aria-label="isQuestionCollapsed(question.id) ? $t('interview.expandQuestion') : $t('interview.collapseQuestion')"
                    @click="toggleQuestionCollapse(question.id)"
                  >
                    <Icon :name="isQuestionCollapsed(question.id) ? 'chevron-right' : 'chevron-down'" :size="14" />
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost btn-icon btn-sm btn-danger-hover"
                    :title="$t('interview.deleteQuestion')"
                    :aria-label="$t('interview.deleteQuestion')"
                    @click="removeQuestion(topic, question)"
                  >
                    <Icon name="trash" :size="14" />
                  </button>
                </div>
              </div>

              <p v-if="isQuestionCollapsed(question.id)" class="question-preview">
                {{ collapsedPreviewText(question) }}
              </p>

              <div v-else class="question-body">
                <div class="question-lang-toolbar">
                  <div class="lang-segmented" role="group" :aria-label="$t('interview.langViewAria')">
                    <button
                      type="button"
                      class="lang-seg-btn"
                      :class="{ active: getCardMode(question) === 'vi' }"
                      :aria-pressed="getCardMode(question) === 'vi'"
                      @click="setCardMode(question.id, 'vi')"
                    >
                      <span class="lang-dot" :class="{ filled: Boolean(question.answerVi.trim()) }" />
                      {{ $t('interview.langVi') }}
                    </button>
                    <button
                      type="button"
                      class="lang-seg-btn"
                      :class="{ active: getCardMode(question) === 'en' }"
                      :aria-pressed="getCardMode(question) === 'en'"
                      @click="setCardMode(question.id, 'en')"
                    >
                      <span class="lang-dot" :class="{ filled: Boolean(question.answerEn.trim()) }" />
                      {{ $t('interview.langEn') }}
                    </button>
                    <button
                      type="button"
                      class="lang-seg-btn"
                      :class="{ active: getCardMode(question) === 'both' }"
                      :aria-pressed="getCardMode(question) === 'both'"
                      @click="setCardMode(question.id, 'both')"
                    >
                      <Icon name="columns" :size="12" /> {{ $t('interview.langBoth') }}
                    </button>
                  </div>

                  <div class="question-toolbar-actions">
                    <button
                      type="button"
                      class="btn btn-sm"
                      :aria-pressed="isQuestionEditing(question.id)"
                      :aria-label="$t('interview.editModeAria')"
                      @click="toggleQuestionEdit(question)"
                    >
                      <Icon :name="isQuestionEditing(question.id) ? 'eye' : 'edit'" :size="13" />
                      {{ isQuestionEditing(question.id) ? $t('interview.previewAnswer') : $t('interview.editAnswer') }}
                    </button>
                    <button
                      v-if="getCardMode(question) !== 'both'"
                      type="button"
                      class="btn btn-sm"
                      :disabled="
                        !getSingleTranslateAction(question).canTranslate ||
                        aiTranslatingId === question.id ||
                        topicBatch !== null
                      "
                      @click="translateQuestion(question, getSingleTranslateAction(question).targetLang)"
                    >
                      <span v-if="aiTranslatingId === question.id" class="spinner" />
                      <Icon v-else name="languages" :size="14" />
                      {{
                        aiTranslatingId === question.id
                          ? $t('ai.translating')
                          : getSingleTranslateAction(question).label
                      }}
                    </button>
                  </div>
                </div>

                <!-- Single-language Vietnamese -->
                <template v-if="getCardMode(question) === 'vi'">
                  <template v-if="isQuestionEditing(question.id)">
                    <input
                      v-model="question.questionVi"
                      class="question-prompt-input"
                      :aria-label="$t('interview.questionViLabel')"
                      :placeholder="$t('interview.questionViPlaceholder')"
                      @keydown.ctrl.enter.prevent="saveQuestion(question)"
                      @keydown.meta.enter.prevent="saveQuestion(question)"
                    />
                    <div class="question-editor-box">
                      <div class="md-toolbar">
                        <div class="row" style="gap: 2px">
                          <button
                            type="button"
                            class="md-tool-btn"
                            @click="insertMarkdownSnippet(question, 'vi', '\n```js\n', '\n```\n', 'code')"
                          >
                            {{ $t('interview.codeBlockTool') }}
                          </button>
                          <button
                            type="button"
                            class="md-tool-btn"
                            @click="insertMarkdownSnippet(question, 'vi', '`', '`', 'code')"
                          >
                            {{ $t('interview.inlineCodeTool') }}
                          </button>
                          <button
                            type="button"
                            class="md-tool-btn"
                            @click="insertMarkdownSnippet(question, 'vi', '**', '**', 'text')"
                          >
                            {{ $t('interview.boldTool') }}
                          </button>
                          <button
                            type="button"
                            class="md-tool-btn"
                            @click="insertMarkdownSnippet(question, 'vi', '\n- ', '', 'item')"
                          >
                            {{ $t('interview.listTool') }}
                          </button>
                        </div>
                        <span class="kbd kbd-desktop-only">{{ $t('interview.tabIndentHint') }}</span>
                      </div>
                      <textarea
                        :id="`answer-${question.id}-vi`"
                        v-model="question.answerVi"
                        v-autosize
                        class="question-textarea"
                        :aria-label="`${$t('interview.answerLabel')} (VI): ${question.questionVi || question.questionEn}`"
                        :placeholder="$t('interview.answerViPlaceholder')"
                        @input="onTextareaInput"
                        @keydown="onAnswerKeydown($event, question, 'vi')"
                      />
                    </div>
                  </template>
                  <div v-else-if="question.answerVi.trim()" class="question-answer-view">
                    <MarkdownView :content="question.answerVi" />
                  </div>
                  <div v-else class="question-answer-empty">
                    <span>{{ $t('interview.noAnswerYet') }}</span>
                    <button
                      type="button"
                      class="btn btn-sm"
                      @click="startEditingQuestion(question, 'vi')"
                    >
                      <Icon name="edit" :size="13" /> {{ $t('interview.writeAnswerCta') }}
                    </button>
                  </div>
                </template>

                <!-- Single-language English -->
                <template v-else-if="getCardMode(question) === 'en'">
                  <template v-if="isQuestionEditing(question.id)">
                    <input
                      v-model="question.questionEn"
                      class="question-prompt-input"
                      :aria-label="$t('interview.questionEnLabel')"
                      :placeholder="$t('interview.questionEnPlaceholder')"
                      @keydown.ctrl.enter.prevent="saveQuestion(question)"
                      @keydown.meta.enter.prevent="saveQuestion(question)"
                    />
                    <div class="question-editor-box">
                      <div class="md-toolbar">
                        <div class="row" style="gap: 2px">
                          <button
                            type="button"
                            class="md-tool-btn"
                            @click="insertMarkdownSnippet(question, 'en', '\n```js\n', '\n```\n', 'code')"
                          >
                            {{ $t('interview.codeBlockTool') }}
                          </button>
                          <button
                            type="button"
                            class="md-tool-btn"
                            @click="insertMarkdownSnippet(question, 'en', '`', '`', 'code')"
                          >
                            {{ $t('interview.inlineCodeTool') }}
                          </button>
                          <button
                            type="button"
                            class="md-tool-btn"
                            @click="insertMarkdownSnippet(question, 'en', '**', '**', 'text')"
                          >
                            {{ $t('interview.boldTool') }}
                          </button>
                          <button
                            type="button"
                            class="md-tool-btn"
                            @click="insertMarkdownSnippet(question, 'en', '\n- ', '', 'item')"
                          >
                            {{ $t('interview.listTool') }}
                          </button>
                        </div>
                        <span class="kbd kbd-desktop-only">{{ $t('interview.tabIndentHint') }}</span>
                      </div>
                      <textarea
                        :id="`answer-${question.id}-en`"
                        v-model="question.answerEn"
                        v-autosize
                        class="question-textarea"
                        :aria-label="`${$t('interview.answerLabel')} (EN): ${question.questionEn || question.questionVi}`"
                        :placeholder="$t('interview.answerEnPlaceholder')"
                        @input="onTextareaInput"
                        @keydown="onAnswerKeydown($event, question, 'en')"
                      />
                    </div>
                  </template>
                  <div v-else-if="question.answerEn.trim()" class="question-answer-view">
                    <MarkdownView :content="question.answerEn" />
                  </div>
                  <div v-else class="question-answer-empty">
                    <span>{{ $t('interview.noAnswerYet') }}</span>
                    <button
                      type="button"
                      class="btn btn-sm"
                      @click="startEditingQuestion(question, 'en')"
                    >
                      <Icon name="edit" :size="13" /> {{ $t('interview.writeAnswerCta') }}
                    </button>
                  </div>
                </template>

                <!-- Side-by-side bilingual -->
                <div v-else class="question-bilingual-grid">
                  <div class="question-lang-pane">
                    <div class="question-lang-pane-head">
                      <span class="field-label">
                        <span class="lang-dot" :class="{ filled: Boolean(question.answerVi.trim()) }" style="display: inline-block; margin-right: 4px" />
                        {{ $t('interview.langVi') }}
                      </span>
                      <button
                        type="button"
                        class="btn btn-sm"
                        :disabled="
                          !canTranslateSide(question, 'vi') ||
                          aiTranslatingId === question.id ||
                          topicBatch !== null
                        "
                        @click="translateQuestion(question, 'vi')"
                      >
                        <span
                          v-if="aiTranslatingId === question.id && aiTranslatingTarget === 'vi'"
                          class="spinner"
                        />
                        <Icon v-else name="languages" :size="13" />
                        {{
                          aiTranslatingId === question.id && aiTranslatingTarget === 'vi'
                            ? $t('ai.translating')
                            : sideTranslateLabel(question, 'vi')
                        }}
                      </button>
                    </div>
                    <template v-if="isQuestionEditing(question.id)">
                      <input
                        v-model="question.questionVi"
                        class="question-prompt-input"
                        :aria-label="$t('interview.questionViLabel')"
                        :placeholder="$t('interview.questionViPlaceholder')"
                        @keydown.ctrl.enter.prevent="saveQuestion(question)"
                        @keydown.meta.enter.prevent="saveQuestion(question)"
                      />
                      <div class="question-editor-box">
                        <div class="md-toolbar">
                          <div class="row" style="gap: 2px">
                            <button
                              type="button"
                              class="md-tool-btn"
                              @click="insertMarkdownSnippet(question, 'vi', '\n```js\n', '\n```\n', 'code')"
                            >
                              {{ $t('interview.codeBlockTool') }}
                            </button>
                            <button
                              type="button"
                              class="md-tool-btn"
                              @click="insertMarkdownSnippet(question, 'vi', '`', '`', 'code')"
                            >
                              {{ $t('interview.inlineCodeTool') }}
                            </button>
                            <button
                              type="button"
                              class="md-tool-btn"
                              @click="insertMarkdownSnippet(question, 'vi', '**', '**', 'text')"
                            >
                              {{ $t('interview.boldTool') }}
                            </button>
                            <button
                              type="button"
                              class="md-tool-btn"
                              @click="insertMarkdownSnippet(question, 'vi', '\n- ', '', 'item')"
                            >
                              {{ $t('interview.listTool') }}
                            </button>
                          </div>
                        </div>
                        <textarea
                          :id="`answer-${question.id}-vi`"
                          v-model="question.answerVi"
                          v-autosize
                          class="question-textarea"
                          :aria-label="`${$t('interview.answerLabel')} (VI)`"
                          :placeholder="$t('interview.answerViPlaceholder')"
                          @input="onTextareaInput"
                          @keydown="onAnswerKeydown($event, question, 'vi')"
                        />
                      </div>
                    </template>
                    <template v-else>
                      <p v-if="question.questionVi.trim()" class="question-pane-prompt">
                        {{ question.questionVi }}
                      </p>
                      <div v-if="question.answerVi.trim()" class="question-answer-view">
                        <MarkdownView :content="question.answerVi" />
                      </div>
                      <div v-else class="question-answer-empty">
                        <span>{{ $t('interview.noAnswerYet') }}</span>
                        <button
                          type="button"
                          class="btn btn-sm"
                          @click="startEditingQuestion(question, 'vi')"
                        >
                          <Icon name="edit" :size="13" /> {{ $t('interview.writeAnswerCta') }}
                        </button>
                      </div>
                    </template>
                    <div v-if="answerStats(question.answerVi)" class="question-meta-inline tabular">
                      {{ answerStats(question.answerVi) }}
                    </div>
                  </div>

                  <div class="question-lang-pane">
                    <div class="question-lang-pane-head">
                      <span class="field-label">
                        <span class="lang-dot" :class="{ filled: Boolean(question.answerEn.trim()) }" style="display: inline-block; margin-right: 4px" />
                        {{ $t('interview.langEn') }}
                      </span>
                      <button
                        type="button"
                        class="btn btn-sm"
                        :disabled="
                          !canTranslateSide(question, 'en') ||
                          aiTranslatingId === question.id ||
                          topicBatch !== null
                        "
                        @click="translateQuestion(question, 'en')"
                      >
                        <span
                          v-if="aiTranslatingId === question.id && aiTranslatingTarget === 'en'"
                          class="spinner"
                        />
                        <Icon v-else name="languages" :size="13" />
                        {{
                          aiTranslatingId === question.id && aiTranslatingTarget === 'en'
                            ? $t('ai.translating')
                            : sideTranslateLabel(question, 'en')
                        }}
                      </button>
                    </div>
                    <template v-if="isQuestionEditing(question.id)">
                      <input
                        v-model="question.questionEn"
                        class="question-prompt-input"
                        :aria-label="$t('interview.questionEnLabel')"
                        :placeholder="$t('interview.questionEnPlaceholder')"
                        @keydown.ctrl.enter.prevent="saveQuestion(question)"
                        @keydown.meta.enter.prevent="saveQuestion(question)"
                      />
                      <div class="question-editor-box">
                        <div class="md-toolbar">
                          <div class="row" style="gap: 2px">
                            <button
                              type="button"
                              class="md-tool-btn"
                              @click="insertMarkdownSnippet(question, 'en', '\n```js\n', '\n```\n', 'code')"
                            >
                              {{ $t('interview.codeBlockTool') }}
                            </button>
                            <button
                              type="button"
                              class="md-tool-btn"
                              @click="insertMarkdownSnippet(question, 'en', '`', '`', 'code')"
                            >
                              {{ $t('interview.inlineCodeTool') }}
                            </button>
                            <button
                              type="button"
                              class="md-tool-btn"
                              @click="insertMarkdownSnippet(question, 'en', '**', '**', 'text')"
                            >
                              {{ $t('interview.boldTool') }}
                            </button>
                            <button
                              type="button"
                              class="md-tool-btn"
                              @click="insertMarkdownSnippet(question, 'en', '\n- ', '', 'item')"
                            >
                              {{ $t('interview.listTool') }}
                            </button>
                          </div>
                        </div>
                        <textarea
                          :id="`answer-${question.id}-en`"
                          v-model="question.answerEn"
                          v-autosize
                          class="question-textarea"
                          :aria-label="`${$t('interview.answerLabel')} (EN)`"
                          :placeholder="$t('interview.answerEnPlaceholder')"
                          @input="onTextareaInput"
                          @keydown="onAnswerKeydown($event, question, 'en')"
                        />
                      </div>
                    </template>
                    <template v-else>
                      <p v-if="question.questionEn.trim()" class="question-pane-prompt">
                        {{ question.questionEn }}
                      </p>
                      <div v-if="question.answerEn.trim()" class="question-answer-view">
                        <MarkdownView :content="question.answerEn" />
                      </div>
                      <div v-else class="question-answer-empty">
                        <span>{{ $t('interview.noAnswerYet') }}</span>
                        <button
                          type="button"
                          class="btn btn-sm"
                          @click="startEditingQuestion(question, 'en')"
                        >
                          <Icon name="edit" :size="13" /> {{ $t('interview.writeAnswerCta') }}
                        </button>
                      </div>
                    </template>
                    <div v-if="answerStats(question.answerEn)" class="question-meta-inline tabular">
                      {{ answerStats(question.answerEn) }}
                    </div>
                  </div>
                </div>

                <!-- Inline overwrite preview for re-translation -->
                <div v-if="aiTranslatePreviews[question.id]" class="ai-translate-preview">
                  <div class="row-between wrap" style="gap: 8px">
                    <div class="row" style="gap: 6px">
                      <Icon name="languages" :size="15" class="text-info" />
                      <strong>
                        {{
                          $t('ai.translatePreviewTitle', {
                            lang: aiTranslatePreviews[question.id]!.targetLang.toUpperCase(),
                          })
                        }}
                      </strong>
                    </div>
                    <div class="row" style="gap: 6px">
                      <button
                        type="button"
                        class="btn btn-primary btn-sm"
                        @click="applyTranslationPreview(question)"
                      >
                        {{ $t('ai.translateApplyOverwrite') }}
                      </button>
                      <button
                        type="button"
                        class="btn btn-sm"
                        @click="dismissTranslationPreview(question.id)"
                      >
                        {{ $t('common.close') }}
                      </button>
                    </div>
                  </div>
                  <p class="card-hint">
                    {{
                      $t('ai.translatePreviewHint', {
                        lang: aiTranslatePreviews[question.id]!.targetLang.toUpperCase(),
                      })
                    }}
                  </p>
                  <div v-if="aiTranslatePreviews[question.id]!.translatedQuestion">
                    <div class="field-label">
                      {{
                        aiTranslatePreviews[question.id]!.targetLang === 'en'
                          ? $t('interview.questionEnLabel')
                          : $t('interview.questionViLabel')
                      }}
                    </div>
                    <p class="mt-4"><strong>{{ aiTranslatePreviews[question.id]!.translatedQuestion }}</strong></p>
                  </div>
                  <div v-if="aiTranslatePreviews[question.id]!.translatedAnswer">
                    <div class="field-label">{{ $t('interview.answerLabel') }}</div>
                    <div class="mt-4">
                      <MarkdownView :content="aiTranslatePreviews[question.id]!.translatedAnswer" />
                    </div>
                  </div>
                </div>

                <div class="question-footer">
                  <div class="question-footer-left">
                    <div class="row" style="gap: 8px">
                      <span class="field-label">{{ $t('interview.confidence') }}</span>
                      <div class="confidence-pills" role="group" :aria-label="$t('interview.confidence')">
                        <button
                          v-for="level in [1, 2, 3, 4, 5]"
                          :key="level"
                          type="button"
                          class="confidence-pill tabular"
                          :class="[
                            confidencePillClass(level),
                            { active: question.confidenceLevel === level },
                          ]"
                          :aria-pressed="question.confidenceLevel === level"
                          @click="setConfidence(question, level)"
                        >
                          {{ level }}
                        </button>
                      </div>
                    </div>

                    <div class="question-meta-inline tabular">
                      <span>{{ $t('interview.questionReviewed', { date: formatDateTime(question.lastReviewedAt) }) }}</span>
                      <template
                        v-if="
                          getCardMode(question) !== 'both' &&
                          answerStats(getCardMode(question) === 'en' ? question.answerEn : question.answerVi)
                        "
                      >
                        <span class="sep">·</span>
                        <span>
                          {{ answerStats(getCardMode(question) === 'en' ? question.answerEn : question.answerVi) }}
                        </span>
                      </template>
                    </div>
                  </div>

                  <div class="question-footer-right">
                    <div
                      v-if="getCardMode(question) === 'both'"
                      class="lang-segmented"
                      role="group"
                      :aria-label="$t('ai.reviewLangAria')"
                    >
                      <button
                        type="button"
                        class="lang-seg-btn"
                        :class="{ active: getActiveReviewLang(question) === 'vi' }"
                        @click="setCardReviewLang(question.id, 'vi')"
                      >
                        VI
                      </button>
                      <button
                        type="button"
                        class="lang-seg-btn"
                        :class="{ active: getActiveReviewLang(question) === 'en' }"
                        @click="setCardReviewLang(question.id, 'en')"
                      >
                        EN
                      </button>
                    </div>
                    <button
                      type="button"
                      class="btn btn-sm"
                      :disabled="aiReviewingId === question.id"
                      @click="reviewWithAi(question)"
                    >
                      <span v-if="aiReviewingId === question.id" class="spinner" />
                      <Icon v-else name="sparkles" :size="14" />
                      {{
                        aiReviewingId === question.id
                          ? $t('ai.interviewReviewing')
                          : `${$t('ai.interviewReviewBtn')} (${getActiveReviewLang(question).toUpperCase()})`
                      }}
                    </button>
                    <button
                      v-if="isQuestionEditing(question.id) || isQuestionDirty(question)"
                      type="button"
                      class="btn btn-sm"
                      :disabled="savingQuestionIds[question.id]"
                      @click="cancelEditingQuestion(question)"
                    >
                      {{ $t('interview.cancelEdit') }}
                    </button>
                    <button
                      type="button"
                      class="btn btn-sm"
                      :class="isQuestionDirty(question) ? 'btn-primary' : 'btn-saved'"
                      :disabled="savingQuestionIds[question.id] || !isQuestionDirty(question)"
                      :title="isQuestionDirty(question) ? $t('interview.saveShortcutHint') : undefined"
                      @click="saveQuestion(question)"
                    >
                      <span v-if="savingQuestionIds[question.id]" class="spinner" />
                      <Icon v-else-if="!isQuestionDirty(question)" name="check" :size="13" />
                      {{
                        savingQuestionIds[question.id]
                          ? $t('interview.saving')
                          : isQuestionDirty(question)
                            ? $t('interview.saveAnswer')
                            : $t('interview.saved')
                      }}
                    </button>
                  </div>
                </div>

                <div v-if="aiReviews[question.id]" class="ai-review-box">
                  <div class="row-between wrap" style="gap: 8px">
                    <div class="row" style="gap: 6px">
                      <Icon name="sparkles" :size="16" class="text-info" />
                      <strong>
                        {{
                          $t('ai.interviewResultTitleLang', {
                            lang: aiReviews[question.id]!.answerLang.toUpperCase(),
                          })
                        }}
                      </strong>
                    </div>
                    <span class="badge badge-info tabular">
                      {{
                        $t('ai.interviewSuggestedConfidence', {
                          level: aiReviews[question.id]!.suggestedConfidence,
                        })
                      }}
                    </span>
                  </div>
                  <p class="mt-8">{{ aiReviews[question.id]!.summary }}</p>

                  <div class="grid cols-2 mt-12">
                    <div v-if="aiReviews[question.id]!.strengths.length > 0" class="ai-callout strengths">
                      <div class="field-label">{{ $t('ai.interviewStrengths') }}</div>
                      <ul class="stack-sm mt-8">
                        <li
                          v-for="(point, idx) in aiReviews[question.id]!.strengths"
                          :key="idx"
                          class="text-soft"
                        >
                          • {{ point }}
                        </li>
                      </ul>
                    </div>
                    <div v-if="aiReviews[question.id]!.missingPoints.length > 0" class="ai-callout missing">
                      <div class="field-label">{{ $t('ai.interviewMissing') }}</div>
                      <ul class="stack-sm mt-8">
                        <li
                          v-for="(point, idx) in aiReviews[question.id]!.missingPoints"
                          :key="idx"
                          class="text-soft"
                        >
                          • {{ point }}
                        </li>
                      </ul>
                    </div>
                  </div>

                  <div class="mt-12">
                    <div class="row-between wrap" style="gap: 8px">
                      <span class="field-label">
                        {{ $t('ai.interviewImprovedAnswer') }} ({{ aiReviews[question.id]!.answerLang.toUpperCase() }})
                      </span>
                      <button
                        type="button"
                        class="btn btn-sm"
                        @click="applyAiReview(question)"
                      >
                        {{ $t('ai.interviewApplyAnswer') }}
                      </button>
                    </div>
                    <div class="mt-8">
                      <MarkdownView :content="aiReviews[question.id]!.improvedAnswer" />
                    </div>
                  </div>

                  <div v-if="aiReviews[question.id]!.followUpQuestions.length > 0" class="mt-12">
                    <div class="field-label">{{ $t('ai.interviewFollowUps') }}</div>
                    <div class="row wrap mt-8" style="gap: 8px">
                      <button
                        v-for="(followUp, idx) in aiReviews[question.id]!.followUpQuestions"
                        :key="idx"
                        type="button"
                        class="btn btn-sm"
                        @click="addFollowUpQuestion(topic, followUp, aiReviews[question.id]!.answerLang)"
                      >
                        <Icon name="plus" :size="13" /> {{ followUp }}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </article>
          </div>

          <form class="quick-add-bar" @submit.prevent="addQuestion(topic)">
            <Icon name="plus" :size="15" class="muted" />
            <input
              v-model="newQuestion[topic.id]"
              class="input input-sm grow"
              :placeholder="$t('interview.addQuestionPlaceholder')"
              :aria-label="$t('interview.addQuestionAria', { name: topic.name })"
            />
            <button
              type="submit"
              class="btn btn-sm"
              :class="{ 'btn-primary': Boolean((newQuestion[topic.id] ?? '').trim()) }"
              :disabled="!(newQuestion[topic.id] ?? '').trim() || addingQuestionTopicId === topic.id"
            >
              <span v-if="addingQuestionTopicId === topic.id" class="spinner" />
              {{ $t('interview.addQuestion') }}
            </button>
          </form>
        </div>
      </section>
    </div>

    <div v-else-if="tab === 'practice'" class="mt-16">
      <InterviewPracticeMode :topics="topics" @updated="load()" />
    </div>

    <div v-else class="stack mt-16">
      <section class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">{{ $t('interview.checklistTitle') }}</h2>
            <p class="card-hint">{{ $t('interview.checklistHint') }}</p>
          </div>
          <span class="badge badge-neutral tabular">{{ checklistDone }}/{{ checklist.length }}</span>
        </div>

        <form class="filter-controls" style="gap: 8px; margin-bottom: 16px" @submit.prevent="addChecklistItem">
          <input
            v-model="checklistForm.title"
            class="input grow filter-search"
            :placeholder="$t('interview.addKnowledgePlaceholder')"
            :aria-label="$t('interview.knowledgeAria')"
          />
          <input
            v-model="checklistForm.category"
            class="input filter-select"
            :placeholder="$t('interview.categoryAria')"
            :aria-label="$t('interview.categoryAria')"
          />
          <button type="submit" class="btn btn-primary" :disabled="!checklistForm.title.trim()">{{ $t('common.add') }}</button>
        </form>

        <div v-if="checklist.length === 0">
          <EmptyState :title="$t('interview.noChecklistTitle')" :text="$t('interview.noChecklistText')" icon="check" />
        </div>
        <div v-else class="stack">
          <div v-for="group in groupedChecklist" :key="group.category" class="feature-card">
            <div class="row-between" style="margin-bottom: 8px">
              <span class="badge badge-outline">{{ group.category }}</span>
              <span class="muted tabular">{{ group.done }}/{{ group.items.length }}</span>
            </div>
            <div
              v-for="item in group.items"
              :key="item.id"
              class="check-item"
              :class="{ 'is-done': item.isCompleted }"
            >
              <input
                :id="`check-${item.id}`"
                type="checkbox"
                :checked="item.isCompleted"
                :aria-label="$t('interview.markKnowledgeAria', { title: item.title })"
                @change="toggleChecklistItem(item)"
              />
              <label :for="`check-${item.id}`" class="check-label">
                <div>{{ item.title }}</div>
                <div v-if="item.notes" class="muted">{{ item.notes }}</div>
              </label>
              <div class="check-actions">
                <button type="button" class="btn btn-ghost btn-icon btn-sm btn-danger-hover" :aria-label="$t('common.delete')" @click="removeChecklistItem(item)">
                  <Icon name="trash" :size="14" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  </template>

  <BaseModal
    v-if="showTopicModal"
    :title="editingTopic ? $t('interview.editTopic') : $t('interview.addTopic')"
    @close="showTopicModal = false"
  >
    <form id="topic-interview-form" class="stack" @submit.prevent="saveTopic">
      <div class="field">
        <label class="field-label" for="interview-topic-name">{{ $t('interview.topicName') }}</label>
        <input id="interview-topic-name" v-model="topicForm.name" class="input" required />
      </div>
      <div class="field">
        <label class="field-label" for="interview-topic-category">{{ $t('interview.categoryAria') }}</label>
        <input id="interview-topic-category" v-model="topicForm.category" class="input" list="topic-categories" required />
        <datalist id="topic-categories">
          <option v-for="cat in categories" :key="cat.name" :value="cat.name" />
        </datalist>
      </div>
      <div class="field">
        <label class="field-label" for="interview-topic-status">{{ $t('jobs.status') }}</label>
        <select id="interview-topic-status" v-model="topicForm.status" class="select">
          <option v-for="status in INTERVIEW_STATUSES" :key="status" :value="status">
            {{ interviewStatusLabels[status] }}
          </option>
        </select>
      </div>
      <div class="field">
        <label class="field-label" for="interview-topic-notes">{{ $t('jobs.notes') }}</label>
        <textarea id="interview-topic-notes" v-model="topicForm.notes" class="textarea" />
      </div>
      <p class="field-hint">{{ $t('interview.topicStatusHint') }}</p>
      <p v-if="formError" class="form-error">{{ formError }}</p>
    </form>
    <template #footer>
      <button type="button" class="btn" @click="showTopicModal = false">{{ $t('common.cancel') }}</button>
      <button type="submit" form="topic-interview-form" class="btn btn-primary" :disabled="busy">
        <span v-if="busy" class="spinner" /> {{ $t('interview.saveTopic') }}
      </button>
    </template>
  </BaseModal>
</template>
