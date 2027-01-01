// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { createLiveCallTranscription } from '@/packages/call-transcription/live'

const mocks = vi.hoisted(() => ({
  callActive: true,
  availability: 'available',
  incomingCall: null as { parameters: { From: string } } | null,
  submit: vi.fn(),
  failExtraction: vi.fn(),
  finishExtraction: vi.fn(),
  cleanup: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  clear: vi.fn(),
  closeSidebar: vi.fn(),
  closeMobileSidebar: vi.fn(),
  interimTranscript: 'Near Denver',
  transcripts: [
    {
      id: '1',
      text: 'Looking for billboards.',
      speaker: 'caller' as const,
      timestamp: Date.parse('2026-09-24T14:35:00Z'),
    },
  ],
}))
vi.mock('next/dynamic', () => ({ default: () => () => null }))
vi.mock('@/hooks/useWorkerStatus', () => ({
  useWorkerStatus: () => ({ status: mocks.availability }),
}))
vi.mock('@/components/providers/TwilioProvider', () => ({
  useTwilioContext: () => ({
    status: 'Ready',
    callActive: mocks.callActive,
    twilioReady: true,
    incomingCall: mocks.incomingCall,
    onCallAccepted: mocks.start,
    onCallDisconnected: mocks.stop,
    microphoneStatus: 'connected',
  }),
}))
function extractionFixture() {
  const call = createLiveCallTranscription()
  for (const { text, ...turn } of mocks.transcripts) {
    call.appendTurn({ ...turn, rawText: text })
  }
  const { formatted, extractionReady } = call.getSnapshot()
  return { formatted, extractionReady }
}

vi.mock('@/packages/call-transcription/live', { spy: true })
vi.mock('@/hooks/useOpenAITranscription', () => ({
  useOpenAITranscription: vi.fn(() => ({
    startTranscription: vi.fn(),
    transcripts: mocks.transcripts,
    ...extractionFixture(),
    partialTranscripts: mocks.interimTranscript.trim()
      ? [
          {
            id: 'live-caller',
            text: mocks.interimTranscript,
            speaker: 'caller',
            isFinal: false,
            timestamp: 1,
          },
          {
            id: 'live-agent',
            text: 'Which part of Denver?',
            speaker: 'agent',
            isFinal: false,
            timestamp: 2,
          },
        ]
      : [],
    interimTranscript: mocks.interimTranscript,
    interimSpeaker: 'caller',
    clearTranscripts: mocks.clear,
  })),
}))
vi.mock('@ai-sdk/react', () => ({
  experimental_useObject: ({
    onError,
    onFinish,
  }: {
    onError: () => void
    onFinish: (result: { object: { confidence: { overall: number } } }) => void
  }) => ({
    stop: mocks.cleanup,
    submit: (input: { transcript: string }) => {
      mocks.failExtraction.mockImplementation(onError)
      mocks.finishExtraction.mockImplementation((fields = {}) =>
        onFinish({ object: { ...fields, confidence: { overall: 83 } } }),
      )
      mocks.submit(input)
    },
  }),
}))
vi.mock('@/hooks/useAutoLogout', () => ({ useAutoLogout: vi.fn() }))
vi.mock('@/hooks/useMockupSession', () => ({ useMockupSession: vi.fn() }))
vi.mock('@/components/mockup/ArtMockupWizard', () => ({
  ArtMockupWizard: () => <h2>Creative Studio</h2>,
}))
vi.mock('@/components/sales-call', async () => ({
  LeadForm: () => <input aria-label="Lead name" defaultValue="Alpine" />,
  PricingPanel: (await import('./sales-call/PricingPanel')).PricingPanel,
  InventoryExplorerPanel: () => null,
  TranscriptView: (await import('./sales-call/TranscriptView')).TranscriptView,
}))
vi.mock('@/components/ui/sidebar', () => ({
  useSidebar: () => ({
    setOpen: mocks.closeSidebar,
    setOpenMobile: mocks.closeMobileSidebar,
  }),
  SidebarGroup: ({ children }: { children: React.ReactNode }) => (
    <nav>{children}</nav>
  ),
  SidebarGroupLabel: ({ children }: { children: React.ReactNode }) => (
    <span>{children}</span>
  ),
  SidebarGroupContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  SidebarMenu: ({ children }: { children: React.ReactNode }) => (
    <ul>{children}</ul>
  ),
  SidebarMenuItem: ({ children }: { children: React.ReactNode }) => (
    <li>{children}</li>
  ),
  SidebarMenuButton: ({
    children,
    onClick,
  }: {
    children: React.ReactNode
    onClick?: () => void
  }) => <button onClick={onClick}>{children}</button>,
}))

