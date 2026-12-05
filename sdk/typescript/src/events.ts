import { integer, validText } from './protocol'
import type { Properties } from './types'
import { runtimeErrorDiagnostics } from './runtime-diagnostics'
import type { RuntimeErrorDetails } from './runtime-diagnostics'

export type Outcome = { result: 'success' } | { result: 'failure'; error_code: string }
type Kind = 'stage' | 'login' | 'attempt' | 'opportunity' | 'preload' | 'ad'
interface Reference<K extends Kind> { readonly kind: K; readonly id: string }
export type Stage = Reference<'stage'>
export type Login = Reference<'login'>
export type LevelAttempt = Reference<'attempt'>
export type AdOpportunity = Reference<'opportunity'>
export type AdPreload = Reference<'preload'>
export type AdTrace = Reference<'ad'>

export interface Activity {
  scene?: string
  level?: number
}

export interface ShowOptions { preload?: AdPreload; rewardExpected?: boolean }

export interface LevelEventOptions {
  progress?: number
  rewardId?: string
  durationMs?: number
  reason?: string
  customData?: Properties
}

interface EventSink {
  record(name: string, properties?: Properties): boolean
  runtimeError?(properties: Properties, diagnostics: Properties): boolean
  identity(): object
  id(): string | undefined
  clock(): number
}

interface Link {
  session: object
  started: number
  kind: Kind
  properties: Properties
  result?: 'success' | 'failure'
  closed?: boolean
}

export class StandardEvents {
  private readonly links = new WeakMap<object, Link>()
  private reportingRuntimeError = false
  constructor(private readonly sink: EventSink) {}

  boot(startupType?: string): boolean { return this.record('app_boot', { startup_type: startupType }) }
  gameReady(ms?: number): boolean { return this.safe(false, () => this.record('game_ready', this.duration(ms))) }
  startupError(stage: string, errorCode: string): boolean {
    return this.safe(false, () => this.record('startup_error', { stage: this.text(stage), error_code: this.text(errorCode) }))
  }
  stageStart(stage: string): Stage | undefined {
    return this.safe(undefined, () => this.begin('stage', 'startup_stage_start', id =>
      ({ stage: this.text(stage), stage_trace_id: id })))
  }
  stageEnd(stage: Stage | undefined, result: Outcome, ms?: number): boolean {
    return this.resolve(stage, 'stage', () => 'startup_stage_end', result, ms, true)
  }

  loginStart(): Login | undefined { return this.begin('login', 'login_start', () => ({})) }
  loginResult(login: Login | undefined, result: Outcome, ms?: number): boolean {
    return this.resolve(login, 'login', () => 'login_result', result, ms, true)
  }
  offlineModeEnter(reason: string): boolean {
    return this.safe(false, () => this.record('offline_mode_enter', { reason: this.text(reason), online_mode: 'offline' }))
  }

  homeEnter(scene: string): boolean { return this.scene('home_enter', scene) }
  tutorialStart(scene: string): boolean { return this.scene('tutorial_start', scene) }
  tutorialComplete(scene: string, ms?: number): boolean { return this.scene('tutorial_complete', scene, ms) }

  levelStart(level: number, scene?: string): LevelAttempt | undefined {
    return this.safe(undefined, () => this.begin('attempt', 'level_start', id =>
      ({ level: this.level(level), attempt_id: id, scene })))
  }
  levelRetry(previous: LevelAttempt | undefined, scene?: string): LevelAttempt | undefined {
    return this.safe(undefined, () => {
      const link = this.find(previous, 'attempt')
      return link ? this.levelStart(link.properties.level as number, scene || link.properties.scene as string | undefined) : undefined
    })
  }
  levelComplete(attempt: LevelAttempt | undefined, ms?: number): boolean {
    return this.resolve(attempt, 'attempt', () => 'level_complete', { result: 'success' }, ms)
  }
  levelFail(attempt: LevelAttempt | undefined, reason?: string, ms?: number): boolean {
    return this.resolve(attempt, 'attempt', () => 'level_fail', { result: 'failure', error_code: 'level_fail' }, ms, false, { reason })
  }

  levelProgress(attempt: LevelAttempt | undefined, checkpoint: string, progress: number): boolean {
    return this.levelCheckpoint(attempt, 'level_progress', checkpoint, { progress })
  }

