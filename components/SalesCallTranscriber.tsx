'use client'

import { useRef, useState, useEffect, useMemo, useCallback } from 'react'
import dynamic from 'next/dynamic'
import { Mic, MicOff, type LucideIcon } from 'lucide-react'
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
import type { NoteDelivery } from '@/types/note-delivery'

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
  noteDelivery?: NoteDelivery
  noteRecovery?: { leadId: number; text: string }
  manualNote?: string
  imageAttachmentFailed?: boolean
  imageAttachmentReceipt?: string
}

type PendingNote = {
  draft: number
  leadId: number
  copied?: boolean
  text: string
  action: 'retry' | 'check' | null
}

function pendingNote(
  result: NutshellResult,
  draft: number,
  fallback: string,
): PendingNote | undefined {
  const { leadId, noteDelivery, noteRecovery } = result
  if (!leadId || !noteDelivery || noteDelivery.state === 'verified') return
  if (noteRecovery?.leadId !== leadId)
    return { draft, leadId, text: result.manualNote ?? fallback, action: null }
  return {
    draft,
    leadId,
    text: noteRecovery.text,
    action: noteDelivery.state === 'rejected' ? 'retry' : 'check',
  }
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

type StatusIndicatorsProps = {
  isExtracting: boolean
  isLoadingBillboard: boolean
  billboardContext: string
  extractionError: string | null | undefined
  canRetry: boolean
  overallConfidence: number
  onRetry: () => void
  onClearError: () => void
}

function StatusIndicators({
  isExtracting,
  isLoadingBillboard,
  billboardContext,
  extractionError,
  canRetry,
  overallConfidence,
  onRetry,
  onClearError,
}: StatusIndicatorsProps) {
  return (
    <div className="flex flex-wrap gap-1 sm:gap-1.5">
      {isExtracting && (
        <div className="px-1.5 sm:px-2 py-0.5 sm:py-1 bg-blue-500/30 backdrop-blur-sm border border-blue-300/30 rounded text-[10px] sm:text-xs">
          <span className="text-white font-medium">🤖 Extracting...</span>
        </div>
      )}
      {isLoadingBillboard && (
        <div className="px-1.5 sm:px-2 py-0.5 sm:py-1 bg-purple-500/30 backdrop-blur-sm border border-purple-300/30 rounded text-[10px] sm:text-xs">
          <span className="text-white font-medium">📊 Loading pricing...</span>
        </div>
      )}
      {billboardContext && !isLoadingBillboard && (
        <div className="px-1.5 sm:px-2 py-0.5 sm:py-1 bg-green-500/30 backdrop-blur-sm border border-green-300/30 rounded text-[10px] sm:text-xs">
          <span className="text-white font-medium">✓ Pricing loaded</span>
        </div>
      )}
      {extractionError && (
        <div className="flex-1 min-w-full px-1.5 sm:px-2 py-1 sm:py-1.5 bg-red-500/30 backdrop-blur-sm border border-red-300/30 rounded">
          <div className="flex items-center justify-between gap-1.5 sm:gap-2">
            <p className="text-white text-[10px] sm:text-xs font-medium truncate">
              {extractionError}
            </p>
            <div className="flex gap-1 sm:gap-1.5 flex-shrink-0">
              {canRetry && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={onRetry}
                  className="h-5 sm:h-6 text-[10px] sm:text-xs px-1.5 sm:px-2"
                >
                  Retry
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                onClick={onClearError}
                className="h-5 sm:h-6 text-[10px] sm:text-xs px-1.5 sm:px-2 text-white hover:bg-white/20"
              >
                ✕
              </Button>
            </div>
          </div>
        </div>
      )}
      {overallConfidence > 0 && !isExtracting && !extractionError && (
        <div className="px-1.5 sm:px-2 py-0.5 sm:py-1 bg-green-500/30 backdrop-blur-sm border border-green-300/30 rounded text-[10px] sm:text-xs">
          <span className="text-white font-medium">
            ✓ Confidence: {overallConfidence}%
          </span>
        </div>
      )}
    </div>
  )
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
    iconClassName: string
    meterClassName: string
  }
> = {
  idle: {
    label: 'Mic standby',
    className: 'bg-white/10 border-white/20',
    icon: Mic,
    iconClassName: '',
    meterClassName: 'hidden',
  },
  checking: {
    label: 'Checking mic…',
    className: 'bg-amber-500/30 border-amber-200/40',
    icon: Mic,
    iconClassName: 'animate-pulse motion-reduce:animate-none',
    meterClassName: 'hidden',
  },
  connected: {
    label: 'Mic connected',
    className: 'bg-green-500/30 border-green-200/40',
    icon: Mic,
    iconClassName: '',
    meterClassName: 'flex',
  },
  muted: {
    label: 'Mic muted',
    className: 'bg-amber-500/30 border-amber-200/40',
    icon: MicOff,
    iconClassName: '',
    meterClassName: 'hidden',
  },
  warning: {
    label: 'Check mic audio',
    className: 'bg-amber-500/30 border-amber-200/40',
    icon: Mic,
    iconClassName: '',
    meterClassName: 'flex',
  },
  disconnected: {
    label: 'Mic disconnected',
    className: 'bg-red-500/40 border-red-200/50',
    icon: MicOff,
    iconClassName: '',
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
      className={`h-7 sm:h-8 max-w-full px-2 sm:px-2.5 rounded-full backdrop-blur-sm border flex items-center gap-1.5 text-[10px] sm:text-xs font-medium ${config.className}`}
    >
      <MicrophoneIcon
        aria-hidden="true"
        className={`size-3.5 shrink-0 ${config.iconClassName}`}
      />
      <span className="whitespace-nowrap">{config.label}</span>
      <span
        aria-hidden="true"
        className={`${config.meterClassName} h-3 items-end gap-0.5 border-l border-white/30 pl-1.5`}
      >
        {[1, 2, 3, 4].map((bar) => (
          <span
            key={bar}
            className={`w-0.5 rounded-full bg-white transition-opacity motion-reduce:transition-none ${bar <= level ? 'opacity-100' : 'opacity-30'}`}
            style={{ height: `${bar * 2 + 2}px` }}
          />
        ))}
      </span>
      <span className="empty:hidden inline-block max-w-[90px] sm:max-w-[150px] truncate border-l border-white/30 pl-1.5 opacity-80">
        {sourceLabel}
      </span>
    </div>
  )
}

type CallHeaderProps = {
  userEmail: TwilioState['userEmail']
  status: TwilioState['status']
  twilioReady: TwilioState['twilioReady']
  incomingCall: TwilioState['incomingCall']
  callActive: TwilioState['callActive']
  microphoneStatus: TwilioState['microphoneStatus']
  microphoneLevel: TwilioState['microphoneLevel']
  microphoneLabel: TwilioState['microphoneLabel']
  microphoneMessage: TwilioState['microphoneMessage']
  callerPhone: string
  isProcessing: boolean
  onClearAll: () => void
  onHangupCall: TwilioState['hangupCall']
  onAcceptCall: TwilioState['acceptCall']
  onRejectCall: TwilioState['rejectCall']
  isExtracting: boolean
  isLoadingBillboard: boolean
  billboardContext: string
  extractionError: string | null | undefined
  canRetry: boolean
  overallConfidence: number
  onRetryExtraction: () => void
  onClearError: () => void
}

function IncomingCallNotice({
  incomingCall,
  onAcceptCall,
  onRejectCall,
}: Pick<CallHeaderProps, 'incomingCall' | 'onAcceptCall' | 'onRejectCall'>) {
  if (!incomingCall) return null

  return (
    <div className="bg-green-500/30 border border-white/30 rounded px-2 sm:px-3 py-1.5 sm:py-2 animate-pulse">
      <div className="flex flex-col sm:flex-row items-center justify-between gap-1.5 sm:gap-2">
        <p className="text-white text-xs sm:text-sm font-semibold">
          📞 Incoming:{' '}
          {incomingCall.customParameters?.get('callerFrom') ||
            incomingCall.parameters.From}
        </p>
        <div className="flex gap-1.5 sm:gap-2">
          <Button
            onClick={onAcceptCall}
            size="sm"
            className="bg-green-600 hover:bg-green-700 h-6 sm:h-7 text-xs px-2 sm:px-3"
          >
            Accept
          </Button>
          <Button
            onClick={onRejectCall}
            size="sm"
            variant="destructive"
            className="h-6 sm:h-7 text-xs px-2 sm:px-3"
          >
            Reject
          </Button>
        </div>
      </div>
    </div>
  )
}

function CallHeader(props: CallHeaderProps) {
  const { currentCall } = useAvailableWorkers()
  const {
    userEmail,
    status,
    twilioReady,
    incomingCall,
    callActive,
    microphoneStatus,
    microphoneLevel,
    microphoneLabel,
    microphoneMessage,
    callerPhone,
    isProcessing,
    onClearAll,
    onHangupCall,
    onAcceptCall,
    onRejectCall,
    isExtracting,
    isLoadingBillboard,
    billboardContext,
    extractionError,
    canRetry,
    overallConfidence,
    onRetryExtraction,
    onClearError,
  } = props
  const routedCall = !incomingCall && !callActive && currentCall
  const routedStatus = routedCall
    ? routedCall.status === 'ringing'
      ? 'Incoming call'
      : 'On call'
    : status

  return (
    <CardHeader className="bg-gradient-to-r from-blue-600 via-indigo-600 to-primary text-white py-2 sm:py-3 px-3 sm:px-4 flex-shrink-0">
      <div className="flex flex-col gap-2">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div className="min-w-0">
            <CardTitle className="text-lg sm:text-xl font-bold tracking-tight truncate">
              GPP3
              {userEmail && (
                <span className="text-[10px] sm:text-xs font-normal ml-2 opacity-75 hidden sm:inline">
                  ({userEmail})
                </span>
              )}
            </CardTitle>
          </div>
          <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap">
            <div
              className={`px-2 sm:px-3 py-1 sm:py-1.5 rounded-full bg-white/10 backdrop-blur-sm border border-white/20 flex items-center gap-1.5 sm:gap-2 text-[10px] sm:text-xs ${isProcessing ? 'animate-pulse' : ''}`}
            >
              {twilioReady && !callActive && !currentCall && (
                <span
                  className={`inline-block w-1.5 h-1.5 sm:w-2 sm:h-2 rounded-full flex-shrink-0 ${status === 'Ready to receive calls' ? 'bg-green-600 animate-pulse' : 'bg-red-600'}`}
                ></span>
              )}
              {(callActive || currentCall?.status === 'answered') && (
                <span className="inline-block w-1.5 h-1.5 sm:w-2 sm:h-2 bg-red-400 rounded-full animate-pulse flex-shrink-0"></span>
              )}
              <span
                role="status"
                aria-live="polite"
                className="font-medium truncate max-w-[100px] sm:max-w-none"
              >
                {routedStatus}
              </span>
            </div>
            <MicrophoneIndicator
              status={microphoneStatus}
              level={microphoneLevel}
              label={microphoneLabel}
              message={microphoneMessage}
            />
            <div className="flex flex-1 sm:flex-initial gap-1 sm:gap-2">
              {callActive && (
                <Button
                  onClick={onHangupCall}
                  size="sm"
                  className="flex-1 sm:flex-initial bg-red-500 hover:bg-red-600 text-white font-semibold shadow-lg hover:shadow-xl transition-all duration-200 h-7 sm:h-8 text-[10px] sm:text-xs px-2 sm:px-3"
                >
                  Hang Up
                </Button>
              )}
              <Button
                onClick={onClearAll}
                size="sm"
                variant="secondary"
                className="flex-1 sm:flex-initial bg-white/20 hover:bg-white/30 text-white border border-white/30 font-semibold backdrop-blur-sm h-7 sm:h-8 text-[10px] sm:text-xs px-2 sm:px-3"
                disabled={callActive || !!currentCall}
              >
                Clear
              </Button>
            </div>
          </div>
        </div>
        <IncomingCallNotice
          incomingCall={incomingCall}
          onAcceptCall={onAcceptCall}
          onRejectCall={onRejectCall}
        />
        {callerPhone && !incomingCall && (
          <div className="px-2 py-1 bg-blue-500/30 backdrop-blur-sm border border-blue-300/30 rounded text-[10px] sm:text-xs w-fit">
            <span className="text-white font-medium">
              📱 Caller: {callerPhone}
            </span>
          </div>
        )}
        <StatusIndicators
          isExtracting={isExtracting}
          isLoadingBillboard={isLoadingBillboard}
          billboardContext={billboardContext}
          extractionError={extractionError}
          canRetry={canRetry}
          overallConfidence={overallConfidence}
          onRetry={onRetryExtraction}
          onClearError={onClearError}
        />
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
  onNutshellSubmit: () => Promise<void>
  isSubmittingNutshell: boolean
  notePending: boolean
  nutshellStatus: 'idle' | 'success' | 'error'
  nutshellMessage: string
  onClearAll: () => void
}

function LeadActions({
  onNutshellSubmit,
  isSubmittingNutshell,
  notePending,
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
          disabled={isSubmittingNutshell || notePending}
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
    notePending,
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
                notePending={notePending}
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
    if (extractionReady) extractFields(fullTranscript)
  }, [clearError, extractFields, fullTranscript, extractionReady])
  const resetFinalExtraction = useCallback(() => {
    hasDoneFinalExtractionRef.current = false
  }, [])
  return { ...extraction, retry, resetFinalExtraction }
}

function useNutshellSubmission(
  {
    formatted,
    affectedSpeakers,
    captureGaps,
    isCapturing,
    isDraining,
  }: TranscriptionState,
  clearAll: () => void,
  onSuccess: () => void,
) {
  const getFormData = useFormStore((s) => s.getFormData)
  const ballpark = useFormStore((s) => s.ballpark)
  const additionalContacts = useFormStore((s) => s.additionalContacts)
  const draftEpoch = useFormStore((s) => s.draftEpoch)
  const [pendingNotes, setPendingNotes] = useState<PendingNote[]>([])
  const [checkingLeadId, setCheckingLeadId] = useState<number | null>(null)
  const notePending = pendingNotes.some((note) => note.draft === draftEpoch)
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
  function updatePendingNote(leadId: number, changes: Partial<PendingNote>) {
    setPendingNotes((notes) =>
      notes.map((item) =>
        item.leadId === leadId ? { ...item, ...changes } : item,
      ),
    )
  }
  async function copyNote(note: PendingNote) {
    try {
      await navigator.clipboard.writeText(note.text)
      updatePendingNote(note.leadId, { copied: true })
      showSuccessToast('Note copied')
    } catch {
      showErrorToast('Allow clipboard access to copy this note.')
    }
  }
  async function recoverNote(note: PendingNote) {
    if (checkingLeadId !== null || !note.action) return
    dismissToasts()
    setCheckingLeadId(note.leadId)
    try {
      const response = await fetch('/api/nutshell/recover-note', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ leadId: note.leadId, text: note.text }),
      })
      const result: NutshellResult = await response.json()
      if (!response.ok || result.leadId !== note.leadId || !result.noteDelivery)
        throw new Error()
      const pending = pendingNote(result, note.draft, note.text)
      if (pending) {
        updatePendingNote(note.leadId, pending)
        showErrorToast(
          'Note still unverified. Check the existing lead in Nutshell.',
        )
        return
      }
      setPendingNotes((notes) =>
        notes.filter((item) => item.leadId !== note.leadId),
      )
      if (useFormStore.getState().draftEpoch === note.draft) {
        clearAllWithValidation()
      }
      showSuccessToast(`Note verified for lead ${note.leadId}`)
    } catch {
      showErrorToast('Could not verify the note. The lead already exists.')
    } finally {
      setCheckingLeadId(null)
    }
  }
  const submit = useCallback(async () => {
    dismissToasts()
    if (isCapturing || isDraining) {
      showErrorToast(
        'Wait for the call and transcription to finish before submitting to Nutshell.',
      )
      return
    }
    setIsSubmittingNutshell(true)
    setNutshellStatus('idle')
    setNutshellMessage('')
    setValidationErrors([])
    const formData = getFormData()
    const draft = useFormStore.getState().draftEpoch
    const mockupEpoch = useMockupStore.getState().epoch
    const nutshellLeadRequest = {
      ...buildNutshellPayload(
        formData,
        ballpark,
        formatted,
        additionalContacts,
      ),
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
      const finishSubmission = (keepDraft: boolean) => {
        if (useFormStore.getState().draftEpoch !== draft) return
        if (!keepDraft) clearAll()
        onSuccess()
      }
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
      const pending = response.ok && pendingNote(result, draft, formatted)
      if (pending) {
        setPendingNotes((notes) => [...notes, pending])
        finishSubmission(true)
        if (result.imageAttachmentFailed)
          showErrorToast(
            'Image attachment failed. Retry the image in Creative Studio.',
          )
        return
      }
      handleNutshellResponse(response, result, {
        updateSubmissionStatus: setNutshellStatus,
        updateSubmissionMessage: setNutshellMessage,
        setValidationErrors,
        clearAll: () => finishSubmission(false),
      })
    } catch {
      setNutshellStatus('error')
      setNutshellMessage('Connection failed')
      showErrorToast('Connection to Nutshell failed')
    } finally {
      setIsSubmittingNutshell(false)
    }
  }, [
    getFormData,
    ballpark,
    formatted,
    affectedSpeakers,
    captureGaps,
    isCapturing,
    isDraining,
    additionalContacts,
    clearAll,
    onSuccess,
  ])
  return {
    pendingNotes,
    copyNote,
    recoverNote,
    checkingLeadId,
    notePending,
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

function isTranscriberProcessing(isExtracting: boolean, status: string) {
  if (isExtracting) return true
  return ['Fetching', 'Connecting', 'Starting', 'Initializing'].some((text) =>
    status.includes(text),
  )
}

type TranscriberContentProps = {
  twilio: ReturnType<typeof useTwilioContext>
  transcription: ReturnType<typeof useOpenAITranscription>
  extraction: ReturnType<typeof useTranscriptExtraction>
  nutshell: ReturnType<typeof useNutshellSubmission>
  callerPhone: string
  isProcessing: boolean
  isLoadingBillboard: boolean
  billboardContext: string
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
  isProcessing,
  isLoadingBillboard,
  billboardContext,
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
            userEmail={twilio.userEmail}
            status={twilio.status}
            twilioReady={twilio.twilioReady}
            incomingCall={twilio.incomingCall}
            callActive={twilio.callActive}
            microphoneStatus={twilio.microphoneStatus}
            microphoneLevel={twilio.microphoneLevel}
            microphoneLabel={twilio.microphoneLabel}
            microphoneMessage={twilio.microphoneMessage}
            callerPhone={callerPhone}
            isProcessing={isProcessing}
            onClearAll={nutshell.clearAllWithValidation}
            onHangupCall={twilio.hangupCall}
            onAcceptCall={twilio.acceptCall}
            onRejectCall={twilio.rejectCall}
            isExtracting={extraction.isExtracting}
            isLoadingBillboard={isLoadingBillboard}
            billboardContext={billboardContext}
            extractionError={extraction.error}
            canRetry={extraction.canRetry}
            overallConfidence={extraction.overallConfidence}
            onRetryExtraction={extraction.retry}
            onClearError={extraction.clearError}
          />
          {nutshell.pendingNotes.length > 0 && (
            <div className="max-h-32 shrink-0 overflow-y-auto bg-amber-50 text-amber-950">
              {nutshell.pendingNotes.map((note) => (
                <div
                  key={note.leadId}
                  role="alert"
                  className="flex flex-wrap items-center gap-2 border-b border-amber-200 px-4 py-2 text-sm"
                >
                  <span className="mr-auto">
                    Lead {note.leadId} created. Note unverified. Copy before
                    leaving this page.
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => nutshell.copyNote(note)}
                  >
                    Copy note
                  </Button>
                  {note.action && (
                    <Button
                      size="sm"
                      disabled={nutshell.checkingLeadId !== null}
                      onClick={() => nutshell.recoverNote(note)}
                    >
                      {nutshell.checkingLeadId === note.leadId
                        ? 'Checking…'
                        : note.action === 'retry'
                          ? 'Retry note'
                          : 'Check note'}
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}
          <TabbedBody
            resetTrigger={resetTrigger}
            callerPhone={callerPhone}
            validationErrors={nutshell.validationErrors}
            transcripts={transcription.transcripts}
            onNutshellSubmit={nutshell.submit}
            isSubmittingNutshell={nutshell.isSubmittingNutshell}
            notePending={nutshell.notePending}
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
  const primary = useFormStore((s) => s.primaryInquiry)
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
    clearAll,
    callSession.markSubmitted,
  )
  useAutoLogout(
    sessionIssuedAt,
    callSession.hasActiveCall ||
      callSession.hasPendingSubmission ||
      nutshell.pendingNotes.some((note) => !note.copied) ||
      nutshell.isSubmittingNutshell,
  )
  const isProcessing = isTranscriberProcessing(
    extraction.isExtracting,
    twilio.status,
  )
  const currentMarketLocation = useMarketLocation()

  return (
    <TranscriberContent
      twilio={twilio}
      transcription={transcription}
      extraction={extraction}
      nutshell={nutshell}
      callerPhone={callerPhone}
      isProcessing={isProcessing}
      isLoadingBillboard={primary.status === 'pending'}
      billboardContext={primary.context ?? ''}
      resetTrigger={resetTrigger}
      currentMarketLocation={currentMarketLocation}
      scrollRef={scrollRef}
    />
  )
}
