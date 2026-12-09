import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchProductStock } from '../inventory/inventory-api'
import { receiveStock, registerProductMovement } from '../movements/movements-api'

/** Motivo de los ajustes hechos al cargar las unidades desde «Editar producto». */
export const EDIT_STOCK_REASON = 'Conteo desde Editar producto'

export interface StockInfo {
  stock: number
  /** Sin lotes no hay dónde sumar un ajuste: el primer ingreso necesita vencimiento (receive_stock). */
  hasBatches: boolean
}

export async function fetchStockInfo(client: SupabaseClient, productId: string): Promise<StockInfo> {
  const [stock, batches] = await Promise.all([
    fetchProductStock(client, productId),
    client.from('product_batches').select('id', { count: 'exact', head: true }).eq('product_id', productId),
  ])
  if (batches.error) throw batches.error
  return { stock, hasBatches: (batches.count ?? 0) > 0 }
}

export interface StockAdjustment {
  productId: string
  current: number
  target: number
  hasBatches: boolean
  /** Solo si no hay lotes y se suma stock. */
  expiresOn: string | null
  idempotencyKey: string
}

/**
 * Deja el stock en `target` con un movimiento auditable (nunca se edita el stock directo, §7.2):
 * ajuste positivo o negativo según la diferencia, o un ingreso con lote nuevo si el producto no tiene lotes.
 */
export async function adjustStockTo(client: SupabaseClient, a: StockAdjustment): Promise<void> {
  const delta = Math.round((a.target - a.current) * 1000) / 1000
  if (delta === 0) return
  if (delta > 0 && !a.hasBatches) {
    await receiveStock(client, {
      p_idempotency_key: a.idempotencyKey,
      p_product_id: a.productId,
      p_quantity: delta,
      p_received_on: null,
      p_expires_on: a.expiresOn ?? '',
      p_batch_number: null,
      p_notes: EDIT_STOCK_REASON,
    })
    return
  }
  await registerProductMovement(client, {
    p_idempotency_key: a.idempotencyKey,
    p_product_id: a.productId,
    p_movement_type: delta > 0 ? 'adjustment_in' : 'adjustment_out',
    p_quantity: Math.abs(delta),
    p_reason: EDIT_STOCK_REASON,
    p_notes: null,
    p_occurred_at: null,
  })
}
