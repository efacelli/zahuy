import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link, useParams } from 'react-router'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { ConfirmDialog } from '../../components/ui/ConfirmDialog'
import { DataTable, type Column } from '../../components/ui/DataTable'
import { PageHeader } from '../../components/ui/PageHeader'
import { ErrorState, LoadingState } from '../../components/ui/States'
import { useToast } from '../../components/ui/toast-context'
import { formatDateTime } from '../../lib/dates'
import { toAppError } from '../../lib/errors'
import { formatMoney } from '../../lib/format'
import { useSupabase } from '../../lib/supabase-context'
import { usePermissions } from '../auth/useProfile'
import { CustomerFormDialog } from './CustomerFormDialog'
import { CustomerPaymentDialog } from './CustomerPaymentDialog'
import { CustomerPurchases } from './CustomerPurchases'
import { CustomerStatus } from './CustomersPage'
import { CustomerAdjustDialog } from './CustomerAdjustDialog'
import {
  CUSTOMERS_KEY,
  fetchAccountMovements,
  fetchCustomer,
  isOverLimit,
  voidCustomerPayment,
  type AccountMovement,
  type AdjustmentDirection,
} from './customers-api'
import styles from './Customers.module.css'
import { VAT_CONDITIONS } from '../billing/billing-api'

type ColumnKey = 'date' | 'detail' | 'charge' | 'payment' | 'balance' | 'actions'

type MovementRow = AccountMovement & { balanceAfter: number | null }

/** Lo que suma o resta cada movimiento a la deuda (los anulados no cuentan). */
function effect(m: AccountMovement): number {
  if (m.voided_at) return 0
  return m.kind === 'charge' || m.kind === 'adjustment_increase' ? m.amount : -m.amount
}

/**
 * Saldo después de cada movimiento: se calcula del más viejo al más nuevo. Si dos movimientos tienen la misma
 * hora, primero lo que suma (la deuda nunca queda negativa).
 */
function withRunningBalance(movements: AccountMovement[]): MovementRow[] {
  const chronological = [...movements].sort(
    (a, b) => a.created_at.localeCompare(b.created_at) || effect(b) - effect(a),
  )
  let balance = 0
  const rows = chronological.map((m) => {
    balance = Math.round((balance + effect(m)) * 100) / 100
    return { ...m, balanceAfter: m.voided_at ? null : balance }
  })
  return rows.reverse()
}

function describe(m: AccountMovement): string {
  switch (m.kind) {
    case 'charge':
      return `Compra fiada (venta n.º ${m.sale_number})`
    case 'payment':
      return `Pagó · ${m.payment_method_name}${m.reference ? ` · ${m.reference}` : ''}`
    case 'adjustment_increase':
      return `Se sumó a la deuda · ${m.reference ?? ''}`
    case 'adjustment_decrease':
      return `Se restó de la deuda · ${m.reference ?? ''}`
  }
}