  levelEvent(attempt: LevelAttempt | undefined, checkpoint: string, options: LevelEventOptions = {}): boolean {
    return this.safe(false, () => {
      const { progress, rewardId, durationMs, reason, customData } = options
      return this.levelCheckpoint(attempt, 'level_event', checkpoint, {
        progress, reward_id: rewardId === undefined ? undefined : this.text(rewardId),
        ...this.duration(durationMs), reason: reason === undefined ? undefined : this.text(reason), custom_data: customData,
      })
    })
  }

  adOpportunity(placement: string, level?: number): AdOpportunity | undefined {
    return this.safe(undefined, () => this.begin('opportunity', 'ad_opportunity', id => ({
      opportunity_id: id, placement: this.text(placement), level: level === undefined ? undefined : this.level(level),
    })))
  }
  adClick(opportunity: AdOpportunity | undefined): boolean {
    return this.safe(false, () => {
      const link = this.find(opportunity, 'opportunity')
      return !!link && this.record('ad_button_click', link.properties)
    })
  }
  preloadStart(placement: string): AdPreload | undefined {
    return this.safe(undefined, () => this.begin('preload', 'ad_preload_start', id =>
      ({ placement: this.text(placement), preload_id: id })))
  }
  preloadResult(preload: AdPreload | undefined, result: Outcome, ms?: number): boolean {
    return this.resolve(preload, 'preload', status => 'ad_preload_' + (status === 'success' ? 'success' : 'fail'), result, ms)
  }
  adShowRequest(opportunity: AdOpportunity | undefined, options: ShowOptions = {}): AdTrace | undefined {
    return this.safe(undefined, () => {
      const link = this.find(opportunity, 'opportunity')
      if (!link) return undefined
      const preload = this.find(options.preload, 'preload')
      const preloadId = preload && preload.result === 'success' && preload.properties.placement === link.properties.placement
        ? preload.properties.preload_id : undefined
      return this.begin('ad', 'ad_show_request', id => ({
        ...link.properties, ad_trace_id: id, preload_id: preloadId, reward_expected: options.rewardExpected,
      }))
    })
  }
  adShowResult(trace: AdTrace | undefined, result: Outcome, ms?: number): boolean {
    return this.resolve(trace, 'ad', status => 'ad_show_' + (status === 'success' ? 'success' : 'fail'), result, ms)
  }
  adComplete(trace: AdTrace | undefined, ms?: number): boolean { return this.closeAd(trace, 'ad_complete', ms) }
  adSkip(trace: AdTrace | undefined, ms?: number): boolean { return this.closeAd(trace, 'ad_skip', ms) }
  adRewardGranted(trace: AdTrace | undefined): boolean {
    return this.safe(false, () => {
      const link = this.find(trace, 'ad')
      // Preserve real repeated or unexpected rewards for backend diagnostics.
      return !!link && this.record('ad_reward_granted', this.adKey(link))
    })
  }

  shortcutOffer(source: string): boolean { return this.entry('shortcut_offer', source) }
  shortcutClick(source: string): boolean { return this.entry('shortcut_click', source) }
  shortcutResult(source: string, result: Outcome): boolean { return this.entry('shortcut_result', source, result) }
  sidebarOffer(source: string): boolean { return this.entry('sidebar_offer', source) }
  sidebarClick(source: string): boolean { return this.entry('sidebar_click', source) }
  sidebarRewardClaim(source: string, result: Outcome): boolean { return this.entry('sidebar_reward_claim', source, result) }

  sessionShow(activity?: Activity): boolean { return this.activity('session_show', activity) }
  sessionHide(activity?: Activity): boolean { return this.activity('session_hide', activity) }
  heartbeat(activity?: Activity): boolean { return this.activity('session_heartbeat', activity) }
  runtimeError(code: string, stage?: string, details?: string | RuntimeErrorDetails): boolean {
    if (this.reportingRuntimeError) return false
    this.reportingRuntimeError = true
    try {
      const common = { error_code: this.text(code), stage }
      const diagnostics = this.safe<Properties>({}, () => runtimeErrorDiagnostics(code, details))
      if (this.sink.runtimeError) return this.sink.runtimeError(common, diagnostics)
      return this.record('runtime_error', { ...common, ...diagnostics })
    } catch (_) { return false } finally { this.reportingRuntimeError = false }
  }
  networkError(code: string, stage?: string, sanitizedMessage?: string): boolean {
    return this.error('network_error', code, stage, sanitizedMessage)
  }

