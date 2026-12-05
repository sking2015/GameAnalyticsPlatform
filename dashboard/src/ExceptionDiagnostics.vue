<script setup lang="ts">
import { computed, nextTick, onUnmounted, reactive, ref, shallowRef, watch } from 'vue'
import { ElButton, ElDialog } from 'element-plus'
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

const props = defineProps<{ scope: string; timeZone: string; type?: ExceptionType }>()
const emit = defineEmits<{ unauthorized: []; trace: [trace: Trace]; sample: [event: EventRow] }>()
const legacy = '旧版客户端未上报详细信息'
const filter = reactive({ event_name: '', error_code: '', stage: '', error_fingerprint: '', sort: 'events' })
let applied = { ...filter }
const panel = ref<HTMLElement>()
const groups = shallowRef<Groups>()
const detail = shallowRef<Detail>()
const sample = shallowRef<EventRow>()
const dialog = ref(false)
const busy = ref(false)
const detailBusy = ref(false)
const error = ref('')
const detailError = ref('')
const copyStatus = ref('')
let groupRequest: AbortController | undefined
let detailRequest: AbortController | undefined
const formatter = computed(() => new Intl.DateTimeFormat('zh-CN', {
  timeZone: props.timeZone, dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23',
}))
const format = (value: string) => formatter.value.format(new Date(value))
const key = (group: Group): ExceptionType & Record<'game_id' | 'game_version' | 'platform' | 'error_fingerprint', string> => ({
  game_id: group.game_id, game_version: group.game_version, platform: group.platform,
  event_name: group.event_name, error_code: group.error_code, stage: group.stage, error_fingerprint: group.error_fingerprint,
})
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

async function loadGroups(page = 1) {
  groupRequest?.abort()
  const controller = new AbortController()
  groupRequest = controller
  const params = new URLSearchParams(props.scope)
  for (const [name, value] of Object.entries(applied)) if (value) params.set(name, value)
  params.set('page', String(page))
  busy.value = true
  error.value = ''
  try {
    const data = await request<Groups>('', params, controller.signal)
    if (!controller.signal.aborted) groups.value = data
  } catch (cause) {
    if (!controller.signal.aborted) {
      error.value = cause instanceof Error ? cause.message : '查询失败'
      groups.value = undefined
    }
  } finally {
    if (!controller.signal.aborted) busy.value = false
  }
}

function apply() {
  applied = { ...filter }
  filter.error_fingerprint = applied.error_fingerprint = filter.error_fingerprint.trim()
  void loadGroups()
}

function clear() {
  Object.assign(filter, { event_name: '', error_code: '', stage: '', error_fingerprint: '' })
  apply()
}

function closeDetail() {
  detailRequest?.abort()
  dialog.value = false
}

function compareVersions(group: Group) {
  const { event_name, error_code, stage, error_fingerprint } = group
  Object.assign(filter, { event_name, error_code, stage, error_fingerprint })
  closeDetail()
  apply()
}

watch(() => props.scope, () => {
  closeDetail()
  groups.value = undefined
  void loadGroups()
}, { immediate: true })
watch(() => props.type, async type => {
  if (!type) return
  Object.assign(filter, type, { error_fingerprint: '' })
  apply()
  await nextTick()
  panel.value?.scrollIntoView({ block: 'start' })
})
watch(dialog, open => { if (!open) detailRequest?.abort() })
onUnmounted(() => { groupRequest?.abort(); detailRequest?.abort() })