import SalesCallTranscriber from './SalesCallTranscriber'
import { PricingPanel } from './sales-call/PricingPanel'
import { NavMain } from './nav-main'
import { NavDocuments } from './nav-documents'
import { useDashboardStore } from '@/stores/dashboardStore'
import { useFormStore } from '@/stores/formStore'
import { useMockupStore } from '@/stores/mockupStore'
import * as toasts from '@/lib/error-handling'
import { marketPricing } from '@/lib/market-pricing'
import { useOpenAITranscription } from '@/hooks/useOpenAITranscription'
import { useAutoLogout } from '@/hooks/useAutoLogout'

it('shows worker availability with and without a formatted caller number', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  const root = createRoot(container)
  const render = () =>
    act(async () =>
      root.render(<SalesCallTranscriber sessionIssuedAt={Date.now() / 1000} />),
    )
  mocks.callActive = false
  try {
    mocks.availability = 'unavailable'
    await render()
    expect(container.textContent).toContain('Phone')
    expect(
      container
        .querySelector('[aria-label="Away"]')
        ?.classList.contains('bg-yellow-500'),
    ).toBe(true)
    mocks.incomingCall = { parameters: { From: '+12145550148' } }
    mocks.availability = 'available'
    await render()
    expect(container.textContent).toContain('(214) 555-0148')
    expect(
      container
        .querySelector('[aria-label="Available"]')
        ?.classList.contains('bg-green-500'),
    ).toBe(true)
    mocks.incomingCall = { parameters: { From: '+442079460123' } }
    await render()
    expect(container.textContent).toContain('+442079460123')
  } finally {
    await act(async () => root.unmount())
    mocks.callActive = true
    mocks.availability = 'available'
    mocks.incomingCall = null
    vi.unstubAllGlobals()
  }
})

