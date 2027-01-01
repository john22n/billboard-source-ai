'use client'

import {
  useRef,
  useState,
  useEffect,
  useEffectEvent,
  useMemo,
  useCallback,
} from 'react'
import dynamic from 'next/dynamic'
import { Mic, MicOff, X, type LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useBillboardFormExtraction } from '@/hooks/useBillboardFormExtraction'
import {
  useTwilioContext,
  type MicrophoneStatus,
} from '@/components/providers/TwilioProvider'
import { useOpenAITranscription } from '@/hooks/useOpenAITranscription'
import {
  InventoryExplorerPanel,
  LeadForm,
  PricingPanel,
  TranscriptView,
} from '@/components/sales-call'
import {
  dismissToasts,
  showSuccessToast,
  showErrorToast,
} from '@/lib/error-handling'
import { useFormStore } from '@/stores/formStore'
import { isAutoLogoutDue, useAutoLogout } from '@/hooks/useAutoLogout'
import { useMockupSession } from '@/hooks/useMockupSession'
import { useMockupStore } from '@/stores/mockupStore'
import { ArtMockupWizard } from '@/components/mockup/ArtMockupWizard'
import { useDashboardStore } from '@/stores/dashboardStore'
import { useAvailableWorkers } from '@/hooks/useAvailableWorkers'
import { useWorkerStatus } from '@/hooks/useWorkerStatus'
import { STATUS_CONFIG } from '@/components/WorkerStatusToggle'

type NutshellFormData = ReturnType<
  ReturnType<typeof useFormStore.getState>['getFormData']
>
type AdditionalContacts = ReturnType<
  typeof useFormStore.getState
>['additionalContacts']

function valueOrEmpty<T>(value: T) {
  return value || ''
}

function buildNutshellPayload(
  formData: NutshellFormData,
  ballpark: string,
  transcript: string,
  additionalContacts: AdditionalContacts,
) {
  return {
    mockupImage: useMockupStore.getState().state.image || undefined,
    name: valueOrEmpty(formData.name),
    phone: valueOrEmpty(formData.phone),
    email: valueOrEmpty(formData.email),
    position: valueOrEmpty(formData.position),
    website: valueOrEmpty(formData.website),
    decisionMaker: valueOrEmpty(formData.decisionMaker),
    typeName: valueOrEmpty(formData.typeName),
    businessName: valueOrEmpty(formData.businessName),
    entityName: valueOrEmpty(formData.entityName),
    billboardsBeforeYN: valueOrEmpty(formData.billboardsBeforeYN),
    billboardsBeforeDetails: valueOrEmpty(formData.billboardsBeforeDetails),
    billboardPurpose: valueOrEmpty(formData.billboardPurpose),
    accomplishDetails: valueOrEmpty(formData.accomplishDetails),
    targetAudience: valueOrEmpty(formData.targetAudience),
    targetCity: formData.targetCity?.trim() ?? '',
    state: formData.state?.trim() ?? '',
    targetArea: formData.targetArea?.trim() ?? '',
    marketInquiries: useFormStore.getState().getMarketInquiries(),
    startMonth: valueOrEmpty(formData.startMonth),
    campaignLength: valueOrEmpty(formData.campaignLength),
    boardType: valueOrEmpty(formData.boardType),
    hasMediaExperience: formData.hasMediaExperience,
    yearsInBusiness: valueOrEmpty(formData.yearsInBusiness),
    leadType: valueOrEmpty(formData.leadType),
    notes: valueOrEmpty(formData.notes),
    sendOver: formData.sendOver || [],
    ballpark: valueOrEmpty(ballpark),
    transcript: valueOrEmpty(transcript),
    additionalContacts: additionalContacts.map((contact) => ({
      name: contact.name,
      position: contact.position,
      phone: contact.phone,
      email: contact.email,
    })),
  }
}

type NutshellResult = {
  error?: string
  missingFields?: unknown
  leadId?: number
  imageAttachmentFailed?: boolean
  imageAttachmentReceipt?: string
}

type NutshellResponseActions = {
  updateSubmissionStatus: (status: 'success' | 'error') => void
  updateSubmissionMessage: (message: string) => void
  setValidationErrors: (errors: string[]) => void
  clearAll: () => void
}

function handleNutshellResponse(
  response: Response,
  result: NutshellResult,
  actions: NutshellResponseActions,
) {
  if (response.ok) {
    actions.updateSubmissionStatus('success')
    const message = result.imageAttachmentFailed
      ? 'Lead created; one or more images could not be attached. Retry or download them from Creative Studio. Do not resubmit the Lead Form.'
      : 'Lead created'
    actions.updateSubmissionMessage(message)
    showSuccessToast(message)
    actions.clearAll()
    return
  }

  actions.updateSubmissionStatus('error')
  actions.updateSubmissionMessage(result.error || 'Failed')
  if (result.missingFields && Array.isArray(result.missingFields)) {
    actions.setValidationErrors(result.missingFields)
  }
  showErrorToast(result.error || 'Failed to create lead')
}

const GoogleMapPanel = dynamic(
  () =>
    import('@/components/sales-call/GoogleMapPanel').then(
      (mod) => mod.GoogleMapPanel,
    ),
  {
    ssr: false,
    loading: () => (
      <div className="h-full flex items-center justify-center text-gray-500">
        Loading Google Maps...
      </div>
    ),
  },
)

