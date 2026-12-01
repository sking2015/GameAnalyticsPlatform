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
import { captureAnalytics } from './capture.mjs'
import { sendBatch } from './fixture.mjs'
import { recentDate } from './m2-fixture.mjs'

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

function assertRate(value, n, d) {
  assert.deepEqual(value, { n, d, value: d ? n / d : null })
}

async function resources(api, mongo) {
  if (process.platform !== 'win32') return null
  const { stdout } = await exec('powershell.exe', ['-NoProfile', '-Command',
    `Get-Process -Id ${api.pid},${mongo.pid} | Select-Object Id, CPU, WorkingSet64, PeakWorkingSet64 | ConvertTo-Json -Compress`])
  const rows = JSON.parse(stdout)
  return { api: rows.find(process => process.Id === api.pid), mongo: rows.find(process => process.Id === mongo.pid) }
}

test('M2 validated reports over real HTTP and MongoDB', { timeout: 180_000 }, async t => {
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
  allowlist: [fixed-game, random-game, edge-game]
dashboard:
  dir: ${JSON.stringify(path.resolve(process.env.M1_DASHBOARD || path.join(root, 'dashboard', 'dist')))}
  admin_user: ${credentials.username}
  admin_password_hash: '$2a$12$bzQvMGcMCihCq9owIjiVieO9VxZILRWD64AjJoCs5xMrgLkZt4ekS'
ingest:
  token: ${token}
`
  writeFileSync(path.join(run, 'config.yaml'), settings)
  const processes = []
  function launch(executable, args, name) {
    const fd = openSync(path.join(run, name + '.log'), 'a')
    try {
      const child = spawn(path.resolve(executable), args, { cwd: run, env, windowsHide: true, stdio: ['ignore', fd, fd] })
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
  let ready
  for (let i = 0; i < 70; i++) {
    ready = await fetch(base + '/health/ready', { signal: AbortSignal.timeout(2000) }).catch(() => undefined)
    if (ready?.ok) break
    await delay(150)
  }
  assert.equal(ready?.status, 200, 'analytics did not become ready')
  const login = await fetch(base + '/api/v1/admin/auth/login', { method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
  assert.equal(login.status, 204)
  const headers = { Cookie: login.headers.get('set-cookie').split(';')[0] }
  const url = (game, from, to = from, extra = {}) => base + '/api/v1/admin/analytics?' +
    new URLSearchParams({ game_id: game, date_from: from, date_to: to, ...extra })
  async function report(game, date, extra) {
    const response = await fetch(url(game, date, date, extra), { headers, signal: AbortSignal.timeout(10_000) })
    assert.equal(response.status, 200, await response.clone().text())
    return response.json()
  }
  async function simulate(game, date, ...args) {
    const { stdout } = await exec(process.execPath, ['tools/simulator/m2.mjs', '--url', base, '--game', game, '--date', date, ...args],
      { cwd: root, env: { ...env, ANALYTICS_INGEST_TOKEN: token }, timeout: 60_000 })
    return JSON.parse(stdout)
  }
  const fixedDate = recentDate(zone, 12)
  const expectedTables = ['overview', 'launch', 'launch_groups', 'stages', 'funnel', 'levels', 'exception_types',
    'exception_devices', 'exception_trace', 'ads_totals', 'first_ad_levels', 'ad_waits', 'ad_placements',
    'ad_rewards', 'retention', 'entry_events']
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
    const overview = Object.fromEntries(reportTable(fixed, 'overview'))
    assert.deepEqual([overview['新增用户数'], overview['活跃用户数'], overview['会话数量'], overview['事件数量']], [8, 8, 10, 147])
    const [launch] = reportTable(fixed, 'launch')
    assert.deepEqual(launch.slice(0, 6), [10, 8, { n: 8, d: 10, value: .8 }, 2, 0, 0])
    assertRate(launch[6], 3, 9)
    assertRate(launch[7], 2, 10)
    assert.deepEqual(launch.slice(8), [1, 8, 3187.5, 2500, 8000, 8000])
    assert.equal(reportTable(fixed, 'launch_groups').find(row => row[1] === 'iPhone-14')[2], 5)
    assert.deepEqual(reportTable(fixed, 'stages').find(row => row[0] === 'subpackage_load').slice(1, 4), [10, 9, 1])
    assert.deepEqual(reportTable(fixed, 'funnel').map(row => row[1]), [10, 8, 8, 6, 4, 4, 3, 2, 1])
    const [level1, level2] = reportTable(fixed, 'levels')
    assert.deepEqual(level1.slice(0, 3), [1, 6, 7])
    assertRate(level1[3], 2, 7)
    assertRate(level1[4], 1, 7)
    assertRate(level1[6], 4, 6)
    assertRate(level1[7], 2, 6)
    assert.equal(level1[10], 2000)
    assert.equal(level2[1], 3)
    assert.ok(reportTable(fixed, 'exception_types').some(row => row[0] === 'runtime_error' && row[3] === 1 && row[4] === 1))
    assert.ok(reportTable(fixed, 'exception_trace').every(row => row[1] === 'fixed-game' && row[2] && row[3]))
    const ads = Object.fromEntries(reportTable(fixed, 'ads_totals'))
    for (const [key, n, d] of [['广告触达率',4,8],['新用户首次广告触达率',4,8],['广告机会点击率',3,4],
      ['SDK 展示调用成功率',2,3],['完整观看率',1,2],['预加载成功率',1,3],['预加载命中率',1,2]]) assertRate(ads[key], n, d)
    assert.equal(ads['人均 SDK 展示调用成功次数'], .25)
    assert.deepEqual(reportTable(fixed, 'first_ad_levels'), [['1',1],['2',3]])
    assert.deepEqual(reportTable(fixed, 'ad_waits').map(row => row[2]), [25000,450,150,750])
    assert.deepEqual(reportTable(fixed, 'ad_rewards')[0], ['全部',0,0,0])
    assert.equal(reportTable(fixed, 'ad_placements').length, 2)
    const total = retentionRow(fixed, '全部', '全部')
    assertRate(total[4], 2, 8)
    assertRate(total[5], 1, 8)
    assertRate(total[6], 1, 8)
    assertRate(retentionRow(fixed, '在线状态', 'online')[4], 1, 6)
    assertRate(retentionRow(fixed, '在线状态', 'offline')[4], 1, 2)
    assert.equal(retentionRow(fixed, '首日最高通关关卡', '1')[3], 4)
    assert.equal(retentionRow(fixed, '启动入口', 'shortcut')[3], 3)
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
    ].map(([event_name, properties], index) => ({
      event_id: `rewards-${index}`, schema_version: 1, event_name, elapsed_ms: index * 100,
      anonymous_id: 'edge-01', session_id: 'edge-rewards', sequence: index + 1,
      timestamp: new Date(start + 60_000 + index * 100).toISOString(),
      game_version: 'edge', platform: 'tiktok', properties: { placement: 'rewards', ...properties },
    }))
    assert.equal((await sendBatch(base, { game_id: 'edge-game', environment: 'test', events: rewardEvents.reverse() }, token)).status, 200)
    const linked = await report('edge-game', nextDate)
    assert.deepEqual(reportTable(linked, 'ad_rewards')[0], ['全部', 1, 1, 1])
    assertRate(reportTable(linked, 'levels')[0][6], 0, 1)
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
    assert.ok(random.sections.every(section => section.tables.some(table => table.rows.length)))
    const metrics = { writes, queries: timings.length, p50_ms: +timings[9].toFixed(1), p95_ms: +timings[18].toFixed(1),
      max_ms: +timings.at(-1).toFixed(1), before, after }
    t.diagnostic(JSON.stringify(metrics))
    writeFileSync(path.join(run, 'performance.json'), JSON.stringify(metrics, null, 2))
    if (process.env.M1_BROWSER) await captureAnalytics({ base, credentials, run, port: await freePort(), game: 'random-game', date })
  })
})
