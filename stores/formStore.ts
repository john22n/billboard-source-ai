import { create } from 'zustand'
import type { CallIntakeLead as BillboardFormData } from '@/types/lead-intake'
import type { MarketPricing, MarketTarget } from '@/lib/market-pricing'

// Re-export the type so other files can import from store
export type { CallIntakeLead as BillboardFormData } from '@/types/lead-intake'

// LeadSentiment type (from your types/sales-call)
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
  status: 'unpriced' | 'pending' | 'available' | 'no_match' | 'failed'
  receipt?: string
  context?: string
  pricing?: MarketPricing
  views?: string
}

function hasTarget({ city, state, area }: Omit<MarketTarget, 'id'>) {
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
  const retained =
    previous && hasTarget(previous) && hasTarget({ city, state, area })
  return {
    city,
    state,
    area,
    id: retained ? previous.id : crypto.randomUUID(),
    requestedAt: retained ? previous.requestedAt : new Date().toISOString(),
    status: 'unpriced',
  }
}

type FormFieldKey = keyof BillboardFormData

// Fields that should ALWAYS update from AI (not locked)
const ALWAYS_UPDATE_FIELDS: FormFieldKey[] = ['notes']

// Fields to skip entirely (metadata, not user-facing)
const SKIP_FIELDS: string[] = ['confidence']

interface FormStore {
  // ✅ Form field values
  fields: BillboardFormData

  // ✅ Track which fields were edited by user (won't be overwritten by AI)
  userEditedFields: Set<string>

  // ✅ Track which fields are locked (filled by AI or user - won't be overwritten)
  lockedFields: Set<string>

  // ✅ Track which fields just changed (for animations/effects)
  recentlyChangedFields: Set<string>

  // ✅ Additional contacts and markets
  additionalContacts: ContactData[]
  additionalMarkets: (MarketData & { inquiry: Inquiry })[]
  primaryInquiry: Inquiry
  draftEpoch: number
  replaceInquiry: (previous: Inquiry, next: Inquiry) => void
  getMarketInquiries: () => (MarketTarget &
    Pick<Inquiry, 'status' | 'requestedAt' | 'receipt'> & {
      primary: boolean
    })[]

  // ✅ Active indices
  activeContactIndex: number
  activeMarketIndex: number

  // ✅ Confirmations (for button groups)
  confirmedLeadType: string | null
  confirmedDecisionMakers: { [contactIndex: number]: string | null }
  confirmedBoardTypes: { [marketIndex: number]: string | null }
  confirmedDurations: { [marketIndex: number]: string[] }
  confirmedSendOver: { [contactIndex: number]: string[] }

  // ✅ Twilio state
  twilioPhone: string
  twilioPhonePreFilled: boolean

  // ✅ Phone verification (AI extracted phone matches Twilio caller ID)
  phoneVerified: boolean

  // ✅ Ballpark
  ballpark: string

  // ============================================================================
  // ACTIONS
  // ============================================================================

  // Update a single field (user action) - locks the field
  updateField: (
    field: FormFieldKey,
    value: string | boolean | string[] | null,
  ) => void

  // Update from AI extraction (only updates unlocked fields, except notes)
  updateFromAI: (data: Partial<BillboardFormData>) => void

  // Get current form data snapshot
  getFormData: () => BillboardFormData

  // Lock/unlock field management
  lockField: (field: FormFieldKey) => void
  unlockField: (field: FormFieldKey) => void
  isFieldLocked: (field: FormFieldKey) => boolean

  // Contact management
  addContact: () => void
  removeContact: (index: number) => void
  updateContactField: (
    contactIndex: number,
    field: keyof ContactData,
    value: string | string[],
  ) => void
  setActiveContactIndex: (index: number) => void

  // Market management
  addMarket: () => void
  removeMarket: (index: number) => void
  updateMarketField: (
    marketIndex: number,
    field: keyof MarketData,
    value: string | string[],
  ) => void
  setActiveMarketIndex: (index: number) => void

  // Confirmation actions
  setConfirmedLeadType: (value: string | null) => void
  setConfirmedDecisionMaker: (
    contactIndex: number,
    value: string | null,
  ) => void
  setConfirmedBoardType: (marketIndex: number, value: string | null) => void
  setConfirmedDuration: (marketIndex: number, values: string[]) => void
  setConfirmedSendOver: (contactIndex: number, values: string[]) => void

  // Twilio actions
  setTwilioPhone: (phone: string) => void
  setTwilioPhonePreFilled: (value: boolean) => void
  prefillPhoneFromTwilio: (phone: string) => void

  // Phone verification
  setPhoneVerified: (verified: boolean) => void

  // Ballpark
  setBallpark: (value: string) => void

  // Reset everything
  reset: () => void

  // Clear recently changed (call after animation completes)
  clearRecentlyChanged: () => void
}

// ============================================================================
// INITIAL STATE
// ============================================================================

