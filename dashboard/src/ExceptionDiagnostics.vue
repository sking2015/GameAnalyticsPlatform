<script setup lang="ts">
import { computed, nextTick, onUnmounted, reactive, ref, shallowRef, watch } from 'vue'
import { ElButton } from 'element-plus'
import FilterSelect from './FilterSelect.vue'
import type { Trace } from './Analytics.vue'
import type { EventRow } from './App.vue'

export interface ExceptionType { event_name: string; error_code: string; stage: string }
interface Group extends ExceptionType {
  game_id: string; game_version: string; platform: string; error_fingerprint: string
  sanitized_message?: string; error_name?: string; bundle_name?: string; asset_path?: string
  event_count: number; affected_users: number; first_seen: string; last_seen: string
}
interface Page { page: number; has_more: boolean }
interface Groups extends Page { items: Group[]; event_count: number; affected_users: number; total_groups: number }
interface Distribution { items: { value: string; event_count: number; affected_users: number }[]; truncated: boolean }
interface Detail extends Page {
  group: Group; samples: EventRow[]; devices: Distribution; scenes: Distribution
  from_local: string; to_local: string
}

const props = defineProps<{ scope: string; timeZone: string; reportBusy: boolean; type?: ExceptionType }>()
const emit = defineEmits<{ unauthorized: []; trace: [trace: Trace]; sample: [event: EventRow] }>()
const legacy = '旧版客户端未上报详细信息'
const panels = {
  assets: { id: 'assets', title: '资源加载失败', code: 'ASSET_LOAD_FAILED' },
  js: { id: 'js', title: 'JavaScript 错误', code: 'JS_ERROR' },
  all: { id: 'all', title: '全部异常', code: '' },
} as const
type Panel = typeof panels[keyof typeof panels]
const mode = ref<'overview' | 'all'>('overview')
const visiblePanels = computed<Panel[]>(() => mode.value === 'overview' ? [panels.assets, panels.js] : [panels.all])
const filterFields = [
  { key: 'event_name', label: '异常类型' },
  { key: 'error_code', label: '错误码' },
  { key: 'stage', label: '阶段' },
  { key: 'error_fingerprint', label: '错误指纹' },
] as const
const filter = reactive({ event_name: [] as string[], error_code: [] as string[], stage: [] as string[], error_fingerprint: [] as string[], sort: 'events' })
let applied = { ...filter }
const panel = ref<HTMLElement>()
const groups = reactive<Partial<Record<Panel['id'], Groups>>>({})
const errors = reactive<Partial<Record<Panel['id'], string>>>({})
const expanded = shallowRef<{ panel: Panel['id']; id: string }>()
const detail = shallowRef<Detail>()
const sample = shallowRef<EventRow>()
const busy = ref(false)
const detailBusy = ref(false)
const detailError = ref('')
const copyStatus = ref('')
let groupRequest: AbortController | undefined
let detailRequest: AbortController | undefined
const formatter = computed(() => new Intl.DateTimeFormat('zh-CN', {
  timeZone: props.timeZone, dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23',
}))
const format = (value: string) => formatter.value.format(new Date(value))
const number = new Intl.NumberFormat('zh-CN')
const key = (group: Group): ExceptionType & Record<'game_id' | 'game_version' | 'platform' | 'error_fingerprint', string> => ({
  game_id: group.game_id, game_version: group.game_version, platform: group.platform,
  event_name: group.event_name, error_code: group.error_code, stage: group.stage, error_fingerprint: group.error_fingerprint,
})
const groupId = (group: Group) => JSON.stringify(key(group))
const isJavaScript = (group: Group) => group.error_code === panels.js.code || Boolean(group.error_name && !group.asset_path)

function title(group: Group) {
  if (group.asset_path) return group.asset_path
  if (isJavaScript(group) && group.sanitized_message) {
    return group.error_name && !group.sanitized_message.startsWith(group.error_name)
      ? `${group.error_name}: ${group.sanitized_message}` : group.sanitized_message
  }
  return group.error_name || group.error_code
}

function summary(group: Group) {
  if (group.error_fingerprint === 'legacy') return legacy
  if (isJavaScript(group) && group.sanitized_message) return ''
  return group.sanitized_message
}

function stackOf(event?: EventRow) {
  const value = event?.properties.stack_trace
  return typeof value === 'string' ? value.trim() : ''
}

