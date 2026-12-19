import { create } from 'zustand'

export const useDashboardStore = create<{
  activeTab: string
  transcriptStartedAt: number | null
  setActiveTab: (tab: string) => void
}>((set) => ({
  activeTab: 'form',
  transcriptStartedAt: null,
  setActiveTab: (activeTab) => set({ activeTab }),
}))
