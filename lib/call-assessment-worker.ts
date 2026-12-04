import 'server-only'
import OpenAI from 'openai'
import { zodResponseFormat } from 'openai/helpers/zod'
import { serverConfig } from '@/lib/config'
import { logOpenAITokenUsage } from '@/lib/dal'
import { assessCall, assessmentDraftSchemaFor } from './call-assessment'
import { callAssessmentPrompt } from './call-assessment-prompt'
import {
  claimCallAssessment,
  failCallAssessment,
  finishCallAssessment,
} from './call-assessment-store'

export async function processCallAssessments(callSid?: string) {
  if (!serverConfig.callAssessments.enabled) return 0
  let processed = 0
  for (let i = 0; i < (callSid ? 1 : 2); i++) {
    const claim = await claimCallAssessment(callSid)
    if (!claim) break
    try {
      let actualModel = claim.model
      const result = await assessCall(claim.transcript, async (transcript) => {
        const openai = new OpenAI({
          apiKey: serverConfig.openai.requireApiKey(),
          timeout: 60_000,
          maxRetries: 0,
        })
        const completion = await openai.chat.completions.parse({
          model: claim.model,
          messages: [
            { role: 'system', content: callAssessmentPrompt },
            { role: 'user', content: JSON.stringify(transcript) },
          ],
          response_format: zodResponseFormat(
            assessmentDraftSchemaFor(transcript),
            'call_assessment',
          ),
          max_completion_tokens: 8000,
          reasoning_effort: 'medium',
        })
        actualModel = completion.model
        // Cost logging must not discard an otherwise usable paid assessment.
        await logOpenAITokenUsage({
          userId: claim.userId,
          model: actualModel,
          usage: completion.usage,
          sessionId: claim.callSid,
        }).catch(() => console.error('Call assessment cost logging failed'))
        return completion.choices[0]?.message.parsed
      })
      await finishCallAssessment(claim, result, actualModel)
      processed++
    } catch {
      await failCallAssessment(claim)
    }
  }
  return processed
}
