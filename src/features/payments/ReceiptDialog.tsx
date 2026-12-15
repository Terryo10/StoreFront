import { useEffect, useRef, useState } from 'react'
import { Inbox, Printer } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Kbd, Notice, Skeleton } from '@/components/ui/misc'
import { StatusChip } from '@/components/ui/status-chip'
import { db } from '@/db/schema'
import { formatMoney } from '@/lib/currency'
import { dec } from '@/lib/decimal'
import { errorMessage } from '@/lib/utils'
import { useLive } from '@/lib/use-live'
import { isReceiptCopy, loadReceiptData, openCashDrawer, printReceipt, type ReceiptData } from '@/services/printer'
import { buildReceiptModel } from '@/services/receipt-model'
import { logAudit, type Actor } from '@/features/sale/sale-service'
import { ReceiptView } from './ReceiptView'

/**
 * Shown only after the sale is committed. Printing happens here, after the commit,
 * so a jammed or missing printer can never lose or duplicate the sale.
 */
interface ReceiptDialogProps {
  heading?: string
  saleId: string | null
  autoPrint: boolean
  kickDrawer: boolean
  actor: Actor
  onClose: () => void
  closeLabel?: string
}

export function ReceiptDialog(props: ReceiptDialogProps) {
  return <ReceiptContent key={props.saleId ?? 'closed'} {...props} />
}

