import { expect, it, vi } from 'vitest'
import { zodResponseFormat } from 'openai/helpers/zod'

it('constrains generated evidence to this transcript without guessing malformed IDs', async () => {
  const modulePath = './call-assessment'
  const { assessmentDraftSchemaFor } = await import(modulePath)
  const input = {
    ...transcript,
    turns: [
      ...transcript.turns,
      {
        id: 'turn.[34]+',
        speaker: 'agent' as const,
        text: 'A separate valid turn.',
      },
    ],
  }
  const schema = assessmentDraftSchemaFor(input)
  expect(schema.safeParse(profile).success).toBe(true)
  for (const id of ['2-', '2"},{"turnId":"1', 'missing', 'turnX34', '2\n']) {
    for (const field of ['dimension', 'strength', 'recommendation']) {
      const draft = structuredClone(profile)
      const item =
        field === 'dimension'
          ? draft.dimensions.nextStep
          : field === 'strength'
            ? draft.strength
            : draft.recommendations[0]
      item.evidence = [{ turnId: id }]
      expect(schema.safeParse(draft).success).toBe(false)
    }
  }
  const literal = structuredClone(profile)
  literal.strength.evidence = [{ turnId: 'turn.[34]+' }]
  expect(schema.safeParse(literal).success).toBe(true)
  const wire = zodResponseFormat(schema, 'call_assessment')
  expect(JSON.stringify(wire.json_schema.schema)).toContain('pattern')
  expect(wire.$parseRaw(JSON.stringify(literal))).toEqual(literal)
  expect(() =>
    wire.$parseRaw(
      JSON.stringify({
        ...literal,
        strength: { ...literal.strength, evidence: [{ turnId: '2-' }] },
      }),
    ),
  ).toThrow()
})

it('withholds scores for a one-sided transcript rather than treating absent rep speech as zero', async () => {
  const modulePath = './call-assessment'
  const { assessCall } = await import(modulePath)
  const generate = vi.fn()
  const result = await assessCall(
    {
      turns: [{ id: 'a', speaker: 'caller', text: 'I need a billboard.' }],
      incomplete: false,
    },
    generate,
  )
  expect(result.status).toBe('not_assessable')
  expect(result.assessment).toBeNull()
  expect(result.reason).toMatch(/both speakers/i)
  expect(generate).not.toHaveBeenCalled()
})

const transcript = {
  turns: [
    {
      id: '1',
      speaker: 'caller' as const,
      text: 'When can I expect the board availability?',
    },
    {
      id: '2',
      speaker: 'agent' as const,
      text: 'I will ask charting and call you tomorrow.',
    },
  ],
  incomplete: false,
}
const profile = {
  callPurpose: 'initial_inquiry',
  inquiryScope: 'specific_board',
  assessable: true,
  limitations: [],
  reason: null,
  dimensions: {
    purposeLocation: {
      anchor: 'not_applicable',
      explanation: 'Narrow board inquiry.',
      evidence: [],
    },
    feasibilityApproval: {
      anchor: 'not_applicable',
      explanation: 'Narrow board inquiry.',
      evidence: [],
    },
    costsTradeoffs: {
      anchor: 'not_applicable',
      explanation: 'Price not discussed.',
      evidence: [],
    },
    inventoryConstraints: {
      anchor: 'concrete_verification_plan',
      explanation: 'Explicit verification plan.',
      evidence: [{ turnId: '2' }],
    },
    nextStep: {
      anchor: 'incomplete_handoff',
      explanation: 'Update timing but no customer acknowledgment visible.',
      evidence: [{ turnId: '2' }],
    },
  },
  strength: {
    text: 'Keep the honest verification plan.',
    evidence: [{ turnId: '2' }],
  },
  recommendations: [
    {
      focus: 'agree_follow_up',
      evidence: [{ turnId: '2' }],
    },
  ],
}

it('retains dimension scores, N/A and evidence-based coaching without a combined total', async () => {
  const modulePath = './call-assessment'
  const { assessCall } = await import(modulePath)
  const result = await assessCall(transcript, async () => profile)
  expect(result.status).toBe('completed')
  expect(result.assessment.dimensions.nextStep.score).toBe(1)
  expect(result.assessment.dimensions.purposeLocation.score).toBeNull()
  expect(result.assessment.recommendations[0].suggestedWording).toContain(
    'When',
  )
  expect(result.assessment).not.toHaveProperty('total')
  expect(result.assessment.dimensions.nextStep.evidence).toEqual([
    { turnId: '2', quote: 'I will ask charting and call you tomorrow.' },
  ])
  expect(result.assessment.recommendations[0].evidence[0].quote).toBe(
    'I will ask charting and call you tomorrow.',
  )
  const paddedReference = structuredClone(profile)
  paddedReference.dimensions.nextStep.evidence[0].turnId = '2  '
  const canonical = await assessCall(transcript, async () => paddedReference)
  expect(canonical.assessment.dimensions.nextStep.evidence).toEqual([
    { turnId: '2', quote: 'I will ask charting and call you tomorrow.' },
  ])
})

