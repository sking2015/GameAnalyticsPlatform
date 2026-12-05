import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

async function poll(check, failure) {
  for (let i = 0; i < 80; i++) {
    if (await check()) return
    await delay(150)
  }
  throw new Error(failure)
}

async function withBrowser({ base, credentials, run, port }, profile, check) {
  const browser = spawn(process.env.M1_BROWSER, [
    '--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--remote-debugging-port=${port}`, `--user-data-dir=${path.join(run, 'chrome-' + profile)}`, 'about:blank',
  ], { windowsHide: true, stdio: 'ignore' })
  let browserError
  browser.on('error', error => { browserError = error })
  let socket
  try {
    let target
    await poll(async () => {
      if (browserError) throw browserError
      const response = await fetch(`http://127.0.0.1:${port}/json/list`).catch(() => undefined)
      if (response?.ok) target = (await response.json()).find(tab => tab.type === 'page')
      return target
    }, 'Chrome DevTools endpoint did not start')
    socket = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true })
      socket.addEventListener('error', reject, { once: true })
    })
    let nextId = 0
    const pending = new Map()
    socket.addEventListener('message', event => {
      const { id, result, error } = JSON.parse(event.data)
      if (id && pending.has(id)) {
        const { resolve, reject } = pending.get(id)
        pending.delete(id)
        if (error) reject(new Error(error.message))
        else resolve(result)
      }
    })
    function rpc(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++nextId
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`Chrome DevTools timeout: ${method}`))
        }, 10_000)
        pending.set(id, {
          resolve: result => { clearTimeout(timer); resolve(result) },
          reject: error => { clearTimeout(timer); reject(error) },
        })
        socket.send(JSON.stringify({ id, method, params }))
      })
    }
    async function evaluate(expression) {
      const result = await rpc('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'browser evaluation failed')
      return result.result.value
    }
    await rpc('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1160, deviceScaleFactor: 1, mobile: false })
    await rpc('Page.navigate', { url: base })
    await poll(() => evaluate('location.pathname === "/login" && !!document.querySelector(".login-panel")'), 'login page did not render')
    await evaluate(`(() => {
      for (const [name, value] of Object.entries(${JSON.stringify(credentials)})) {
        const input = document.querySelector('.login-panel input[name="' + name + '"]');
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      document.querySelector(".login-panel button").click();
    })()`)
    await poll(() => evaluate('!!document.querySelector(".indicator.up") && !document.querySelector(".overview .is-loading")'), 'dashboard failed to load')
    await check({ evaluate, rpc })
  } finally {
    socket?.close()
    if (browser.pid && browser.exitCode === null && browser.signalCode === null) {
      const closed = once(browser, 'close')
      browser.kill()
      await closed
    }
  }
}