type TwilioState = ReturnType<typeof useTwilioContext>
type TranscriptionState = ReturnType<typeof useOpenAITranscription>

type MicrophoneIndicatorProps = {
  status: MicrophoneStatus
  level: number
  label: string
  message: string | null
}

const MICROPHONE_STATUS_STYLES: Record<
  MicrophoneStatus,
  {
    label: string
    className: string
    icon: LucideIcon
    meterClassName: string
  }
> = {
  idle: {
    label: 'Mic standby',
    className: 'bg-white/10 border-white/20',
    icon: Mic,
    meterClassName: 'hidden',
  },
  checking: {
    label: 'Checking mic…',
    className: 'bg-amber-500/30 border-amber-200/40',
    icon: Mic,
    meterClassName: 'hidden',
  },
  connected: {
    label: 'Mic connected',
    className: 'bg-green-500/30 border-green-200/40',
    icon: Mic,
    meterClassName: 'flex',
  },
  muted: {
    label: 'Mic muted',
    className: 'bg-amber-500/30 border-amber-200/40',
    icon: MicOff,
    meterClassName: 'hidden',
  },
  warning: {
    label: 'Check mic audio',
    className: 'bg-amber-500/30 border-amber-200/40',
    icon: Mic,
    meterClassName: 'flex',
  },
  disconnected: {
    label: 'Mic disconnected',
    className: 'bg-red-500/40 border-red-200/50',
    icon: MicOff,
    meterClassName: 'hidden',
  },
}

function MicrophoneIndicator({
  status,
  level,
  label,
  message,
}: MicrophoneIndicatorProps) {
  const config = MICROPHONE_STATUS_STYLES[status]
  const MicrophoneIcon = config.icon
  const sourceLabel = label ? `${label}` : ''
  const description = [config.label, sourceLabel, message]
    .filter(Boolean)
    .join('. ')

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={description}
      title={description}
      className={`flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-2 text-xs font-medium ${config.className}`}
    >
      <MicrophoneIcon aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="hidden whitespace-nowrap lg:inline">{config.label}</span>
      <span
        aria-hidden="true"
        className={`${config.meterClassName} h-3 items-end gap-0.5 border-l border-white/30 pl-1.5 max-lg:hidden`}
      >
        {[1, 2, 3, 4].map((bar) => (
          <span
            key={bar}
            className={`w-0.5 rounded-full bg-white transition-opacity motion-reduce:transition-none ${bar <= level ? 'opacity-100' : 'opacity-30'}`}
            style={{ height: `${bar * 2 + 2}px` }}
          />
        ))}
      </span>
    </div>
  )
}

type CallHeaderProps = Pick<
  TranscriberContentProps,
  'twilio' | 'callerPhone' | 'extraction' | 'nutshell' | 'transcription'
>

function useLeadActivity({
  transcription,
  extraction,
  nutshell,
  twilio,
}: CallHeaderProps) {
  const loadingPricing = useFormStore(
    (store) => store.primaryInquiry.status === 'pending',
  )
  if (transcription.isDraining) return 'Finishing notes'
  if (transcription.status === 'Could not start transcription')
    return transcription.status
  if (extraction.isExtracting || loadingPricing) return 'Updating lead'
  if (nutshell.isSubmittingNutshell) return 'Submitting lead'
  if (nutshell.nutshellStatus === 'success') return 'Lead created'
  if (!twilio.twilioReady) return twilio.status
  if (extraction.extractionCount) return 'Lead updated'
  return twilio.status
}

function useCallStatus(props: CallHeaderProps) {
  const { twilio, extraction } = props
  const { currentCall } = useAvailableWorkers()
  const leadActivity = useLeadActivity(props)
  const { incomingCall, callActive } = twilio
  const routedCall = !callActive && currentCall
  const ringing =
    incomingCall || (routedCall && routedCall.status === 'ringing')
  const error = !ringing && !extraction.isExtracting && extraction.error
  let activity = leadActivity
  if (routedCall) activity = 'On call'
  if (error) activity = 'Extraction failed'
  if (ringing) activity = 'Incoming call'
  return { activity, error, currentCall }
}

