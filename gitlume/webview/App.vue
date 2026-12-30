<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, triggerRef, nextTick } from 'vue';
import type { Row, Reference } from '../src/git/types';
import type { PanelInfo, Selection, Update } from '../src/history/protocol';
import { date, fullDate, rowHeight, send } from './bridge';
import GraphLane from './GraphLane.vue';
import Details from './Details.vue';
import Icon from './Icon.vue';

const info = shallowRef<PanelInfo>();
const rows = shallowRef<Row[]>([]);
const selected = shallowRef<Row>();
const detail = shallowRef<Selection>();
const changeView = ref<'tree' | 'list'>('tree');
const scroller = ref<HTMLElement>();
const searchBox = ref<HTMLInputElement>();
const top = ref(0);
const height = ref(400);
const width = ref(1);
const size = ref(38);
const expanded = ref(true);
const filter = ref('');
const author = ref('');
const pinned = ref('');
const loading = ref(true);
const locating = ref(false);
const more = ref(false);
const stale = ref(false);
const notice = ref('');
const missing = ref('');
let seeking = false;
let frame: ResizeObserver | undefined;
const refMap = computed(() => {
  const map = new Map<string, Reference[]>();
  for (const r of info.value?.refs ?? []) {
    const group = map.get(r.id) ?? [];
    group.push(r);
    map.set(r.id, group);
  }
  return map;
});
const authors = computed(() => Array.from(new Set(rows.value.map(row => row.author))).sort());
const first = computed(() => Math.max(0, Math.floor(top.value / rowHeight) - 8));
const visible = computed(() => rows.value.slice(first.value, first.value + Math.ceil(height.value / rowHeight) + 17));
const tracks = computed(() => Math.max(30, width.value * 15 + 14) + 'px');
const graph = computed(() => info.value?.graph ?? false);
const needle = computed(() => filter.value.trim().toLocaleLowerCase());
const filtering = computed(() => Boolean(needle.value || author.value || info.value?.highlight));
const matches = (r: Row) => r.matchesPath !== false && (!author.value || author.value === r.author)
  && (!needle.value || (r.subject + '\n' + r.author + '\n' + r.id).toLocaleLowerCase().includes(needle.value));
const hits = computed(() => filtering.value ? rows.value.filter(matches).length : 0);
const comparison = computed(() => pinned.value && pinned.value !== selected.value?.id ? pinned.value : undefined);
const fullHash = computed(() => /^[a-f0-9]{7,64}$/i.test(needle.value));

