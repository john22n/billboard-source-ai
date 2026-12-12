import { z } from 'zod'
import { evidenceTimestamp } from './evidence-timestamp'

export const referenceSchema = z
  .object({
    kind: z.enum(['note', 'email']),
    versionId: z.string().uuid(),
    field: z.enum([
      'note',
      'noteMarkup',
      'noteHtml',
      'subject',
      'body',
      'bodyHtml',
    ]),
    start: z.number().int().nonnegative(),
    end: z.number().int().positive(),
    passage: z.string().min(1).max(10000),
  })
  .strict()
const linkSchema = z
  .object({
    factId: z.string().uuid(),
    revisionId: z.string().uuid(),
  })
  .strict()
export const constraintSchema = z
  .object({
    state: z.enum([
      'customer_confirmed',
      'action_documented',
      'explicitly_unresolved',
      'unknown',
    ]),
    obstacle: linkSchema.nullable(),
    action: linkSchema.nullable(),
    response: linkSchema.nullable(),
  })
  .strict()
const exchangeSchema = z
  .object({
    classification: z.enum([
      'personal',
      'automated',
      'newsletter',
      'quoted_history',
      'unknown',
    ]),
    basis: z.enum(['human_content', 'provider_flags', 'unavailable']),
  })
  .strict()
const replySchema = z
  .object({
    status: z.enum(['verified', 'heuristic', 'unavailable']),
    basis: z.enum(['explicit_reply_text', 'chronology', 'unavailable']),
    from: linkSchema.nullable(),
    to: linkSchema.nullable(),
  })
  .strict()
const milestoneKinds = [
  'signature',
  'payment',
  'creative_approval',
  'production',
  'installation',
  'launch',
] as const
const milestoneSchema = z
  .object({
    kind: z.enum(milestoneKinds),
    status: z.enum(['reported', 'independently_verified', 'unknown']),
    basis: z.enum([
      'event_report',
      'independent_text_record',
      'signature_notice',
      'payment_method_choice',
      'metadata',
      'document_content',
      'unavailable',
    ]),
    independentReferenceIndex: z.number().int().positive().optional(),
  })
  .strict()
  .refine(
    (milestone) =>
      milestone.status !== 'reported' ||
      milestone.basis === 'event_report' ||
      (milestone.kind === 'signature' &&
        milestone.basis === 'signature_notice'),
  )
  .refine(
    (milestone) =>
      milestone.status !== 'independently_verified' ||
      (milestone.kind !== 'signature' &&
        milestone.basis === 'independent_text_record' &&
        !!milestone.independentReferenceIndex),
  )
const startingConditions = [
  'purpose',
  'market',
  'requested_locations',
  'budget',
  'intended_start',
  'decision_participants',
  'readiness',
] as const
const fixedDimensions = {
  salesperson_action: 'action',
  customer_obstacle: 'obstacle',
  customer_response: 'response',
  constraint: 'resolution',
  exchange: 'exchange',
  reply_relationship: 'reply_relationship',
} as const

export const comparisonDimensions = [
  ...startingConditions.map((name) => `starting_condition.${name}`),
  ...Object.entries(fixedDimensions).map(
    ([category, name]) => `${category}.${name}`,
  ),
  ...milestoneKinds.map((kind) => `milestone.${kind}`),
]

