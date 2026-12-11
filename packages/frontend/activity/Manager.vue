<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import { api, errorText } from './api'
import { clockText, roleNames, teams, type Catalog, type ManagerState, type Participant, type Team } from './types'

const props = defineProps<{ snapshot: ManagerState; elapsed: number; online: boolean }>()
const emit = defineEmits<{ refresh: []; logout: [] }>()
const credentials = reactive({ a: { account: '', password: '' }, b: { account: '', password: '' } })
const accessRoles = ['board', ...teams] as const
const keyword = ref('')
const searchQuery = ref('')
const results = ref<Catalog | null>(null)
const selected = ref(new Set<string>())
const size = ref(2)
const busy = ref('')
const feedback = ref<{ text: string; error: boolean } | null>(null)
const confirmation = ref<{ heading: string; text: string; action: () => void } | null>(null)
const phaseLabels = { idle: '待赛', ready: '待开始', running: '比赛进行中', finished: '比赛已结束', void: '已作废' }
const boundCount = computed(() => teams.filter((team) => props.snapshot.accounts[team].username && !props.snapshot.accounts[team].expired).length)
const canStart = computed(() => boundCount.value === teams.length)
const isLive = computed(() => props.snapshot.phase === 'running')
const dismiss = () => { confirmation.value = null }

async function action(key: string, run: () => Promise<void>, success?: string) {
  if (busy.value) return
  feedback.value = null
  busy.value = key
  try {
    await run()
    emit('refresh')
    if (success) feedback.value = { text: success, error: false }
  } catch (error) { feedback.value = { text: errorText(error), error: true } }
  finally { busy.value = '' }
}

function bind(team: Team) {
  void action(`bind-${team}`, async () => {
    try { await api('manage/bind', { team, ...credentials[team] }) }
    finally { credentials[team].password = '' }
  }, `${roleNames[team]} OJ 账号已绑定。`)
}

function disconnect(team: Team) {
  confirmation.value = {
    heading: `解除 ${roleNames[team]} 的账号绑定`, text: '这会注销活动使用的 OJ 会话。',
    action: () => void action(`disconnect-${team}`, async () => { await api('manage/disconnect', { team }) }, '账号已解除绑定。'),
  }
}

function catalog(page = 1, newSearch = false) {
  if (newSearch) searchQuery.value = keyword.value.trim()
  void action('catalog', async () => {
    const params = new URLSearchParams({ keyword: searchQuery.value, page: String(page) })
    results.value = await api<Catalog>(`manage/catalog?${params}`)
  })
}

function importSelected() {
  void action('import', async () => {
    await api('manage/pool', { problemIds: [...selected.value] })
    selected.value.clear()
  }, '所选题目已导入题池。')
}

function remove(id: string) {
  void action(`remove-${id}`, async () => { await api(`manage/pool/${id}`, undefined, 'DELETE') }, '已从题池移除。')
}

async function copy(role: Participant) {
  try {
    await navigator.clipboard.writeText(props.snapshot.links[role])
    feedback.value = { text: '专用链接已复制。', error: false }
  } catch { feedback.value = { text: '请选中链接并手动复制。', error: false } }
}

function prepare() {
  void action('prepare', async () => { await api('manage/waves/prepare', { size: Number(size.value) }) }, '题单已抽取。')
}

function start() {
  void action('start', async () => { await api('manage/waves/start', { waveId: props.snapshot.waveId }) })
}

function voidWave() {
  const waveId = props.snapshot.waveId
  confirmation.value = {
    heading: '作废本波', text: '展示页将回到待赛状态，本波无胜方。随后可以重新抽题。',
    action: () => void action('void', async () => { await api('manage/waves/void', { waveId }) }, '本波已作废。'),
  }
}

function confirm() {
  const run = confirmation.value?.action
  dismiss()
  run?.()
}
</script>

