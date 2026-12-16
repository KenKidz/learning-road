<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { useI18n } from 'vue-i18n';
import Icon from './Icon.vue';
import LocaleSwitcher from './LocaleSwitcher.vue';
import FocusTimerWidget from './FocusTimerWidget.vue';
import CommandPalette from './CommandPalette.vue';
import type { AuthUser } from '@shared/types';
import { useTheme } from '../composables/useTheme';

const props = defineProps<{ authRequired: boolean; user: AuthUser | null }>();
const emit = defineEmits<{ logout: []; openAuth: [] }>();

const route = useRoute();
const { t } = useI18n();
const { theme, toggle } = useTheme();
const mobileOpen = ref(false);

const studyNav = [
  { to: '/', labelKey: 'nav.dashboard', shortLabelKey: 'nav.shortDashboard', icon: 'dashboard' },
  { to: '/roadmap', labelKey: 'nav.roadmap', shortLabelKey: 'nav.shortRoadmap', icon: 'roadmap' },
  { to: '/planner', labelKey: 'nav.planner', shortLabelKey: 'nav.shortPlanner', icon: 'planner' },
  { to: '/notes', labelKey: 'nav.notes', shortLabelKey: 'nav.shortNotes', icon: 'notes' },
];

const careerNav = [
  { to: '/projects', labelKey: 'nav.projects', icon: 'projects' },
  { to: '/interview', labelKey: 'nav.interview', icon: 'interview' },
  { to: '/jobs', labelKey: 'nav.jobs', icon: 'jobs' },
];

const isMoreActive = computed(
  () =>
    mobileOpen.value ||
    careerNav.some((item) => isActive(item.to)) ||
    isActive('/settings'),
);

const mobileHeaderTitle = computed(() => {
  if (route.path === '/') return 'Learning Road';
  const titleKey = typeof route.meta.titleKey === 'string' ? route.meta.titleKey : '';
  return titleKey ? t(titleKey) : 'Learning Road';
});

function isActive(to: string): boolean {
  if (to === '/') return route.path === '/';
  return route.path === to || route.path.startsWith(`${to}/`);
}

function openSearchPalette() {
  mobileOpen.value = false;
  window.dispatchEvent(new CustomEvent('lr:open-command-palette'));
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && mobileOpen.value) {
    mobileOpen.value = false;
  }
}

watch(mobileOpen, (open) => {
  if (typeof document !== 'undefined') {
    document.body.classList.toggle('drawer-open', open);
  }
});

watch(
  () => route.fullPath,
  () => {
    mobileOpen.value = false;
  },
);

onMounted(() => {
  window.addEventListener('keydown', onKeydown);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown);
  if (typeof document !== 'undefined') {
    document.body.classList.remove('drawer-open');
  }
});
</script>