function CallHeader(props: CallHeaderProps) {
  const { twilio, callerPhone, extraction, nutshell } = props
  const { incomingCall, callActive, status } = twilio
  const { activity, error, currentCall } = useCallStatus(props)
  const availability = STATUS_CONFIG[useWorkerStatus().status]
  const displayPhone = callerPhone.replace(
    /^(?:\+?1)?(\d{3})(\d{3})(\d{4})$/,
    '($1) $2-$3',
  )

  return (
    <CardHeader className="h-24 shrink-0 grid-cols-[minmax(0,1fr)_auto] grid-rows-[52px_44px] items-center gap-y-0 bg-[#153974] px-2 text-white sm:px-4 md:h-[62px] md:grid-cols-[auto_minmax(0,1fr)_auto] md:grid-rows-1 md:gap-x-5">
      <div className="flex min-w-0 items-center gap-2 sm:gap-4">
        <CardTitle
          title={twilio.userEmail}
          className="hidden text-lg font-bold tracking-tight min-[375px]:block md:text-xl"
        >
          GPP3
        </CardTitle>
        <div
          className="flex min-w-0 items-center gap-2 text-xs font-semibold tabular-nums md:w-36 md:text-sm"
          title={status}
        >
          <span
            role="img"
            aria-label={availability.label}
            title={availability.label}
            className={`size-2 shrink-0 rounded-full ${availability.dot}`}
          />
          <span className="truncate" title={displayPhone}>
            {displayPhone || 'Phone'}
          </span>
        </div>
      </div>
      <div className="col-span-full row-start-2 flex h-full min-w-0 items-center gap-2 border-t border-white/25 md:col-span-1 md:col-start-2 md:row-start-1 md:h-8 md:border-t-0 md:border-l md:pl-5">
        <span
          role="status"
          aria-label="Call status"
          title={error || status}
          className={`truncate text-sm font-medium ${error ? 'text-amber-200' : ''}`}
        >
          {activity}
        </span>
        {error && extraction.canRetry && (
          <Button size="sm" variant="secondary" onClick={extraction.retry}>
            Retry
          </Button>
        )}
        {error && (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Dismiss extraction error"
            onClick={extraction.clearError}
          >
            <X />
          </Button>
        )}
      </div>
      <div className="col-start-2 row-start-1 flex items-center gap-1 sm:gap-2 md:col-start-3">
        <MicrophoneIndicator
          status={twilio.microphoneStatus}
          level={twilio.microphoneLevel}
          label={twilio.microphoneLabel}
          message={twilio.microphoneMessage}
        />
        {incomingCall ? (
          <>
            <Button
              onClick={twilio.acceptCall}
              size="sm"
              className="bg-emerald-700 px-2 text-xs text-white hover:bg-emerald-800"
            >
              Accept
            </Button>
            <Button
              onClick={twilio.rejectCall}
              size="sm"
              variant="destructive"
              className="px-2 text-xs"
            >
              Reject
            </Button>
          </>
        ) : callActive ? (
          <Button
            onClick={twilio.hangupCall}
            size="sm"
            variant="destructive"
            className="text-xs"
          >
            Hang Up
          </Button>
        ) : (
          <Button
            onClick={nutshell.clearAllWithValidation}
            size="sm"
            variant="outline"
            className="border-white/40 bg-white/10 text-xs text-white hover:bg-white/20 hover:text-white"
            disabled={!!currentCall}
          >
            Clear
          </Button>
        )}
      </div>
    </CardHeader>
  )
}

type TabbedBodyProps = LeadActionsProps & {
  resetTrigger: number
  callerPhone: string
  validationErrors: string[]
  transcripts: TranscriptionState['transcripts']
  currentMarketLocation: MarketLocation
  scrollRef: React.RefObject<HTMLDivElement | null>
  partialTranscripts: TranscriptionState['partialTranscripts']
  twilioReady: boolean
}

type LeadActionsProps = {
  onNutshellSubmit: () => void
  isSubmittingNutshell: boolean
  nutshellStatus: 'idle' | 'success' | 'error'
  nutshellMessage: string
  onClearAll: () => void
}

function LeadActions({
  onNutshellSubmit,
  isSubmittingNutshell,
  nutshellStatus,
  nutshellMessage,
  onClearAll,
}: LeadActionsProps) {
  const [unqualifiedDialogOpen, setUnqualifiedDialogOpen] = useState(false)
  const image = useMockupStore((state) => state.state.image)

  const handleUnqualifiedDelete = () => {
    onClearAll()
    setUnqualifiedDialogOpen(false)
  }

  return (
    <div className="mt-auto flex flex-shrink-0 flex-col items-center gap-1 border-t border-slate-200 bg-white pt-2 sm:gap-2">
      {image && (
        <p className="px-2 text-center text-xs text-muted-foreground">
          Nutshell will include{' '}
          {image.posterDataUrl
            ? 'the bulletin and poster'
            : 'the selected mockup'}{' '}
          for {image.advertiser}.
        </p>
      )}
      {nutshellStatus !== 'idle' && (
        <span
          role="status"
          aria-live="polite"
          className={`text-[10px] font-medium sm:text-xs ${
            nutshellStatus === 'success' ? 'text-green-600' : 'text-red-600'
          }`}
        >
          {nutshellMessage}
        </span>
      )}
      <div className="flex gap-2">
        <Button
          onClick={onNutshellSubmit}
          disabled={isSubmittingNutshell}
          className="h-7 bg-orange-500 px-3 text-xs font-semibold text-white shadow-lg transition-all duration-200 hover:bg-orange-600 hover:shadow-xl sm:h-9 sm:px-6 sm:text-sm"
        >
          {isSubmittingNutshell ? 'Submitting...' : 'Nutshell'}
        </Button>

        <Dialog
          open={unqualifiedDialogOpen}
          onOpenChange={setUnqualifiedDialogOpen}
        >
          <DialogTrigger asChild>
            <Button
              variant="outline"
              className="h-7 border-slate-300 px-3 text-xs font-semibold text-slate-700 shadow-sm transition-all duration-200 hover:bg-slate-100 hover:shadow-md sm:h-9 sm:px-6 sm:text-sm"
            >
              Unqualified
            </Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle className="text-lg font-bold text-slate-800">
                Unqualified Lead
              </DialogTitle>
              <DialogDescription asChild>
                <div className="pt-4">
                  <div className="rounded-lg border border-blue-200 bg-blue-50 p-4 text-sm leading-relaxed text-slate-700">
                    &quot;I&apos;m with our national office in Dallas. To reach
                    the local office, just search &quot;Lamar Advertising&quot;
                    on your phone&apos;s MAP app, and it&apos;ll give you the
                    actual local number.&quot;
                  </div>
                </div>
              </DialogDescription>
            </DialogHeader>
            <DialogFooter className="mt-4 sm:justify-center">
              <Button
                variant="destructive"
                onClick={handleUnqualifiedDelete}
                className="bg-red-500 px-8 font-semibold text-white hover:bg-red-600"
              >
                Delete
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </div>
  )
}