export const factSchema = z
  .object({
    category: z.enum([
      'starting_condition',
      'milestone',
      ...(Object.keys(fixedDimensions) as (keyof typeof fixedDimensions)[]),
    ]),
    dimension: z.enum([
      ...startingConditions,
      'milestone',
      ...Object.values(fixedDimensions),
    ]),
    exchange: exchangeSchema.optional(),
    reply: replySchema.optional(),
    milestone: milestoneSchema.optional(),
    eventTime: z
      .object({
        at: evidenceTimestamp,
        referenceIndex: z.number().int().nonnegative(),
      })
      .strict()
      .nullable()
      .optional(),
    response: z
      .enum(['accepts', 'rejects', 'obstacle_remains', 'unknown'])
      .optional(),
    constraint: constraintSchema.optional(),
    statement: z.string().trim().min(1).max(10000),
    knowledge: z.enum(['supported', 'unknown']),
    evidenceBasis: z
      .enum(['retained_text', 'document_content'])
      .default('retained_text'),
    claimantRole: z.enum([
      'customer',
      'salesperson',
      'provider_system',
      'analyst_inference',
    ]),
    reviewStatus: z.enum(['reviewed', 'unreviewed']),
    location: z.string().trim().min(1).max(1000).nullable(),
    offer: z.string().trim().min(1).max(1000).nullable(),
    definitionVersion: z.string().trim().min(1).max(200),
    references: z.array(referenceSchema).max(30),
    factId: z.string().uuid().optional(),
    expectedRevisionId: z.string().uuid().optional(),
  })
  .strict()
  .refine(({ category, dimension }) => {
    if (category === 'starting_condition')
      return startingConditions.some((name) => name === dimension)
    if (category === 'milestone') return dimension === 'milestone'
    return fixedDimensions[category] === dimension
  })
  .refine((fact) => (fact.category === 'exchange') === !!fact.exchange)
  .refine((fact) => (fact.category === 'reply_relationship') === !!fact.reply)
  .refine((fact) => (fact.category === 'milestone') === !!fact.milestone)
  .refine(
    (fact) =>
      !fact.eventTime ||
      (fact.knowledge === 'supported' &&
        fact.reviewStatus === 'reviewed' &&
        fact.evidenceBasis === 'retained_text' &&
        !!fact.references[fact.eventTime.referenceIndex] &&
        !['subject'].includes(
          fact.references[fact.eventTime.referenceIndex].field,
        )),
  )
  .refine(
    (fact) =>
      !fact.exchange ||
      ((fact.exchange.classification === 'unknown') ===
        (fact.knowledge === 'unknown') &&
        (fact.knowledge === 'unknown' ||
          fact.exchange.basis === 'human_content')),
  )
  .refine(
    (fact) =>
      !fact.reply ||
      ((fact.reply.status === 'unavailable') ===
        (fact.knowledge === 'unknown') &&
        (fact.reply.status === 'unavailable'
          ? fact.reply.basis === 'unavailable' &&
            !fact.reply.from &&
            !fact.reply.to
          : !!fact.reply.from &&
            !!fact.reply.to &&
            fact.reply.basis ===
              (fact.reply.status === 'verified'
                ? 'explicit_reply_text'
                : 'chronology'))),
  )
  .refine(
    (fact) =>
      !fact.milestone ||
      (fact.milestone.status === 'unknown') === (fact.knowledge === 'unknown'),
  )
  .refine(
    (fact) =>
      fact.milestone?.status !== 'independently_verified' ||
      fact.claimantRole === 'analyst_inference',
  )
  .refine(
    (fact) =>
      !fact.milestone?.independentReferenceIndex ||
      fact.milestone.status === 'independently_verified',
  )
  .refine(
    (fact) =>
      !(fact.exchange || fact.reply || fact.milestone) ||
      fact.knowledge === 'unknown' ||
      (fact.evidenceBasis === 'retained_text' &&
        fact.references.every((ref) => ref.field !== 'subject')),
  )
  .refine((fact) => (fact.category === 'constraint') === !!fact.constraint)
  .refine((fact) => (fact.category === 'customer_response') === !!fact.response)
  .refine(
    (fact) =>
      !['customer_obstacle', 'customer_response'].includes(fact.category) ||
      fact.claimantRole === 'customer',
  )
  .refine(
    (fact) =>
      fact.response !== 'accepts' ||
      (fact.reviewStatus === 'reviewed' && fact.knowledge === 'supported'),
  )
  .refine(
    (fact) =>
      !fact.constraint ||
      (fact.claimantRole === 'analyst_inference' &&
        fact.references.length === 0 &&
        (fact.constraint.state === 'unknown') ===
          (fact.knowledge === 'unknown')),
  )
  .refine((fact) => !!fact.factId === !!fact.expectedRevisionId)
  .refine(
    (fact) =>
      fact.evidenceBasis !== 'document_content' || fact.knowledge === 'unknown',
  )
  .refine(
    (fact) =>
      fact.knowledge === 'unknown' ||
      (fact.reviewStatus === 'reviewed' &&
        (fact.references.length > 0 || !!fact.constraint)),
  )