const fields = [
  ['sanitized_message', '错误消息'], ['error_name', '错误类型'], ['error_fingerprint', '错误指纹'],
  ['bundle_name', 'Bundle'], ['asset_path', '资源路径'], ['asset_type', '资源类型'], ['source_file', '代码文件'],
  ['line_number', '行号'], ['column_number', '列号'], ['scene', '场景'], ['level', '关卡'], ['wave', '波次'],
  ['device_model', '设备'], ['os', '操作系统'], ['host_version', '宿主版本'], ['network_type', '网络'],
]
const diagnosticRows = computed(() => fields.flatMap(([name, label]) => {
  const value = sample.value?.properties[name]
  return typeof value === 'number' || typeof value === 'string' ? [{ name, label, value }] : []
}))
const stack = computed(() => stackOf(sample.value))
const parameters = computed(() => {
  if (!detail.value) return []
  const { group } = detail.value
  const displayed = diagnosticRows.value.filter(({ name }) => !['sanitized_message', 'error_name', 'error_fingerprint'].includes(name))
  return [
    ...displayed,
    { name: 'error_code', label: '错误码', value: group.error_code },
    { name: 'event_name', label: '事件类型', value: group.event_name },
    { name: 'first_seen', label: '首次观测', value: format(group.first_seen) },
    { name: 'last_seen', label: '最近观测', value: format(group.last_seen) },
    { name: 'error_fingerprint', label: '错误指纹', value: group.error_fingerprint },
  ]
})
const distributions = computed(() => detail.value ? [
  { label: '设备分布', data: detail.value.devices }, { label: '场景分布', data: detail.value.scenes },
] : [])
const canCompareVersions = computed(() => detail.value?.group.error_fingerprint !== 'legacy' &&
  !new URLSearchParams(props.scope).has('game_version'))

async function request<T>(endpoint: string, params: URLSearchParams, signal: AbortSignal): Promise<T> {
  const response = await fetch(`${import.meta.env.BASE_URL}api/v1/admin/analytics/exceptions${endpoint}?${params}`, { signal })
  if (response.status === 401) emit('unauthorized')
  if (!response.ok) {
    const message = await response.json().catch(() => ({}))
    throw new Error(message.error ?? `查询失败 (HTTP ${response.status})`)
  }
  return response.json()
}

async function loadGroups(targets = visiblePanels.value, page = 1) {
  groupRequest?.abort()
  const controller = new AbortController()
  groupRequest = controller
  if (targets.some(target => target.id === expanded.value?.panel)) closeDetail()
  busy.value = true
  for (const { id } of targets) groups[id] = errors[id] = undefined
  // Keep the aggregate requests sequential. The analytics report shares the server's query slots.
  for (const target of targets) {
    const params = new URLSearchParams(props.scope)
    params.set('sort', applied.sort)
    if (target.id === 'all') {
      for (const { key } of filterFields) {
        for (const value of applied[key]) params.append(key, value)
      }
    } else {
      params.set('event_name', 'runtime_error')
      params.set('error_code', target.code)
    }
    params.set('page', String(page))
    if (target.id !== 'all') params.set('page_size', target.id === 'assets' ? '3' : '5')
    try {
      const data = await request<Groups>('', params, controller.signal)
      if (controller.signal.aborted) return
      groups[target.id] = data
    } catch (cause) {
      if (controller.signal.aborted) return
      errors[target.id] = cause instanceof Error ? cause.message : '查询失败'
      groups[target.id] = undefined
    }
  }
  busy.value = false
  if (expanded.value) return
  const target = targets.find(item => item.id !== 'assets')
  if (!target) return
  const jsGroups = groups[target.id]?.items.filter(isJavaScript)
  const first = jsGroups?.find(group => group.error_fingerprint !== 'legacy') ?? jsGroups?.[0]
  if (first) void openGroup(target.id, first)
}

function apply() {
  applied = { ...filter }
  refresh()
}

function clear() {
  for (const { key } of filterFields) filter[key] = []
  apply()
}

function closeDetail() {
  detailRequest?.abort()
  expanded.value = detail.value = sample.value = undefined
  detailBusy.value = false
}

function refresh() {
  if (!props.reportBusy) void loadGroups()
}

function show(next: typeof mode.value) {
  if (next === mode.value) return
  groupRequest?.abort()
  closeDetail()
  mode.value = next
  refresh()
}

function compareVersions(group: Group) {
  const { event_name, error_code, stage, error_fingerprint } = group
  Object.assign(filter, { event_name: [event_name], error_code: [error_code], stage: [stage], error_fingerprint: [error_fingerprint] })
  mode.value = 'all'
  closeDetail()
  apply()
}

