import type { AnalyticsOptions, EventRecord, Properties, PropertyValue, Response } from './types'

export interface Limits {
  batchSize: number
  maxBatchBytes: number
  maxPropertiesBytes: number
  maxQueueEvents: number
  maxQueueBytes: number
  maxEventAgeMs: number
  flushIntervalMs: number
  requestTimeoutMs: number
  retryBaseMs: number
  retryMaxMs: number
}

const day = 24 * 60 * 60 * 1000
const defaults: Limits = {
  batchSize: 50, maxBatchBytes: 256 * 1024, maxPropertiesBytes: 16 * 1024,
  maxQueueEvents: 1000, maxQueueBytes: 1024 * 1024, maxEventAgeMs: 7 * day,
  flushIntervalMs: 15000, requestTimeoutMs: 5000, retryBaseMs: 1000, retryMaxMs: 60000,
}

export function utf8Length(value: string): number {
  let size = 0
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) { size += 4; i++; continue }
    }
    size += code < 0x80 ? 1 : code < 0x800 ? 2 : 3
  }
  return size
}

export function validText(value: any, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value &&
    !/[\u0000-\u001f\u007f]/.test(value) && utf8Length(value) <= max
}

export function integer(value: any): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function limitsOf(options: AnalyticsOptions): Limits {
  const result = { ...defaults }
  const keys = Object.keys(defaults) as Array<keyof Limits>
  for (const key of keys) {
    const value = options[key]
    if (integer(value) && value > 0) result[key] = value
  }
  result.batchSize = Math.min(result.batchSize, defaults.batchSize)
  result.maxBatchBytes = Math.min(result.maxBatchBytes, defaults.maxBatchBytes)
  result.maxPropertiesBytes = Math.min(result.maxPropertiesBytes, defaults.maxPropertiesBytes)
  result.maxQueueEvents = Math.min(result.maxQueueEvents, defaults.maxQueueEvents)
  result.maxQueueBytes = Math.min(result.maxQueueBytes, defaults.maxQueueBytes)
  result.maxEventAgeMs = Math.min(result.maxEventAgeMs, defaults.maxEventAgeMs)
  result.retryMaxMs = Math.max(result.retryBaseMs, result.retryMaxMs)
  return result
}

export function endpointOf(options: AnalyticsOptions): string | undefined {
  const base = options.baseUrl.replace(/\/+$/, '')
  if (!/^https?:\/\/[^/?#@\\\s]+(?:\/[^?#\\\s]*)?$/.test(base) ||
      (options.environment !== 'test' && options.environment !== 'production') ||
      (options.environment === 'production' && (!/^https:\/\//.test(base) || !options.ingestToken)) ||
      !validText(options.gameId, 64) || !validText(options.gameVersion, 64) || !validText(options.platform, 32) ||
      (options.ingestToken !== undefined && !validText(options.ingestToken, 4096))) return undefined
  return base + '/api/v1/events/batch'
}

export function snapshot(properties: Properties | undefined, budget: number): Properties {
  if (properties === undefined) return {}
  if (!plainObject(properties)) throw new Error('invalid_properties')
  const stack: object[] = []
  let bytes = 0
  function add(size: number) {
    bytes += size
    if (bytes > budget) throw new Error('properties_too_large')
  }
  function copy(value: any, depth: number): PropertyValue {
    if (depth > 20) throw new Error('properties_too_deep')
    if (value === null) return null
    if (typeof value === 'string') {
      if (value.length > budget - bytes) throw new Error('properties_too_large')
      add(utf8Length(value) + 5)
      return value
    }
    if (typeof value === 'boolean') { add(1); return value }
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) throw new Error('invalid_number')
      add(8)
      return value
    }
    const array = Array.isArray(value)
    if ((!array && !plainObject(value)) || stack.indexOf(value) !== -1) throw new Error('invalid_properties')
    stack.push(value)
    add(5)
    if (array) {
      const items: PropertyValue[] = []
      for (let i = 0; i < value.length; i++) {
        add(String(i).length + 2)
        items.push(copy(value[i], depth + 1))
      }
      stack.pop()
      return items
    }
    const record: Properties = Object.create(null)
    for (const key of Object.keys(value)) {
      if (key.indexOf('\u0000') !== -1) throw new Error('invalid_property_key')
      const item = value[key]
      if (item === undefined) continue
      add(utf8Length(key) + 2)
      record[key] = copy(item, depth + 1)
    }
    stack.pop()
    return record
  }
  const cloned = copy(properties, 0) as Properties
  if (utf8Length(JSON.stringify(cloned)) > budget) throw new Error('properties_too_large')
  return cloned
}

function plainObject(value: any): boolean {
  if (!value || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

const oldestTime = Date.UTC(2000, 0, 1)
export function validTime(value: number): boolean {
  return integer(value) && value >= oldestTime && value <= 253402300799999
}

export function validStoredEvent(value: any, platform: string): value is EventRecord {
  if (!value || value.schema_version !== 1 || value.platform !== platform ||
      !validText(value.event_id, 128) || !validText(value.anonymous_id, 128) || !validText(value.session_id, 128) ||
      !validText(value.game_version, 64) || !validText(value.event_name, 64) ||
      !integer(value.sequence) || !integer(value.elapsed_ms) || !plainObject(value.properties) ||
      typeof value.timestamp !== 'string') return false
  const time = Date.parse(value.timestamp)
  return validTime(time) && new Date(time).toISOString() === value.timestamp
}

export function responseObject(response: Response): any {
  if (typeof response.body !== 'string') return response.body
  try { return JSON.parse(response.body) } catch (_) { return undefined }
}

export function retryAfter(response: Response, now: number): number {
  const headers = response.headers
  if (!headers) return 0
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== 'retry-after') continue
    const raw = headers[key]
    if (typeof raw !== 'string' || !raw.trim()) return 0
    const value = raw.trim()
    if (/^[0-9]+$/.test(value)) {
      const ms = Number(value) * 1000
      return Number.isFinite(ms) ? ms : 0
    }
    const instant = Date.parse(value)
    return Number.isFinite(instant) ? Math.max(0, instant - now) : 0
  }
  return 0
}
