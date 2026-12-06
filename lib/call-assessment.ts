import { z } from 'zod'

export const rubricVersion = 'initial-call-v4'
export const callTranscriptSchema = z
  .object({
    turns: z
      .array(
        z.object({
          id: z.string().min(1).max(200),
          speaker: z.enum(['agent', 'caller']),
          text: z.string().max(20_000),
        }),
      )
      .max(2000),
    incomplete: z.boolean(),
  })
  .refine(
    (value) =>
      value.turns.reduce((n, turn) => n + turn.text.length, 0) <= 100_000,
    'Transcript too large',
  )
  .refine(
    (value) =>
      new Set(value.turns.map((turn) => turn.id)).size === value.turns.length,
    'Duplicate transcript turn IDs',
  )

export type CallTranscript = z.infer<typeof callTranscriptSchema>

function assessmentWithEvidence<Evidence extends z.ZodTypeAny>(
  evidence: Evidence,
) {
  const dimension = z
    .object({
      score: z.union([z.literal(0), z.literal(1), z.literal(2)]).nullable(),
      explanation: z.string().min(1),
      evidence,
    })
    .strict()
  const observation = z.object({ text: z.string().min(1), evidence }).strict()
  return z
    .object({
      callPurpose: z.enum([
        'initial_inquiry',
        'follow_up',
        'negotiation',
        'routing',
        'unknown',
      ]),
      assessable: z.boolean(),
      reason: z.string().nullable(),
      limitations: z.array(z.string()),
      dimensions: z
        .object({
          purposeLocation: dimension,
          feasibilityApproval: dimension,
          costsTradeoffs: dimension,
          inventoryConstraints: dimension,
          nextStep: dimension,
        })
        .strict(),
      strength: observation.nullable(),
      recommendations: z
        .array(observation.extend({ suggestedWording: z.string().nullable() }))
        .max(2),
      exercise: z.string().nullable(),
    })
    .strict()
}
const assessmentSchema = assessmentWithEvidence(
  z
    .array(z.object({ turnId: z.string(), quote: z.string().min(1) }).strict())
    .max(5),
)
const references = z
  .array(z.object({ turnId: z.string().min(1) }).strict())
  .max(5)
const referencedAssessmentSchema = assessmentWithEvidence(references)
const unavailableAnchors = [
  'not_applicable',
  'insufficient_evidence',
  'missed_opportunity',
] as const
function observedDimension<const Anchors extends [string, ...string[]]>(
  anchors: Anchors,
  evidence: z.ZodType<{ turnId: string }[]> = references,
) {
  return z
    .object({
      anchor: z.enum([...unavailableAnchors, ...anchors]),
      explanation: z.string().min(1),
      evidence,
    })
    .strict()
}

const coaching = {
  connect_goal: {
    dimension: 'purposeLocation',
    text: 'Connect the customer’s goal and audience to the proposed locations or format.',
    suggestedWording:
      'Let’s connect the need you described to a location or format. Would that option fit what you want to accomplish?',
    exercise:
      'Practice linking a stated customer need to one location or format recommendation and checking understanding.',
  },
  confirm_constraints: {
    dimension: 'feasibilityApproval',
    text: 'Build on the known constraints and plan how to resolve any that could make the agreed next step unsuitable.',
    suggestedWording:
      'Given what we’ve agreed, what still needs to be settled for the next step, and how should we resolve it?',
    exercise:
      'Practice distinguishing constraints needed now from those the agreed next step will help resolve.',
  },
  clarify_terms: {
    dimension: 'costsTradeoffs',
    text: 'Clarify the billing period, commitment, and total cost without treating contract duration as the billing interval.',
    suggestedWording:
      'Let me verify the billing period, minimum commitment, and total cost before you decide.',
    exercise:
      'Practice separating an estimate from confirmed terms and identifying what still needs verification.',
  },
  verify_inventory: {
    dimension: 'inventoryConstraints',
    text: 'Explain how the requested inventory will be checked without promising availability.',
    suggestedWording:
      'I’ll verify the relevant options before confirming availability.',
    exercise:
      'Practice describing a concrete inventory check without treating coverage as availability.',
  },
  agree_follow_up: {
    dimension: 'nextStep',
    text: 'Preserve any agreed update window, establish one if missing, and confirm what happens after the customer receives the options.',
    suggestedWording:
      'When should we reconnect after you review the options? Let’s keep any update timing already agreed and confirm it if still open.',
    exercise:
      'Practice closing with an agreed update time, customer action, and review plan.',
  },
  plan_approval_review: {
    dimension: 'nextStep',
    text: 'Build on the known approval process by agreeing review timing and a way to reconnect.',
    suggestedWording:
      'When will the decision-makers review this, and when should we reconnect afterward?',
    exercise:
      'Practice turning a disclosed approval dependency into an agreed review and reconnection plan.',
  },
} as const