function ReceiptContent({
  saleId, autoPrint, kickDrawer, actor, onClose, closeLabel = 'Next sale', heading,
}: ReceiptDialogProps) {
  const nextRef = useRef<HTMLButtonElement>(null)
  const [data, setData] = useState<ReceiptData | null>(null)
  const [printing, setPrinting] = useState(false)
  const [printError, setPrintError] = useState<string | null>(null)
  const [drawerError, setDrawerError] = useState<string | null>(null)
  const [openingDrawer, setOpeningDrawer] = useState(false)
  const drawerBusy = useRef(false)
  const printBusy = useRef(false)
  const sale = useLive(() => (saleId ? db.sales.get(saleId) : undefined), [saleId])
  const autoDone = useRef<string | null>(null)

  useEffect(() => {
    if (!saleId) return
    let cancelled = false
    void loadReceiptData(saleId).then((d) => !cancelled && setData(d))
    return () => {
      cancelled = true
    }
  }, [saleId])

  async function print() {
    if (!data || printBusy.current) return
    printBusy.current = true
    setPrinting(true)
    setPrintError(null)
    try {
      const result = await printReceipt(data.sale.id)
      if (result.ok && result.reprint) {
        await logAudit({ actorId: actor.id, actorName: actor.name, action: 'receipt.reprinted', detail: `Receipt ${data.sale.receiptNumber}`, shiftId: data.sale.shiftId })
        toast.success(result.submitted ? 'Receipt copy sent' : 'Receipt reprinted')
      }
      if (!result.ok) setPrintError(result.error ?? 'The printer reported an error.')
    } catch (error) {
      setPrintError(errorMessage(error))
    } finally {
      printBusy.current = false
      setPrinting(false)
      nextRef.current?.focus()
    }
  }

  async function kickCashDrawer() {
    if (!data || drawerBusy.current) return
    drawerBusy.current = true
    setOpeningDrawer(true)
    setDrawerError(null)
    try {
      const result = await openCashDrawer()
      if (!result.ok) {
        setDrawerError(result.error ?? 'Check the printer and drawer cable.')
        return
      }
      await logAudit({ actorId: actor.id, actorName: actor.name, action: 'drawer.opened', detail: `Drawer command sent after receipt ${data.sale.receiptNumber}`, shiftId: data.sale.shiftId })
    } catch (error) {
      setDrawerError(errorMessage(error))
    } finally {
      drawerBusy.current = false
      setOpeningDrawer(false)
    }
  }

  useEffect(() => {
    if (!saleId || data?.sale.id !== saleId || autoDone.current === saleId) return
    autoDone.current = saleId
    // Electron serialises the independent drawer and raw print commands.
    /* eslint-disable react-hooks/set-state-in-effect */
    if (kickDrawer) void kickCashDrawer()
    if (autoPrint) void print()
    /* eslint-enable react-hooks/set-state-in-effect */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saleId, data])

  const savedSale = sale ?? data?.sale
  const failure = !printing && (printError ?? savedSale?.lastPrintError)
  const interrupted = !printing && savedSale?.printStatus === 'printing'
  const copy = !!savedSale && isReceiptCopy(savedSale)
  const refund = data?.sale.kind === 'refund'
  const model = data ? buildReceiptModel(data) : null

  return (
    <Dialog open={!!saleId} onOpenChange={(o) => !o && onClose()} title={heading ?? (refund ? 'Refund completed' : 'Sale completed')} width="lg" initialFocus={nextRef}>
      <div className="grid gap-6 md:grid-cols-[1fr_340px]">
        <div className="space-y-4">
          {data ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <StatusChip state={sale?.syncState ?? data.sale.syncState} />
                <span className="text-sm text-ink-soft">
                  Receipt <strong className="tnum text-ink">{data.sale.receiptNumber}</strong> (provisional number from this till)
                </span>
              </div>

              {!refund && dec(data.sale.changeDue).greaterThan(0) ? (
                <div className="rounded-lg bg-display p-5 text-display-ink">
                  <p className="text-display-soft">Give change</p>
                  <p className="tnum text-5xl font-semibold tracking-tight">{formatMoney(data.sale.changeDue, data.sale.changeCurrency)}</p>
                </div>
              ) : (
                <div className="rounded-lg border border-rule p-5">
                  <p className="text-ink-soft">{refund ? 'Refunded to customer' : 'Paid in full, no change'}</p>
                  <p className="tnum text-4xl font-semibold tracking-tight">{model ? formatMoney(model.total.value, model.total.currency) : ''}</p>
                </div>
              )}

              {failure || interrupted ? (
                <Notice tone="warn" title="Check the receipt printer">
                  {failure || 'The last print attempt was interrupted.'} The {refund ? 'refund' : 'sale'} is saved. Check for an existing copy, then reprint here or from History.
                </Notice>
              ) : (
                <p className="flex items-center gap-2 text-sm text-ink-soft" role="status">
                  <Printer className="size-4" />
                  {printing ? 'Sending receipt…' : savedSale?.printStatus === 'submitted' ? 'Sent to printer · check for the receipt' : savedSale?.printStatus === 'printed' ? 'Printed' : 'Not printed'}
                </p>
              )}

              {drawerError && <Notice tone="warn" title="Cash drawer needs attention">{drawerError}</Notice>}
              <div className="flex flex-wrap gap-2">
                <Button variant="secondary" disabled={printing} onClick={() => void print()}>
                  <Printer /> {copy ? 'Reprint receipt' : 'Print receipt'}
                </Button>
                {kickDrawer && (
                  <Button variant="secondary" disabled={openingDrawer} onClick={() => void kickCashDrawer()}>
                    <Inbox /> {openingDrawer ? 'Sending drawer command…' : 'Open drawer'}
                  </Button>
                )}
              </div>
            </>
          ) : (
            <div className="space-y-3">
              <Skeleton className="h-8 w-1/2" />
              <Skeleton className="h-24" />
            </div>
          )}

          <Button ref={nextRef} size="lg" className="w-full" onClick={onClose}>
            {closeLabel} <Kbd className="border-white/30 bg-white/15 text-on-teal">Enter</Kbd>
          </Button>
        </div>
        <div className="max-h-[60vh] overflow-y-auto rounded-md bg-sunk p-3">{data ? <ReceiptView data={data} /> : <Skeleton className="h-96" />}</div>
      </div>
    </Dialog>
  )
}
