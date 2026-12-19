import { compare, hash } from 'bcrypt'
import { nanoid } from 'nanoid'
import { cookies } from 'next/headers'
import { getDb } from '@/db'
import { user } from '@/db/schema'
import * as jose from 'jose'
import { cache } from 'react'
import { serverConfig } from '@/lib/config'
import { eq } from 'drizzle-orm'
import {
  logAuthenticationFailure,
  type AuthenticationStage,
} from '@/lib/auth-diagnostics'

interface JWTPayload {
  userId: string
  email?: string
  [key: string]: string | number | boolean | null | undefined
}

export class SessionUnavailableError extends Error {
  constructor() {
    super('Session verification unavailable')
  }
}

const JWT_SECRET = new TextEncoder().encode(serverConfig.auth.jwtSecret)

const JWT_EXPIRATION = '10h'

export async function hashPassword(password: string) {
  return hash(password, 10)
}

export async function verifyPassword(password: string, hashedPassword: string) {
  return compare(password, hashedPassword)
}

export async function createUser(
  email: string,
  password: string,
  role: string = 'user',
  twilioPhoneNumber?: string,
) {
  const hashedPassword = await hashPassword(password)
  const id = nanoid()

  try {
    const db = await getDb()
    await db.insert(user).values({
      id,
      email,
      password: hashedPassword,
      role,
      twilioPhoneNumber: twilioPhoneNumber || null,
    })
    return { id, email }
  } catch {
    console.error('Error creating user')
    return null
  }
}

export async function generateJWT(payload: JWTPayload) {
  return await new jose.SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(JWT_EXPIRATION)
    .sign(JWT_SECRET)
}

export async function verifyJWT(token: string): Promise<JWTPayload | null> {
  try {
    const { payload } = await jose.jwtVerify(token, JWT_SECRET)
    return payload as JWTPayload
  } catch (error: unknown) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ERR_JWT_EXPIRED'
    ) {
      console.log('🔒 Token expired - logging out')
    } else {
      console.error('JWT verification failed')
    }
    return null
  }
}

async function setAuthCookie(token: string) {
  const cookieStore = await cookies()
  cookieStore.set({
    name: 'auth_token',
    value: token,
    httpOnly: true,
    secure: serverConfig.auth.secureCookies,
    path: '/',
    sameSite: 'lax',
  })
}

export async function createSession(
  userId: string,
  email: string,
  role: string = 'user',
) {
  try {
    const token = await generateJWT({ userId, email, role })

    await setAuthCookie(token)

    return true
  } catch (error) {
    logAuthenticationFailure('session.create', error)
    return false
  }
}

export async function extendSessionForCall(
  session: {
    userId: string
    email: string
    role: string
    issuedAt: number
    sessionStartedAt: number
  },
  activeCallSid: string,
) {
  try {
    const token = await generateJWT({
      userId: session.userId,
      email: session.email,
      role: session.role,
      sessionStartedAt: session.sessionStartedAt,
      activeCallSid,
    })
    await setAuthCookie(token)
    return true
  } catch {
    console.error('Error extending session for call')
    return false
  }
}

export const getSession = cache(async () => {
  let stage: AuthenticationStage = 'session.cookies'
  try {
    const cookieStore = await cookies()
    const token = cookieStore.get('auth_token')?.value

    if (!token) return null

    const payload = await verifyJWT(token)
    if (!payload) return null

    stage = 'session.database'
    const db = await getDb()
    stage = 'session.account'
    const [currentUser] = await db
      .select({
        email: user.email,
        role: user.role,
        twilioPhoneNumber: user.twilioPhoneNumber,
        taskRouterWorkerSid: user.taskRouterWorkerSid,
        workerActivity: user.workerActivity,
      })
      .from(user)
      .where(eq(user.id, payload.userId))
      .limit(1)
    if (!currentUser) return null

    return {
      userId: payload.userId,
      email: currentUser.email,
      role: currentUser.role || 'user',
      twilioPhoneNumber: currentUser.twilioPhoneNumber,
      taskRouterWorkerSid: currentUser.taskRouterWorkerSid,
      workerActivity: currentUser.workerActivity,
      issuedAt: payload.iat as number,
      sessionStartedAt:
        typeof payload.sessionStartedAt === 'number'
          ? payload.sessionStartedAt
          : (payload.iat as number),
      activeCallSid:
        typeof payload.activeCallSid === 'string'
          ? payload.activeCallSid
          : undefined,
    }
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes('During prerendering, `cookies()` rejects')
    ) {
      console.log(
        'Cookies not available during prerendering, returning null session',
      )
      return null
    }
    logAuthenticationFailure(stage, error)
    throw new SessionUnavailableError()
  }
})

export const getSessionWithoutRefresh = getSession

export async function deleteSession() {
  const cookieStore = await cookies()
  cookieStore.delete('auth_token')
}
