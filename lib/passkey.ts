import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type VerifiedRegistrationResponse,
  type VerifiedAuthenticationResponse,
} from '@simplewebauthn/server'
import type {
  AuthenticatorTransportFuture,
  CredentialDeviceType,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
  AuthenticationResponseJSON,
} from '@simplewebauthn/types'
import { getDb } from '@/db'
import { passkey, user } from '@/db/schema'
import { eq } from 'drizzle-orm'
import { serverConfig } from '@/lib/config'

const rpName = serverConfig.passkey.rpName
const rpID = serverConfig.passkey.rpId
const origin = serverConfig.passkey.origin

export interface StoredPasskey {
  id: string
  userId: string
  credentialId: string
  publicKey: string
  counter: number
  deviceType: CredentialDeviceType | null
  transports: AuthenticatorTransportFuture[] | null
  name: string
  createdAt: Date
}

export async function getPasskeysByUserId(
  userId: string,
): Promise<StoredPasskey[]> {
  const db = await getDb()
  const passkeys = await db
    .select()
    .from(passkey)
    .where(eq(passkey.userId, userId))

  return passkeys.map((passkeyRecord) => ({
    id: passkeyRecord.id,
    userId: passkeyRecord.userId,
    credentialId: passkeyRecord.credentialId,
    publicKey: passkeyRecord.publicKey,
    counter: passkeyRecord.counter,
    deviceType: passkeyRecord.deviceType as CredentialDeviceType | null,
    transports: passkeyRecord.transports
      ? JSON.parse(passkeyRecord.transports)
      : null,
    name: passkeyRecord.name || 'Passkey',
    createdAt: passkeyRecord.createdAt,
  }))
}

export async function getPasskeyByCredentialId(
  credentialId: string,
): Promise<StoredPasskey | null> {
  const db = await getDb()
  const [passkeyRecord] = await db
    .select()
    .from(passkey)
    .where(eq(passkey.credentialId, credentialId))
    .limit(1)

  if (!passkeyRecord) return null

  return {
    id: passkeyRecord.id,
    userId: passkeyRecord.userId,
    credentialId: passkeyRecord.credentialId,
    publicKey: passkeyRecord.publicKey,
    counter: passkeyRecord.counter,
    deviceType: passkeyRecord.deviceType as CredentialDeviceType | null,
    transports: passkeyRecord.transports
      ? JSON.parse(passkeyRecord.transports)
      : null,
    name: passkeyRecord.name || 'Passkey',
    createdAt: passkeyRecord.createdAt,
  }
}

export async function getUserByEmail(email: string) {
  const db = await getDb()
  const [matchingUser] = await db
    .select()
    .from(user)
    .where(eq(user.email, email))
    .limit(1)
  return matchingUser || null
}

export async function savePasskey(data: {
  id: string
  userId: string
  credentialId: string
  publicKey: string
  counter: number
  deviceType?: string
  transports?: string[]
  name?: string
}) {
  const db = await getDb()
  await db.insert(passkey).values({
    id: data.id,
    userId: data.userId,
    credentialId: data.credentialId,
    publicKey: data.publicKey,
    counter: data.counter,
    deviceType: data.deviceType || null,
    transports: data.transports ? JSON.stringify(data.transports) : null,
    name: data.name || 'Passkey',
  })
}

export async function updatePasskeyCounter(
  credentialId: string,
  newCounter: number,
) {
  const db = await getDb()
  await db
    .update(passkey)
    .set({ counter: newCounter })
    .where(eq(passkey.credentialId, credentialId))
}

export async function deletePasskey(passkeyId: string) {
  const db = await getDb()
  await db.delete(passkey).where(eq(passkey.id, passkeyId))
}

export async function generatePasskeyRegistrationOptions(
  userId: string,
  userEmail: string,
): Promise<PublicKeyCredentialCreationOptionsJSON> {
  const existingPasskeys = await getPasskeysByUserId(userId)

  const options = await generateRegistrationOptions({
    rpName,
    rpID,
    userName: userEmail,
    userDisplayName: userEmail.split('@')[0],
    attestationType: 'none',
    excludeCredentials: existingPasskeys.map((passkeyRecord) => ({
      id: passkeyRecord.credentialId,
      transports: passkeyRecord.transports || undefined,
    })),
    authenticatorSelection: {
      residentKey: 'required',
      userVerification: 'preferred',
    },
  })

  return options
}

export async function verifyPasskeyRegistration(
  userId: string,
  response: RegistrationResponseJSON,
  expectedChallenge: string,
  passkeyName?: string,
): Promise<VerifiedRegistrationResponse> {
  const verification = await verifyRegistrationResponse({
    response,
    expectedChallenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
  })

  if (verification.verified && verification.registrationInfo) {
    const { credential, credentialDeviceType } = verification.registrationInfo

    const passkeyId = crypto.randomUUID()

    await savePasskey({
      id: passkeyId,
      userId,
      credentialId: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString('base64'),
      counter: credential.counter,
      deviceType: credentialDeviceType,
      transports: response.response.transports,
      name: passkeyName || 'Passkey',
    })
  }

  return verification
}

export async function generatePasskeyAuthenticationOptions(
  email?: string,
): Promise<PublicKeyCredentialRequestOptionsJSON> {
  let allowCredentials:
    | { id: string; transports?: AuthenticatorTransportFuture[] }[]
    | undefined

  if (email) {
    const matchingUser = await getUserByEmail(email)
    if (matchingUser) {
      const userPasskeys = await getPasskeysByUserId(matchingUser.id)
      allowCredentials = userPasskeys.map((passkeyRecord) => ({
        id: passkeyRecord.credentialId,
        transports: passkeyRecord.transports || undefined,
      }))
    }
  }

  const options = await generateAuthenticationOptions({
    rpID,
    userVerification: 'preferred',
    allowCredentials,
  })

  return options
}

export async function verifyPasskeyAuthentication(
  response: AuthenticationResponseJSON,
  expectedChallenge: string,
): Promise<{
  verification: VerifiedAuthenticationResponse
  userId: string
} | null> {
  const storedPasskey = await getPasskeyByCredentialId(response.id)

  if (!storedPasskey) {
    return null
  }

  const verification = await verifyAuthenticationResponse({
    response,
    expectedChallenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    credential: {
      id: storedPasskey.credentialId,
      publicKey: Buffer.from(storedPasskey.publicKey, 'base64'),
      counter: storedPasskey.counter,
      transports: storedPasskey.transports || undefined,
    },
  })

  if (verification.verified) {
    await updatePasskeyCounter(
      storedPasskey.credentialId,
      verification.authenticationInfo.newCounter,
    )
  }

  const db = await getDb()
  const [passkeyRecord] = await db
    .select({ userId: passkey.userId })
    .from(passkey)
    .where(eq(passkey.credentialId, response.id))
    .limit(1)

  return {
    verification,
    userId: passkeyRecord?.userId || storedPasskey.userId,
  }
}

export const passkeyConfig = {
  rpName,
  rpID,
  origin,
}
