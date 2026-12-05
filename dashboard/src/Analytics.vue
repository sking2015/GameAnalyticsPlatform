<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, shallowRef, watch } from 'vue'
import { ElButton } from 'element-plus'
import FilterSelect from './FilterSelect.vue'
import ExceptionDiagnostics, { type ExceptionType } from './ExceptionDiagnostics.vue'
import type { EventRow } from './App.vue'

interface Rate { n: number; d: number; value: number | null }
type Cell = string | number | Rate | null
interface ReportTable { id: string; title: string; columns: string[]; rows: Cell[][]; trace?: boolean }
interface Section { id: string; title: string; tables: ReportTable[] }
interface Report { from: string; to: string; time_zone: string; sections: Section[] }
export interface Trace { game: string; user: string; session?: string; platform: string; version?: string; from: string; to: string }

const props = defineProps<{ games: string[]; timeZone: string; environment: string }>()
const emit = defineEmits<{ unauthorized: []; trace: [trace: Trace]; sample: [event: EventRow] }>()
const sections = [
  { id: 'overview', title: '数据总览' },
  { id: 'startup', title: '启动分析' },
  { id: 'funnel', title: '新用户转化漏斗' },
  { id: 'levels', title: '关卡分析' },
  { id: 'exceptions', title: '异常分析' },
  { id: 'ads', title: '广告分析' },
  { id: 'retention', title: '用户留存' },
  { id: 'revisit', title: '复访分析' },
]
const filters = reactive({ date_from: '', date_to: '', game_id: props.games[0] ?? '', game_version: '', platform: '' })
const appliedFilters = ref({ ...filters })
const exceptionType = shallowRef<ExceptionType>()
const appliedScope = computed(() => {
  const query = new URLSearchParams({ environment: props.environment })
  for (const [key, value] of Object.entries(appliedFilters.value)) {
    if (value.trim()) query.set(key, value.trim())
  }
  if (!appliedFilters.value.game_id) query.set('all_games', 'true')
  return query.toString()
})
let request: AbortController | undefined
const optionScope = computed(() => {
  const { game_id, date_from, date_to } = filters
  const query = new URLSearchParams({ date_from, date_to })
  query.set(game_id ? 'game_id' : 'all_games', game_id || 'true')
  return query.toString()
})
watch(() => filters.game_id, () => {
  filters.game_version = ''
  filters.platform = ''
})
const report = shallowRef<Report>()
const selected = ref('overview')
const busy = ref(false)
const error = ref('')
const section = computed(() => report.value?.sections.find(item => item.id === selected.value))
const numeric = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2 })

function display(cell: Cell) {
  if (cell === null) return '暂无数据'
  if (typeof cell === 'number') return numeric.format(cell)
  if (typeof cell === 'string') return cell
  if (cell.value === null) return `N/A (${cell.n}/${cell.d})`
  return `${percent.format(cell.value)} (${cell.n}/${cell.d})`
}

async function load() {
  request?.abort()
  const currentRequest = new AbortController()
  request = currentRequest
  const currentFilters = appliedFilters.value
  const currentSection = selected.value
  busy.value = true
  error.value = ''
  report.value = undefined
  try {
    const query = new URLSearchParams(appliedScope.value)
    query.set('section', currentSection)
    const response = await fetch(`${import.meta.env.BASE_URL}api/v1/admin/analytics?${query}`, { signal: currentRequest.signal })
    if (currentRequest.signal.aborted) return
    if (response.status === 401) { emit('unauthorized'); return }
    if (!response.ok) {
      const detail = await response.json().catch(() => ({}))
      throw new Error(detail.error ?? `查询失败 (HTTP ${response.status})`)
    }
    const current: Report = await response.json()
    if (currentRequest.signal.aborted) return
    report.value = current
    if (!currentFilters.date_from && !currentFilters.date_to) {
      const date_from = current.from.slice(0, 10)
      const date_to = new Date(Date.parse(current.to.slice(0, 10) + 'T00:00:00Z') - 86_400_000).toISOString().slice(0, 10)
      appliedFilters.value = { ...currentFilters, date_from, date_to }
      if (!filters.date_from && !filters.date_to) Object.assign(filters, { date_from, date_to })
    }
  } catch (cause) {
    if (!currentRequest.signal.aborted) error.value = cause instanceof Error ? cause.message : '查询失败'
  } finally {
    if (!currentRequest.signal.aborted) busy.value = false
  }
}

