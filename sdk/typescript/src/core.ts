import { endpointOf, integer, limitsOf, responseObject, retryAfter, snapshot, utf8Length, validStoredEvent, validText, validTime } from './protocol'
import type { Limits } from './protocol'
import { StandardEvents } from './events'
import type { AnalyticsOptions, CancelTimer, EventRecord, FlushResult, PlatformAdapter, Properties, Request, Response, SessionContext } from './types'

interface Session {
  id?: string
  started?: number
  elapsed: number
  sequence: number
  context: SessionContext
}

interface Queued {
  event: EventRecord
  json: string
  bytes: number
}

export class Analytics {
  readonly events: StandardEvents
  private readonly endpoint: string | undefined
  private readonly limits: Limits
  private readonly options: AnalyticsOptions
  private readonly adapter: PlatformAdapter
  private enabled = false
  private debug = false
  private installId: string | undefined
  private initialized = false
  private persistent = true
  private device: Properties = {}
  private session: Session = { elapsed: 0, sequence: 0, context: {} }
  private lifecycle = 0
  private queue: Queued[] = []
  private queueBytes = 2
  private captureCount = 0
  private captureBytes = 0
  private readonly locked = new Set<string>()
  private lane: Promise<void> = Promise.resolve()
  private checkpointPending = false
  private flight?: Promise<FlushResult>
  private timer?: { cancel: CancelTimer; at: number }
  private retryAt = 0
  private failures = 0
  private paused = false
  private sendLimit: number

  constructor(options: AnalyticsOptions, adapter: PlatformAdapter) {
    this.adapter = adapter
    let settings: AnalyticsOptions
    let endpoint: string | undefined
    let limits = limitsOf({} as AnalyticsOptions)
    try {
      settings = { ...options }
      limits = limitsOf(settings)
      endpoint = endpointOf(settings)
    } catch (_) {
      settings = {} as AnalyticsOptions
    }
    this.options = settings
    this.endpoint = endpoint
    this.limits = limits
    this.sendLimit = limits.batchSize
    this.enabled = !!endpoint && settings.enabled !== false
    this.debug = settings.debug === true
    this.events = new StandardEvents({
      record: (name, props) => this.track(name, props),
      runtimeError: (props, diagnostics) => this.capture('runtime_error', props, diagnostics),
      identity: () => this.session,
      id: () => this.makeId(),
      clock: () => this.elapsedClock(),
    })
    if (!endpoint) this.log('invalid_configuration')
    if (this.enabled) this.resume()
  }

  isEnabled(): boolean { return this.enabled }

  setEnabled(enabled: boolean): void {
    const next = enabled && !!this.endpoint
    if (next === this.enabled) return
    this.enabled = next
    this.lifecycle++
    if (!next) this.cancelTimer()
    else {
      this.paused = false
      this.resume()
    }
  }

  setDebug(debug: boolean): void { this.debug = debug }

  setContext(context: SessionContext): void {
    try {
      const { online_mode, launch_source } = context
      this.session.context = {
        online_mode: online_mode === 'online' || online_mode === 'offline' ? online_mode : undefined,
        launch_source: validText(launch_source, 128) ? launch_source : undefined,
      }
    } catch (_) { this.log('invalid_context') }
  }

  startSession(): void {
    this.session = { started: this.elapsedClock(), elapsed: 0, sequence: 0, context: {} }
  }

  onForeground(context?: SessionContext): void {
    if (context) this.setContext(context)
    this.track('session_show')
    void this.flush()
  }

  onBackground(): Promise<FlushResult> {
    this.track('session_hide')
    return this.flush()
  }

  track(eventName: string, properties?: Properties): boolean {
    return this.capture(eventName, properties)
  }

