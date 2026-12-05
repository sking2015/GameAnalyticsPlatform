<script setup lang="ts">
import { computed, onMounted, reactive, ref, shallowRef } from 'vue'
import { ElButton, ElDialog, ElTable, ElTableColumn } from 'element-plus'
import Analytics, { type Trace } from './Analytics.vue'
import FilterSelect from './FilterSelect.vue'

defineProps<{ signingOut: boolean; authError: string }>()
const emit = defineEmits<{ signOut: []; unauthorized: [] }>()

interface AdminConfig { games: string[]; time_zone: string; environment: string }
interface Summary {
  event_count: number
  anonymous_user_count: number
  session_count: number
  last_received_at: string | null
  from: string
  to: string
  from_local: string
  to_local: string
}
export interface EventRow {
  _id: string
  event_id: string
  timestamp: string
  received_at: string
  game_id: string
  event_name: string
  anonymous_id: string
  session_id: string
  sequence: number
  game_version: string
  platform: string
  properties: Record<string, unknown>
}
interface EventPage { items: EventRow[]; page: number; has_more: boolean }

const settings = shallowRef<AdminConfig>()
const view = ref<'events' | 'analytics'>('events')
const summary = shallowRef<Summary>()
const results = shallowRef<EventPage>()
const details = shallowRef<EventRow>()
const dialog = ref(false)
const busy = ref(false)
const ready = ref<boolean>()
const error = ref('')
type Session = { id: string; game: string; user?: string; platform: string }
const timeline = shallowRef<Session>()
const filters = reactive({
  game_id: [] as string[], event_name: [] as string[], anonymous_id: [] as string[],
  session_id: [] as string[], platform: [] as string[], from_local: '', to_local: '', game_version: '',
})
const optionFields = [
  { key: 'event_name', label: '事件名' },
  { key: 'anonymous_id', label: '匿名用户' },
  { key: 'session_id', label: '会话' },
  { key: 'platform', label: '平台' },
] as const
function addGameScope(query: URLSearchParams, games: string[]) {
  if (!games.length) query.set('all_games', 'true')
  for (const game of games) query.append('game_id', game)
}

const optionScope = computed(() => {
  const { game_id, from_local, to_local } = filters
  const query = new URLSearchParams({ from_local, to_local })
  addGameScope(query, game_id)
  return query.toString()
})
let applied = { ...filters }
const zone = computed(() => settings.value?.time_zone ?? 'Asia/Manila')
const dateFormat = computed(() => new Intl.DateTimeFormat('zh-CN', {
  timeZone: zone.value, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
}))
const format = (value?: string | null) => value ? dateFormat.value.format(new Date(value)) : '—'
const metrics = computed(() => [
  { title: '事件数', value: summary.value?.event_count },
  { title: '匿名用户数', value: summary.value?.anonymous_user_count },
  { title: '会话数', value: summary.value?.session_count },
])

async function request<T>(path: string): Promise<T> {
  const response = await fetch(import.meta.env.BASE_URL + path)
  if (!response.ok) {
    if (response.status === 401) {
      emit('unauthorized')
      throw new Error('请重新登录。')
    }
    const data = await response.json().catch(() => ({}))
    throw new Error(data.error ?? `请求失败 (HTTP ${response.status})`)
  }
  return response.json()
}

