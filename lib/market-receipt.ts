import { SignJWT, jwtVerify } from 'jose'
import { serverConfig } from '@/lib/config'
import type { MarketPricing, MarketTarget } from './market-pricing'

type Session = { userId: string; sessionStartedAt: number }
const key = () => new TextEncoder().encode(serverConfig.auth.jwtSecret)
const audience = 'market-pricing-v1'
const binding = ({ id, city, state, area }: MarketTarget) =>
  JSON.stringify([id, city.trim(), state.trim(), area.trim()])

export function signMarketReceipt(
  session: Session,
  inquiry: MarketTarget,
  pricing: MarketPricing,
) {
  return new SignJWT({
    session: session.sessionStartedAt,
    inquiry: binding(inquiry),
    pricing,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(session.userId)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime('10h')
    .sign(key())
}

export async function verifyMarketReceipt(
  session: Session,
  inquiry: MarketTarget,
  receipt: string,
): Promise<MarketPricing | null> {
  try {
    const { payload } = await jwtVerify<{ pricing: MarketPricing }>(
      receipt,
      key(),
      { algorithms: ['HS256'], audience, subject: session.userId },
    )
    if (
      payload.session !== session.sessionStartedAt ||
      payload.inquiry !== binding(inquiry)
    )
      return null
    return payload.pricing ?? null
  } catch {
    return null
  }
}