export function CustomerDetailPage() {
  const { id = '' } = useParams()
  const client = useSupabase()
  const queryClient = useQueryClient()
  const toast = useToast()
  const canManage = usePermissions().manageCustomers
  const customer = useQuery({ queryKey: [...CUSTOMERS_KEY, id], queryFn: () => fetchCustomer(client, id) })
  const movements = useQuery({ queryKey: [...CUSTOMERS_KEY, id, 'movements'], queryFn: () => fetchAccountMovements(client, id) })
  const [editing, setEditing] = useState(false)
  const [paying, setPaying] = useState(false)
  const [adjusting, setAdjusting] = useState<AdjustmentDirection | null>(null)
  const [voiding, setVoiding] = useState<AccountMovement | null>(null)
  const [voidReason, setVoidReason] = useState('')

  const refresh = () => queryClient.invalidateQueries({ queryKey: CUSTOMERS_KEY })

  const voidPayment = useMutation({
    mutationFn: (m: AccountMovement) => voidCustomerPayment(client, m.movement_id, voidReason),
    onSuccess: async () => {
      await refresh()
      setVoiding(null)
      setVoidReason('')
      toast.success('Pago anulado: el importe vuelve a la deuda.')
    },
    onError: (e) => toast.error(toAppError(e).message),
  })

  if (customer.isPending) return <LoadingState />
  if (customer.error) return <ErrorState message={toAppError(customer.error).message} onRetry={() => void customer.refetch()} />
  const c = customer.data
  const overLimit = isOverLimit(c)
  const rows = withRunningBalance(movements.data ?? [])

  const columns: Column<MovementRow, ColumnKey>[] = [
    { key: 'date', header: 'Fecha', render: (m) => formatDateTime(m.created_at) },
    {
      key: 'detail',
      header: 'Detalle',
      render: (m) => (
        <span className={styles.stack}>
          <span className={m.voided_at ? styles.voided : undefined}>
            {describe(m)}
          </span>
          {m.over_limit && <span className={styles.muted}>Con esta compra pasó su límite</span>}
          {m.voided_at && (
            <Badge tone="danger">{m.kind === 'charge' ? 'Venta anulada' : `Anulado: ${m.void_reason ?? ''}`}</Badge>
          )}
        </span>
      ),
    },
    { key: 'charge', header: 'Suma', align: 'end', render: (m) => (effect({ ...m, voided_at: null }) > 0 ? <span className={styles.amount}>+ {formatMoney(m.amount)}</span> : '') },
    { key: 'payment', header: 'Resta', align: 'end', render: (m) => (effect({ ...m, voided_at: null }) < 0 ? <span className={styles.amount}>− {formatMoney(m.amount)}</span> : '') },
    {
      key: 'balance',
      header: 'Debe',
      align: 'end',
      render: (m) => (m.balanceAfter === null ? '—' : <strong className={styles.amount}>{formatMoney(m.balanceAfter)}</strong>),
    },
    {
      key: 'actions',
      header: 'Acciones',
      render: (m) =>
        canManage && m.kind === 'payment' && !m.voided_at ? (
          <Button size="sm" variant="ghost" onClick={() => setVoiding(m)}>
            Anular pago
          </Button>
        ) : null,
    },
  ]

  return (
    <>
      <PageHeader
        title={c.name}
        description={[
          c.document_number && `DNI/CUIT ${c.document_number}`,
          VAT_CONDITIONS.find((v) => v.id === c.vat_condition_id)?.label,
          c.phone,
          c.address,
        ]
          .filter(Boolean)
          .join(' · ')}
        actions={
          <>
            <Link to="/clientes">Volver a clientes</Link>
            {canManage && <Button onClick={() => setEditing(true)}>Editar</Button>}
          </>
        }
      />
      <dl className={styles.summary}>
        <div className={`${styles.debtCard} ${c.balance > 0 ? styles.hasDebt : ''}`}>
          <dt>Debe</dt>
          <dd>{formatMoney(c.balance)}</dd>
        </div>
        <div>
          <dt>Estado</dt>
          <dd>
            <CustomerStatus c={c} />
          </dd>
        </div>
      </dl>
      {overLimit && (
        <p className={styles.limitAlert} role="alert">
          <Badge tone="warning">Alerta</Badge> Debe más que su límite de {formatMoney(c.credit_limit)}. Se le puede seguir fiando;
          es solo un aviso.
        </p>
      )}
      {c.is_blocked && c.blocked_reason && <p>Motivo del bloqueo: {c.blocked_reason}</p>}
      {c.notes && <p className={styles.muted}>{c.notes}</p>}

      <div className={styles.toolbar} role="group" aria-label="Cambiar la deuda">
        <Button variant="primary" disabled={c.balance <= 0} onClick={() => setPaying(true)}>
          Registrar pago
        </Button>
        <Button onClick={() => setAdjusting('increase')}>+ Sumar a la deuda</Button>
        <Button disabled={c.balance <= 0} onClick={() => setAdjusting('decrease')}>
          − Restar de la deuda
        </Button>
      </div>

      <h2>Movimientos de la cuenta</h2>
      <DataTable
        caption="Compras fiadas, pagos y ajustes de la deuda"
        columns={columns}
        rows={rows}
        rowKey={(m) => `${m.kind}-${m.movement_id}`}
        isLoading={movements.isPending}
        errorMessage={movements.error ? toAppError(movements.error).message : null}
        onRetry={() => void movements.refetch()}
        emptyTitle="Sin movimientos"
        emptyDescription="Las compras fiadas, los pagos y lo que se sume o reste a mano aparecen acá."
      />

      <CustomerPurchases customerId={c.customer_id} />

      {adjusting && (
        <CustomerAdjustDialog
          customer={c}
          direction={adjusting}
          onClose={() => setAdjusting(null)}
          onPayInstead={() => {
            setAdjusting(null)
            setPaying(true)
          }}
        />
      )}
      {editing && <CustomerFormDialog customer={c} onClose={() => setEditing(false)} />}
      {paying && <CustomerPaymentDialog customer={c} onClose={() => setPaying(false)} />}
      <ConfirmDialog
        open={voiding !== null}
        title="Anular pago"
        confirmLabel="Anular pago"
        tone="danger"
        busy={voidPayment.isPending}
        onConfirm={() => voiding && voidReason.trim() !== '' && voidPayment.mutate(voiding)}
        onCancel={() => {
          setVoiding(null)
          setVoidReason('')
        }}
      >
        <p>
          El pago de {formatMoney(voiding?.amount ?? 0)} vuelve a la deuda. Solo se puede mientras la caja donde se cobró siga
          abierta.
        </p>
        <label htmlFor="void-reason">Motivo</label>
        <input id="void-reason" className="input" value={voidReason} onChange={(e) => setVoidReason(e.target.value)} />
      </ConfirmDialog>
    </>
  )
}
