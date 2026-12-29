<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { changePath, touches, type Row, type Scope } from '../src/git/types';
import type { Selection } from '../src/history/protocol';
import { fullDate, labels, send } from './bridge';
import Icon from './Icon.vue';

const props = defineProps<{
  value: Selection; selected: Row; scope?: Scope; pinned?: string; graph: boolean;
}>();
const emit = defineEmits<{ compare: []; parent: [id: string]; close: [] }>();
const all = ref(false);
const search = ref('');
const limit = ref(100);
const commit = computed(() => props.value.commit);
const parent = computed(() => commit.value.parents.includes(props.value.base));
const files = computed(() => {
  const needle = search.value.toLowerCase();
  const { changes, pair } = props.value;
  const list = !all.value && pair ? [{ change: pair, index: -1 }]
    : changes.map((change, index) => ({ change, index }));
  return list.filter(({ change, index }) =>
    (!props.scope || all.value || index === -1 || touches(change, props.scope, props.selected)) &&
    (!needle || [change.before, change.after].some(e => e?.path.toLowerCase().includes(needle))));
});
watch(() => props.value, () => {
  search.value = '';
  limit.value = 100;
  all.value = false;
});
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
        <div class="spacer"></div>
        <input v-if="value.changes.length > 5 || search" type="search" placeholder="筛选路径" aria-label="筛选变更文件" v-model="search" />
      </div>
      <div class="file-list">
        <div class="change" v-for="{change,index} in files.slice(0, limit)" :key="index">
          <span class="status" :class="change.status[0]" :title="labels[change.status[0]]">{{ change.status[0] }}</span>
          <button class="file-path" :title="'查看差异 · ' + changePath(change)" @click="action(index,'diff')">
            <span v-if="change.before && change.after && change.before.path !== change.after.path" class="old-path">
              {{ change.before.path }} → </span>{{ changePath(change) }}
          </button>
          <button title="打开历史版本" aria-label="打开历史版本" @click="action(index,'view')"><Icon name="file" /></button>
          <button title="与工作区比较" aria-label="与工作区比较" @click="action(index,'work')"><Icon name="editor" /></button>
          <button title="查看文件历史" aria-label="查看文件历史" @click="action(index,'history')"><Icon name="history" /></button>
        </div>
        <button class="link" v-if="files.length > limit" @click="limit += 100">继续显示（剩余 {{ files.length - limit }}）</button>
        <p class="empty" v-if="!files.length">{{ search ? '没有匹配的文件' : '当前比较范围无文件差异' }}</p>
      </div>
    </section>
  </div>
</template>
