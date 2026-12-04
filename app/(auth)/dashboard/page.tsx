import { redirect } from 'next/navigation'
import { Suspense } from 'react'
import { AppSidebar } from '@/components/app-sidebar'
import { SiteHeader } from '@/components/site-header'
import { SidebarOverlay } from '@/components/SidebarOverlay'
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar'
import SalesCallTranscriber from '@/components/SalesCallTranscriber'
import { getSession } from '@/lib/auth'
import { serverConfig } from '@/lib/config'
import { LaunchAnnouncement } from '@/components/launch-announcement'

export const dynamic = 'force-dynamic'

function DashboardSkeleton() {
  return (
    <div className="h-full animate-pulse">
      <div className="h-full max-w-[1800px] mx-auto flex flex-col">
        <div className="bg-white rounded-lg shadow-2xl h-full flex flex-col">
          <div className="bg-gradient-to-r from-blue-600 to-indigo-600 h-20 rounded-t-lg" />
          <div className="flex-1 p-4 space-y-4">
            <div className="h-10 bg-slate-200 rounded w-full" />
            <div className="flex gap-4 flex-1">
              <div className="flex-[2] bg-slate-100 rounded-lg" />
              <div className="w-96 bg-slate-100 rounded-lg" />
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

export default async function Page() {
  const session = await getSession()

  if (!session) {
    redirect('/login')
  }

  return (
    <SidebarProvider
      defaultOpen={false}
      className="min-h-0"
      style={
        {
          '--sidebar-width': 'calc(var(--spacing) * 72)',
          '--header-height': 'calc(var(--spacing) * 12)',
        } as React.CSSProperties
      }
    >
      <SidebarOverlay />
      <AppSidebar
        variant="sidebar"
        user={{
          name: session.email.split('@')[0],
          email: session.email,
          avatar: '',
          role: session.role ?? undefined,
        }}
      />
      <SidebarInset className="flex flex-col h-dvh min-h-0 overflow-hidden bg-gradient-to-br from-slate-50 via-blue-50 to-indigo-50">
        <SiteHeader />
        <LaunchAnnouncement autoDismiss />
        <div className="flex-1 min-h-0 overflow-hidden p-0 m-0">
          <Suspense fallback={<DashboardSkeleton />}>
            <SalesCallTranscriber
              sessionIssuedAt={session.sessionStartedAt}
              assessmentsEnabled={serverConfig.callAssessments.enabled}
            />
          </Suspense>
        </div>
      </SidebarInset>
    </SidebarProvider>
  )
}