function draftWithEvidence(
  evidence: z.ZodType<{ turnId: string }[]> = references,
) {
  return assessmentWithEvidence(evidence)
    .omit({ dimensions: true, recommendations: true, exercise: true })
    .extend({
      inquiryScope: z.enum(['specific_board', 'campaign']),
      dimensions: z
        .object({
          purposeLocation: observedDimension(
            ['facts_only', 'goal_shapes_options'],
            evidence,
          ),
          feasibilityApproval: observedDimension(
            ['constraints_unresolved', 'constraints_resolved'],
            evidence,
          ),
          costsTradeoffs: observedDimension(
            ['terms_unresolved', 'terms_explained_and_checked'],
            evidence,
          ),
          inventoryConstraints: observedDimension(
            [
              'verification_unspecified',
              'concrete_verification_plan',
              'availability_confirmed',
            ],
            evidence,
          ),
          nextStep: observedDimension(
            [
              'incomplete_handoff',
              'bounded_agreed_handoff',
              'appropriate_referral',
            ],
            evidence,
          ),
        })
        .strict(),
      recommendations: z
        .array(
          z
            .object({
              focus: z.enum([
                'connect_goal',
                'confirm_constraints',
                'clarify_terms',
                'verify_inventory',
                'agree_follow_up',
                'plan_approval_review',
              ]),
              evidence,
            })
            .strict(),
        )
        .max(2),
    })
}

export const assessmentDraftSchema = draftWithEvidence()

export function assessmentDraftSchemaFor(transcript: CallTranscript) {
  // Literal alternatives constrain generation without enum-count limits on long calls.
  const ids = transcript.turns
    .filter((turn) => turn.text.trim())
    .map((turn) => turn.id)
  if (!ids.length) throw new Error('Assessment requires transcript evidence')
  const alternatives = ids.map((id) =>
    id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
  )
  const turnId = z
    .string()
    .regex(new RegExp(`^(?:${alternatives.join('|')})$`))
    // JavaScript's $ permits a final newline; parsing still requires an exact ID.
    .refine((id) => ids.includes(id), 'Invalid assessment evidence')
  return draftWithEvidence(z.array(z.object({ turnId }).strict()).max(5))
}

const anchorScores = {
  not_applicable: null,
  insufficient_evidence: null,
  missed_opportunity: 0,
  facts_only: 1,
  goal_shapes_options: 2,
  constraints_unresolved: 1,
  constraints_resolved: 2,
  terms_unresolved: 1,
  terms_explained_and_checked: 2,
  verification_unspecified: 1,
  concrete_verification_plan: 2,
  availability_confirmed: 2,
  incomplete_handoff: 1,
  bounded_agreed_handoff: 2,
  appropriate_referral: 2,
} as const

