import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAnalytics, runtimeErrorDiagnostics } from '../build/src/index.js'
import { createBrowserAdapter } from '../build/adapters/browser.js'
import { config, fakePlatform, response200, settle } from './fake-platform.mjs'

const ok = { result: 'success' }
const fail = { result: 'failure', error_code: 'EXPECTED' }
const options = override => ({
  ...config, baseUrl: 'http://127.0.0.1:8080', environment: 'test', ingestToken: 'test-token', debug: true, ...override,
})

test('runtime diagnostics have fixed fingerprints and preserve release locations', () => {
  const asset = { bundleName: 'battle', assetPath: 'resources/coin.png', assetType: 'SpriteFrame' }
  const a = runtimeErrorDiagnostics('ASSET_LOAD_FAILED', {
    ...asset, error: { errMsg: 'HTTP 404: https://cdn.example.com/resources/coin.png?nonce=abc' },
  })
  const b = runtimeErrorDiagnostics('ASSET_LOAD_FAILED', {
    ...asset, assetPath: 'https://user:pass@new-cdn.example/resources/coin.png?timestamp=202612050001',
    error: { errMsg: 'HTTP 404: https://new-cdn.example/resources/coin.png?nonce=xyz' },
  })
  assert.equal(a.error_fingerprint, 'gap1-8aa4ffd32e9a71fb')
  assert.equal(a.error_fingerprint, b.error_fingerprint)
  assert.notEqual(a.error_fingerprint, runtimeErrorDiagnostics('ASSET_LOAD_FAILED', {
    ...asset, assetPath: 'resources/gem.png', sanitizedMessage: a.sanitized_message,
  }).error_fingerprint)
  const js = runtimeErrorDiagnostics('JS_ERROR', { error: { name: 'TypeError', message: 'Cannot read coin',
    stack: 'TypeError: Cannot read coin\n at tick (https://cdn.example.com/js/game.min.js?v=2026:104:22)\n next@js/entry.js:2:3' } })
  assert.equal(js.error_fingerprint, 'gap1-89a3c65de31d95d5')
  assert.equal(js.stack_trace, 'js/game.min.js:104:22\njs/entry.js:2:3')
  assert.deepEqual([js.source_file, js.line_number, js.column_number], ['js/game.min.js', 104, 22])
  assert.notEqual(js.error_fingerprint, runtimeErrorDiagnostics('JS_ERROR', { error: new RangeError('Invalid size') }).error_fingerprint)
})

test('runtime diagnostics redact unsafe data, clip UTF-8, and isolate hostile host callbacks', async () => {
  const h = fakePlatform()
  const sdk = createAnalytics(options(), h.adapter)
  assert.equal(sdk.events.runtimeError('LEGACY', 'boot'), true)
  assert.equal(sdk.events.runtimeError('LEGACY_MESSAGE', 'boot', 'Setup was interrupted'), true)
  const error = {
    get message() {
      assert.equal(sdk.events.runtimeError('RECURSIVE'), false)
      throw new Error('blocked accessor')
    },
    errMsg: 'Authorization: Bearer sample-secret',
    stack: 'Error\n at login (C:\\Users\\Personal\\game.min.js:3:5)\n' +
      Array.from({ length: 18 }, (_, i) => `at tick (js/build-${i}.js:2:9)`).join('\n'),
    nickname: 'never read', password: 'never read',
    toJSON() { assert.fail('the error object must never be serialized') },
  }
  assert.equal(sdk.events.runtimeError('JS_ERROR', 'boot', { error, level: -1, wave: 0 }), true)
  assert.equal((await sdk.flush()).accepted, 3)
  const [legacy, oldMessage, detailed] = h.records().map(event => event.properties)
  assert.deepEqual(legacy, { error_code: 'LEGACY', stage: 'boot' })
  assert.equal(oldMessage.sanitized_message, 'Setup was interrupted')
  assert.equal(detailed.stack_trace.split('\n').length, 12)
  assert.ok(detailed.stack_trace.startsWith('game.min.js:3:5'))
  assert.ok(!JSON.stringify(detailed).match(/sample-secret|Personal|never read/))
  assert.equal(detailed.wave, 0)
  for (const key of ['sanitized_message', 'level', 'nickname', 'password']) assert.equal(detailed[key], undefined)
  const clipped = runtimeErrorDiagnostics('JS_ERROR', '🚨'.repeat(250))
  assert.equal(Buffer.byteLength(clipped.sanitized_message), 512)
  const small = fakePlatform()
  const constrained = createAnalytics(options({ maxPropertiesBytes: 256 }), small.adapter)
  assert.equal(constrained.events.runtimeError('JS_ERROR', 'boot', '故'.repeat(300)), true)
  assert.equal((await constrained.flush()).accepted, 1)
  assert.deepEqual(small.records()[0].properties, { error_code: 'JS_ERROR', stage: 'boot' })
})