const INITIAL_FIELDS: BillboardFormData = {
  // Required fields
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
  // Optional fields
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

// ============================================================================
// HELPER: Check if a value is "empty" (null, undefined, empty string, empty array)
// ============================================================================

const isEmptyValue = (value: unknown): boolean => {
  if (value === null || value === undefined) return true
  if (typeof value === 'string' && value.trim() === '') return true
  if (Array.isArray(value) && value.length === 0) return true
  return false
}

// ============================================================================
// STORE
// ============================================================================

export const useFormStore = create<FormStore>()((set, get) => ({
  // Initial state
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

  // ✅ Update single field (user action) - marks field as user-edited AND locked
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

  // ✅ Update from AI - SMART MERGE with locking behavior
  // - Skips user-edited fields (user always wins)
  // - Skips locked fields IF the new value is the same/similar
  // - UPDATES locked fields IF the caller provided DIFFERENT info (correction/update)
  // - EXCEPT for 'notes' which always updates
  // - Locks fields after filling them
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

    // Helper to normalize phone numbers for comparison (last 10 digits only)
    const normalizePhone = (phone: string | null | undefined): string =>
      phone?.replace(/\D/g, '').slice(-10) || ''

    // Helper to normalize strings for comparison
    const normalizeString = (val: unknown): string => {
      if (typeof val === 'string') return val.trim().toLowerCase()
      return ''
    }

    // Helper to check if two values are meaningfully different
    const isDifferentValue = (
      currentVal: unknown,
      newVal: unknown,
    ): boolean => {
      // If current is empty, new value is different (it's new data)
      if (isEmptyValue(currentVal)) return true

      // String comparison
      if (typeof currentVal === 'string' && typeof newVal === 'string') {
        const currentNorm = normalizeString(currentVal)
        const newNorm = normalizeString(newVal)

        // Same value = not different
        if (currentNorm === newNorm) return false

        // New value is an expansion (e.g., "John" → "John Smith")
        if (
          newNorm.includes(currentNorm) &&
          newNorm.length > currentNorm.length
        ) {
          return true
        }

        // New value has more words (more complete info)
        const currentWords = currentNorm.split(/\s+/).filter(Boolean)
        const newWords = newNorm.split(/\s+/).filter(Boolean)
        if (newWords.length > currentWords.length) return true

        // Check for meaningful difference (not just minor rewording)
        // If less than 50% word overlap, consider it different (a correction)
        const overlap = currentWords.filter((w) => newWords.includes(w))
        if (
          currentWords.length > 0 &&
          overlap.length < currentWords.length * 0.5
        ) {
          return true
        }

        return false // Same or very similar
      }

      // Array comparison - check if new array has additional items
      if (Array.isArray(currentVal) && Array.isArray(newVal)) {
        const currentSet = new Set(
          currentVal.map((v) => String(v).toLowerCase()),
        )
        const newSet = new Set(newVal.map((v) => String(v).toLowerCase()))

        // Check if new array has items not in current
        for (const item of newSet) {
          if (!currentSet.has(item)) return true
        }
        return false // All items already present
      }

      // Boolean comparison
      if (typeof currentVal === 'boolean' && typeof newVal === 'boolean') {
        return currentVal !== newVal
      }

      // Default: consider different if not strictly equal
      return currentVal !== newVal
    }

    for (const [key, value] of Object.entries(data)) {
      const fieldKey = key as FormFieldKey

      // Skip metadata fields
      if (SKIP_FIELDS.includes(key)) continue

      // Skip if value is empty
      if (isEmptyValue(value)) continue

      // ✅ ALWAYS UPDATE these fields (like notes) - never lock them
      if (ALWAYS_UPDATE_FIELDS.includes(fieldKey)) {
        if (value !== null && value !== undefined) {
          ;(newFields as Record<string, unknown>)[key] = value
          changed.add(key)
        }
        continue
      }

      // ✅ Skip if user has edited this field (user always wins)
      if (userEditedFields.has(key)) {
        console.log(`🔒 Skipping ${key}: user-edited`)
        continue
      }

      // =========================================================================
      // PHONE FIELD SPECIAL HANDLING
      // =========================================================================
      if (key === 'phone') {
        // If Twilio phone is prefilled, NEVER overwrite it with AI extraction
        if (twilioPhonePreFilled) {
          // But still check for verification if AI extracted a valid phone
          if (value && typeof value === 'string' && value.trim()) {
            const extractedNormalized = normalizePhone(value)
            const twilioNormalized = normalizePhone(twilioPhone)

            if (twilioNormalized && extractedNormalized) {
              if (extractedNormalized === twilioNormalized) {
                set({ phoneVerified: true })
              }
            }
          }
          // ALWAYS skip updating the phone field when Twilio prefilled
          continue
        }
      }

      const currentValue = fields[fieldKey]

      // ✅ Check if field is locked
      if (lockedFields.has(key)) {
        // Only update if caller provided DIFFERENT info (correction/expansion)
        if (isDifferentValue(currentValue, value)) {
          console.log(
            `🔄 Updating locked field ${key}: caller provided different info`,
          )
          console.log(`   Old: "${currentValue}" → New: "${value}"`)
          ;(newFields as Record<string, unknown>)[key] = value
          changed.add(key)
        } else {
          console.log(`⏭️ Skipping ${key}: same/similar value`)
        }
        continue
      }

      // ✅ Field is not locked - fill it if empty or different
      if (isEmptyValue(currentValue) || isDifferentValue(currentValue, value)) {
        console.log(`✅ Filling ${key} with:`, value)
        ;(newFields as Record<string, unknown>)[key] = value
        changed.add(key)
        newLockedFields.add(key) // Lock the field after filling
      }
    }

    if (changed.size > 0) {
      console.log(`📝 Updated ${changed.size} fields:`, Array.from(changed))
      set({
        fields: newFields,
        primaryInquiry: marketDraft(newFields, get().primaryInquiry),
        lockedFields: newLockedFields,
        recentlyChangedFields: changed,
      })
    } else {
      console.log('📝 No fields updated (all same values or user-edited)')
    }
  },

  // ✅ Get snapshot of current form data
  getFormData: () => get().fields,

  // ✅ Lock/unlock field management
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

  // ✅ Contact management
  addContact: () => {
    const { additionalContacts } = get()
    if (additionalContacts.length >= 1) return // Max 1 additional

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
    if (index === 0) return // Can't remove primary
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
      // Primary contact - update main fields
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

      // Handle phone special case - clear verification when manually edited
      if (field === 'phone') {
        set({ twilioPhonePreFilled: false, phoneVerified: false })
      }
    } else {
      // Additional contact
      const { additionalContacts } = get()
      const additionalIndex = contactIndex - 1
      const updated = additionalContacts.map((contact, i) =>
        i === additionalIndex ? { ...contact, [field]: value } : contact,
      )
      set({ additionalContacts: updated })
    }
  },

  setActiveContactIndex: (index) => set({ activeContactIndex: index }),

  // ✅ Market management
  // Object identity fences in-flight responses even for edits from A to B and back to A.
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
    const { primaryInquiry, additionalMarkets } = get()
    return [primaryInquiry, ...additionalMarkets.map((m) => m.inquiry)]
      .filter(hasTarget)
      .map((m) => ({
        id: m.id,
        primary: m === primaryInquiry,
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
    if (additionalMarkets.length >= 1) return // Max 1 additional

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
    if (index === 0) return // Can't remove primary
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
      // Primary market - update main fields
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
      // Additional market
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

  // ✅ Confirmation actions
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

  // ✅ Twilio actions
  setTwilioPhone: (phone) => set({ twilioPhone: phone }),
  setTwilioPhonePreFilled: (value) => set({ twilioPhonePreFilled: value }),

  prefillPhoneFromTwilio: (phone) => {
    const { fields, userEditedFields } = get()
    // Only prefill if phone hasn't been edited and is empty
    if (!userEditedFields.has('phone') && !fields.phone) {
      // Normalize: strip +1 country code and format as (XXX) XXX-XXXX
      const digits = phone.replace(/^\+1/, '').replace(/\D/g, '')
      const formatted =
        digits.length === 10
          ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`
          : digits // Fallback to just digits if not 10 digits

      set({
        fields: { ...fields, phone: formatted },
        twilioPhone: formatted,
        twilioPhonePreFilled: true,
        phoneVerified: false, // Reset verification on new prefill
      })
    }
  },

  // ✅ Phone verification
  setPhoneVerified: (verified) => set({ phoneVerified: verified }),

  // ✅ Ballpark
  setBallpark: (value) => set({ ballpark: value }),

  // ✅ Reset everything (including locked fields)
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

  // ✅ Clear recently changed fields
  clearRecentlyChanged: () => {
    set({ recentlyChangedFields: new Set<string>() })
  },
}))

// ============================================================================
// SELECTORS - Use these to subscribe to specific fields only
// ============================================================================

// Select a single field value
export const selectField =
  <K extends FormFieldKey>(field: K) =>
  (state: FormStore) =>
    state.fields[field]

// Select multiple fields
export const selectFields =
  <K extends FormFieldKey>(fields: K[]) =>
  (state: FormStore) => {
    const result: Partial<BillboardFormData> = {}
    for (const field of fields) {
      result[field] = state.fields[field]
    }
    return result as Pick<BillboardFormData, K>
  }

// Check if a field was recently changed
export const selectIsRecentlyChanged = (field: string) => (state: FormStore) =>
  state.recentlyChangedFields.has(field)

// Phone verification selector
export const selectPhoneVerified = (state: FormStore) => state.phoneVerified

// ✅ Check if a field is locked (by user edit or AI fill)
export const selectIsFieldLocked = (field: string) => (state: FormStore) =>
  state.lockedFields.has(field)

// ✅ Check if a field was edited by user specifically
export const selectIsUserEdited = (field: string) => (state: FormStore) =>
  state.userEditedFields.has(field)

// Select current market data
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

// Select current contact data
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