watch(() => [props.scope, props.reportBusy] as const, () => {
  groupRequest?.abort()
  closeDetail()
  busy.value = false
  for (const { id } of Object.values(panels)) groups[id] = errors[id] = undefined
  refresh()
}, { immediate: true })
watch(() => props.type, async type => {
  if (!type) return
  closeDetail()
  mode.value = 'all'
  Object.assign(filter, { event_name: [type.event_name], error_code: [type.error_code], stage: [type.stage], error_fingerprint: [] })
  apply()
  await nextTick()
  panel.value?.scrollIntoView({ block: 'start' })
})
onUnmounted(() => { groupRequest?.abort(); detailRequest?.abort() })

function toggleGroup(panelId: Panel['id'], group: Group) {
  if (expanded.value?.id === groupId(group)) closeDetail()
  else void openGroup(panelId, group)
}

async function openGroup(panelId: Panel['id'], group: Group, page = 1) {
  detailRequest?.abort()
  const controller = new AbortController()
  detailRequest = controller
  const params = new URLSearchParams(props.scope)
  params.delete('all_games')
  for (const [name, value] of Object.entries(key(group))) params.set(name, value)
  params.set('page', String(page))
  detailBusy.value = true
  detailError.value = copyStatus.value = ''
  if (expanded.value?.id !== groupId(group)) {
    detail.value = sample.value = undefined
  }
  expanded.value = { panel: panelId, id: groupId(group) }
  try {
    const data = await request<Detail>('/details', params, controller.signal)
    if (controller.signal.aborted) return
    detail.value = data
    sample.value = data.samples.find(event => stackOf(event)) ?? data.samples[0]
  } catch (cause) {
    if (!controller.signal.aborted) detailError.value = cause instanceof Error ? cause.message : '查询失败'
  } finally {
    if (!controller.signal.aborted) detailBusy.value = false
  }
}

function trace(event: EventRow) {
  if (!detail.value) return
  emit('trace', {
    game: event.game_id, user: event.anonymous_id, session: event.session_id, platform: event.platform,
    version: event.game_version, from: detail.value.from_local, to: detail.value.to_local,
  })
}

async function copy() {
  if (!detail.value) return
  const group = detail.value.group
  const event = sample.value
  const payload = {
    ...key(group), environment: new URLSearchParams(props.scope).get('environment'),
    event_count: group.event_count, affected_users: group.affected_users,
    first_seen: group.first_seen, last_seen: group.last_seen, event_id: event?.event_id,
    ...Object.fromEntries(diagnosticRows.value.map(({ name, value }) => [name, value])),
    stack_trace: event?.properties.stack_trace,
  }
  try {
    await navigator.clipboard.writeText(JSON.stringify(payload, null, 2))
    copyStatus.value = '诊断信息已复制'
  } catch {
    copyStatus.value = '剪贴板不可用，可选中详情文本手动复制。'
  }
}
</script>

