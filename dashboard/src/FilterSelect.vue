<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { ElOption, ElSelect } from 'element-plus'

const props = defineProps<{
  id: string
  field: 'event_name' | 'anonymous_id' | 'session_id' | 'platform' | 'game_version'
  label: string
  scope: string
  disabled?: boolean
}>()
const value = defineModel<string>({ required: true })
const emit = defineEmits<{ unauthorized: [] }>()
const options = ref<string[]>([])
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
  reset()
  const controller = new AbortController()
  request = controller
  loading.value = true
  const query = new URLSearchParams(props.scope)
  query.set('field', props.field)
  if (search.trim()) query.set('search', search.trim())
  try {
    const response = await fetch(`/api/v1/admin/filter-values?${query}`, { signal: controller.signal })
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
    <ElSelect :id="id" v-model="value" :aria-label="label" :disabled="disabled"
      filterable remote remote-show-suffix :empty-values="[null, undefined]" placeholder="全部"
      :loading="loading" loading-text="正在加载" :remote-method="load"
      @visible-change="open => { if (open) load() }">
      <ElOption label="全部" value="" />
      <ElOption v-for="option in options" :key="option" :label="option" :value="option" />
      <template v-if="failed" #footer>加载失败，请检查时间范围或重试</template>
    </ElSelect>
  </div>
</template>
