import { NextRequest, NextResponse } from 'next/server'
import { getPriceId, isPlan, stripe } from '@/lib/stripe'
import { createClient } from '@/lib/supabase/server'
import { getAppUrl } from '@/lib/appUrl'
import { jsonError, readJson } from '@/lib/http'

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return jsonError(401, 'unauthorized')

  const body = await readJson(req)
  const plan = body?.plan
  if (!isPlan(plan)) return jsonError(400, 'invalid_plan')

  const { data: profile, error } = await supabase
    .from('profiles')
    .select('stripe_customer_id, subscription_status')
    .eq('id', user.id)
    .single()
  if (error || !profile) return jsonError(500, 'profile_unavailable')

  if (profile.subscription_status === 'active') {
    return jsonError(409, 'already_subscribed', 'Předplatné už máš aktivní.')
  }

  try {
    const appUrl = getAppUrl()
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      payment_method_types: ['card'],
      customer: profile.stripe_customer_id ?? undefined,
      customer_email: profile.stripe_customer_id ? undefined : user.email,
      line_items: [{ price: getPriceId(plan), quantity: 1 }],
      client_reference_id: user.id,
      metadata: { user_id: user.id },
      subscription_data: { metadata: { user_id: user.id } },
      success_url: `${appUrl}/dashboard?subscribed=true`,
      cancel_url: `${appUrl}/dashboard`,
    })
    if (!session.url) throw new Error('Stripe returned no checkout URL')
    return NextResponse.json({ url: session.url })
  } catch (err) {
    console.error('stripe checkout failed', err)
    return jsonError(502, 'checkout_failed', 'Platební bránu se nepodařilo otevřít.')
  }
}