<template>
  <div ref="panel" class="exception-diagnostics">
    <div class="diagnostics-controls">
      <div class="diagnostics-tabs" aria-label="异常诊断视图">
        <button type="button" :aria-pressed="mode === 'overview'" @click="show('overview')">诊断概览</button>
        <button type="button" :aria-pressed="mode === 'all'" @click="show('all')">全部异常</button>
      </div>
      <nav v-if="mode === 'overview'" class="diagnostics-jump" aria-label="跳转到异常类别">
        <a href="#diagnostic-assets">资源加载失败</a><a href="#diagnostic-js">JavaScript 错误</a>
      </nav>
      <label v-if="mode === 'overview'" class="diagnostics-sort">排序<select v-model="filter.sort" @change="apply">
        <option value="events">事件数</option><option value="users">受影响用户数</option>
      </select></label>
    </div>
    <form v-if="mode === 'all'" class="panel filters diagnostics-filters" @submit.prevent="apply">
      <FilterSelect v-for="{ key, label } in filterFields" :id="`exception-${key}`" :key="key" :field="key"
        :label="label" v-model:selected="filter[key]" endpoint="analytics/exceptions/filter-values" :scope="scope"
        :disabled="reportBusy" :max-selections="50" @unauthorized="emit('unauthorized')" />
      <label>排序<select v-model="filter.sort" @change="apply">
        <option value="events">事件数</option><option value="users">受影响用户数</option>
      </select></label>
      <div class="form-action">
        <ElButton type="primary" native-type="submit" :loading="busy" :disabled="reportBusy">查询指纹</ElButton>
        <ElButton @click="clear">重置</ElButton>
      </div>
    </form>

    <section v-for="card in visiblePanels" :id="`diagnostic-${card.id}`" :key="card.id" class="panel diagnostic-card" :data-panel="card.id">
      <h2>{{ card.title }}</h2>
      <p v-if="errors[card.id]" class="error" role="alert">{{ errors[card.id] }}</p>
      <template v-else-if="groups[card.id]">
        <dl class="diagnostic-metrics">
          <div><dt>异常事件</dt><dd>{{ number.format(groups[card.id]!.event_count) }}</dd></div>
          <div><dt>受影响用户</dt><dd>{{ number.format(groups[card.id]!.affected_users) }}</dd></div>
          <div><dt>错误分组</dt><dd>{{ number.format(groups[card.id]!.total_groups) }}</dd></div>
        </dl>
        <p v-if="!groups[card.id]!.items.length" class="diagnostic-muted">当前筛选范围内暂无异常事件</p>
        <article v-for="group in groups[card.id]!.items" :key="groupId(group)" class="diagnostic-group">
          <header class="diagnostic-header">
            <div>
              <h3>{{ title(group) }}</h3>
              <p class="diagnostic-muted">
                <template v-if="group.bundle_name">Bundle {{ group.bundle_name }} · </template>{{ number.format(group.affected_users) }} 位受影响用户
              </p>
              <p v-if="summary(group)" class="diagnostic-message">{{ summary(group) }}</p>
              <p class="diagnostic-muted diagnostic-scope">{{ group.game_id }} · {{ group.game_version }} · {{ group.platform }} · {{ group.stage }}</p>
            </div>
            <div class="diagnostic-actions">
              <strong class="diagnostic-count">{{ number.format(group.event_count) }} 次</strong>
              <button class="link" type="button" :aria-expanded="expanded?.id === groupId(group)" @click="toggleGroup(card.id, group)">
                {{ expanded?.id === groupId(group) ? '收起详情' : isJavaScript(group) ? '查看堆栈' : '查看诊断' }}
              </button>
            </div>
          </header>

          <div v-if="expanded?.id === groupId(group)" class="diagnostic-detail">
            <p v-if="detailError" class="error" role="alert">{{ detailError }}</p>
            <p v-if="detailBusy" class="diagnostic-muted" role="status">正在读取诊断样本…</p>
            <template v-if="detail">
              <h4>调用堆栈</h4>
              <pre v-if="stack" class="diagnostic-stack"><code>{{ stack }}</code></pre>
              <p v-else class="diagnostic-missing">{{ sample ? '当前样本未上报调用堆栈' : '该组暂无可用的事件样本' }}</p>
              <p v-if="sample?.properties.sanitized_message && sample.properties.sanitized_message !== group.sanitized_message"
                class="diagnostic-message">{{ sample.properties.sanitized_message }}</p>
              <dl class="diagnostic-fields">
                <template v-for="row in parameters" :key="row.name"><dt>{{ row.label }}</dt><dd>{{ row.value }}</dd></template>
              </dl>
              <div class="diagnostic-detail-actions">
                <ElButton @click="copy">复制诊断信息</ElButton>
                <ElButton v-if="canCompareVersions" @click="compareVersions(detail.group)">查看同指纹各版本</ElButton>
                <span class="detail-label" role="status">{{ copyStatus }}</span>
              </div>
              <details class="diagnostic-extra">
                <summary>原始事件样本</summary>
                <div class="report-scroll exception-samples">
                  <table>
                    <thead><tr><th>报告时间</th><th>匿名用户</th><th>会话</th><th>操作</th></tr></thead>
                    <tbody><tr v-for="event in detail.samples" :key="event.event_id">
                      <td>{{ format(event.timestamp) }}</td><td>{{ event.anonymous_id }}</td><td>{{ event.session_id }}</td>
                      <td>
                        <button class="link" type="button" :aria-pressed="sample?.event_id === event.event_id"
                          @click="sample = event; copyStatus = ''">诊断</button>
                        <button class="link" type="button" @click="emit('sample', event)">原始属性</button>
                        <button class="link" type="button" @click="trace(event)">会话时间线</button>
                      </td>
                    </tr></tbody>
                  </table>
                </div>
                <div v-if="detail.page > 1 || detail.has_more" class="pagination">
                  <span>样本第 {{ detail.page }} 页</span>
                  <ElButton :disabled="detailBusy || detail.page <= 1" @click="openGroup(card.id, group, detail.page - 1)">上一页</ElButton>
                  <ElButton :disabled="detailBusy || !detail.has_more" @click="openGroup(card.id, group, detail.page + 1)">下一页</ElButton>
                </div>
              </details>
              <details v-for="item in distributions" :key="item.label" class="diagnostic-extra">
                <summary>{{ item.label }}</summary>
                <p v-if="item.data.truncated">显示事件数最多的前 10 项。</p>
                <ul><li v-for="row in item.data.items" :key="row.value">{{ row.value }} · {{ row.event_count }} 条事件 · {{ row.affected_users }} 个受影响用户</li></ul>
              </details>
            </template>
          </div>
        </article>
        <div v-if="groups[card.id]!.page > 1 || groups[card.id]!.has_more" class="pagination">
          <span>第 {{ groups[card.id]!.page }} 页</span>
          <ElButton :disabled="busy || groups[card.id]!.page <= 1" @click="loadGroups([card], groups[card.id]!.page - 1)">上一页</ElButton>
          <ElButton :disabled="busy || !groups[card.id]!.has_more" @click="loadGroups([card], groups[card.id]!.page + 1)">下一页</ElButton>
        </div>
      </template>
      <p v-else class="diagnostic-muted diagnostic-loading" role="status">正在查询异常…</p>
    </section>
  </div>