it('prices a two-speaker call live and includes the late caller budget in the Nutshell draft', async () => {
  const real = await vi.importActual<
    typeof import('@/hooks/useOpenAITranscription')
  >('@/hooks/useOpenAITranscription')
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const render = () =>
    act(async () =>
      root.render(<SalesCallTranscriber sessionIssuedAt={Date.now() / 1000} />),
    )
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })
  const channels: ((event: unknown) => void)[] = []
  let dropRep!: () => void
  const call = createLiveCallTranscription({
    connect: async ({ receive, speaker, disconnected }) => {
      if (speaker === 'agent') dropRep = disconnected
      channels.push(receive)
      return () => undefined
    },
    monitor: () => () => 0,
  })
  const stream = { getAudioTracks: () => [{}] } as unknown as MediaStream
  const complete = (speaker: number, item_id: string, transcript: string) =>
    act(() => {
      channels[speaker]({
        type: 'conversation.item.input_audio_transcription.completed',
        item_id,
        transcript,
      })
    })
  vi.mocked(createLiveCallTranscription).mockReturnValueOnce(call)
  vi.mocked(useOpenAITranscription).mockImplementation(
    real.useOpenAITranscription,
  )
  mocks.submit.mockClear()
  useFormStore.getState().reset()
  useDashboardStore.getState().setActiveTab('form')
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        context: '4-Week Price Range: $2,500 - $9,500',
        pricing: {
          source: 'four_week',
          ranges: [{ label: '4-Week Range', text: '$2,500 - $9,500' }],
        },
        receipt: 'dallas',
      }),
    )
    .mockResolvedValueOnce(Response.json({}, { status: 400 }))
  vi.stubGlobal('fetch', fetcher)
  const market = { targetCity: 'Dallas', state: 'TX' }
  const budget = 'Our monthly budget is five thousand dollars.'
  try {
    await render()
    await act(async () => call.start({ caller: stream, agent: stream }))
    complete(1, 'rep', 'Which city are you interested in?')
    await advance(100)
    complete(
      0,
      'market',
      'I need a digital billboard in Dallas, Texas for three months.',
    )
    await advance(500)
    expect(mocks.submit).toHaveBeenCalledWith({
      transcript: expect.stringMatching(
        /Sales Rep: Which city.*\nCaller: .*Dallas/,
      ),
    })
    act(() => {
      mocks.finishExtraction(market)
    })
    await advance(300)
    expect(container.textContent).toContain('$2,500 - $9,500')
    complete(1, 'question', 'What is your monthly budget?')
    act(dropRep)
    act(() =>
      channels[0]({
        type: 'conversation.item.input_audio_transcription.delta',
        item_id: 'budget',
        delta: 'Our monthly',
      }),
    )
    mocks.callActive = false
    act(() => call.stop())
    await render()
    await advance(3500)
    expect(mocks.submit).toHaveBeenCalledTimes(1)
    const button = (label: string) => {
      const match = Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent === label,
      )
      if (!match) throw new Error(`Missing button: ${label}`)
      return match
    }
    const submit = button('Nutshell')
    await act(async () => submit.click())
    expect(fetcher.mock.lastCall?.[0]).not.toBe('/api/nutshell/create-lead')
    expect(submit.disabled).toBe(true)
    complete(0, 'budget', budget)
    await advance(500)
    expect(fetcher.mock.lastCall?.[0]).not.toBe('/api/nutshell/create-lead')
    expect(mocks.submit).toHaveBeenCalledTimes(2)
    expect(mocks.submit).toHaveBeenLastCalledWith({
      transcript: expect.stringContaining(budget),
    })
    await act(async () => {
      mocks.failExtraction()
    })
    await advance(500)
    expect(fetcher.mock.lastCall?.[0]).not.toBe('/api/nutshell/create-lead')
    expect(mocks.submit).toHaveBeenCalledTimes(3)
    act(() => {
      mocks.finishExtraction({ ...market, notes: budget })
    })
    await advance(2500)
    expect(mocks.submit).toHaveBeenCalledTimes(3)
    expect(
      fetcher.mock.calls.filter(([url]) => url === '/api/nutshell/create-lead'),
    ).toHaveLength(1)
    expect(fetcher.mock.lastCall?.[0]).toBe('/api/nutshell/create-lead')
    expect(JSON.parse(fetcher.mock.lastCall?.[1].body)).toMatchObject({
      notes: budget,
      measuredLines: [true, true, true, true],
      affectedSpeakers: ['Sales Rep'],
      transcript: `Sales Rep: Which city are you interested in?\nCaller: I need a digital billboard in Dallas, Texas for three months.\nSales Rep: What is your monthly budget?\nCaller: ${budget}`,
      marketInquiries: [{ receipt: 'dallas' }],
    })
    fetcher.mockResolvedValueOnce(
      Response.json({
        leadId: 42,
        noteDelivery: { state: 'rejected' },
      }),
    )
    await act(async () => submit.click())
    expect(container.textContent).not.toMatch(/Copy note|Retry note|Check note/)
    expect(vi.mocked(useAutoLogout).mock.lastCall?.[1]).toBe(false)
    expect(call.getSnapshot().formatted).toBe('')
    act(() =>
      call.appendTurn({
        id: 'filtered',
        speaker: 'caller',
        timestamp: Date.now(),
        rawText: '###',
      }),
    )
    await render()
    fetcher.mockResolvedValueOnce(
      Response.json({
        leadId: 43,
        noteDelivery: { state: 'unknown' },
      }),
    )
    await act(async () => button('Nutshell').click())
    expect(JSON.parse(fetcher.mock.lastCall?.[1].body)).toMatchObject({
      transcript: '',
      allQuarantined: true,
    })
    expect(container.textContent).not.toMatch(/Copy note|Retry note|Check note/)
    expect(fetcher.mock.calls.map(([url]) => url)).not.toContain(
      '/api/nutshell/recover-note',
    )
  } finally {
    await act(async () => root.unmount())
    container.remove()
    vi.mocked(useOpenAITranscription).mockReset()
    mocks.callActive = true
    useFormStore.getState().reset()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('extracts each successful live transcript once, then runs the final pass', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const original = mocks.transcripts
  const container = document.createElement('div')
  const root = createRoot(container)
  const render = () =>
    act(async () =>
      root.render(<SalesCallTranscriber sessionIssuedAt={Date.now() / 1000} />),
    )
  const tick = () =>
    act(() => {
      vi.advanceTimersByTime(1500)
    })
  const finish = () =>
    act(() => {
      mocks.finishExtraction()
    })
  mocks.submit.mockClear()
  mocks.transcripts = [
    { ...original[0], text: 'We need a digital billboard.' },
    { ...original[0], id: '2', text: 'Near the airport in Denver.' },
  ]
  try {
    await render()
    for (let i = 0; i < 5; i++) {
      act(() => {
        vi.advanceTimersByTime(100)
      })
      await render()
    }
    expect(mocks.submit).toHaveBeenCalledTimes(1)
    expect(mocks.submit).toHaveBeenCalledWith({
      transcript:
        'Caller: We need a digital billboard.\nCaller: Near the airport in Denver.',
    })
    const status = container.querySelector('[aria-label="Call status"]')
    expect(status?.textContent).toBe('Updating lead')
    finish()
    await render()
    tick()
    expect(status?.textContent).toBe('Lead updated')
    expect(mocks.submit).toHaveBeenCalledTimes(1)
    mocks.transcripts = [
      ...mocks.transcripts,
      { ...original[0], id: '3', text: 'Start in April.' },
    ]
    await render()
    tick()
    expect(mocks.submit).toHaveBeenCalledTimes(2)
    expect(mocks.submit).toHaveBeenLastCalledWith({
      transcript: expect.stringContaining('Start in April.'),
    })
    finish()
    mocks.callActive = false
    await render()
    tick()
    finish()
    tick()
    expect(mocks.submit).toHaveBeenCalledTimes(3)
  } finally {
    await act(async () => root.unmount())
    mocks.transcripts = original
    mocks.callActive = true
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it.each([1, 3])(
  'sends the latest transcript once after live attempt %i fails during hangup',
  async (attempt) => {
    vi.useFakeTimers()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const original = mocks.transcripts
    const root = createRoot(document.createElement('div'))
    const render = () =>
      act(async () =>
        root.render(
          <SalesCallTranscriber sessionIssuedAt={Date.now() / 1000} />,
        ),
      )
    mocks.submit.mockClear()
    const tick = () =>
      act(() => {
        vi.advanceTimersByTime(500)
      })
    mocks.transcripts = [
      {
        ...original[0],
        text: 'We need a digital billboard near the airport in Denver for three months.',
      },
    ]
    try {
      await render()
      tick()
      for (let i = 1; i < attempt; i++) {
        act(() => {
          mocks.failExtraction()
        })
        tick()
      }
      mocks.callActive = false
      await render()
      tick()
      expect(mocks.submit).toHaveBeenCalledTimes(attempt)
      mocks.transcripts = [
        ...mocks.transcripts,
        { ...original[0], id: '2', text: 'Start in April.' },
      ]
      await render()
      act(() => {
        mocks.failExtraction()
      })
      tick()
      expect(mocks.submit).toHaveBeenLastCalledWith({
        transcript: expect.stringContaining('Start in April.'),
      })
      act(() => {
        mocks.failExtraction()
      })
      await render()
      tick()
      expect(mocks.submit).toHaveBeenCalledTimes(attempt + 1)
    } finally {
      await act(async () => root.unmount())
      mocks.transcripts = original
      vi.useRealTimers()
      mocks.callActive = true
      vi.unstubAllGlobals()
    }
  },
)

it('requests pricing once, 300 ms after the last market edit', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const fetcher = vi.fn().mockResolvedValue(Response.json({ context: '' }))
  vi.stubGlobal('fetch', fetcher)
  const store = useFormStore.getState()
  store.reset()
  const root = createRoot(document.createElement('div'))
  try {
    act(() => root.render(<PricingPanel />))
    act(() => store.updateFromAI({ targetCity: 'Denver', state: 'CO' }))
    vi.advanceTimersByTime(200)
    act(() => store.updateMarketField(0, 'targetCity', 'Boulder'))
    vi.advanceTimersByTime(299)
    expect(fetcher).not.toHaveBeenCalled()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toMatchObject({
      inquiry: { city: 'Boulder', state: 'CO' },
    })
  } finally {
    act(() => root.unmount())
    store.reset()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('keeps each price receipt and campaign with its draft after reordering', () => {
  const quote = (city: string, range: string) =>
    marketPricing(`${city}, CO`, {
      id: 1,
      city,
      state: 'CO',
      market: null,
      four_week_range: range,
      market_range: null,
      general_range: null,
    })
  const store = useFormStore.getState()
  store.reset()
  try {
    store.updateFromAI({
      targetArea: 'Denver',
      startMonth: '2027-01',
      campaignLength: ['3 months'],
      boardType: 'Digital',
    })
    store.addMarket()
    store.updateMarketField(1, 'targetArea', 'Boulder')
    store.updateMarketField(1, 'startMonth', '2027-05')
    store.updateMarketField(1, 'campaignLength', ['6 months'])
    store.updateMarketField(1, 'boardType', 'Static')
    const [boulder] = useFormStore.getState().additionalMarkets
    store.removeMarket(1)
    store.addMarket()
    store.updateMarketField(1, 'targetArea', 'Aspen')
    const [aspen] = useFormStore.getState().additionalMarkets
    useFormStore.setState({ additionalMarkets: [boulder, aspen] })
    const pending = { ...aspen.inquiry, status: 'pending' as const }
    store.replaceInquiry(aspen.inquiry, pending)
    store.replaceInquiry(boulder.inquiry, {
      ...boulder.inquiry,
      status: 'available',
      pricing: quote('Boulder', '$1,700 - $2,000'),
      receipt: 'signed-$1700',
    })
    useFormStore.setState(({ additionalMarkets }) => ({
      additionalMarkets: [...additionalMarkets].reverse(),
    }))
    store.replaceInquiry(pending, {
      ...pending,
      status: 'available',
      pricing: quote('Aspen', '$9,500 - $12,000'),
      receipt: 'signed-$9500',
    })
    expect(
      useFormStore
        .getState()
        .additionalMarkets.map(({ targetArea, inquiry }) => [
          targetArea,
          inquiry.pricing?.ranges[0].low,
        ]),
    ).toEqual([
      ['Aspen', '9500'],
      ['Boulder', '1700'],
    ])
    expect(store.getMarketInquiries()).toMatchObject([
      {
        primary: true,
        area: 'Denver',
        startMonth: '2027-01',
        campaignLength: ['3 months'],
        boardType: 'Digital',
      },
      { id: aspen.inquiry.id, area: 'Aspen', receipt: 'signed-$9500' },
      {
        id: boulder.inquiry.id,
        area: 'Boulder',
        receipt: 'signed-$1700',
        startMonth: '2027-05',
        campaignLength: ['6 months'],
        boardType: 'Static',
      },
    ])
  } finally {
    store.reset()
  }
})

it('submits retained targets and receipts only, ignoring superseded lookups and clearing on local capture gaps', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const toast = vi
    .spyOn(toasts, 'showSuccessToast')
    .mockImplementation(() => undefined)
  const warning = vi
    .spyOn(toasts, 'showErrorToast')
    .mockImplementation(() => undefined)
  const store = useFormStore.getState()
  store.reset()
  store.updateFromAI({ targetCity: 'Denver', state: 'CO' })
  store.setBallpark('$0')
  useDashboardStore.getState().setActiveTab('form')
  const root = createRoot(
    document.body.appendChild(document.createElement('div')),
  )
  const quote = (receipt: string, text: string) =>
    Response.json({
      context: `4-Week Price Range: ${text}`,
      pricing: {
        source: 'four_week',
        ranges: [{ label: '4-Week Range', text }],
      },
      receipt,
    })
  let finish!: (response: Response) => void
  const stale = new Promise<Response>((resolve) => {
    finish = resolve
  })
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(quote('primary', '$1 - $2'))
    .mockReturnValueOnce(stale)
    .mockResolvedValueOnce(quote('second', '$3 - $4'))
    .mockResolvedValueOnce(Response.json({}, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ leadId: 42, captureGap: true }))
  vi.stubGlobal('fetch', fetcher)
  const tick = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(810)
    })
  try {
    await act(async () =>
      root.render(<SalesCallTranscriber sessionIssuedAt={Date.now() / 1000} />),
    )
    await tick()
    await act(async () => {
      store.addMarket()
      store.updateMarketField(1, 'targetArea', 'Boulder')
    })
    await tick()
    await act(async () => {
      store.removeMarket(1)
      store.addMarket()
      store.updateMarketField(1, 'targetArea', 'Boulder')
    })
    await tick()
    await act(async () => finish(quote('stale', '$9 - $10')))
    expect(document.body.textContent).toContain('$3 - $4')
    await act(async () => store.setActiveMarketIndex(0))
    expect(document.body.textContent).toContain('$1 - $2')
    const submit = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent === 'Nutshell',
    )!
    await act(async () => submit.click())
    const body = (index: number) =>
      JSON.parse(fetcher.mock.calls[index][1].body)
    expect(body(0)).not.toHaveProperty('transcript')
    expect(document.body.textContent).not.toContain('Caller budget:')
    expect(body(3)).not.toHaveProperty('budget')
    expect(body(3)).toMatchObject({
      ballpark: '$0',
      marketInquiries: [
        {
          id: body(0).inquiry.id,
          primary: true,
          city: 'Denver',
          status: 'available',
          receipt: 'primary',
        },
        {
          id: body(2).inquiry.id,
          primary: false,
          area: 'Boulder',
          receipt: 'second',
        },
      ],
    })
    expect(body(2).inquiry.id).not.toBe(body(1).inquiry.id)
    expect(body(3).marketInquiries[0]).not.toHaveProperty('pricing')
    await act(async () => store.updateMarketField(1, 'targetArea', 'Aspen'))
    await act(async () => submit.click())
    expect(body(4).marketInquiries[1]).toMatchObject({
      area: 'Aspen',
      status: 'unpriced',
    })
    expect(body(4).marketInquiries[1]).not.toHaveProperty('receipt')
    expect(toast).toHaveBeenCalledWith('Lead created')
    expect(useFormStore.getState().additionalMarkets).toHaveLength(0)
    await tick()
    expect(fetcher).toHaveBeenCalledTimes(5)
    const late = Promise.withResolvers<Response>()
    fetcher
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({}, { status: 400 }))
    await act(async () => store.updateField('targetArea', 'Aspen'))
    await tick()
    await act(async () =>
      mocks.start.mock.lastCall![0]({ parameters: { CallSid: 'new' } }),
    )
    await act(async () => store.updateField('targetArea', 'Aspen'))
    await act(async () => late.resolve(quote('old-call', '$8 - $9')))
    await act(async () => submit.click())
    const [current] = body(7).marketInquiries
    expect(current).toMatchObject({ area: 'Aspen', status: 'unpriced' })
    expect(current.id).not.toBe(body(5).inquiry.id)
    expect(body(7)).not.toHaveProperty('budget')
    fetcher.mockRejectedValueOnce(new Error('response lost'))
    await act(async () => submit.click())
    expect(warning).toHaveBeenLastCalledWith('Connection to Nutshell failed')
  } finally {
    await act(async () => root.unmount())
    document.body.replaceChildren()
    store.reset()
    toast.mockRestore()
    warning.mockRestore()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('keeps the lead and Nutshell submission beside Studio with Google Map and Inventory Explorer', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const fetcher = vi
    .fn()
    .mockResolvedValue(
      Response.json({ error: 'Complete the required fields' }, { status: 400 }),
    )
  vi.stubGlobal('fetch', fetcher)
  useDashboardStore.getState().setActiveTab('form')
  useFormStore.getState().updateField('entityName', 'Alpine')
  useMockupStore.getState().clear()
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () =>
      root.render(<SalesCallTranscriber sessionIssuedAt={Date.now() / 1000} />),
    )
    const tools = container.querySelector(
      '[role="tablist"][aria-label="Lead tools"]',
    )
    expect(tools).not.toBeNull()
    const tabs = Array.from(
      tools!.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    )
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'Pricing',
      'Google Map',
      'Inventory Explorer',
      'Creative Studio',
    ])
    const studio = tabs.find((tab) => tab.textContent === 'Creative Studio')!
    await act(async () =>
      studio.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      ),
    )
    expect(studio.getAttribute('aria-selected')).toBe('true')
    expect(
      container
        .querySelector('[aria-label="Lead name"]')
        ?.closest('[role="tabpanel"]')
        ?.getAttribute('data-state'),
    ).toBe('active')
    const submit = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Nutshell',
    )!
    await act(async () => submit.click())
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).not.toHaveProperty(
      'mockupImage',
    )
    const image = {
      id: '12345678-1234-4123-8123-123456789abc',
      advertiser: 'Alpine',
      dataUrl: 'data:image/jpeg;base64,/9j/2Q==',
      receipt: 'signed',
    }
    await act(async () => useMockupStore.getState().update({ image }))
    await act(async () => submit.click())
    expect(fetcher.mock.calls[1][0]).toBe('/api/nutshell/create-lead')
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toMatchObject({
      entityName: 'Alpine',
      mockupImage: image,
    })
  } finally {
    await act(async () => root.unmount())
    container.remove()
    useFormStore.getState().reset()
    useMockupStore.getState().clear()
    vi.unstubAllGlobals()
  }
})

