import { createHash } from 'node:crypto'

const dates = new Intl.DateTimeFormat('en-CA', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  second: '2-digit', hourCycle: 'h23', timeZone: 'UTC',
})

function parts(format, instant) {
  return Object.fromEntries(format.formatToParts(instant).map(part => [part.type, part.value]))
}

function noon(date, zone, dayOffset = 0) {
  const day = new Date(`${date}T12:00:00Z`)
  if (!Number.isFinite(+day) || day.toISOString().slice(0, 10) !== date) throw new Error('date must be YYYY-MM-DD')
  day.setUTCDate(day.getUTCDate() + dayOffset)
  const format = new Intl.DateTimeFormat('en-CA', { ...dates.resolvedOptions(), timeZone: zone })
  const local = parts(format, day)
  const interpreted = Date.parse(`${local.year}-${local.month}-${local.day}T${local.hour}:${local.minute}:${local.second}Z`)
  return 2 * +day - interpreted
}

export function recentDate(zone, ago) {
  const format = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: zone })
  const { year, month, day } = parts(format, new Date())
  return new Date(Date.parse(`${year}-${month}-${day}T00:00:00Z`) - ago * 86_400_000).toISOString().slice(0, 10)
}

function randomFor(seed) {
  let value = seed >>> 0
  return () => {
    value = (Math.imul(1664525, value) + 1013904223) >>> 0
    return value / 4294967296
  }
}

