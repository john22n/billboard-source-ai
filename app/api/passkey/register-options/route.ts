import { NextResponse } from 'next/server'
import { cookies } from 'next/headers'
import { getSession } from '@/lib/auth'
import { serverConfig } from '@/lib/config'
import { generatePasskeyRegistrationOptions } from '@/lib/passkey'

export async function POST() {
  try {
    const session = await getSession()
    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const options = await generatePasskeyRegistrationOptions(
      session.userId,
      session.email,
    )

    const cookieStore = await cookies()
    cookieStore.set({
      name: 'passkey_challenge',
      value: options.challenge,
      httpOnly: true,
      secure: serverConfig.auth.secureCookies,
      maxAge: 60 * 5,
      path: '/',
      sameSite: 'strict',
    })

    return NextResponse.json(options)
  } catch {
    console.error('Error generating registration options')
    return NextResponse.json(
      { error: 'Failed to generate registration options' },
      { status: 500 },
    )
  }
}
