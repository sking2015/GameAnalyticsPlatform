import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, mkdirSync, mkdtempSync, openSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { captureAnalytics, captureRevisit } from './capture.mjs'
import { sendBatch } from './fixture.mjs'
import { capacityEvents, recentDate } from './m2-fixture.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const exec = promisify(execFile)
const credentials = { username: 'm2-admin', password: 'm1-password' }
const token = 'm2-ingest-fixture'
const zone = 'Asia/Manila'

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
  return port
}

function reportTable(report, id) {
  const table = report.sections.flatMap(section => section.tables).find(item => item.id === id)
  assert.ok(table, `missing table ${id}`)
  return table.rows
}

const rate = (n, d) => ({ n, d, value: d ? n / d : null })
const assertRate = (value, n, d) => assert.deepEqual(value, rate(n, d))
const plusDays = (date, days) => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10)

async function resources(api, mongo) {
  if (process.platform !== 'win32') return null
  const { stdout } = await exec('powershell.exe', ['-NoProfile', '-Command',
    `Get-Process -Id ${api.pid},${mongo.pid} | Select-Object Id, CPU, WorkingSet64, PeakWorkingSet64 | ConvertTo-Json -Compress`])
  const rows = JSON.parse(stdout)
  return { api: rows.find(process => process.Id === api.pid), mongo: rows.find(process => process.Id === mongo.pid) }
}