  private capture(eventName: string, properties?: Properties, diagnostics?: Properties): boolean {
    if (!this.enabled) return false
    if (this.captureCount >= this.limits.maxQueueEvents) {
      this.log('capture_queue_full')
      return false
    }
    try {
      if (!validText(eventName, 64)) throw new Error('invalid_event_name')
      const time = this.wallClock()
      if (!validTime(time)) throw new Error('invalid_timestamp')
      const session = this.session
      const props = snapshot(properties, this.limits.maxPropertiesBytes)
      const fitDiagnostics = (common: Properties): Properties => {
        if (diagnostics) {
          try {
            return snapshot(Object.assign(Object.create(null), common, diagnostics), this.limits.maxPropertiesBytes)
          } catch (_) { /* Keep the base event under smaller configured limits. */ }
        }
        return common
      }
      const reservedBytes = utf8Length(JSON.stringify(fitDiagnostics(props))) + 1024
      if (this.captureBytes + reservedBytes > Math.max(this.limits.maxQueueBytes, 1024 + this.limits.maxPropertiesBytes)) {
        this.log('capture_queue_full')
        return false
      }
      const epoch = this.lifecycle
      const context = session.context
      const clock = this.elapsedClock()
      if (session.started === undefined) session.started = clock
      const elapsed = Math.max(session.elapsed, Math.floor(clock - session.started))
      session.elapsed = Math.min(elapsed, Number.MAX_SAFE_INTEGER)
      const sequence = ++session.sequence
      this.captureCount++
      this.captureBytes += reservedBytes
      const release = () => { this.captureCount--; this.captureBytes -= reservedBytes }
      const job = this.serial(async () => {
        if (!this.enabled || epoch !== this.lifecycle) return
        await this.initialize()
        if (!this.enabled || epoch !== this.lifecycle || !this.installId) return
        if (!session.id) session.id = this.makeId()
        const id = this.makeId()
        if (!session.id || !id) return
        const event: EventRecord = {
          event_id: id, schema_version: 1, event_name: eventName, anonymous_id: this.installId,
          session_id: session.id, sequence, timestamp: new Date(time).toISOString(),
          elapsed_ms: Math.min(elapsed, Number.MAX_SAFE_INTEGER),
          game_version: this.options.gameVersion, platform: this.options.platform,
          properties: fitDiagnostics(snapshot(Object.assign(Object.create(null), this.device, context, props), this.limits.maxPropertiesBytes)),
        }
        this.expire(this.wallClock())
        this.append(event)
      })
      void job.then(() => {
        release()
        this.checkpoint()
        this.scheduleFlush()
      }, () => { release(); this.log('track_failed') })
      return true
    } catch (_) {
      this.log('invalid_event')
      return false
    }
  }

  flush(): Promise<FlushResult> {
    if (!this.enabled) return Promise.resolve(this.result('disabled'))
    if (this.flight) return this.flight
    this.paused = false
    this.cancelTimer()
    const clear = (result: FlushResult) => {
      this.flight = undefined
      this.scheduleFlush()
      return result
    }
    this.flight = this.drain().then(clear, () => {
      this.defer()
      this.log('flush_failed')
      return clear(this.result('deferred'))
    })
    return this.flight
  }

  private resume(): void {
    void this.serial(async () => {
      if (!this.enabled) return
      await this.initialize()
      if (this.expire(this.wallClock())) await this.save()
    }).then(() => this.scheduleFlush(), () => this.log('initialize_failed'))
  }

  private serial<T>(work: () => T | Promise<T>): Promise<T> {
    const job = this.lane.then(work)
    this.lane = job.then(() => {}, () => {})
    return job
  }

  private installKey(): string {
    return 'gameanalytics.v1:' + JSON.stringify([this.options.environment, this.options.gameId, this.options.platform])
  }

  private queueKey(): string {
    return this.installKey() + ':queue:' + this.endpoint
  }

  private async initialize(): Promise<void> {
    if (this.initialized) return
    const storage = this.adapter.storage
    try {
      if (storage) {
        const id = await storage.get(this.installKey())
        if (validText(id, 128)) this.installId = id
        const raw = await storage.get(this.queueKey())
        if (raw) this.restore(raw)
      }
    } catch (_) {
      this.persistent = false
      this.log('storage_read_failed')
    }
    if (!this.installId) {
      this.installId = this.makeId()
      if (!this.installId) return
      if (storage && this.persistent) {
        try { await storage.set(this.installKey(), this.installId) }
        catch (_) { this.persistent = false; this.log('install_save_failed') }
      }
    }
    try {
      const info = this.adapter.deviceInfo && this.adapter.deviceInfo()
      if (info) {
        for (const key of ['device_model', 'os', 'network_type', 'host_version'] as const) {
          const value = info[key]
          if (validText(value, 128)) this.device[key] = value
        }
      }
    } catch (_) { this.log('device_info_failed') }
    this.initialized = true
  }

  private restore(raw: string): void {
    try {
      // Allow an older compatible configuration to have used a larger cache.
      if (raw.length > 8 * 1024 * 1024) throw new Error('cache_too_large')
      const records = JSON.parse(raw)
      if (!Array.isArray(records)) throw new Error('invalid_cache')
      const now = this.wallClock()
      const seen = new Set<string>()
      for (const record of records) {
        if (!validStoredEvent(record, this.options.platform) || seen.has(record.event_id) ||
            now - Date.parse(record.timestamp) >= this.limits.maxEventAgeMs) continue
        try {
          const props = snapshot(record.properties, this.limits.maxPropertiesBytes)
          // Copy explicit wire fields so stale or unknown cached keys cannot block a batch.
          this.append({
            event_id: record.event_id, schema_version: 1, event_name: record.event_name,
            anonymous_id: record.anonymous_id, session_id: record.session_id, sequence: record.sequence,
            timestamp: record.timestamp, elapsed_ms: record.elapsed_ms, game_version: record.game_version,
            platform: record.platform, properties: props,
          })
          seen.add(record.event_id)
        } catch (_) { this.log('invalid_cached_event') }
      }
    } catch (_) { this.log('invalid_cache') }
  }