export async function captureRuntimeDiagnostics(options) {
  const { date, run } = options
  await withBrowser(options, 'runtime-diagnostics', async ({ evaluate, rpc }) => {
    await rpc('Emulation.setDeviceMetricsOverride', { width: 1700, height: 1180, deviceScaleFactor: 1, mobile: false })
    const click = (selector, label) => evaluate(`(() => {
      const button = Array.from(document.querySelectorAll(${JSON.stringify(selector)}))
        .find(node => node.textContent.trim() === ${JSON.stringify(label)})
      if (!button || button.disabled) return false
      button.click()
      return true
    })()`)
    const save = async (name, clip) => {
      const shot = await rpc('Page.captureScreenshot', { format: 'png', ...(clip ? { clip, captureBeyondViewport: true } : {}) })
      await writeFile(path.join(run, name + '.png'), Buffer.from(shot.data, 'base64'))
    }
    await poll(() => click('.dashboard-nav button', '运营分析'), 'analytics navigation was unavailable')
    await poll(() => click('.analytics-tabs button', '异常分析'), 'exception tab was unavailable')
    await poll(() => evaluate('!document.querySelector(".analytics-filters button[type=submit]").disabled && !!document.querySelector(".analytics-table:not(.exception-diagnostics)")'),
      'exception report was unavailable')
    await evaluate(`(() => {
      const form = document.querySelector('.analytics-filters')
      for (const field of form.querySelectorAll('input[type="date"]')) {
        field.value = ${JSON.stringify(date)}
        field.dispatchEvent(new Event('input', { bubbles: true }))
      }
      form.querySelector('select').value = ${JSON.stringify(options.game)}
      form.querySelector('select').dispatchEvent(new Event('change', { bubbles: true }))
      form.querySelector('button[type="submit"]').click()
    })()`)
    await poll(() => evaluate('document.querySelector("#diagnostic-assets")?.textContent.includes("textures/coin.png")'),
      'asset cards did not render')
    const panel = await evaluate(`(() => {
      const { x, y, width, height } = document.querySelector('#diagnostic-assets').getBoundingClientRect()
      return { x: x + scrollX, y: y + scrollY, width, height, scale: 1 }
    })()`)
    await save('runtime-diagnostics-groups', panel)
    await poll(() => evaluate('Boolean(document.querySelector("#diagnostic-js .diagnostic-stack code")?.textContent.includes("bundles/game.min.js:"))'),
      'JavaScript stack was not automatically opened')
    await evaluate(`Array.from(document.querySelectorAll('.analytics-table:not(.exception-diagnostics) tbody tr'))
      .find(row => row.cells[0]?.textContent.trim() === 'runtime_error' && row.cells[1]?.textContent === 'JS_ERROR')
      .querySelector('button').click()`)
    await poll(() => evaluate(`Array.from(document.querySelectorAll('#diagnostic-all .diagnostic-group h3')).some(heading =>
      heading.textContent.includes('Cannot read coin'))`), 'JS exception groups did not render')
    await evaluate(`(() => {
      const group = Array.from(document.querySelectorAll('#diagnostic-all .diagnostic-group'))
        .find(row => row.querySelector('h3').textContent.includes('Cannot read coin'))
      const button = group.querySelector('button[aria-expanded]')
      if (button.getAttribute('aria-expanded') === 'false') button.click()
    })()`)
    await poll(() => evaluate('Boolean(document.querySelector("#diagnostic-all .diagnostic-stack code")?.textContent.includes("bundles/game.min.js:104:22"))'),
      'fingerprint detail did not render the release stack')
    assert.equal(await evaluate('document.querySelector("#diagnostic-all .diagnostic-group:has(.diagnostic-stack) h3").textContent.includes("Cannot read coin")'), true)
    assert.equal(await evaluate('document.querySelector(".diagnostic-fields").textContent.includes("Battle")'), true)
    assert.equal(await evaluate('!window.__runtimeInjection && !document.querySelector(".diagnostic-fields img")'), true)
    await rpc('Page.bringToFront')
    await rpc('Browser.grantPermissions', { origin: options.base, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] })
    assert.equal(await click('.diagnostic-detail button', '复制诊断信息'), true)
    await poll(() => evaluate('document.querySelector(".diagnostic-detail").textContent.includes("诊断信息已复制")'), 'copy action did not complete')
    assert.equal(await evaluate('navigator.clipboard.readText().then(text => JSON.parse(text).stack_trace.includes("bundles/game.min.js:104:22"))'), true)
    await evaluate('document.querySelector(".diagnostic-group:has(.diagnostic-stack)").scrollIntoView({ block: "start" })')
    await save('runtime-diagnostics-detail')
    await evaluate('document.querySelector(".diagnostic-extra:has(.exception-samples)").open = true')
    assert.equal(await click('.exception-samples button', '原始属性'), true)
    await poll(() => evaluate('Array.from(document.querySelectorAll(".el-dialog")).some(dialog => dialog.textContent.includes("事件属性") && dialog.querySelector("pre")?.textContent.includes("stack_trace"))'),
      'existing raw-event dialog did not open')
    await evaluate('Array.from(document.querySelectorAll(".el-dialog")).find(dialog => dialog.textContent.includes("事件属性")).querySelector(".el-dialog__headerbtn").click()')
    assert.equal(await click('.exception-samples button', '会话时间线'), true)
    await poll(() => evaluate('document.querySelector(".events h2")?.textContent === "会话时间线" && document.querySelector(".events").textContent.includes("app_boot")'),
      'scoped session timeline did not render')
  })
}