  private begin<K extends Kind>(kind: K, name: string, props: (id: string) => Properties): Reference<K> | undefined {
    return this.safe(undefined, () => {
      const id = this.sink.id()
      if (!id) return undefined
      const properties = props(id)
      const handle = Object.freeze({ kind, id })
      const link = { kind, properties, session: this.sink.identity(), started: this.sink.clock() }
      if (!this.record(name, properties)) return undefined
      this.links.set(handle, link)
      return handle
    })
  }

  private find(handle: Reference<Kind> | undefined, kind: Kind): Link | undefined {
    const link = handle && this.links.get(handle)
    return link && link.kind === kind && link.session === this.sink.identity() ? link : undefined
  }

  private levelCheckpoint(attempt: LevelAttempt | undefined, name: 'level_progress' | 'level_event',
    checkpoint: string, fields: Properties): boolean {
    return this.safe(false, () => {
      const link = this.find(attempt, 'attempt')
      if (!link || link.result) return false
      const progress = fields.progress
      if ((name === 'level_progress' || progress !== undefined) && (!integer(progress) || progress === 0)) return false
      return this.record(name, { ...link.properties, ...fields, checkpoint: this.text(checkpoint) })
    })
  }

  private resolve(handle: Reference<Kind> | undefined, kind: Kind, name: (status: Outcome['result']) => string,
    outcome: Outcome, ms?: number, includeResult = false, extra: Properties = {}): boolean {
    return this.safe(false, () => {
      const link = this.find(handle, kind)
      if (!link || link.result) return false
      const result = this.outcome(outcome)
      const common = kind === 'ad' ? this.adKey(link) : link.properties
      const fields = { ...common, ...extra, ...this.duration(ms, link) }
      if (includeResult) fields.result = result.result
      if (kind !== 'attempt' && result.result === 'failure') fields.error_code = result.error_code
      if (!this.record(name(result.result), fields)) return false
      link.result = result.result
      return true
    })
  }

  private closeAd(trace: AdTrace | undefined, name: string, ms?: number): boolean {
    return this.safe(false, () => {
      const link = this.find(trace, 'ad')
      if (!link || link.closed) return false
      if (!this.record(name, { ...this.adKey(link), ...this.duration(ms) })) return false
      link.closed = true
      return true
    })
  }

  private adKey(link: Link): Properties {
    const { ad_trace_id, placement } = link.properties
    return { ad_trace_id, placement }
  }

  private scene(name: string, scene: string, ms?: number): boolean {
    return this.safe(false, () => this.record(name, { scene: this.text(scene), ...this.duration(ms) }))
  }

  private entry(name: string, source: string, outcome?: Outcome): boolean {
    return this.safe(false, () => this.record(name, { source: this.text(source), ...(outcome ? this.outcome(outcome) : {}) }))
  }

  private activity(name: string, activity?: Activity): boolean {
    return this.safe(false, () => this.record(name, activity ? {
      scene: activity.scene,
      level: activity.level === undefined ? undefined : this.level(activity.level),
    } : {}))
  }

  private error(name: string, code: string, stage?: string, sanitizedMessage?: string): boolean {
    return this.safe(false, () => this.record(name, { error_code: this.text(code), stage, sanitized_message: sanitizedMessage }))
  }

  private outcome(value: Outcome): Outcome {
    if (value.result === 'success') return { result: 'success' }
    if (value.result === 'failure') return { result: 'failure', error_code: this.text(value.error_code) }
    throw new Error('invalid_outcome')
  }

  private duration(ms?: number, link?: Link): Properties {
    const value = ms !== undefined ? ms : link && Math.max(0, Math.floor(this.sink.clock() - link.started))
    if (value !== undefined && !integer(value)) throw new Error('invalid_duration')
    return { duration_ms: value }
  }

  private text(value: string): string {
    if (!validText(value, 128)) throw new Error('invalid_property')
    return value
  }

  private level(value: number): number {
    if (!integer(value) || value === 0) throw new Error('invalid_level')
    return value
  }

  private record(name: string, props: Properties): boolean {
    return this.safe(false, () => this.sink.record(name, props))
  }

  private safe<T>(fallback: T, work: () => T): T {
    try { return work() } catch (_) { return fallback }
  }
}
