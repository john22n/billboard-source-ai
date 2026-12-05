export type EnvSource = Record<string, string | undefined>

export interface ConfigIssue {
  path: string
  envKey: string
  reason: string
}

export class ConfigError extends Error {
  readonly issues: ConfigIssue[]

  constructor(issue: ConfigIssue | ConfigIssue[]) {
    const issues = Array.isArray(issue) ? issue : [issue]
    super(formatConfigIssues(issues))
    this.name = 'ConfigError'
    this.issues = issues
  }
}

export function isConfigError(error: unknown): error is ConfigError {
  return error instanceof ConfigError
}

export function redactConfigValue(value: string | null | undefined): string {
  if (!value) return '<empty>'
  if (value.length <= 8) return '••••'
  return `${value.slice(0, 2)}••••${value.slice(-4)}`
}

function formatConfigIssues(issues: ConfigIssue[]): string {
  const details = issues
    .map((issue) => `${issue.path} (${issue.envKey}): ${issue.reason}`)
    .join('; ')
  return `Missing or invalid configuration: ${details}`
}

function optionalString(env: EnvSource, envKey: string): string | null {
  const value = env[envKey]?.trim()
  return value ? value : null
}

function requiredString(
  env: EnvSource,
  envKey: string,
  path: string,
  options: { minLength?: number } = {},
): string {
  const value = optionalString(env, envKey)

  if (!value) {
    throw new ConfigError({
      path,
      envKey,
      reason: 'required value is not set',
    })
  }

  if (options.minLength && value.length < options.minLength) {
    throw new ConfigError({
      path,
      envKey,
      reason: `must be at least ${options.minLength} characters`,
    })
  }

  return value
}

export type TaskRouterActivityName =
  | 'available'
  | 'unavailable'
  | 'offline'
  | 'busy'

export interface TaskRouterActivityConfig {
  available: string | null
  unavailable: string | null
  offline: string | null
  busy: string | null
}

export interface ServerConfig {
  runtime: {
    nodeEnv: string
    isProduction: boolean
    nextPhase: string | null
    isProductionBuildPhase: boolean
    isVercel: boolean
    vercelEnv: string | null
    isProductionDeployment: boolean
  }
  auth: {
    jwtSecret: string
    secureCookies: boolean
  }
  database: {
    url: string
    driver: 'neon' | 'postgres' | 'cloudsql'
    cloudSql: {
      instanceConnectionName: string
      database: string
      user: string
      federation: {
        audience: string
        serviceAccountEmail: string
        ownerId: string
        projectId: string
        environment: 'staging' | 'preview' | 'production'
        environmentId: string | null
      }
    } | null
  }
  openai: {
    apiKey: string | null
    adminKey: string | null
    requireApiKey: () => string
    requireAdminKey: () => string
  }
  twilio: {
    accountSid: string | null
    authToken: string | null
    apiKeySid: string | null
    apiKeySecret: string | null
    mainNumber: string | null
    overflowNumber: string | null
    requireAccountCredentials: () => {
      accountSid: string
      authToken: string
    }
    requireVoiceCredentials: () => {
      accountSid: string
      apiKeySid: string
      apiKeySecret: string
    }
    requireAuthToken: () => string
  }
  taskRouter: {
    workspaceSid: string | null
    workflowSid: string | null
    activitySids: TaskRouterActivityConfig
    requireWorkspaceSid: () => string
    requireWorkflowSid: () => string
    requireActivitySid: (activity: TaskRouterActivityName) => string
    requireActivitySids: <T extends readonly TaskRouterActivityName[]>(
      activities: T,
    ) => Record<T[number], string>
  }
  cron: {
    secret: string | null
    requireSecret: () => string
  }
  marketData: {
    apiKey: string | null
    requireApiKey: () => string
  }
  email: {
    resendApiKey: string | null
    requireResendApiKey: () => string
  }
  voicemail: {
    notificationEmail: string | null
    requireNotificationEmail: () => string
  }
  nutshell: {
    apiKey: string | null
    requireApiKey: () => string
    webhookSecret: string | null
  }
  callAssessments: {
    enabled: boolean
  }
  leadTracking: {
    enabled: boolean
    completePipelineId: string | null
    completeStageId: string | null
  }
  transcriptCapture: {
    enabled: boolean
    accountId: string | null
    encryptionKey: string | null
  }
  emailCapture: {
    enabled: boolean
    accountId: string | null
    encryptionKey: string | null
  }
  leadNotifications: {
    inboxEnabled: boolean
    enabled: boolean
    discoveryEnabled: boolean
    allowsRecipient: (email: string) => boolean
    canStream: (email: string, localOptIn?: boolean) => boolean
    launchCutoff: Date | null
    integrationEmail: string
    recipientAllowlist: string[]
  }
  passkey: {
    rpName: string
    rpId: string
    origin: string
  }
  app: {
    url: string | null
    vercelBypassToken: string | null
    baseUrlFromRequest: (requestUrl: string) => string
    addVercelBypassToken: (url: URL) => URL
  }
  vercel: {
    apiToken: string | null
    projectId: string | null
    deploymentId: string | null
    teamId: string | null
    requireRuntimeLogCredentials: () => {
      apiToken: string
      projectId: string
      deploymentId: string | null
      teamId: string
    }
  }
  slack: {
    userToken: string | null
    ampChannelId: string | null
    ampUserId: string | null
    requireIssueReportingCredentials: () => {
      userToken: string
      ampChannelId: string
      ampUserId: string
    }
  }
}

