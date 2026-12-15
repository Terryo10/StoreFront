import { expect, test, type Page } from '@playwright/test'
import type { SyncPushEvent, SyncPushRequest } from '../src/api/types'

const barcode = '6009000000001'

async function openLiveTill(page: Page, sessionDurationMs = 60 * 60 * 1000) {
  let healthStatus = 503
  let cartStatus = 200
  let loseAcknowledgement = true
  const resolvedReviewIds = new Set<string>()
  const received = new Map<string, SyncPushEvent>()
  const deliveries: SyncPushEvent[] = []
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, content-type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  }

  // Simulate Electron restoring the saved session after a renderer reload.
  await page.addInitScript(() => {
    window.posBridge = {
      isElectron: true,
      appInfo: async () => ({ version: 'test', platform: 'win32', userData: '', safeStorage: true }),
      secureStore: {
        available: async () => true,
        get: async (key) => sessionStorage.getItem(key),
        set: async (key, value) => { sessionStorage.setItem(key, value) },
        remove: async (key) => { sessionStorage.removeItem(key) },
      },
      printer: {
        list: async () => [{ name: 'POS-80', displayName: 'POS-80 USB' }],
        printSystem: async () => ({ ok: true, submitted: true }),
        printRaw: async (_target, bytes) => {
          sessionStorage.setItem('test-printed-bytes', String.fromCharCode(...bytes))
          const error = sessionStorage.getItem('test-printer-error')
          return error ? { ok: false, error } : { ok: true, submitted: true }
        },
        openDrawer: async () => {
          sessionStorage.setItem('test-drawer-count', String(Number(sessionStorage.getItem('test-drawer-count') ?? '0') + 1))
          return { ok: true, submitted: true }
        },
      },
    }
  })
  await page.route('https://storefront.test/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    const reply = (json: unknown, status = 200) => route.fulfill({ json, status, headers: cors })
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    switch (path) {
      case '/up':
        return reply({}, healthStatus)
      case '/api/v1/auth/login':
        return reply({ data: {
          token: 'test-token',
          expires_at: new Date(Date.now() + sessionDurationMs).toISOString(),
          user: { id: 1, name: 'Cashier', email: 'cashier@storefront.test', roles: ['Teller'] },
        } })
      case '/api/v1/pos/setup':
        return reply({ data: {
          business_id: '8aeed11d-20b8-4f42-a8ff-293d3d9ea290',
          branch_id: 'b35190a7-cdc1-4076-98b7-0507cc004d43',
          business_name: 'Harare Shop',
          location_name: 'Shop floor',
        } })
      case '/api/v1/products':
        return reply({ data: [{
          id: '832b35de-4fbc-4172-854f-e0a20af6a116',
          sku: 'SOAP',
          name: 'Bath soap',
          category: null,
          unit: { symbol: 'pc' },
          is_active: true,
          updated_at: null,
          selling_price: '2.50',
          currency: 'USD',
          barcodes: [{ barcode, is_primary: true, variant_id: null }],
        }], meta: { last_page: 1 } })
      case '/api/v1/pos/check-cart':
        return cartStatus === 200
          ? reply({ data: { ready: true } })
          : reply({ message: 'Insufficient stock' }, cartStatus)
      case '/api/v1/pos/sale-reviews': {
        const ids = new URL(route.request().url()).searchParams.getAll('event_ids[]')
        return reply({ resolved_event_ids: ids.filter((id) => resolvedReviewIds.has(id)) })
      }
      case '/api/v1/sync/push': {
        const { events } = route.request().postDataJSON() as SyncPushRequest
        const results = events.map((event) => {
          deliveries.push(event)
          const duplicate = received.has(event.event_id)
          if (!duplicate) received.set(event.event_id, event)
          const review = event.event_type === 'sale.completed' && event.device_sequence === 2
            ? { code: 'price_changed', message: 'Catalogue prices differ from the paid receipt.', resolved: resolvedReviewIds.has(event.event_id) }
            : undefined
          return { event_id: event.event_id, status: 'acknowledged', duplicate, review }
        })
        if (loseAcknowledgement && events.some((event) => event.event_type === 'sale.completed')) {
          loseAcknowledgement = false
          return route.abort('failed')
        }
        return reply({ results })
      }
      default:
        return reply({}, 404)
    }
  })

  await page.goto('/')
  await page.getByLabel('Email').fill('cashier@storefront.test')
  await page.getByLabel('Password').fill('test-password')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('button', { name: 'Open shift' }).click()
  await expect(page.getByLabel('Scan barcode or search products')).toBeVisible()

  return {
    received,
    deliveries,
    resolvedReviewIds,
    setHealth: (status: number) => { healthStatus = status },
    setCartStatus: (status: number) => { cartStatus = status },
  }
}

async function ringItem(page: Page) {
  const scanner = page.getByLabel('Scan barcode or search products')
  await scanner.fill(barcode)
  await scanner.press('Enter')
  await expect(page.getByRole('list', { name: 'Cart' })).toContainText('Bath soap')
  await page.keyboard.press('F10')
}