const leadToolTabClass =
  'h-10 min-w-0 whitespace-normal rounded-none border-x-0 border-t-0 border-b-2 border-transparent bg-transparent px-1 text-[10px] leading-tight font-semibold tracking-wide text-slate-500 shadow-none transition-colors hover:text-slate-900 data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:text-primary data-[state=active]:shadow-none dark:data-[state=active]:bg-transparent sm:text-xs'

function useProposalNavigation() {
  const setActiveTab = useDashboardStore((state) => state.setActiveTab)
  const [proposal, setProposal] = useState({
    url: 'https://geopoepoe.com/gpp/v3/proposals',
    revision: 0,
  })
  const handleCreateTypical = useCallback(
    (url: string) => {
      setProposal((previous) => ({ url, revision: previous.revision + 1 }))
      setActiveTab('proposal')
    },
    [setActiveTab],
  )
  return { proposal, handleCreateTypical, setActiveTab }
}

function TabbedBody(props: TabbedBodyProps) {
  const activeTab = useDashboardStore((state) => state.activeTab)
  const { proposal, handleCreateTypical, setActiveTab } =
    useProposalNavigation()
  const [sidePanel, setSidePanel] = useState<
    'pricing' | 'google-map' | 'inventory' | 'mockup'
  >('pricing')
  const [studioOpened, setStudioOpened] = useState(false)
  const [openedViews, setOpenedViews] = useState<Partial<Record<string, true>>>(
    {},
  )
  const activeView = activeTab === 'form' ? `form:${sidePanel}` : activeTab
  if (!openedViews[activeView]) {
    setOpenedViews({ ...openedViews, [activeView]: true })
  }
  const {
    resetTrigger,
    callerPhone,
    validationErrors,
    transcripts,
    onNutshellSubmit,
    isSubmittingNutshell,
    nutshellStatus,
    nutshellMessage,
    onClearAll,
    currentMarketLocation,
    scrollRef,
    partialTranscripts,
    twilioReady,
  } = props
  return (
    <CardContent className="px-1.5 pb-1.5 pt-2 sm:px-2 sm:pb-2 flex flex-col flex-1 min-h-0 overflow-hidden">
      <Tabs
        value={activeTab}
        onValueChange={(tab) => {
          setActiveTab(tab)
          setSidePanel('pricing')
        }}
        className="w-full flex-1 flex flex-col gap-0 min-h-0 overflow-hidden"
      >
        <TabsList
          aria-label="Form views"
          className="grid w-full grid-cols-5 mb-2 bg-slate-100 p-0.5 sm:p-1 rounded-lg h-8 sm:h-9 flex-shrink-0"
        >
          <TabsTrigger
            value="form"
            className="data-[state=active]:bg-white data-[state=active]:shadow-sm font-semibold text-[10px] sm:text-xs"
          >
            <span className="hidden sm:inline">Lead Form & Pricing</span>
            <span className="sm:hidden">Form</span>
          </TabsTrigger>
          <TabsTrigger
            value="map"
            className="data-[state=active]:bg-white data-[state=active]:shadow-sm font-semibold text-[10px] sm:text-xs"
          >
            <span className="hidden sm:inline">Google Map</span>
            <span className="sm:hidden">Map</span>
          </TabsTrigger>
          <TabsTrigger
            value="inventory"
            className="data-[state=active]:bg-white data-[state=active]:shadow-sm font-semibold text-[10px] sm:text-xs"
          >
            <span className="hidden sm:inline">Inventory Explorer</span>
            <span className="sm:hidden">Inventory</span>
          </TabsTrigger>
          <TabsTrigger
            value="proposal"
            className="data-[state=active]:bg-white data-[state=active]:shadow-sm font-semibold text-[10px] sm:text-xs"
          >
            Proposals
          </TabsTrigger>
          <TabsTrigger
            value="mockup"
            className="data-[state=active]:bg-white data-[state=active]:shadow-sm font-semibold text-[10px] sm:text-xs"
          >
            <span className="hidden sm:inline">Creative Studio</span>
            <span className="sm:hidden whitespace-normal leading-tight">
              Creative Studio
            </span>
          </TabsTrigger>
        </TabsList>
        <TabsContent
          value="mockup"
          className="mt-0 flex-1 min-h-0 overflow-hidden"
        >
          <ArtMockupWizard />
        </TabsContent>
        <TabsContent
          value="form"
          forceMount
          className="mt-0 flex-1 min-h-0 overflow-hidden data-[state=inactive]:hidden data-[state=active]:flex data-[state=active]:flex-col"
        >
          <div
            className={`h-full min-h-0 gap-2 sm:gap-1 ${
              sidePanel === 'pricing'
                ? 'flex flex-col overflow-hidden xl:flex-row'
                : sidePanel === 'mockup'
                  ? 'flex flex-col overflow-y-auto xl:grid xl:grid-cols-[minmax(0,3fr)_minmax(360px,2fr)] xl:overflow-hidden'
                  : 'grid grid-cols-1 overflow-hidden xl:grid-cols-[minmax(0,3fr)_minmax(360px,2fr)]'
            }`}
          >
            <div
              className={`flex flex-1 flex-col overflow-hidden ${sidePanel === 'mockup' ? 'min-h-96 shrink-0 xl:min-h-0' : 'min-h-0'}`}
            >
              <LeadForm
                key={resetTrigger}
                inboundPhone={callerPhone}
                validationErrors={validationErrors}
              />
            </div>

            <Tabs
              value={sidePanel}
              onValueChange={(value) => {
                setSidePanel(value as typeof sidePanel)
                if (value === 'mockup') setStudioOpened(true)
              }}
              className={`min-w-0 overflow-hidden ${
                sidePanel === 'pricing'
                  ? 'min-h-0 w-full xl:w-[400px] xl:flex-shrink-0'
                  : sidePanel === 'mockup'
                    ? 'h-[calc(100dvh-13rem)] min-h-128 shrink-0 xl:h-auto xl:min-h-0'
                    : 'min-h-0'
              }`}
            >
              <TabsList
                aria-label="Lead tools"
                className="mx-auto mb-1 grid h-10 w-full grid-cols-4 shrink-0 rounded-none border-b border-slate-200 bg-transparent p-0"
              >
                <TabsTrigger value="pricing" className={leadToolTabClass}>
                  Pricing
                </TabsTrigger>
                <TabsTrigger value="google-map" className={leadToolTabClass}>
                  Google Map
                </TabsTrigger>
                <TabsTrigger value="inventory" className={leadToolTabClass}>
                  Inventory Explorer
                </TabsTrigger>
                <TabsTrigger value="mockup" className={leadToolTabClass}>
                  Creative Studio
                </TabsTrigger>
              </TabsList>

              <TabsContent
                value="pricing"
                forceMount
                className="mt-0 min-h-0 overflow-hidden data-[state=inactive]:hidden data-[state=active]:flex data-[state=active]:flex-col"
              >
                <PricingPanel key={`pricing-${resetTrigger}`} />
              </TabsContent>
              <TabsContent
                value="google-map"
                className="mt-0 min-h-0 overflow-hidden data-[state=active]:block"
              >
                <GoogleMapPanel
                  key={`google-map-${resetTrigger}`}
                  initialLocation={currentMarketLocation.query}
                  exclusiveView
                />
              </TabsContent>
              <TabsContent
                value="inventory"
                forceMount={openedViews['form:inventory']}
                className="mt-0 min-h-0 overflow-hidden data-[state=inactive]:hidden data-[state=active]:block"
              >
                <InventoryExplorerPanel
                  city={currentMarketLocation.city}
                  state={currentMarketLocation.state}
                  collapseFilters
                  onCreateTypical={handleCreateTypical}
                />
              </TabsContent>

              <TabsContent
                value="mockup"
                forceMount
                className="mt-0 min-h-0 overflow-hidden data-[state=inactive]:hidden"
              >
                {studioOpened && <ArtMockupWizard />}
              </TabsContent>

              <LeadActions
                onNutshellSubmit={onNutshellSubmit}
                isSubmittingNutshell={isSubmittingNutshell}
                nutshellStatus={nutshellStatus}
                nutshellMessage={nutshellMessage}
                onClearAll={onClearAll}
              />
            </Tabs>
          </div>
        </TabsContent>
        <TabsContent
          value="map"
          className="mt-0 flex-1 min-h-0 overflow-hidden data-[state=active]:flex data-[state=active]:flex-col"
        >
          <div className="h-full overflow-hidden">
            <GoogleMapPanel
              key={`google-map-${resetTrigger}`}
              initialLocation={currentMarketLocation.query}
            />
          </div>
        </TabsContent>
        <TabsContent
          value="inventory"
          forceMount={openedViews.inventory}
          className="mt-0 flex-1 min-h-0 overflow-hidden data-[state=inactive]:hidden data-[state=active]:flex data-[state=active]:flex-col"
        >
          <div className="h-full overflow-hidden">
            <InventoryExplorerPanel
              city={currentMarketLocation.city}
              state={currentMarketLocation.state}
              onCreateTypical={handleCreateTypical}
            />
          </div>
        </TabsContent>
        <TabsContent
          value="proposal"
          forceMount={openedViews.proposal}
          className="mt-0 flex-1 min-h-0 overflow-hidden data-[state=inactive]:hidden data-[state=active]:flex data-[state=active]:flex-col"
        >
          <iframe
            key={proposal.revision}
            src={proposal.url}
            title="Proposals"
            className="h-full min-h-[300px] w-full rounded-lg border-0"
          />
        </TabsContent>
        <TabsContent
          value="transcript"
          id="dashboard-transcript"
          aria-label="Transcript"
          aria-labelledby={undefined}
          className="mt-0 flex-1 min-h-0 overflow-hidden data-[state=active]:flex data-[state=active]:flex-col"
        >
          <h2 className="mb-2 px-2 text-sm font-semibold">Transcript</h2>
          <div className="flex-1 min-h-0 overflow-hidden">
            <TranscriptView
              key={`transcript-${resetTrigger}`}
              ref={scrollRef}
              transcripts={transcripts}
              partialTranscripts={partialTranscripts}
              twilioReady={twilioReady}
            />
          </div>
        </TabsContent>
      </Tabs>
    </CardContent>
  )
}

