import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { DataTable, type Column } from '../../components/ui/DataTable'
import { formatDateTime } from '../../lib/dates'
import { toAppError } from '../../lib/errors'
import { formatMoney } from '../../lib/format'
import { useSupabase } from '../../lib/supabase-context'
import { formatQuantity, SALE_UNITS, type SaleUnit } from '../../domain/units'
import { CUSTOMERS_KEY, fetchCustomerPurchases, PURCHASES_PAGE, type CustomerPurchase, type PurchaseItem } from './customers-api'
import styles from './Customers.module.css'

type ColumnKey = 'date' | 'products' | 'total'

function itemQuantity(item: PurchaseItem): string {
  const unit = SALE_UNITS.find((u) => u === item.sale_unit) as SaleUnit | undefined
  // Las líneas libres (sin producto) no tienen unidad: se cuentan como unidades.
  return formatQuantity(item.quantity, unit ?? 'unit')
}

/** Historial de compras del cliente guardado (§23.7): fecha, productos y monto de cada venta. */
export function CustomerPurchases({ customerId }: { customerId: string }) {
  const client = useSupabase()
  const [limit, setLimit] = useState(PURCHASES_PAGE)
  const purchases = useQuery({
    queryKey: [...CUSTOMERS_KEY, customerId, 'purchases', limit],
    queryFn: () => fetchCustomerPurchases(client, customerId, limit),
    placeholderData: (previous) => previous,
  })
  const rows = purchases.data ?? []

  const columns: Column<CustomerPurchase, ColumnKey>[] = [
    {
      key: 'date',
      header: 'Fecha',
      render: (p) => (
        <span className={styles.stack}>
          <span>{formatDateTime(p.created_at)}</span>
          <span className={styles.muted}>
            Venta n.º {p.sale_number}
            {p.on_account ? ' · a cuenta corriente' : ''}
          </span>
        </span>
      ),
    },
    {
      key: 'products',
      header: 'Productos',
      render: (p) => (
        <span className={styles.stack}>
          <ul className={`${styles.purchaseItems} ${p.status === 'voided' ? styles.voided : ''}`}>
            {p.items.map((item, index) => (
              <li key={index}>
                {itemQuantity(item)} {item.product_name}
                <span className={styles.muted}> · {formatMoney(item.line_total)}</span>
              </li>
            ))}
          </ul>
          {p.status === 'voided' && <Badge tone="danger">Venta anulada</Badge>}
        </span>
      ),
    },
    {
      key: 'total',
      header: 'Monto',
      align: 'end',
      render: (p) => <span className={p.status === 'voided' ? styles.voided : undefined}>{formatMoney(p.total_amount)}</span>,
    },
  ]

  return (
    <>
      <h2>Historial de compras</h2>
      <DataTable
        caption="Compras del cliente"
        columns={columns}
        rows={rows}
        rowKey={(p) => p.sale_id}
        isLoading={purchases.isPending}
        errorMessage={purchases.error ? toAppError(purchases.error).message : null}
        onRetry={() => void purchases.refetch()}
        emptyTitle="Sin compras"
        emptyDescription="Las compras aparecen acá cuando en la caja se elige este cliente al cobrar."
      />
      {rows.length >= limit && (
        <Button loading={purchases.isFetching} onClick={() => setLimit(limit + PURCHASES_PAGE)}>
          Ver compras anteriores
        </Button>
      )}
    </>
  )
}
