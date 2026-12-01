import { parseArgs } from 'node:util'
import { generate, recentDate } from './m2-fixture.mjs'
import { sendBatch } from './fixture.mjs'

const { values } = parseArgs({ options: {
  mode: { type: 'string', default: 'fixed' },
  url: { type: 'string', default: 'http://127.0.0.1:8080' },
  game: { type: 'string', default: 'demo-game' },
  date: { type: 'string' },
  users: { type: 'string' },
  zone: { type: 'string', default: 'Asia/Manila' },
  version: { type: 'string' },
  device: { type: 'string' },
  online: { type: 'string', default: 'mixed' },
  platform: { type: 'string', default: 'tiktok' },
  seed: { type: 'string', default: '20261128' },
  delivery: { type: 'string', default: 'all' },
} })

try {
  if (!['fixed', 'random'].includes(values.mode)) throw new Error('--mode must be fixed or random')
  if (!['mixed', 'online', 'offline'].includes(values.online)) throw new Error('--online must be mixed, online, or offline')
  if (!['initial', 'late', 'all'].includes(values.delivery)) throw new Error('--delivery must be initial, late, or all')
  const users = Number(values.users ?? (values.mode === 'fixed' ? 10 : 500))
  const seed = Number(values.seed)
  if (!Number.isInteger(users) || users < 1 || users > 10000 || !Number.isSafeInteger(seed)) {
    throw new Error('provide 1–10000 users and an integer seed')
  }
  const date = values.date || (values.mode === 'fixed' ? '2026-11-28' : recentDate(values.zone, 10))
  const { initial, late } = generate({ ...values, date, users, seed })
  const selected = values.delivery === 'all' ? initial.concat(late) : values.delivery === 'initial' ? initial : late
  const eligible = selected.filter(event => Date.parse(event.timestamp) <= Date.now())
  let accepted = 0, duplicates = 0
  const start = performance.now()
  for (let i = 0; i < eligible.length; i += 50) {
    const events = eligible.slice(i, i + 50)
    const response = await sendBatch(values.url, { game_id: values.game, environment: 'test', events }, process.env.ANALYTICS_INGEST_TOKEN)
    const result = await response.json()
    if (!response.ok || result.accepted + result.duplicates !== events.length) {
      throw new Error(`batch ending at ${i + events.length}: HTTP ${response.status} ${JSON.stringify(result)}`)
    }
    accepted += result.accepted
    duplicates += result.duplicates
  }
  console.log(JSON.stringify({ mode: values.mode, date, game: values.game, users, accepted, duplicates,
    future_skipped: selected.length - eligible.length, elapsed_ms: Math.round(performance.now() - start) }))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