function useCallerPhone(incomingCall: TwilioState['incomingCall']) {
  const { currentCall } = useAvailableWorkers()
  const routedFrom = currentCall?.callerFrom
  const from =
    incomingCall?.customParameters?.get('callerFrom') ||
    incomingCall?.parameters?.From ||
    routedFrom ||
    ''
  const [source, setSource] = useState({ incomingCall, routedFrom })
  const [callerPhone, setCallerPhone] = useState<string>(from)

  if (
    source.incomingCall !== incomingCall ||
    source.routedFrom !== routedFrom
  ) {
    setSource({ incomingCall, routedFrom })
    if (from) setCallerPhone(from)
  }

  return { callerPhone, setCallerPhone }
}

function useCallLifecycle(
  twilio: TwilioState,
  transcription: Pick<
    TranscriptionState,
    'startTranscription' | 'stopTranscription'
  >,
  sessionIssuedAt: number,
  handleCallAccepted: (
    call: Parameters<TranscriptionState['startTranscription']>[0],
  ) => void,
) {
  const {
    onCallAccepted: registerCallAccepted,
    onCallDisconnected: registerCallDisconnected,
    resetStatus,
  } = twilio
  const { startTranscription, stopTranscription } = transcription

  useEffect(() => {
    registerCallAccepted((call) => {
      handleCallAccepted(call)
      startTranscription(call)
    })
    registerCallDisconnected(() => {
      stopTranscription()
      resetStatus()

      if (isAutoLogoutDue(sessionIssuedAt)) return

      fetch('/api/taskrouter/worker-status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'available' }),
      })
        .then((res) =>
          res.ok
            ? console.log('✅ Worker status reset to Available')
            : console.warn('⚠️ Failed to reset worker status'),
        )
        .catch((err) => console.error('❌ Error resetting worker status:', err))
    })
  }, [
    registerCallAccepted,
    registerCallDisconnected,
    startTranscription,
    stopTranscription,
    resetStatus,
    sessionIssuedAt,
    handleCallAccepted,
  ])
}