function select(row: Row, base?: string) {
  expanded.value = true;
  detail.value = undefined;
  selected.value = row;
  send({ type: 'select', id: row.id, base: base ?? comparison.value });
}
function togglePin() {
  if (!selected.value) return;
  pinned.value = pinned.value === selected.value.id ? '' : selected.value.id;
  select(selected.value);
}
function clearPin() {
  pinned.value = '';
  if (selected.value) select(selected.value);
}
function setChangeView(mode: 'tree' | 'list') {
  changeView.value = mode;
  send({ type: 'changeView', mode });
}
function jump(index: number) {
  const row = rows.value[index];
  if (!row) return;
  select(row);
  const view = scroller.value;
  if (view && (index * rowHeight < view.scrollTop || (index + 1) * rowHeight > view.scrollTop + view.clientHeight)) {
    top.value = Math.max(0, index * rowHeight - view.clientHeight / 2 + rowHeight / 2);
    void nextTick(() => { view.scrollTop = top.value; });
  }
}
function nextHit(direction: number) {
  if (!rows.value.length || locating.value) return;
  const current = selected.value ? rows.value.indexOf(selected.value) : -1;
  for (let i = current + direction; i >= 0 && i < rows.value.length; i += direction) {
    if (matches(rows.value[i])) { jump(i); return; }
  }
  if (direction > 0 && more.value && filtering.value) {
    seeking = true;
    send({ type: 'more' });
    return;
  }
  const wrapped = direction > 0 ? rows.value.findIndex(matches) : rows.value.findLastIndex(matches);
  if (wrapped >= 0) jump(wrapped);
}
function find() {
  if (fullHash.value) send({ type: 'locate', id: needle.value });
  else nextHit(1);
}
function scroll() {
  const view = scroller.value;
  if (!view) return;
  top.value = view.scrollTop;
  if (view.scrollTop + view.clientHeight > view.scrollHeight - rowHeight * 4 && !loading.value && more.value) {
    send({ type: 'more' });
  }
}
function cancel() {
  seeking = false;
  send({ type: 'cancel' });
}
function keys(event: KeyboardEvent) {
  if ((event.ctrlKey || event.metaKey) && event.key === 'f') {
    event.preventDefault();
    searchBox.value?.select();
  } else if (event.key === 'Escape') {
    if (locating.value || seeking) cancel();
    else if (pinned.value) clearPin();
    else if (filter.value || author.value) { filter.value = ''; author.value = ''; }
    else expanded.value = false;
  }
}
function receive(event: MessageEvent<Update>) {
  const msg = event.data;
  switch (msg.type) {
    case 'init':
      info.value = msg.info;
      changeView.value = msg.info.changeView ?? 'tree';
      rows.value = [];
      selected.value = detail.value = undefined;
      width.value = 1;
      notice.value = missing.value = pinned.value = author.value = '';
      more.value = stale.value = seeking = false;
      top.value = 0;
      if (scroller.value) scroller.value.scrollTop = 0;
      break;
    case 'busy':
      loading.value = msg.loading;
      locating.value = msg.locating;
      if (msg.loading) notice.value = missing.value = '';
      else if (seeking) nextHit(1);
      break;
    case 'stale': stale.value = true; break;
    case 'page': {
      const previous = rows.value.length;
      for (const row of msg.items) {
        width.value = Math.max(width.value, row.lane?.width ?? 1);
        rows.value.push(row);
      }
      triggerRef(rows);
      more.value = msg.more;
      if (seeking) {
        const i = msg.items.findIndex(matches);
        if (i !== -1) { seeking = false; jump(previous + i); }
        else if (!msg.more) { seeking = false; nextHit(1); }
      }
      if (!selected.value && !locating.value && rows.value.length) select(rows.value[0]);
      break;
    }
    case 'changeView': changeView.value = msg.mode; break;
    case 'focus':
      if (msg.external) {
        seeking = false;
        filter.value = author.value = pinned.value = notice.value = missing.value = '';
      }
      jump(rows.value.findIndex(r => r.id === msg.id));
      break;
    case 'detail':
      if (msg.value.commit.id === selected.value?.id) detail.value = msg.value;
      break;
    case 'notice':
      seeking = false;
      notice.value = msg.message;
      missing.value = msg.target ?? '';
      break;
  }
}
function resize(event: PointerEvent) {
  const drag = (e: PointerEvent) => {
    size.value = Math.max(22, Math.min(72, 100 - e.clientY / window.innerHeight * 100));
  };
  const done = () => {
    window.removeEventListener('pointermove', drag);
    window.removeEventListener('pointerup', done);
    window.removeEventListener('pointercancel', done);
  };
  event.preventDefault();
  window.addEventListener('pointermove', drag);
  window.addEventListener('pointerup', done);
  window.addEventListener('pointercancel', done);
}
onMounted(() => {
  window.addEventListener('message', receive);
  window.addEventListener('keydown', keys);
  frame = new ResizeObserver(() => { height.value = scroller.value?.clientHeight ?? 400; });
  frame.observe(scroller.value!);
  send({ type: 'ready' });
});
onUnmounted(() => {
  window.removeEventListener('message', receive);
  window.removeEventListener('keydown', keys);
  frame?.disconnect();
});
</script>

