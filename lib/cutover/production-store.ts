import { IdentityPoolClient } from 'google-auth-library'
import { getVercelOidcToken, verifyVercelOidcToken } from '@vercel/oidc'
import { CallbackStore } from './storage'
import { z } from 'zod'
import {
  captureCallback,
  isCallbackPath,
  maintenanceResponse,
} from './callbacks'

const audience =
  '//iam.googleapis.com/projects/789243463553/locations/global/workloadIdentityPools/vercel-billboard-prod/providers/vercel'
const serviceAccount =
  'vercel-billboard-prod@cs-poc-l0o7at4xalxqxcyxekiay2j.iam.gserviceaccount.com'
const owner = 'team_FBugBR74EEZc5vg6n78fLVSo'
const project = 'prj_Kf3gkhf6EnJKEkC4WnJZfe723dVk'

export async function captureProductionCallback(request: Request) {
  if (!isCallbackPath(new URL(request.url).pathname))
    return maintenanceResponse()
  try {
    return await captureCallback(request, productionCallbackStore(), {
      nutshell: process.env.NUTSHELL_WEBHOOK_SECRET,
      twilio: process.env.TWILIO_AUTH_TOKEN,
    })
  } catch {
    return maintenanceResponse()
  }
}

/** Storage-scoped tokens from the existing production trust; no SQL connection. */
export function productionCallbackStore() {
  z.object({
    VERCEL_ENV: z.literal('production'),
    VERCEL_TARGET_ENV: z.literal('production'),
  }).parse(process.env)
  const auth = new IdentityPoolClient({
    type: 'external_account',
    audience,
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
    token_url: 'https://sts.googleapis.com/v1/token',
    service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${serviceAccount}:generateAccessToken`,
    scopes: ['https://www.googleapis.com/auth/devstorage.read_write'],
    subject_token_supplier: {
      async getSubjectToken() {
        const token = await getVercelOidcToken({
          audience: `https:${audience}`,
        })
        const { payload } = await verifyVercelOidcToken(token, {
          audience: `https:${audience}`,
          projectId: project,
          ownerId: owner,
          environment: 'production',
        })
        z.object({
          project_id: z.literal(project),
          owner_id: z.literal(owner),
          environment: z.literal('production'),
          custom_environment_id: z.null().optional(),
        }).parse(payload)
        return token
      },
    },
  })
  return new CallbackStore(process.env.CUTOVER_RUN_ID ?? '', async () => {
    const { token } = await auth.getAccessToken()
    if (!token) throw new Error('Cutover token unavailable')
    return token
  })
}