  private async save(): Promise<void> {
    const storage = this.adapter.storage
    if (!storage || !this.persistent) return
    try { await storage.set(this.queueKey(), '[' + this.queue.map(item => item.json).join(',') + ']') }
    catch (_) { this.log('queue_save_failed') }
  }

  private checkpoint(): void {
    if (this.checkpointPending) return
    this.checkpointPending = true
    void this.serial(async () => {
      this.checkpointPending = false
      await this.save()
    }).catch(() => this.log('queue_save_failed'))
  }

  private append(event: EventRecord): void {
    const json = JSON.stringify(event)
    const bytes = utf8Length(json) + 1
    if (bytes + 1 > this.limits.maxQueueBytes || utf8Length(this.body([json])) > this.limits.maxBatchBytes ||
        this.queue.some(item => item.event.event_id === event.event_id)) {
      this.log('event_not_queued')
      return
    }
    while (this.queue.length >= this.limits.maxQueueEvents || this.queueBytes + bytes > this.limits.maxQueueBytes) {
      const removable = this.queue.findIndex(item => !this.locked.has(item.event.event_id))
      if (removable < 0) {
        this.log('queue_full')
        return
      }
      this.removeAt(removable)
      this.log('event_evicted')
    }
    this.queue.push({ event, json, bytes })
    this.queueBytes += bytes
  }

  private removeAt(index: number): void {
    this.queueBytes -= this.queue[index].bytes
    this.queue.splice(index, 1)
  }

