import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/db/schema'
import { openTestShift, resetDb, sellCash } from '@/test/fixtures'
import { printReceipt, receiptBytes, loadReceiptData } from './printer'

describe('receipt printing', () => {
  beforeEach(resetDb)

  it('a printer failure neither loses nor duplicates the sale', async () => {
    const shift = await openTestShift()
    const sale = await sellCash(shift.id, [[1], [2]], '50')
    await db.settings.update('app', { printer: { ...(await db.settings.get('app'))!.printer, mockFailure: true } })

    const failed = await printReceipt(sale.id)
    expect(failed.ok).toBe(false)
    expect(await db.sales.count()).toBe(1)
    expect(await db.outbox.where('type').equals('sale.completed').count()).toBe(1)
    expect((await db.sales.get(sale.id))?.printStatus).toBe('failed')

    await db.settings.update('app', { printer: { ...(await db.settings.get('app'))!.printer, mockFailure: false } })
    const ok = await printReceipt(sale.id, { reprint: true })
    expect(ok.ok).toBe(true)
    const after = await db.sales.get(sale.id)
    expect(after?.printStatus).toBe('printed')
    expect(after?.printCount).toBe(1)
    expect(await db.sales.count()).toBe(1)
  })

  it('reprints a failed Windows job from the same saved receipt and coalesces concurrent clicks', async () => {
    const shift = await openTestShift()
    const sale = await sellCash(shift.id, [[1]], '20')
    const settings = (await db.settings.get('app'))!
    const queue = 'Thermal Receipt'
    const job = { queue, id: 43, document: 'StoreFront receipt 3727c6a4-0829-4aef-a4f0-5c34603388ac' }
    await db.settings.update('app', { printer: { ...settings.printer, kind: 'windows_raw', queueName: queue } })
    const printRaw = vi.fn<NonNullable<Window['posBridge']>['printer']['printRaw']>()
      .mockResolvedValueOnce({ ok: false, error: 'Printer is out of paper', job })
      .mockResolvedValueOnce({ ok: true, submitted: true, job: { ...job, id: 44 } })
    const openDrawer = vi.fn()
    window.posBridge = {
      isElectron: true,
      appInfo: vi.fn(),
      secureStore: { available: vi.fn(), get: vi.fn(), set: vi.fn(), remove: vi.fn() },
      printer: { printSystem: vi.fn(), printRaw, openDrawer },
    }

    try {
      expect((await printReceipt(sale.id)).ok).toBe(false)
      expect(await db.sales.get(sale.id)).toMatchObject({ printStatus: 'failed', lastWindowsPrintJob: job })
      const retry = printReceipt(sale.id)
      expect(printReceipt(sale.id)).toBe(retry)
      expect(await retry).toMatchObject({ ok: true, submitted: true, reprint: true })
      expect(printRaw).toHaveBeenCalledTimes(2)
      expect(printRaw.mock.calls[1]?.[2]).toEqual(job)
      const bytes = printRaw.mock.calls[1]![1]
      expect(String.fromCharCode(...bytes)).toContain('*** REPRINT ***')
      expect(String.fromCharCode(...bytes)).toContain(sale.receiptNumber)
      expect(openDrawer).not.toHaveBeenCalled()
      expect(await db.sales.get(sale.id)).toMatchObject({ printCount: 1, printStatus: 'submitted', receiptNumber: sale.receiptNumber })
      expect(await db.outbox.where('type').equals('sale.completed').count()).toBe(1)
    } finally {
      delete window.posBridge
    }
  })

  it('builds ESC/POS receipt bytes without a drawer pulse', async () => {
    const shift = await openTestShift()
    const sale = await sellCash(shift.id, [[1]], '10')
    const data = (await loadReceiptData(sale.id))!
    const bytes = receiptBytes(data, 42)
    expect(bytes.slice(0, 2)).toEqual([0x1b, 0x40])
    expect(bytes.slice(-4)).toEqual([0x1d, 0x56, 0x42, 0x00])
    const text = String.fromCharCode(...bytes.filter((b) => b >= 0x20 && b < 0x7f))
    expect(text).toContain(sale.receiptNumber)
  })
})
