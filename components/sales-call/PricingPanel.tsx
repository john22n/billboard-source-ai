'use client'

import { useEffect, useState } from 'react'
import { useFormStore } from '@/stores/formStore'
import { pricingLocation } from '@/lib/market-pricing'
import { ChevronDown, ChevronUp } from 'lucide-react'

interface PricingCard {
  market: string
  type: 'market-range' | 'general-range' | 'avg-views' | 'four-week-only'
  label: string
  data: string[]
  note?: string
  subtitle?: string
  subtitleData?: string
  tiers?: { label: string; range: string }[]
}

export function PricingPanel() {
  const inquiry = useFormStore((s) =>
    s.activeMarketIndex === 0
      ? s.primaryInquiry
      : s.additionalMarkets[s.activeMarketIndex - 1]?.inquiry,
  )
  const replaceInquiry = useFormStore((s) => s.replaceInquiry)
  const [activeTab, setActiveTab] = useState<'estimate' | 'details'>('estimate')

  // ✅ Collapsible state for mobile - starts collapsed
  const [isCollapsed, setIsCollapsed] = useState(true)

  const currentLocation = inquiry ? pricingLocation(inquiry) : ''
  const currentMarketContext = inquiry?.context ?? ''
  useEffect(() => {
    if (inquiry?.status !== 'unpriced' || currentLocation.length < 3) return
    const timer = setTimeout(async () => {
      const pending = { ...inquiry, status: 'pending' as const }
      replaceInquiry(inquiry, pending)
      try {
        const { id, city, state, area } = inquiry
        const response = await fetch('/api/billboard-pricing', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            inquiry: { id, city, state, area },
            transcript: `The customer is interested in billboard advertising in ${currentLocation}.`,
          }),
        })
        if (!response.ok) throw new Error('Pricing request failed')
        const { context, pricing, receipt, topResult } = await response.json()
        const available = pricing?.ranges?.length > 0
        replaceInquiry(pending, {
          ...pending,
          context,
          pricing,
          receipt,
          views: topResult?.avg_daily_views?.match(/[\d,]+/)?.[0],
          status: available ? (receipt ? 'available' : 'failed') : 'no_match',
        })
      } catch {
        replaceInquiry(pending, { ...pending, status: 'failed' })
      }
    }, 800)
    return () => clearTimeout(timer)
  }, [inquiry, currentLocation, replaceInquiry])

  // Parse functions
  const parseContextForDetails = (context: string) => {
    if (!context) return []
    const results: { label: string; value: string }[] = []
    const lines = context.split('\n')
    let currentLabel = ''
    let currentValue = ''

    for (const line of lines) {
      const colonIndex = line.indexOf(':')
      if (colonIndex > 0 && colonIndex < 30) {
        if (currentLabel) {
          results.push({ label: currentLabel, value: currentValue.trim() })
        }
        currentLabel = line.substring(0, colonIndex + 1)
        currentValue = line.substring(colonIndex + 1).trim()
      } else if (currentLabel && line.trim()) {
        currentValue += ' ' + line.trim()
      }
    }
    if (currentLabel) {
      results.push({ label: currentLabel, value: currentValue.trim() })
    }
    return results
  }

  const parsePricingData = (): PricingCard[] => {
    const pricing = inquiry?.pricing
    if (!pricing?.ranges.length) return []

    const cards: PricingCard[] = []
    const range = pricing.ranges[0].text
    const market = currentLocation

    // PRIORITY 1: BLUE - has BOTH Average Daily Views AND 4-Week Range
    if (inquiry.views && pricing.source === 'four_week') {
      cards.push({
        market,
        type: 'avg-views',
        label: 'Avg Daily Views',
        data: [inquiry.views],
        subtitle: '4-Wk Range',
        subtitleData: range,
        note: '*Rates vary by location.',
      })
    }
    // PRIORITY 2: GREEN - has 4-Week Range only (no avg views)
    else if (pricing.source === 'four_week') {
      cards.push({
        market,
        type: 'four-week-only',
        label: '4-Week Range',
        data: [range],
        note: '*Rates vary by location.',
      })
    }
    // PRIORITY 3: PURPLE - has Market Range
    else if (pricing.source === 'market') {
      cards.push({
        market,
        type: 'market-range',
        label: 'Market Range',
        data: [range],
        subtitle: pricing.market?.split(',')[0].trim(),
        note: '*This is the known range for the greater market. Check map for city specifc intel.',
      })
    }
    // PRIORITY 4: BLACK - has General Pricing with market size tiers
    else {
      cards.push({
        market,
        type: 'general-range',
        label: 'General Range',
        data: [range],
        tiers:
          pricing.source === 'general'
            ? pricing.ranges.map(({ label, text }) => ({ label, range: text }))
            : undefined,
        note: '*No specific data. Use general range.',
      })
    }

    return cards
  }

  const pricingCards = parsePricingData()
  const parsedDetails = parseContextForDetails(currentMarketContext)

  const getCardColors = (type: PricingCard['type']) => {
    switch (type) {
      case 'avg-views':
        return { primary: '#2563eb', text: '#2563eb' }
      case 'four-week-only':
        return { primary: '#16a34a', text: '#16a34a' }
      case 'market-range':
        return { primary: '#7c3aed', text: '#7c3aed' }
      case 'general-range':
        return { primary: '#000000', text: '#000000' }
      default:
        return { primary: '#000000', text: '#000000' }
    }
  }

  const isLoadingData = inquiry?.status === 'pending'

  // Get a preview of the pricing for collapsed state
  const getPricingPreview = () => {
    if (isLoadingData) return 'Loading...'
    if (pricingCards.length > 0) {
      const card = pricingCards[0]
      if (card.subtitleData) return card.subtitleData
      if (card.data.length > 0) return card.data[0]
      if (card.tiers && card.tiers.length > 0) return card.tiers[0].range
    }
    if (currentLocation) return 'No data'
    return 'Enter location'
  }

  return (
    <div
      className={`
      flex flex-col transition-all duration-300 w-full 
      xl:w-[400px] xl:flex-shrink-0 xl:h-full
      ${isCollapsed ? 'flex-shrink-0' : 'min-h-[350px] sm:min-h-[400px]'}
      xl:min-h-0 overflow-visible xl:overflow-hidden
    `}
    >
      {/* Mobile Collapsible Header - Only shows on mobile/tablet */}
      <button
        onClick={() => setIsCollapsed(!isCollapsed)}
        className="xl:hidden flex items-center justify-between w-full py-3 px-4 bg-gradient-to-r from-orange-500 to-indigo-600 text-white rounded-lg shadow-md active:scale-[0.98] transition-transform"
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-lg flex-shrink-0">💰</span>
          <span className="font-bold text-sm flex-shrink-0">Pricing</span>
          {currentLocation && (
            <span className="text-xs opacity-80 truncate">
              • {currentLocation}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          <span className="text-xs font-bold bg-white/20 px-2 py-0.5 rounded whitespace-nowrap">
            {getPricingPreview()}
          </span>
          {isCollapsed ? (
            <ChevronDown className="w-5 h-5" />
          ) : (
            <ChevronUp className="w-5 h-5" />
          )}
        </div>
      </button>

      {/* Content Container - Hidden when collapsed on mobile, always visible on xl+ */}
      <div
        className={`
        bg-white rounded-xl p-3 sm:p-4 flex flex-col min-h-0 overflow-hidden
        ${isCollapsed ? 'hidden xl:flex xl:h-full' : 'flex flex-1 mt-2 xl:mt-0 max-h-[60vh] xl:max-h-none'}
        xl:rounded-xl
      `}
      >
        {/* Header Tabs */}
        <div className="flex mb-3 flex-shrink-0 justify-center">
          <button
            onClick={() => setActiveTab('estimate')}
            className={`px-3 sm:px-4 py-1.5 sm:py-2 border-black font-bold text-xs sm:text-sm shadow-sm transition-colors ${
              activeTab === 'estimate'
                ? 'bg-white text-black border-2'
                : 'bg-white text-black border-b-2 hover:bg-gray-100'
            }`}
          >
            ESTIMATE
          </button>
          <button
            onClick={() => setActiveTab('details')}
            className={`px-3 sm:px-4 py-1.5 sm:py-2 border-black font-bold text-xs sm:text-sm shadow-sm transition-colors ${
              activeTab === 'details'
                ? 'bg-white text-black border-2'
                : 'bg-white text-black border-b-2 hover:bg-gray-100'
            }`}
          >
            DETAILS
          </button>
        </div>

        {/* Content Area */}
        <div className="flex-1 overflow-y-auto min-h-0 space-y-3 sm:space-y-4">
          {activeTab === 'estimate' && (
            <>
              {isLoadingData && (
                <div className="flex flex-col items-center justify-center py-6 sm:py-12">
                  <div className="w-8 h-8 sm:w-12 sm:h-12 border-4 border-blue-200 border-t-blue-600 rounded-full animate-spin"></div>
                  <p className="text-slate-600 font-medium mt-2 sm:mt-4 text-xs text-center">
                    Loading pricing data...
                  </p>
                </div>
              )}

              {!isLoadingData &&
                pricingCards.map((card, index) => {
                  const colors = getCardColors(card.type)
                  return (
                    <div key={index}>
                      <div className="text-center py-2 sm:py-3 border-b-2 border-black">
                        <h2
                          className="text-lg sm:text-2xl xl:text-3xl font-bold"
                          style={{ color: colors.text }}
                        >
                          {card.market}
                        </h2>
                      </div>
                      <div
                        className="text-center py-1.5 sm:py-3 border-l-2 border-r-2 border-black text-white font-bold text-sm sm:text-lg xl:text-xl"
                        style={{ backgroundColor: colors.primary }}
                      >
                        {card.label}
                      </div>

                      {card.type === 'market-range' && card.subtitle && (
                        <div
                          className="text-center py-1 sm:py-2 border-l-2 border-r-2 border-b-2 border-black font-bold text-sm sm:text-lg xl:text-xl bg-white"
                          style={{ color: colors.text }}
                        >
                          {card.subtitle}
                        </div>
                      )}

                      {card.tiers &&
                        card.tiers.map((tier, tierIdx) => (
                          <div key={tierIdx}>
                            <div
                              className="text-center py-1 sm:py-2 border-l-2 border-r-2 border-black font-semibold text-xs sm:text-sm"
                              style={{
                                backgroundColor: '#f3f4f6',
                                color: colors.text,
                              }}
                            >
                              {tier.label}
                            </div>
                            <div
                              className="text-center py-1.5 sm:py-3 border-2 border-t-0 border-black font-bold text-base sm:text-xl xl:text-2xl bg-white"
                              style={{ color: colors.text }}
                            >
                              {tier.range}
                            </div>
                          </div>
                        ))}

                      {!card.tiers &&
                        card.data.map((item, idx) => (
                          <div
                            key={idx}
                            className="text-center py-1.5 sm:py-3 border-2 border-t-0 border-black font-bold text-base sm:text-xl xl:text-2xl bg-white"
                            style={{ color: colors.text }}
                          >
                            {item}
                          </div>
                        ))}

                      {card.type === 'avg-views' && card.subtitle && (
                        <>
                          <div
                            className="text-center text-sm sm:text-lg xl:text-xl py-1 sm:py-2 border-l-2 border-r-2 border-black text-white font-bold mt-1.5 sm:mt-3"
                            style={{ backgroundColor: colors.primary }}
                          >
                            {card.subtitle}
                          </div>
                          <div
                            className="text-center text-lg sm:text-2xl xl:text-3xl py-2 sm:py-5 border-2 border-t-0 border-black font-bold bg-white"
                            style={{ color: colors.text }}
                          >
                            {card.subtitleData}
                          </div>
                        </>
                      )}
                      {card.note && (
                        <div className="px-2 sm:px-3 pt-1 sm:pt-2 pb-1.5 sm:pb-3 text-center">
                          <p
                            className="text-[9px] sm:text-xs italic font-medium"
                            style={{ color: colors.text }}
                          >
                            {card.note}
                          </p>
                        </div>
                      )}
                    </div>
                  )
                })}

              {!isLoadingData &&
                currentMarketContext &&
                pricingCards.length === 0 && (
                  <div className="bg-white rounded-lg p-3 sm:p-4 shadow-sm border border-slate-200">
                    <pre className="whitespace-pre-wrap font-sans text-slate-700 leading-relaxed text-[10px] sm:text-xs">
                      {currentMarketContext}
                    </pre>
                  </div>
                )}

              {!isLoadingData && !currentMarketContext && currentLocation && (
                <div className="flex flex-col items-center justify-center py-6 sm:py-12 text-center">
                  <div className="text-2xl sm:text-4xl mb-2">🔍</div>
                  <p className="text-slate-500 font-medium text-xs">
                    No pricing data found
                  </p>
                  <p className="text-slate-400 text-[10px] sm:text-xs mt-1">
                    for {currentLocation}
                  </p>
                </div>
              )}

              {!isLoadingData && !currentMarketContext && !currentLocation && (
                <div className="flex flex-col items-center justify-center py-6 sm:py-12 text-center">
                  <div className="text-2xl sm:text-4xl mb-2">📊</div>
                  <p className="text-slate-400 text-xs font-medium">
                    Enter a city and state
                  </p>
                  <p className="text-slate-300 text-[10px] sm:text-xs mt-1">
                    Pricing will auto-load
                  </p>
                </div>
              )}
            </>
          )}

          {activeTab === 'details' && (
            <>
              <h3 className="text-lg sm:text-2xl font-black text-slate-800 mb-2 sm:mb-3 border-b-2 border-slate-200 pb-1 sticky top-0 bg-white">
                Pricing Details
              </h3>
              {parsedDetails.length > 0 ? (
                <div className="space-y-1 sm:space-y-2">
                  {parsedDetails.map((field, idx) => (
                    <div
                      key={idx}
                      className="py-0.5 sm:py-1.5 border-b border-slate-100 last:border-b-0"
                    >
                      <span className="font-bold text-slate-800 text-[10px] sm:text-sm">
                        {field.label}
                      </span>
                      <span className="font-semibold text-blue-600 text-[10px] sm:text-sm ml-1">
                        {field.value}
                      </span>
                    </div>
                  ))}
                </div>
              ) : currentMarketContext ? (
                <p className="font-medium text-slate-700 text-xs sm:text-sm leading-relaxed">
                  {currentMarketContext.replace(/\n+/g, ' ').trim()}
                </p>
              ) : (
                <div className="text-center py-4 sm:py-8">
                  <div className="text-2xl sm:text-4xl mb-2">📋</div>
                  <p className="text-slate-500 text-xs sm:text-sm font-medium">
                    No details available yet
                  </p>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
