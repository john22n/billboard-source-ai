import { NextRequest, NextResponse } from 'next/server'
import { cookies } from 'next/headers'
import { getSession } from '@/lib/auth'
import { verifyPasskeyRegistration } from '@/lib/passkey'
import type { RegistrationResponseJSON } from '@simplewebauthn/types'

export async function POST(request: NextRequest) {
  try {
    const session = await getSession()
    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const cookieStore = await cookies()
    const challenge = cookieStore.get('passkey_challenge')?.value

    if (!challenge) {
      return NextResponse.json(
        { error: 'Challenge expired or not found. Please try again.' },
        { status: 400 },
      )
    }

    const body = await request.json()
    const { response, name } = body as {
      response: RegistrationResponseJSON
      name?: string
    }

    if (!response) {
      return NextResponse.json(
        { error: 'Missing registration response' },
        { status: 400 },
      )
    }

    const verification = await verifyPasskeyRegistration(
      session.userId,
      response,
      challenge,
      name,
    )

    cookieStore.delete('passkey_challenge')

    if (verification.verified) {
      return NextResponse.json({
        verified: true,
        message: 'Passkey registered successfully',
      })
    } else {
      return NextResponse.json(
        { error: 'Verification failed' },
        { status: 400 },
      )
    }
  } catch {
    console.error('Error verifying registration')
    return NextResponse.json(
      { error: 'Failed to verify registration' },
      { status: 500 },
    )
  }
}