export interface PublicConfig {
  runtime: {
    nodeEnv: string
    isDevelopment: boolean
  }
  app: {
    url: string | null
  }
  googleMaps: {
    apiKey: string | null
  }
}

const taskRouterActivityEnvKeys: Record<TaskRouterActivityName, string> = {
  available: 'TASKROUTER_ACTIVITY_AVAILABLE_SID',
  unavailable: 'TASKROUTER_ACTIVITY_UNAVAILABLE_SID',
  offline: 'TASKROUTER_ACTIVITY_OFFLINE_SID',
  busy: 'TASKROUTER_ACTIVITY_BUSY_SID',
}

function cloudSqlFederation(
  env: EnvSource,
  environment: 'staging' | 'preview' | 'production',
) {
  const path = 'serverConfig.database.cloudSql.federation'
  if (
    optionalString(env, 'VERCEL_ENV') !==
    (environment === 'production' ? 'production' : 'preview')
  ) {
    throw new ConfigError({
      path,
      envKey: 'VERCEL_TARGET_ENV',
      reason: 'must match the Vercel deployment environment',
    })
  }
  const projectNumber = requiredString(env, 'GCP_PROJECT_NUMBER', path)
  const poolId = requiredString(env, 'GCP_WORKLOAD_IDENTITY_POOL_ID', path)
  const providerId = requiredString(
    env,
    'GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID',
    path,
  )
  if (
    environment === 'production' &&
    optionalString(env, 'CLOUD_SQL_VERCEL_ENVIRONMENT_ID') !== null
  ) {
    throw new ConfigError({
      path,
      envKey: 'CLOUD_SQL_VERCEL_ENVIRONMENT_ID',
      reason: 'production cannot use a custom environment ID',
    })
  }
  return {
    audience: `//iam.googleapis.com/projects/${projectNumber}/locations/global/workloadIdentityPools/${poolId}/providers/${providerId}`,
    serviceAccountEmail: requiredString(env, 'GCP_SERVICE_ACCOUNT_EMAIL', path),
    ownerId: requiredString(env, 'CLOUD_SQL_VERCEL_OWNER_ID', path),
    projectId: requiredString(env, 'CLOUD_SQL_VERCEL_PROJECT_ID', path),
    environment,
    environmentId:
      environment === 'staging'
        ? requiredString(env, 'CLOUD_SQL_VERCEL_ENVIRONMENT_ID', path)
        : null,
  }
}

