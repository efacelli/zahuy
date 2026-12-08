import type { SupabaseClient } from '@supabase/supabase-js'
import { DEFAULT_CASH_STEP } from '../../domain/cash-rounding'
import { DEFAULT_DISCOUNT_RULE, type DiscountRule } from '../../domain/quantity-discount'
import { isMissingColumn } from '../../lib/errors'
import type { CartProduct, SaleItemParam } from './cart'

/*
 * Caja: nombres de la PROPUESTA de contrato v0.6.0 (§15, PR #58). Si el
 * backend cambia algún nombre al implementarla, se ajusta solo este archivo.
 */

export const OPEN_SESSIONS_KEY = ['cash-sessions', 'open'] as const

export interface CashRegister {
  id: string
  name: string
}

export interface OpenSession {
  cash_session_id: string
  cash_register_id: string
  cash_register_name: string
  opened_at: string
  opening_amount: number
  sales_count: number
  sales_total: number
}

export interface PaymentMethod {
  id: string
  code: string
  name: string
  is_cash: boolean
}

const SELLABLE_COLUMNS = 'id, sku, name, sale_unit, sale_price_with_vat, is_active'

type SellableRow = CartProduct & { is_active: boolean }

const toCartProduct = (row: SellableRow): CartProduct => ({
  id: row.id,
  sku: row.sku,
  name: row.name,
  sale_unit: row.sale_unit,
  sale_price_with_vat: Number(row.sale_price_with_vat),
})

/** Producto activo con ese código exacto (lector USB), o null. */
export async function findSellableByBarcode(client: SupabaseClient, code: string): Promise<CartProduct | null> {
  const { data, error } = await client.from('products').select(SELLABLE_COLUMNS).eq('barcode', code).eq('is_active', true).limit(1)
  if (error) throw error
  const row = ((data ?? []) as SellableRow[])[0]
  return row ? toCartProduct(row) : null
}

export async function fetchSellable(client: SupabaseClient, productId: string): Promise<CartProduct> {
  const { data, error } = await client.from('products').select(SELLABLE_COLUMNS).eq('id', productId).single()
  if (error) throw error
  return toCartProduct(data as SellableRow)
}

export async function fetchCashRegisters(client: SupabaseClient): Promise<CashRegister[]> {
  const { data, error } = await client.from('cash_registers').select('id, name').eq('is_active', true).order('name')
  if (error) throw error
  return (data ?? []) as CashRegister[]
}

/** Sesiones abiertas (§15.5). Cualquier usuario activo vende en cualquier sesión abierta (P-33). */
export async function fetchOpenSessions(client: SupabaseClient): Promise<OpenSession[]> {
  const { data, error } = await client
    .from('v_cash_session_summary')
    .select('cash_session_id, cash_register_id, cash_register_name, opened_at, opening_amount, sales_count, sales_total')
    .eq('status', 'open')
    .order('cash_register_name')
  if (error) throw error
  return ((data ?? []) as OpenSession[]).map((s) => ({
    ...s,
    opening_amount: Number(s.opening_amount),
    sales_total: Number(s.sales_total),
  }))
}

/**
 * Múltiplo del redondeo (`sales_settings`, una sola fila, propuesta §15). Si
 * todavía no existe, se usa el de la decisión de efacelli ($100).
 */
export async function fetchRoundingMultiple(client: SupabaseClient): Promise<number> {
  const { data, error } = await client.from('sales_settings').select('rounding_multiple').limit(1)
  if (error) return DEFAULT_CASH_STEP
  const value = Number(((data ?? []) as { rounding_multiple: number | string }[])[0]?.rounding_multiple)
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_CASH_STEP
}

/**
 * Regla del descuento por cantidad (`sales_settings`, §16.2). Si la base todavía
 * no tiene las columnas, se usa la decisión de efacelli (6 u. → 5 %, tope 30 %).
 */
export async function fetchDiscountRule(client: SupabaseClient): Promise<DiscountRule> {
  const { data, error } = await client
    .from('sales_settings')
    .select('quantity_discount_step, quantity_discount_percent, quantity_discount_max_percent')
    .limit(1)
  const row = (error ? undefined : ((data ?? []) as Record<string, number | string>[])[0]) ?? {}
  const step = Number(row.quantity_discount_step)
  const percent = Number(row.quantity_discount_percent)
  const max = Number(row.quantity_discount_max_percent)
  if (!(step > 0) || !(percent >= 0) || !(max >= 0)) return DEFAULT_DISCOUNT_RULE
  return { step, percent, max }
}

export async function fetchPaymentMethods(client: SupabaseClient): Promise<PaymentMethod[]> {
  const { data, error } = await client
    .from('payment_methods')
    .select('id, code, name, is_cash')
    .eq('is_active', true)
    .order('sort_order')
  if (error) throw error
  return (data ?? []) as PaymentMethod[]
}

export async function openCashSession(
  client: SupabaseClient,
  params: { p_idempotency_key: string; p_cash_register_id: string; p_opening_amount: number },
): Promise<{ id: string }> {
  const { data, error } = await client.rpc('open_cash_session', params).single()
  if (error) throw error
  return data as { id: string }
}

