import 'server-only'
import Stripe from 'stripe'

export type Plan = 'monthly' | 'annual'

export function isPlan(value: unknown): value is Plan {
  return value === 'monthly' || value === 'annual'
}

export function getPriceId(plan: Plan): string {
  const id = plan === 'monthly' ? process.env.STRIPE_PRICE_MONTHLY : process.env.STRIPE_PRICE_ANNUAL
  if (!id) throw new Error(`Stripe price for plan "${plan}" is not set`)
  return id
}

let stripeSingleton: Stripe | null = null

function getStripe(): Stripe {
  if (!stripeSingleton) {
    const key = process.env.STRIPE_SECRET_KEY
    if (!key) {
      throw new Error('STRIPE_SECRET_KEY is not set')
    }
    stripeSingleton = new Stripe(key, {
      apiVersion: '2025-02-24.acacia',
    })
  }
  return stripeSingleton
}

/** Lazy Stripe client — avoids instantiating during Next.js build when env may be missing. */
export const stripe = new Proxy({} as Stripe, {
  get(_, prop) {
    const client = getStripe()
    const value = Reflect.get(client as object, prop, client)
    return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(client) : value
  },
})
