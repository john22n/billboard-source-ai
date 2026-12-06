'use client'

import { LoginForm } from '@/components/login-form'
import { LaunchAnnouncement } from '@/components/launch-announcement'
import { LoginScene } from '@/components/login-scene'

export default function LoginPage() {
  return (
    <div className="grid min-h-svh lg:grid-cols-2 bg-primary-foreground">
      <div className="flex flex-col gap-4 p-6 md:p-10">
        <div className="flex flex-1 items-center justify-center">
          <div className="w-full max-w-xs">
            <LoginForm />
          </div>
        </div>
      </div>
      <div className="bg-muted relative hidden lg:block">
        <LoginScene />
      </div>
      <LaunchAnnouncement />
    </div>
  )
}