<template>
  <div class="app-shell">
    <aside class="sidebar" :class="{ open: mobileOpen }">
      <div class="sidebar-top">
        <RouterLink to="/" class="brand">
          <div class="brand-mark" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M4 19L10 5M14 5l6 14M12 17v2M12 11v2M12 5v2" />
            </svg>
          </div>
          <div class="grow">
            <div class="brand-name">Learning Road</div>
            <div class="brand-sub">{{ $t('app.brandTagline') }}</div>
          </div>
        </RouterLink>
        <button
          type="button"
          class="btn btn-ghost btn-icon btn-sm mobile-close-btn"
          :aria-label="$t('app.closeMenu')"
          @click="mobileOpen = false"
        >
          <Icon name="close" :size="18" />
        </button>
      </div>

      <div class="sidebar-search-wrap">
        <button type="button" class="sidebar-search-btn" @click="openSearchPalette">
          <Icon name="search" :size="14" />
          <span class="sidebar-search-label">{{ $t('palette.trigger') }}</span>
          <span class="kbd kbd-desktop-only">Ctrl+K</span>
        </button>
      </div>

      <nav class="side-nav" :aria-label="$t('nav.mainAria')">
        <p class="nav-section-label">{{ $t('nav.study') }}</p>
        <RouterLink
          v-for="item in studyNav"
          :key="item.to"
          :to="item.to"
          class="nav-item"
          :class="{ active: isActive(item.to) }"
        >
          <Icon :name="item.icon" :size="17" />
          <span>{{ $t(item.labelKey) }}</span>
        </RouterLink>

        <p class="nav-section-label">{{ $t('nav.career') }}</p>
        <RouterLink
          v-for="item in careerNav"
          :key="item.to"
          :to="item.to"
          class="nav-item"
          :class="{ active: isActive(item.to) }"
        >
          <Icon :name="item.icon" :size="17" />
          <span>{{ $t(item.labelKey) }}</span>
        </RouterLink>

        <p class="nav-section-label">{{ $t('nav.system') }}</p>
        <RouterLink
          to="/settings"
          class="nav-item"
          :class="{ active: isActive('/settings') }"
        >
          <Icon name="settings" :size="17" />
          <span>{{ $t('nav.settings') }}</span>
        </RouterLink>
      </nav>

      <div class="sidebar-footer">
        <FocusTimerWidget />
        <div class="sidebar-controls">
          <button
            type="button"
            class="btn btn-sm grow theme-toggle-btn"
            :aria-label="theme === 'dark' ? $t('app.switchToLight') : $t('app.switchToDark')"
            @click="toggle"
          >
            <Icon :name="theme === 'dark' ? 'sun' : 'moon'" :size="15" />
            <span>{{ theme === 'dark' ? $t('app.themeLight') : $t('app.themeDark') }}</span>
          </button>
          <LocaleSwitcher compact />
        </div>
        <div v-if="props.user" class="sidebar-user" :title="props.user.email">
          {{ props.user.name || props.user.email }}
        </div>
        <button
          v-if="props.authRequired || props.user"
          type="button"
          class="btn btn-ghost btn-sm btn-block"
          @click="emit('logout')"
        >
          <Icon name="logout" :size="15" />
          {{ $t('app.logout') }}
        </button>
        <button
          v-else
          type="button"
          class="btn btn-ghost btn-sm btn-block"
          @click="emit('openAuth')"
        >
          <Icon name="lock" :size="15" />
          {{ $t('app.registerOrLogin') }}
        </button>
        <p class="sidebar-note">
          {{ $t('app.localDataNote') }}
        </p>
      </div>
    </aside>

    <div class="scrim" :class="{ show: mobileOpen }" @click="mobileOpen = false" />

    <div class="main">
      <header class="mobile-topbar">
        <div class="mobile-topbar-left">
          <button
            type="button"
            class="btn btn-ghost btn-icon mobile-topbar-menu"
            :aria-label="$t('app.openMenu')"
            :aria-expanded="mobileOpen"
            @click="mobileOpen = true"
          >
            <Icon name="menu" :size="19" />
          </button>
          <RouterLink to="/" class="mobile-topbar-brand">
            <div class="brand-mark" aria-hidden="true">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M4 19L10 5M14 5l6 14M12 17v2M12 11v2M12 5v2" />
              </svg>
            </div>
            <span class="mobile-topbar-title">{{ mobileHeaderTitle }}</span>
          </RouterLink>
        </div>
        <div class="mobile-topbar-right">
          <button
            type="button"
            class="btn btn-ghost btn-icon"
            :aria-label="$t('palette.trigger')"
            @click="openSearchPalette"
          >
            <Icon name="search" :size="17" />
          </button>
          <FocusTimerWidget compact />
          <LocaleSwitcher compact class="mobile-topbar-locale" />
          <button
            type="button"
            class="btn btn-ghost btn-icon"
            :aria-label="theme === 'dark' ? $t('app.switchToLight') : $t('app.switchToDark')"
            @click="toggle"
          >
            <Icon :name="theme === 'dark' ? 'sun' : 'moon'" :size="17" />
          </button>
        </div>
      </header>

      <main class="content">
        <slot />
      </main>

      <nav class="mobile-bottom-nav" :aria-label="$t('nav.mobileBottomAria')">
        <RouterLink
          v-for="item in studyNav"
          :key="item.to"
          :to="item.to"
          class="mobile-bottom-item"
          :class="{ active: !mobileOpen && isActive(item.to) }"
        >
          <Icon :name="item.icon" :size="19" />
          <span class="mobile-bottom-label">{{ $t(item.shortLabelKey) }}</span>
        </RouterLink>
        <button
          type="button"
          class="mobile-bottom-item"
          :class="{ active: isMoreActive }"
          :aria-label="$t('app.openMenu')"
          :aria-expanded="mobileOpen"
          @click="mobileOpen = !mobileOpen"
        >
          <Icon name="menu" :size="19" />
          <span class="mobile-bottom-label">{{ $t('nav.more') }}</span>
        </button>
      </nav>
    </div>
  </div>
  <CommandPalette />
</template>
