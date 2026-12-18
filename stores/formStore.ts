import { create } from 'zustand'
import type { CallIntakeLead as BillboardFormData } from '@/types/lead-intake'
import type { InquiryStatus, MarketInquiry } from '@/lib/lead-intake'
import type { MarketPricing, MarketTarget } from '@/lib/market-pricing'

export type { CallIntakeLead as BillboardFormData } from '@/types/lead-intake'

export type LeadSentiment = 'Availer' | 'Panel Requester' | 'Tire Kicker' | null

export interface ContactData {
  id: string
  name: string
  position: string
  phone: string
  email: string
  decisionMaker: string
  sendOver: ('Avails' | 'Panel Info' | 'Planning Rates')[]
}

export interface MarketData {
  targetCity: string
  state: string
  targetArea: string
  startMonth: string
  campaignLength: string[]
  boardType: string
}

type Inquiry = MarketTarget & {
  requestedAt: string
  status: InquiryStatus
  receipt?: string
  context?: string
  pricing?: MarketPricing
  views?: string
}

function hasTargetMarketInput({ city, state, area }: Omit<MarketTarget, 'id'>) {
  return Boolean(city || state || area)
}

function marketDraft(
  fields: Pick<BillboardFormData, 'targetCity' | 'state' | 'targetArea'>,
  previous?: Inquiry,
): Inquiry {
  const [city, state, area] = [
    fields.targetCity,
    fields.state,
    fields.targetArea,
  ].map((value) => value?.trim() ?? '')
  if (
    previous &&
    city === previous.city &&
    state === previous.state &&
    area === previous.area
  )
    return previous
  const keepInquiryIdentity =
    previous &&
    hasTargetMarketInput(previous) &&
    hasTargetMarketInput({ city, state, area })
  return {
    city,
    state,
    area,
    id: keepInquiryIdentity ? previous.id : crypto.randomUUID(),
    requestedAt: keepInquiryIdentity
      ? previous.requestedAt
      : new Date().toISOString(),
    status: 'unpriced',
  }
}

type FormFieldKey = keyof BillboardFormData

const AI_OVERWRITABLE_FIELDS: FormFieldKey[] = ['notes']

const AI_METADATA_FIELDS: string[] = ['confidence']

interface FormStore {
  fields: BillboardFormData

  userEditedFields: Set<string>

  lockedFields: Set<string>

  recentlyChangedFields: Set<string>

  additionalContacts: ContactData[]
  additionalMarkets: (MarketData & { inquiry: Inquiry })[]
  primaryInquiry: Inquiry
  draftEpoch: number
  replaceInquiry: (previous: Inquiry, next: Inquiry) => void
  getMarketInquiries: () => (Omit<MarketInquiry, 'pricing'> & {
    receipt?: string
  })[]

  activeContactIndex: number
  activeMarketIndex: number

  confirmedLeadType: string | null
  confirmedDecisionMakers: { [contactIndex: number]: string | null }
  confirmedBoardTypes: { [marketIndex: number]: string | null }
  confirmedDurations: { [marketIndex: number]: string[] }
  confirmedSendOver: { [contactIndex: number]: string[] }

  twilioPhone: string
  twilioPhonePreFilled: boolean

  phoneVerified: boolean

  ballpark: string

  updateField: (
    field: FormFieldKey,
    value: string | boolean | string[] | null,
  ) => void

  updateFromAI: (data: Partial<BillboardFormData>) => void

  getFormData: () => BillboardFormData

  lockField: (field: FormFieldKey) => void
  unlockField: (field: FormFieldKey) => void
  isFieldLocked: (field: FormFieldKey) => boolean

  addContact: () => void
  removeContact: (index: number) => void
  updateContactField: (
    contactIndex: number,
    field: keyof ContactData,
    value: string | string[],
  ) => void
  setActiveContactIndex: (index: number) => void

  addMarket: () => void
  removeMarket: (index: number) => void
  updateMarketField: (
    marketIndex: number,
    field: keyof MarketData,
    value: string | string[],
  ) => void
  setActiveMarketIndex: (index: number) => void

