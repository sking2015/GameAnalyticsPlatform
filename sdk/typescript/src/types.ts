export type Environment = 'test' | 'production'
export type PropertyValue = null | string | boolean | number | PropertyValue[] | Properties
export interface Properties { [key: string]: PropertyValue | undefined }

export interface EventRecord {
  event_id: string
  schema_version: 1
  event_name: string
  anonymous_id: string
  session_id: string
  sequence: number
  timestamp: string
  elapsed_ms: number
  game_version: string
  platform: string
  properties: Properties
}

export interface DeviceInfo {
  device_model?: string
  os?: string
  network_type?: string
  host_version?: string
}

export interface SessionContext {
  online_mode?: 'online' | 'offline'
  launch_source?: string
}

export interface Request {
  url: string
  method: 'POST'
  body: string
  headers: { [key: string]: string }
  timeoutMs: number
}

export interface Response {
  status: number
  body: any
  headers?: { [key: string]: string | undefined }
}

export interface StorageAdapter {
  get(key: string): string | null | Promise<string | null>
  set(key: string, value: string): void | Promise<void>
}

export type CancelTimer = () => void
export interface PlatformAdapter {
  request(request: Request): Promise<Response>
  storage?: StorageAdapter
  createId(): string
  now(): number
  schedule(callback: () => void, delayMs: number): CancelTimer
  monotonicNow?(): number
  random?(): number
  isOnline?(): boolean
  deviceInfo?(): DeviceInfo
  log?(code: string): void
}

export interface AnalyticsOptions {
  baseUrl: string
  gameId: string
  environment: Environment
  gameVersion: string
  platform: string
  ingestToken?: string
  enabled?: boolean
  debug?: boolean
  batchSize?: number
  maxBatchBytes?: number
  maxPropertiesBytes?: number
  maxQueueEvents?: number
  maxQueueBytes?: number
  maxEventAgeMs?: number
  flushIntervalMs?: number
  requestTimeoutMs?: number
  retryBaseMs?: number
  retryMaxMs?: number
}

export interface FlushResult {
  status: 'sent' | 'empty' | 'disabled' | 'deferred' | 'blocked'
  accepted: number
  duplicates: number
  dropped: number
  pending: number
}