test('M2 validated reports over real HTTP and MongoDB', { timeout: 240_000 }, async t => {
  assert.ok(process.env.M1_MONGOD && process.env.M1_ANALYTICS, 'set M1_MONGOD and M1_ANALYTICS')
  const local = path.join(root, '.local')
  mkdirSync(local, { recursive: true })
  const run = mkdtempSync(path.join(local, 'm2-test-'))
  t.diagnostic(`M2 artifacts: ${run}`)
  const data = path.join(run, 'data')
  mkdirSync(data)
  const mongoPort = await freePort()
  const httpPort = await freePort()
  const base = `http://127.0.0.1:${httpPort}`
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('ANALYTICS_')))
  const settings = `server:
  addr: "127.0.0.1:${httpPort}"
mongodb:
  uri: "mongodb://127.0.0.1:${mongoPort}"
  database: game_analytics_m2_test
games:
  allowlist: [fixed-game, random-game, edge-game, mirror-game, status-game, capacity-game]
dashboard:
  dir: ${JSON.stringify(path.resolve(process.env.M1_DASHBOARD || path.join(root, 'dashboard', 'dist')))}
  admin_user: ${credentials.username}
  admin_password_hash: '$2a$12$bzQvMGcMCihCq9owIjiVieO9VxZILRWD64AjJoCs5xMrgLkZt4ekS'
ingest:
  token: ${token}
`
  writeFileSync(path.join(run, 'config.yaml'), settings)
  const processes = []
  function launch(executable, args, name, childEnv = env) {
    const fd = openSync(path.join(run, name + '.log'), 'a')
    try {
      const child = spawn(path.resolve(executable), args, { cwd: run, env: childEnv, windowsHide: true, stdio: ['ignore', fd, fd] })
      child.on('error', error => t.diagnostic(String(error)))
      processes.push(child)
      return child
    } finally {
      closeSync(fd)
    }
  }
  t.after(async () => Promise.all(processes.map(async child => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    const closed = once(child, 'close')
    child.kill()
    await closed
  })))
  const mongo = launch(process.env.M1_MONGOD, ['--bind_ip', '127.0.0.1', '--port', String(mongoPort), '--dbpath', data], 'mongo')
  const api = launch(process.env.M1_ANALYTICS, [], 'analytics')
  async function waitReady(target, headers = {}) {
    let ready
    for (let i = 0; i < 70; i++) {
      ready = await fetch(target + '/health/ready', { headers, signal: AbortSignal.timeout(2000) }).catch(() => undefined)
      if (ready?.ok) return
      await delay(150)
    }
    assert.equal(ready?.status, 200, 'analytics did not become ready')
  }
  await waitReady(base)
  const login = await fetch(base + '/api/v1/admin/auth/login', { method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
  assert.equal(login.status, 204)
  const headers = { Cookie: login.headers.get('set-cookie').split(';')[0] }
  const url = (game, from, to = from, extra = {}) => base + '/api/v1/admin/analytics?' +
    new URLSearchParams({ ...(game ? { game_id: game } : { all_games: 'true' }), date_from: from, date_to: to, ...extra })
  async function report(game, date, extra, to = date) {
    const response = await fetch(url(game, date, to, extra), { headers, signal: AbortSignal.timeout(10_000) })
    assert.equal(response.status, 200, await response.clone().text())
    return response.json()
  }
  async function simulate(game, date, ...args) {
    const { stdout } = await exec(process.execPath, ['tools/simulator/m2.mjs', '--url', base, '--game', game, '--date', date, ...args],
      { cwd: root, env: { ...env, ANALYTICS_INGEST_TOKEN: token }, timeout: 60_000 })
    return JSON.parse(stdout)
  }
  const fixedDate = recentDate(zone, 12)
  const expectedTables = ['overview', 'launch', 'launch_groups', 'stages', 'funnel', 'levels', 'level_progress', 'level_unresolved', 'exception_types',
    'exception_devices', 'exception_trace', 'ads_totals', 'first_ad_levels', 'ad_waits', 'ad_placements',
    'ad_rewards', 'retention', 'entry_events', 'revisit_channels', 'revisit_daily', 'revisit_rewards', 'revisit_exceptions', 'revisit_exception_trace']
  const retentionRow = (report, dimension, group) => reportTable(report, 'retention').find(row => row[1] === dimension && row[2] === group)

  await t.test('fixed fixture, reporting indicators, out-of-order and delayed HTTP delivery', async () => {
    assert.equal((await fetch(url('fixed-game', fixedDate))).status, 401)
    const initial = await simulate('fixed-game', fixedDate, '--delivery', 'initial')
    assert.deepEqual([initial.accepted, initial.duplicates], [153, 0])
    const before = await report('fixed-game', fixedDate)
    assertRate(retentionRow(before, '全部', '全部')[4], 1, 8)
    const late = await simulate('fixed-game', fixedDate, '--delivery', 'late')
    assert.deepEqual([late.accepted, late.duplicates], [2, 0])
    const repeat = await simulate('fixed-game', fixedDate)
    assert.deepEqual([repeat.accepted, repeat.duplicates], [0, 155])
    const fixed = await report('fixed-game', fixedDate)
    for (const [field, expected] of [['game_version', ['1.0.0']], ['platform', ['tiktok']]]) {
      const query = new URLSearchParams({ game_id: 'fixed-game', date_from: fixedDate, date_to: fixedDate, field })
      const choices = await fetch(base + '/api/v1/admin/filter-values?' + query, { headers })
      assert.equal(choices.status, 200)
      assert.deepEqual((await choices.json()).values, expected)
    }
    assert.equal(fixed.time_zone, zone)
    assert.deepEqual(fixed.sections.flatMap(section => section.tables.map(table => table.id)), expectedTables)
    for (const section of fixed.sections) {
      const page = await report('fixed-game', fixedDate, { section: section.id })
      assert.deepEqual(page, { ...fixed, sections: [section] }, section.id)
    }
    const invalid = await fetch(url('fixed-game', fixedDate, fixedDate, { section: 'unknown' }), { headers })
    assert.equal(invalid.status, 400)
    const overview = Object.fromEntries(reportTable(fixed, 'overview'))
    assert.deepEqual([overview['新增用户数'], overview['活跃用户数'], overview['会话数量'], overview['事件数量']], [8, 8, 10, 147])
    const [launch] = reportTable(fixed, 'launch')
    assert.deepEqual(launch.slice(0, 6), [10, 8, { n: 8, d: 10, value: .8 }, 2, 0, 0])
    assertRate(launch[6], 3, 9)
    assertRate(launch[7], 2, 10)
    assert.deepEqual(launch.slice(8), [1, 8, 3187.5, 2500, 8000, 8000])
    assert.deepEqual(reportTable(fixed, 'launch_groups'), [
      ['版本', '1.0.0', ...launch],
      ['系统', 'Android', 5, 4, rate(4,5), 1, 0, 0, rate(1,4), rate(1,5), 1, 4, 3875, 2500, 8000, 8000],
      ['系统', 'iOS', 5, 4, rate(4,5), 1, 0, 0, rate(2,5), rate(1,5), 0, 4, 2500, 2000, 4000, 4000],
      ['网络', 'cellular', 4, 3, rate(3,4), 1, 0, 0, rate(1,3), rate(1,4), 1, 3, 2500, 2500, 4000, 4000],
      ['网络', 'wifi', 6, 5, rate(5,6), 1, 0, 0, rate(2,6), rate(1,6), 0, 5, 3600, 3000, 8000, 8000],
      ['设备', 'Pixel-8', 5, 4, rate(4,5), 1, 0, 0, rate(1,4), rate(1,5), 1, 4, 3875, 2500, 8000, 8000],
      ['设备', 'iPhone-14', 5, 4, rate(4,5), 1, 0, 0, rate(2,5), rate(1,5), 0, 4, 2500, 2000, 4000, 4000],
    ])
    assert.deepEqual(reportTable(fixed, 'stages'), [
      ['login', 9, 6, 3, 0, 0, 9, 200, 200, 200, 200],
      ['subpackage_load', 10, 9, 1, 0, 0, 10, 290, 290, 290, 290],
    ])
    const funnelCounts = [10, 8, 8, 6, 4, 4, 3, 2, 1]
    assert.deepEqual(reportTable(fixed, 'funnel').map(row => row.slice(1)), funnelCounts.map((count, index) =>
      [count, rate(count, funnelCounts[Math.max(0, index - 1)]), rate(count, 10)]))
    const [level1, level2] = reportTable(fixed, 'levels')
    assert.deepEqual(level1.slice(0, 3), [1, 6, 7])
    assertRate(level1[3], 2, 7)
    assertRate(level1[4], 1, 7)
    assertRate(level1[6], 4, 6)
    assertRate(level1[7], 2, 6)
    assert.deepEqual(level1.slice(8), [0, 4, 2000, 2000, 2000, 2000, 4, 2, 1])
    assert.deepEqual(level2, [2, 3, 3, rate(0,3), rate(0,3), 0, rate(0,3), rate(0,3), 0, 0, null, null, null, null, 0, 0, 3])
    assert.deepEqual(reportTable(fixed, 'exception_types'), [
      ['ad_preload_fail', 'PRELOAD', 'unknown', 2, 2], ['ad_show_fail', 'SDK_SHOW', 'unknown', 1, 1],
      ['login_result', 'LOGIN_TIMEOUT', 'unknown', 3, 3], ['network_error', 'TIMEOUT', 'gameplay', 1, 1],
      ['runtime_error', 'SCENE', 'gameplay', 1, 1], ['startup_error', 'LOGIN_TIMEOUT', 'login', 1, 1],
      ['startup_error', 'SUB_LOAD', 'subpackage_load', 1, 1], ['startup_stage_end', 'LOGIN_TIMEOUT', 'login', 3, 3],
      ['startup_stage_end', 'SUB_LOAD', 'subpackage_load', 1, 1],
    ])
    assert.deepEqual(reportTable(fixed, 'exception_devices'), [['Pixel-8', '1.0.0', 6, 3], ['iPhone-14', '1.0.0', 8, 4]])
    const trace = reportTable(fixed, 'exception_trace')
    assert.equal(trace.length, 14)
    assert.ok(trace.every((row, index) => row[1] === 'fixed-game' && row[2] && row[3] && (!index || Date.parse(row[0]) <= Date.parse(trace[index - 1][0]))))
    const [, tracedGame, tracedUser, tracedSession] = trace.find(row => row[4] === 'runtime_error')
    const traceQuery = new URLSearchParams({ game_id: tracedGame, anonymous_id: tracedUser, from: fixed.from, to: fixed.to })
    for (const [endpoint, bySession] of [['events', false], [`sessions/${encodeURIComponent(tracedSession)}/events`, true]]) {
      const response = await fetch(`${base}/api/v1/admin/${endpoint}?${traceQuery}`, { headers })
      assert.equal(response.status, 200)
      const { items } = await response.json()
      assert.ok(items.some(event => event.event_name === 'runtime_error'))
      assert.ok(items.every(event => event.anonymous_id === tracedUser && (!bySession || event.session_id === tracedSession)))
    }
    const ads = Object.fromEntries(reportTable(fixed, 'ads_totals'))
    for (const [key, n, d] of [['广告触达率',4,8],['新用户首次广告触达率',4,8],['广告机会点击率',3,4],
      ['SDK 展示调用成功率',2,3],['完整观看率',1,2],['预加载成功率',1,3],['预加载命中率',1,2]]) assertRate(ads[key], n, d)
    assert.equal(ads['人均 SDK 展示调用成功次数'], .25)
    assert.deepEqual(reportTable(fixed, 'first_ad_levels'), [['1',1],['2',3]])
    assert.deepEqual(reportTable(fixed, 'ad_waits').map(row => row.slice(1)), [
      [4,25000,20000,40000,40000], [2,450,150,750,750], [1,150,150,150,150], [1,750,750,750,750],
    ])
    assert.deepEqual(reportTable(fixed, 'ad_rewards'), [['全部',0,0,0], ['home_reward',0,0,0], ['level_reward',0,0,0]])
    assert.deepEqual(reportTable(fixed, 'ad_placements'), [
      ['home_reward',2,rate(1,2),1,rate(1,1),rate(0,1),rate(0,1),rate(0,1)],
      ['level_reward',2,rate(2,2),2,rate(1,2),rate(1,1),rate(1,2),rate(1,1)],
    ])
    assert.deepEqual(reportTable(fixed, 'retention'), [
      ['全部','全部',8,2,1,1], ['在线状态','offline',2,1,0,1], ['在线状态','online',6,1,1,0],
      ['首日最高通关关卡','1',4,1,1,0], ['首日最高通关关卡','未观察到通关',4,1,0,1],
      ['首次版本','1.0.0',8,2,1,1], ['启动入口','direct',3,2,0,0],
      ['启动入口','shortcut',3,0,1,1], ['启动入口','sidebar',2,0,0,0],
    ].map(([dimension,group,users,d1,d3,d7]) => [fixedDate,dimension,group,users,rate(d1,users),rate(d3,users),rate(d7,users)]))
    assert.deepEqual(reportTable(fixed, 'entry_events'), [
      ['shortcut_offer',3,3], ['shortcut_click',3,3], ['shortcut_result',3,3],
      ['sidebar_offer',2,2], ['sidebar_click',2,2], ['sidebar_reward_claim',2,2],
    ])
    const version = await report('fixed-game', fixedDate, { game_version: '1.0.0', platform: 'tiktok' })
    assertRate(retentionRow(version, '首次版本', '1.0.0')[4], 2, 8)
    t.diagnostic(JSON.stringify({ fixedDate, initial, late, repeat, overview, launch }))
    writeFileSync(path.join(run, 'fixed-report.json'), JSON.stringify(fixed, null, 2))
  })

  await t.test('cross-day session, immature retention, empty filters and validation', async () => {
    const today = recentDate(zone, 0)
    const empty = await report('edge-game', fixedDate)
    assertRate(reportTable(empty, 'launch')[0][2], 0, 0)
    assertRate(retentionRow(empty, '全部', '全部')[4], 0, 0)
    assert.equal(retentionRow(await report('fixed-game', today), '全部', '全部')[4], null)
    assert.equal((await fetch(url('fixed-game', fixedDate, today), { headers })).status, 400)
    assert.equal((await fetch(url('unconfigured-game', fixedDate), { headers })).status, 400)
    assert.equal(Object.fromEntries(reportTable(await report('fixed-game', fixedDate, { platform: 'unknown' }), 'overview'))['事件数量'], 0)
    const start = Date.parse(`${fixedDate}T23:59:59+08:00`)
    const events = [['app_boot', 0], ['game_ready', 2000]].map(([event_name, elapsed_ms], index) => ({
      event_id: `edge-${index}`, schema_version: 1, event_name, elapsed_ms,
      anonymous_id: 'edge-01', session_id: 'edge-session', sequence: index + 1,
      timestamp: new Date(start + elapsed_ms).toISOString(), game_version: 'edge', platform: 'tiktok', properties: {},
    }))
    assert.equal((await sendBatch(base, { game_id: 'edge-game', environment: 'test', events: events.reverse() }, token)).status, 200)
    assertRate(reportTable(await report('edge-game', fixedDate), 'launch')[0][2], 1, 1)
    const nextDate = new Date(start + 9 * 3600_000).toISOString().slice(0, 10)
    const day2 = await report('edge-game', nextDate)
    assert.equal(Object.fromEntries(reportTable(day2, 'overview'))['新增用户数'], 1)
    assert.equal(reportTable(day2, 'funnel')[0][1], 0)
    const rewardEvents = [
      ['ad_show_request', { ad_trace_id: 'missing', reward_expected: true }],
      ['ad_show_success', { ad_trace_id: 'missing' }],
      ['ad_complete', { ad_trace_id: 'missing' }],
      ['ad_show_request', { ad_trace_id: 'duplicate', reward_expected: true }],
      ['ad_show_success', { ad_trace_id: 'duplicate' }],
      ['ad_complete', { ad_trace_id: 'duplicate' }],
      ['ad_reward_granted', { ad_trace_id: 'duplicate' }],
      ['ad_reward_granted', { ad_trace_id: 'duplicate' }],
      ['ad_reward_granted', { ad_trace_id: 'orphan' }],
      ['level_start', { level: 1, attempt_id: 'right' }],
      ['level_complete', { level: 1, attempt_id: 'wrong' }],
      ['level_event', { level: 1, attempt_id: 'right', checkpoint: 'battle_start' }],
      ['level_progress', { level: 1, attempt_id: 'right', checkpoint: 'wave_start', progress: 2 }],
      ['level_progress', { level: 1, attempt_id: 'right', checkpoint: 'wave_start', progress: 2 }],
      ['level_progress', { level: 1, attempt_id: 'right', checkpoint: 'wave_clear', progress: 2 }],
      ['level_progress', { level: 1, attempt_id: 'wrong', checkpoint: 'wave_clear', progress: 9 }],
      ['level_start', { level: 1, attempt_id: 'retry' }],
      ['level_progress', { level: 1, attempt_id: 'retry', checkpoint: 'wave_start', progress: 2 }],
      ['level_fail', { level: 1, attempt_id: 'retry' }],
      ['level_progress', { level: 1, attempt_id: 'retry', checkpoint: 'wave_clear', progress: 3 }],
    ].map(([event_name, properties], index) => ({
      event_id: `rewards-${index}`, schema_version: 1, event_name, elapsed_ms: index * 100,
      anonymous_id: 'edge-01', session_id: 'edge-rewards', sequence: index + 1,
      timestamp: new Date(start + 60_000 + index * 100).toISOString(),
      game_version: 'edge', platform: 'tiktok', properties: { placement: 'rewards', ...properties },
    }))
    assert.equal((await sendBatch(base, { game_id: 'edge-game', environment: 'test', events: rewardEvents.reverse() }, token)).status, 200)
    const linked = await report('edge-game', nextDate)
    assert.deepEqual(reportTable(linked, 'ad_rewards')[0], ['全部', 1, 1, 1])
    const level = reportTable(linked, 'levels')[0]
    assertRate(level[6], 0, 1)
    assert.deepEqual(level.slice(14), [0, 1, 1])
    assert.deepEqual(reportTable(linked, 'level_progress'), [
      ['edge-game', 1, null, 'battle_start', 1, 1],
      ['edge-game', 1, 2, 'wave_start', 1, 2],
      ['edge-game', 1, 2, 'wave_clear', 1, 1],
    ])
    assert.deepEqual(reportTable(linked, 'level_unresolved'), [['edge-game', 1, 2, 'wave_clear', 1]])
    const levelsPage = await report('edge-game', nextDate, { section: 'levels', game_version: 'edge', platform: 'tiktok' })
    assert.deepEqual(levelsPage.sections, linked.sections.filter(section => section.id === 'levels'))
  })

  await t.test('multi-day deduplication, version and platform filters, and cross-game isolation', async () => {
    const until = plusDays(fixedDate, 3)
    const ranged = await report('fixed-game', fixedDate, { platform: 'tiktok' }, until)
    const headline = result => reportTable(result, 'overview').slice(0, 4).map(row => row[1])
    assert.deepEqual(headline(ranged), [8, 8, 13, 153])
    assert.deepEqual(reportTable(ranged, 'retention').filter(row => row[1] === '全部').map(row => row.slice(0, 4)),
      [8, 0, 0, 0].map((users, offset) => [plusDays(fixedDate, offset), '全部', '全部', users]))

    for (const game of ['fixed-game', 'mirror-game']) {
      const result = await simulate(game, fixedDate, '--platform', 'web', '--version', '2.0.0')
      assert.deepEqual([result.accepted, result.duplicates], [155, 0])
    }
    assert.deepEqual(headline(await report('fixed-game', fixedDate)), [16, 16, 20, 294])
    assert.deepEqual(headline(await report('fixed-game', fixedDate, { game_version: '2.0.0', platform: 'web' })), [8, 8, 10, 147])
    assert.deepEqual(headline(await report('fixed-game', fixedDate, { game_version: '2.0.0', platform: 'tiktok' })), [0, 0, 0, 0])
    const acrossGames = await report('', fixedDate, { game_version: '2.0.0', platform: 'web' })
    assert.deepEqual(headline(acrossGames), [16, 16, 20, 294])
    assertRate(retentionRow(acrossGames, '全部', '全部')[4], 4, 16)
    for (const [field, expected] of [['platform', ['tiktok', 'web']], ['game_version', ['1.0.0', '2.0.0']]]) {
      const query = new URLSearchParams({ game_id: 'fixed-game', date_from: fixedDate, date_to: fixedDate, field })
      const response = await fetch(base + '/api/v1/admin/filter-values?' + query, { headers })
      assert.equal(response.status, 200)
      assert.deepEqual((await response.json()).values, expected)
    }
    t.diagnostic('Four days: 153 events, 13 sessions, eight unique active users; combined web cohorts: 294 events, 16 new users')
  })

  await t.test('active observation, timed-out observation, and real zero rates', async () => {
    const now = Date.now() - 2000
    const phase = { stage: 'engine_init', stage_trace_id: 'engine' }
    const opening = [
      ['app_boot', {}],
      ['startup_stage_start', phase],
    ]
    const events = [
      ...opening.map(([name, props], index) => [name, props, 'fresh', now + index * 100, index + 1]),
      ['level_start', { level: 1, attempt_id: 'pending' }, 'fresh', now + 300, 3],
      ...opening.map(([name, props], index) => [name, props, 'old', now - 3600_000 + index * 100, index + 1]),
      ['game_ready', {}, 'old', now - 3600_000 + 61_000, 3],
    ].map(([name, props, user, at, sequence]) => ({
      event_id: `status-${user}-${sequence}`, event_name: name, anonymous_id: user, session_id: `status-${user}`,
      timestamp: new Date(at).toISOString(), sequence, elapsed_ms: sequence * 100, schema_version: 1,
      game_version: '1.0.0', platform: 'web', properties: props,
    }))
    const delivery = await sendBatch(base, { game_id: 'status-game', environment: 'test', events: events.reverse() }, token)
    assert.equal(delivery.status, 200)
    assert.deepEqual(await delivery.json(), { accepted: 6, duplicates: 0 })
    const status = await report('status-game', recentDate(zone, 1), {}, recentDate(zone, 0))
    const launch = reportTable(status, 'launch')[0]
    assert.deepEqual(launch.slice(0, 6), [2, 0, rate(0,2), 0, 1, 1])
    assertRate(launch[6], 0, 0)
    assert.deepEqual(reportTable(status, 'stages'), [['engine_init',2,0,0,1,1,0,null,null,null,null]])
    const level = reportTable(status, 'levels')[0]
    assertRate(level[7], 0, 0)
    assert.equal(level[8], 1)
    assert.ok(reportTable(status, 'retention').filter(row => row[1] === '全部').every(row =>
      row[4] === null && row[5] === null && row[6] === null))
  })

  await t.test('random fixture, real pages and measured query cost', async () => {
    const date = recentDate(zone, 10)
    const users = process.env.M2_PERF_USERS || '500'
    const writes = await simulate('random-game', date, '--mode', 'random', '--users', users, '--seed', '31')
    assert.ok(writes.accepted > Number(users))
    const before = await resources(api, mongo)
    const timings = []
    let random
    for (let i = 0; i < 20; i++) {
      const started = performance.now()
      random = await report('random-game', date)
      timings.push(performance.now() - started)
    }
    const after = await resources(api, mongo)
    timings.sort((a, b) => a - b)
    assert.deepEqual(random.sections.flatMap(section => section.tables.map(table => table.id)), expectedTables)
    const existing = random.sections.filter(section => section.id !== 'revisit')
    assert.equal(existing.length, 7)
    assert.ok(existing.every(section => section.tables.some(table => table.rows.length)))
    const metrics = { writes, queries: timings.length, p50_ms: +timings[9].toFixed(1), p95_ms: +timings[18].toFixed(1),
      max_ms: +timings.at(-1).toFixed(1), before, after }
    t.diagnostic(JSON.stringify(metrics))
    writeFileSync(path.join(run, 'performance.json'), JSON.stringify(metrics, null, 2))
    if (process.env.M1_BROWSER) await captureAnalytics({ base, credentials, run, port: await freePort(), game: 'random-game', date })
  })

  await t.test('revisit protocol, reports, filters, environment isolation and trace links', async () => {
    const date = recentDate(zone, 8)
    const nextDate = plusDays(date, 1)
    const scene = 'REVISIT_EDUCATION'
    const desktop = 'ADD_TO_DESKTOP'
    const events = []
    function event(name, properties, { user = 'revisit-a', trace = 'attempt-1', reward = scene,
      day = date, platform = 'tiktok', version = '2.0.0' } = {}) {
      const sequence = events.length + 1
      const entry = name === 'revisit_entry'
      const revisit = name.startsWith('revisit_')
      events.push({ event_id: `revisit-${sequence}`, event_name: name, anonymous_id: user,
        session_id: `revisit-${user}`, sequence, elapsed_ms: sequence * 100, schema_version: 1,
        timestamp: new Date(Date.parse(`${day}T00:00:00+08:00`) + sequence * 100).toISOString(),
        game_version: version, platform, properties: revisit ? { campaign: 'revisit_v1',
          ...(entry ? {} : { revisit_trace_id: trace, reward_scene: reward }), ...properties } : properties })
    }
    event('revisit_entry', { launch_source: 'sidebar', scene: 'sidebar-raw' })
    event('revisit_entry', { launch_source: 'sidebar', scene: 'sidebar-raw' })
    event('revisit_entry', { launch_source: 'shortcut', scene: 2020 })
    event('revisit_entry', { launch_source: 'scan_qrcode', scene: 'qr-raw' }, { user: 'revisit-b' })
    event('revisit_entry', { launch_source: 'unrecognized', scene: 'raw-other' })
    event('revisit_entry', { launch_source: 'sidebar', scene: 'sidebar-raw' }, { day: nextDate })
    event('sidebar_click', { source: 'sidebar' })
    event('shortcut_click', { source: 'shortcut' })
    event('session_show', { launch_source: 'sidebar' })
    for (let i = 0; i < 2; i++) event('revisit_reward_query', { result: 'success', eligible: true })
    event('revisit_reward_eligible', { eligible: true })
    event('revisit_reward_granted', { reward_amount: 20 })
    event('revisit_reward_report_invoked', {})
    event('revisit_reward_duplicate', { reward_amount: 20 }, { trace: 'attempt-2' })
    event('revisit_reward_eligible', { eligible: true }, { trace: 'attempt-2' })
    event('revisit_reward_eligible', { eligible: true }, { user: 'revisit-b' })
    event('revisit_reward_grant_failed', { stage: 'grant', error_code: 'TIMEOUT' }, { user: 'revisit-b' })
    event('revisit_reward_report_failed', { stage: 'report', error_code: 'SDK_ERROR' })
    event('revisit_reward_query', { stage: 'query', error_code: 'UNAVAILABLE', result: 'failure' })
    event('revisit_reward_query', { result: 'success', eligible: false }, { trace: 'attempt-3' })
    event('revisit_reward_query', { result: 'success', eligible: true }, { reward: desktop })
    event('revisit_reward_eligible', { eligible: true }, { reward: desktop })
    event('revisit_reward_granted', { reward_amount: 20 }, { reward: desktop })
    event('revisit_reward_query', { result: 'success', eligible: false }, { reward: desktop, version: '2.1.0' })
    event('revisit_entry', { launch_source: 'shortcut', scene: 2020 }, { platform: 'web' })

    const batch = { game_id: 'edge-game', environment: 'test', events: events.toReversed() }
    for (const receipt of [{ accepted: events.length, duplicates: 0 }, { accepted: 0, duplicates: events.length }]) {
      const response = await sendBatch(base, batch, token)
      assert.equal(response.status, 200, await response.clone().text())
      assert.deepEqual(await response.json(), receipt)
    }
    const scope = { section: 'revisit', game_version: '2.0.0', platform: 'tiktok' }
    const page = await report('edge-game', date, scope)
    assert.deepEqual(page.sections.map(section => section.id), ['revisit'])
    assert.deepEqual(reportTable(page, 'revisit_channels'), [
      ['scan_qrcode', 'qr-raw', 1, 1], ['shortcut', '2020', 1, 1], ['sidebar', 'sidebar-raw', 2, 1], ['unknown', 'raw-other', 1, 1],
    ])
    assert.deepEqual(reportTable(page, 'revisit_rewards'), [
      [desktop, 1, 0, 1, 1, 1, 1, 0, 0, 0, 0, 20, 1, 1, 0, 0, rate(1, 1)],
      [scene, 4, 1, 3, 2, 1, 1, 1, 1, 1, 1, 20, 3, 1, 1, 1, rate(1, 2)],
    ])
    assert.deepEqual(reportTable(page, 'revisit_exceptions'), [
      ['grant', 'TIMEOUT', scene, '2.0.0', 1, 1], ['query', 'UNAVAILABLE', scene, '2.0.0', 1, 1], ['report', 'SDK_ERROR', scene, '2.0.0', 1, 1],
    ])
    const full = await report('edge-game', date, { game_version: scope.game_version, platform: scope.platform })
    assert.deepEqual(page.sections, full.sections.filter(section => section.id === 'revisit'))
    assert.deepEqual(reportTable(full, 'entry_events').filter(row => row[1]), [['shortcut_click', 1, 1], ['sidebar_click', 1, 1]])
    const span = await report('edge-game', date, scope, nextDate)
    assert.deepEqual(reportTable(span, 'revisit_daily'), [
      ...reportTable(page, 'revisit_channels').map(row => [date, ...row]), [nextDate, 'sidebar', 'sidebar-raw', 1, 1],
    ])
    assert.deepEqual(reportTable(span, 'revisit_channels').find(row => row[0] === 'sidebar'), ['sidebar', 'sidebar-raw', 3, 1])
    assert.deepEqual(reportTable(await report('edge-game', date, { ...scope, platform: 'web' }), 'revisit_channels'), [['shortcut', '2020', 1, 1]])
    const version = await report('edge-game', date, { ...scope, game_version: '2.1.0' })
    assert.deepEqual(reportTable(version, 'revisit_rewards'), [[desktop, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, rate(0, 0)]])
    assert.ok((await report('mirror-game', date, scope)).sections[0].tables.every(table => table.rows.length === 0))
    const trace = reportTable(page, 'revisit_exception_trace')[0]
    const traceParams = new URLSearchParams({ game_id: trace[1], anonymous_id: trace[2], platform: trace.at(-1), from: page.from, to: page.to })
    for (const endpoint of ['events', `sessions/${encodeURIComponent(trace[3])}/events`]) {
      const response = await fetch(`${base}/api/v1/admin/${endpoint}?${traceParams}`, { headers })
      assert.equal(response.status, 200)
      assert.ok((await response.json()).items.some(item => item.event_name === trace[4] && item.properties.revisit_trace_id === trace[9]))
    }

    const prod = `http://127.0.0.1:${await freePort()}`
    launch(process.env.M1_ANALYTICS, [], 'production', { ...env, ANALYTICS_ADDR: new URL(prod).host,
      ANALYTICS_ENV: 'production', ANALYTICS_DB: 'game_analytics_m2_production' })
    const proxyHeaders = { 'X-Forwarded-Proto': 'https' }
    await waitReady(prod, proxyHeaders)
    assert.equal((await sendBatch(prod, batch, token, proxyHeaders)).status, 400)
    const runtime = { ...events[0], event_id: 'runtime-env-fixture', event_name: 'runtime_error',
      properties: { error_code: 'JS_ERROR', stage: 'gameplay', error_fingerprint: 'env-fixture', sanitized_message: 'Production fixture' } }
    const testRuntime = { ...batch, events: [{ ...runtime, properties: { ...runtime.properties, sanitized_message: 'Test fixture' } }] }
    assert.equal((await sendBatch(base, testRuntime, token)).status, 200)
    const prodBatch = { ...batch, environment: 'production', events: [...events.slice(0, 1), runtime] }
    assert.equal((await sendBatch(base, prodBatch, token)).status, 400)
    const productionWrite = await sendBatch(prod, prodBatch, token, proxyHeaders)
    assert.equal(productionWrite.status, 200)
    assert.deepEqual(await productionWrite.json(), { accepted: 2, duplicates: 0 })
    const productionLogin = await fetch(prod + '/api/v1/admin/auth/login', { method: 'POST',
      headers: { ...proxyHeaders, Origin: prod.replace('http:', 'https:'), 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
    assert.equal(productionLogin.status, 204)
    const productionHeaders = { ...proxyHeaders, Cookie: productionLogin.headers.get('set-cookie').split(';')[0] }
    const prodReport = await fetch(url('edge-game', date, date, scope).replace(base, prod), { headers: productionHeaders })
    assert.equal(prodReport.status, 200)
    assert.deepEqual(reportTable(await prodReport.json(), 'revisit_channels'), [['sidebar', 'sidebar-raw', 1, 1]])
    assert.deepEqual(await report('edge-game', date, scope), page)
    const diagnosis = new URLSearchParams({ game_id: 'edge-game', date_from: date, date_to: date, error_fingerprint: 'env-fixture' })
    for (const [origin, auth, environment, summary] of [
      [base, headers, 'test', 'Test fixture'], [prod, productionHeaders, 'production', 'Production fixture'],
    ]) {
      diagnosis.set('environment', environment)
      const result = await fetch(`${origin}/api/v1/admin/analytics/exceptions?${diagnosis}`, { headers: auth })
      assert.equal(result.status, 200)
      const fingerprints = await result.json()
      assert.equal(fingerprints.event_count, 1)
      assert.equal(fingerprints.items[0].sanitized_message, summary)
    }
    assert.equal((await fetch(`${base}/api/v1/admin/analytics/exceptions?${diagnosis}`, { headers })).status, 400)
    if (process.env.M1_BROWSER) await captureRevisit({ base, credentials, run, port: await freePort(), game: 'edge-game', date })
  })

  if (process.env.M2_CAPACITY === '1') {
    await t.test('10k, 50k and 100k events with concurrent HTTP reads and writes', async () => {
      const date = recentDate(zone, 11)
      const game = 'capacity-game'
      const profile = []
      async function send(gameId, offset) {
        const events = capacityEvents(date, zone, offset, 50)
        const response = await sendBatch(base, { game_id: gameId, environment: 'test', events }, token)
        assert.equal(response.status, 200, await response.clone().text())
        assert.deepEqual(await response.json(), { accepted: 50, duplicates: 0 })
      }
      let previous = 0
      for (const n of [10_000, 50_000, 100_000]) {
        const uploadStart = performance.now()
        await Promise.all(Array.from({ length: 4 }, async (_, worker) => {
          for (let offset = previous + 50 * worker; offset < n; offset += 200) await send(game, offset)
        }))
        const writeMs = Math.round(performance.now() - uploadStart)
        previous = n
        const before = await resources(api, mongo)
        const timings = []
        for (let i = 0; i < 5; i++) {
          const started = performance.now()
          const response = await fetch(url(game, date), { headers, signal: AbortSignal.timeout(8000) })
          const body = await response.json()
          timings.push(performance.now() - started)
          if (n <= 50_000) {
            assert.equal(response.status, 200, JSON.stringify(body.error))
            assert.equal(reportTable(body, 'overview')[3][1], n)
          } else {
            assert.equal(response.status, 422, JSON.stringify(body.error))
            assert.match(body.error, /50000/)
            assert.equal(Object.hasOwn(body, 'sections'), false)
          }
        }
        const after = await resources(api, mongo)
        timings.sort((a,b) => a-b)
        profile.push({ events: n, added: n === 10_000 ? n : n === 50_000 ? 40_000 : 50_000,
          write_ms: writeMs, query_samples: timings.length, p50_ms: +timings[2].toFixed(1),
          max_ms: +timings.at(-1).toFixed(1), http: n > 50_000 ? 422 : 200, before, after })
        if (n === 10_000) {
          const [reads] = await Promise.all([
            Promise.all(Array.from({ length: 6 }, () => fetch(url(game, date), { headers }).then(async response => {
              const result = await response.json()
              if (response.status === 429) assert.equal(response.headers.get('Retry-After'), '1')
              else {
                assert.equal(response.status, 200, JSON.stringify(result.error))
                assert.equal(reportTable(result, 'overview')[3][1], 10_000)
              }
              return response.status
            }))),
            Promise.all(Array.from({ length: 4 }, (_, worker) => send('edge-game', worker * 50))),
          ])
          assert.ok(reads.includes(200) && reads.includes(429), 'analysis concurrency limit was not exercised')
          t.diagnostic(JSON.stringify({ concurrent_reads: reads, concurrent_uploads: 4, accepted: 200 }))
        }
      }
      const narrowed = await report(game, date, { platform: 'web' })
      assert.equal(reportTable(narrowed, 'overview')[3][1], 50_000)
      const overviewPage = await report(game, date, { section: 'overview' })
      assert.equal(reportTable(overviewPage, 'overview')[3][1], 100_000)
      const startupPage = await report(game, date, { section: 'startup' })
      assert.deepEqual(reportTable(startupPage, 'launch')[0].slice(0, 2), [2000, 2000])
      const adsPage = await report(game, date, { section: 'ads' })
      assertRate(reportTable(adsPage, 'ads_totals')[0][1], 0, 2000)
      const levelsPage = await fetch(url(game, date, date, { section: 'levels' }), { headers })
      assert.equal(levelsPage.status, 422)
      assert.match((await levelsPage.json()).error, /50,000/)
      const retentionPage = await report(game, date, { section: 'retention' })
      assert.equal(retentionRow(retentionPage, '全部', '全部')[3], 2000)
      const revisitPage = await report(game, date, { section: 'revisit' })
      assert.ok(revisitPage.sections[0].tables.every(table => table.rows.length === 0))
      writeFileSync(path.join(run, 'capacity.json'), JSON.stringify(profile, null, 2))
      t.diagnostic(JSON.stringify(profile))
    })
  }
})
