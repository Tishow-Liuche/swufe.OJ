<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { balloonHeight, balloonSaturation, balloonWidth, mountBalloon } from './balloon-renderer'
import type { ProblemStatus } from './types'

const { problem } = defineProps<{ problem: ProblemStatus }>()
const between = (low: number, high: number) => low + Math.random() * (high - low)

// A golden-ratio step spaces consecutive OJ numbers around the same colour wheel for both teams.
const tone = (Math.imul(problem.number, 0x9e3779b1) >>> 0) / 2 ** 32
const hue = (tone * 360 + 16) % 360
const lightness = (62 + (problem.number % 4) * 2) / 100
const appearance = {
  '--balloon-color': `hsl(${hue} ${balloonSaturation * 100}% ${lightness * 100}%)`,
  '--rest-tilt': `${between(-11, 11)}deg`,
  '--rest-lift': `${between(-11, 1)}px`,
  '--drift-time': `${between(4.8, 7.6)}s`,
  '--drift-delay': `${-between(0, 7.6)}s`,
}

function breeze() {
  const direction = Math.random() < 0.5 ? -1 : 1
  return {
    '--sway-out': `${direction * between(5, 10)}px`,
    '--sway-back': `${-direction * between(3, 8)}px`,
    '--bob-up': `${-between(3, 7)}px`,
    '--bob-down': `${between(2, 5)}px`,
    '--turn': `${direction * between(4, 9)}deg`,
  }
}
const wind = ref(breeze())
const surface = ref<HTMLCanvasElement | null>(null)
const modelReady = ref(false)
let stopDrawing: (() => void) | undefined

onMounted(() => {
  if (surface.value) stopDrawing = mountBalloon(surface.value, hue, lightness, (ready) => { modelReady.value = ready })
})
onUnmounted(() => stopDrawing?.())

function finishFlight(event: AnimationEvent) {
  if (event.animationName === 'balloon-rise') {
    (event.currentTarget as HTMLElement).parentElement?.classList.remove('flying-balloon')
  }
}
</script>

<template>
  <span class="balloon-slot" :data-balloon-problem="problem.id" :data-accepted-id="problem.firstAcceptedId" :style="[appearance, wind]">
    <span class="balloon-carrier" @animationend.self="finishFlight" @animationcancel.self="finishFlight">
      <span class="balloon-mark" :class="{ 'has-model': modelReady }" @animationiteration.self="wind = breeze()">
        <span class="balloon-fallback"></span>
        <canvas ref="surface" class="balloon-surface" :width="balloonWidth" :height="balloonHeight"></canvas>
      </span>
    </span>
  </span>
</template>
