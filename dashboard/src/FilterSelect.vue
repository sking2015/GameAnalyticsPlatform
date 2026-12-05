<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ElOption, ElSelect } from 'element-plus'

const props = defineProps<{
  id: string
  field?: 'event_name' | 'anonymous_id' | 'session_id' | 'platform' | 'game_version' | 'error_code' | 'stage' | 'error_fingerprint'
  endpoint?: 'filter-values' | 'analytics/exceptions/filter-values'
  label: string
  scope?: string
  choices?: string[]
  disabled?: boolean
  maxSelections?: number
}>()
const value = defineModel<string>({ default: '' })
const selected = defineModel<string[]>('selected')
const multiple = computed(() => selected.value !== undefined)
const selection = computed({
  get: () => selected.value ?? value.value,
  set(next: string | string[]) {
    if (Array.isArray(next)) selected.value = next
    else value.value = next
  },
})
const emit = defineEmits<{ unauthorized: [] }>()
const options = ref<string[]>([])
const visibleOptions = computed(() => [...new Set([...(props.choices ?? options.value), ...(selected.value ?? [])])])
const loading = ref(false)
const failed = ref(false)
let request: AbortController | undefined

function reset() {
  request?.abort()
  request = undefined
  options.value = []
  loading.value = false
  failed.value = false
}

watch(() => props.scope, reset)
onBeforeUnmount(reset)

async function load(search = '') {
  if (!props.field) return
  reset()
  const controller = new AbortController()
  request = controller
  loading.value = true
  const query = new URLSearchParams(props.scope)
  query.set('field', props.field)
  if (search.trim()) query.set('search', search.trim())
  try {
    const response = await fetch(`${import.meta.env.BASE_URL}api/v1/admin/${props.endpoint ?? 'filter-values'}?${query}`, { signal: controller.signal })
    if (controller.signal.aborted) return
    if (response.status === 401) {
      emit('unauthorized')
      return
    }
    if (!response.ok) throw new Error('无法读取筛选选项')
    const data: { values: string[] } = await response.json()
    if (!controller.signal.aborted) options.value = data.values
  } catch {
    if (!controller.signal.aborted) failed.value = true
  } finally {
    if (request === controller) {
      request = undefined
      loading.value = false
    }
  }
}
</script>

<template>
  <div class="filter-choice">
    <label :for="id">{{ label }}</label>
    <ElSelect :id="id" v-model="selection" :aria-label="label" :disabled="disabled"
      filterable :remote="!!field" remote-show-suffix :empty-values="[null, undefined]" placeholder="全部"
      :multiple="multiple" :multiple-limit="maxSelections" :clearable="multiple" :collapse-tags="multiple" :collapse-tags-tooltip="multiple"
      fit-input-width :popper-class="multiple ? 'filter-select-menu filter-checkbox-menu' : 'filter-select-menu'"
      :loading="loading" :remote-method="load">
      <template #label="{ label }">
        <span class="filter-selected-label" :title="label">{{ label }}</span>
      </template>
      <ElOption v-if="!multiple" label="全部" value="" />
      <ElOption v-for="option in visibleOptions" :key="option" :label="option" :value="option" :title="option">
        <span v-if="multiple" class="filter-option-checkbox" aria-hidden="true">{{ selected?.includes(option) ? '✓' : '' }}</span>
        <span class="filter-option-label">{{ option }}</span>
      </ElOption>
      <template #empty>
        <span v-if="loading">正在加载</span>
        <span v-else-if="failed">加载失败，请检查时间范围或重新打开筛选</span>
        <span v-else>没有匹配的选项</span>
      </template>
    </ElSelect>
  </div>
</template>
