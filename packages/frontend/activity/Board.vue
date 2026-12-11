<script setup lang="ts">
import BoardBalloon from './BoardBalloon.vue'
import CaseStrip from './CaseStrip.vue'
import { clockText, roleNames, teams, type BoardState } from './types'

defineProps<{ snapshot: BoardState; elapsed: number; online: boolean }>()
const titles = { unsubmitted: '未提交', running: '评测中', failed: '未通过', accepted: '已通过' }

function riseBalloon(element: Element) {
  if (!(element instanceof HTMLElement) || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
  const receipt = element.dataset.acceptedId
  if (!receipt) return
  const row = element.closest('.board-side')?.querySelector(`[data-attempt="${CSS.escape(receipt)}"]`)
  if (!row) return

  const start = (row.querySelector('.verdict-label') ?? row).getBoundingClientRect()
  const slot = element.getBoundingClientRect()
  const dx = start.left + start.width / 2 - slot.left - slot.width / 2
  const dy = start.top + start.height / 2 - slot.top - slot.height / 2
  const bend = (Math.random() < 0.5 ? -1 : 1) * Math.min(52, Math.abs(dy) * (0.12 + Math.random() * 0.09))
  element.style.setProperty('--launch-x', `${dx}px`)
  element.style.setProperty('--launch-y', `${dy}px`)
  element.style.setProperty('--bend', `${bend}px`)
  element.style.setProperty('--lean', `${Math.sign(bend) * 13}deg`)
  element.style.setProperty('--flight-time', `${Math.min(2050, 1400 + Math.abs(dy) * 0.55) + Math.random() * 120}ms`)
  element.classList.add('flying-balloon')
}

const time = (stamp: number) => new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(stamp)
</script>

<template>
  <main class="board-page" :class="{ 'board-idle': !snapshot.sides }">
    <h1 v-if="!snapshot.sides" class="idle-message">当前无比赛进行</h1>
    <template v-else>
      <div class="board-frame">
        <section class="board-clock" aria-label="比赛状态">
          <span class="board-wave">第 {{ snapshot.number }} 波</span>
          <template v-if="snapshot.phase === 'finished'">
            <h1 class="finished-message">比赛已结束</h1>
            <p class="winner-line" :data-team="snapshot.winner" role="status">
              <span v-if="snapshot.winner === 'a'" aria-hidden="true">←</span>{{ snapshot.winner && roleNames[snapshot.winner] }}获胜<span v-if="snapshot.winner === 'b'" aria-hidden="true">→</span>
            </p>
          </template>
          <template v-else><h1 class="running-time" aria-label="比赛用时">{{ clockText(elapsed) }}</h1><span class="live-label"><i></i>比赛进行中</span></template>
          <p v-if="!online" class="board-offline" role="status">正在重新连接</p>
        </section>

        <section v-for="team in teams" :key="team" class="board-side" :data-side="team" :data-team="team" :aria-label="roleNames[team]">
          <header class="team-title"><div><i></i><h2>{{ roleNames[team] }}</h2></div><p><strong>{{ snapshot.sides[team].problems.filter((problem) => problem.state === 'accepted').length }}</strong><span> / {{ snapshot.sides[team].problems.length }}</span></p></header>

          <div class="balloon-stage" aria-hidden="true">
            <TransitionGroup :key="snapshot.waveId ?? ''" tag="div" class="balloon-bundle" :css="false" move-class="balloon-shift" @enter="riseBalloon">
              <BoardBalloon v-for="problem in snapshot.sides[team].problems.filter((item) => item.state === 'accepted')"
                :key="problem.id" :problem="problem" />
            </TransitionGroup>
          </div>

          <div class="problem-tiles">
            <div v-for="problem in snapshot.sides[team].problems" :key="problem.id" class="problem-tile" :class="problem.state" :aria-label="`第 ${problem.label} 题 ${titles[problem.state]}`">
              <span>{{ problem.label }}</span><b v-if="problem.state === 'accepted'" aria-hidden="true">✓</b><b v-else-if="problem.state === 'failed'" aria-hidden="true">×</b><b v-else-if="problem.state === 'running'" aria-hidden="true">···</b>
            </div>
          </div>

          <div class="board-queue">
            <h3>提交队列</h3>
            <ol v-if="snapshot.sides[team].submissions.length">
              <li v-for="attempt in snapshot.sides[team].submissions" :key="attempt.id" :data-attempt="attempt.id">
                <span class="queue-problem">第 {{ attempt.label }} 题</span><CaseStrip :row="attempt" /><time>{{ time(attempt.createdAt) }}</time>
              </li>
            </ol>
            <p v-else>等待首次提交</p>
          </div>
        </section>
      </div>
    </template>
  </main>
</template>