it('opens the live transcript from the sidebar without clearing the lead or leaving the call', async () => {
  vi.clearAllMocks()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () =>
      root.render(
        <>
          <NavMain items={[]} />
          <NavDocuments items={[]} />
          <SalesCallTranscriber sessionIssuedAt={Date.now() / 1000} />
        </>,
      ),
    )
    const tabs = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    )
    expect(tabs.some((tab) => tab.textContent?.includes('Transcript'))).toBe(
      false,
    )
    expect(
      tabs.some((tab) => tab.textContent?.includes('Creative Studio')),
    ).toBe(true)
    const lead = container.querySelector<HTMLInputElement>(
      '[aria-label="Lead name"]',
    )!
    lead.value = 'Unsaved lead'
    const transcript = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((button) => button.textContent === 'Transcript')!
    expect(transcript).toBeDefined()
    expect(transcript.closest('nav')?.textContent).toMatch(/^HistoryTranscript/)
    expect(transcript.closest('nav')?.textContent).not.toContain(
      'No transcript',
    )
    expect(transcript.parentElement?.querySelector('time')?.dateTime).toBe(
      '2026-09-24T14:35:00.000Z',
    )
    await act(async () => transcript.click())
    const panel = container.querySelector(
      '[role="tabpanel"][aria-label="Transcript"][data-state="active"]',
    )!
    expect(panel.textContent).toContain('Looking for billboards.')
    expect(panel.textContent).toContain('Near Denver')
    expect(panel.textContent).toContain('Which part of Denver?')
    expect(panel.textContent).toContain('Sales Rep')
    expect(mocks.closeSidebar).toHaveBeenCalledWith(false)
    expect(mocks.closeMobileSidebar).toHaveBeenCalledWith(false)
    await act(async () => {
      const form = tabs.find((tab) => tab.textContent?.includes('Lead Form'))!
      form.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      )
    })
    expect(lead.closest('[role="tabpanel"]')?.getAttribute('data-state')).toBe(
      'active',
    )
    expect(container.querySelector('[aria-label="Lead name"]')).toBe(lead)
    expect(lead.value).toBe('Unsaved lead')
    expect(mocks.clear).not.toHaveBeenCalled()
    expect(mocks.cleanup).not.toHaveBeenCalled()
  } finally {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
})