export function createServerConfig(env: EnvSource): ServerConfig {
  const nodeEnv = optionalString(env, 'NODE_ENV') ?? 'development'
  const isProduction = nodeEnv === 'production'
  const nextPhase = optionalString(env, 'NEXT_PHASE')
  const isVercel = optionalString(env, 'VERCEL') != null
  const vercelEnv = optionalString(env, 'VERCEL_ENV')
  const isProductionDeployment = vercelEnv === 'production'

  const app = {
    get url() {
      return optionalString(env, 'NEXT_PUBLIC_APP_URL')
    },
    get vercelBypassToken() {
      return optionalString(env, 'VERCEL_BYPASS_TOKEN')
    },
    baseUrlFromRequest(requestUrl: string) {
      const fallbackUrl = new URL(requestUrl)
      return (
        optionalString(env, 'NEXT_PUBLIC_APP_URL') ??
        `${fallbackUrl.protocol}//${fallbackUrl.host}`
      ).replace(/\/$/, '')
    },
    addVercelBypassToken(url: URL) {
      const bypassToken = optionalString(env, 'VERCEL_BYPASS_TOKEN')
      if (bypassToken) {
        url.searchParams.set('x-vercel-protection-bypass', bypassToken)
      }
      return url
    },
  }

  const openai = {
    get apiKey() {
      return optionalString(env, 'OPENAI_API_KEY')
    },
    get adminKey() {
      return optionalString(env, 'OPENAI_ADMIN_KEY')
    },
    requireApiKey() {
      return requiredString(env, 'OPENAI_API_KEY', 'serverConfig.openai.apiKey')
    },
    requireAdminKey() {
      return requiredString(
        env,
        'OPENAI_ADMIN_KEY',
        'serverConfig.openai.adminKey',
      )
    },
  }

  const twilio = {
    get accountSid() {
      return optionalString(env, 'TWILIO_ACCOUNT_SID')
    },
    get authToken() {
      return optionalString(env, 'TWILIO_AUTH_TOKEN')
    },
    get apiKeySid() {
      return optionalString(env, 'TWILIO_API_KEY_SID')
    },
    get apiKeySecret() {
      return optionalString(env, 'TWILIO_API_KEY_SECRET')
    },
    get mainNumber() {
      return optionalString(env, 'TWILIO_MAIN_NUMBER')
    },
    get overflowNumber() {
      return optionalString(env, 'TWILIO_OVERFLOW_NUMBER')
    },
    requireAccountCredentials() {
      return {
        accountSid: requiredString(
          env,
          'TWILIO_ACCOUNT_SID',
          'serverConfig.twilio.accountSid',
        ),
        authToken: requiredString(
          env,
          'TWILIO_AUTH_TOKEN',
          'serverConfig.twilio.authToken',
        ),
      }
    },
    requireVoiceCredentials() {
      return {
        accountSid: requiredString(
          env,
          'TWILIO_ACCOUNT_SID',
          'serverConfig.twilio.accountSid',
        ),
        apiKeySid: requiredString(
          env,
          'TWILIO_API_KEY_SID',
          'serverConfig.twilio.apiKeySid',
        ),
        apiKeySecret: requiredString(
          env,
          'TWILIO_API_KEY_SECRET',
          'serverConfig.twilio.apiKeySecret',
        ),
      }
    },
    requireAuthToken() {
      return requiredString(
        env,
        'TWILIO_AUTH_TOKEN',
        'serverConfig.twilio.authToken',
      )
    },
  }

  const taskRouter = {
    get workspaceSid() {
      return optionalString(env, 'TASKROUTER_WORKSPACE_SID')
    },
    get workflowSid() {
      return optionalString(env, 'TASKROUTER_WORKFLOW_SID')
    },
    get activitySids() {
      return {
        available: optionalString(env, taskRouterActivityEnvKeys.available),
        unavailable: optionalString(env, taskRouterActivityEnvKeys.unavailable),
        offline: optionalString(env, taskRouterActivityEnvKeys.offline),
        busy: optionalString(env, taskRouterActivityEnvKeys.busy),
      }
    },
    requireWorkspaceSid() {
      return requiredString(
        env,
        'TASKROUTER_WORKSPACE_SID',
        'serverConfig.taskRouter.workspaceSid',
      )
    },
    requireWorkflowSid() {
      return requiredString(
        env,
        'TASKROUTER_WORKFLOW_SID',
        'serverConfig.taskRouter.workflowSid',
      )
    },
    requireActivitySid(activity: TaskRouterActivityName) {
      return requiredString(
        env,
        taskRouterActivityEnvKeys[activity],
        `serverConfig.taskRouter.activitySids.${activity}`,
      )
    },
    requireActivitySids<T extends readonly TaskRouterActivityName[]>(
      activities: T,
    ): Record<T[number], string> {
      return activities.reduce(
        (acc, activity) => ({
          ...acc,
          [activity]: requiredString(
            env,
            taskRouterActivityEnvKeys[activity],
            `serverConfig.taskRouter.activitySids.${activity}`,
          ),
        }),
        {} as Record<T[number], string>,
      )
    },
  }

  const cron = {
    get secret() {
      return optionalString(env, 'CRON_SECRET')
    },
    requireSecret() {
      return requiredString(env, 'CRON_SECRET', 'serverConfig.cron.secret')
    },
  }

  const marketData = {
    get apiKey() {
      return optionalString(env, 'DIALOGS_API_KEY')
    },
    requireApiKey() {
      return requiredString(
        env,
        'DIALOGS_API_KEY',
        'serverConfig.marketData.apiKey',
      )
    },
  }

  const email = {
    get resendApiKey() {
      return optionalString(env, 'RESEND_API_KEY')
    },
    requireResendApiKey() {
      return requiredString(
        env,
        'RESEND_API_KEY',
        'serverConfig.email.resendApiKey',
      )
    },
  }

  const voicemail = {
    get notificationEmail() {
      return optionalString(env, 'VOICEMAIL_NOTIFICATION_EMAIL')
    },
    requireNotificationEmail() {
      return requiredString(
        env,
        'VOICEMAIL_NOTIFICATION_EMAIL',
        'serverConfig.voicemail.notificationEmail',
      )
    },
  }

  const nutshell = {
    get apiKey() {
      return optionalString(env, 'NUTSHELL_API_KEY')
    },
    get webhookSecret() {
      return optionalString(env, 'NUTSHELL_WEBHOOK_SECRET')
    },
    requireApiKey() {
      return requiredString(
        env,
        'NUTSHELL_API_KEY',
        'serverConfig.nutshell.apiKey',
      )
    },
  }

  const vercel = {
    get apiToken() {
      return optionalString(env, 'VERCEL_API_TOKEN')
    },
    get projectId() {
      return optionalString(env, 'VERCEL_PROJECT_ID')
    },
    get deploymentId() {
      return optionalString(env, 'VERCEL_DEPLOYMENT_ID')
    },
    get teamId() {
      return optionalString(env, 'VERCEL_TEAM_ID')
    },
    // VERCEL_PROJECT_ID and VERCEL_DEPLOYMENT_ID are Vercel system variables.
    // VERCEL_TEAM_ID is not: the request-logs API needs the owning team ID,
    // which must be configured manually alongside VERCEL_API_TOKEN.
    // The deployment ID only narrows results, so it stays optional.
    requireRuntimeLogCredentials() {
      return {
        apiToken: requiredString(
          env,
          'VERCEL_API_TOKEN',
          'serverConfig.vercel.apiToken',
        ),
        projectId: requiredString(
          env,
          'VERCEL_PROJECT_ID',
          'serverConfig.vercel.projectId',
        ),
        teamId: requiredString(
          env,
          'VERCEL_TEAM_ID',
          'serverConfig.vercel.teamId',
        ),
        deploymentId: optionalString(env, 'VERCEL_DEPLOYMENT_ID'),
      }
    },
  }

  const slack = {
    get userToken() {
      return optionalString(env, 'SLACK_USER_TOKEN')
    },
    get ampChannelId() {
      return optionalString(env, 'SLACK_AMP_CHANNEL_ID')
    },
    get ampUserId() {
      return optionalString(env, 'SLACK_AMP_USER_ID')
    },
    requireIssueReportingCredentials() {
      return {
        userToken: requiredString(
          env,
          'SLACK_USER_TOKEN',
          'serverConfig.slack.userToken',
        ),
        ampChannelId: requiredString(
          env,
          'SLACK_AMP_CHANNEL_ID',
          'serverConfig.slack.ampChannelId',
        ),
        ampUserId: requiredString(
          env,
          'SLACK_AMP_USER_ID',
          'serverConfig.slack.ampUserId',
        ),
      }
    },
  }

  const passkey = {
    rpName: 'Billboard Source',
    get rpId() {
      return requiredString(env, 'PASSKEY_RP_ID', 'serverConfig.passkey.rpId')
    },
    get origin() {
      return requiredString(
        env,
        'PASSKEY_ORIGIN',
        'serverConfig.passkey.origin',
      )
    },
  }

  return {
    runtime: {
      nodeEnv,
      isProduction,
      nextPhase,
      isProductionBuildPhase: nextPhase === 'phase-production-build',
      isVercel,
      vercelEnv,
      isProductionDeployment,
    },
    auth: {
      get jwtSecret() {
        return requiredString(
          env,
          'JWT_SECRET',
          'serverConfig.auth.jwtSecret',
          {
            minLength: 32,
          },
        )
      },
      secureCookies: isProduction,
    },
    database: {
      get url() {
        return requiredString(env, 'DATABASE_URL', 'serverConfig.database.url')
      },
      get driver() {
        const driver =
          optionalString(env, 'DATABASE_DRIVER') ??
          (isVercel ? 'neon' : 'postgres')
        if (
          driver !== 'neon' &&
          driver !== 'postgres' &&
          driver !== 'cloudsql'
        ) {
          throw new ConfigError({
            path: 'serverConfig.database.driver',
            envKey: 'DATABASE_DRIVER',
            reason: 'must be neon, postgres, or cloudsql',
          })
        }
        if (
          driver === 'postgres' &&
          (vercelEnv === 'production' || env.VERCEL_TARGET_ENV === 'production')
        ) {
          throw new ConfigError({
            path: 'serverConfig.database.driver',
            envKey: 'DATABASE_DRIVER',
            reason:
              'production requires Neon or explicit Cloud SQL IAM configuration',
          })
        }
        return driver
      },
      get cloudSql() {
        if (this.driver !== 'cloudsql') return null
        const environment = optionalString(env, 'VERCEL_TARGET_ENV')
        if (
          !isVercel ||
          (environment !== 'staging' &&
            environment !== 'preview' &&
            environment !== 'production')
        ) {
          throw new ConfigError({
            path: 'serverConfig.database.cloudSql',
            envKey: 'VERCEL_TARGET_ENV',
            reason:
              'Cloud SQL requires Vercel preview, staging or production; use postgres with an app-identity proxy locally',
          })
        }
        const federation = cloudSqlFederation(env, environment)
        const user = requiredString(
          env,
          'CLOUD_SQL_USER',
          'serverConfig.database.cloudSql.user',
        )
        if (
          !federation.serviceAccountEmail.endsWith(
            '.iam.gserviceaccount.com',
          ) ||
          user !==
            federation.serviceAccountEmail.replace(
              /\.gserviceaccount\.com$/,
              '',
            )
        ) {
          throw new ConfigError({
            path: 'serverConfig.database.cloudSql.user',
            envKey: 'CLOUD_SQL_USER',
            reason:
              'must be the impersonated service account email without .gserviceaccount.com',
          })
        }
        return {
          instanceConnectionName: requiredString(
            env,
            'CLOUD_SQL_INSTANCE_CONNECTION_NAME',
            'serverConfig.database.cloudSql.instanceConnectionName',
          ),
          database: requiredString(
            env,
            'CLOUD_SQL_DATABASE',
            'serverConfig.database.cloudSql.database',
          ),
          user,
          federation,
        }
      },
    },
    openai,
    twilio,
    taskRouter,
    cron,
    marketData,
    email,
    voicemail,
    nutshell,
    callAssessments: {
      get enabled() {
        return optionalString(env, 'CALL_ASSESSMENTS_ENABLED') === 'true'
      },
    },
    leadTracking: {
      get enabled() {
        return optionalString(env, 'NUTSHELL_LEAD_TRACKING_ENABLED') === 'true'
      },
      get completePipelineId() {
        return optionalString(env, 'NUTSHELL_COMPLETE_PIPELINE_ID')
      },
      get completeStageId() {
        return optionalString(env, 'NUTSHELL_COMPLETE_STAGE_ID')
      },
    },
    transcriptCapture: {
      get enabled() {
        return (
          optionalString(env, 'NUTSHELL_TRANSCRIPT_CAPTURE_ENABLED') === 'true'
        )
      },
      get accountId() {
        return optionalString(env, 'NUTSHELL_CAPTURE_ACCOUNT_ID')
      },
      get encryptionKey() {
        return optionalString(env, 'LEAD_CAPTURE_ENCRYPTION_KEY')
      },
    },
    emailCapture: {
      get enabled() {
        return optionalString(env, 'NUTSHELL_EMAIL_CAPTURE_ENABLED') === 'true'
      },
      get accountId() {
        return optionalString(env, 'NUTSHELL_CAPTURE_ACCOUNT_ID')
      },
      get encryptionKey() {
        return optionalString(env, 'LEAD_CAPTURE_ENCRYPTION_KEY')
      },
    },
    leadNotifications: {
      get discoveryEnabled() {
        return (
          this.enabled &&
          optionalString(env, 'LEAD_NOTIFICATIONS_DISCOVERY_ENABLED') === 'true'
        )
      },
      get inboxEnabled() {
        return optionalString(env, 'NUTSHELL_NOTIFICATIONS_ENABLED') === 'true'
      },
      allowsRecipient(email) {
        const normalized = email.trim().toLowerCase()
        if (!normalized) return false
        const allowlist = this.recipientAllowlist
        if (allowlist.includes('*')) return true
        if (allowlist.length === 0) return isProductionDeployment
        return allowlist.includes(normalized)
      },
      canStream(email, localOptIn = false) {
        const preview =
          optionalString(env, 'VERCEL_ENV') === 'preview' &&
          optionalString(env, 'LEAD_NOTIFICATIONS_SSE_ENABLED') === 'true'
        const fixture =
          localOptIn &&
          !optionalString(env, 'VERCEL_ENV') &&
          !optionalString(env, 'VERCEL') &&
          env.NODE_ENV === 'development' &&
          env.PLAYWRIGHT_TEST === '1'
        return (
          this.inboxEnabled &&
          (preview || fixture) &&
          this.allowsRecipient(email)
        )
      },
      get launchCutoff() {
        const value = optionalString(env, 'LEAD_NOTIFICATIONS_LAUNCH_CUTOFF')
        if (
          !value ||
          !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)
        )
          return null
        const date = new Date(value)
        return Number.isFinite(date.getTime()) ? date : null
      },
      get integrationEmail() {
        return (
          optionalString(env, 'NUTSHELL_INTEGRATION_EMAIL') ??
          'sky@billboardsource.com'
        )
      },
      get recipientAllowlist() {
        return (
          optionalString(env, 'LEAD_NOTIFICATIONS_RECIPIENT_ALLOWLIST') ?? ''
        )
          .split(',')
          .map((email) => email.trim().toLowerCase())
          .filter(Boolean)
      },
      get enabled() {
        return (
          this.inboxEnabled &&
          this.launchCutoff !== null &&
          nutshell.apiKey !== null &&
          /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(this.integrationEmail) &&
          (isProductionDeployment || this.recipientAllowlist.length > 0)
        )
      },
    },
    passkey,
    app,
    vercel,
    slack,
  }
}

export function createPublicConfig(env: EnvSource): PublicConfig {
  const nodeEnv = optionalString(env, 'NODE_ENV') ?? 'development'

  return {
    runtime: {
      nodeEnv,
      isDevelopment: nodeEnv === 'development',
    },
    app: {
      get url() {
        return optionalString(env, 'NEXT_PUBLIC_APP_URL')
      },
    },
    googleMaps: {
      get apiKey() {
        return optionalString(env, 'NEXT_PUBLIC_GOOGLE_MAP_KEY')
      },
    },
  }
}