export function generate({ mode, date, zone, users, version, device, online, platform, seed }) {
  const scope = createHash('sha256').update(JSON.stringify([mode, date, zone, version, device, online, platform, seed]))
    .digest('hex').slice(0, 12)
  const initial = [], late = []
  const anchor = noon(date, zone)
  const timings = [1000, 1500, 2000, 2500, 3000, 3500, 4000, 8000]
  for (let i = 0; i < users; i++) {
    const fixed = mode === 'fixed'
    const slot = i % 10
    const rand = randomFor(seed + Math.imul(i + 1, 2654435761))
    const chance = p => rand() < p
    const user = `m2-${scope}-u${String(i + 1).padStart(3, '0')}`
    const model = device || (i % 2 ? 'Pixel-8' : 'iPhone-14')
    const gameVersion = version || (fixed || i % 2 === 0 ? '1.0.0' : '1.1.0')
    const onlineMode = online === 'mixed' ? ((fixed ? slot >= 6 && slot <= 7 : chance(.22)) ? 'offline' : 'online') : online
    const launch = ['direct', 'shortcut', 'sidebar'][i % 3]
    const ready = fixed ? slot < 8 : chance(.82)
    const subpackageFailure = !ready && (fixed ? slot === 9 : chance(.5))
    const loading = fixed ? timings[slot] ?? 1400 : 1000 + Math.floor(rand() * 6500)
    let sessionNumber = 0
    function session(base, target, build = gameVersion) {
      const sessionID = `${user}-s${++sessionNumber}`
      let seq = 0
      return (eventName, elapsed, properties = {}) => target.push({
        event_id: `${sessionID}-e${++seq}`, schema_version: 1, event_name: eventName,
        anonymous_id: user, session_id: sessionID, sequence: seq,
        timestamp: new Date(base + elapsed).toISOString(), elapsed_ms: elapsed,
        game_version: build, platform,
        properties: { device_model: model, os: model.startsWith('iPhone') ? 'iOS' : 'Android',
          network_type: i % 3 === 0 ? 'cellular' : 'wifi', online_mode: onlineMode, launch_source: launch, ...properties },
      })
    }
    const emit = session(anchor + (i % 7200)*1000, initial)
    emit('app_boot', 0, { startup_type: 'cold' })
    emit('startup_stage_start', 10, { stage: 'subpackage_load', stage_trace_id: 'sub' })
    if (!fixed && !ready && chance(.15)) continue
    emit('startup_stage_end', 300, { stage: 'subpackage_load', stage_trace_id: 'sub',
      duration_ms: 290, result: subpackageFailure ? 'failure' : 'success', ...(subpackageFailure ? { error_code: 'SUB_LOAD' } : {}) })
    if (subpackageFailure) {
      emit('startup_error', 305, { stage: 'subpackage_load', error_code: 'SUB_LOAD' })
      continue
    }
    const failedLogin = !ready || onlineMode === 'offline'
    emit('startup_stage_start', 310, { stage: 'login', stage_trace_id: 'login' })
    emit('login_start', 310)
    emit('login_result', 500, { duration_ms: 190, result: failedLogin ? 'failure' : 'success',
      ...(failedLogin ? { error_code: 'LOGIN_TIMEOUT' } : {}) })
    emit('startup_stage_end', 510, { stage: 'login', stage_trace_id: 'login', duration_ms: 200,
      result: failedLogin ? 'failure' : 'success', ...(failedLogin ? { error_code: 'LOGIN_TIMEOUT' } : {}) })
    if (!ready) {
      emit('startup_error', 515, { stage: 'login', error_code: 'LOGIN_TIMEOUT' })
      continue
    }
    if (onlineMode === 'offline') emit('offline_mode_enter', 520, { reason: 'login_timeout' })
    emit('game_ready', loading, { duration_ms: loading })
    emit('home_enter', loading + 100, { scene: 'home' })
    if (slot % 3 === 0) {
      emit('tutorial_start', loading + 150, { scene: 'tutorial' })
      emit('tutorial_complete', loading + 200, { scene: 'tutorial', duration_ms: 50 })
    }
    if (launch === 'shortcut') {
      emit('shortcut_offer', loading + 205, { source: 'home' })
      emit('shortcut_click', loading + 210, { source: 'home' })
      emit('shortcut_result', loading + 215, { source: 'home', result: 'success' })
    }
    if (launch === 'sidebar') {
      emit('sidebar_offer', loading + 205, { source: 'home' })
      emit('sidebar_click', loading + 210, { source: 'home' })
      emit('sidebar_reward_claim', loading + 215, { source: 'home', result: 'success' })
    }
    const entering = fixed ? slot < 6 : chance(.82)
    const completed = entering && (fixed ? slot < 4 : chance(.68))
    if (entering) {
      emit('level_start', loading + 1000, { level: 1, attempt_id: 'a1' })
      if (completed) {
        emit('level_complete', loading + 3000, { level: 1, attempt_id: 'a1', duration_ms: 2000 })
        if (fixed ? slot < 3 : chance(.75)) {
          emit('level_start', loading + 3200, { level: 2, attempt_id: 'a2' })
          if (!fixed && chance(.55)) {
            emit('level_complete', loading + 5000, { level: 2, attempt_id: 'a2', duration_ms: 1800 })
            if (chance(.75)) {
              emit('level_start', loading + 5200, { level: 3, attempt_id: 'a3' })
              if (chance(.40)) emit('level_complete', loading + 7200, { level: 3, attempt_id: 'a3', duration_ms: 2000 })
            }
          }
        }
      } else if (fixed ? slot === 4 : chance(.7)) {
        emit('level_fail', loading + 2300, { level: 1, attempt_id: 'a1', duration_ms: 1300, reason: 'lost' })
        emit('level_start', loading + 2500, { level: 1, attempt_id: 'retry1' })
        emit('level_fail', loading + 3900, { level: 1, attempt_id: 'retry1', duration_ms: 1400, reason: 'lost' })
      }
    }
    if (fixed ? slot === 4 : chance(.06)) emit('runtime_error', loading + 4200, { error_code: 'SCENE', stage: 'gameplay' })
    if (fixed ? slot === 7 : chance(.10)) emit('network_error', loading + 4200, { error_code: 'TIMEOUT', stage: 'gameplay' })
    if (fixed ? slot < 4 : chance(.55)) {
      const placement = slot % 2 ? 'home_reward' : 'level_reward'
      const time = loading + (fixed ? (slot + 1) * 10_000 : 8500 + Math.floor(rand() * 30000))
      const common = { placement, level: slot < 3 ? 2 : 1, opportunity_id: 'op1' }
      const linked = { ...common, ad_trace_id: 'ad1' }
      emit('ad_opportunity', time, common)
      if (fixed ? slot < 3 : chance(.7)) {
        emit('ad_button_click', time + 50, linked)
        const hit = fixed ? slot === 0 : chance(.45)
        emit('ad_preload_start', time + 60, { placement, preload_id: 'pre1' })
        emit(hit ? 'ad_preload_success' : 'ad_preload_fail', time + 120,
          { placement, preload_id: 'pre1', duration_ms: 60, ...(hit ? {} : { error_code: 'PRELOAD' }) })
        emit('ad_show_request', time + 150, { ...linked, preload_id: 'pre1', reward_expected: true })
        const success = fixed ? slot < 2 : chance(.8)
        const wait = hit ? 150 : 750
        emit(success ? 'ad_show_success' : 'ad_show_fail', time + 150 + wait,
          { ...linked, duration_ms: wait, ...(success ? {} : { error_code: 'SDK_SHOW' }) })
        if (success) {
          const full = fixed ? slot === 0 : chance(.7)
          emit(full ? 'ad_complete' : 'ad_skip', time + wait + 1000, linked)
          if (full && (fixed || chance(.88))) {
            emit('ad_reward_granted', time + wait + 1100, linked)
            if (!fixed && chance(.08)) emit('ad_reward_granted', time + wait + 1130, linked)
          }
          if (!full && !fixed && chance(.10)) emit('ad_reward_granted', time + wait + 1100, linked)
        }
      }
    }
    for (const [day, returning] of [[1, fixed ? slot === 0 || slot === 6 : chance(.33)],
      [3, fixed ? slot === 1 : chance(.22)], [7, fixed ? slot === 7 : chance(.15)]]) {
      if (!returning) continue
      const returnEvent = session(noon(date, zone, day) + (i % 7200)*1000, slot === 6 && day === 1 ? late : initial,
        version || '1.1.0')
      returnEvent('session_show', 0, { scene: 'home' })
      returnEvent('session_heartbeat', 200, { scene: 'home' })
    }
  }
  return { initial: initial.reverse(), late: late.reverse() }
}

export function capacityEvents(date, zone, offset, count) {
  const anchor = noon(date, zone)
  return Array.from({ length: count }, (_, j) => {
    const index = offset + j
    const user = Math.floor(index / 50)
    const step = index % 50
    const name = ['app_boot', 'game_ready', 'home_enter', 'level_start', 'level_complete'][step] || 'session_heartbeat'
    return {
      event_id: `capacity-${date}-${index}`, schema_version: 1, event_name: name,
      anonymous_id: `capacity-u${user}`, session_id: `capacity-s${user}`, sequence: step + 1,
      timestamp: new Date(anchor + index * 30).toISOString(), elapsed_ms: step * 30,
      platform: user % 2 ? 'web' : 'tiktok', game_version: user % 2 ? '1.1.0' : '1.0.0',
      properties: step === 3 || step === 4 ? { level: 1, attempt_id: 'first' } : {},
    }
  })
}
