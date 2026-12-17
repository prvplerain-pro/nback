import { NextResponse } from 'next/server'
import { stripe } from '@/lib/stripe'
import { createClient } from '@/lib/supabase/server'
import { getAppUrl } from '@/lib/appUrl'
import { jsonError } from '@/lib/http'

export async function POST() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return jsonError(401, 'unauthorized')

  const { data: profile } = await supabase
    .from('profiles')
    .select('stripe_customer_id')
    .eq('id', user.id)
    .single()

  if (!profile?.stripe_customer_id) {
    return jsonError(400, 'no_subscription', 'Žádné předplatné')
  }

  try {
    const session = await stripe.billingPortal.sessions.create({
      customer: profile.stripe_customer_id,
      return_url: `${getAppUrl()}/settings`,
    })
    return NextResponse.json({ url: session.url })
  } catch (err) {
    console.error('stripe portal failed', err)
    return jsonError(502, 'portal_failed', 'Nepodařilo se otevřít portál.')
  }
}
