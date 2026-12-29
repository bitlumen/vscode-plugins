<script setup lang="ts">
import type { Lane, LaneLine } from '../src/git/types';
import { rowHeight } from './bridge';

defineProps<{ lane: Lane; merge: boolean; head: boolean }>();
const x = (col: number) => 14 + col * 15;
const color = (n: number) => 'var(--rail-' + (n % 7) + ')';
function curve(line: LaneLine): string {
  const a = x(line.from), b = x(line.to);
  const top = line.part === 'out' ? rowHeight / 2 : 0;
  const bottom = line.part === 'in' ? rowHeight / 2 : rowHeight;
  const mid = (top + bottom) / 2;
  return `M${a} ${top} C${a} ${mid} ${b} ${mid} ${b} ${bottom}`;
}
</script>
<template>
  <svg class="lane" aria-hidden="true" :height="rowHeight" width="100%">
    <path v-for="(line, i) in lane.lines" :key="i" :d="curve(line)" fill="none" stroke-width="1.8" :stroke="color(line.color)" />
    <circle v-if="head" :cx="x(lane.column)" :cy="rowHeight/2" r="8" :stroke="color(lane.color)" fill="none" />
    <circle :cx="x(lane.column)" :cy="rowHeight/2" :r="merge ? 5 : 4.3" :stroke="color(lane.color)" stroke-width="1.8"
      :fill="merge ? 'var(--panel)' : color(lane.color)" />
  </svg>
</template>
