<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { touches, type Row, type Scope } from '../src/git/types';
import type { Selection } from '../src/history/protocol';
import { fullDate, labels, send } from './bridge';
import { fileRow, treeRows, visibleRows } from './changes';
import Icon from './Icon.vue';

const props = defineProps<{
  value: Selection; selected: Row; scope?: Scope; pinned?: string; graph: boolean; changeView: 'tree' | 'list';
}>();
const emit = defineEmits<{ compare: []; parent: [id: string]; close: []; view: [mode: 'tree' | 'list'] }>();
const all = ref(false);
const search = ref('');
const limit = ref(100);
const fileList = ref<HTMLElement>();
const tree = computed(() => props.changeView === 'tree');
const commit = computed(() => props.value.commit);
const parent = computed(() => commit.value.parents.includes(props.value.base));
const scopeFiles = computed(() => {
  const { changes, pair } = props.value;
  if (!all.value && pair) return [fileRow(pair, -1)];
  const files = [];
  for (const [index, change] of changes.entries()) {
    if (!props.scope || all.value || touches(change, props.scope, props.selected)) files.push(fileRow(change, index));
  }
  return files;
});
const files = computed(() => {
  const query = search.value.toLowerCase();
  return query ? scopeFiles.value.filter(file =>
    file.path.toLowerCase().includes(query) || file.previous?.toLowerCase().includes(query)) : scopeFiles.value;
});
const branches = computed(() => treeRows(files.value));
const folders = computed(() => branches.value.filter(row => row.kind === 'folder'));
// Searching expands the matching ancestors without changing the user's normal folds.
const normalFolds = ref(new Set<string>());
const searchFolds = ref(new Set<string>());
const folds = computed(() => search.value ? searchFolds.value : normalFolds.value);
const collapsed = computed(() => folders.value.length > 0 && folders.value.every(row => folds.value.has(row.path)));
const rows = computed(() => tree.value ? visibleRows(branches.value, folds.value) : files.value);
const page = computed(() => rows.value.slice(0, limit.value));
watch([search, all, tree], () => {
  if (fileList.value) fileList.value.scrollTop = 0;
});
watch(search, () => searchFolds.value.clear());
watch(() => props.value, () => {
  search.value = '';
  normalFolds.value.clear();
  searchFolds.value.clear();
  limit.value = 100;
  all.value = false;
});
function toggle(path: string) {
  if (!folds.value.delete(path)) folds.value.add(path);
}
function toggleFolders() {
  if (collapsed.value) folds.value.clear();
  else for (const row of folders.value) folds.value.add(row.path);
  if (fileList.value) fileList.value.scrollTop = 0;
}
function focusRow(position: number) {
  void nextTick(() => fileList.value?.querySelector<HTMLButtonElement>(`[data-position="${position}"]`)?.focus());
}
function loadMore() {
  const next = limit.value;
  limit.value += 100;
  focusRow(next);
}
function navigate(event: KeyboardEvent) {
  if (!(event.target instanceof HTMLButtonElement) || !event.target.hasAttribute('data-position') ||
      event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
  const position = Number(event.target.dataset.position);
  const row = page.value[position];
  if (!row) return;
  switch (event.key) {
    case 'ArrowDown':
      if (position + 1 === limit.value && rows.value.length > limit.value) loadMore();
      else focusRow(position + 1);
      break;
    case 'ArrowUp': focusRow(position - 1); break;
    case 'Home': focusRow(0); break;
    case 'End': focusRow(page.value.length - 1); break;
    case 'ArrowRight':
      if (row.kind !== 'folder') return;
      if (folds.value.has(row.path)) toggle(row.path);
      else if (position + 1 === limit.value) loadMore();
      else focusRow(position + 1);
      break;
    case 'ArrowLeft':
      if (row.kind === 'folder' && !folds.value.has(row.path)) toggle(row.path);
      else if (row.depth) focusRow(page.value.slice(0, position).findLastIndex(item => item.depth < row.depth));
      break;
    default: return;
  }
  event.preventDefault();
}
function action(index: number, action: 'diff' | 'work' | 'view' | 'history') {
  send({ type: 'change', id: commit.value.id, base: props.value.base, index, action });
}
</script>

<template>
  <div class="detail-toolbar strip">
    <span class="section-title">提交详情</span>
    <button class="copy" title="复制完整提交 ID" :aria-label="'复制 ' + commit.id" @click="send({ type:'copy', id:commit.id })">
      <code>{{ commit.id.slice(0, 10) }}</code><Icon name="copy" />
    </button>
    <button v-if="!graph" @click="send({type:'graph', id:commit.id})" title="在提交图中定位"><Icon name="branch" />提交图</button>
    <button class="pin" :class="{ on: pinned === commit.id }" @click="emit('compare')" title="设为比较基准，再选择另一条提交">
      <Icon name="compare" />{{ pinned === commit.id ? '取消基准' : '设为基准' }}
    </button>
    <div class="spacer"></div>
    <button aria-label="收起详情" title="收起详情" @click="emit('close')"><Icon name="close" /></button>
  </div>
  <div class="details">
    <section class="summary" aria-label="提交说明">
      <div class="author-line">
        <span class="avatar">{{ commit.author.slice(0, 1).toUpperCase() || '?' }}</span>
        <div><strong>{{ commit.author }}</strong><div class="muted">{{ fullDate(commit.time) }}</div></div>
      </div>
      <h2>{{ commit.subject || '无提交说明' }}</h2>
      <pre v-if="value.message && value.message !== commit.subject">{{ value.message.startsWith(commit.subject)
        ? value.message.slice(commit.subject.length).trimStart() : value.message }}</pre>
      <div class="meta"><span>提交</span><code>{{ commit.id }}</code></div>
      <div class="meta"><span>基准</span>
        <select v-if="commit.parents.length > 1" :value="value.base" aria-label="选择父提交"
          @change="emit('parent', ($event.target as HTMLSelectElement).value)">
          <option v-if="!parent" :value="value.base">指定版本 {{ value.base.slice(0, 10) }}</option>
          <option v-for="(id, i) in commit.parents" :key="id" :value="id">父提交 {{ i + 1 }} · {{ id.slice(0, 10) }}</option>
        </select>
        <code v-else>{{ value.base ? (parent ? '父提交 ' : '指定版本 ') + value.base.slice(0, 10) : '空树（首次提交）' }}</code>
      </div>
    </section>
    <section class="changes" aria-label="变更文件">
      <div class="changes-top strip">
        <strong>变更文件</strong><span class="count">{{ files.length }}</span>
        <button v-if="scope" @click="all = !all" class="link">{{ all ? '仅当前路径' : '显示全部' }}</button>
        <div class="view-tools">
          <button :aria-label="tree ? '以列表查看' : '以树形查看'"
              :title="tree ? '以列表查看 (View as List)' : '以树形查看 (View as Tree)'"
              @click="emit('view', tree ? 'list' : 'tree')">
            <Icon :name="tree ? 'list' : 'tree'" />
          </button>
          <button v-if="tree" :disabled="!folders.length" :aria-label="collapsed ? '全部展开' : '全部折叠'"
              :title="collapsed ? '全部展开' : '全部折叠'" @click="toggleFolders">
            <Icon :name="collapsed ? 'expand' : 'collapse'" />
          </button>
        </div>
        <input type="search" placeholder="筛选路径" aria-label="筛选变更文件" v-model="search"
          @keydown.esc.stop.prevent="search = ''" />
      </div>
      <div ref="fileList" class="file-list" @keydown="navigate">
        <template v-for="(row, i) in page" :key="row.kind === 'folder' ? row.path : row.index">
          <button v-if="row.kind === 'folder'" class="folder-row" :style="{ '--depth': row.depth }" :data-position="i"
              :title="row.path" :aria-expanded="!folds.has(row.path)" @click="toggle(row.path)"
              :aria-label="row.path + ' · ' + row.count + ' 个变更文件'">
            <Icon name="down" /><Icon name="folder" />
            <bdi>{{ row.name }}</bdi><span class="count">{{ row.count }}</span>
          </button>
          <div v-else class="change" :style="{ '--depth': row.depth }">
            <span class="status" :class="row.status" :title="labels[row.status]">{{ row.status }}</span>
            <button class="file-path" :title="'查看差异 · ' + row.path" :data-position="i"
                :aria-label="'查看差异 · ' + labels[row.status] + ' · ' + (row.previous ? row.previous + ' → ' : '') + row.path"
                @click="action(row.index,'diff')">
              <span v-if="row.previous" class="old-path"><bdi>{{ row.previous }}</bdi> → </span><bdi>{{ tree && !row.previous ? row.name : row.path }}</bdi>
            </button>
            <button title="打开历史版本" aria-label="打开历史版本" :aria-description="row.path" @click="action(row.index,'view')"><Icon name="file" /></button>
            <button title="与工作区比较" aria-label="与工作区比较" :aria-description="row.path" @click="action(row.index,'work')"><Icon name="editor" /></button>
            <button title="查看文件历史" aria-label="查看文件历史" :aria-description="row.path" @click="action(row.index,'history')"><Icon name="history" /></button>
          </div>
        </template>
        <button class="link" v-if="rows.length > limit" @click="loadMore">继续显示（剩余 {{ rows.length - limit }} 行）</button>
        <p class="empty" v-if="!files.length">{{ search ? '没有匹配的文件' : '当前比较范围无文件差异' }}</p>
      </div>
    </section>
  </div>
</template>