async function load(page: number | 'last' = 1, apply = true, session?: Session) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const health = fetch(`${import.meta.env.BASE_URL}health/ready`)
      .then(response => { ready.value = response.ok })
      .catch(() => { ready.value = false })
    try {
      if (!settings.value) {
        settings.value = await request<AdminConfig>('api/v1/admin/config')
        filters.game_id = settings.value.games.slice(0, 1)
      }
      const active = apply ? { ...filters } : applied
      const query = new URLSearchParams()
      if (active.game_version) query.set('game_version', active.game_version)
      if (settings.value) query.set('environment', settings.value.environment)
      if (active.from_local) query.set('from_local', active.from_local)
      if (active.to_local) query.set('to_local', active.to_local)
      addGameScope(query, active.game_id)
      for (const { key } of optionFields) {
        for (const value of active[key]) query.append(key, value)
      }
      const nextSummary = await request<Summary>(`api/v1/admin/summary?${query}`)
      query.delete('from_local')
      query.delete('to_local')
      query.set('from', nextSummary.from)
      query.set('to', nextSummary.to)
      query.set('page', String(page))
      query.set('page_size', '20')
      if (session) {
        query.delete('all_games')
        query.set('game_id', session.game)
        query.set('platform', session.platform)
        if (session.user) query.set('anonymous_id', session.user)
        else query.delete('anonymous_id')
        query.delete('session_id')
      }
      const path = session ? `sessions/${encodeURIComponent(session.id)}/events` : 'events'
      const nextPage = await request<EventPage>(`api/v1/admin/${path}?${query}`)
      if (apply && !active.from_local && !active.to_local && !filters.from_local && !filters.to_local) {
        filters.from_local = active.from_local = nextSummary.from_local
        filters.to_local = active.to_local = nextSummary.to_local
      }
      applied = active
      timeline.value = session
      summary.value = nextSummary
      results.value = nextPage
    } finally {
      await health
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '请求失败'
  } finally {
    busy.value = false
  }
}

function checkpointLabel(event: EventRow): string {
  if (event.event_name !== 'level_progress' && event.event_name !== 'level_event') return '—'
  const { checkpoint, progress, reward_id } = event.properties
  return [checkpoint, typeof progress === 'number' ? `进度 ${progress}` : undefined, reward_id]
    .filter(value => typeof value === 'string' && value.length > 0).join(' · ') || '—'
}

function inspect(event: EventRow) {
  details.value = event
  dialog.value = true
}

async function inspectTrace(trace: Trace) {
  view.value = 'events'
  filters.game_id = [trace.game]
  filters.event_name = []
  filters.platform = [trace.platform]
  filters.game_version = trace.version ?? ''
  filters.anonymous_id = [trace.user]
  filters.session_id = trace.session ? [trace.session] : []
  filters.from_local = trace.from
  filters.to_local = trace.to
  await load(1, true, trace.session ? { id: trace.session, game: trace.game, user: trace.user, platform: trace.platform } : undefined)
}

onMounted(() => { void load() })
</script>

