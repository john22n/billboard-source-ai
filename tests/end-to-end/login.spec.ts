import { expect, test } from 'playwright/test'
import { hash } from 'bcrypt'
import { jwtVerify } from 'jose'
import { Pool } from 'pg'
import { databaseUrl, jwtSecret } from './environment'

for (const path of ['/', '/login']) {
  test(`login remains usable when the decorative scene fails on ${path}`, async ({
    page,
  }) => {
    await page.clock.setFixedTime(new Date('2026-12-30T07:00:00Z'))
    await page.route('https://prod.spline.design/**', (route) => route.abort())
    // Spline rethrows asynchronous load failures during render. Wait for React
    // to handle that failure before checking that the form survived it.
    const sceneError = page.waitForEvent('console', {
      predicate: (message) =>
        message.type() === 'error' &&
        message.text().includes('The above error occurred') &&
        message.text().includes('Failed to fetch'),
    })
    await page.goto(path)
    await sceneError
    await expect(
      page.getByRole('heading', { name: 'Login to your account' }),
    ).toBeVisible()
    await page
      .getByLabel('Email', { exact: true })
      .fill('scene-test@example.com')
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    await expect(page.getByLabel('Password', { exact: true })).toBeVisible()
    await expect(
      page.getByRole('button', { name: 'Login', exact: true }),
    ).toBeEnabled()
  })

  test(`launch announcement appears on a fresh visit to ${path}`, async ({
    page,
  }) => {
    await page.clock.setFixedTime(new Date('2026-10-20T18:00:00Z'))
    await page.goto(path)
    const announcement = page.getByRole('complementary', {
      name: 'GeoPoePoe3 launch announcement',
    })
    await expect(announcement).toBeVisible()
    await expect(announcement).toContainText('October 20th')
    await page.getByRole('button', { name: 'Dismiss announcement' }).click()
    await expect(announcement).toHaveCount(0)
  })
}

test('login validates email and lets users return from the password step', async ({
  page,
}) => {
  await page.goto('/login')

  await expect(
    page.getByRole('heading', { name: 'Login to your account' }),
  ).toBeVisible()

  const email = page.getByRole('textbox', { name: 'Email', exact: true })
  const continueButton = page.getByRole('button', { name: 'Continue' })
  const password = page.getByLabel('Password', { exact: true })

  await expect(email).toBeVisible()
  await expect(password).toHaveCount(0)
  await continueButton.click()
  expect(
    await email.evaluate(
      (input: HTMLInputElement) => input.validity.valueMissing,
    ),
  ).toBe(true)
  await expect(password).toHaveCount(0)

  await email.fill('not-an-email')
  await continueButton.click()
  expect(
    await email.evaluate(
      (input: HTMLInputElement) => input.validity.typeMismatch,
    ),
  ).toBe(true)
  await expect(password).toHaveCount(0)

  await email.fill('login-test@example.com')
  await continueButton.click()

  await expect(
    page.getByText('login-test@example.com', { exact: true }),
  ).toBeVisible()
  await expect(password).toBeVisible()
  await expect(password).toHaveAttribute('type', 'password')
  await expect(
    page.getByRole('button', { name: 'Login', exact: true }),
  ).toBeEnabled()
  await password.fill('temporary-test-password')

  await page.getByRole('button', { name: 'Change', exact: true }).click()
  await expect(email).toHaveValue('login-test@example.com')
  await expect(password).toHaveCount(0)

  await continueButton.click()
  await expect(password).toHaveValue('')
  await expect(page).toHaveURL(/\/login$/)
})

