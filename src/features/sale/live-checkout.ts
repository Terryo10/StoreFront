import { ApiError, checkSaleCart, isUnavailableStatus, probeServer } from '@/api'
import { db, DEFAULT_PRICE_LIST } from '@/db/schema'
import type { Cart, Shift } from '@/db/types'
import { dec } from '@/lib/decimal'
import { syncNow } from '@/services/sync-engine'

export async function assertOfflineCashAllowed(shift: Shift, cart: Cart): Promise<void> {
  const [settings, session, meta, blockingEvent, products, prices] = await Promise.all([
    db.settings.get('app'),
    db.session.get('session'),
    db.syncMetadata.get('device'),
    db.outbox.where('status').anyOf('rejected', 'conflict').first(),
    db.products.bulkGet(cart.lines.map((line) => line.productId)),
    db.priceLists.bulkGet(cart.lines.map((line) => `${DEFAULT_PRICE_LIST}:${line.productId}:USD`)),
  ])

  if (meta?.authBlocked || session?.authMode !== 'sanctum' || session.userId !== shift.cashierId
    || !session.expiresAt || !(Date.parse(session.expiresAt) > Date.now())) {
    throw new Error('Sign in to Laravel as the cashier who opened this shift before taking offline cash.')
  }
  if (!settings?.register || meta?.catalogueSource !== 'server' || !meta.catalogueUpdatedAt) {
    throw new Error('Connect to Laravel and download the shop catalogue before taking offline cash.')
  }
  if (blockingEvent) throw new Error('Resolve the rejected or conflicting events on the Sync screen before taking payment.')
  if (cart.lines.length > 100 || cart.lines.some((line, index) => {
    const product = products[index]
    const price = prices[index]
    return !product?.active || product.source !== 'server' || price?.source !== 'server'
      || !dec(line.unitPrice).equals(price.price) || !dec(line.discount).isZero()
  })) {
    throw new Error('Offline cash requires up to 100 active items at their cached catalogue prices. Review the cart before taking payment.')
  }
}

export async function prepareLivePayment(shift: Shift, cart: Cart): Promise<'online' | 'offline'> {
  const prepareOfflineCash = async () => {
    await assertOfflineCashAllowed(shift, cart)
    return 'offline' as const
  }
  const health = await probeServer(2500)
  if (!health.reachable && isUnavailableStatus(health.status)) return prepareOfflineCash()

  const push = await syncNow({ manual: true })
  if (push.stoppedReason === 'network' || push.stoppedReason === 'unavailable') return prepareOfflineCash()
  if (push.error) throw new Error(push.error)
  const unresolved = await db.outbox.where('status').anyOf('pending', 'syncing', 'rejected', 'conflict').count()
  if (unresolved > 0) throw new Error('Resolve the pending or rejected events on the Sync screen before taking payment.')

  try {
    await checkSaleCart(shift, cart.lines)
    return 'online'
  } catch (error) {
    if (error instanceof ApiError) {
      if (isUnavailableStatus(error.status)) return prepareOfflineCash()
      if (error.status === 401 || error.status === 403) {
        await db.syncMetadata.update('device', { authBlocked: true, lastPushError: error.message })
      }
    }
    throw error
  }
}
