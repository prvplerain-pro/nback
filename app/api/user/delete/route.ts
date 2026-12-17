import { NextRequest, NextResponse } from 'next/server'
import { stripe } from '@/lib/stripe'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { jsonError, readJson } from '@/lib/http'

function stripeErrorCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err
    ? String((err as { code?: unknown }).code)
    : undefined
}

// Deletes the account and all its data (GDPR art. 17). The user must type their
// e-mail to confirm. A running Stripe subscription is cancelled first; invoices
// stay in Stripe because accounting law requires keeping them.
export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return jsonError(401, 'unauthorized')

  const body = await readJson(req)
  const confirmEmail = typeof body?.confirmEmail === 'string' ? body.confirmEmail.trim().toLowerCase() : ''
  if (!user.email || confirmEmail !== user.email.toLowerCase()) {
    return jsonError(400, 'confirmation_mismatch', 'Zadaný e-mail nesouhlasí s účtem.')
  }

  const db = createAdminClient()
  const { data: profile, error } = await db
    .from('profiles')
    .select('stripe_subscription_id')
    .eq('id', user.id)
    .maybeSingle()
  if (error) {
    console.error('delete: profile query failed', error)
    return jsonError(500, 'delete_failed', 'Účet se nepodařilo smazat.')
  }

  const subscriptionId = (profile as { stripe_subscription_id: string | null } | null)?.stripe_subscription_id
  if (subscriptionId) {
    try {
      const sub = await stripe.subscriptions.retrieve(subscriptionId)
      if (sub.status !== 'canceled' && sub.status !== 'incomplete_expired') {
        await stripe.subscriptions.cancel(sub.id)
      }
    } catch (err) {
      if (stripeErrorCode(err) !== 'resource_missing') {
        console.error('delete: cancelling subscription failed', err)
        return jsonError(
          502,
          'subscription_cancel_failed',
          'Předplatné se nepodařilo zrušit, účet zůstal beze změny. Zkus to prosím znovu.'
        )
      }
    }
  }

  // Cascades to profiles, game_sessions and game_runs.
  const { error: deleteError } = await db.auth.admin.deleteUser(user.id)
  if (deleteError) {
    console.error('delete: auth user deletion failed', deleteError)
    return jsonError(500, 'delete_failed', 'Účet se nepodařilo smazat.')
  }

  return NextResponse.json({ deleted: true })
}