test('password login recovers after database failure, survives reload, and ends on logout', async ({
  page,
  context,
}) => {
  test.setTimeout(120_000)
  const email = 'e2e-login@billboardsource.com'
  const password = 'local-only-login-password'
  const pool = new Pool({ connectionString: databaseUrl })
  try {
    await pool.query(
      'INSERT INTO "User" (id, email, password, role) VALUES ($1, $2, $3, $4)',
      ['e2e-password-login', email, await hash(password, 10), 'user'],
    )
    // Password authentication is real; automatic passkey enrollment is separate.
    await page.route('**/api/passkey/register-options', (route) =>
      route.fulfill({ status: 403, json: { error: 'Not part of this test' } }),
    )
    await page.goto('/dashboard')
    await expect(page).toHaveURL(/\/login$/)
    await page.getByLabel('Email', { exact: true }).fill(email)
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    await page
      .getByLabel('Password', { exact: true })
      .fill('wrong-local-password')
    await page.getByRole('button', { name: 'Login', exact: true }).click()
    await expect(
      page.getByText('Invalid email or password', { exact: true }),
    ).toBeVisible()
    expect(
      (await context.cookies()).find((cookie) => cookie.name === 'auth_token'),
    ).toBeUndefined()

    // Break only this disposable database, through the same rate-limit SQL
    // reached before password verification. Never fake the login response.
    await pool.query(
      'ALTER TABLE rate_limit_buckets RENAME TO unavailable_rate_limit_buckets',
    )
    try {
      await page.getByLabel('Password', { exact: true }).fill(password)
      await page.getByRole('button', { name: 'Login', exact: true }).click()
      await expect(
        page.getByText('An error occured while signing in', { exact: true }),
      ).toBeVisible()
      expect(
        (await context.cookies()).find(
          (cookie) => cookie.name === 'auth_token',
        ),
      ).toBeUndefined()
    } finally {
      await pool.query(
        'ALTER TABLE unavailable_rate_limit_buckets RENAME TO rate_limit_buckets',
      )
    }

    await page.getByRole('button', { name: 'Login', exact: true }).click()
    // The first authenticated request compiles the dashboard on the dev server.
    await expect(page).toHaveURL(/\/dashboard$/, { timeout: 60_000 })
    await expect(
      page.getByRole('tablist', { name: 'Form views' }),
    ).toBeVisible()
    const cookie = (await context.cookies()).find(
      (cookie) => cookie.name === 'auth_token',
    )
    expect(cookie).toMatchObject({
      httpOnly: true,
      sameSite: 'Lax',
      path: '/',
      expires: -1,
    })
    const { payload } = await jwtVerify(
      cookie!.value,
      new TextEncoder().encode(jwtSecret),
    )
    expect(payload).toMatchObject({
      userId: 'e2e-password-login',
      email,
      role: 'user',
    })
    expect(payload.exp! - payload.iat!).toBe(10 * 60 * 60)

    await page.reload()
    await expect(page).toHaveURL(/\/dashboard$/)
    await expect(
      page.getByRole('tablist', { name: 'Form views' }),
    ).toBeVisible()

    // A verified login must not become Unauthorized when its account lookup
    // fails. Break only the disposable database, then reuse the same cookie.
    await pool.query(
      'ALTER TABLE "User" RENAME COLUMN email TO unavailable_email',
    )
    try {
      expect(
        (await page.request.get('/api/taskrouter/worker-status')).status(),
      ).toBe(503)
      expect(
        (
          await page.request.post('/api/taskrouter/worker-status', {
            data: { status: 'offline' },
          })
        ).status(),
      ).toBe(503)
      await page.reload()
      await expect(page).toHaveURL(/\/dashboard$/)
      await expect(
        page.getByRole('heading', { name: 'Something went wrong' }),
      ).toBeVisible()
    } finally {
      await pool.query(
        'ALTER TABLE "User" RENAME COLUMN unavailable_email TO email',
      )
    }
    await page.reload()
    await expect(
      page.getByRole('tablist', { name: 'Form views' }),
    ).toBeVisible()
    expect(
      (await context.cookies()).find((entry) => entry.name === 'auth_token')
        ?.value,
    ).toBe(cookie!.value)
    expect(
      (await page.request.get('/api/taskrouter/worker-status')).status(),
    ).toBe(200)
    expect((await page.request.post('/api/auth/logout')).status()).toBe(200)
    expect(
      (await context.cookies()).find((cookie) => cookie.name === 'auth_token'),
    ).toBeUndefined()
    await page.goto('/dashboard')
    await expect(page).toHaveURL(/\/login$/)
  } finally {
    try {
      await pool.query('DELETE FROM "User" WHERE id = $1', [
        'e2e-password-login',
      ])
    } finally {
      await pool.end()
    }
  }
})