async function openGroup(group: Group, page = 1) {
  detailRequest?.abort()
  const controller = new AbortController()
  detailRequest = controller
  const params = new URLSearchParams(props.scope)
  params.delete('all_games')
  for (const [name, value] of Object.entries(key(group))) params.set(name, value)
  params.set('page', String(page))
  detailBusy.value = true
  detailError.value = copyStatus.value = ''
  if (!dialog.value) {
    detail.value = sample.value = undefined
    dialog.value = true
  }
  try {
    const data = await request<Detail>('/details', params, controller.signal)
    if (controller.signal.aborted) return
    detail.value = data
    sample.value = data.samples[0]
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
  <section ref="panel" class="panel analytics-table exception-diagnostics">
    <div class="panel-heading"><h2>错误指纹</h2></div>
    <form class="filters" @submit.prevent="apply">
      <label>异常类型<input v-model="filter.event_name" maxlength="64"></label>
      <label>错误码<input v-model="filter.error_code" maxlength="128"></label>
      <label>阶段<input v-model="filter.stage" maxlength="128"></label>
      <label>错误指纹<input v-model="filter.error_fingerprint" maxlength="128"></label>
      <label>排序<select v-model="filter.sort" @change="apply">
        <option value="events">事件数</option>
        <option value="users">受影响用户数</option>
      </select></label>
      <div class="form-action">
        <ElButton type="primary" native-type="submit" :loading="busy">查询指纹</ElButton>
        <ElButton @click="clear">重置</ElButton>
      </div>
    </form>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="busy" class="analytics-note" role="status">正在查询错误指纹…</p>
    <template v-if="groups">
      <p class="analytics-note">共 {{ groups.total_groups }} 组 · {{ groups.event_count }} 条事件 · {{ groups.affected_users }} 个去重受影响用户</p>
      <div class="report-scroll">
        <table>
          <thead><tr><th>错误指纹</th><th>事件类型</th><th>错误码</th><th>阶段</th><th>游戏 · 版本 · 平台</th>
            <th>错误摘要</th><th>Bundle / 路径</th><th>事件数</th><th>受影响用户</th><th>首次观测</th><th>最近观测</th></tr></thead>
          <tbody>
            <tr v-for="group in groups.items" :key="JSON.stringify(key(group))">
              <td><button class="link" type="button" @click="openGroup(group)">{{ group.error_fingerprint }}</button></td>
              <td>{{ group.event_name }}</td><td>{{ group.error_code }}</td><td>{{ group.stage }}</td>
              <td>{{ group.game_id }} · {{ group.game_version }} · {{ group.platform }}</td>
              <td class="exception-wrap">{{ group.error_fingerprint === 'legacy' ? legacy : group.sanitized_message || group.error_name || '—' }}</td>
              <td class="exception-wrap">{{ [group.bundle_name, group.asset_path].filter(Boolean).join(' / ') || '—' }}</td>
              <td>{{ group.event_count }}</td><td>{{ group.affected_users }}</td>
              <td>{{ format(group.first_seen) }}</td><td>{{ format(group.last_seen) }}</td>
            </tr>
            <tr v-if="!groups.items.length"><td colspan="11" class="report-empty">当前筛选范围内暂无异常事件</td></tr>
          </tbody>
        </table>
      </div>
      <div class="pagination">
        <span>第 {{ groups.page }} 页</span>
        <ElButton :disabled="busy || groups.page <= 1" @click="loadGroups(groups.page - 1)">上一页</ElButton>
        <ElButton :disabled="busy || !groups.has_more" @click="loadGroups(groups.page + 1)">下一页</ElButton>
      </div>
    </template>

    <ElDialog v-model="dialog" title="异常诊断详情" width="min(860px, 94vw)" append-to-body>
      <p v-if="detailError" class="error" role="alert">{{ detailError }}</p>
      <p v-if="detailBusy" role="status">正在查询诊断样本…</p>
      <template v-if="detail">
        <p>{{ detail.group.game_id }} · {{ detail.group.game_version }} · {{ detail.group.platform }}</p>
        <p>{{ detail.group.event_name }} · {{ detail.group.error_code }} · {{ detail.group.stage }} · {{ detail.group.error_fingerprint }}</p>
        <p>{{ detail.group.event_count }} 条事件 · {{ detail.group.affected_users }} 个去重受影响用户</p>
        <p>首次观测 {{ format(detail.group.first_seen) }} · 最近观测 {{ format(detail.group.last_seen) }}</p>
        <p v-if="detail.group.error_fingerprint === 'legacy'">{{ legacy }}</p>
        <ElButton @click="copy">复制诊断信息</ElButton><span class="detail-label" role="status">{{ copyStatus }}</span>
        <ElButton v-if="canCompareVersions" @click="compareVersions(detail.group)">查看同指纹各版本</ElButton>
        <h3>原始事件样本</h3>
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
        <div class="pagination">
          <span>样本第 {{ detail.page }} 页</span>
          <ElButton :disabled="detailBusy || detail.page <= 1" @click="openGroup(detail.group, detail.page - 1)">上一页</ElButton>
          <ElButton :disabled="detailBusy || !detail.has_more" @click="openGroup(detail.group, detail.page + 1)">下一页</ElButton>
        </div>
        <dl v-if="sample" class="diagnostic-fields">
          <template v-for="row in diagnosticRows" :key="row.name"><dt>{{ row.label }}</dt><dd>{{ row.value }}</dd></template>
        </dl>
        <template v-if="typeof sample?.properties.stack_trace === 'string'">
          <h3>调用堆栈</h3><pre class="diagnostic-stack">{{ sample.properties.stack_trace }}</pre>
        </template>
        <details v-for="item in distributions" :key="item.label">
          <summary>{{ item.label }}</summary>
          <p v-if="item.data.truncated">显示事件数最多的前 10 项。</p>
          <ul><li v-for="row in item.data.items" :key="row.value">{{ row.value }} · {{ row.event_count }} 条事件 · {{ row.affected_users }} 个受影响用户</li></ul>
        </details>
      </template>
    </ElDialog>
  </section>
</template>

<style scoped>
.report-scroll td.exception-wrap { white-space: normal; min-width: 200px; max-width: 360px; overflow-wrap: anywhere; }
.exception-diagnostics .analytics-note { padding-inline: 16px; }
.exception-samples .link[aria-pressed='true'] { font-weight: bold; text-decoration: underline; }
.diagnostic-fields { display: grid; grid-template-columns: max-content 1fr; gap: 8px 16px; }
.diagnostic-fields dt { font-weight: 600; }
.diagnostic-fields dd { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.diagnostic-stack { white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