export async function closeCashSession(
  client: SupabaseClient,
  params: { p_cash_session_id: string; p_counted_cash: number; p_close_notes: string | null },
): Promise<{ expected_cash: number; difference: number }> {
  const { data, error } = await client.rpc('close_cash_session', params).single()
  if (error) throw error
  const row = data as { expected_cash: number | string; difference: number | string }
  return { expected_cash: Number(row.expected_cash), difference: Number(row.difference) }
}

export interface SalePaymentParam {
  payment_method_id: string
  amount: number
  tendered_amount: number | null
  reference: string | null
}

export interface RegisterSaleParams {
  p_idempotency_key: string
  p_cash_session_id: string
  /**
   * `discount_percent` explícito: lo que ve el cajero es lo que aplica la base (§16.3).
   * Importe manual de balanza y líneas libres: §20.2 y §20.8.
   */
  p_items: SaleItemParam[]
  p_payments: SalePaymentParam[]
  p_notes: string | null
}

export interface RegisteredSale {
  id: string
  sale_number: number
  total_amount: number
  created_at: string
}

/** Venta atómica e idempotente (§15.6): la base pone los precios y descuenta el stock una sola vez. */
export async function registerSale(client: SupabaseClient, params: RegisterSaleParams): Promise<RegisteredSale> {
  const { data, error } = await client.rpc('register_sale', params).single()
  if (error) throw error
  const row = data as RegisteredSale
  return { ...row, total_amount: Number(row.total_amount) }
}

/**
 * ¿La base ya acepta importes manuales y líneas libres (§20)? Se detecta por la
 * columna `sale_items.price_source`: sin la migración, la base ignoraría el
 * importe y cobraría el precio de lista, así que la caja no los ofrece.
 */
export async function supportsManualLines(client: SupabaseClient): Promise<boolean> {
  const { error } = await client.from('sale_items').select('price_source').limit(1)
  return !error
}

/**
 * ¿La base ya permite vender sin stock cargado (§24)? Se detecta por la columna `sale_items.unstocked_quantity`:
 * sin la migración, la caja no manda el campo y la base rechaza la venta como antes (`INSUFFICIENT_STOCK`).
 */
export async function supportsSaleWithoutStock(client: SupabaseClient): Promise<boolean> {
  const { error } = await client.from('sale_items').select('unstocked_quantity').limit(1)
  return !error
}

/**
 * Stock que se puede vender de un producto: sus lotes con saldo que no están vencidos (P-15). El estado del lote lo
 * calcula la base (`v_batch_status`); acá solo se suma. Es para avisar en la caja: la que decide es `register_sale`.
 */
export async function fetchSellableStock(client: SupabaseClient, productId: string): Promise<number> {
  return (await fetchStockForSale(client, productId)).sellable
}

/** Lo vendible y, aparte, lo que hay cargado pero vencido (con el vencimiento más reciente), para que la caja lo explique. */
export interface StockForSale {
  sellable: number
  expired: number
  /** Vencimiento más reciente de los lotes vencidos con saldo (YYYY-MM-DD), o null. */
  expiredOn: string | null
}

export async function fetchStockForSale(client: SupabaseClient, productId: string): Promise<StockForSale> {
  const { data, error } = await client
    .from('v_batch_status')
    .select('quantity_available, expiry_status, expires_on')
    .eq('product_id', productId)
    .gt('quantity_available', 0)
  if (error) throw error
  const rows = (data ?? []) as { quantity_available: number | string; expiry_status: string | null; expires_on: string | null }[]
  const expiredRows = rows.filter((b) => b.expiry_status === 'expired')
  return {
    sellable: rows.filter((b) => b.expiry_status !== 'expired').reduce((sum, b) => sum + Number(b.quantity_available), 0),
    expired: expiredRows.reduce((sum, b) => sum + Number(b.quantity_available), 0),
    expiredOn: expiredRows.map((b) => b.expires_on ?? '').sort().at(-1) || null,
  }
}

/** Producto por kilo con su PLU de balanza (§21), o null si no tiene. */
export type WeighedProduct = CartProduct & { scale_plu: string | null }

/**
 * Productos activos que se venden por kilo (para elegir el fiambre de una etiqueta), con su PLU de balanza para que la
 * caja reconozca la etiqueta sola (§21). Si la base todavía no tiene la columna, sin PLU: se elige a mano como antes.
 */
export async function fetchWeighedProducts(client: SupabaseClient): Promise<WeighedProduct[]> {
  const ask = (columns: string) =>
    client.from('products').select(columns).eq('sale_unit', 'kg').eq('is_active', true).order('name').limit(1000)
  let result = await ask(`${SELLABLE_COLUMNS}, scale_plu`)
  if (result.error && isMissingColumn(result.error)) result = await ask(SELLABLE_COLUMNS)
  if (result.error) throw result.error
  return ((result.data ?? []) as unknown as (SellableRow & { scale_plu?: string | null })[]).map((row) => ({
    ...toCartProduct(row),
    scale_plu: row.scale_plu ?? null,
  }))
}
