<script setup lang="ts">
import { computed, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import { ElButton, ElDialog, ElOption, ElSelect, ElTable, ElTableColumn } from 'element-plus'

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
interface EventRow {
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
  properties: Record<string, unknown>
}
interface EventPage { items: EventRow[]; page: number; has_more: boolean }

const settings = shallowRef<AdminConfig>()
const summary = shallowRef<Summary>()
const results = shallowRef<EventPage>()
const details = shallowRef<EventRow>()
const dialog = ref(false)
const busy = ref(false)
const ready = ref<boolean>()
const error = ref('')
type Session = { id: string; game: string }
const timeline = shallowRef<Session>()
const filters = reactive({ game_id: '', event_name: '', anonymous_id: '', session_id: '', from_local: '', to_local: '' })
const optionFields = [
  { key: 'event_name', label: '事件名' },
  { key: 'anonymous_id', label: '匿名用户' },
  { key: 'session_id', label: '会话' },
] as const
type OptionField = typeof optionFields[number]['key']
const options = reactive({
  event_name: { values: [] as string[], loading: false, error: false },
  anonymous_id: { values: [] as string[], loading: false, error: false },
  session_id: { values: [] as string[], loading: false, error: false },
})
const optionRequests = new Map<OptionField, AbortController>()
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

async function request<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, { signal })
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

async function loadOptions(field: OptionField, search = '') {
  optionRequests.get(field)?.abort()
  const controller = new AbortController()
  optionRequests.set(field, controller)
  const state = options[field]
  state.loading = true
  state.error = false
  const { game_id, from_local, to_local } = filters
  const query = new URLSearchParams({ field, from_local, to_local, search: search.trim() })
  query.set(game_id ? 'game_id' : 'all_games', game_id || 'true')
  try {
    const { values } = await request<{ values: string[] }>(`/api/v1/admin/filter-values?${query}`, controller.signal)
    if (!controller.signal.aborted) state.values = values
  } catch {
    if (!controller.signal.aborted) {
      state.values = []
      state.error = true
    }
  } finally {
    if (optionRequests.get(field) === controller) {
      optionRequests.delete(field)
      state.loading = false
    }
  }
}

watch(() => filters.game_id, () => {
  for (const { key } of optionFields) filters[key] = ''
})

watch(() => [filters.game_id, filters.from_local, filters.to_local], () => {
  for (const { key } of optionFields) {
    optionRequests.get(key)?.abort()
    optionRequests.delete(key)
    options[key] = { values: [], loading: false, error: false }
  }
})

async function load(page = 1, apply = true, session?: Session) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const health = fetch('/health/ready')
      .then(response => { ready.value = response.ok })
      .catch(() => { ready.value = false })
    try {
      if (!settings.value) {
        settings.value = await request<AdminConfig>('/api/v1/admin/config')
        filters.game_id = settings.value.games[0] ?? ''
      }
      const active = apply ? { ...filters } : applied
      const query = new URLSearchParams()
      for (const [key, raw] of Object.entries(active)) {
        const value = raw.trim()
        if (value) query.set(key, value)
      }
      if (!active.game_id) query.set('all_games', 'true')
      const nextSummary = await request<Summary>(`/api/v1/admin/summary?${query}`)
      query.delete('from_local')
      query.delete('to_local')
      query.set('from', nextSummary.from)
      query.set('to', nextSummary.to)
      query.set('page', String(page))
      query.set('page_size', '20')
      if (session) {
        query.delete('all_games')
        query.set('game_id', session.game)
        query.delete('event_name')
        query.delete('anonymous_id')
        query.delete('session_id')
      }
      const path = session ? `sessions/${encodeURIComponent(session.id)}/events` : 'events'
      const nextPage = await request<EventPage>(`/api/v1/admin/${path}?${query}`)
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

function inspect(event: EventRow) {
  details.value = event
  dialog.value = true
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
  <main>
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
        <label>游戏<select v-model="filters.game_id" :disabled="busy">
          <option value="">全部</option>
          <option v-for="game in settings?.games" :key="game">{{ game }}</option>
        </select></label>
        <div v-for="field in optionFields" :key="field.key" class="filter-choice">
          <label :for="field.key">{{ field.label }}</label>
          <ElSelect
            :id="field.key"
            v-model="filters[field.key]"
            filterable remote remote-show-suffix
            :empty-values="[null, undefined]"
            :disabled="busy || !settings"
            placeholder="全部"
            :aria-label="field.label"
            :loading="options[field.key].loading"
            loading-text="正在加载"
            :remote-method="search => loadOptions(field.key, search)"
            @visible-change="open => { if (open) loadOptions(field.key) }"
          >
            <ElOption label="全部" value="" />
            <ElOption v-for="value in options[field.key].values" :key="value" :label="value" :value="value" />
            <template v-if="options[field.key].error" #footer>加载失败，请检查时间范围或重试</template>
          </ElSelect>
        </div>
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
        <ElTableColumn prop="event_name" label="事件" min-width="155" show-overflow-tooltip />
        <ElTableColumn prop="anonymous_id" label="匿名用户" min-width="111" show-overflow-tooltip />
        <ElTableColumn label="会话" min-width="119">
          <template #default="{ row }"><button class="link" type="button" :disabled="busy" :title="row.session_id" @click="load(1, false, { id: row.session_id, game: row.game_id })">{{ row.session_id }}</button></template>
        </ElTableColumn>
        <ElTableColumn v-if="timeline" prop="sequence" label="序号" width="75" />
        <ElTableColumn prop="game_version" label="版本" width="85" show-overflow-tooltip />
        <ElTableColumn label="属性" width="74">
          <template #default="{ row }"><button class="link" type="button" @click="inspect(row as EventRow)">详情</button></template>
        </ElTableColumn>
      </ElTable>
      <div class="pagination">
        <span>第 {{ results?.page ?? 1 }} 页</span>
        <ElButton :disabled="busy || !results || results.page <= 1" @click="load((results?.page ?? 1) - 1, false, timeline)">上一页</ElButton>
        <ElButton :disabled="busy || !results?.has_more" @click="load((results?.page ?? 1) + 1, false, timeline)">下一页</ElButton>
      </div>
    </section>
    <ElDialog v-model="dialog" title="事件属性" width="min(560px, 92vw)" append-to-body>
      <template v-if="details">
        <p class="detail-label">{{ details.event_name }} · {{ details.event_id }}</p>
        <p class="detail-label">接收时间 {{ format(details.received_at) }} · 序号 {{ details.sequence }}</p>
        <pre>{{ JSON.stringify(details.properties, null, 2) }}</pre>
      </template>
    </ElDialog>
  </main>
</template>