<template>
  <div class="manager-page">
    <header class="app-header">
      <div class="header-content">
        <div class="header-brand"><span class="brand-mark" aria-hidden="true"><i></i><i></i></span><span>双队闯关</span><span class="header-context">活动管理</span></div>
        <div class="header-actions"><button class="button secondary" type="button" @click="emit('logout')">退出管理</button></div>
      </div>
    </header>

    <main class="manager-content">
      <p v-if="!online" class="feedback error" role="alert">连接暂时中断，正在恢复…</p>
      <p v-if="feedback" class="feedback" :class="{ error: feedback.error }" role="status">{{ feedback.text }}</p>

      <section id="oj-accounts" class="panel account-panel" aria-labelledby="account-title">
        <div class="panel-heading"><h2 id="account-title">绑定 OJ 账号</h2><span class="count-label">已绑定 {{ boundCount }} / {{ teams.length }}</span></div>
        <p class="subtle account-note">绑定任一队的 OJ 教师或管理员账号即可导入比赛预备题。开赛前两队各需绑定一个不同的账号。</p>
        <div class="account-list">
          <div v-for="team in teams" :key="team" class="account-block" :data-team="team">
            <div class="account-heading"><b><i></i>{{ roleNames[team] }}</b><span :class="{ 'status-error': snapshot.accounts[team].expired }">{{ snapshot.accounts[team].expired ? '需重新绑定' : snapshot.accounts[team].username || '待绑定' }}</span></div>
            <form class="bind-form" @submit.prevent="bind(team)">
              <input v-model="credentials[team].account" :aria-label="`${roleNames[team]} OJ 账号`" placeholder="OJ 账号" maxlength="256" autocomplete="off" required />
              <input v-model="credentials[team].password" :aria-label="`${roleNames[team]} OJ 密码`" placeholder="OJ 密码" maxlength="256" autocomplete="new-password" type="password" required />
              <button class="button secondary" type="submit" :disabled="Boolean(busy)">{{ snapshot.accounts[team].username ? '重新绑定' : '绑定' }}</button>
            </form>
            <p v-if="snapshot.accounts[team].error" class="inline-error">{{ snapshot.accounts[team].error }}</p>
            <button v-if="snapshot.accounts[team].username" class="text-button" type="button" :disabled="isLive || Boolean(busy)" @click="disconnect(team)">解除绑定</button>
          </div>
        </div>
      </section>

      <section class="wave-panel" aria-label="控制波次">
        <div class="wave-main">
          <div>
            <span class="phase-pill" :class="{ live: isLive }"><span></span>{{ phaseLabels[snapshot.phase] }}</span>
            <h1>{{ snapshot.number ? `第 ${snapshot.number} 波` : '波次控制' }}</h1>
            <p v-if="snapshot.winner">{{ roleNames[snapshot.winner] }} 全题通过</p>
            <p v-else-if="snapshot.settling">正在复核两队的评测结果</p>
            <p v-else-if="snapshot.phase === 'ready'">两队共用这份题单。</p>
            <p v-else-if="snapshot.phase === 'running'">首支通过全部题目的队伍获胜。</p>
            <p v-else>从已导入题池抽取本波的比赛用题。</p>
          </div>
          <div class="manager-clock"><span>比赛计时</span><strong>{{ clockText(elapsed) }}</strong></div>
        </div>
        <form class="wave-actions" @submit.prevent="prepare">
          <label v-if="!isLive" class="size-field"><span>每队人数</span><input v-model="size" type="number" min="1" :max="snapshot.pool.length || 1" required /></label>
          <button v-if="!isLive" type="submit" class="button secondary" :disabled="Boolean(busy) || !snapshot.pool.length">{{ snapshot.phase === 'ready' ? '重新抽题' : snapshot.number ? '准备下一波' : '准备第一波' }}</button>
          <button v-if="snapshot.phase === 'ready'" type="button" class="button primary" :disabled="Boolean(busy) || !canStart" @click="start">开始本波</button>
          <button v-if="isLive || snapshot.phase === 'ready'" type="button" class="button danger" :disabled="Boolean(busy)" @click="voidWave">作废本波</button>
          <p v-if="snapshot.phase === 'ready' && !canStart" class="subtle">请先绑定两个 OJ 教师或管理员账号。</p>
        </form>
        <ol v-if="snapshot.problems.length && snapshot.phase !== 'void'" class="drawn-list" aria-label="本波题单">
          <li v-for="(problem, i) in snapshot.problems" :key="problem.id"><b>{{ i + 1 }}</b>{{ problem.title }}</li>
        </ol>
      </section>

      <div class="manager-grid">
        <section class="panel catalog-panel">
          <div class="panel-heading"><h2>比赛预备题池</h2><span class="count-label">{{ snapshot.pool.length }} 道题</span></div>
          <ul v-if="snapshot.pool.length" class="pool-list">
            <li v-for="problem in snapshot.pool" :key="problem.id"><span class="problem-number">P{{ problem.number }}</span><span>{{ problem.title }}</span><button class="text-button" type="button" :disabled="Boolean(busy)" @click="remove(problem.id)">移除</button></li>
          </ul>
          <p v-else class="empty-line">题池为空。搜索并勾选要导入的比赛预备题。</p>
          <p v-if="!boundCount" class="empty-line">搜索题库前请先<a href="#oj-accounts">绑定 OJ 账号</a>。</p>
          <form class="catalog-search" @submit.prevent="catalog(1, true)">
            <label class="sr-only" for="catalog-query">搜索 OJ 比赛预备题库</label>
            <input id="catalog-query" v-model="keyword" placeholder="题号或题目标题" />
            <button type="submit" class="button secondary" :disabled="Boolean(busy)">搜索题库</button>
          </form>
          <div v-if="results" class="catalog-results">
            <label v-for="problem in results.items" :key="problem.id" class="catalog-item">
              <input v-model="selected" type="checkbox" :value="problem.id" :disabled="snapshot.pool.some((item) => item.id === problem.id)" />
              <span class="problem-number">P{{ problem.number }}</span><span>{{ problem.title }}</span>
              <span v-if="snapshot.pool.some((item) => item.id === problem.id)" class="subtle">已导入</span>
            </label>
            <p v-if="!results.items.length" class="empty-line">本页没有匹配的比赛预备题。</p>
            <div class="catalog-navigation">
              <div>
                <button type="button" class="text-button" :disabled="results.page <= 1 || Boolean(busy)" @click="catalog(results.page - 1)">上一页</button>
                <span>第 {{ results.page }} 页</span>
                <button type="button" class="text-button" :disabled="results.page * results.pageSize >= results.total || Boolean(busy)" @click="catalog(results.page + 1)">下一页</button>
              </div>
              <button class="button primary" type="button" :disabled="!selected.size || Boolean(busy)" @click="importSelected">导入所选 {{ selected.size }} 题</button>
            </div>
          </div>
        </section>

        <section class="panel">
          <div class="panel-heading"><h2>专用访问链接</h2></div>
          <p class="subtle link-note">每个入口都有固定链接，活动期间可以重复打开。</p>
          <div v-for="role in accessRoles" :key="role" class="invite-block">
            <label class="link-heading" :for="`access-link-${role}`">{{ roleNames[role] }}</label>
            <div class="link-value">
              <input :id="`access-link-${role}`" readonly :aria-label="`${roleNames[role]}访问链接`" :value="snapshot.links[role]" @focus="($event.target as HTMLInputElement).select()" />
              <button class="button secondary" type="button" :aria-label="`复制${roleNames[role]}链接`" @click="copy(role)">复制</button>
            </div>
          </div>
        </section>
      </div>
    </main>

    <div v-if="confirmation" class="modal-backdrop" @click.self="dismiss" @keydown.esc="dismiss">
      <section class="panel dialog-panel" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title">
        <h2 id="confirm-title">{{ confirmation.heading }}</h2><p>{{ confirmation.text }}</p>
        <div><button class="button secondary" type="button" @click="dismiss">取消</button><button class="button danger" type="button" @click="confirm">确认</button></div>
      </section>
    </div>
  </div>
</template>