export async function captureDashboard(options) {
  const { counts, range, run } = options
  await withBrowser(options, counts[0], async ({ evaluate, rpc }) => {
    await evaluate('window.__beforeReload = true')
    await rpc('Page.reload')
    await poll(() => evaluate('!window.__beforeReload && location.pathname === "/" && !!document.querySelector(".indicator.up") && !document.querySelector(".overview .is-loading")'), 'browser session did not survive reload')
    const cards = () => evaluate('[...document.querySelectorAll(".card strong")].map(node => Number(node.textContent))')
    const setRange = (from, to) => evaluate(`(() => {
      const dates = document.querySelectorAll('.date input[type="datetime-local"]');
      for (const [index, value] of ${JSON.stringify([from, to])}.entries()) {
        dates[index].value = value;
        dates[index].dispatchEvent(new Event("input", { bubbles: true }));
      }
      document.querySelector(".filters .form-action button").click();
    })()`)
    // The integration fixture uses Asia/Manila (UTC+8).
    const local = utc => new Date(Date.parse(utc) + 8 * 3600000).toISOString().slice(0, 19)
    if ((await cards())[0] !== counts[0]) {
      const roundedEnd = new Date(Math.ceil(Date.parse(range.get('to')) / 1000) * 1000).toISOString()
      await setRange(local(range.get('from')), local(roundedEnd))
      await poll(async () => (await cards())[0] === counts[0], 'expected dashboard counts were not rendered')
    }
    assert.deepEqual(await cards(), counts)
    assert.equal(await evaluate('document.querySelectorAll(".el-table__body tbody tr").length'), counts[0])
    assert.ok(await evaluate(`[...document.querySelectorAll('.el-table__header th')].some(cell => cell.textContent.trim() === '平台')
      && [...document.querySelectorAll('.el-table__body tbody tr')].every(row => row.cells[2].textContent.trim() === 'tiktok')`))
    const screenshot = await rpc('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
    await writeFile(path.join(run, `dashboard-${counts[0]}.png`), Buffer.from(screenshot.data, 'base64'))
    const option = (label, id) => `[...document.querySelectorAll('[role="option"]')].find(
      node => node.getClientRects().length
        && node.closest('[role="listbox"]')?.id === document.getElementById(${JSON.stringify(id)})?.getAttribute('aria-controls')
        && node.querySelector('.filter-option-label')?.textContent.trim() === ${JSON.stringify(label)})`
    async function click(expression) {
      const point = await evaluate(`(() => {
        const node = ${expression}
        node.scrollIntoView({ block: 'nearest' })
        const { x, y, width, height } = node.getBoundingClientRect()
        return { x: x + width / 2, y: y + height / 2 }
      })()`)
      await rpc('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point })
      await rpc('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point })
    }
    async function choose(id, label, checked) {
      const input = `document.getElementById(${JSON.stringify(id)})`
      if (!await evaluate(`${input}.getAttribute('aria-expanded') === 'true'`)) {
        await click(`${input}.closest('.el-select').querySelector('.el-select__wrapper')`)
      }
      const matching = option(label, id)
      await poll(() => evaluate(`!!(${matching})`), `dropdown option ${label} did not load`)
      if (checked !== undefined) {
        await evaluate(`(${matching}).click()`)
        await poll(() => evaluate(`(${matching})?.getAttribute('aria-selected') === '${checked}'`),
          `dropdown option ${label} did not update`)
      }
    }
    const closeDropdown = () => click('document.querySelector(".panel .panel-heading h2")')
    const apply = () => evaluate('document.querySelector(".filters .form-action button").click()')
    await evaluate('document.querySelector(".el-table__body tbody tr td:last-child button").click()')
    await poll(() => evaluate('!!document.querySelector(".el-dialog pre")'), 'property dialog failed to render')
    assert.match(await evaluate('document.querySelector(".el-dialog pre").textContent'), /^\{/)
    await evaluate('document.querySelector(".el-dialog__headerbtn").click()')
    await poll(() => evaluate('!document.querySelector(".el-overlay")?.getClientRects().length'), 'property dialog failed to close')
    await evaluate('document.querySelector(".el-table__body tbody tr td:nth-child(6) button").click()')
    await poll(() => evaluate('document.querySelector(".events h2").textContent === "会话时间线"'), 'session timeline failed to render')
    const sequence = await evaluate('[...document.querySelectorAll(".el-table__body tbody tr td:nth-child(8)")].map(node => Number(node.textContent))')
    assert.deepEqual(sequence, counts[0] === 10 ? [1, 2, 3] : [1, 2, 3, 4])
    await choose('event-anonymous_id', 'player-002')
    await closeDropdown()
    await choose('event-session_id', 'session-003')
    await closeDropdown()
    await choose('event-platform', 'tiktok', true)
    await closeDropdown()
    await choose('event-event_name', 'level_start', true)
    await choose('event-event_name', 'level_complete', true)
    await closeDropdown()
    await apply()
    await poll(async () => (await cards())[0] === 3, 'event multiselect failed to update the dashboard')
    assert.deepEqual(await cards(), [3, 2, 2])
    const names = await evaluate('[...document.querySelectorAll(".el-table__body tbody tr td:nth-child(4)")].map(node => node.textContent)')
    assert.deepEqual(names, ['level_start', 'level_complete', 'level_start'])
    await setRange(local(range.get('from')), local(new Date(Date.parse(range.get('from')) + 6000).toISOString()))
    await poll(async () => (await cards())[0] === 2, 'datetime selection failed to narrow the dashboard')
    assert.deepEqual(await cards(), [2, 1, 1])
    await choose('event-event_name', 'level_start', false)
    await choose('event-event_name', 'level_complete', false)
    await closeDropdown()
    await apply()
    await poll(async () => (await cards())[0] === 4, 'clearing the filter failed to restore all matching events')
    await evaluate('document.querySelector(".status button").click()')
    await poll(() => evaluate('location.pathname === "/login" && !!document.querySelector(".login-panel")'), 'logout did not return to login')
  })
}

async function openAnalytics(evaluate, date, game) {
  await evaluate('document.querySelector(".dashboard-nav button:nth-child(2)").click()')
  await poll(() => evaluate('!!document.querySelector(".analytics-table")'), 'analytics did not load')
  await evaluate(`(() => {
      for (const input of document.querySelectorAll('.analytics input[type="date"]')) {
        input.value = ${JSON.stringify(date)};
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      const game = document.querySelector('.analytics select');
      game.value = ${JSON.stringify(game)};
      game.dispatchEvent(new Event("change", { bubbles: true }));
      document.querySelector(".analytics-filters button").click();
  })()`)
  await poll(() => evaluate('!document.querySelector(".analytics [role=status]")'), 'analytics filters did not finish loading')
}

export async function captureAnalytics(options) {
  const { date, game, run } = options
  await withBrowser(options, 'm2', async ({ evaluate, rpc }) => {
    await openAnalytics(evaluate, date, game)
    const eventCount = () => evaluate(`(() => {
      const row = [...document.querySelectorAll('.analytics tbody tr')].find(row => row.cells[0]?.textContent === '事件数量');
      return Number(row?.cells[1].textContent.replaceAll(',', '') ?? 0);
    })()`)
    await poll(async () => (await eventCount()) > 0, 'random analytics data did not render')
    const unfiltered = await eventCount()
    for (const [index, value] of [[0, '1.0.0'], [1, 'tiktok']]) {
      await evaluate(`document.querySelectorAll('.analytics .el-select__caret')[${index}].click()`)
      const options = '[...document.querySelectorAll(\'[role="option"]\')].filter(node => node.getClientRects().length)'
      await poll(() => evaluate(`(${options}).some(node => node.textContent.trim() === '全部')
        && (${options}).some(node => node.textContent.trim() === ${JSON.stringify(value)})`), 'analytics dropdown did not show report-scoped options')
      await evaluate(`(${options}).find(node => node.textContent.trim() === ${JSON.stringify(value)}).click()`)
    }
    await evaluate('document.querySelector(".analytics-filters button").click()')
    await poll(async () => {
      const count = await eventCount()
      return count > 0 && count < unfiltered
    }, 'the version and platform selections did not narrow the report')
    assert.equal(await evaluate('document.querySelector(".analytics .error")?.textContent ?? ""'), '')
    const names = ['数据总览', '启动分析', '新用户转化漏斗', '关卡分析', '异常分析', '广告分析', '用户留存']
    const ids = ['overview', 'startup', 'funnel', 'levels', 'exceptions', 'ads', 'retention']
    for (let i = 0; i < names.length; i++) {
      await evaluate(`document.querySelectorAll(".analytics-tabs button")[${i}].click()`)
      await poll(() => evaluate(`document.querySelector(".analytics-tabs .active")?.textContent === ${JSON.stringify(names[i])}
        && !!document.querySelector(".analytics tbody tr:not(:has(.report-empty))")`), `${names[i]} did not render`)
      const screenshot = await rpc('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
      await writeFile(path.join(run, `m2-${ids[i]}.png`), Buffer.from(screenshot.data, 'base64'))
    }
    await evaluate('document.querySelectorAll(".analytics-tabs button")[4].click()')
    const sessionLink = `Array.from(document.querySelectorAll('.analytics-table button.link')).find(button => button.textContent.trim() === '会话')`
    await poll(() => evaluate(`!!(${sessionLink})`), 'anomaly trace did not render')
    await evaluate(`(${sessionLink}).click()`)
    await poll(() => evaluate('document.querySelector(".events h2").textContent === "会话时间线"'), 'analytics session trace did not open')
  })
}

export async function captureRevisit(options) {
  const { date, game, run } = options
  await withBrowser(options, 'revisit', async ({ evaluate, rpc }) => {
    await openAnalytics(evaluate, date, game)
    await evaluate(`[...document.querySelectorAll('.analytics-tabs button')].find(button => button.textContent === '复访分析').click()`)
    const titles = ['复访渠道统计', '每日复访趋势', '奖励业务统计', '复访异常诊断', '最近 30 条复访异常']
    await poll(() => evaluate(`JSON.stringify([...document.querySelectorAll('.analytics-table h2')].map(title => title.textContent))
      === ${JSON.stringify(JSON.stringify(titles))} && document.querySelector('.analytics-table tbody').textContent.includes('scan_qrcode')`), 'revisit report did not render')
    assert.match(await evaluate(`document.querySelector('.analytics-note').textContent`), /匿名安装 ID.+上报调用不代表平台确认.+平台奖励曝光次数不可观测/)
    const screenshot = await rpc('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
    await writeFile(path.join(run, 'revisit.png'), Buffer.from(screenshot.data, 'base64'))
    await evaluate(`document.querySelector('.analytics-table:last-child .link:nth-child(2)').click()`)
    await poll(() => evaluate(`document.querySelector('.events h2')?.textContent === '会话时间线'
      && document.querySelector('.events tbody')?.textContent.includes('revisit_reward_query')`), 'revisit session trace did not show its events')
  })
}