function useCallSessionProtection(
  sessionIssuedAt: number,
  twilio: TwilioState,
  clearAll: (newCall: boolean) => void,
  transcription: Pick<
    TranscriptionState,
    'startTranscription' | 'stopTranscription'
  >,
) {
  const { currentCall } = useAvailableWorkers()
  const [hasPendingSubmission, setHasPendingSubmission] = useState(false)
  const handleCallAccepted = useCallback(
    (call: { parameters: { CallSid?: string } }) => {
      clearAll(true)
      setHasPendingSubmission(true)
      void fetch('/api/auth/extend-for-call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ callSid: call.parameters.CallSid }),
      }).then(
        (response) => {
          if (!response.ok) console.error('Failed to extend session for call')
        },
        (error) => console.error('Failed to extend session for call:', error),
      )
    },
    [clearAll],
  )
  useCallLifecycle(twilio, transcription, sessionIssuedAt, handleCallAccepted)
  const markSubmitted = useCallback(() => setHasPendingSubmission(false), [])
  return {
    hasPendingSubmission,
    markSubmitted,
    hasActiveCall: twilio.callActive || !!currentCall,
  }
}

function useTranscriptHistory({
  transcripts,
  interimTranscript,
}: TranscriptionState) {
  useEffect(() => {
    const first = transcripts.find((item) => item.text.trim())
    let transcriptStartedAt = first?.timestamp ?? null
    if (!first && interimTranscript.trim()) {
      transcriptStartedAt =
        useDashboardStore.getState().transcriptStartedAt ?? Date.now()
    }
    useDashboardStore.setState({ transcriptStartedAt })
  }, [transcripts, interimTranscript])
  useEffect(
    () => () => {
      useDashboardStore.setState({ transcriptStartedAt: null })
    },
    [],
  )
}

function useTranscriptExtraction(
  {
    formatted: fullTranscript,
    extractionReady,
    isDraining,
    interimTranscript,
  }: TranscriptionState,
  callActive: boolean,
  scrollRef: React.RefObject<HTMLDivElement | null>,
) {
  const extraction = useBillboardFormExtraction()
  const { cleanup, clearError, extractFields, isExtracting, cancelPending } =
    extraction
  const hasDoneFinalExtractionRef = useRef<boolean>(false)

  useEffect(() => {
    if (callActive) hasDoneFinalExtractionRef.current = false
    if (isDraining) return cancelPending()
    if (isExtracting || !extractionReady || hasDoneFinalExtractionRef.current)
      return
    if (callActive) extractFields(fullTranscript)
    else
      hasDoneFinalExtractionRef.current = extractFields(fullTranscript, 'final')
  }, [
    callActive,
    extractFields,
    fullTranscript,
    extractionReady,
    isExtracting,
    isDraining,
    cancelPending,
  ])
  useEffect(() => () => cleanup(), [cleanup])
  useEffect(() => {
    if (!scrollRef.current) return
    scrollRef.current.scrollTop = scrollRef.current.scrollHeight
  }, [fullTranscript, interimTranscript, scrollRef])

  const retry = useCallback(() => {
    clearError()
    if (extractionReady && !isDraining)
      extractFields(fullTranscript, callActive ? 'live' : 'retry')
  }, [
    clearError,
    extractFields,
    fullTranscript,
    extractionReady,
    isDraining,
    callActive,
  ])
  const resetFinalExtraction = useCallback(() => {
    hasDoneFinalExtractionRef.current = false
  }, [])
  return { ...extraction, retry, resetFinalExtraction }
}