</template>

<style scoped>
.exception-diagnostics { margin: 0 0 20px; scroll-margin-top: 16px; }
.diagnostics-controls, .diagnostics-tabs, .diagnostics-sort, .diagnostics-jump, .diagnostic-detail-actions {
  display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
}
.diagnostics-controls { justify-content: space-between; margin-bottom: 12px; }
.diagnostics-jump { gap: 12px; }
.diagnostics-jump a { color: #14675d; }
.diagnostics-tabs { gap: 4px; padding: 4px; background: #e8eef2; border-radius: 8px; }
.diagnostics-tabs button {
  padding: 5px 12px; border: 1px solid transparent; border-radius: 6px; font: inherit;
  color: #40546a; background: transparent; cursor: pointer;
}
.diagnostics-tabs button[aria-pressed='true'] {
  border-color: #d5e1e7; background: #fff; color: #14675d; font-weight: 600;
}
.diagnostics-sort select {
  background: #fff; color: inherit; font: inherit; border: 1px solid #cdd8e0;
  border-radius: 6px; padding: 6px 9px; min-width: 0; height: 34px; width: 9rem;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.diagnostic-card { padding: clamp(16px, 3vw, 28px); scroll-margin-top: 16px; }
.diagnostic-card h2 { font-size: 21px; }
.diagnostic-metrics {
  display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin: 18px 0 4px;
  padding-bottom: 18px; border-bottom: 1px solid #e1e8ed;
}
.diagnostic-metrics dt, .diagnostic-muted, .diagnostic-fields dt { color: #526579; }
.diagnostic-metrics dd { margin: 3px 0 0; font-size: clamp(21px, 3vw, 31px); font-weight: 700; font-variant-numeric: tabular-nums; }
.diagnostic-group { padding: 18px 0; border-bottom: 1px solid #e1e8ed; }
.diagnostic-group:last-child { border-bottom: 0; padding-bottom: 0; }
.diagnostic-header { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 12px; }
.diagnostic-header h3 { margin: 0 0 4px; font-size: 18px; line-height: 1.35; overflow-wrap: anywhere; }
.diagnostic-scope, .diagnostic-message { overflow-wrap: anywhere; margin-top: 5px; }
.diagnostic-scope { font-size: 13px; }
.diagnostic-actions { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; }
.diagnostic-count { font-size: 18px; color: #a53832; white-space: nowrap; font-variant-numeric: tabular-nums; }
.diagnostic-actions .link { white-space: nowrap; }
.diagnostic-loading, .diagnostic-detail { margin-top: 16px; }
.diagnostic-detail h4 { font-size: 14px; margin: 0; }
.diagnostic-stack, .diagnostic-missing { margin: 6px 0 10px; background: #f2f6f8; border-radius: 8px; }
.diagnostic-stack { padding: 14px 16px; color: #233b51; font: 13px/1.65 Consolas, ui-monospace, monospace; }
.diagnostic-missing { padding: 12px 16px; color: #526579; }
.diagnostic-fields { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 0 16px; margin: 12px 0; }
.diagnostic-fields dt, .diagnostic-fields dd { padding: 7px 0; border-bottom: 1px solid #edf1f4; }
.diagnostic-fields dd { margin: 0; text-align: right; white-space: pre-wrap; overflow-wrap: anywhere; }
.diagnostic-extra { margin-top: 10px; }
.diagnostic-extra summary { cursor: pointer; color: #40546a; width: fit-content; }
.exception-samples { margin-top: 8px; }
.exception-samples .link[aria-pressed='true'] { font-weight: bold; text-decoration: underline; }
</style>
