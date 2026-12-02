import { expect, test } from 'vitest'
import { verifyPreviewDeployment } from './check-notification-preview'

const sha = 'a'.repeat(40)
const deployment = {
  id: 'dpl_fixture',
  projectId: 'prj_Kf3gkhf6EnJKEkC4WnJZfe723dVk',
  readyState: 'READY',
  target: null,
  meta: {
    githubCommitSha: sha,
    githubCommitRef: 'integration/lead-notifications',
  },
}

test('requires the integration deployment, not a green PR deployment of the same SHA', () => {
  expect(verifyPreviewDeployment(deployment, sha)).toBe('dpl_fixture')
  for (const wrong of [
    {
      ...deployment,
      meta: {
        ...deployment.meta,
        githubCommitRef: 'plan/web-lead-notifications',
      },
    },
    {
      ...deployment,
      meta: { ...deployment.meta, githubCommitSha: 'b'.repeat(40) },
    },
    { ...deployment, readyState: 'BUILDING' },
    { ...deployment, target: 'production' },
    { ...deployment, projectId: 'prj_other' },
    { ...deployment, meta: undefined },
  ])
    expect(() => verifyPreviewDeployment(wrong, sha)).toThrow()
})