function useNutshellSubmission(
  {
    formatted,
    measuredLines,
    affectedSpeakers,
    captureGaps,
    isCapturing,
    isDraining,
    extractionReady,
  }: TranscriptionState,
  { finalStatus, retry }: ReturnType<typeof useTranscriptExtraction>,
  clearAll: () => void,
  onSuccess: () => void,
) {
  const draftEpoch = useFormStore((s) => s.draftEpoch)
  const [queuedDraft, setQueuedDraft] = useState<number | null>(null)
  const waitingForFields = extractionReady && finalStatus !== 'settled'
  useEffect(() => {
    if (
      queuedDraft === draftEpoch &&
      finalStatus === 'retry' &&
      !isCapturing &&
      !isDraining
    )
      retry()
  }, [queuedDraft, draftEpoch, finalStatus, isCapturing, isDraining, retry])
  const [isSubmittingNutshell, setIsSubmittingNutshell] = useState(false)
  const [nutshellStatus, setNutshellStatus] = useState<
    'idle' | 'success' | 'error'
  >('idle')
  const [nutshellMessage, setNutshellMessage] = useState('')
  const [validationErrors, setValidationErrors] = useState<string[]>([])
  const resetValidation = useCallback(() => {
    dismissToasts()
    setNutshellStatus('idle')
    setNutshellMessage('')
    setValidationErrors([])
  }, [])
  const clearAllWithValidation = useCallback(() => {
    resetValidation()
    clearAll()
  }, [resetValidation, clearAll])
  useEffect(() => {
    if (nutshellStatus !== 'success') return
    const timer = setTimeout(() => {
      setNutshellStatus('idle')
      setNutshellMessage('')
    }, 10000)
    return () => clearTimeout(timer)
  }, [nutshellStatus])
  const submit = useCallback(() => {
    if (isSubmittingNutshell) return
    dismissToasts()
    if (isCapturing) {
      showErrorToast(
        'Wait for the call and transcription to finish before submitting to Nutshell.',
      )
      return
    }
    setIsSubmittingNutshell(true)
    setNutshellStatus('idle')
    setNutshellMessage('')
    setValidationErrors([])
    setQueuedDraft(draftEpoch)
  }, [draftEpoch, isCapturing, isSubmittingNutshell])
  const send = useEffectEvent(async (draft: number) => {
    setQueuedDraft(null)
    const { getFormData, ballpark, additionalContacts, draftEpoch } =
      useFormStore.getState()
    if (draft !== draftEpoch || isCapturing) {
      setIsSubmittingNutshell(false)
      return
    }
    const formData = getFormData()
    const mockupEpoch = useMockupStore.getState().epoch
    const nutshellLeadRequest = {
      ...buildNutshellPayload(
        formData,
        ballpark,
        formatted,
        additionalContacts,
      ),
      measuredLines,
      affectedSpeakers,
      allQuarantined: captureGaps?.some(
        (gap) => gap.reason === 'all-quarantined',
      ),
    }
    try {
      const response = await fetch('/api/nutshell/create-lead', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(nutshellLeadRequest),
      })
      const result: NutshellResult = await response.json()
      if (response.ok && useMockupStore.getState().epoch === mockupEpoch) {
        useMockupStore
          .getState()
          .recordSubmittedLead(
            result.leadId,
            formData.entityName,
            !!result.imageAttachmentFailed,
            result.imageAttachmentReceipt,
            nutshellLeadRequest.mockupImage,
          )
      }
      handleNutshellResponse(response, result, {
        updateSubmissionStatus: setNutshellStatus,
        updateSubmissionMessage: setNutshellMessage,
        setValidationErrors,
        clearAll: () => {
          if (useFormStore.getState().draftEpoch !== draft) return
          clearAll()
          onSuccess()
        },
      })
    } catch {
      setNutshellStatus('error')
      setNutshellMessage('Connection failed')
      showErrorToast('Connection to Nutshell failed')
    } finally {
      setIsSubmittingNutshell(false)
    }
  })
  useEffect(() => {
    if (queuedDraft === null) return
    if (queuedDraft === draftEpoch && !isCapturing) {
      if (isDraining) return
      if (waitingForFields) {
        const timer = setTimeout(() => void send(queuedDraft), 20000)
        return () => clearTimeout(timer)
      }
    }
    let cancelled = false
    queueMicrotask(() => {
      if (!cancelled) void send(queuedDraft)
    })
    return () => {
      cancelled = true
    }
  }, [queuedDraft, draftEpoch, isCapturing, isDraining, waitingForFields])
  return {
    isSubmittingNutshell,
    nutshellStatus,
    nutshellMessage,
    validationErrors,
    submit,
    clearAllWithValidation,
  }
}