function submit() {
  appliedFilters.value = { ...filters }
  void load()
}

function openSection(id: string) {
  if (id === selected.value) return
  selected.value = id
  exceptionType.value = undefined
  void load()
}

function inspect(row: Cell[], bySession: boolean) {
  if (!report.value) return
  emit('trace', {
    game: String(row[1]), user: String(row[2]), session: bySession ? String(row[3]) : undefined, platform: String(row[row.length - 1]),
    version: appliedFilters.value.game_version,
    from: report.value.from.slice(0, 19), to: report.value.to.slice(0, 19),
  })
}

onMounted(() => { void load() })
onUnmounted(() => request?.abort())
</script>

<template>
  <main class="analytics">
    <div class="overview">
      <div>
        <h2>运营分析</h2>
        <p>统计时区 {{ report?.time_zone ?? timeZone }}</p>
      </div>
    </div>
    <form class="panel filters analytics-filters" @submit.prevent="submit()">
      <label class="date">起始日期<input v-model="filters.date_from" type="date" :disabled="busy"></label>
      <label class="date">结束日期（含）<input v-model="filters.date_to" type="date" :disabled="busy"></label>
      <label>游戏<select v-model="filters.game_id" :title="filters.game_id || '全部'" :disabled="busy">
        <option value="">全部</option>
        <option v-for="game in games" :key="game">{{ game }}</option>
      </select></label>
      <FilterSelect id="analysis-version" field="game_version" label="游戏版本" v-model="filters.game_version"
        :scope="optionScope" :disabled="busy" @unauthorized="emit('unauthorized')" />
      <FilterSelect id="analysis-platform" field="platform" label="游戏平台" v-model="filters.platform"
        :scope="optionScope" :disabled="busy" @unauthorized="emit('unauthorized')" />
      <div class="form-action"><ElButton type="primary" native-type="submit" :loading="busy">查询</ElButton></div>
    </form>
    <nav class="analytics-tabs" aria-label="分析模块">
      <button v-for="item in sections" :key="item.id" :aria-pressed="selected === item.id"
        :class="{ active: selected === item.id }" type="button" @click="openSection(item.id)">{{ item.title }}</button>
    </nav>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="busy" class="analytics-note" role="status">正在查询当前分析页…</p>
    <p v-if="selected === 'startup' && report" class="analytics-note">此处统计客户端可观测启动，平台在客户端代码运行前的失败未被采集。</p>
    <p v-if="selected === 'ads' && report" class="analytics-note">展示指标使用 SDK 调用结果。平台有效展示、广告收入和 eCPM 未导入。</p>
    <p v-if="selected === 'revisit' && report" class="analytics-note">独立用户按匿名安装 ID 统计。发奖金额为客户端可观测金额，服务端完整发奖账本未接入。上报调用不代表平台确认，平台奖励曝光次数不可观测。</p>
    <ExceptionDiagnostics v-if="selected === 'exceptions'" :scope="appliedScope" :time-zone="timeZone" :report-busy="busy"
      :type="exceptionType" @trace="emit('trace', $event)" @sample="emit('sample', $event)" @unauthorized="emit('unauthorized')" />
    <template v-if="section">
      <section v-for="item in section.tables" :key="item.id" class="panel analytics-table">
        <div class="panel-heading"><h2>{{ item.title }}</h2></div>
        <div class="report-scroll">
          <table>
            <thead><tr><th v-for="column in item.columns" :key="column" scope="col">{{ column }}</th><th v-if="item.trace" scope="col">追踪</th></tr></thead>
            <tbody>
              <tr v-for="(row, rowIndex) in item.rows" :key="rowIndex">
                <td v-for="(cell, index) in row" :key="index">
                  <button v-if="item.id === 'exception_types' && index === 0" type="button" class="link"
                    @click="exceptionType = { event_name: String(row[0]), error_code: String(row[1]), stage: String(row[2]) }">{{ display(cell) }}</button>
                  <template v-else>{{ display(cell) }}</template>
                </td>
                <td v-if="item.trace">
                  <button type="button" class="link" @click="inspect(row, false)">用户</button>
                  <button type="button" class="link" @click="inspect(row, true)">会话</button>
                </td>
              </tr>
              <tr v-if="item.rows.length === 0"><td :colspan="item.columns.length + Number(!!item.trace)" class="report-empty">暂无数据</td></tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>
  </main>
</template>