  private expire(now: number): number {
    let dropped = 0
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const event = this.queue[i].event
      if (!this.locked.has(event.event_id) && now - Date.parse(event.timestamp) >= this.limits.maxEventAgeMs) {
        this.removeAt(i)
        dropped++
      }
    }
    return dropped
  }

  private body(records: string[]): string {
    return '{"game_id":' + JSON.stringify(this.options.gameId) + ',"environment":' +
      JSON.stringify(this.options.environment) + ',"events":[' + records.join(',') + ']}'
  }

  private select(remaining: number): Queued[] {
    const batch: Queued[] = []
    let bytes = utf8Length(this.body([]))
    for (let i = 0; i < this.queue.length && i < this.sendLimit && i < remaining; i++) {
      const item = this.queue[i]
      bytes += item.bytes - Number(i === 0)
      if (bytes > this.limits.maxBatchBytes) break
      batch.push(item)
    }
    return batch
  }

  private async drain(): Promise<FlushResult> {
    const result = this.result('empty')
    let remaining = await this.serial(async () => {
      if (this.enabled) {
        await this.initialize()
        result.dropped += this.expire(this.wallClock())
        // Save before transport so a lost receipt can be retried after restart.
        await this.save()
      }
      return this.queue.length
    })
    while (this.enabled && remaining > 0) {
      if (this.retryAt > this.elapsedClock() || !this.online()) {
        if (this.retryAt <= this.elapsedClock()) this.defer()
        result.status = 'deferred'
        break
      }
      const batch = await this.serial(() => {
        const selected = this.select(remaining)
        for (const item of selected) this.locked.add(item.event.event_id)
        return selected
      })
      if (!batch.length) break
      if (!this.enabled) {
        this.locked.clear()
        break
      }
      let reply: Response | undefined
      try { reply = await this.post(batch) } catch (_) { this.log('request_failed') }
      let retry = false
      const processed = await this.serial(async () => {
        this.locked.clear()
        if (!reply) {
          retry = true
          return 0
        }
        const body = responseObject(reply)
        if (reply.status === 200) {
          if (!body || !integer(body.accepted) || !integer(body.duplicates) ||
              body.accepted + body.duplicates !== batch.length) {
            this.log('unconfirmed_batch')
            retry = true
            return 0
          }
          this.remove(batch)
          result.accepted += body.accepted
          result.duplicates += body.duplicates
          result.status = 'sent'
          this.failures = 0
          this.retryAt = 0
          await this.save()
          return batch.length
        }
        const message = body && typeof body.error === 'string' ? body.error : ''
        const invalid = reply.status === 400 && /^events\[(\d+)\]:/.exec(message)
        if (invalid && Number(invalid[1]) < batch.length) {
          this.remove([batch[Number(invalid[1])]])
          result.dropped++
          this.log('server_rejected_event')
          await this.save()
          return 1
        }
        if (reply.status === 413 || (reply.status === 400 && /^batch must contain /.test(message))) {
          if (batch.length > 1) {
            this.sendLimit = Math.max(1, Math.floor(batch.length / 2))
            return 0
          }
          if (reply.status === 413) {
            this.remove(batch)
            result.dropped++
            this.log('server_event_too_large')
            await this.save()
            return 1
          }
        }
        if (reply.status === 408 || reply.status === 429 || reply.status >= 500) {
          retry = true
          return 0
        }
        this.paused = true
        result.status = 'blocked'
        this.log('server_rejected_batch')
        return 0
      })
      remaining -= processed
      if (retry) {
        this.defer(reply && retryAfter(reply, this.wallClock()))
        result.status = 'deferred'
        break
      }
      if (this.paused) break
    }
    if (!this.enabled) result.status = 'disabled'
    result.pending = this.queue.length
    return result
  }

  private remove(batch: Queued[]): void {
    const ids = new Set(batch.map(item => item.event.event_id))
    for (let i = this.queue.length - 1; i >= 0; i--) if (ids.has(this.queue[i].event.event_id)) this.removeAt(i)
  }

  private post(batch: Queued[]): Promise<Response> {
    const headers: { [key: string]: string } = { 'Content-Type': 'application/json' }
    if (this.options.ingestToken) headers.Authorization = 'Bearer ' + this.options.ingestToken
    const request: Request = {
      url: this.endpoint as string, method: 'POST', body: this.body(batch.map(item => item.json)),
      headers, timeoutMs: this.limits.requestTimeoutMs,
    }
    return new Promise<Response>((resolve, reject) => {
      const cancel = this.adapter.schedule(() => reject(new Error('request_timeout')), request.timeoutMs)
      Promise.resolve().then(() => {
        if (!this.enabled) throw new Error('disabled')
        return this.adapter.request(request)
      }).then(response => {
        this.cancel(cancel)
        resolve(response)
      }, error => {
        this.cancel(cancel)
        reject(error)
      })
    })
  }

  private defer(serverMs = 0): void {
    const base = Math.min(this.limits.retryMaxMs, this.limits.retryBaseMs * Math.pow(2, Math.min(this.failures++, 30)))
    let random = 0.5
    try {
      const value = this.adapter.random && this.adapter.random()
      if (typeof value === 'number' && value >= 0 && value <= 1) random = value
    } catch (_) {}
    const jitter = Math.round(base * (0.5 + random * 0.5))
    this.retryAt = this.elapsedClock() + Math.max(jitter, serverMs)
  }

  private arm(delay: number): void {
    if (!this.enabled || this.paused || this.flight || !this.queue.length) return
    const now = this.elapsedClock()
    const at = Math.max(now + delay, this.retryAt)
    if (this.timer && this.timer.at <= at) return
    this.cancelTimer()
    try {
      const cancel = this.adapter.schedule(() => {
        this.timer = undefined
        void this.flush()
      }, Math.min(0x7fffffff, Math.ceil(at - now)))
      this.timer = { cancel, at }
    } catch (_) { this.log('schedule_failed') }
  }

  private scheduleFlush(): void {
    const deferred = this.retryAt > this.elapsedClock()
    this.arm(deferred || this.queue.length >= this.sendLimit ? 0 : this.limits.flushIntervalMs)
  }

  private cancelTimer(): void {
    if (this.timer) {
      const cancel = this.timer.cancel
      this.timer = undefined
      this.cancel(cancel)
    }
  }

  private cancel(cancel: CancelTimer): void {
    try { cancel() } catch (_) { this.log('timer_cancel_failed') }
  }

  private wallClock(): number {
    try {
      const now = this.adapter.now()
      if (validTime(now)) return now
    } catch (_) {}
    return Date.now()
  }

  private elapsedClock(): number {
    try {
      const clock = this.adapter.monotonicNow && this.adapter.monotonicNow()
      if (typeof clock === 'number' && Number.isFinite(clock)) return clock
    } catch (_) {}
    return this.wallClock()
  }

  private makeId(): string | undefined {
    if (!this.enabled) return undefined
    try {
      const id = this.adapter.createId()
      if (validText(id, 128)) return id
    } catch (_) {}
    this.log('id_generation_failed')
    return undefined
  }

  private online(): boolean {
    try { return !this.adapter.isOnline || this.adapter.isOnline() }
    catch (_) { return true }
  }

  private log(code: string): void {
    try { if (this.debug && this.adapter.log) this.adapter.log(code) } catch (_) {}
  }

  private result(status: FlushResult['status']): FlushResult {
    return { status, accepted: 0, duplicates: 0, dropped: 0, pending: this.queue.length }
  }
}

export function createAnalytics(options: AnalyticsOptions, adapter: PlatformAdapter): Analytics {
  return new Analytics(options, adapter)
}