function scoreObservations(draft: z.infer<typeof assessmentDraftSchema>) {
  const { inquiryScope, recommendations, ...observations } = draft
  const dimensions = Object.fromEntries(
    Object.entries(draft.dimensions).map(([key, value]) => {
      if (
        inquiryScope === 'specific_board' &&
        ['purposeLocation', 'feasibilityApproval'].includes(key)
      ) {
        return [
          key,
          {
            score: null,
            explanation: 'Not applicable to a narrow specific-board inquiry.',
            evidence: [],
          },
        ]
      }
      return [
        key,
        {
          score: anchorScores[value.anchor],
          explanation: value.explanation,
          evidence: value.evidence,
        },
      ]
    }),
  )
  const applicableRecommendations = recommendations.filter(({ focus }) => {
    const score = dimensions[coaching[focus].dimension].score
    return score !== null && score < 2
  })
  return referencedAssessmentSchema.parse({
    ...observations,
    dimensions,
    reason: null,
    recommendations: applicableRecommendations.map(({ focus, evidence }) => ({
      text: coaching[focus].text,
      suggestedWording: coaching[focus].suggestedWording,
      evidence,
    })),
    exercise: applicableRecommendations.length
      ? coaching[applicableRecommendations[0].focus].exercise
      : null,
  })
}
export type CallAssessment = z.infer<typeof assessmentSchema>

function groundAssessment(
  draft: z.infer<typeof referencedAssessmentSchema>,
  transcript: CallTranscript,
): CallAssessment {
  const turns = new Map(transcript.turns.map((turn) => [turn.id, turn]))
  const attach = <Item extends { evidence: { turnId: string }[] }>(
    item: Item,
  ) => ({
    ...item,
    evidence: item.evidence.map(({ turnId }) => {
      const turn = turns.get(turnId) ?? turns.get(turnId.trim())
      if (!turn?.text.trim()) throw new Error('Invalid assessment evidence')
      return { turnId: turn.id, quote: turn.text }
    }),
  })
  const assessment = assessmentSchema.parse({
    ...draft,
    dimensions: Object.fromEntries(
      Object.entries(draft.dimensions).map(([key, value]) => [
        key,
        attach(value),
      ]),
    ),
    strength: draft.strength ? attach(draft.strength) : null,
    recommendations: draft.recommendations.map(attach),
  })
  const behaviors = [
    ...Object.values(assessment.dimensions).filter(
      (item) => item.score !== null,
    ),
    ...(assessment.strength ? [assessment.strength] : []),
  ]
  for (const behavior of behaviors) {
    if (
      !behavior.evidence.some(
        ({ turnId }) => turns.get(turnId)?.speaker === 'agent',
      )
    )
      throw new Error('Observed rep behavior requires agent evidence')
  }
  if (assessment.recommendations.some((item) => !item.evidence.length))
    throw new Error('Missing assessment evidence')
  return assessment
}

export async function assessCall(
  transcript: CallTranscript,
  generate: (transcript: CallTranscript) => Promise<unknown>,
) {
  if (transcript.incomplete) {
    return {
      status: 'not_assessable' as const,
      assessment: null,
      reason: 'Transcript capture was incomplete.',
    }
  }
  if (
    !['agent', 'caller'].every((speaker) =>
      transcript.turns.some(
        (turn) => turn.speaker === speaker && turn.text.trim(),
      ),
    )
  ) {
    return {
      status: 'not_assessable' as const,
      assessment: null,
      reason: 'Both speakers must be captured.',
    }
  }
  const draft = assessmentDraftSchema.parse(await generate(transcript))
  if (!draft.assessable || draft.callPurpose !== 'initial_inquiry') {
    return {
      status: 'not_assessable' as const,
      assessment: null,
      reason: draft.reason || `Rubric does not cover ${draft.callPurpose}.`,
    }
  }
  const scored = scoreObservations(draft)
  const dimensions = Object.values(scored.dimensions)
  if (dimensions.every((item) => item.score === null)) {
    return {
      status: 'not_assessable' as const,
      assessment: null,
      reason: 'No dimensions assessable.',
    }
  }
  const assessment = groundAssessment(scored, transcript)
  return { status: 'completed' as const, assessment, reason: null }
}
