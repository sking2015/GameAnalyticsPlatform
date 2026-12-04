const sessions = [
  ['player-001', 'session-001', ['app_boot', 'game_ready', 'level_start', 'level_complete']],
  ['player-002', 'session-002', ['app_boot', 'game_ready', 'level_start']],
  ['player-001', 'session-003', ['app_boot', 'game_ready', 'ad_opportunity']],
]

export function fixture(anchor = new Date(), game = 'demo-game') {
  const events = sessions.flatMap(([user, session, names], sessionIndex) =>
    names.map((name, index) => ({
      event_id: `m1-${sessionIndex + 1}-${index + 1}`,
      schema_version: 1,
      event_name: name,
      anonymous_id: user,
      session_id: session,
      sequence: index + 1,
      timestamp: new Date(anchor.getTime() + (sessionIndex * 10 + index) * 1000).toISOString(),
      elapsed_ms: index * 1000,
      game_version: '1.0.0',
      platform: 'tiktok',
      properties: name === 'app_boot' ? { startup_type: 'cold' } :
        name.startsWith('level_') ? { level: 1 } : name === 'ad_opportunity' ? { placement: 'level_reward' } : {},
    })),
  )
  const extra = {
    ...events.at(-1),
    event_id: 'm1-extra',
    event_name: 'ad_button_click',
    sequence: 4,
    timestamp: new Date(anchor.getTime() + 23_000).toISOString(),
    elapsed_ms: 3000,
  }
  // Submit out of order so the timeline must sort by sequence rather than insertion order.
  return { game_id: game, environment: 'test', events: [events[2], events[0], events[3], events[1], ...events.slice(4)], extra }
}

export async function sendBatch(baseURL, batch, token = '', headers = {}) {
  return fetch(new URL('/api/v1/events/batch', baseURL), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(batch),
    signal: AbortSignal.timeout(15_000),
  })
}