<template>
  <header class="topbar">
    <div class="topbar-content">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true"><i></i><i></i><i></i></span>
        <div><h1>游戏数据看板</h1><span class="subtitle">Game Analytics</span></div>
      </div>
      <div class="status" role="status">
        <span v-if="settings" class="environment">{{ settings.environment === 'test' ? '测试环境' : '生产环境' }}</span>
        <span class="indicator" :class="{ up: ready === true, down: ready === false }"></span>
        {{ ready === undefined ? '检查服务' : ready ? '服务就绪' : '服务未就绪' }}
        <ElButton size="small" :loading="signingOut" @click="emit('signOut')">退出登录</ElButton>
      </div>
    </div>
  </header>
  <nav class="dashboard-nav" aria-label="看板模块">
    <button type="button" :class="{ active: view === 'events' }" @click="view = 'events'">事件查询</button>
    <button type="button" :class="{ active: view === 'analytics' }" :disabled="!settings" @click="view = 'analytics'">运营分析</button>
  </nav>
  <Analytics v-if="settings && view === 'analytics'" :games="settings.games" :time-zone="zone" :environment="settings.environment"
    @unauthorized="emit('unauthorized')" @trace="inspectTrace" @sample="inspect" />
  <main v-show="view === 'events'">
    <div class="overview">
      <div>
        <h2>事件概览</h2>
        <p>统计时区 {{ zone }}<span v-if="summary"> · {{ format(summary.from) }} 至 {{ format(summary.to) }}</span></p>
      </div>
      <ElButton type="primary" :loading="busy" @click="load()">刷新</ElButton>
    </div>
    <p v-if="authError" role="alert" class="error">{{ authError }}</p>
    <p v-if="error" role="alert" class="error">{{ error }}<span v-if="summary">。当前显示上次成功加载的数据。</span></p>
    <section class="metrics" aria-label="事件概览">
      <div v-for="metric in metrics" :key="metric.title" class="card">
        <span>{{ metric.title }}</span><strong>{{ metric.value?.toLocaleString('zh-CN') ?? '—' }}</strong>
      </div>
    </section>
    <section class="panel">
      <div class="panel-heading"><h2>筛选</h2><span>最近上报 {{ format(summary?.last_received_at) }}</span></div>
      <form class="filters" @submit.prevent="load()">
        <FilterSelect id="event-game" label="游戏" v-model:selected="filters.game_id" :choices="settings?.games"
          :disabled="busy || !settings" />
        <FilterSelect v-for="field in optionFields" :key="field.key" :id="`event-${field.key}`" :field="field.key"
          :label="field.label" v-model:selected="filters[field.key]" :scope="optionScope" :disabled="busy || !settings"
          @unauthorized="emit('unauthorized')" />
        <FilterSelect id="event-version" field="game_version" label="游戏版本" v-model="filters.game_version"
          :scope="optionScope" :disabled="busy || !settings" @unauthorized="emit('unauthorized')" />
        <label class="date">起始时间（含）<input v-model="filters.from_local" type="datetime-local" step="1" required :disabled="busy"></label>
        <label class="date">结束时间（不含）<input v-model="filters.to_local" type="datetime-local" step="1" required :disabled="busy"></label>
        <div class="form-action"><ElButton native-type="submit" :disabled="busy">应用筛选</ElButton></div>
      </form>
    </section>
    <section class="panel events">
      <div class="panel-heading">
        <div><h2>{{ timeline ? '会话时间线' : '事件列表' }}</h2><span v-if="timeline">{{ timeline.id }}</span></div>
        <ElButton v-if="timeline" :disabled="busy" @click="load(1, false)">返回事件列表</ElButton>
      </div>
      <ElTable :data="results?.items ?? []" row-key="_id" :empty-text="busy && !results ? '加载中…' : '暂无事件'">
        <ElTableColumn label="时间" min-width="173"><template #default="{ row }">{{ format(row.timestamp) }}</template></ElTableColumn>
        <ElTableColumn prop="game_id" label="游戏" min-width="125" show-overflow-tooltip />
        <ElTableColumn prop="platform" label="平台" min-width="100" show-overflow-tooltip />
        <ElTableColumn prop="event_name" label="事件" min-width="155" show-overflow-tooltip />
        <ElTableColumn prop="anonymous_id" label="匿名用户" min-width="111" show-overflow-tooltip />
        <ElTableColumn label="会话" min-width="119">
          <template #default="{ row }"><button class="link" type="button" :disabled="busy" :title="row.session_id" @click="load(1, false, { id: row.session_id, game: row.game_id, user: row.anonymous_id, platform: row.platform })">{{ row.session_id }}</button></template>
        </ElTableColumn>
        <ElTableColumn v-if="timeline" label="关内节点" min-width="165" show-overflow-tooltip>
          <template #default="{ row }">{{ checkpointLabel(row as EventRow) }}</template>
        </ElTableColumn>
        <ElTableColumn v-if="timeline" prop="sequence" label="序号" width="75" />
        <ElTableColumn prop="game_version" label="版本" width="85" show-overflow-tooltip />
        <ElTableColumn label="属性" width="74">
          <template #default="{ row }"><button class="link" type="button" @click="inspect(row as EventRow)">详情</button></template>
        </ElTableColumn>
      </ElTable>
      <div class="pagination">
        <span>第 {{ results?.page ?? 1 }} 页</span>
        <ElButton :disabled="busy || !results || results.page <= 1" @click="load(1, false, timeline)">首页</ElButton>
        <ElButton :disabled="busy || !results || results.page <= 1" @click="load((results?.page ?? 1) - 1, false, timeline)">上一页</ElButton>
        <ElButton :disabled="busy || !results?.has_more" @click="load((results?.page ?? 1) + 1, false, timeline)">下一页</ElButton>
        <ElButton :disabled="busy || !results?.has_more" @click="load('last', false, timeline)">最后一页</ElButton>
      </div>
    </section>
  </main>
    <ElDialog v-model="dialog" title="事件属性" width="min(560px, 92vw)" append-to-body>
      <template v-if="details">
        <p class="detail-label">{{ details.event_name }} · {{ details.event_id }}</p>
        <p class="detail-label">接收时间 {{ format(details.received_at) }} · 序号 {{ details.sequence }}</p>
        <pre>{{ JSON.stringify(details.properties, null, 2) }}</pre>
      </template>
    </ElDialog>
</template>