  setConfirmedLeadType: (value: string | null) => void
  setConfirmedDecisionMaker: (
    contactIndex: number,
    value: string | null,
  ) => void
  setConfirmedBoardType: (marketIndex: number, value: string | null) => void
  setConfirmedDuration: (marketIndex: number, values: string[]) => void
  setConfirmedSendOver: (contactIndex: number, values: string[]) => void

  setTwilioPhone: (phone: string) => void
  setTwilioPhonePreFilled: (value: boolean) => void
  prefillPhoneFromTwilio: (phone: string) => void

  setPhoneVerified: (verified: boolean) => void

  setBallpark: (value: string) => void

  reset: () => void

  clearRecentlyChanged: () => void
}

const INITIAL_FIELDS: BillboardFormData = {
  leadType: null,
  name: null,
  phone: null,
  email: null,
  website: null,
  decisionMaker: null,
  sendOver: null,
  billboardPurpose: null,
  targetArea: null,
  startMonth: null,
  campaignLength: null,
  hasMediaExperience: null,
  yearsInBusiness: null,
  notes: null,
  typeName: null,
  businessName: null,
  entityName: null,
  position: null,
  billboardsBeforeYN: null,
  billboardsBeforeDetails: null,
  accomplishDetails: null,
  targetAudience: null,
  targetCity: null,
  state: null,
  boardType: null,
}

const isEmptyValue = (value: unknown): boolean => {
  if (value === null || value === undefined) return true
  if (typeof value === 'string' && value.trim() === '') return true
  if (Array.isArray(value) && value.length === 0) return true
  return false
}

