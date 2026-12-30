<script setup lang="ts">
const paths = {
  refresh: 'M3 10a9 9 0 0 1 15-5l3 3M21 3v5h-5 M21 14a9 9 0 0 1-15 5l-3-3M3 21v-5h5',
  branch: 'M6 9v6m0-6a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm0 6a3 3 0 1 0 0 6 3 3 0 0 0 0-6Zm12-6a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM6 15c0-5 12 0 12-6',
  commit: 'M2 12h5m10 0h5M7 12a5 5 0 1 1 10 0 5 5 0 0 1-10 0',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6',
  folder: 'M3 5h7l2 3h9v11H3z',
  list: 'M3 6h2m4 0h12M3 12h2m4 0h12M3 18h2m4 0h12',
  tree: 'M3 4h8m-5 0v14h5M6 11h5m3-2h7v4h-7zM14 16h7v4h-7z',
  collapse: 'M3 16V3h13M8 8h13v13H8zM11 14.5h7',
  expand: 'M3 16V3h13M8 8h13v13H8zM11 14.5h7m-3.5-3.5v7',
  history: 'M3 12a9 9 0 1 0 3-6L3 9M3 4v5h5M12 7v5l4 2',
  compare: 'M4 4h13l3 3-3 3M20 7H9M20 20H7l-3-3 3-3M4 17h11',
  copy: 'M9 9h11v12H9zM5 15H3V3h11v2',
  up: 'm6 15 6-6 6 6',
  down: 'm6 9 6 6 6-6',
  close: 'm6 6 12 12M18 6 6 18',
  file: 'M6 3h8l5 5v13H6zM14 3v6h5M9 13h7M9 17h5',
  editor: 'M3 4h18v13H3zM8 21h8M12 17v4',
  arrow: 'M4 12h15m-6-6 6 6-6 6',
  filter: 'M3 5h18M6 12h12m-9 7h6',
};
defineProps<{ name: keyof typeof paths }>();
</script>

<template>
  <svg class="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
       stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
    <path :d="paths[name]" />
  </svg>
</template>