<template>
  <main :class="{ graph }" :style="{ '--tracks': tracks, '--row-height': rowHeight + 'px' }">
    <header class="toolbar strip">
      <div class="name"><Icon :name="graph ? 'branch' : 'history'" /><strong>{{ graph ? '提交图' : '历史' }}</strong></div>
      <span class="breadcrumb" :title="info?.scope?.path || info?.repo">{{ info?.scope?.path || info?.repo }}</span>
      <select v-if="graph" class="ref-selector" :value="info?.ref" aria-label="选择分支或标签"
          @change="send({type:'branch',ref:($event.target as HTMLSelectElement).value})">
        <option value="">全部分支和标签</option>
        <option v-for="r in info?.refs" :key="r.full" :value="r.full">
          {{ r.kind === 'tag' ? '标签 · ' : r.kind === 'remote' ? '远端 · ' : '' }}{{ r.label }}
        </option>
      </select>
      <span v-else-if="info?.branch" class="branch-label"><Icon name="branch" />{{ info.branch }}</span>
      <div class="spacer"></div>
      <button v-if="graph" aria-label="高亮路径" title="按路径高亮提交" @click="send({type:'choosePath'})"><Icon name="folder" /></button>
      <button @click="send({type:'refresh'})" :title="stale ? '分支已更新，点击刷新' : '刷新'" aria-label="刷新" :class="{ dot:stale }">
        <Icon name="refresh" /><span v-if="stale" class="link-text">有更新</span>
      </button>
    </header>
    <div class="filters strip">
      <label class="search"><Icon name="search" />
        <input ref="searchBox" type="search" v-model="filter" @input="seeking=false" @keydown.enter.prevent="find"
          aria-label="搜索提交" placeholder="搜索说明、作者或提交 ID" />
      </label>
      <select v-model="author" aria-label="按作者高亮" class="author-select" @change="seeking=false">
        <option value="">全部作者</option>
        <option v-for="name in authors" :key="name" :value="name">{{ name }}</option>
      </select>
      <div v-if="filtering" class="hit-controls">
        <span class="muted">{{ hits }} 匹配</span>
        <button title="上个匹配" aria-label="上个匹配" @click="nextHit(-1)"><Icon name="up" /></button>
        <button title="下个匹配，必要时继续加载" aria-label="下个匹配" @click="nextHit(1)"><Icon name="down" /></button>
      </div>
      <div class="spacer"></div>
      <span class="muted total">{{ rows.length.toLocaleString() }} 条提交</span>
    </div>
    <div v-if="pinned || info?.highlight || locating || seeking || notice" class="notice strip" role="status">
      <button class="pill" v-if="info?.highlight" @click="send({type:'clearPath'})" title="取消路径高亮">
        <Icon name="folder" />{{ info.highlight }}<Icon name="close" />
      </button>
      <button class="pill" v-if="pinned" @click="clearPin" title="清除比较基准">
        <Icon name="compare" />基准 {{ pinned.slice(0, 8) }}<Icon name="close" />
      </button>
      <span v-if="pinned && !comparison" class="muted">选择另一条提交以比较</span>
      <template v-if="locating || seeking"><span>正在查找…</span><button class="link" @click="cancel">取消</button></template>
      <template v-if="notice">
        <span>{{ notice }}</span>
        <button v-if="missing" class="link" @click="send({type:'locate', id:missing, all:true})">查看全部分支</button>
        <button aria-label="关闭提示" @click="notice=''"><Icon name="close" /></button>
      </template>
    </div>
    <div class="progress" :class="{ running: loading }"></div>
    <div class="row table-head" aria-hidden="true">
      <span class="track-title">{{ graph ? '关系' : '' }}</span>
      <span>提交说明</span><span class="who">作者</span><span class="when">日期</span><span class="hash">提交 ID</span>
    </div>
    <div class="scroll" ref="scroller" tabindex="0" role="listbox" aria-label="提交列表" @scroll.passive="scroll"
      @keydown.down.self.prevent="jump((selected ? rows.indexOf(selected) : -1) + 1)"
      @keydown.up.self.prevent="jump((selected ? rows.indexOf(selected) : 1) - 1)"
      @keydown.enter.self.prevent="selected && select(selected)">
      <div class="virtual" :style="{ height: rows.length * rowHeight + 'px' }">
        <div v-for="(r,i) in visible" :key="r.id" class="row item" role="option" :aria-selected="r.id === selected?.id"
          :class="{ selected:r.id===selected?.id, dim:filtering && !matches(r), hit:filtering && matches(r), base:r.id===pinned }"
          :style="{ top:(first + i)*rowHeight+'px' }" @click="select(r)">
          <GraphLane v-if="r.lane" :lane="r.lane" :merge="r.parents.length>1" :head="!!refMap.get(r.id)?.some(t=>t.kind==='head')" />
          <span v-else class="timeline-node"></span>
          <div class="topic" :title="r.subject">
            <span v-for="tag in refMap.get(r.id)?.slice(0,3)" :key="tag.full" :class="['tag',tag.kind]" :title="tag.full">{{ tag.label }}</span>
            <span v-if="(refMap.get(r.id)?.length || 0)>3" class="tag extra" :title="refMap.get(r.id)?.map(t=>t.label).join(', ')">
              +{{ (refMap.get(r.id)?.length || 0) - 3 }}
            </span>
            <span class="subject">{{ r.subject || '无提交说明' }}</span>
          </div>
          <span class="who" :title="r.author">{{ r.author }}</span>
          <time class="when" :title="fullDate(r.time)">{{ date(r.time) }}</time>
          <code class="hash" :title="r.id">{{ r.id.slice(0,8) }}</code>
        </div>
      </div>
      <div class="foot">
        <span v-if="loading">读取中…</span>
        <button v-else-if="more" class="link" @click="send({type:'more'})">加载更多提交</button>
        <span v-else-if="rows.length">已到末尾</span>
        <span v-else-if="!notice">暂无记录</span>
      </div>
    </div>
    <section v-if="expanded && selected" class="inspector" :style="{ height:size+'vh' }">
      <div class="resize" @pointerdown="resize" title="拖动调整高度"></div>
      <Details v-if="detail" :value="detail" :selected="selected" :scope="info?.scope" :pinned="pinned" :graph="graph"
        :change-view="changeView" @view="setChangeView"
        @compare="togglePin" @parent="id => {pinned = ''; if(selected)select(selected,id)}" @close="expanded=false" />
      <div v-else class="empty">{{ notice || '正在读取提交详情…' }}</div>
    </section>
  </main>
</template>
