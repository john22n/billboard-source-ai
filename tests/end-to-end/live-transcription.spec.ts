import { SignJWT } from 'jose'
import { expect, test, type Page } from 'playwright/test'
import { billboardLeadSchema } from '../../lib/schemas'
import { baseUrl, jwtSecret, userId } from './environment'
import {
  greeting,
  market,
  correction,
  interruptedDialogue,
} from '../transcript-fixtures'

test('cell dialogue survives reload and hangup without changing confirmed intake or leaking into the next call', async ({
  page,
}) => {
  await submitLiveLead(page, 'complete')
})

test('a rep can submit while finalizing and take the next call immediately', async ({
  page,
}) => {
  await submitLiveLead(page, 'finalizing')
})

async function submitLiveLead(page: Page, status: 'complete' | 'finalizing') {
  const context = page.context()
  test.setTimeout(120_000)
  const token = await new SignJWT({ userId })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(jwtSecret))
  await context.addCookies([
    { name: 'auth_token', value: token, url: baseUrl, httpOnly: true },
  ])
  await context.route(
    (url) => /^https?:$/.test(url.protocol) && url.origin !== baseUrl,
    (route) => route.abort(),
  )
  await context.route('**/api/twilio-token', (route) =>
    route.fulfill({ status: 503 }),
  )
  await context.route('**/api/taskrouter/worker-status', (route) =>
    route.fulfill({ json: { status: 'available', success: true } }),
  )
  let active: string | null = 'WRone'
  await context.route('**/api/workers/available', (route) =>
    route.fulfill({
      json: {
        workers: [
          { id: 'WK-rep', name: 'Cory', status: active ? 'busy' : 'available' },
        ],
        currentCall: active && {
          taskSid: `WT${active}`,
          callSid: `CA${active}`,
          callerFrom: '+13035550123',
          status: 'answered',
          channel: 'cell',
          transcriptionSession: active,
        },
      },
    }),
  )
  const liveMarket = 'Dallas, Texas for three months. My name is Robin.'
  let revision = 1
  await context.route('**/api/call-transcription?*', async (route) => {
    const query = new URL(route.request().url()).searchParams
    const sessionId = query.get('sessionId')
    if (
      !(await context.cookies()).some((cookie) => cookie.name === 'auth_token')
    )
      return route.continue()
    if (sessionId !== 'WRone') return route.fulfill({ status: 503 })
    if (query.get('after') === String(revision))
      return route.fulfill({ status: 204 })
    const text = [greeting, revision >= 3 ? market : liveMarket, 'Yes.']
    if (revision >= 3) text.push(correction)
    return route.fulfill({
      json: {
        sessionId,
        revision,
        status:
          revision === 1
            ? 'active'
            : revision === 2
              ? 'finalizing'
              : 'complete',
        completedVersion: revision >= 3 ? 1 : null,
        orderingUncertain: revision === 4,
        captureGaps: [],
        turns: text.map((text, index) => ({
          text,
          id: String(index),
          speaker: index % 2 ? 'caller' : 'agent',
          timestamp: revision === 4 ? null : 1800000000000 + index * 1000,
          isFinal: true,
        })),
      },
    })
  })
  const extractions: string[] = []
  await context.route('**/api/extract-billboard-fields', (route) => {
    const { transcript } = route.request().postDataJSON()
    if (route.request().frame().page() === page) extractions.push(transcript)
    return route.fulfill({
      json: {
        ...Object.fromEntries(
          Object.keys(billboardLeadSchema.shape).map((key) => [key, null]),
        ),
        targetCity: 'Dallas',
        state: 'TX',
        name: 'Robin',
        notes: transcript.includes(correction) ? correction : null,
        confidence: { overall: 85, fieldsExtracted: 3, totalFields: 26 },
      },
    })
  })
  await context.route('**/api/billboard-pricing', (route) =>
    route.fulfill({
      json: {
        context: '4-Week Price Range: $2,500 - $9,500',
        pricing: {
          source: 'four_week',
          ranges: [{ label: '4-Week Range', text: '$2,500 - $9,500' }],
        },
        receipt: 'dallas',
      },
    }),
  )
  const other = await context.newPage()
  for (const tab of [page, other]) {
    await tab.addLocatorHandler(
      tab.getByRole('button', { name: 'Dismiss announcement' }),
      (button) => button.click(),
    )
    await tab.goto('/dashboard')
    await expect(
      tab
        .getByText('$2,500 - $9,500', { exact: true })
        .filter({ visible: true }),
    ).toBeVisible({ timeout: 20_000 })
  }
  await other.getByRole('button', { name: 'Toggle Sidebar' }).click()
  await other.getByRole('button', { name: 'Transcript', exact: true }).click()
  await expect(other.getByText(greeting)).toHaveCount(1)
  await expect(other.getByText('Yes.', { exact: true })).toBeVisible()
  await expect(other.getByText('Caller', { exact: true })).toHaveCount(1)
  await expect(other.getByText('Sales Rep', { exact: true })).toHaveCount(2)
  await test.info().attach('live-dialogue', {
    body: await other.screenshot({ animations: 'disabled' }),
    contentType: 'image/png',
  })
  await page.reload()
  const name = page.getByRole('textbox', { name: 'First name', exact: true })
  await expect(name).toHaveValue('Robin', { timeout: 15_000 })
  await name.fill('Robyn')
  active = null
  revision = 2
  await expect(
    page.getByRole('status').filter({ hasText: 'Finalizing transcript' }),
  ).toBeVisible()
  if (status === 'complete') {
    revision = 3
    await expect(
      page.getByRole('textbox', { name: 'Field details' }),
    ).toHaveValue(correction)
    await expect(name).toHaveValue('Robyn')
    const dialogue = other.getByRole('tabpanel', { name: 'Transcript' })
    await expect(dialogue.getByText(correction)).toHaveCount(1)
    const rendered = dialogue
      .getByText(/^(Sales Rep|Caller)$/)
      .or(dialogue.getByRole('paragraph'))
    await expect(rendered).toHaveText(interruptedDialogue.split(/\n|: /))
    const complete = other
      .getByRole('status')
      .filter({ hasText: 'Transcript complete' })
    await expect(complete).toHaveText('Transcript complete')
    await test.info().attach('normal', {
      body: await other.screenshot({ animations: 'disabled' }),
      contentType: 'image/png',
    })
    await test.info().attach('live-pricing', {
      body: await page.screenshot({ animations: 'disabled' }),
      contentType: 'image/png',
    })
    revision = 4
    await page.waitForRequest((request) =>
      request.url().includes('/api/call-transcription?sessionId=WRone&after=4'),
    )
    await expect(complete).toHaveText(
      'Transcript complete · Speaker order is approximate',
    )
    await expect(dialogue).not.toContainText('Speaker order is approximate')
    await expect(dialogue).not.toContainText(/\d+:\d+:\d+/)
    await expect(dialogue.getByText(correction)).toHaveCount(1)
    await test.info().attach('uncertain', {
      body: await other.screenshot({ animations: 'disabled' }),
      contentType: 'image/png',
    })
    expect(
      extractions.filter((text) => text.includes(correction)),
    ).toHaveLength(1)
    expect(extractions[0]).toBe(
      `Sales Rep: ${greeting}\nCaller: ${liveMarket}\nSales Rep: Yes.`,
    )
  }
  await page.route('**/api/nutshell/create-lead', (route) =>
    route.fulfill({
      json: { success: true, leadId: 42, transcriptDelivery: 'pending' },
    }),
  )
  const submission = page.waitForRequest('**/api/nutshell/create-lead')
  await page.getByRole('button', { name: 'Nutshell', exact: true }).click()
  expect((await submission).postDataJSON()).toMatchObject({
    transcriptionSessionId: 'WRone',
    transcript: '',
    name: 'Robyn',
    ...(status === 'complete' ? { notes: correction } : {}),
  })
  await expect(name).toHaveValue('')
  await expect(
    page.getByRole('button', { name: /^(Copy|Retry|Check) transcript/i }),
  ).toHaveCount(0)
  active = 'WRtwo'
  revision = 5
  await expect(
    page.getByRole('status').filter({ hasText: /Transcript unavailable/ }),
  ).toBeVisible({
    timeout: 10_000,
  })
  await expect(name).toHaveValue('')
  await expect(page.getByText('$2,500 - $9,500')).toHaveCount(0)
  await name.fill('Manual')
  await expect(name).toHaveValue('Manual')
  await expect(other.getByText(greeting)).toHaveCount(0)
  await other.getByRole('button', { name: 'Toggle Sidebar' }).click()
  await other
    .getByRole('button', { name: /creative-studio@example.test/ })
    .click()
  await other.getByRole('menuitem').filter({ hasText: 'Log out' }).click()
  await expect(other).toHaveURL(/\/login/)
  await expect(name).toHaveValue('', { timeout: 10_000 })
  await other.close()
}
