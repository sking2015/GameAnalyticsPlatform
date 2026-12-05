import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, mkdirSync, mkdtempSync, openSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { generate, recentDate } from '../../../tools/simulator/m2-fixture.mjs'
import { captureRuntimeDiagnostics } from '../../../tools/simulator/capture.mjs'
import { createAnalytics } from '../build/src/index.js'
import { fakePlatform } from './fake-platform.mjs'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const zone = 'Asia/Manila'
const token = 'sdk-test-token'
const rate = (n, d) => ({ n, d, value: d ? n / d : null })

async function port() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
  return port
}

function bySession(events) {
  const sessions = new Map()
  for (const event of events) {
    if (!sessions.has(event.session_id)) sessions.set(event.session_id, [])
    sessions.get(event.session_id).push(event)
  }
  return [...sessions.values()].map(list => list.sort((a, b) => a.sequence - b.sequence))
}

function replay(sdk, platform, scenario) {
  const e = sdk.events
  const links = new Map()
  let previous = Date.parse(scenario[0].timestamp)
  for (const simulated of scenario) {
    const time = Date.parse(simulated.timestamp)
    platform.elapse(time - previous)
    previous = time
    const p = simulated.properties
    const state = p.result === 'failure' || simulated.event_name.endsWith('_fail')
      ? { result: 'failure', error_code: p.error_code } : { result: 'success' }
    let emitted
    function store(kind, id, handle) {
      links.set(kind + id, handle)
      return handle !== undefined
    }
    switch (simulated.event_name) {
      case 'app_boot': emitted = e.boot(p.startup_type); break
      case 'startup_stage_start': emitted = store('stage', p.stage_trace_id, e.stageStart(p.stage)); break
      case 'startup_stage_end': emitted = e.stageEnd(links.get('stage' + p.stage_trace_id), state, p.duration_ms); break
      case 'startup_error': emitted = e.startupError(p.stage, p.error_code); break
      case 'login_start': emitted = store('login', '', e.loginStart()); break
      case 'login_result': emitted = e.loginResult(links.get('login'), state, p.duration_ms); break
      case 'offline_mode_enter': emitted = e.offlineModeEnter(p.reason); break
      case 'game_ready': emitted = e.gameReady(p.duration_ms); break
      case 'home_enter': emitted = e.homeEnter(p.scene); break
      case 'tutorial_start': emitted = e.tutorialStart(p.scene); break
      case 'tutorial_complete': emitted = e.tutorialComplete(p.scene, p.duration_ms); break
      case 'level_start': emitted = store('attempt', p.attempt_id,
        p.attempt_id === 'retry1' ? e.levelRetry(links.get('attempta1')) : e.levelStart(p.level)); break
      case 'level_complete': emitted = e.levelComplete(links.get('attempt' + p.attempt_id), p.duration_ms); break
      case 'level_fail': emitted = e.levelFail(links.get('attempt' + p.attempt_id), p.reason, p.duration_ms); break
      case 'ad_opportunity': emitted = store('op', p.opportunity_id, e.adOpportunity(p.placement, p.level)); break
      case 'ad_button_click': emitted = e.adClick(links.get('op' + p.opportunity_id)); break
      case 'ad_preload_start': emitted = store('preload', p.preload_id, e.preloadStart(p.placement)); break
      case 'ad_preload_success':
      case 'ad_preload_fail': emitted = e.preloadResult(links.get('preload' + p.preload_id), state, p.duration_ms); break
      case 'ad_show_request': emitted = store('ad', p.ad_trace_id, e.adShowRequest(links.get('op' + p.opportunity_id),
        { preload: links.get('preload' + p.preload_id), rewardExpected: p.reward_expected })); break
      case 'ad_show_success':
      case 'ad_show_fail': emitted = e.adShowResult(links.get('ad' + p.ad_trace_id), state, p.duration_ms); break
      case 'ad_complete': emitted = e.adComplete(links.get('ad' + p.ad_trace_id)); break
      case 'ad_skip': emitted = e.adSkip(links.get('ad' + p.ad_trace_id)); break
      case 'ad_reward_granted': emitted = e.adRewardGranted(links.get('ad' + p.ad_trace_id)); break
      case 'shortcut_offer': emitted = e.shortcutOffer(p.source); break
      case 'shortcut_click': emitted = e.shortcutClick(p.source); break
      case 'shortcut_result': emitted = e.shortcutResult(p.source, state); break
      case 'sidebar_offer': emitted = e.sidebarOffer(p.source); break
      case 'sidebar_click': emitted = e.sidebarClick(p.source); break
      case 'sidebar_reward_claim': emitted = e.sidebarRewardClaim(p.source, state); break
      case 'session_show': emitted = e.sessionShow({ scene: p.scene }); break
      case 'session_heartbeat': emitted = e.heartbeat({ scene: p.scene }); break
      case 'runtime_error': emitted = e.runtimeError(p.error_code, p.stage); break
      case 'network_error': emitted = e.networkError(p.error_code, p.stage); break
      default: assert.fail('missing SDK replay for ' + simulated.event_name)
    }
    assert.equal(emitted, true, 'SDK rejected ' + simulated.event_name)
  }
}

