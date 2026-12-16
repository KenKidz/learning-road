<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import AppShell from './components/AppShell.vue';
import ConfirmHost from './components/ConfirmHost.vue';
import ToastHost from './components/ToastHost.vue';
import LocaleSwitcher from './components/LocaleSwitcher.vue';
import Icon from './components/Icon.vue';
import { api, ApiError, type AuthStatus, type AuthUser } from './lib/api';
import { useToast } from './composables/useToast';
import { useTheme } from './composables/useTheme';

type AuthState = 'loading' | 'login' | 'ready';
type AuthMode = 'login' | 'register';

const { t } = useI18n();
const { theme, toggle } = useTheme();
const authState = ref<AuthState>('loading');
const authMode = ref<AuthMode>('login');
const authRequired = ref(false);
const hasUsers = ref(false);
const passwordAuthEnabled = ref(false);
const currentUser = ref<AuthUser | null>(null);
const email = ref('');
const name = ref('');
const password = ref('');
const confirmPassword = ref('');
const showPassword = ref(false);
const authError = ref('');
const connectionFailed = ref(false);
const submitting = ref(false);
const toast = useToast();

const introText = computed(() => {
  if (authMode.value === 'register') return t('app.registerIntro');
  if (hasUsers.value) return t('app.loginIntroAccounts');
  return t('app.loginIntro');
});

function applyStatus(status: AuthStatus) {
  authRequired.value = status.required;
  hasUsers.value = status.hasUsers;
  passwordAuthEnabled.value = status.passwordAuthEnabled;
  currentUser.value = status.user;
}

async function checkAuth() {
  connectionFailed.value = false;
  authError.value = '';
  try {
    const status = await api.authStatus();
    applyStatus(status);
    if (status.authenticated) {
      authState.value = 'ready';
    } else {
      authMode.value = status.hasUsers || status.passwordAuthEnabled ? 'login' : 'register';
      authState.value = 'login';
    }
  } catch {
    connectionFailed.value = true;
    authState.value = 'login';
    authRequired.value = true;
    authError.value = t('app.connectionError');
  }
}

function showLogin() {
  authRequired.value = true;
  currentUser.value = null;
  authMode.value = 'login';
  authState.value = 'login';
}

function switchMode(mode: AuthMode) {
  authMode.value = mode;
  authError.value = '';
  confirmPassword.value = '';
}

function openAuth() {
  authMode.value = hasUsers.value ? 'login' : 'register';
  authError.value = '';
  password.value = '';
  confirmPassword.value = '';
  authState.value = 'login';
}

function continueWithoutAccount() {
  authError.value = '';
  authState.value = 'ready';
}

async function submitAuth() {
  const trimmedEmail = email.value.trim();
  authError.value = '';

  if (authMode.value === 'register') {
    if (!trimmedEmail) {
      authError.value = t('app.emailRequired');
      return;
    }
    if (password.value.length < 8) {
      authError.value = t('app.passwordMinLength');
      return;
    }
    if (password.value !== confirmPassword.value) {
      authError.value = t('app.passwordMismatch');
      return;
    }

    submitting.value = true;
    try {
      const status = await api.register({
        email: trimmedEmail,
        password: password.value,
        name: name.value.trim() || undefined,
      });
      applyStatus(status);
      password.value = '';
      confirmPassword.value = '';
      authState.value = 'ready';
      toast.success(t('app.registerSuccess'));
    } catch (error) {
      authError.value = error instanceof ApiError ? error.message : t('app.registerFailed');
    } finally {
      submitting.value = false;
    }
    return;
  }

  if (!password.value) {
    authError.value = t('app.passwordRequired');
    return;
  }
  if (!passwordAuthEnabled.value && !trimmedEmail) {
    authError.value = t('app.emailRequired');
    return;
  }

  submitting.value = true;
  try {
    const status = await api.login(
      trimmedEmail
        ? { email: trimmedEmail, password: password.value }
        : { password: password.value },
    );
    applyStatus(status);
    password.value = '';
    authState.value = 'ready';
    toast.success(t('app.loginSuccess'));
  } catch (error) {
    authError.value = error instanceof ApiError ? error.message : t('app.loginFailed');
  } finally {
    submitting.value = false;
  }
}

async function logout() {
  try {
    await api.logout();
  } finally {
    currentUser.value = null;
    await checkAuth();
  }
}

onMounted(() => {
  window.addEventListener('lr:unauthorized', showLogin);
  void checkAuth();
});

onBeforeUnmount(() => {
  window.removeEventListener('lr:unauthorized', showLogin);
});
</script>