it('rejects fabricated evidence and abstains on incomplete capture or another call purpose', async () => {
  const modulePath = './call-assessment'
  const { assessCall } = await import(modulePath)
  const fabricated = structuredClone(profile)
  fabricated.dimensions.nextStep.evidence[0].turnId = 'missing-turn'
  await expect(assessCall(transcript, async () => fabricated)).rejects.toThrow(
    /evidence/i,
  )
  const generate = vi.fn()
  expect(
    (await assessCall({ ...transcript, incomplete: true }, generate)).status,
  ).toBe('not_assessable')
  expect(generate).not.toHaveBeenCalled()
  const followup = await assessCall(transcript, async () => ({
    ...profile,
    callPurpose: 'follow_up',
  }))
  expect(followup.status).toBe('not_assessable')
  expect(followup.assessment).toBeNull()
})

it('does not credit caller-only evidence as an observed rep behavior or strength', async () => {
  const modulePath = './call-assessment'
  const { assessCall } = await import(modulePath)
  const callerCredit = structuredClone(profile)
  callerCredit.dimensions.nextStep.evidence = [{ turnId: '1' }]
  await expect(
    assessCall(transcript, async () => callerCredit),
  ).rejects.toThrow(/agent evidence/i)
  const callerStrength = structuredClone(profile)
  callerStrength.strength.evidence = [{ turnId: '1' }]
  await expect(
    assessCall(transcript, async () => callerStrength),
  ).rejects.toThrow(/agent evidence/i)
})

it('keeps narrow board discovery N/A but credits a campaign connection and a concrete inventory check', async () => {
  const { assessCall } = await import('./call-assessment')
  const draft = {
    ...profile,
    dimensions: {
      ...profile.dimensions,
      purposeLocation: {
        anchor: 'goal_shapes_options',
        explanation: 'The rep uses the audience to narrow the options.',
        evidence: [{ turnId: '2' }],
      },
    },
  }
  const narrow = await assessCall(transcript, async () => draft)
  expect(narrow.assessment?.dimensions.purposeLocation.score).toBeNull()
  expect(narrow.assessment?.dimensions.feasibilityApproval.score).toBeNull()
  expect(narrow.assessment?.dimensions.inventoryConstraints.score).toBe(2)
  const campaign = await assessCall(transcript, async () => ({
    ...draft,
    inquiryScope: 'campaign',
  }))
  expect(campaign.assessment?.dimensions.purposeLocation.score).toBe(2)
})

it('maps incomplete handoffs and unresolved terms to partial scores without inventing commercial wording', async () => {
  const { assessCall } = await import('./call-assessment')
  const draft = {
    ...profile,
    inquiryScope: 'campaign',
    dimensions: {
      ...profile.dimensions,
      costsTradeoffs: {
        anchor: 'terms_unresolved',
        explanation: 'The billing period has not been reconciled.',
        evidence: [{ turnId: '2' }],
      },
    },
    recommendations: [{ focus: 'clarify_terms', evidence: [{ turnId: '2' }] }],
  }
  const result = await assessCall(transcript, async () => draft)
  expect(result.assessment?.dimensions.nextStep.score).toBe(1)
  expect(result.assessment?.dimensions.costsTradeoffs.score).toBe(1)
  expect(result.assessment?.recommendations[0].suggestedWording).toBe(
    'Let me verify the billing period, minimum commitment, and total cost before you decide.',
  )
  await expect(
    assessCall(transcript, async () => ({
      ...draft,
      recommendations: [
        {
          ...draft.recommendations[0],
          suggestedWording: 'This covers a standard four-week cycle.',
        },
      ],
    })),
  ).rejects.toThrow()
  const strong = await assessCall(transcript, async () => ({
    ...draft,
    dimensions: {
      ...draft.dimensions,
      costsTradeoffs: {
        ...draft.dimensions.costsTradeoffs,
        anchor: 'terms_explained_and_checked',
      },
    },
  }))
  expect(strong.assessment?.dimensions.costsTradeoffs.score).toBe(2)
  expect(strong.assessment?.recommendations).toEqual([])
  expect(strong.assessment?.exercise).toBeNull()
})
