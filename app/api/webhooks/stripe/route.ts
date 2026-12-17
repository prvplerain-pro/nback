import { NextRequest, NextResponse } from 'next/server'
import Stripe from 'stripe'
import { stripe } from '@/lib/stripe'
import { createAdminClient } from '@/lib/supabase/admin'
import { isUuid, jsonError } from '@/lib/http'

type Db = ReturnType<typeof createAdminClient>
type SubscriptionStatus = 'active' | 'inactive' | 'canceled'

function idOf(value: string | { id: string } | null | undefined): string | null {
  if (!value) return null
  return typeof value === 'string' ? value : value.id
}

// past_due keeps access while Stripe retries the payment.
function mapStatus(status: Stripe.Subscription.Status): SubscriptionStatus {
  switch (status) {
    case 'active':
    case 'trialing':
    case 'past_due':
      return 'active'
    case 'canceled':
    case 'incomplete_expired':
      return 'canceled'
    default: // incomplete, unpaid, paused
      return 'inactive'
  }
}

async function handleCheckout(db: Db, session: Stripe.Checkout.Session, forcePaid: boolean) {
  if (session.mode !== 'subscription') return
  const userId = session.metadata?.user_id ?? session.client_reference_id
  if (!isUuid(userId)) return // not created by our checkout route

  const paid =
    forcePaid || session.payment_status === 'paid' || session.payment_status === 'no_payment_required'

  const { data, error } = await db.rpc('activate_subscription', {
    p_user_id: userId,
    p_customer_id: idOf(session.customer),
    p_subscription_id: idOf(session.subscription),
    p_paid: paid,
  })
  if (error) throw error
  if (data && typeof data === 'object' && 'error' in data) {
    console.warn('checkout for unknown user', { userId, sessionId: session.id })
  }
}

async function syncSubscription(db: Db, sub: Stripe.Subscription, deleted: boolean) {
  const status: SubscriptionStatus = deleted ? 'canceled' : mapStatus(sub.status)

  const bySub = await db
    .from('profiles')
    .update({ subscription_status: status })
    .eq('stripe_subscription_id', sub.id)
    .select('id')
  if (bySub.error) throw bySub.error
  if (bySub.data.length > 0) return

  // Event arrived before checkout.session.completed: link it via metadata,
  // but never overwrite a different subscription the user already has.
  const userId = sub.metadata?.user_id
  if (!isUuid(userId)) return
  const byUser = await db
    .from('profiles')
    .update({
      subscription_status: status,
      stripe_subscription_id: sub.id,
      stripe_customer_id: idOf(sub.customer),
    })
    .eq('id', userId)
    .is('stripe_subscription_id', null)
  if (byUser.error) throw byUser.error
}

export async function POST(req: NextRequest) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET
  const signature = req.headers.get('stripe-signature')
  if (!secret) {
    console.error('STRIPE_WEBHOOK_SECRET is not set')
    return jsonError(500, 'not_configured')
  }
  if (!signature) return jsonError(400, 'missing_signature')

  const body = await req.text()
  let event: Stripe.Event
  try {
    event = stripe.webhooks.constructEvent(body, signature, secret)
  } catch {
    return jsonError(400, 'invalid_signature')
  }

  const db = createAdminClient()

  // Idempotency: each event is processed once, even if Stripe delivers it again.
  const claim = await db.from('stripe_events').insert({ id: event.id, type: event.type })
  if (claim.error) {
    if (claim.error.code === '23505') return NextResponse.json({ received: true, duplicate: true })
    console.error('stripe_events insert failed', claim.error)
    return jsonError(500, 'storage_error')
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed':
        await handleCheckout(db, event.data.object, false)
        break
      case 'checkout.session.async_payment_succeeded':
        await handleCheckout(db, event.data.object, true)
        break
      case 'customer.subscription.updated':
        await syncSubscription(db, event.data.object, false)
        break
      case 'customer.subscription.deleted':
        await syncSubscription(db, event.data.object, true)
        break
    }
  } catch (err) {
    console.error(`stripe webhook ${event.type} (${event.id}) failed`, err)
    // Release the claim so Stripe's retry gets processed.
    await db.from('stripe_events').delete().eq('id', event.id)
    return jsonError(500, 'processing_failed')
  }

  return NextResponse.json({ received: true })
}