test('real analytics service accepts SDK behavior and preserves M2 expectations', { timeout: 120_000 }, async t => {
  assert.ok(process.env.M1_ANALYTICS && process.env.M1_MONGOD, 'set M1_ANALYTICS and M1_MONGOD')
  const local = path.join(root, '.local')
  mkdirSync(local, { recursive: true })
  const run = mkdtempSync(path.join(local, 'sdk-test-'))
  mkdirSync(path.join(run, 'data'))
  t.diagnostic('SDK test artifacts: ' + run)
  const mongoPort = await port()
  const apiPort = await port()
  const baseUrl = 'http://127.0.0.1:' + apiPort
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('ANALYTICS_')))
  writeFileSync(path.join(run, 'config.yaml'), `server:
  addr: "127.0.0.1:${apiPort}"
mongodb:
  uri: "mongodb://127.0.0.1:${mongoPort}"
  database: game_analytics_sdk_test
games:
  allowlist: [sdk-fixed, sdk-scope, sdk-other, sdk-outage, sdk-diagnostics, sdk-diagnostics-other, sdk-volume]
dashboard:
  dir: ${JSON.stringify(process.env.M1_DASHBOARD || path.join(root, 'dashboard', 'dist'))}
  admin_user: sdk-test-admin
  admin_password_hash: '$2a$12$bzQvMGcMCihCq9owIjiVieO9VxZILRWD64AjJoCs5xMrgLkZt4ekS'
ingest:
  token: ${token}
`)
  const children = []
  function spawnChild(executable, args, name) {
    const fd = openSync(path.join(run, name + '.log'), 'a')
    try {
      const child = spawn(path.resolve(executable), args, { cwd: run, env, windowsHide: true, stdio: ['ignore', fd, fd] })
      child.on('error', error => t.diagnostic(String(error)))
      children.push(child)
      return child
    } finally { closeSync(fd) }
  }
  async function stop(child) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    const closed = once(child, 'close')
    child.kill()
    await closed
  }
  t.after(() => Promise.all(children.map(stop)))
  spawnChild(process.env.M1_MONGOD, ['--bind_ip', '127.0.0.1', '--port', String(mongoPort), '--dbpath', path.join(run, 'data')], 'mongo')
  let api = spawnChild(process.env.M1_ANALYTICS, [], 'analytics')
  async function ready() {
    for (let i = 0; i < 100; i++) {
      const response = await fetch(baseUrl + '/health/ready', { signal: AbortSignal.timeout(1000) }).catch(() => undefined)
      if (response?.ok) return
      await sleep(120)
    }
    assert.fail('isolated analytics instance never became ready')
  }
  await ready()
  async function admin() {
    const response = await fetch(baseUrl + '/api/v1/admin/auth/login', { method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'sdk-test-admin', password: 'm1-password' }),
    })
    assert.equal(response.status, 204)
    return { Cookie: response.headers.get('set-cookie').split(';')[0] }
  }
  let headers = await admin()
  const fixedDate = recentDate(zone, 12)
  async function report(game, extra = {}) {
    const response = await fetch(baseUrl + '/api/v1/admin/analytics?' + new URLSearchParams({
      game_id: game, date_from: fixedDate, date_to: fixedDate, ...extra,
    }), { headers, signal: AbortSignal.timeout(8000) })
    assert.equal(response.status, 200, await response.clone().text())
    return response.json()
  }
  const rows = (report, id) => report.sections.flatMap(section => section.tables).find(table => table.id === id).rows
  async function bridge(request, batch) {
    assert.equal(request.headers.Authorization, 'Bearer ' + token)
    assert.equal(request.headers.Cookie, undefined)
    const response = await fetch(request.url, { method: request.method, headers: request.headers,
      body: JSON.stringify({ ...batch, events: batch.events.slice().reverse() }),
      signal: AbortSignal.timeout(request.timeoutMs), redirect: 'error',
    })
    return { status: response.status, body: await response.json(), headers: { 'Retry-After': response.headers.get('Retry-After') || undefined } }
  }
  const options = (gameId, version, platform = 'tiktok') => ({
    baseUrl, gameId, environment: 'test', platform, gameVersion: version, ingestToken: token, retryBaseMs: 50,
  })
  const firstTime = Date.parse(fixedDate + 'T04:00:00.000Z')

  await t.test('SDK replays baseline players, lost acknowledgement and one delayed offline restart', async () => {
    const sample = generate({ mode: 'fixed', date: fixedDate, zone, users: 10, seed: 20261128,
      online: 'mixed', platform: 'tiktok' })
    const installStorage = new Map()
    function fixture(scenario, transport = bridge) {
      const first = scenario[0]
      if (!installStorage.has(first.anonymous_id)) installStorage.set(first.anonymous_id, new Map())
      const deviceInfo = () => ({ device_model: first.properties.device_model, os: first.properties.os, network_type: first.properties.network_type })
      const h = fakePlatform({ storage: installStorage.get(first.anonymous_id), now: Date.parse(first.timestamp), request: transport, deviceInfo, id: randomUUID })
      const sdk = createAnalytics(options('sdk-fixed', first.game_version), h.adapter)
      sdk.setContext({ online_mode: first.properties.online_mode, launch_source: first.properties.launch_source })
      return { sdk, h }
    }
    let duplicates = 0, confirmed = 0
    const sessions = bySession(sample.initial)
    for (let i = 0; i < sessions.length; i++) {
      const scenario = sessions[i]
      const { sdk, h } = fixture(scenario, async (request, batch, attempt) => {
        const receipt = await bridge(request, batch)
        if (i === 0 && attempt === 1) {
          assert.equal(receipt.status, 200)
          throw new Error('simulated response lost after real persistence')
        }
        return receipt
      })
      replay(sdk, h, scenario)
      let delivered = await sdk.flush()
      if (i === 0) {
        assert.equal(delivered.status, 'deferred')
        assert.equal(h.persisted().length, scenario.length)
        h.elapse(50)
        delivered = await sdk.flush()
        assert.equal(h.calls[0].body, h.calls[1].body)
        assert.equal(delivered.duplicates, scenario.length)
        duplicates += delivered.duplicates
      }
      assert.equal(delivered.status, 'sent')
      assert.equal(delivered.accepted + delivered.duplicates, scenario.length)
      confirmed += delivered.accepted + delivered.duplicates
      sdk.setEnabled(false)
    }
    assert.equal(confirmed, 153)
    const before = await report('sdk-fixed')
    assert.deepEqual(rows(before, 'retention')[0][4], rate(1, 8))
    const [late] = bySession(sample.late)
    const initial = fixture(late)
    initial.h.setOnline(false)
    replay(initial.sdk, initial.h, late)
    assert.equal((await initial.sdk.flush()).status, 'deferred')
    assert.equal(initial.h.calls.length, 0)
    const saved = initial.h.persisted()
    initial.sdk.setEnabled(false)
    const restarted = fixture(late)
    assert.equal((await restarted.sdk.flush()).accepted, 2)
    assert.deepEqual(restarted.h.records(), saved)
    restarted.sdk.setEnabled(false)
    const result = await report('sdk-fixed')
    assert.deepEqual(result.sections.map(section => section.id),
      ['overview', 'startup', 'funnel', 'levels', 'exceptions', 'ads', 'retention', 'revisit'])
    assert.deepEqual(rows(result, 'overview').slice(0, 4).map(row => row[1]), [8, 8, 10, 147])
    assert.deepEqual(rows(result, 'launch')[0], [10, 8, rate(8,10), 2, 0, 0, rate(3,9), rate(2,10), 1, 8, 3187.5, 2500, 8000, 8000])
    assert.equal(rows(result, 'stages').length, 2)
    assert.deepEqual(rows(result, 'stages').map(row => row.slice(1, 4)), [[9,6,3],[10,9,1]])
    assert.deepEqual(rows(result, 'funnel').map(row => row[1]), [10,8,8,6,4,4,3,2,1])
    const level = rows(result, 'levels')[0]
    assert.deepEqual(level.slice(0, 8), [1,6,7,rate(2,7),rate(1,7),4,rate(4,6),rate(2,6)])
    assert.deepEqual(rows(result, 'exception_devices'), [['Pixel-8','1.0.0',6,3],['iPhone-14','1.0.0',8,4]])
    const ads = rows(result, 'ads_totals').map(row => row[1])
    assert.deepEqual(ads, [rate(4,8),rate(4,8),rate(3,4),rate(2,3),rate(1,2),.25,rate(1,3),rate(1,2)])
    assert.deepEqual(rows(result, 'first_ad_levels'), [['1',1],['2',3]])
    assert.deepEqual(rows(result, 'ad_waits').map(row => row[2]), [25000,450,150,750])
    assert.deepEqual(rows(result, 'ad_rewards')[0], ['全部',0,0,0])
    assert.deepEqual(rows(result, 'retention')[0].slice(4), [rate(2,8),rate(1,8),rate(1,8)])
    assert.deepEqual(rows(result, 'retention').find(row => row[2] === 'offline')[4], rate(1,2))
    assert.deepEqual(rows(result, 'retention').find(row => row[2] === 'online')[4], rate(1,6))
    assert.deepEqual(rows(result, 'entry_events').map(row => row[1]), [3,3,3,2,2,2])
    writeFileSync(path.join(run, 'sdk-report.json'), JSON.stringify(result, null, 2))
    t.diagnostic(JSON.stringify({ fixedDate, initial: confirmed, late: 2, retriedDuplicates: duplicates }))
  })

  if (process.env.GAP_RUNTIME_CAPACITY === '1') await t.test('runtime diagnostics cap at 50,000 projected events', async () => {
    const game = 'sdk-volume'
    const volumeDate = recentDate(zone, 14)
    const volumeTime = Date.parse(volumeDate + 'T04:00:00.000Z')
    const params = new URLSearchParams({ game_id: game, date_from: volumeDate, date_to: volumeDate, page_size: '25' })
    async function send(offset, count) {
      const events = Array.from({ length: count }, (_, index) => {
        const n = offset + index
        return {
          event_name: 'runtime_error', schema_version: 1, event_id: 'diag-volume-' + n, sequence: n,
          timestamp: new Date(volumeTime + n).toISOString(), elapsed_ms: n, game_version: '1.2.0', platform: 'tiktok',
          anonymous_id: 'volume-user-' + n % 1000, session_id: 'volume-session-' + n % 1000,
          properties: { error_code: 'JS_ERROR', stage: 'gameplay', error_fingerprint: 'volume-' + n % 800,
            sanitized_message: 'Simulated runtime exception',
            stack_trace: Array.from({ length: 12 }, (_, frame) => `bundles/${'chunk-'.repeat(24)}${frame}.js:104:22`).join('\n') },
        }
      })
      const response = await fetch(baseUrl + '/api/v1/events/batch', { method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ game_id: game, environment: 'test', events }),
      })
      assert.equal(response.status, 200, await response.clone().text())
      assert.deepEqual(await response.json(), { accepted: count, duplicates: 0 })
    }
    const start = performance.now()
    await Promise.all(Array.from({ length: 4 }, async (_, worker) => {
      for (let offset = worker * 50; offset < 50000; offset += 200) await send(offset, 50)
    }))
    const ingestMs = Math.round(performance.now() - start)
    const url = baseUrl + '/api/v1/admin/analytics/exceptions?'
    const queryStart = performance.now()
    const atCap = await fetch(url + params, { headers })
    const body = await atCap.text()
    const queryMs = Math.round(performance.now() - queryStart)
    assert.equal(atCap.status, 200, body)
    const result = JSON.parse(body)
    assert.deepEqual([result.event_count, result.affected_users, result.total_groups, result.items.length, result.has_more], [50000, 1000, 800, 25, true])
    assert.ok(!body.includes('stack_trace'))
    await send(50000, 1)
    const overCap = await fetch(url + params, { headers })
    assert.equal(overCap.status, 422)
    const limit = await overCap.json()
    assert.match(limit.error, /50,000/)
    params.set('error_fingerprint', 'volume-0')
    const narrowed = await fetch(url + params, { headers })
    assert.equal(narrowed.status, 200, await narrowed.clone().text())
    assert.equal((await narrowed.json()).event_count, 63)
    const perf = { ingest_ms: ingestMs, groups_query_ms: queryMs, bytes: Buffer.byteLength(body), at_cap_status: atCap.status,
      over_cap_status: overCap.status, over_cap_body: limit, filtered_status: narrowed.status }
    t.diagnostic(JSON.stringify(perf))
    writeFileSync(path.join(run, 'runtime-diagnostics-capacity.json'), JSON.stringify(perf, null, 2))
  })

  await t.test('real server keeps the same installation separate by game and platform', async () => {
    for (const [game, platform] of [['sdk-scope','tiktok'], ['sdk-scope','web'], ['sdk-other','tiktok']]) {
      let generated = false
      const h = fakePlatform({ now: firstTime, request: bridge, id() {
        if (generated) return randomUUID()
        generated = true
        return 'same-install-id-across-scopes'
      } })
      const sdk = createAnalytics(options(game, '1.0.0', platform), h.adapter)
      sdk.events.boot()
      h.elapse(12)
      sdk.events.gameReady(12)
      assert.equal((await sdk.flush()).accepted, 2)
      sdk.setEnabled(false)
    }
    assert.deepEqual(rows(await report('sdk-scope'), 'overview').slice(0,4).map(row => row[1]), [2,2,2,4])
    assert.deepEqual(rows(await report('sdk-scope', { platform: 'web' }), 'overview').slice(0,4).map(row => row[1]), [1,1,1,2])
    assert.deepEqual(rows(await report('sdk-other'), 'overview').slice(0,4).map(row => row[1]), [1,1,1,2])
  })

  await t.test('runtime exception groups, bounded samples, validation and scoped session tracing', async () => {
    const asset = (path, query) => ({
      error: { errMsg: `HTTP 404: https://cdn.example.test/${path}?nonce=${query}` },
      bundleName: 'battle', assetPath: path, assetType: 'SpriteFrame', scene: 'Battle', level: 2, wave: 7,
    })
    const coin = query => asset('textures/coin.png', query)
    const js = (name, message, location) => ({ error: {
      name, message, stack: `${name}: ${message}\n    at update (https://cdn.example.test/bundles/game.min.js?rel=1:${location})\n    at loop (bundles/engine.js:9:1)`,
    }, scene: 'Battle', level: 2, wave: 7 })
    const game = 'sdk-diagnostics'
    function install(user, gameId = game, version = '1.2.0', platform = 'tiktok', now = firstTime) {
      let first = true
      const harness = fakePlatform({ now, request: bridge, deviceInfo: () => ({ device_model: 'Fixture Phone', os: 'FixtureOS' }),
        id() { if (!first) return randomUUID(); first = false; return user } })
      return [createAnalytics(options(gameId, version, platform), harness.adapter), harness]
    }
    const [alice, first] = install('diag-install-a')
    alice.events.boot()
    first.elapse(60)
    for (let i = 0; i < 5; i++) {
      assert.equal(alice.events.runtimeError('ASSET_LOAD_FAILED', 'scene_load', coin(i)), true)
      first.elapse(50)
    }
    alice.events.runtimeError('ASSET_LOAD_FAILED', 'scene_load', asset('textures/gem.png', 1))
    alice.events.runtimeError('JS_ERROR', 'gameplay', js('TypeError', 'Cannot read coin', '104:22'))
    alice.events.runtimeError('JS_ERROR', 'gameplay', js('RangeError', 'Invalid wave size', '204:8'))
    alice.events.runtimeError('JS_ERROR', 'gameplay')
    assert.equal((await alice.flush()).accepted, 10)
    alice.setEnabled(false)
    for (const [user, gameId, version, platform, date] of [
      ['diag-install-b', game, '1.2.0', 'tiktok', firstTime + 5000],
      ['diag-install-a', game, '1.3.0', 'tiktok', firstTime],
      ['diag-install-a', game, '1.2.0', 'web', firstTime],
      ['diag-install-a', 'sdk-diagnostics-other', '1.2.0', 'tiktok', firstTime],
      ['diag-install-a', game, '1.2.0', 'tiktok', firstTime - 86400000],
    ]) {
      const [sdk] = install(user, gameId, version, platform, date)
      sdk.events.runtimeError('ASSET_LOAD_FAILED', 'scene_load', coin('different'))
      assert.equal((await sdk.flush()).accepted, 1)
      sdk.setEnabled(false)
    }

    const original = first.records().find(event => event.properties.asset_path === 'textures/coin.png')
    const post = (events, environment = 'test') => fetch(baseUrl + '/api/v1/events/batch', { method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ game_id: game, environment, events }),
    })
    const dirty = { ...original, event_id: randomUUID(), properties: {
      error_code: 'INVALID_DIAGNOSTICS', stage: 'gameplay', error_fingerprint: 'unsafe@example.test',
      sanitized_message: 'Authorization: Bearer fixture-secret; Cookie: fixture-cookie; password=player-data',
      stack_trace: 'bundles/keep.js:5:2\nhttps://cdn.test/bad.js?token=private:3:1\n/home/private-user/bad.js:3:1',
      asset_type: 'z'.repeat(129), asset_path: 'https://cdn.test/private?email=a@example.test', source_file: '../../private.js',
      line_number: [5], column_number: 1.25, scene: { private: { 'invalid\0key': true } }, level: 0, wave: -1,
      token: 'body-token', authorization: 'body-auth', nickname: 'body-name', player_save: { coins: 99 },
      custom: { detail: 'supported', 'Set-Cookie': 'nested-secret', Email: 'p@example.test' },
    } }
    const long = { ...dirty, event_id: randomUUID(), properties: { error_code: 'BOUNDED', stage: 'gameplay',
      error_fingerprint: 'bounded-v1', sanitized_message: '界'.repeat(1000),
      stack_trace: Array.from({ length: 21 }, (_, i) => `bundles/chunk-${i}.js:3:5`).join('\n'),
    } }
    const markup = { ...dirty, event_id: randomUUID(), properties: { error_code: 'UNSAFE_MARKUP',
      sanitized_message: '<img src=x onerror="window.__runtimeInjection = true">' } }
    const oversized = { ...dirty, event_id: randomUUID(), properties: { error_code: 'OVERSIZED',
      stack_trace: 'x'.repeat(40000), sanitized_message: 'length boundary recovered' } }
    const posted = await post([original, dirty, long, markup, oversized])
    assert.equal(posted.status, 200, await posted.clone().text())
    assert.deepEqual(await posted.json(), { accepted: 4, duplicates: 1 })
    assert.equal((await post([original], 'production')).status, 400)
    const params = { game_id: game, date_from: fixedDate, date_to: fixedDate, environment: 'test' }
    const exceptions = (extra = {}, route = '') => fetch(baseUrl + '/api/v1/admin/analytics/exceptions' + route + '?' +
      new URLSearchParams({ ...params, ...extra }), { headers })
    const query = async (extra, route) => {
      const response = await exceptions(extra, route)
      assert.equal(response.status, 200, await response.clone().text())
      return response.json()
    }
    const scope = { game_version: '1.2.0', platform: 'tiktok' }
    const groups = await query(scope)
    assert.deepEqual([groups.event_count, groups.affected_users, groups.total_groups], [14, 2, 9])
    assert.ok(!JSON.stringify(groups).includes('stack_trace'))
    const assets = await query({ ...scope, error_code: 'ASSET_LOAD_FAILED', stage: 'scene_load', sort: 'users' })
    assert.deepEqual([assets.event_count, assets.affected_users], [7, 2])
    assert.deepEqual(assets.items.map(g => [g.asset_path, g.event_count, g.affected_users]), [
      ['textures/coin.png', 6, 2], ['textures/gem.png', 1, 1],
    ])
    const list = await query({ ...scope, page_size: 1, page: 2 })
    assert.deepEqual(list.items, [groups.items[1]])
    assert.equal(list.has_more, true)
    const jsGroups = await query({ ...scope, error_code: 'JS_ERROR' })
    assert.deepEqual(jsGroups.items.map(item => item.error_name).filter(Boolean).sort(), ['RangeError', 'TypeError'])
    assert.ok(jsGroups.items.some(item => item.error_fingerprint === 'legacy' && !item.sanitized_message))
    assert.equal((await query()).total_groups, 11)
    assert.equal((await query({ game_id: 'sdk-diagnostics-other' })).event_count, 1)
    assert.equal((await query({ game_id: '', all_games: 'true', error_code: 'ASSET_LOAD_FAILED' })).affected_users, 4)
    assert.equal((await query({ ...scope, date_from: recentDate(zone, 13), date_to: recentDate(zone, 13) })).event_count, 1)
    assert.equal((await exceptions({ environment: 'production' })).status, 400)
    assert.equal((await exceptions({ page_size: 51 })).status, 400)
    assert.ok(rows(await report(game, { section: 'exceptions', ...scope }), 'exception_types')
      .some(row => row[1] === 'JS_ERROR' && row[3] === 3 && row[4] === 1))

    function groupKey(group) {
      const { game_id, game_version, platform, event_name, error_code, stage, error_fingerprint } = group
      return { game_id, game_version, platform, event_name, error_code, stage, error_fingerprint }
    }
    const coinGroup = groupKey(assets.items[0])
    const coinDetail = await query(coinGroup, '/details')
    assert.equal(coinDetail.samples.length, 5)
    assert.equal(coinDetail.has_more, true)
    assert.equal((await query({ ...coinGroup, page: 2 }, '/details')).samples.length, 1)
    const typeError = groupKey(jsGroups.items.find(item => item.error_name === 'TypeError'))
    const detail = await query(typeError, '/details')
    const sample = detail.samples[0]
    assert.deepEqual(sample.properties, { device_model: 'Fixture Phone', os: 'FixtureOS', error_code: 'JS_ERROR',
      stage: 'gameplay', error_fingerprint: typeError.error_fingerprint, error_name: 'TypeError',
      sanitized_message: 'Cannot read coin', stack_trace: 'bundles/game.min.js:104:22\nbundles/engine.js:9:1',
      source_file: 'bundles/game.min.js', line_number: 104, column_number: 22, scene: 'Battle', level: 2, wave: 7,
    })
    assert.deepEqual(detail.devices.items, [{ value: 'Fixture Phone', event_count: 1, affected_users: 1 }])
    assert.deepEqual(detail.scenes.items, [{ value: 'Battle', event_count: 1, affected_users: 1 }])
    const trace = await fetch(baseUrl + '/api/v1/admin/sessions/' + sample.session_id + '/events?' + new URLSearchParams({
      game_id: game, ...scope, environment: 'test', anonymous_id: sample.anonymous_id,
      from_local: detail.from_local, to_local: detail.to_local,
    }), { headers })
    assert.equal(trace.status, 200)
    assert.ok((await trace.json()).items.some(event => event.event_name === 'app_boot'))
    assert.equal((await exceptions({ ...typeError, game_version: '1.3.0' }, '/details')).status, 404)
    assert.equal((await exceptions({ ...typeError, page_size: 11 }, '/details')).status, 400)
    const raw = await fetch(baseUrl + '/api/v1/admin/events?' + new URLSearchParams({
      game_id: game, from_local: detail.from_local, to_local: detail.to_local, event_name: 'runtime_error', ...scope,
    }), { headers }).then(response => response.json())
    const propsOf = e => raw.items.find(item => item.event_id === e.event_id).properties
    assert.deepEqual(propsOf(dirty), { error_code: 'INVALID_DIAGNOSTICS', stage: 'gameplay', stack_trace: 'bundles/keep.js:5:2',
      custom: { detail: 'supported' } })
    assert.equal(Buffer.byteLength(propsOf(long).sanitized_message), 510)
    assert.equal(propsOf(long).stack_trace.split('\n').length, 12)
    assert.deepEqual(propsOf(markup), { error_code: 'UNSAFE_MARKUP' })
    assert.deepEqual(propsOf(oversized), { error_code: 'OVERSIZED', sanitized_message: 'length boundary recovered' })
    writeFileSync(path.join(run, 'runtime-diagnostics-api.json'), JSON.stringify({ groups: assets, details: detail }, null, 2))
    if (process.env.M1_BROWSER) await captureRuntimeDiagnostics({ base: baseUrl, game, date: fixedDate,
      credentials: { username: 'sdk-test-admin', password: 'm1-password' }, run, port: await port() })
  })

  await t.test('real HTTP outage, recovery, and rejected game configuration retain queued data', async () => {
    const h = fakePlatform({ now: firstTime, request: bridge, id: randomUUID })
    const sdk = createAnalytics(options('sdk-outage', '1.0.0'), h.adapter)
    await stop(api)
    sdk.events.gameReady()
    assert.equal((await sdk.flush()).status, 'deferred')
    const stored = h.persisted()
    assert.equal(stored.length, 1)
    api = spawnChild(process.env.M1_ANALYTICS, [], 'analytics')
    await ready()
    h.elapse(50)
    assert.equal((await sdk.flush()).accepted, 1)
    assert.deepEqual(h.calls[1].batch.events, stored)
    sdk.setEnabled(false)
    headers = await admin()
    assert.equal(rows(await report('sdk-outage'), 'overview')[3][1], 1)
    const missingGame = fakePlatform({ now: firstTime, request: bridge, id: randomUUID })
    const rejected = createAnalytics(options('missing-game', '1.0.0'), missingGame.adapter)
    rejected.events.boot()
    assert.equal((await rejected.flush()).status, 'blocked')
    assert.equal(missingGame.persisted().length, 1)
    rejected.setEnabled(false)
  })
})