test('capture is asynchronous, immutable, and produces the complete frozen wire payload', async () => {
  const h = fakePlatform({ deviceInfo: () => ({ device_model: 'Pixel', os: 'Android', serial: 'private' }) })
  const sdk = createAnalytics(options(), h.adapter)
  let storageReads = 0
  const read = h.adapter.storage.get
  h.adapter.storage.get = key => { storageReads++; return read(key) }
  const props = { count: 1, nested: { value: '原始' } }
  sdk.setContext({ launch_source: 'sidebar', online_mode: 'online' })
  assert.equal(sdk.track('custom_event', props), true)
  assert.equal(storageReads, 0)
  assert.equal(h.calls.length, 0)
  props.nested.value = 'edited after capture'
  h.elapse(120)
  sdk.events.gameReady(120)
  const result = await sdk.flush()
  assert.deepEqual(result, { status: 'sent', accepted: 2, duplicates: 0, dropped: 0, pending: 0 })
  const call = h.calls[0]
  assert.equal(call.url, options().baseUrl + '/api/v1/events/batch')
  assert.deepEqual(call.headers, { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' })
  const [one, two] = call.batch.events
  assert.deepEqual(one, {
    event_id: one.event_id, schema_version: 1, event_name: 'custom_event', anonymous_id: two.anonymous_id, session_id: two.session_id,
    sequence: 1, elapsed_ms: 0, timestamp: new Date(h.clock.wall - 120).toISOString(), game_version: '1.0.0', platform: 'tiktok',
    properties: { device_model: 'Pixel', os: 'Android', launch_source: 'sidebar', online_mode: 'online', count: 1, nested: { value: '原始' } },
  })
  assert.equal(two.sequence, 2)
  assert.equal(two.elapsed_ms, 120)
  assert.notEqual(two.event_id, one.event_id)
})

test('standard helpers maintain valid stage, level, advertising and lifecycle links', async () => {
  const h = fakePlatform()
  const sdk = createAnalytics(options(), h.adapter)
  const e = sdk.events
  e.boot('cold')
  const stage = e.stageStart('subpackage_load')
  h.elapse(90)
  assert.equal(e.stageEnd(stage, fail), true)
  assert.equal(e.stageEnd(stage, ok), false)
  e.startupError('subpackage_load', 'LOAD')
  const login = e.loginStart()
  e.loginResult(login, fail, 15)
  e.offlineModeEnter('login_failed')
  e.gameReady(500)
  e.homeEnter('home')
  e.tutorialStart('tutorial')
  e.tutorialComplete('tutorial', 800)
  const attempt = e.levelStart(1)
  e.levelFail(attempt, 'lost', 10)
  const retry = e.levelRetry(attempt)
  e.levelComplete(retry, 900)
  assert.notEqual(attempt.id, retry.id)
  const chance = e.adOpportunity('reward', 1)
  e.adClick(chance)
  const unused = e.preloadStart('other')
  e.preloadResult(unused, ok)
  const preload = e.preloadStart('reward')
  e.preloadResult(preload, ok)
  const hit = e.adShowRequest(chance, { preload, rewardExpected: true })
  e.adShowResult(hit, ok, 150)
  e.adComplete(hit)
  assert.equal(e.adSkip(hit), false)
  e.adRewardGranted(hit)
  e.adRewardGranted(hit)
  const miss = e.adShowRequest(chance, { preload: unused })
  e.adShowResult(miss, fail, 750)
  const skip = e.adShowRequest(chance)
  assert.equal(e.adSkip(skip), true)
  assert.equal(e.adShowResult(skip, ok), true)
  e.shortcutOffer('home')
  e.shortcutClick('home')
  e.shortcutResult('home', ok)
  e.sidebarOffer('home')
  e.sidebarClick('home')
  e.sidebarRewardClaim('home', fail)
  e.heartbeat({ level: 1 })
  e.runtimeError('TICK', 'gameplay')
  e.networkError('TIMEOUT')
  sdk.startSession()
  assert.equal(e.adClick(chance), false)
  assert.equal(e.levelComplete(attempt), false)
  e.sessionShow({ scene: 'home' })
  const flushed = await sdk.onBackground()
  assert.equal(flushed.status, 'sent')
  const records = h.records()
  const first = name => records.find(record => record.event_name === name)
  assert.equal(first('startup_stage_end').properties.stage_trace_id, stage.id)
  assert.equal(first('startup_stage_end').properties.duration_ms, 90)
  assert.equal(first('login_result').properties.result, 'failure')
  assert.equal(first('level_fail').properties.attempt_id, attempt.id)
  assert.equal(first('level_complete').properties.attempt_id, retry.id)
  assert.equal(first('ad_button_click').properties.opportunity_id, chance.id)
  assert.equal(first('ad_show_request').properties.preload_id, preload.id)
  assert.equal(first('ad_show_request').properties.reward_expected, true)
  assert.equal(first('ad_complete').properties.ad_trace_id, hit.id)
  assert.equal(first('ad_complete').properties.opportunity_id, undefined)
  assert.equal(first('ad_skip').properties.ad_trace_id, skip.id)
  assert.equal(records.filter(item => item.event_name === 'ad_reward_granted').length, 2)
  const missRequest = records.find(record => record.event_name === 'ad_show_request' && record.properties.ad_trace_id === miss.id)
  assert.equal(missRequest.properties.preload_id, undefined)
  assert.equal(first('ad_show_fail').properties.error_code, 'EXPECTED')
  assert.equal(first('sidebar_reward_claim').properties.error_code, 'EXPECTED')
  assert.equal(first('session_show').sequence, 1)
  assert.notEqual(first('session_show').session_id, records[0].session_id)
  assert.equal(records[records.length - 1].event_name, 'session_hide')
})

test('level checkpoints retain the attempt and distinguish wave start from wave clear', async () => {
  const h = fakePlatform()
  const sdk = createAnalytics(options(), h.adapter)
  const e = sdk.events
  const attempt = e.levelStart(7, 'battle')
  assert.equal(e.levelEvent(attempt, 'battle_start'), true)
  assert.equal(e.levelProgress(attempt, 'wave_start', 2), true)
  assert.equal(e.levelEvent(attempt, 'random_reward', {
    progress: 2, rewardId: 'attack_speed', customData: { offered_reward_ids: ['attack_speed', 'shield'] },
  }), true)
  assert.equal(e.levelEvent(attempt, 'power_fire_start', { progress: 2 }), true)
  assert.equal(e.levelEvent(attempt, 'power_fire_end', { progress: 2, durationMs: 800, reason: 'released' }), true)
  assert.equal(e.levelProgress(attempt, 'wave_clear', 2), true)
  assert.equal(e.levelProgress(attempt, 'wave_start', 0), false)
  assert.equal(e.levelFail(attempt), true)
  assert.equal(e.levelProgress(attempt, 'wave_clear', 3), false)
  const retry = e.levelRetry(attempt)
  assert.equal(e.levelProgress(retry, 'wave_start', 1), true)
  await sdk.flush()

  const rows = h.records().slice(1, 7)
  assert.deepEqual(rows.map(row => [row.event_name, row.properties.checkpoint, row.properties.progress]), [
    ['level_event', 'battle_start', undefined],
    ['level_progress', 'wave_start', 2],
    ['level_event', 'random_reward', 2],
    ['level_event', 'power_fire_start', 2],
    ['level_event', 'power_fire_end', 2],
    ['level_progress', 'wave_clear', 2],
  ])
  assert.ok(rows.every(row => row.properties.attempt_id === attempt.id && row.properties.level === 7))
  assert.equal(rows[2].properties.reward_id, 'attack_speed')
  assert.deepEqual(rows[2].properties.custom_data, { offered_reward_ids: ['attack_speed', 'shield'] })
  assert.equal(rows[4].properties.duration_ms, 800)
  assert.equal(rows[4].properties.reason, 'released')
  assert.equal(h.records().at(-1).properties.attempt_id, retry.id)
  assert.notEqual(attempt.id, retry.id)
})

test('offline storage survives a restart with the same installation and unchanged old event IDs', async () => {
  const first = fakePlatform()
  first.setOnline(false)
  const sdk = createAnalytics(options(), first.adapter)
  sdk.events.boot('cold')
  sdk.track('offline_custom', { enabled: true })
  assert.equal((await sdk.flush()).status, 'deferred')
  const stored = first.persisted()
  assert.equal(stored.length, 2)
  sdk.setEnabled(false)
  const restarted = fakePlatform({ storage: first.storage, now: first.clock.wall + 200 })
  const next = createAnalytics(options({ gameVersion: '1.1.0' }), restarted.adapter)
  next.onForeground()
  assert.equal((await next.flush()).accepted, 3)
  const [boot, offline, foreground] = restarted.records()
  assert.deepEqual([boot, offline], stored)
  assert.equal(foreground.anonymous_id, boot.anonymous_id)
  assert.notEqual(foreground.session_id, boot.session_id)
  assert.equal(foreground.sequence, 1)
  assert.equal(foreground.game_version, '1.1.0')
  assert.deepEqual(restarted.persisted(), [])
})

test('responses with missing or partial receipts retry every original ID', async () => {
  const h = fakePlatform({
    request: (_, { events }, attempt) => {
      if (attempt === 1) throw new Error('connection dropped after writing')
      if (attempt === 2) return { status: 200, body: { accepted: 1, duplicates: 0 } }
      return { status: 200, body: JSON.stringify({ accepted: 0, duplicates: events.length }) }
    },
  })
  const sdk = createAnalytics(options({ retryBaseMs: 10, retryMaxMs: 50 }), h.adapter)
  sdk.track('one')
  sdk.track('two')
  assert.equal((await sdk.flush()).status, 'deferred')
  assert.equal(h.persisted().length, 2)
  await h.advance(9)
  assert.equal(h.calls.length, 1)
  await h.advance(1)
  assert.equal(h.calls.length, 2)
  assert.equal(h.persisted().length, 2)
  await h.advance(20)
  assert.equal(h.calls.length, 3)
  assert.ok(h.calls.every(call => call.body === h.calls[0].body))
  assert.deepEqual(h.persisted(), [])
})

test('429 honors both forms of Retry-After and manual flush cannot bypass it', async () => {
  const h = fakePlatform({
    request: (_, { events }, i) => i === 1 ? { status: 429, body: null, headers: { 'rEtRy-AfTeR': '3' } } :
      i === 2 ? { status: 503, body: null, headers: { 'Retry-After': new Date(h.clock.wall + 6000).toUTCString() } } : response200(events),
  })
  const sdk = createAnalytics(options({ retryBaseMs: 100 }), h.adapter)
  sdk.track('one')
  assert.equal((await sdk.flush()).status, 'deferred')
  assert.equal((await sdk.flush()).status, 'deferred')
  await h.advance(2999)
  assert.equal(h.calls.length, 1)
  await h.advance(1)
  assert.equal(h.calls.length, 2)
  await h.advance(5999)
  assert.equal(h.calls.length, 2)
  await h.advance(1)
  assert.equal(h.calls.length, 3)
  assert.ok(h.calls.every(call => call.body === h.calls[0].body))
})

test('confirmed batches stay removed when a later batch is unavailable', async () => {
  const h = fakePlatform({ request: (_, { events }, n) => n === 2 ? { status: 503, body: {} } : response200(events) })
  const sdk = createAnalytics(options({ batchSize: 2, retryBaseMs: 15 }), h.adapter)
  for (const name of ['a', 'b', 'c', 'd', 'e']) sdk.track(name)
  const first = await sdk.flush()
  assert.deepEqual(first, { status: 'deferred', accepted: 2, duplicates: 0, dropped: 0, pending: 3 })
  await h.advance(15)
  assert.deepEqual(h.calls.map(call => call.batch.events.map(event => event.event_name)), [['a','b'], ['c','d'], ['c','d'], ['e']])
})

test('400 isolates an indexed invalid item, 413 splits, and scope errors preserve the batch', async () => {
  const h = fakePlatform({ request: (_, { events }, i) => {
    if (i === 1) return { status: 400, body: { error: 'events[1]: invalid event_name' } }
    if (events.length > 1 || events[0].event_name === 'too_large') return { status: 413, body: {} }
    if (events[0].event_name === 'blocked') return { status: 400, body: { error: 'game_id or environment is not allowed' } }
    return response200(events)
  } })
  const sdk = createAnalytics(options(), h.adapter)
  for (const name of ['one', 'bad', 'two', 'too_large', 'blocked']) sdk.track(name)
  assert.deepEqual(await sdk.flush(), { status: 'blocked', accepted: 2, duplicates: 0, dropped: 2, pending: 1 })
  assert.deepEqual(h.persisted().map(item => item.event_name), ['blocked'])
  const calls = h.calls.length
  await h.advance(120000)
  assert.equal(h.calls.length, calls)
  assert.equal(h.diagnostics.includes('server_rejected_event'), true)
})

test('bounds cover capture queue, persisted bytes, UTF-8 batches and expiration', async () => {
  const h = fakePlatform()
  const sdk = createAnalytics(options({ maxQueueEvents: 3, maxQueueBytes: 1050, maxBatchBytes: 700, maxEventAgeMs: 100 }), h.adapter)
  h.setOnline(false)
  const event = name => sdk.track(name, { string: '测'.repeat(25) })
  assert.equal(event('old'), true)
  await settle()
  assert.equal(event('middle'), true)
  await settle()
  assert.equal(event('new'), true)
  await settle()
  assert.equal(event('newest'), true)
  await settle()
  assert.ok(Buffer.byteLength(JSON.stringify(h.persisted())) <= 1050)
  assert.equal(h.persisted().some(item => item.event_name === 'old'), false)
  h.setOnline(true)
  const sent = await sdk.flush()
  assert.ok(sent.accepted > 0)
  assert.ok(h.calls.every(call => Buffer.byteLength(call.body) <= 700))
  sdk.track('expired')
  await settle()
  h.elapse(101)
  assert.equal((await sdk.flush()).dropped, 1)
  assert.deepEqual(h.persisted(), [])
})

test('invalid properties, adapter failures and missing transport receipts do not throw into the game', async () => {
  const h = fakePlatform({ request: () => new Promise(() => {}) })
  const read = h.adapter.storage.get
  h.adapter.storage.get = key => { read(key); throw new Error('storage unavailable') }
  h.adapter.deviceInfo = () => { throw new Error('device unavailable') }
  h.adapter.log = () => { throw new Error('log unavailable') }
  const sdk = createAnalytics(options({ requestTimeoutMs: 30, maxPropertiesBytes: 200 }), h.adapter)
  const cyclic = {}
  cyclic.self = cyclic
  assert.equal(sdk.track(' bad name '), false)
  assert.equal(sdk.track('bad', cyclic), false)
  assert.equal(sdk.track('bad', { signal: NaN }), false)
  assert.equal(sdk.track('bad', { long: '测'.repeat(100) }), false)
  assert.equal(sdk.events.levelStart(0), undefined)
  assert.equal(sdk.events.startupError('login', ''), false)
  assert.equal(sdk.track('real'), true)
  const flight = sdk.flush()
  assert.equal(sdk.flush(), flight)
  await h.advance(30)
  assert.deepEqual(await flight, { status: 'deferred', accepted: 0, duplicates: 0, dropped: 0, pending: 1 })
  assert.deepEqual(h.persisted(), [])
})

test('disabled capture is inert, and environment, game and platform caches are separate', async () => {
  const off = fakePlatform()
  const sdk = createAnalytics(options({ enabled: false }), off.adapter)
  assert.equal(sdk.track('not_captured'), false)
  assert.equal((await sdk.flush()).status, 'disabled')
  assert.equal(off.storage.size, 0)
  sdk.setEnabled(true)
  sdk.track('eligible')
  assert.equal((await sdk.flush()).accepted, 1)
  assert.equal(off.records()[0].event_name, 'eligible')
  const originalId = off.records()[0].anonymous_id
  for (const override of [{ gameId: 'other' }, { platform: 'web' }, { environment: 'production', baseUrl: 'https://api.example.com' }]) {
    const other = fakePlatform({ storage: off.storage })
    const project = createAnalytics(options(override), other.adapter)
    project.track('project')
    assert.equal((await project.flush()).accepted, 1)
    assert.notEqual(other.records()[0].anonymous_id, originalId)
  }
  const invalid = createAnalytics(options({ environment: 'production' }), off.adapter)
  assert.equal(invalid.isEnabled(), false)
  assert.equal(invalid.track('invalid'), false)
  assert.equal(createAnalytics(options({ environment: 'production', baseUrl: 'https://api.example.com', ingestToken: undefined }), off.adapter).isEnabled(), false)
  assert.equal(createAnalytics(options({ baseUrl: 'https://user@api.example.com' }), off.adapter).isEnabled(), false)
})

test('queue flushes automatically at the interval and as soon as it fills a batch', async () => {
  const h = fakePlatform()
  const sdk = createAnalytics(options({ batchSize: 2, flushIntervalMs: 100 }), h.adapter)
  sdk.track('first')
  await h.advance(99)
  assert.equal(h.calls.length, 0)
  await h.advance(1)
  assert.deepEqual(h.records().map(event => event.event_name), ['first'])
  sdk.track('second')
  sdk.track('third')
  await h.advance(0)
  assert.equal(h.calls.length, 2)
  assert.deepEqual(h.calls[1].batch.events.map(event => event.event_name), ['second', 'third'])
})

test('simulated browser adapter uses injected device dimensions, secure randomness and no cookies', async () => {
  const configs = []
  const localStorage = new Map()
  globalThis.window = {
    localStorage: { getItem: key => localStorage.get(key) ?? null, setItem: (key, value) => localStorage.set(key, value) },
    crypto: globalThis.crypto, performance, navigator: { onLine: true }, setTimeout, clearTimeout, console,
    fetch: async (url, cfg) => {
      configs.push({ url, cfg })
      return new Response(JSON.stringify({ accepted: JSON.parse(cfg.body).events.length, duplicates: 0 }), { status: 200 })
    },
  }
  try {
    const sdk = createAnalytics(options(), createBrowserAdapter(() => ({ os: 'Browser fixture' })))
    sdk.track('page_event')
    assert.equal((await sdk.flush()).accepted, 1)
    assert.equal(configs[0].cfg.credentials, 'omit')
    assert.equal(configs[0].cfg.redirect, 'error')
    const event = JSON.parse(configs[0].cfg.body).events[0]
    assert.match(event.event_id, /^[0-9a-f-]{36}$/)
    assert.equal(event.properties.os, 'Browser fixture')
    assert.notEqual(event.anonymous_id, event.session_id)
  } finally {
    delete globalThis.window
  }
})
