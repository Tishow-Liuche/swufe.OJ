<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { basicSetup } from 'codemirror'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { cpp } from '@codemirror/lang-cpp'
import { java } from '@codemirror/lang-java'
import { python } from '@codemirror/lang-python'
import { oneDark } from '@codemirror/theme-one-dark'
import 'katex/dist/katex.min.css'
import { renderStatement } from '../src/utils/statement-render'
import { sourceSizeError } from '../src/utils/source-size'
import { editorIndentation } from '../src/utils/editor-indentation'
import { api, ApiError, errorText } from './api'
import CaseStrip from './CaseStrip.vue'
import { clockText, roleNames, type Receipt, type Team, type TeamState } from './types'

const props = defineProps<{ team: Team; snapshot: TeamState; elapsed: number; online: boolean }>()
const emit = defineEmits<{ refresh: [] }>()
const selectedId = ref('')
const language = ref('cpp')
const editorRoot = ref<HTMLElement | null>(null)
const statementScroll = ref<HTMLElement | null>(null)
const error = ref('')
const feedback = ref('')
const busy = ref(false)
let editor: EditorView | null = null
let draftTimer: number | undefined
let pendingDraft: { key: string; code: string } | undefined
let unconfirmed: { waveId: string; problemId: string; language: string; sourceCode: string; requestId: string } | undefined

const languageNames: Record<string, string> = { cpp: 'C++', c: 'C', python: 'Python', java: 'Java' }
const modes = { cpp, c: cpp, python, java }
const problem = computed(() => props.snapshot.problems.find((item) => item.id === selectedId.value))
const attempts = computed(() => props.snapshot.side?.submissions.filter((item) => item.problemId === selectedId.value) ?? [])

watch(() => props.snapshot.waveId, () => {
  selectedId.value = props.snapshot.problems[0]?.id ?? ''
  error.value = ''
  feedback.value = ''
}, { immediate: true })

watch(selectedId, () => {
  if (problem.value && !problem.value.languages.includes(language.value)) language.value = problem.value.languages[0]
  if (statementScroll.value) statementScroll.value.scrollTop = 0
  error.value = ''
  feedback.value = ''
})

function saveDraft() {
  window.clearTimeout(draftTimer)
  if (!pendingDraft) return
  try { localStorage.setItem(pendingDraft.key, pendingDraft.code) } catch { }
  pendingDraft = undefined
}

function getDraft(key: string) {
  try { return localStorage.getItem(key) ?? '' } catch { return '' }
}

watch([editorRoot, () => props.snapshot.waveId, selectedId, language], ([root, waveId, problemId, lang]) => {
  saveDraft()
  if (!root || !waveId || !problemId) { editor?.destroy(); editor = null; return }
  const key = `swufe-activity:draft:${waveId}:${props.team}:${problemId}:${lang}`
  const mode = modes[lang as keyof typeof modes] ?? cpp
  const state = EditorState.create({ doc: getDraft(key), extensions: [
    basicSetup, mode(), oneDark, editorIndentation,
    EditorView.contentAttributes.of({ 'aria-label': '代码编辑器' }),
    EditorView.updateListener.of((update) => {
      if (!update.docChanged) return
      pendingDraft = { key, code: update.state.doc.toString() }
      window.clearTimeout(draftTimer)
      draftTimer = window.setTimeout(saveDraft, 220)
    }),
  ] })
  if (editor && editor.dom.parentElement === root) editor.setState(state)
  else { editor?.destroy(); editor = new EditorView({ state, parent: root }) }
}, { flush: 'post' })

function renderAtOj(markdown: string) {
  const template = document.createElement('template')
  template.innerHTML = renderStatement(markdown)
  for (const node of template.content.querySelectorAll('img[src], a[href]')) {
    const attr = node.tagName === 'IMG' ? 'src' : 'href'
    const value = node.getAttribute(attr)
    if (!value || value.startsWith('#') || /^[a-z]+:/i.test(value)) continue
    try { node.setAttribute(attr, new URL(value, props.snapshot.ojOrigin).href) } catch { node.removeAttribute(attr) }
  }
  return template.innerHTML
}

const statement = computed(() => {
  const item = problem.value
  if (!item) return { main: '', sections: [] }
  return { main: renderAtOj(item.description), sections: [
    ['输入格式', item.inputFormat], ['输出格式', item.outputFormat], ['数据范围', item.dataRange], ['提示', item.hint],
  ].filter(([, text]) => text.trim() && !item.description.includes(text.trim())).map(([label, text]) => ({ label, html: renderAtOj(text) })) }
})

