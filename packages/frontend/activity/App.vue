<script setup lang="ts">
import { defineAsyncComponent, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import { api, ApiError, base, errorText } from './api'
import { roleNames, rolePaths, type BoardState, type CommonState, type ManagerState, type Role, type TeamState } from './types'
const Board = defineAsyncComponent(() => import('./Board.vue'))
const Manager = defineAsyncComponent(() => import('./Manager.vue'))
const TeamPage = defineAsyncComponent(() => import('./TeamPage.vue'))

const subpath = location.pathname.slice(base.length).replace(/\/$/, '')
const role = (Object.keys(rolePaths) as Role[]).find((key) => rolePaths[key].slice(0, -1) === subpath) ?? 'manage'
const snapshot = shallowRef<CommonState | null>(null)
const elapsed = ref(0)
const auth = ref<'checking' | 'blocked' | 'ready'>('checking')
const error = ref('')
const online = ref(true)
const password = ref('')
const busy = ref(false)
let mounted = true
let checking = false
let receivedAt = performance.now()
let stateTimer: number | undefined
let clockTimer: number | undefined

function syncClock() {
  const s = snapshot.value
  if (!s || s.startedAt === null) { elapsed.value = 0; return }
  if (s.endedAt !== null) { elapsed.value = s.endedAt - s.startedAt; return }
  elapsed.value = Math.max(elapsed.value, s.serverNow - s.startedAt + performance.now() - receivedAt)
}

async function refresh() {
  if (checking) return
  checking = true
  try {
    const state = await api<CommonState>(`${role}/state`)
    if (!mounted) return
    if (state.waveId !== snapshot.value?.waveId) elapsed.value = 0
    snapshot.value = state
    receivedAt = performance.now()
    syncClock()
    online.value = true
    auth.value = 'ready'
    error.value = ''
  } catch (e) {
    if (!mounted) return
    if (e instanceof ApiError && e.status === 401) {
      auth.value = 'blocked'
      snapshot.value = null
    } else {
      online.value = false
      if (auth.value === 'checking') error.value = errorText(e)
    }
  } finally { checking = false }
}

async function login() {
  busy.value = true
  error.value = ''
  try {
    await api('access/manage', { password: password.value })
    password.value = ''
    await refresh()
  } catch (e) { error.value = errorText(e) }
  finally { busy.value = false }
}

async function logout() {
  try { await api(`${role}/logout`, {}) }
  finally { await refresh() }
}

onMounted(async () => {
  document.title = `${roleNames[role]} · 双队闯关`
  const token = new URLSearchParams(location.hash.slice(1)).get('access')
  if (role !== 'manage' && token) {
    history.replaceState(null, '', location.pathname + location.search)
    try { await api('access/redeem', { role, token }) }
    catch (e) { error.value = errorText(e) }
  }
  await refresh()
  if (!mounted) return
  stateTimer = window.setInterval(() => {
    if (auth.value !== 'blocked') void refresh()
  }, 1000)
  clockTimer = window.setInterval(syncClock, 100)
})

onUnmounted(() => {
  mounted = false
  window.clearInterval(stateTimer)
  window.clearInterval(clockTimer)
})
</script>

<template>
  <template v-if="auth === 'ready' && snapshot">
    <Board v-if="role === 'board'" :snapshot="snapshot as BoardState" :elapsed="elapsed" :online="online" />
    <Manager v-else-if="role === 'manage'" :snapshot="snapshot as ManagerState" :elapsed="elapsed" :online="online" @refresh="refresh" @logout="logout" />
    <TeamPage v-else :team="role" :snapshot="snapshot as TeamState" :elapsed="elapsed" :online="online" @refresh="refresh" />
  </template>

  <main v-else class="access-page" :class="{ 'access-dark': role === 'board' }">
    <section class="access-card">
      <span class="brand-mark" aria-hidden="true"><i></i><i></i></span>
      <h1>{{ role === 'manage' ? '活动管理' : role === 'board' ? '展示大屏' : `${roleNames[role]}答题` }}</h1>
      <p v-if="auth === 'checking' && !error" role="status">正在连接活动服务…</p>
      <form v-else-if="role === 'manage' && auth === 'blocked'" class="access-form" @submit.prevent="login">
        <label for="activity-password">活动管理口令</label>
        <input id="activity-password" v-model="password" type="password" autocomplete="current-password" required />
        <button class="button primary" :disabled="busy" type="submit">{{ busy ? '正在验证…' : '进入管理页' }}</button>
      </form>
      <p v-else-if="auth === 'blocked' && !error">请用管理员发放的专用链接打开此页。</p>
      <p v-if="error" class="feedback error" role="alert">{{ error }}</p>
    </section>
  </main>
</template>