export const useFormStore = create<FormStore>()((set, get) => ({
  fields: { ...INITIAL_FIELDS },
  userEditedFields: new Set<string>(),
  lockedFields: new Set<string>(),
  recentlyChangedFields: new Set<string>(),
  additionalContacts: [],
  additionalMarkets: [],
  primaryInquiry: marketDraft(INITIAL_FIELDS),
  draftEpoch: 0,
  activeContactIndex: 0,
  activeMarketIndex: 0,
  confirmedLeadType: null,
  confirmedDecisionMakers: {},
  confirmedBoardTypes: {},
  confirmedDurations: {},
  confirmedSendOver: {},
  twilioPhone: '',
  twilioPhonePreFilled: false,
  phoneVerified: false,
  ballpark: '',

  updateField: (field, value) => {
    set((state) => {
      const newUserEditedFields = new Set(state.userEditedFields).add(field)
      const newLockedFields = new Set(state.lockedFields).add(field)
      const fields = { ...state.fields, [field]: value }
      return {
        fields,
        primaryInquiry: marketDraft(fields, state.primaryInquiry),
        userEditedFields: newUserEditedFields,
        lockedFields: newLockedFields,
        recentlyChangedFields: new Set([field]),
      }
    })
  },

  updateFromAI: (data) => {
    const {
      userEditedFields,
      lockedFields,
      fields,
      twilioPhone,
      twilioPhonePreFilled,
    } = get()
    const newFields = { ...fields }
    const changed = new Set<string>()
    const newLockedFields = new Set(lockedFields)

    const normalizePhone = (phone: string | null | undefined): string =>
      phone?.replace(/\D/g, '').slice(-10) || ''

    const normalizeString = (val: unknown): string => {
      if (typeof val === 'string') return val.trim().toLowerCase()
      return ''
    }

    const isDifferentValue = (
      currentVal: unknown,
      newVal: unknown,
    ): boolean => {
      if (isEmptyValue(currentVal)) return true

      if (typeof currentVal === 'string' && typeof newVal === 'string') {
        const currentNorm = normalizeString(currentVal)
        const newNorm = normalizeString(newVal)

        if (currentNorm === newNorm) return false

        if (
          newNorm.includes(currentNorm) &&
          newNorm.length > currentNorm.length
        ) {
          return true
        }

        const currentWords = currentNorm.split(/\s+/).filter(Boolean)
        const newWords = newNorm.split(/\s+/).filter(Boolean)
        if (newWords.length > currentWords.length) return true

        const overlap = currentWords.filter((w) => newWords.includes(w))
        if (
          currentWords.length > 0 &&
          overlap.length < currentWords.length * 0.5
        ) {
          return true
        }

        return false
      }

      if (Array.isArray(currentVal) && Array.isArray(newVal)) {
        const currentSet = new Set(
          currentVal.map((v) => String(v).toLowerCase()),
        )
        const newSet = new Set(newVal.map((v) => String(v).toLowerCase()))

        for (const item of newSet) {
          if (!currentSet.has(item)) return true
        }
        return false
      }

      if (typeof currentVal === 'boolean' && typeof newVal === 'boolean') {
        return currentVal !== newVal
      }

      return currentVal !== newVal
    }

    for (const [key, value] of Object.entries(data)) {
      const fieldKey = key as FormFieldKey

      if (AI_METADATA_FIELDS.includes(key)) continue

      if (isEmptyValue(value)) continue

      if (AI_OVERWRITABLE_FIELDS.includes(fieldKey)) {
        if (value !== null && value !== undefined) {
          ;(newFields as Record<string, unknown>)[key] = value
          changed.add(key)
        }
        continue
      }

      if (userEditedFields.has(key)) continue

      if (key === 'phone') {
        if (twilioPhonePreFilled) {
          if (value && typeof value === 'string' && value.trim()) {
            const extractedNormalized = normalizePhone(value)
            const twilioNormalized = normalizePhone(twilioPhone)

            if (twilioNormalized && extractedNormalized) {
              if (extractedNormalized === twilioNormalized) {
                set({ phoneVerified: true })
              }
            }
          }
          continue
        }
      }

      const currentValue = fields[fieldKey]

      if (lockedFields.has(key)) {
        if (isDifferentValue(currentValue, value)) {
          ;(newFields as Record<string, unknown>)[key] = value
          changed.add(key)
        }
        continue
      }

      if (isEmptyValue(currentValue) || isDifferentValue(currentValue, value)) {
        ;(newFields as Record<string, unknown>)[key] = value
        changed.add(key)
        newLockedFields.add(key)
      }
    }

    if (changed.size > 0) {
      set({
        fields: newFields,
        primaryInquiry: marketDraft(newFields, get().primaryInquiry),
        lockedFields: newLockedFields,
        recentlyChangedFields: changed,
      })
    }
  },

  getFormData: () => get().fields,

  lockField: (field) => {
    set((state) => ({
      lockedFields: new Set(state.lockedFields).add(field),
    }))
  },

  unlockField: (field) => {
    set((state) => {
      const newLockedFields = new Set(state.lockedFields)
      newLockedFields.delete(field)
      return { lockedFields: newLockedFields }
    })
  },

  isFieldLocked: (field) => {
    return get().lockedFields.has(field)
  },

  addContact: () => {
    const { additionalContacts } = get()
    if (additionalContacts.length >= 1) return

    const newContact: ContactData = {
      id: Date.now().toString(),
      name: '',
      position: '',
      phone: '',
      email: '',
      decisionMaker: '',
      sendOver: [],
    }

    set({
      additionalContacts: [...additionalContacts, newContact],
      activeContactIndex: additionalContacts.length + 1,
    })
  },

  removeContact: (index) => {
    if (index === 0) return
    const { additionalContacts, activeContactIndex } = get()
    const additionalIndex = index - 1
    const updated = additionalContacts.filter((_, i) => i !== additionalIndex)

    let newActiveIndex = activeContactIndex
    if (activeContactIndex >= updated.length + 1) {
      newActiveIndex = updated.length
    } else if (activeContactIndex > index) {
      newActiveIndex = activeContactIndex - 1
    } else if (activeContactIndex === index) {
      newActiveIndex = 0
    }

    set({ additionalContacts: updated, activeContactIndex: newActiveIndex })
  },

  updateContactField: (contactIndex, field, value) => {
    if (contactIndex === 0) {
      const fieldMap: Record<string, FormFieldKey> = {
        name: 'name',
        position: 'position',
        phone: 'phone',
        email: 'email',
        decisionMaker: 'decisionMaker',
      }

      if (fieldMap[field]) {
        get().updateField(fieldMap[field], value as string)
      }

      if (field === 'phone') {
        set({ twilioPhonePreFilled: false, phoneVerified: false })
      }
    } else {
      const { additionalContacts } = get()
      const additionalIndex = contactIndex - 1
      const updated = additionalContacts.map((contact, i) =>
        i === additionalIndex ? { ...contact, [field]: value } : contact,
      )
      set({ additionalContacts: updated })
    }
  },

  setActiveContactIndex: (index) => set({ activeContactIndex: index }),

  replaceInquiry: (previous, next) =>
    set((state) => {
      if (state.primaryInquiry === previous) return { primaryInquiry: next }
      if (!state.additionalMarkets.some((m) => m.inquiry === previous))
        return state
      return {
        additionalMarkets: state.additionalMarkets.map((m) =>
          m.inquiry === previous ? { ...m, inquiry: next } : m,
        ),
      }
    }),

  getMarketInquiries: () => {
    const { fields, primaryInquiry, additionalMarkets } = get()
    return [{ ...fields, inquiry: primaryInquiry }, ...additionalMarkets]
      .filter(({ inquiry }) => hasTargetMarketInput(inquiry))
      .map(({ inquiry: m, startMonth, campaignLength, boardType }) => ({
        id: m.id,
        primary: m === primaryInquiry,
        startMonth: startMonth || undefined,
        campaignLength: campaignLength?.length ? campaignLength : undefined,
        boardType: boardType || undefined,
        city: m.city,
        state: m.state,
        area: m.area,
        requestedAt: m.requestedAt,
        status: m.status,
        receipt: m.receipt,
      }))
  },

  addMarket: () => {
    const { additionalMarkets } = get()
    if (additionalMarkets.length >= 1) return

    const newMarket: MarketData = {
      targetCity: '',
      state: '',
      targetArea: '',
      startMonth: '',
      campaignLength: [],
      boardType: '',
    }

    set({
      additionalMarkets: [
        ...additionalMarkets,
        { ...newMarket, inquiry: marketDraft(newMarket) },
      ],
      activeMarketIndex: additionalMarkets.length + 1,
    })
  },

  removeMarket: (index) => {
    if (index === 0) return
    const { additionalMarkets, activeMarketIndex } = get()
    const additionalIndex = index - 1
    const updated = additionalMarkets.filter((_, i) => i !== additionalIndex)

    let newActiveIndex = activeMarketIndex
    if (activeMarketIndex >= updated.length + 1) {
      newActiveIndex = updated.length
    } else if (activeMarketIndex > index) {
      newActiveIndex = activeMarketIndex - 1
    } else if (activeMarketIndex === index) {
      newActiveIndex = 0
    }

    set({ additionalMarkets: updated, activeMarketIndex: newActiveIndex })
  },

  updateMarketField: (marketIndex, field, value) => {
    if (marketIndex === 0) {
      const fieldMap: Record<string, FormFieldKey> = {
        targetCity: 'targetCity',
        state: 'state',
        targetArea: 'targetArea',
        startMonth: 'startMonth',
        campaignLength: 'campaignLength',
        boardType: 'boardType',
      }

      if (fieldMap[field]) {
        get().updateField(fieldMap[field], value as string | string[])
      }
    } else {
      const { additionalMarkets } = get()
      const additionalIndex = marketIndex - 1
      const updated = additionalMarkets.map((market, i) => {
        if (i !== additionalIndex) return market
        const next = { ...market, [field]: value }
        return { ...next, inquiry: marketDraft(next, market.inquiry) }
      })
      set({ additionalMarkets: updated })
    }
  },

  setActiveMarketIndex: (index) => set({ activeMarketIndex: index }),

  setConfirmedLeadType: (value) => set({ confirmedLeadType: value }),

  setConfirmedDecisionMaker: (contactIndex, value) => {
    set((state) => ({
      confirmedDecisionMakers: {
        ...state.confirmedDecisionMakers,
        [contactIndex]: value,
      },
    }))
  },

  setConfirmedBoardType: (marketIndex, value) => {
    set((state) => ({
      confirmedBoardTypes: {
        ...state.confirmedBoardTypes,
        [marketIndex]: value,
      },
    }))
  },

  setConfirmedDuration: (marketIndex, values) => {
    set((state) => ({
      confirmedDurations: {
        ...state.confirmedDurations,
        [marketIndex]: values,
      },
    }))
  },

  setConfirmedSendOver: (contactIndex, values) => {
    set((state) => ({
      confirmedSendOver: { ...state.confirmedSendOver, [contactIndex]: values },
    }))
  },

  setTwilioPhone: (phone) => set({ twilioPhone: phone }),
  setTwilioPhonePreFilled: (value) => set({ twilioPhonePreFilled: value }),

  prefillPhoneFromTwilio: (phone) => {
    const { fields, userEditedFields } = get()
    if (!userEditedFields.has('phone') && !fields.phone) {
      const digits = phone.replace(/^\+1/, '').replace(/\D/g, '')
      const formatted =
        digits.length === 10
          ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`
          : digits

      set({
        fields: { ...fields, phone: formatted },
        twilioPhone: formatted,
        twilioPhonePreFilled: true,
        phoneVerified: false,
      })
    }
  },

  setPhoneVerified: (verified) => set({ phoneVerified: verified }),

  setBallpark: (value) => set({ ballpark: value }),

  reset: () => {
    set({
      fields: { ...INITIAL_FIELDS },
      userEditedFields: new Set<string>(),
      lockedFields: new Set<string>(),
      recentlyChangedFields: new Set<string>(),
      additionalContacts: [],
      additionalMarkets: [],
      primaryInquiry: marketDraft(INITIAL_FIELDS),
      draftEpoch: get().draftEpoch + 1,
      activeContactIndex: 0,
      activeMarketIndex: 0,
      confirmedLeadType: null,
      confirmedDecisionMakers: {},
      confirmedBoardTypes: {},
      confirmedDurations: {},
      confirmedSendOver: {},
      twilioPhone: '',
      twilioPhonePreFilled: false,
      phoneVerified: false,
      ballpark: '',
    })
  },

  clearRecentlyChanged: () => {
    set({ recentlyChangedFields: new Set<string>() })
  },
}))

export const selectField =
  <K extends FormFieldKey>(field: K) =>
  (state: FormStore) =>
    state.fields[field]

export const selectFields =
  <K extends FormFieldKey>(fields: K[]) =>
  (state: FormStore) => {
    const result: Partial<BillboardFormData> = {}
    for (const field of fields) {
      result[field] = state.fields[field]
    }
    return result as Pick<BillboardFormData, K>
  }

export const selectIsRecentlyChanged = (field: string) => (state: FormStore) =>
  state.recentlyChangedFields.has(field)

export const selectPhoneVerified = (state: FormStore) => state.phoneVerified

export const selectIsFieldLocked = (field: string) => (state: FormStore) =>
  state.lockedFields.has(field)

export const selectIsUserEdited = (field: string) => (state: FormStore) =>
  state.userEditedFields.has(field)

export const selectCurrentMarket = (state: FormStore) => {
  if (state.activeMarketIndex === 0) {
    return {
      targetCity: state.fields.targetCity ?? '',
      state: state.fields.state ?? '',
      targetArea: state.fields.targetArea ?? '',
      startMonth: state.fields.startMonth ?? '',
      campaignLength: Array.isArray(state.fields.campaignLength)
        ? state.fields.campaignLength
        : state.fields.campaignLength
          ? [state.fields.campaignLength]
          : [],
      boardType: state.fields.boardType ?? '',
    }
  }
  return (
    state.additionalMarkets[state.activeMarketIndex - 1] ?? {
      targetCity: '',
      state: '',
      targetArea: '',
      startMonth: '',
      campaignLength: [],
      boardType: '',
    }
  )
}

export const selectCurrentContact = (state: FormStore) => {
  if (state.activeContactIndex === 0) {
    return {
      id: 'primary',
      name: state.fields.name ?? '',
      position: state.fields.position ?? '',
      phone: state.fields.phone ?? '',
      email: state.fields.email ?? '',
      decisionMaker: state.fields.decisionMaker ?? '',
      sendOver: (Array.isArray(state.fields.sendOver)
        ? state.fields.sendOver
        : []
      ).filter(
        (s): s is 'Avails' | 'Panel Info' | 'Planning Rates' => s !== undefined,
      ),
    }
  }
  return (
    state.additionalContacts[state.activeContactIndex - 1] ?? {
      id: '',
      name: '',
      position: '',
      phone: '',
      email: '',
      decisionMaker: '',
      sendOver: [],
    }
  )
}
