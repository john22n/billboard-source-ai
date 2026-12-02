import { describe, expect, it } from 'vitest'
import {
  ConfigError,
  createPublicConfig,
  createServerConfig,
  redactConfigValue,
} from './config-core'

describe('server config', () => {
  it('requires explicit discovery enablement and all processing prerequisites', () => {
    const env = {
      NUTSHELL_NOTIFICATIONS_ENABLED: 'true',
      LEAD_NOTIFICATIONS_LAUNCH_CUTOFF: '2026-11-09T00:00:00Z',
      NUTSHELL_API_KEY: 'test',
      LEAD_NOTIFICATIONS_RECIPIENT_ALLOWLIST: 'rep@example.test',
    }
    expect(createServerConfig(env).leadNotifications.discoveryEnabled).toBe(
      false,
    )
    expect(
      createServerConfig({
        ...env,
        LEAD_NOTIFICATIONS_DISCOVERY_ENABLED: 'true',
      }).leadNotifications.discoveryEnabled,
    ).toBe(true)
    expect(
      createServerConfig({ LEAD_NOTIFICATIONS_DISCOVERY_ENABLED: 'true' })
        .leadNotifications.discoveryEnabled,
    ).toBe(false)
  })

  it('limits SSE to explicitly enabled preview recipients or isolated local fixtures', () => {
    const env = {
      VERCEL_ENV: 'preview',
      NUTSHELL_NOTIFICATIONS_ENABLED: 'true',
      LEAD_NOTIFICATIONS_SSE_ENABLED: 'true',
      LEAD_NOTIFICATIONS_RECIPIENT_ALLOWLIST: ' Sky@BillboardSource.com ',
    }
    const eligible = (
      overrides = {},
      email = 'sky@billboardsource.com',
      local = false,
    ) =>
      createServerConfig({ ...env, ...overrides }).leadNotifications.canStream(
        email,
        local,
      )
    expect(eligible()).toBe(true)
    expect(eligible({}, 'other@example.test')).toBe(false)
    expect(
      eligible(
        { LEAD_NOTIFICATIONS_RECIPIENT_ALLOWLIST: '*' },
        'other@example.test',
      ),
    ).toBe(true)
    expect(
      eligible({ LEAD_NOTIFICATIONS_RECIPIENT_ALLOWLIST: '*' }, '   '),
    ).toBe(false)
    expect(
      eligible(
        {
          VERCEL_ENV: 'production',
          LEAD_NOTIFICATIONS_RECIPIENT_ALLOWLIST: '*',
        },
        'other@example.test',
      ),
    ).toBe(false)
    for (const overrides of [
      {
        VERCEL_ENV: 'production',
        NODE_ENV: 'development',
        PLAYWRIGHT_TEST: '1',
      },
      { VERCEL_ENV: undefined },
      { LEAD_NOTIFICATIONS_SSE_ENABLED: undefined },
      { LEAD_NOTIFICATIONS_RECIPIENT_ALLOWLIST: '' },
      { NUTSHELL_NOTIFICATIONS_ENABLED: 'false' },
    ])
      expect(eligible(overrides)).toBe(false)
    const fixture = {
      VERCEL_ENV: '',
      VERCEL: '',
      NODE_ENV: 'development',
      PLAYWRIGHT_TEST: '1',
      LEAD_NOTIFICATIONS_SSE_ENABLED: '',
    }
    expect(eligible(fixture)).toBe(false)
    expect(eligible(fixture, 'sky@billboardsource.com', true)).toBe(true)
    expect(
      eligible(
        { ...fixture, VERCEL_ENV: 'production' },
        'sky@billboardsource.com',
        true,
      ),
    ).toBe(false)
    expect(
      eligible({ ...fixture, VERCEL: '1' }, 'sky@billboardsource.com', true),
    ).toBe(false)
  })

  it('keeps notification processing off without explicit enablement and an absolute cutoff', () => {
    expect(createServerConfig({}).leadNotifications.enabled).toBe(false)
    expect(
      createServerConfig({ NUTSHELL_NOTIFICATIONS_ENABLED: 'true' })
        .leadNotifications.enabled,
    ).toBe(false)
    expect(
      createServerConfig({ NUTSHELL_NOTIFICATIONS_ENABLED: 'true' })
        .leadNotifications.inboxEnabled,
    ).toBe(true)
    const config = createServerConfig({
      NUTSHELL_NOTIFICATIONS_ENABLED: 'true',
      LEAD_NOTIFICATIONS_LAUNCH_CUTOFF: '2026-11-09T00:00:00Z',
      NUTSHELL_API_KEY: 'test',
      LEAD_NOTIFICATIONS_RECIPIENT_ALLOWLIST: ' Rep@Example.test ',
    }).leadNotifications
    expect(config.enabled).toBe(true)
    expect(config.allowsRecipient('rep@example.test')).toBe(true)
    expect(config.allowsRecipient('other@example.test')).toBe(false)
    expect(config.integrationEmail).toBe('sky@billboardsource.com')
    expect(config.recipientAllowlist).toEqual(['rep@example.test'])

    const wildcard = createServerConfig({
      NUTSHELL_NOTIFICATIONS_ENABLED: 'true',
      LEAD_NOTIFICATIONS_LAUNCH_CUTOFF: '2026-11-09T00:00:00Z',
      NUTSHELL_API_KEY: 'test',
      LEAD_NOTIFICATIONS_RECIPIENT_ALLOWLIST: '*',
    }).leadNotifications
    expect(wildcard.enabled).toBe(true)
    expect(wildcard.allowsRecipient('anyone@billboardsource.com')).toBe(true)
    expect(wildcard.allowsRecipient('')).toBe(false)
  })

  const cloudSqlEnv = {
    VERCEL: '1',
    VERCEL_ENV: 'preview',
    VERCEL_TARGET_ENV: 'staging',
    DATABASE_DRIVER: 'cloudsql',
    CLOUD_SQL_INSTANCE_CONNECTION_NAME: 'project:us-central1:database',
    CLOUD_SQL_DATABASE: 'billboard_dev',
    CLOUD_SQL_USER: 'app@project.iam',
    CLOUD_SQL_VERCEL_OWNER_ID: 'team_dev',
    CLOUD_SQL_VERCEL_PROJECT_ID: 'prj_dev',
    CLOUD_SQL_VERCEL_ENVIRONMENT_ID: 'env_dev',
    GCP_PROJECT_NUMBER: '123456789012',
    GCP_WORKLOAD_IDENTITY_POOL_ID: 'test-pool',
    GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: 'test-provider',
    GCP_SERVICE_ACCOUNT_EMAIL: 'app@project.iam.gserviceaccount.com',
  }

  it('requires an explicit driver and preserves existing deployment defaults', () => {
    for (const env of [
      { VERCEL: '1', VERCEL_ENV: 'production' },
      { VERCEL: '1', VERCEL_ENV: 'preview' },
      { ...cloudSqlEnv, DATABASE_DRIVER: undefined, VERCEL_ENV: 'production' },
    ]) {
      const config = createServerConfig(env)
      expect(Reflect.get(config.database, 'driver')).toBe('neon')
      expect(config.database.cloudSql).toBeNull()
    }
    expect(Reflect.get(createServerConfig({}).database, 'driver')).toBe(
      'postgres',
    )
  })

  it('selects the isolated staging IAM login without a database password', () => {
    const config = createServerConfig(cloudSqlEnv)
    expect(Reflect.get(config.database, 'driver')).toBe('cloudsql')
    expect(config.database.cloudSql).toEqual({
      instanceConnectionName: 'project:us-central1:database',
      database: 'billboard_dev',
      user: 'app@project.iam',
      federation: {
        audience:
          '//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/test-pool/providers/test-provider',
        serviceAccountEmail: 'app@project.iam.gserviceaccount.com',
        ownerId: 'team_dev',
        projectId: 'prj_dev',
        environment: 'staging',
        environmentId: 'env_dev',
      },
    })
  })

  it('selects the preview IAM login without requiring a custom environment ID', () => {
    const config = createServerConfig({
      ...cloudSqlEnv,
      VERCEL_TARGET_ENV: 'preview',
      CLOUD_SQL_VERCEL_ENVIRONMENT_ID: undefined,
    })
    expect(config.database.cloudSql?.federation).toMatchObject({
      environment: 'preview',
      environmentId: null,
      ownerId: 'team_dev',
      projectId: 'prj_dev',
    })
  })

  it('selects production Cloud SQL only with consistent explicit deployment configuration', () => {
    const productionEnv = {
      ...cloudSqlEnv,
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
      CLOUD_SQL_VERCEL_ENVIRONMENT_ID: undefined,
      CLOUD_SQL_DATABASE: 'billboard_prod',
      CLOUD_SQL_USER: 'runtime-prod@project.iam',
      GCP_SERVICE_ACCOUNT_EMAIL: 'runtime-prod@project.iam.gserviceaccount.com',
    }
    expect(createServerConfig(productionEnv).database.cloudSql).toMatchObject({
      database: 'billboard_prod',
      user: 'runtime-prod@project.iam',
      federation: { environment: 'production', environmentId: null },
    })
    expect(
      createServerConfig({ ...productionEnv, DATABASE_DRIVER: undefined })
        .database.driver,
    ).toBe('neon')
    for (const override of [
      { VERCEL_ENV: 'preview' },
      { VERCEL_ENV: undefined },
      { VERCEL_TARGET_ENV: 'staging' },
      { VERCEL_TARGET_ENV: 'preview' },
      { VERCEL_TARGET_ENV: undefined },
      { CLOUD_SQL_VERCEL_ENVIRONMENT_ID: 'env_dev' },
      { CLOUD_SQL_USER: 'migration@project.iam' },
    ]) {
      expect(
        () =>
          createServerConfig({ ...productionEnv, ...override }).database
            .cloudSql,
      ).toThrow(ConfigError)
    }
  })

  it('fails closed for invalid drivers and direct production postgres', () => {
    for (const env of [
      { DATABASE_DRIVER: 'typo' },
      { VERCEL: '1', VERCEL_ENV: 'production', DATABASE_DRIVER: 'postgres' },
    ]) {
      expect(() =>
        Reflect.get(createServerConfig(env).database, 'driver'),
      ).toThrow(ConfigError)
    }
  })

  it('rejects Cloud SQL outside preview and staging or with incomplete identity', () => {
    for (const override of [
      { VERCEL: undefined },
      { VERCEL_TARGET_ENV: undefined },
      { VERCEL_TARGET_ENV: 'development' },
      { VERCEL_TARGET_ENV: 'dev' },
      { CLOUD_SQL_DATABASE: undefined },
      { CLOUD_SQL_INSTANCE_CONNECTION_NAME: undefined },
      { CLOUD_SQL_VERCEL_ENVIRONMENT_ID: undefined },
      { CLOUD_SQL_VERCEL_OWNER_ID: undefined },
      { CLOUD_SQL_VERCEL_PROJECT_ID: undefined },
      { GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: undefined },
      { CLOUD_SQL_USER: 'migration-owner' },
    ]) {
      expect(
        () =>
          createServerConfig({ ...cloudSqlEnv, ...override }).database.cloudSql,
      ).toThrow(ConfigError)
    }
  })

  it('requires a sufficiently long JWT secret without falling back', () => {
    const config = createServerConfig({})

    expect(() => config.auth.jwtSecret).toThrow(ConfigError)
    expect(() => config.auth.jwtSecret).toThrow('JWT_SECRET')
  })

  it('does not include secret values in invalid config errors', () => {
    const secret = 'short-secret-value'
    const config = createServerConfig({ JWT_SECRET: secret })

    expect(() => config.auth.jwtSecret).toThrow(ConfigError)

    try {
      void config.auth.jwtSecret
    } catch (error) {
      expect(String(error)).not.toContain(secret)
      expect(String(error)).toContain('serverConfig.auth.jwtSecret')
    }
  })

  it('exposes provider-specific service credentials', () => {
    const config = createServerConfig({
      OPENAI_API_KEY: 'openai-key',
      OPENAI_ADMIN_KEY: 'openai-admin-key',
      TWILIO_ACCOUNT_SID: 'account-sid',
      TWILIO_AUTH_TOKEN: 'auth-token',
      TWILIO_API_KEY_SID: 'api-key-sid',
      TWILIO_API_KEY_SECRET: 'api-key-secret',
      TASKROUTER_WORKSPACE_SID: 'workspace-sid',
      TASKROUTER_WORKFLOW_SID: 'workflow-sid',
      TASKROUTER_ACTIVITY_AVAILABLE_SID: 'available-sid',
      TASKROUTER_ACTIVITY_OFFLINE_SID: 'offline-sid',
      CRON_SECRET: 'cron-secret',
      DIALOGS_API_KEY: 'dialogs-key',
      RESEND_API_KEY: 'resend-key',
      VOICEMAIL_NOTIFICATION_EMAIL: 'voicemail@example.com',
      NUTSHELL_API_KEY: 'nutshell-key',
      VERCEL_API_TOKEN: 'vercel-token',
      VERCEL_PROJECT_ID: 'project-id',
      VERCEL_DEPLOYMENT_ID: 'deployment-id',
      VERCEL_TEAM_ID: 'team-id',
      SLACK_USER_TOKEN: 'slack-user-token',
      SLACK_AMP_CHANNEL_ID: 'CAMP123',
      SLACK_AMP_USER_ID: 'UAMP123',
    })

    expect(config.openai.requireApiKey()).toBe('openai-key')
    expect(config.openai.requireAdminKey()).toBe('openai-admin-key')
    expect(config.twilio.requireAccountCredentials()).toEqual({
      accountSid: 'account-sid',
      authToken: 'auth-token',
    })
    expect(config.twilio.requireVoiceCredentials()).toEqual({
      accountSid: 'account-sid',
      apiKeySid: 'api-key-sid',
      apiKeySecret: 'api-key-secret',
    })
    expect(config.taskRouter.requireWorkspaceSid()).toBe('workspace-sid')
    expect(config.taskRouter.requireWorkflowSid()).toBe('workflow-sid')
    expect(
      config.taskRouter.requireActivitySids(['available', 'offline'] as const),
    ).toEqual({ available: 'available-sid', offline: 'offline-sid' })
    expect(config.cron.requireSecret()).toBe('cron-secret')
    expect(config.marketData.requireApiKey()).toBe('dialogs-key')
    expect(config.email.requireResendApiKey()).toBe('resend-key')
    expect(config.voicemail.requireNotificationEmail()).toBe(
      'voicemail@example.com',
    )
    expect(config.nutshell.requireApiKey()).toBe('nutshell-key')
    expect(config.vercel.requireRuntimeLogCredentials()).toEqual({
      apiToken: 'vercel-token',
      projectId: 'project-id',
      deploymentId: 'deployment-id',
      teamId: 'team-id',
    })
    expect(config.slack.requireIssueReportingCredentials()).toEqual({
      userToken: 'slack-user-token',
      ampChannelId: 'CAMP123',
      ampUserId: 'UAMP123',
    })
  })

  it('requires the Vercel team ID but treats the deployment ID as optional', () => {
    const base = {
      NODE_ENV: 'production',
      VERCEL_API_TOKEN: 'vercel-token',
      VERCEL_PROJECT_ID: 'project-id',
    }
    const missingTeam = createServerConfig(base)
    expect(() => missingTeam.vercel.requireRuntimeLogCredentials()).toThrow(
      'VERCEL_TEAM_ID',
    )

    const projectWide = createServerConfig({ ...base, VERCEL_TEAM_ID: 'team' })
    expect(projectWide.vercel.requireRuntimeLogCredentials()).toEqual({
      apiToken: 'vercel-token',
      projectId: 'project-id',
      teamId: 'team',
      deploymentId: null,
    })
  })

  it('requires passkey config in every environment', () => {
    const missing = createServerConfig({ NODE_ENV: 'development' })
    expect(() => missing.passkey.rpId).toThrow('PASSKEY_RP_ID')
    expect(() => missing.passkey.origin).toThrow('PASSKEY_ORIGIN')

    const configured = createServerConfig({
      NODE_ENV: 'development',
      PASSKEY_RP_ID: 'localhost',
      PASSKEY_ORIGIN: 'http://localhost:3000',
    })
    expect(configured.passkey.rpId).toBe('localhost')
    expect(configured.passkey.origin).toBe('http://localhost:3000')
  })

  it('normalizes app URLs and applies the Vercel bypass token at one seam', () => {
    const config = createServerConfig({
      NEXT_PUBLIC_APP_URL: 'https://example.com/',
      VERCEL_BYPASS_TOKEN: 'bypass-secret',
    })

    expect(config.app.baseUrlFromRequest('https://preview.example/api')).toBe(
      'https://example.com',
    )

    const url = config.app.addVercelBypassToken(
      new URL('https://example.com/api/callback'),
    )
    expect(url.searchParams.get('x-vercel-protection-bypass')).toBe(
      'bypass-secret',
    )
  })
})

