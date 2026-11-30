import type { SupabaseClient } from '@supabase/supabase-js'
import type { SaleUnit } from '../../domain/units'

/** Ventas de productos sin stock cargado (§24, P-80). La vista solo devuelve filas a encargado, dueño y programador. */
export const UNSTOCKED_KEY = ['unstocked-sale-items'] as const

export interface UnstockedItem {
  sale_item_id: string
  sale_id: string
  sale_number: number
  sold_at: string
  sold_by_name: string | null
  product_id: string
  product_sku: string
  product_name: string
  sale_unit: SaleUnit
  quantity: number
  unstocked_quantity: number
  resolved_at: string | null
  resolved_by_name: string | null
  resolution_note: string | null
}

const COLUMNS =
  'sale_item_id, sale_id, sale_number, sold_at, sold_by_name, product_id, product_sku, product_name, sale_unit, quantity, unstocked_quantity, resolved_at, resolved_by_name, resolution_note'

/** Hasta 500 filas, las más nuevas primero. */
export async function fetchUnstockedItems(client: SupabaseClient): Promise<UnstockedItem[]> {
  const { data, error } = await client.from('v_unstocked_sale_items').select(COLUMNS).order('sold_at', { ascending: false }).limit(500)
  if (error) throw error
  return ((data ?? []) as UnstockedItem[]).map((r) => ({
    ...r,
    quantity: Number(r.quantity),
    unstocked_quantity: Number(r.unstocked_quantity),
  }))
}

/** Marca el faltante como regularizado. No mueve stock: el ingreso se carga antes con las pantallas de siempre. */
export async function resolveUnstockedItem(client: SupabaseClient, saleItemId: string, note: string | null): Promise<void> {
  const { error } = await client.rpc('resolve_unstocked_sale_item', { p_sale_item_id: saleItemId, p_note: note })
  if (error) throw error
}

export const NOTE_MAX = 200
