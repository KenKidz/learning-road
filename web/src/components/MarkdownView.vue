<script setup lang="ts">
import { computed, onBeforeUnmount } from 'vue';
import { useI18n } from 'vue-i18n';
import { renderMarkdown } from '../lib/markdown';

const props = defineProps<{
  content: string;
  emptyText?: string;
}>();

const { t } = useI18n();

const html = computed(() =>
  renderMarkdown(props.content, { copyLabel: t('common.copy') }),
);

const activeTimers = new Map<HTMLButtonElement, number>();

async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  if (typeof document === 'undefined') return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(textarea);
  return ok;
}

async function onMarkdownClick(event: MouseEvent) {
  const target = event.target as HTMLElement | null;
  const button = target?.closest<HTMLButtonElement>('button[data-md-copy]');
  if (!button) return;

  const codeEl = button.closest('.md-code-block')?.querySelector('pre code');
  const codeText = codeEl?.textContent ?? '';
  if (!codeText) return;

  const copied = await copyText(codeText);
  if (!copied) return;

  const prevTimer = activeTimers.get(button);
  if (prevTimer) window.clearTimeout(prevTimer);

  button.classList.add('is-copied');
  button.textContent = t('common.copiedShort');
  button.setAttribute('aria-label', t('common.copied'));

  const timer = window.setTimeout(() => {
    button.classList.remove('is-copied');
    button.textContent = t('common.copy');
    button.setAttribute('aria-label', t('common.copy'));
    activeTimers.delete(button);
  }, 1800);
  activeTimers.set(button, timer);
}

onBeforeUnmount(() => {
  for (const timer of activeTimers.values()) {
    window.clearTimeout(timer);
  }
  activeTimers.clear();
});
</script>

<template>
  <!-- eslint-disable-next-line vue/no-v-html -- sanitized with DOMPurify -->
  <div v-if="html" class="markdown" @click="onMarkdownClick" v-html="html" />
  <p v-else class="muted">{{ props.emptyText ?? $t('common.noData') }}</p>
</template>