function useClearTranscriber(
  clearTranscripts: TranscriptionState['clearTranscripts'],
  resetExtraction: () => void,
  resetFinalExtraction: () => void,
  setCallerPhone: React.Dispatch<React.SetStateAction<string>>,
  setResetTrigger: React.Dispatch<React.SetStateAction<number>>,
) {
  const resetForm = useFormStore((store) => store.reset)
  return useCallback(
    (newCall = false) => {
      clearTranscripts()
      resetExtraction()
      resetForm()
      if (!newCall) setCallerPhone('')
      setResetTrigger((previous) => previous + 1)
      resetFinalExtraction()
    },
    [
      clearTranscripts,
      resetExtraction,
      resetForm,
      setCallerPhone,
      setResetTrigger,
      resetFinalExtraction,
    ],
  )
}

type Market = {
  targetCity?: string | null
  state?: string | null
  targetArea?: string | null
}

type MarketLocation = {
  query: string
  city: string
  state: string
}

function getMarketLocation(
  activeMarketIndex: number,
  primary: Market,
  additionalMarkets: Market[],
) {
  const market =
    activeMarketIndex === 0 ? primary : additionalMarkets[activeMarketIndex - 1]
  if (!market) return { query: '', city: '', state: '' }

  const city = market.targetCity?.trim()
  const state = market.state?.trim()
  const area = market.targetArea?.trim()

  const query =
    city && state
      ? area
        ? `${area}, ${city}, ${state}`
        : `${city}, ${state}`
      : area || ''

  return { query, city: city || '', state: state || '' }
}

function useMarketLocation() {
  const activeMarketIndex = useFormStore((store) => store.activeMarketIndex)
  const additionalMarkets = useFormStore((store) => store.additionalMarkets)
  const targetCity = useFormStore((store) => store.fields.targetCity)
  const state = useFormStore((store) => store.fields.state)
  const targetArea = useFormStore((store) => store.fields.targetArea)
  return useMemo(
    () =>
      getMarketLocation(
        activeMarketIndex,
        { targetCity, state, targetArea },
        additionalMarkets,
      ),
    [activeMarketIndex, targetCity, state, targetArea, additionalMarkets],
  )
}

type TranscriberContentProps = {
  twilio: ReturnType<typeof useTwilioContext>
  transcription: ReturnType<typeof useOpenAITranscription>
  extraction: ReturnType<typeof useTranscriptExtraction>
  nutshell: ReturnType<typeof useNutshellSubmission>
  callerPhone: string
  resetTrigger: number
  currentMarketLocation: ReturnType<typeof useMarketLocation>
  scrollRef: React.RefObject<HTMLDivElement | null>
}

function TranscriberContent({
  twilio,
  transcription,
  extraction,
  nutshell,
  callerPhone,
  resetTrigger,
  currentMarketLocation,
  scrollRef,
}: TranscriberContentProps) {
  useTranscriptHistory(transcription)
  return (
    <div className="h-full overflow-hidden flex items-center justify-center m-0 p-0">
      <div className="max-w-[1800px] w-full h-full flex flex-col px-2 sm:px-0">
        <Card className="shadow-lg border-0 flex flex-col gap-0 h-full overflow-hidden">
          <CallHeader
            twilio={twilio}
            transcription={transcription}
            extraction={extraction}
            nutshell={nutshell}
            callerPhone={callerPhone}
          />
          <TabbedBody
            resetTrigger={resetTrigger}
            callerPhone={callerPhone}
            validationErrors={nutshell.validationErrors}
            transcripts={transcription.transcripts}
            onNutshellSubmit={nutshell.submit}
            isSubmittingNutshell={nutshell.isSubmittingNutshell}
            nutshellStatus={nutshell.nutshellStatus}
            nutshellMessage={nutshell.nutshellMessage}
            onClearAll={nutshell.clearAllWithValidation}
            currentMarketLocation={currentMarketLocation}
            scrollRef={scrollRef}
            partialTranscripts={transcription.partialTranscripts}
            twilioReady={twilio.twilioReady}
          />
        </Card>
      </div>
    </div>
  )
}

export default function SalesCallTranscriber({
  sessionIssuedAt,
}: {
  sessionIssuedAt: number
}) {
  useMockupSession()
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const [resetTrigger, setResetTrigger] = useState(0)
  const twilio = useTwilioContext()
  const transcription = useOpenAITranscription({
    onStatusChange: twilio.updateStatus,
  })
  const { callerPhone, setCallerPhone } = useCallerPhone(twilio.incomingCall)
  const extraction = useTranscriptExtraction(
    transcription,
    twilio.callActive,
    scrollRef,
  )
  const clearAll = useClearTranscriber(
    transcription.clearTranscripts,
    extraction.reset,
    extraction.resetFinalExtraction,
    setCallerPhone,
    setResetTrigger,
  )
  const callSession = useCallSessionProtection(
    sessionIssuedAt,
    twilio,
    clearAll,
    transcription,
  )
  const nutshell = useNutshellSubmission(
    transcription,
    extraction,
    clearAll,
    callSession.markSubmitted,
  )
  useAutoLogout(
    sessionIssuedAt,
    callSession.hasActiveCall ||
      callSession.hasPendingSubmission ||
      nutshell.isSubmittingNutshell,
  )
  const currentMarketLocation = useMarketLocation()

  return (
    <TranscriberContent
      twilio={twilio}
      transcription={transcription}
      extraction={extraction}
      nutshell={nutshell}
      callerPhone={callerPhone}
      resetTrigger={resetTrigger}
      currentMarketLocation={currentMarketLocation}
      scrollRef={scrollRef}
    />
  )
}
