import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router'
import { Button } from '../../components/ui/Button'
import { DataTable, type Column } from '../../components/ui/DataTable'
import { describedBy } from '../../components/ui/form-field-ids'
import { FormField } from '../../components/ui/FormField'
import { Modal } from '../../components/ui/Modal'
import { PageHeader } from '../../components/ui/PageHeader'
import { useToast } from '../../components/ui/toast-context'
import { formatQuantity } from '../../domain/units'
import { formatDateTime } from '../../lib/dates'
import { toAppError } from '../../lib/errors'
import { countLabel } from '../../lib/format'
import { useSupabase } from '../../lib/supabase-context'
import { NOTE_MAX, UNSTOCKED_KEY, fetchUnstockedItems, resolveUnstockedItem, type UnstockedItem } from './unstocked-api'
import styles from './Unstocked.module.css'

type Filter = 'pending' | 'resolved' | 'all'
type ColumnKey = 'date' | 'product' | 'sold' | 'missing' | 'seller' | 'state'

/**
 * Productos que se vendieron sin stock cargado (§24, P-80): la caja los cobró igual y el stock quedó en cero. El
 * encargado carga el ingreso (o ajusta el stock) y después los marca como regularizados.
 */
export function UnstockedSalesPage() {
  const client = useSupabase()
  const queryClient = useQueryClient()
  const toast = useToast()
  const [filter, setFilter] = useState<Filter>('pending')
  const [resolving, setResolving] = useState<UnstockedItem | null>(null)
  const [note, setNote] = useState('')
  const [serverError, setServerError] = useState<string | null>(null)
  const query = useQuery({ queryKey: UNSTOCKED_KEY, queryFn: () => fetchUnstockedItems(client) })

  const resolve = useMutation({
    mutationFn: (item: UnstockedItem) => resolveUnstockedItem(client, item.sale_item_id, note.trim() === '' ? null : note.trim()),
    onSuccess: async (_data, item) => {
      setResolving(null)
      await queryClient.invalidateQueries({ queryKey: UNSTOCKED_KEY })
      toast.success(`${item.product_name}: marcado como regularizado.`)
    },
    onError: (error) => setServerError(toAppError(error).message),
  })

  const all = query.data ?? []
  const pending = all.filter((r) => r.resolved_at === null)
  const rows = filter === 'pending' ? pending : filter === 'resolved' ? all.filter((r) => r.resolved_at !== null) : all

  const columns: Column<UnstockedItem, ColumnKey>[] = [
    {
      key: 'date',
      header: 'Venta',
      render: (r) => (
        <span className={styles.stack}>
          {formatDateTime(r.sold_at)}
          <span className={styles.muted}>N.º {r.sale_number}</span>
        </span>
      ),
    },
    {
      key: 'product',
      header: 'Producto',
      minWidth: '14rem',
      render: (r) => (
        <span className={styles.stack}>
          <Link to={`/productos/${r.product_id}`}>{r.product_name}</Link>
          <span className={styles.muted}>SKU {r.product_sku}</span>
        </span>
      ),
    },
    { key: 'sold', header: 'Vendido', align: 'end', render: (r) => formatQuantity(r.quantity, r.sale_unit) },
    {
      key: 'missing',
      header: 'Sin stock',
      align: 'end',
      render: (r) => <strong>{formatQuantity(r.unstocked_quantity, r.sale_unit)}</strong>,
    },
    { key: 'seller', header: 'Cajero', render: (r) => r.sold_by_name ?? '—' },
    {
      key: 'state',
      header: 'Estado',
      minWidth: '12rem',
      render: (r) =>
        r.resolved_at ? (
          <span className={styles.stack}>
            <span>Regularizado</span>
            <span className={styles.muted}>
              {formatDateTime(r.resolved_at)}
              {r.resolved_by_name ? ` · ${r.resolved_by_name}` : ''}
              {r.resolution_note ? ` · ${r.resolution_note}` : ''}
            </span>
          </span>
        ) : (
          <Button
            size="sm"
            onClick={() => {
              setNote('')
              setServerError(null)
              setResolving(r)
            }}
          >
            Marcar regularizado…
          </Button>
        ),
    },
  ]

  return (
    <>
      <PageHeader
        title="Vendidos sin stock"
        description="Productos que la caja cobró sin stock cargado. El stock quedó en cero: cargá el ingreso o ajustá el stock y después marcalos como regularizados."
      />

      <div className={styles.toolbar}>
        <select className="select" aria-label="Mostrar" value={filter} onChange={(e) => setFilter(e.target.value as Filter)}>
          <option value="pending">Pendientes</option>
          <option value="resolved">Regularizados</option>
          <option value="all">Todos</option>
        </select>
        {query.data && (
          <span className={styles.muted} aria-live="polite">
            {countLabel(pending.length, 'pendiente', 'pendientes')}
          </span>
        )}
      </div>

      <DataTable
        caption="Productos vendidos sin stock cargado"
        columns={columns}
        rows={rows}
        rowKey={(r) => r.sale_item_id}
        isLoading={query.isPending}
        errorMessage={query.error ? toAppError(query.error).message : undefined}
        onRetry={() => void query.refetch()}
        emptyTitle={filter === 'pending' ? 'No hay nada pendiente' : 'No hay ventas sin stock'}
        emptyDescription="Cuando la caja cobre un producto sin stock cargado, va a aparecer acá."
      />

      <Modal
        open={resolving !== null}
        title="Marcar como regularizado"
        onClose={() => setResolving(null)}
        busy={resolve.isPending}
        size="sm"
        footer={
          <>
            <Button onClick={() => setResolving(null)} disabled={resolve.isPending}>
              Cancelar
            </Button>
            <Button variant="primary" loading={resolve.isPending} onClick={() => resolving && resolve.mutate(resolving)}>
              Marcar regularizado
            </Button>
          </>
        }
      >
        {resolving && (
          <p>
            <strong>{resolving.product_name}</strong>: se vendieron {formatQuantity(resolving.unstocked_quantity, resolving.sale_unit)}{' '}
            sin stock. Esto <strong>no mueve stock</strong>: antes cargá el ingreso en Movimientos o en Productos → Cargar inventario.
          </p>
        )}
        <FormField label="Nota" htmlFor="unstocked-note" error={serverError}>
          <input
            id="unstocked-note"
            className="input"
            maxLength={NOTE_MAX}
            placeholder="Por ejemplo: cargué el ingreso del proveedor"
            aria-describedby={describedBy('unstocked-note', { error: serverError })}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </FormField>
      </Modal>
    </>
  )
}
