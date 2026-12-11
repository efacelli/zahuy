import { useQuery } from '@tanstack/react-query'
import { Button } from '../../components/ui/Button'
import { Modal } from '../../components/ui/Modal'
import { formatMoney } from '../../lib/format'
import { useSupabase } from '../../lib/supabase-context'
import { documentsKey, fetchSaleDocuments } from '../billing/billing-api'
import { BillingSection } from '../billing/BillingSection'
import type { CompletedSale } from './PaymentDialog'
import { PrintTicketButton } from './PrintTicketButton'
import { TicketBody } from './TicketBody'
import styles from './Pos.module.css'

/**
 * "Guardar sin ticket" con vuelto: la venta ya está registrada y el stock descontado; solo se muestra el
 * vuelto (sin ticket) para que el cajero lo entregue antes de pasar a la próxima venta.
 */
export function SaleSavedNotice({ sale, onNext }: { sale: CompletedSale; onNext: () => void }) {
  return (
    <Modal
      open
      title={`Venta n.º ${sale.saleNumber} guardada sin ticket`}
      onClose={onNext}
      footer={
        <Button variant="primary" onClick={onNext}>
          Nueva venta
        </Button>
      }
    >
      <p className={styles.change}>
        Vuelto: <strong>{formatMoney(sale.change)}</strong>
      </p>
      <p>La venta quedó registrada y el stock ya se descontó. No se emitió ticket.</p>
    </Modal>
  )
}

/**
 * Venta recién cobrada: vuelto bien visible y el comprobante para imprimir. Con ticket interno (P-27) se muestra
 * enseguida; si se pidió factura (§22), se emite sola y, apenas ARCA la autoriza, se imprime la factura en lugar
 * del ticket interno. Si ARCA falla, la venta igual queda cobrada y se puede reintentar acá o desde Ventas.
 */
export function SaleTicket({ sale, registerName, onNext }: { sale: CompletedSale; registerName: string; onNext: () => void }) {
  const client = useSupabase()
  const documents = useQuery({
    queryKey: documentsKey(sale.saleId),
    queryFn: () => fetchSaleDocuments(client, sale.saleId),
    enabled: sale.invoice !== null,
  })
  const hasFiscalTicket = (documents.data ?? []).some((d) => d.status === 'authorized')
  return (
    <Modal
      open
      title={`Venta n.º ${sale.saleNumber} registrada`}
      onClose={onNext}
      footer={
        <>
          <PrintTicketButton />
          <Button variant="primary" onClick={onNext}>
            Nueva venta
          </Button>
        </>
      }
    >
      {sale.change > 0 && (
        <p className={styles.change}>
          Vuelto: <strong>{formatMoney(sale.change)}</strong>
        </p>
      )}
      {sale.invoice && (
        <BillingSection
          saleId={sale.saleId}
          saleStatus="completed"
          items={sale.lines.map((l) => ({
            name: l.name,
            quantity: l.quantity,
            lineTotal: l.lineTotal,
            code: l.code,
            discountPercent: l.discountPercent,
            discountAmount: l.discountAmount,
          }))}
          autoInvoice={sale.invoice}
        />
      )}
      {!hasFiscalTicket && <TicketBody ticket={{ ...sale, registerName }} />}
    </Modal>
  )
}
