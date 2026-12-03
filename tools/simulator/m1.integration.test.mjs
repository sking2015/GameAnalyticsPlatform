import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, mkdirSync, mkdtempSync, openSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { fixture, sendBatch } from './fixture.mjs'
import { captureDashboard } from './capture.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const exec = promisify(execFile)

async function port() {
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const number = socket.address().port
  await new Promise((resolve, reject) => socket.close(err => err ? reject(err) : resolve()))
  return number
}

async function eventually(check) {
  let lastError
  for (let i = 0; i < 75; i++) {
    try { await check(); return } catch (error) { lastError = error }
    await delay(200)
  }
  throw lastError
}

test('M1 real HTTP, MongoDB and service lifecycle', { timeout: 150_000 }, async t => {
  assert.ok(process.env.M1_MONGOD, 'set M1_MONGOD to the MongoDB executable')
  assert.ok(process.env.M1_ANALYTICS, 'set M1_ANALYTICS to the analytics executable')
  const local = path.join(root, '.local')
  mkdirSync(local, { recursive: true })
  const run = mkdtempSync(path.join(local, 'm1-test-'))
  t.diagnostic(`Process logs and isolated MongoDB data are in ${run}`)
  const dataPath = path.join(run, 'data')
  mkdirSync(dataPath)
  const mongoPort = await port()
  const httpPort = await port()
  const base = `http://127.0.0.1:${httpPort}`
  const token = 'm1-ingest-fixture'
  const credentials = { username: 'm1-admin', password: 'm1-password' }
  let auth = {}
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('ANALYTICS_')))
  const dashboardDir = process.env.M1_DASHBOARD || path.join(root, 'dashboard', 'dist')
  const config = `server:
  addr: "127.0.0.1:${httpPort}"
  timeout_seconds: 1
mongodb:
  uri: "mongodb://127.0.0.1:${mongoPort}"
  database: game_analytics_m1_test
games:
  allowlist: [demo-game, other-game]
dashboard:
  dir: ${JSON.stringify(path.relative(run, path.resolve(dashboardDir)))}
  admin_user: m1-admin
  admin_password_hash: '$2a$12$bzQvMGcMCihCq9owIjiVieO9VxZILRWD64AjJoCs5xMrgLkZt4ekS'
ingest:
  token: ${token}
`
  writeFileSync(path.join(run, 'config.yaml'), config)
  const explicitConfig = path.join(run, 'config.restart.yaml')
  writeFileSync(explicitConfig, config)
  const children = []
  function launch(executable, args, name, cwd = root) {
    const log = openSync(path.join(run, name + '.log'), 'a')
    try {
      const child = spawn(path.resolve(executable), args, { cwd, env, windowsHide: true, stdio: ['ignore', log, log] })
      child.on('error', error => t.diagnostic(String(error)))
      children.push(child)
      return child
    } finally {
      closeSync(log)
    }
  }
  const startDB = () => launch(process.env.M1_MONGOD, [
    '--bind_ip', '127.0.0.1', '--port', String(mongoPort), '--dbpath', dataPath],
  'mongo')
  const startAPI = () => launch(process.env.M1_ANALYTICS, [], 'analytics', run)
  async function stop(child) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    const closed = once(child, 'close')
    child.kill()
    await closed
  }
  t.after(() => Promise.all(children.map(stop)))

  const anchor = new Date(Date.now() - 30_000)
  const { extra, ...batch } = fixture(anchor)
  const onlyExtra = { ...batch, events: [extra] }
  const from = new Date(anchor.getTime() - 1000).toISOString()
  const to = new Date(anchor.getTime() + 24_000).toISOString()
  const range = new URLSearchParams({ from, to })
  const prefix = '/api/v1/admin'
  const authPath = prefix + '/auth'
  const query = new URLSearchParams({ game_id: batch.game_id, from, to })
  const get = (url, headers = auth) => fetch(base + url, { headers, signal: AbortSignal.timeout(4000) })
  const signIn = (password = credentials.password, origin = base) => fetch(base + authPath + '/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ ...credentials, password }),
    signal: AbortSignal.timeout(5000),
  })
  const signOut = (origin = base) => fetch(base + authPath + '/logout', {
    method: 'POST', headers: { ...auth, Origin: origin }, signal: AbortSignal.timeout(5000),
  })
  async function openSession(ttl = 86400) {
    const response = await status(await signIn(), 204)
    const cookie = response.headers.get('set-cookie')
    assert.match(cookie, /^analytics_session=[A-Za-z0-9_-]{43};/)
    assert.match(cookie, /; HttpOnly/i)
    assert.match(cookie, /; SameSite=Strict/i)
    assert.match(cookie, new RegExp(`; Max-Age=${ttl}(;|$)`, 'i'))
    return { Cookie: cookie.split(';')[0] }
  }
  const send = payload => sendBatch(base, payload, token)
  async function status(response, expected) {
    assert.equal(response.status, expected, await response.clone().text())
    return response
  }
  async function receipt(payload, accepted, duplicates) {
    assert.deepEqual(await (await status(await send(payload), 200)).json(), { accepted, duplicates })
  }
  async function simulate(mode, accepted, duplicates) {
    const { stdout } = await exec(process.execPath, [
      'tools/simulator/simulate.mjs', '--url', base, '--mode', mode, '--at', anchor.toISOString(),
    ], { cwd: root, env: { ...env, ANALYTICS_INGEST_TOKEN: token }, timeout: 15_000 })
    assert.deepEqual(JSON.parse(stdout), { phase: mode, accepted, duplicates })
  }
  async function totals(events, users, sessions) {
    const info = await (await status(await get(`${prefix}/summary?${query}`), 200)).json()
    assert.deepEqual([info.event_count, info.anonymous_user_count, info.session_count], [events, users, sessions])
    assert.equal(info.time_zone, 'Asia/Manila')
    assert.equal(info.last_received_at === null, events === 0)
  }

  await t.test('configuration errors exit before serving', async () => {
    const invalidFile = path.join(run, 'config.invalid.yaml')
    writeFileSync(invalidFile, 'dashboard: {local_admn: true}\n')
    for (const [filename, diagnostic] of [
      [invalidFile, /local_admn/],
      [path.join(run, 'config.missing.yaml'), /config\.missing\.yaml/],
    ]) {
      await assert.rejects(exec(path.resolve(process.env.M1_ANALYTICS), ['-config', filename], {
        cwd: run, env, timeout: 5000,
      }), error => error.code === 1 && diagnostic.test(error.stderr) && !error.stderr.includes('"msg":"listening"'))
    }
  })
  let api = startAPI()
  await t.test('unavailable DB, protected dashboard and authorized ingest', async () => {
    await eventually(async () => status(await get('/health/live'), 200))
    await status(await get('/health/ready'), 503)
    await status(await send(batch), 503)
    await status(await get('/', {}), 200)
    await status(await get('/login', {}), 200)
    await status(await get(`${prefix}/summary?${query}`, {}), 401)
    await status(await get(`${prefix}/events?${query}`, {}), 401)
    await status(await get(`${prefix}/config`, {}), 401)
    await status(await get(authPath + '/status', {}), 401)
    await status(await sendBatch(base, batch), 401)
  })
  await t.test('login and logout with server-side session and origin checks', async () => {
    await status(await signIn('wrong'), 401)
    await status(await signIn(credentials.password, 'https://foreign.example'), 403)
    auth = await openSession()
    const user = await (await status(await get(authPath + '/status'), 200)).json()
    assert.equal(user.username, credentials.username)
    await status(await signOut('https://foreign.example'), 403)
    await status(await get(authPath + '/status'), 200)
    const previous = auth
    const logout = await status(await signOut(), 204)
    assert.match(logout.headers.get('set-cookie'), /Max-Age=0/)
    await status(await get(authPath + '/status', previous), 401)
    auth = await openSession()
    assert.notEqual(auth.Cookie, previous.Cookie)
  })
  let db = startDB()
  await t.test('initialization, real batch, repeat and extra', async () => {
    await eventually(async () => status(await get('/health/ready'), 200))
    await status(await get('/'), 200)
    await totals(0, 0, 0)
    await simulate('initial', 10, 0)
    await totals(10, 2, 3)
    await simulate('repeat', 0, 10)
    await totals(10, 2, 3)
    if (process.env.M1_BROWSER) {
      await captureDashboard({ base, credentials, run, port: await port(), counts: [10, 2, 3], range })
    }
    await simulate('extra', 1, 0)
    await totals(11, 2, 3)
    if (process.env.M1_BROWSER) {
      await captureDashboard({ base, credentials, run, port: await port(), counts: [11, 2, 3], range })
    }
  })
  await t.test('filters, pagination, scoped session sequence and time boundaries', async () => {
    const listing = async (endpoint, params) =>
      (await status(await get(`${prefix}/${endpoint}?${new URLSearchParams(params)}`), 200)).json()
    const filtered = await listing('events', { ...Object.fromEntries(query), event_name: 'app_boot', anonymous_id: 'player-001', page_size: '1' })
    assert.equal(filtered.items.length, 1)
    assert.equal(filtered.has_more, true)
    assert.equal(filtered.items[0].session_id, 'session-003')
    const next = await listing('events', { ...Object.fromEntries(query), event_name: 'app_boot', anonymous_id: 'player-001', page_size: '1', page: '2' })
    assert.equal(next.has_more, false)
    assert.equal(next.items[0].session_id, 'session-001')
    await receipt({ ...batch, game_id: 'other-game', events: [batch.events[0], batch.events[0], extra] }, 2, 1)
    const allGames = new URLSearchParams({ all_games: 'true', from, to })
    const combined = await (await status(await get(`${prefix}/summary?${allGames}`), 200)).json()
    assert.deepEqual([combined.event_count, combined.anonymous_user_count, combined.session_count], [13, 3, 5])
    const combinedEvents = await listing('events', Object.fromEntries(allGames))
    assert.deepEqual([...new Set(combinedEvents.items.map(event => event.game_id))].sort(), ['demo-game', 'other-game'])
    const options = await (await status(await get(`${prefix}/filter-values?${allGames}&field=session_id`), 200)).json()
    assert.deepEqual(options.values, ['session-001', 'session-002', 'session-003'])
    await receipt({ ...batch, game_id: 'other-game', events: [{ ...extra, event_id: 'other-platform',
      platform: 'web', game_version: '2.0.0' }] }, 1, 0)
    const scoped = new URLSearchParams({ game_id: 'other-game', from, to, platform: 'web' })
    const platformEvents = await listing('events', Object.fromEntries(scoped))
    assert.deepEqual(platformEvents.items.map(event => event.platform), ['web'])
    const platformSummary = await (await status(await get(`${prefix}/summary?${scoped}`), 200)).json()
    assert.deepEqual([platformSummary.event_count, platformSummary.anonymous_user_count, platformSummary.session_count], [1, 1, 1])
    const platforms = await (await status(await get(`${prefix}/filter-values?${scoped}&field=platform`), 200)).json()
    assert.deepEqual(platforms.values, ['tiktok', 'web'])
    await status(await get(`${prefix}/sessions/session-001/events?${allGames}`), 400)
    await status(await get(`${prefix}/events?${allGames}&game_id=demo-game`), 400)
    const timeline = await listing('sessions/session-001/events', Object.fromEntries(query))
    assert.deepEqual(timeline.items.map(event => event.sequence), [1, 2, 3, 4])
    assert.ok(timeline.items.every(event => event.game_id === 'demo-game'))
    const timelinePath = 'sessions/session-001/events'
    const filters = Object.fromEntries(query)
    const lastPage = await listing(timelinePath, { ...filters, page: 'last', page_size: '3' })
    assert.deepEqual([lastPage.page, lastPage.has_more, lastPage.items.map(event => event.sequence)], [2, false, [4]])
    const fullLast = await listing(timelinePath, { ...filters, page: 'last', page_size: '2' })
    assert.deepEqual([fullLast.page, fullLast.has_more, fullLast.items.map(event => event.sequence)], [2, false, [3, 4]])
    const emptyLast = await listing('sessions/nonexistent/events', { ...filters, page: 'last', page_size: '2' })
    assert.deepEqual([emptyLast.page, emptyLast.has_more, emptyLast.items], [1, false, []])
    const eventFilters = { ...filters, event_name: 'app_boot', anonymous_id: 'player-001', page_size: '1' }
    const lastEvent = await listing('events', { ...eventFilters, page: 'last' })
    assert.deepEqual([lastEvent.page, lastEvent.has_more, lastEvent.items.map(event => event.session_id)],
      [2, false, ['session-001']])
    const allEventFilters = Object.fromEntries(allGames)
    const allEvents = await listing('events', allEventFilters)
    const multiple = new URLSearchParams({ from, to })
    const choices = {
      game_id: ['demo-game', 'other-game'],
      event_name: ['level_start', 'level_complete', 'ad_button_click'],
      anonymous_id: ['player-001', 'player-unused'],
      session_id: ['session-001', 'session-003'],
      platform: ['tiktok', 'web'],
    }
    for (const [field, values] of Object.entries(choices)) {
      for (const value of values) multiple.append(field, value)
    }
    const matching = allEvents.items.filter(row =>
      Object.entries(choices).every(([field, values]) => values.includes(row[field])))
    assert.equal(matching.length, 6)
    const selectedEvents = await (await status(await get(`${prefix}/events?${multiple}`), 200)).json()
    assert.deepEqual(selectedEvents.items.map(event => event._id), matching.map(event => event._id))
    const selectedSummary = await (await status(await get(`${prefix}/summary?${multiple}`), 200)).json()
    assert.equal(selectedSummary.event_count, matching.length)
    const selectedLast = await (await status(await get(`${prefix}/events?${multiple}&page=last&page_size=2`), 200)).json()
    assert.deepEqual([selectedLast.page, selectedLast.has_more, selectedLast.items.map(event => event._id)],
      [3, false, matching.slice(4).map(event => event._id)])
    const multiGameOptions = await (await status(await get(
      `${prefix}/filter-values?${multiple}&field=platform`), 200)).json()
    assert.deepEqual(multiGameOptions.values, ['tiktok', 'web'])
    await status(await get(`${prefix}/events?${multiple}&game_id=not-allowed`), 400)
    await status(await get(`${prefix}/sessions/session-001/events?${multiple}`), 400)
    const selectedTimeline = await (await status(await get(
      `${prefix}/sessions/session-001/events?${query}&event_name=level_start&event_name=level_complete`), 200)).json()
    assert.deepEqual(selectedTimeline.items.map(event => event.sequence), [3, 4])
    const lastCombined = await listing('events', { ...allEventFilters, page: 'last', page_size: '5' })
    assert.deepEqual([lastCombined.page, lastCombined.has_more, lastCombined.items.map(event => event._id)],
      [3, false, allEvents.items.slice(10).map(event => event._id)])
    const smallRange = await listing('events', {
      game_id: 'demo-game', session_id: 'session-001',
      from: anchor.toISOString(), to: new Date(anchor.getTime() + 1000).toISOString(),
    })
    assert.deepEqual(smallRange.items.map(event => event.sequence), [1])
    assert.deepEqual(smallRange.items[0].properties, { startup_type: 'cold' })
    await status(await get(`${prefix}/sessions/session-001/events?${range}`), 400)
    await status(await get(`${prefix}/events?${query}&page_size=101`), 400)
    await status(await get(`${prefix}/events?game_id=demo-game&from=2026-01-01T00:00:00Z&to=2026-01-09T00:00:00Z`), 400)
  })
  await t.test('invalid and oversized batches do not partially write', async () => {
    const valid = { ...extra, event_id: 'must-not-write' }
    for (const event of [
      { ...extra, sequence: '4' }, { ...extra, elapsed_ms: null }, { ...extra, game_version: '' },
      { ...extra, timestamp: '2000-01-01' }, { ...extra, properties: [] },
      { ...extra, properties: { message: 'x'.repeat(17 * 1024) } },
    ]) {
      await status(await send({ ...batch, events: [valid, event] }), 400)
    }
    await status(await send({ ...batch, game_id: 'unconfigured-game' }), 400)
    await status(await send({ ...batch, environment: 'production' }), 400)
    await status(await send({ ...batch, events: Array(51).fill(valid) }), 400)
    await status(await send({ ...batch, events: [{ ...valid, properties: { x: 'a'.repeat(256 * 1024) } }] }), 413)
    await totals(11, 2, 3)
  })
  await t.test('database disconnect, retry after recovery, and service restart', async () => {
    await stop(db)
    await status(await get('/health/live'), 200)
    await status(await get('/health/ready'), 503)
    const recoveryBatch = { ...batch, events: [{ ...extra, event_id: 'retry-after-outage', sequence: 5 }] }
    await status(await send(recoveryBatch), 503)
    db = startDB()
    await eventually(async () => status(await get('/health/ready'), 200))
    await totals(11, 2, 3)
    await receipt(recoveryBatch, 1, 0)
    await receipt(recoveryBatch, 0, 1)
    await receipt(onlyExtra, 0, 1)
    await totals(12, 2, 3)
    for (let i = 0; i < 5; i++) await status(await signIn('wrong'), 401)
    const locked = await status(await signIn(), 429)
    assert.ok(Number(locked.headers.get('retry-after')) > 0)
    const beforeRestart = auth
    await stop(api)
    env.ANALYTICS_TTL_DAYS = '31'
    env.ANALYTICS_GAMES = 'demo-game'
    env.ANALYTICS_SESSION_TTL_SECONDS = '2'
    api = launch(process.env.M1_ANALYTICS, ['-config', path.relative(root, explicitConfig)], 'analytics')
    await eventually(async () => status(await get('/health/ready'), 200))
    await status(await get(authPath + '/status', beforeRestart), 401)
    auth = await openSession(2)
    await status(await get('/'), 200)
    await totals(12, 2, 3)
    const allGames = new URLSearchParams({ all_games: 'true', from, to })
    const combined = await (await status(await get(`${prefix}/summary?${allGames}`), 200)).json()
    assert.deepEqual([combined.event_count, combined.anonymous_user_count, combined.session_count], [12, 2, 3])
    await delay(2100)
    await status(await get(authPath + '/status'), 401)
    auth = await openSession(2)
    await status(await get(authPath + '/status'), 200)
  })
})
