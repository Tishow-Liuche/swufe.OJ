<script setup lang="ts">
import { verdictText, type Attempt } from './types'
defineProps<{ row: Attempt }>()
</script>

<template>
  <div class="verdict">
    <div v-if="row.cases.length" class="case-strip" role="img" :aria-label="`已返回 ${row.cases.length} 个测试点，通过 ${row.cases.filter((item) => item.accepted).length} 个`">
      <span v-for="item in row.cases" :key="item.index" :class="{ pass: item.accepted }" :title="`测试点 ${item.index} ${item.accepted ? '通过' : '未通过'}`"></span>
    </div>
    <span class="verdict-label" :class="{ pass: row.status === 'ACCEPTED', fail: row.reason }">{{ verdictText(row) }}</span>
  </div>
</template>
