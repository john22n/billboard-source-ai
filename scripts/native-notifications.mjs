import { execFileSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// Fixed local fixture endpoints: this harness must never target a deployment.
const origin = 'http://localhost:3100'
const debugging = 'http://localhost:9333'
const output = '.amp/in/orb-backup/native-notifications'

export function assessDelivery(events, samples, title) {
  return {
    requests: events.filter((e) => e.type === 'requested' && e.title === title)
      .length,
    nativeShowEvents: events.filter(
      (e) => e.type === 'show' && e.title === title,
    ).length,
    visibleBanner: samples.some((s) => s.observedTitles?.includes(title)),
  }
}

async function state() {
  const tabs = await (await fetch(`${debugging}/json/list`)).json()
  const tab = tabs.find(
    (t) => t.url === `${origin}/issues?leadSsePrototype=true`,
  )
  if (!tab) throw new Error('Missing local probe tab; run prepare first')
  const socket = new WebSocket(tab.webSocketDebuggerUrl)
  try {
    return await new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('CDP timed out')),
        10000,
      )
      const finish = (error, value) => {
        clearTimeout(timeout)
        if (error) reject(error)
        else resolve(value)
      }
      socket.onerror = () => finish(new Error('CDP connection failed'))
      socket.onopen = () =>
        socket.send(
          JSON.stringify({
            id: 1,
            method: 'Runtime.evaluate',
            params: {
              expression:
                '({at:Date.now(),started:window.probeStarted,permission:Notification.permission,visibility:document.visibilityState,events:window.nativeProbe})',
              returnByValue: true,
            },
          }),
        )
      socket.onmessage = (message) => {
        const reply = JSON.parse(message.data)
        if (reply.id !== 1) return
        if (reply.error || reply.result?.exceptionDetails)
          finish(new Error('Probe evaluation failed'))
        else finish(null, reply.result.result.value)
      }
    })
  } finally {
    socket.close()
  }
}