async function submit() {
  const { waveId, canSubmit } = props.snapshot
  if (!editor || !waveId || !problem.value || !canSubmit || busy.value) return
  const sourceCode = editor.state.doc.toString()
  error.value = !sourceCode.trim() ? '请先输入代码。' : sourceSizeError(sourceCode) || ''
  feedback.value = ''
  if (error.value) return
  const request = { waveId, problemId: problem.value.id, language: language.value, sourceCode }
  const same = unconfirmed && unconfirmed.waveId === waveId && unconfirmed.problemId === request.problemId
    && unconfirmed.language === request.language && unconfirmed.sourceCode === sourceCode
  const payload = { ...request, requestId: same && unconfirmed ? unconfirmed.requestId : crypto.randomUUID() }
  busy.value = true
  saveDraft()
  try {
    const receipt = await api<Receipt>(`${props.team}/submit`, payload)
    unconfirmed = undefined
    if (receipt.reason) error.value = receipt.reason
    else feedback.value = receipt.id ? '已提交评测。' : '提交正在发送。'
    emit('refresh')
  } catch (e) {
    if (e instanceof ApiError && e.status >= 500) unconfirmed = payload
    error.value = errorText(e)
  } finally { busy.value = false }
}

window.addEventListener('pagehide', saveDraft)
onUnmounted(() => {
  window.removeEventListener('pagehide', saveDraft)
  saveDraft()
  editor?.destroy()
})
</script>

<template>
  <div class="team-page" :data-team="team">
    <header class="app-header">
      <div class="header-content">
        <div class="header-brand"><span class="brand-mark" aria-hidden="true"><i></i><i></i></span><span>双队闯关</span><span class="team-badge">{{ roleNames[team] }}</span></div>
        <div v-if="snapshot.waveId" class="team-time"><span>第 {{ snapshot.number }} 波</span><b>{{ snapshot.phase === 'finished' ? '比赛已结束' : clockText(elapsed) }}</b></div>
      </div>
    </header>

    <main v-if="!problem" class="team-wait"><h1>当前无比赛进行</h1><p>赛题将在管理员开始本波后显示。</p></main>
    <main v-else class="team-workbench">
      <div class="team-problem-menu" aria-label="本波赛题">
        <button v-for="item in snapshot.problems" :key="item.id" type="button" :aria-pressed="selectedId === item.id"
          :class="{ selected: selectedId === item.id }" @click="selectedId = item.id"><span>{{ item.label }}</span>{{ item.title }}<b v-if="snapshot.side?.problems.find((entry) => entry.id === item.id)?.state === 'accepted'" aria-label="已通过">✓</b></button>
      </div>

      <div class="team-split">
        <article ref="statementScroll" class="panel statement-panel" aria-label="题面">
          <div class="statement-heading"><span class="problem-number">P{{ problem.number }}</span><h1>{{ problem.title }}</h1></div>
          <div class="problem-meta"><span>时间限制 {{ problem.timeLimit }} ms</span><span>内存限制 {{ problem.memoryLimit }} MB</span></div>
          <div class="markdown" v-html="statement.main"></div>
          <section v-for="section in statement.sections" :key="section.label"><h2>{{ section.label }}</h2><div class="markdown" v-html="section.html"></div></section>
          <section v-if="(problem.sampleInput || problem.sampleOutput) && !(problem.sampleInput && problem.sampleOutput && problem.description.includes(problem.sampleInput.trim()) && problem.description.includes(problem.sampleOutput.trim()))">
            <h2>样例</h2><div class="samples"><div v-if="problem.sampleInput"><h3>输入</h3><pre>{{ problem.sampleInput }}</pre></div><div v-if="problem.sampleOutput"><h3>输出</h3><pre>{{ problem.sampleOutput }}</pre></div></div>
          </section>
        </article>

        <section class="panel editor-panel" aria-label="答题与提交">
          <div class="editor-heading"><h2>代码编辑器</h2><div><label class="sr-only" for="activity-language">编程语言</label><select id="activity-language" v-model="language"><option v-for="lang in problem.languages" :key="lang" :value="lang">{{ languageNames[lang] }}</option></select><button class="button primary" :disabled="busy || !snapshot.canSubmit || !online" type="button" @click="submit">{{ busy ? '正在发送…' : '提交评测' }}</button></div></div>
          <div ref="editorRoot" class="editor-root"></div>
          <p v-if="!online || !snapshot.accountReady || error || feedback" class="feedback editor-feedback" :class="{ error: !online || !snapshot.accountReady || error }" role="status">{{ !online ? '活动连接暂时中断。' : !snapshot.accountReady ? '请联系管理员确认本队账号。' : error || feedback }}</p>
          <div class="my-attempts"><h3>本题提交</h3>
            <p v-if="!attempts.length" class="subtle">暂无提交</p>
            <ol v-else><li v-for="attempt in attempts" :key="attempt.id"><CaseStrip :row="attempt" /><details v-if="attempt.diagnostic"><summary>编译输出</summary><pre>{{ attempt.diagnostic }}</pre></details></li></ol>
          </div>
        </section>
      </div>
    </main>
  </div>
</template>