it('shows no transcript for empty text, shows live text, and removes the button after clearing', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalTranscripts = mocks.transcripts
  const originalInterim = mocks.interimTranscript
  mocks.transcripts = [{ ...originalTranscripts[0], text: '  \n ' }]
  mocks.interimTranscript = ' '
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const render = () =>
    root.render(
      <>
        <NavDocuments items={[]} />
        <SalesCallTranscriber sessionIssuedAt={Date.now() / 1000} />
      </>,
    )
  try {
    await act(async () => render())
    expect(container.querySelector('nav')?.textContent).toContain(
      'No transcript yet',
    )
    expect(container.querySelector('nav button')).toBeNull()
    expect(container.querySelector('nav time')).toBeNull()
    mocks.interimTranscript = 'A live caller answer'
    await act(async () => render())
    expect(container.querySelector('nav button')?.textContent).toBe(
      'Transcript',
    )
    expect(container.querySelector('nav time')).not.toBeNull()
    mocks.interimTranscript = ''
    mocks.transcripts = []
    await act(async () => render())
    expect(container.querySelector('nav')?.textContent).toContain(
      'No transcript yet',
    )
    expect(container.querySelector('nav button')).toBeNull()
    expect(container.querySelector('nav time')).toBeNull()
  } finally {
    await act(async () => root.unmount())
    container.remove()
    mocks.transcripts = originalTranscripts
    mocks.interimTranscript = originalInterim
    vi.unstubAllGlobals()
  }
})