<template>
  <div v-if="authState === 'loading'" class="login-screen">
    <div class="login-loading-card">
      <div class="brand-mark" aria-hidden="true">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 19L10 5M14 5l6 14M12 17v2M12 11v2M12 5v2" />
        </svg>
      </div>
      <div class="row" style="gap: 8px">
        <span class="spinner" />
        <span class="muted">{{ t('app.connecting') }}</span>
      </div>
    </div>
  </div>

  <div v-else-if="authState === 'login'" class="login-screen">
    <form class="login-card" @submit.prevent="submitAuth">
      <div class="row-between wrap">
        <div class="login-brand">
          <div class="brand-mark" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M4 19L10 5M14 5l6 14M12 17v2M12 11v2M12 5v2" />
            </svg>
          </div>
          <div>
            <div class="brand-name">Learning Road</div>
            <div class="brand-sub">{{ t('app.brandTagline') }}</div>
          </div>
        </div>
        <div class="row" style="gap: 6px">
          <LocaleSwitcher compact />
          <button
            type="button"
            class="btn btn-ghost btn-icon btn-sm"
            :aria-label="theme === 'dark' ? t('app.switchToLight') : t('app.switchToDark')"
            @click="toggle"
          >
            <Icon :name="theme === 'dark' ? 'sun' : 'moon'" :size="15" />
          </button>
        </div>
      </div>

      <div class="auth-tabs" role="tablist">
        <button
          type="button"
          class="auth-tab"
          :class="{ active: authMode === 'login' }"
          :aria-pressed="authMode === 'login'"
          @click="switchMode('login')"
        >
          {{ t('app.login') }}
        </button>
        <button
          type="button"
          class="auth-tab"
          :class="{ active: authMode === 'register' }"
          :aria-pressed="authMode === 'register'"
          @click="switchMode('register')"
        >
          {{ t('app.register') }}
        </button>
      </div>

      <p class="muted">
        {{ introText }}
      </p>

      <div v-if="authMode === 'register'" class="field">
        <label class="field-label" for="auth-name">
          {{ t('app.displayName') }} <span class="muted">({{ t('common.optional') }})</span>
        </label>
        <input
          id="auth-name"
          v-model="name"
          class="input"
          type="text"
          autocomplete="name"
          :placeholder="t('app.displayNamePlaceholder')"
        />
      </div>

      <div class="field">
        <label class="field-label" for="auth-email">
          {{ t('app.email') }}
          <span v-if="authMode === 'login' && passwordAuthEnabled" class="muted">
            ({{ t('app.emailOptionalHint') }})
          </span>
        </label>
        <input
          id="auth-email"
          v-model="email"
          class="input"
          type="email"
          autocomplete="email"
          :placeholder="t('app.emailPlaceholder')"
          :autofocus="authMode === 'register' || !passwordAuthEnabled"
        />
      </div>

      <div class="field">
        <label class="field-label" for="auth-password">{{ t('app.password') }}</label>
        <div class="input-wrap">
          <input
            id="auth-password"
            v-model="password"
            class="input input-has-right"
            :type="showPassword ? 'text' : 'password'"
            :autocomplete="authMode === 'register' ? 'new-password' : 'current-password'"
            :autofocus="authMode === 'login' && passwordAuthEnabled"
          />
          <button
            type="button"
            class="input-action-right"
            :aria-label="showPassword ? t('app.hidePassword') : t('app.showPassword')"
            @click="showPassword = !showPassword"
          >
            <Icon :name="showPassword ? 'eye-off' : 'eye'" :size="16" />
          </button>
        </div>
      </div>

      <div v-if="authMode === 'register'" class="field">
        <label class="field-label" for="auth-confirm-password">{{ t('app.confirmPassword') }}</label>
        <input
          id="auth-confirm-password"
          v-model="confirmPassword"
          class="input"
          :type="showPassword ? 'text' : 'password'"
          autocomplete="new-password"
        />
      </div>

      <p v-if="authError" class="form-error">{{ authError }}</p>

      <div class="stack-sm">
        <button type="submit" class="btn btn-primary btn-block" :disabled="submitting">
          <span v-if="submitting" class="spinner" />
          <Icon v-else name="lock" :size="16" />
          {{ authMode === 'register' ? t('app.register') : t('app.login') }}
        </button>
        <button
          v-if="!authRequired && !connectionFailed"
          type="button"
          class="btn btn-ghost btn-sm btn-block"
          @click="continueWithoutAccount"
        >
          {{ t('app.continueWithoutAccount') }}
        </button>
        <button
          v-if="connectionFailed"
          type="button"
          class="btn btn-ghost btn-sm btn-block"
          @click="checkAuth"
        >
          {{ t('app.retryConnection') }}
        </button>
      </div>
    </form>
  </div>

  <AppShell
    v-else
    :auth-required="authRequired"
    :user="currentUser"
    @logout="logout"
    @open-auth="openAuth"
  >
    <RouterView />
  </AppShell>

  <ToastHost />
  <ConfirmHost />
</template>