async function prepare() {
  // Load Playwright only for preparation; state/watch need only Node and macOS.
  const { chromium, expect } = await import('playwright/test')
  const browser = await chromium.connectOverCDP(debugging)
  try {
    const context = browser.contexts()[0]
    if (context.pages().some((p) => p.url().startsWith(origin))) {
      throw new Error(
        'Close previous local app tabs before preparing a new measurement',
      )
    }
    const encode = (value) =>
      Buffer.from(JSON.stringify(value)).toString('base64url')
    const body = `${encode({ alg: 'HS256' })}.${encode({ userId: 'e2e-creative-studio', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 7200 })}`
    const signature = createHmac(
      'sha256',
      'playwright-local-only-not-a-real-secret-2026',
    )
      .update(body)
      .digest('base64url')
    await context.addCookies([
      {
        name: 'auth_token',
        value: `${body}.${signature}`,
        url: origin,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ])
    // CDP grantPermissions is revoked on disconnect. Persist the permission in
    // the dedicated Chrome profile so the detached interval is a real test.
    const settings = await context.newPage()
    await settings.goto(
      `chrome://settings/content/siteDetails?site=${encodeURIComponent(origin)}`,
    )
    const permission = settings.getByRole('combobox', {
      name: 'Notifications',
      exact: true,
    })
    await permission.selectOption('allow')
    await expect(permission).toHaveValue('allow')
    await settings.close()
    await context.addInitScript(() => {
      window.nativeProbe = []
      window.probeStarted = Date.now()
      const log = (type, data = {}) =>
        window.nativeProbe.push({
          type,
          at: Date.now(),
          visibility: document.visibilityState,
          ...data,
        })
      const Source = window.EventSource
      window.EventSource = class extends Source {
        constructor(...args) {
          super(...args)
          log('stream-open')
          this.addEventListener('message', (event) => {
            const frame = JSON.parse(event.data)
            log('frame', {
              connectionId: frame.connectionId,
              sequence: frame.sequence,
              kind: frame.kind,
              ids: frame.notifications.map((n) => n.id),
            })
          })
          this.addEventListener('rotate', () => log('rotate'))
          this.addEventListener('error', () => log('stream-error'))
        }
      }
      const Native = window.Notification
      window.Notification = class extends Native {
        constructor(title, options) {
          super(title, options)
          log('requested', { title, icon: options?.icon })
          for (const event of ['show', 'click', 'error', 'close'])
            this.addEventListener(event, () => log(event, { title }))
        }
      }
      for (const event of ['freeze', 'resume', 'visibilitychange'])
        document.addEventListener(event, () => log(event))
      for (const event of ['focus', 'blur', 'pageshow', 'pagehide'])
        window.addEventListener(event, () => log(event))
    })
    const page = await context.newPage()
    await page.goto(`${origin}/issues?leadSsePrototype=true`)
    await expect
      .poll(
        () =>
          page.evaluate(() =>
            window.nativeProbe.some((e) => e.type === 'frame'),
          ),
        { timeout: 60000 },
      )
      .toBe(true)
    const blank = await context.newPage()
    await blank.goto('about:blank')
    await blank.bringToFront()
  } finally {
    // Disconnect; do not launch with Playwright's background-timer overrides.
    await browser.close()
  }
  const result = await state()
  if (result.permission !== 'granted' || result.visibility !== 'hidden')
    throw new Error(
      'Preflight failed: permission must be granted and app hidden',
    )
  await writeFile(`${output}/start.json`, JSON.stringify(result, null, 2))
  console.log(
    'Browser preflight passed. OS permissions and capture policy still require a visible control banner.',
  )
}

async function watch(title) {
  if (process.platform !== 'darwin')
    throw new Error('Native banner capture requires macOS')
  const samples = []
  for (let i = 0; i < 60; i++) {
    // Fail rather than silently treating missing Accessibility access as no banner.
    const text = execFileSync(
      'osascript',
      [
        '-l',
        'JavaScript',
        '-e',
        `const center = Application('System Events').processes.byName('NotificationCenter');
const titles = [];
for (const window of center.windows()) {
  for (const element of window.entireContents()) {
    if (element.role() === 'AXStaticText') {
      const value = element.value();
      if (typeof value === 'string' && value) titles.push(value);
    }
  }
}
JSON.stringify(titles);`,
      ],
      { encoding: 'utf8' },
    )
    const screenshot = `${output}/banner-${i}.png`
    execFileSync('screencapture', ['-x', screenshot])
    samples.push({
      at: Date.now(),
      requestedTitle: title,
      observedTitles: JSON.parse(text),
      screenshot,
    })
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  await writeFile(`${output}/samples.json`, JSON.stringify(samples, null, 2))
  console.log(
    'Samples saved. Inspect matching screenshots; keep Notification Center closed throughout.',
  )
}

async function main() {
  const [mode, title] = process.argv.slice(2)
  if (!['prepare', 'state', 'watch', 'report'].includes(mode)) {
    console.log(
      'Usage: node scripts/native-notifications.mjs prepare|state|watch <unique-title>|report <unique-title>\nSee docs/native-notification-validation.md for OS preflight and detached measurement.',
    )
    if (mode && mode !== '--help') process.exitCode = 1
    return
  }
  await mkdir(output, { recursive: true })
  if (mode === 'prepare') return prepare()
  if (mode === 'state') {
    const result = await state()
    await writeFile(`${output}/state.json`, JSON.stringify(result, null, 2))
    console.log(JSON.stringify(result, null, 2))
    return
  }
  if (!title || !/^AMP MAC TEST — [a-zA-Z0-9-]+$/.test(title))
    throw new Error(
      'Use a unique synthetic title: AMP MAC TEST — <letters-digits-hyphens>',
    )
  if (mode === 'watch') return watch(title)
  const snapshot = JSON.parse(await readFile(`${output}/state.json`, 'utf8'))
  const samples = JSON.parse(await readFile(`${output}/samples.json`, 'utf8'))
  console.log(
    JSON.stringify(assessDelivery(snapshot.events, samples, title), null, 2),
  )
  console.log(
    'This report is not a sustained-hidden or latency verdict. Verify the full lifecycle log and inspect the matching native capture.',
  )
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