describe('public config', () => {
  it('requires explicit opt-in for server-side call assessments', () => {
    for (const value of [undefined, '', 'false', '1', 'TRUE']) {
      expect(
        createServerConfig({ CALL_ASSESSMENTS_ENABLED: value }),
      ).toHaveProperty('callAssessments.enabled', false)
    }
    expect(
      createServerConfig({ CALL_ASSESSMENTS_ENABLED: 'true' }),
    ).toHaveProperty('callAssessments.enabled', true)
  })

  it('exposes only public client configuration', () => {
    const config = createPublicConfig({
      NODE_ENV: 'development',
      NEXT_PUBLIC_GOOGLE_MAP_KEY: 'google-map-key',
      NEXT_PUBLIC_APP_URL: 'https://example.com',
      OPENAI_API_KEY: 'server-secret',
    })

    expect(config.runtime.isDevelopment).toBe(true)
    expect(config.googleMaps.apiKey).toBe('google-map-key')
    expect(config.app.url).toBe('https://example.com')
    expect('openai' in config).toBe(false)
  })
})

describe('redactConfigValue', () => {
  it('redacts values without echoing the full secret', () => {
    expect(redactConfigValue(undefined)).toBe('<empty>')
    expect(redactConfigValue('secret')).toBe('••••')
    expect(redactConfigValue('abcdefghijklmnop')).toBe('ab••••mnop')
  })
})