test('the live till replays saved receipts, syncs past a price review and shows the resolution', async ({ page }) => {
  const server = await openLiveTill(page)
  const receiptNumbers: string[] = []

  for (const currency of ['USD', 'ZWG']) {
    await ringItem(page)
    const payment = page.getByRole('dialog', { name: 'Take payment' })
    await expect(payment.getByText('Offline payment · cash only')).toBeVisible()
    await expect(payment.getByRole('radio')).toHaveCount(1)
    await page.keyboard.press('F3')
    await expect(payment.getByLabel(/Cash received/)).toBeVisible()
    if (currency === 'ZWG') await page.keyboard.press('F5')
    await page.keyboard.press('F8')
    await page.keyboard.press('Enter')

    const receipt = page.getByRole('dialog', { name: 'Sale completed' })
    await expect(receipt.getByText('Saved locally', { exact: true })).toBeVisible()
    receiptNumbers.push((await receipt.getByRole('strong').filter({ hasText: /^T\w+-0001-000[12]$/ }).textContent())!)
    await page.keyboard.press('Enter')
    await expect(receipt).toBeHidden()
  }

  expect(server.deliveries).toHaveLength(0)
  await page.reload()
  await page.getByRole('link', { name: 'History' }).click()
  for (const receipt of receiptNumbers) {
    await expect(page.getByRole('row').filter({ hasText: receipt })).toContainText('Saved locally')
  }

  await page.getByRole('link', { name: 'Sync', exact: true }).click()
  server.setHealth(200)
  const sync = page.getByRole('button', { name: 'Sync now' })
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect.poll(() => server.deliveries.length).toBe(3)
  await expect(sync).toBeEnabled()
  await sync.click()
  await expect.poll(() => server.deliveries.length).toBe(6)
  expect(server.deliveries.slice(3)).toEqual(server.deliveries.slice(0, 3))
  expect([...server.received.values()].map((event) => event.device_sequence)).toEqual([1, 2, 3])
  expect([...server.received.values()].filter((event) => event.event_type === 'sale.completed').map((event) => event.payload.receipt_number)).toEqual(receiptNumbers)

  await expect(page.getByText('Paid receipts awaiting manager review')).toBeVisible()
  await page.getByRole('link', { name: 'History' }).click()
  const underReview = page.getByRole('row').filter({ hasText: receiptNumbers[0] })
  await expect(underReview).toContainText('Manager review')
  await expect(underReview).toContainText('2.50')
  await expect(page.getByRole('row').filter({ hasText: receiptNumbers[1] })).toContainText('Synced')

  const reviewedEvent = server.deliveries.find((event) => event.device_sequence === 2)
  expect(reviewedEvent?.payload.receipt_number).toBe(receiptNumbers[0])
  server.resolvedReviewIds.add(reviewedEvent!.event_id)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(underReview).toContainText('Synced')
  await expect(underReview).toContainText('2.50')
  expect(server.deliveries).toHaveLength(6)
})

test('a live cart validation error keeps payment closed', async ({ page }) => {
  const server = await openLiveTill(page)
  server.setHealth(200)
  server.setCartStatus(422)
  await ringItem(page)
  await expect(page.getByText('Insufficient stock', { exact: true })).toBeVisible()
  await expect(page.getByRole('dialog', { name: 'Take payment' })).toHaveCount(0)
})

test('an expired live session cannot take offline cash', async ({ page }) => {
  await openLiveTill(page, -1000)
  await ringItem(page)
  await expect(page.getByText('Sign in to Laravel as the cashier who opened this shift before taking offline cash.')).toBeVisible()
  await expect(page.getByRole('dialog', { name: 'Take payment' })).toHaveCount(0)
})

test('a Windows printer failure leaves a saved receipt that can be reprinted from History without kicking the drawer', async ({ page }) => {
  const server = await openLiveTill(page)
  await page.getByRole('link', { name: 'Settings', exact: true }).click()
  await page.getByRole('radio', { name: 'Windows receipt printer' }).click()
  await page.getByLabel('Windows or system print queue').selectOption('POS-80')
  await page.getByRole('button', { name: 'Save printer' }).click()
  await expect(page.getByText('Printer saved', { exact: true })).toBeVisible()
  await page.getByRole('switch', { name: 'Print receipt automatically' }).click()
  await expect(page.getByRole('switch', { name: 'Print receipt automatically' })).toBeChecked()

  await page.evaluate(() => sessionStorage.setItem('test-printer-error', 'Printer is out of paper'))
  await page.getByRole('link', { name: 'Sale', exact: true }).click()
  await ringItem(page)
  await expect(page.getByLabel(/Cash received/)).toBeFocused()
  await page.keyboard.press('F8')
  await page.keyboard.press('Enter')
  const failed = page.getByRole('dialog', { name: 'Sale completed' })
  await expect(failed.getByText(/Printer is out of paper/)).toBeVisible()
  await expect(failed.getByText('Saved locally', { exact: true })).toBeVisible()
  const number = await failed.getByRole('strong').filter({ hasText: /^T\w+-0001-0001$/ }).textContent()
  expect(number).toBeTruthy()
  await failed.getByRole('button', { name: /Next sale/ }).click()

  await page.reload()
  await page.getByRole('link', { name: 'History' }).click()
  const row = page.getByRole('row').filter({ hasText: number! })
  await expect(row).toContainText('Check printer')
  await row.getByRole('button', { name: 'View' }).click()
  const review = page.getByRole('dialog', { name: 'Receipt', exact: true })
  await expect(review.getByText(/Printer is out of paper/)).toBeVisible()

  await page.evaluate(() => sessionStorage.removeItem('test-printer-error'))
  await review.getByRole('button', { name: 'Reprint receipt' }).click()
  await expect(review.getByText('Sent to printer · check for the receipt')).toBeVisible()
  const state = await page.evaluate(() => ({
    bytes: sessionStorage.getItem('test-printed-bytes'),
    kicks: sessionStorage.getItem('test-drawer-count'),
  }))
  expect(state.bytes).toContain(number)
  expect(state.bytes).toContain('*** REPRINT ***')
  expect(state.kicks).toBe('1')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('row').filter({ hasText: /^T/ })).toHaveCount(1)

  server.setHealth(200)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect.poll(() => [...server.received.values()].filter((event) => event.event_type === 'sale.completed').length).toBe(1)
})
