import { parseArgs } from 'node:util'
import { fixture, sendBatch } from './fixture.mjs'

try {
  const { values } = parseArgs({
    options: {
      url: { type: 'string', default: 'http://127.0.0.1:8080' },
      game: { type: 'string', default: 'demo-game' },
      mode: { type: 'string', default: 'initial' },
      at: { type: 'string' },
    },
  })
  const anchor = values.at ? new Date(values.at) : new Date()
  if (!Number.isFinite(anchor.getTime())) throw new Error('--at must be a valid ISO 8601 date and time')
  const { extra, ...batch } = fixture(anchor, values.game)
  const batches = new Map([
    ['initial', [['initial', batch]]],
    ['repeat', [['repeat', batch]]],
    ['extra', [['extra', { ...batch, events: [extra] }]]],
    ['all', [['initial', batch], ['repeat', batch], ['extra', { ...batch, events: [extra] }]]],
  ]).get(values.mode)
  if (!batches) throw new Error('--mode must be initial, repeat, extra, or all')
  for (const [phase, payload] of batches) {
    const response = await sendBatch(values.url, payload, process.env.ANALYTICS_INGEST_TOKEN)
    const receipt = await response.json()
    if (!response.ok) throw new Error(`HTTP ${response.status} ${JSON.stringify(receipt)}`)
    if (receipt.accepted + receipt.duplicates !== payload.events.length) throw new Error('invalid write receipt')
    console.log(JSON.stringify({ phase, ...receipt }))
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
