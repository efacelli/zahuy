import type { SupabaseClient } from '@supabase/supabase-js'
import type { RegisteredSale, RegisterSaleParams } from '../pos/pos-api'

/* Clientes y cuentas corrientes: nombres del contrato v0.13.0, §23. */

export const CUSTOMERS_KEY = ['customers'] as const

export interface CustomerBalance {
  customer_id: string
  name: string
  document_number: string | null
  phone: string | null
  address: string | null
  notes: string | null
  credit_limit: number
  is_blocked: boolean
  blocked_reason: string | null
  is_active: boolean
  over_limit_authorized_until: string | null
  balance: number
  available_credit: number
  last_charge_at: string | null
  last_payment_at: string | null
  /** Condición frente al IVA (códigos de ARCA, §23.6); null = sin cargar. */
  vat_condition_id: number | null
}

export interface AccountMovement {
  kind: 'charge' | 'payment' | 'adjustment_increase' | 'adjustment_decrease'
  movement_id: string
  created_at: string
  amount: number
  sale_number: number | null
  payment_method_name: string | null
  reference: string | null
  over_limit: boolean
  voided_at: string | null
  void_reason: string | null
}

export interface CustomerInput {
  name: string
  document_number: string | null
  phone: string | null
  address: string | null
  notes: string | null
  credit_limit: number
  is_blocked: boolean
  blocked_reason: string | null
  is_active: boolean
  vat_condition_id: number | null
}

const BALANCE_COLUMNS =
  'customer_id, name, document_number, phone, address, notes, credit_limit, is_blocked, blocked_reason, is_active, ' +
  'over_limit_authorized_until, balance, available_credit, last_charge_at, last_payment_at, vat_condition_id'

const toBalance = (r: CustomerBalance): CustomerBalance => ({
  ...r,
  credit_limit: Number(r.credit_limit),
  balance: Number(r.balance),
  available_credit: Number(r.available_credit),
  vat_condition_id: r.vat_condition_id === null || r.vat_condition_id === undefined ? null : Number(r.vat_condition_id),
})

export async function fetchCustomers(client: SupabaseClient): Promise<CustomerBalance[]> {
  const { data, error } = await client.from('v_customer_balances').select(BALANCE_COLUMNS).order('name')
  if (error) throw error
  return ((data ?? []) as unknown as CustomerBalance[]).map(toBalance)
}

export async function fetchCustomer(client: SupabaseClient, id: string): Promise<CustomerBalance> {
  const { data, error } = await client.from('v_customer_balances').select(BALANCE_COLUMNS).eq('customer_id', id).single()
  if (error) throw error
  return toBalance(data as unknown as CustomerBalance)
}

export async function fetchAccountMovements(client: SupabaseClient, customerId: string): Promise<AccountMovement[]> {
  const { data, error } = await client
    .from('v_customer_account_movements')
    .select('kind, movement_id, created_at, amount, sale_number, payment_method_name, reference, over_limit, voided_at, void_reason')
    .eq('customer_id', customerId)
    .order('created_at', { ascending: false })
  if (error) throw error
  return ((data ?? []) as AccountMovement[]).map((m) => ({ ...m, amount: Number(m.amount) }))
}

/** Cliente de una venta fiada (su cargo vigente), o null si no fue a cuenta corriente. */
export async function fetchSaleCustomerId(client: SupabaseClient, saleId: string): Promise<string | null> {
  const { data, error } = await client
    .from('customer_account_charges')
    .select('customer_id')
    .eq('sale_id', saleId)
    .is('voided_at', null)
    .limit(1)
  if (error) throw error
  return ((data ?? []) as { customer_id: string }[])[0]?.customer_id ?? null
}

export async function createCustomer(client: SupabaseClient, input: CustomerInput): Promise<void> {
  const { error } = await client.from('customers').insert(input)
  if (error) throw error
}

export async function updateCustomer(client: SupabaseClient, id: string, input: CustomerInput): Promise<void> {
  const { error } = await client.from('customers').update(input).eq('id', id)
  if (error) throw error
}

export async function authorizeOverLimit(client: SupabaseClient, customerId: string): Promise<void> {
  const { error } = await client.rpc('authorize_customer_over_limit', { p_customer_id: customerId })
  if (error) throw error
}

export interface CustomerPaymentParams {
  p_idempotency_key: string
  p_cash_session_id: string
  p_customer_id: string
  p_payment_method_id: string
  p_amount: number
  p_tendered_amount: number | null
  p_reference: string | null
  p_notes: string | null
}

export async function registerCustomerPayment(client: SupabaseClient, params: CustomerPaymentParams): Promise<void> {
  const { error } = await client.rpc('register_customer_payment', params)
  if (error) throw error
}

export async function voidCustomerPayment(client: SupabaseClient, paymentId: string, reason: string): Promise<void> {
  const { error } = await client.rpc('void_customer_payment', { p_payment_id: paymentId, p_reason: reason })
  if (error) throw error
}

/** Venta común a un cliente guardado (§23.7): queda en su historial de compras, sin deuda. */
export async function registerCustomerSale(
  client: SupabaseClient,
  params: RegisterSaleParams & { p_customer_id: string },
): Promise<RegisteredSale> {
  const { data, error } = await client.rpc('register_customer_sale', params).single()
  if (error) throw error
  const row = data as RegisteredSale
  return { ...row, total_amount: Number(row.total_amount) }
}

/** Venta fiada (§23.3): la base registra la venta y el cargo al cliente en una sola transacción. */
export async function registerAccountSale(
  client: SupabaseClient,
  params: RegisterSaleParams & { p_customer_id: string; p_allow_over_limit: boolean },
): Promise<RegisteredSale> {
  const { data, error } = await client.rpc('register_account_sale', params).single()
  if (error) throw error
  const row = data as RegisteredSale
  return { ...row, total_amount: Number(row.total_amount) }
}

export interface PurchaseItem {
  product_name: string
  quantity: number
  sale_unit: string | null
  line_total: number
}

export interface CustomerPurchase {
  sale_id: string
  sale_number: number
  created_at: string
  total_amount: number
  status: 'completed' | 'voided'
  on_account: boolean
  items: PurchaseItem[]
}

/** Lo que compró un cliente guardado (§23.7), lo más nuevo primero. */
export const PURCHASES_PAGE = 50

export async function fetchCustomerPurchases(client: SupabaseClient, customerId: string, limit = PURCHASES_PAGE): Promise<CustomerPurchase[]> {
  const { data, error } = await client
    .from('v_customer_purchases')
    .select('sale_id, sale_number, created_at, total_amount, status, on_account, items')
    .eq('customer_id', customerId)
    .order('created_at', { ascending: false })
    .limit(limit)
  if (error) throw error
  return ((data ?? []) as unknown as CustomerPurchase[]).map((p) => ({
    ...p,
    total_amount: Number(p.total_amount),
    items: (p.items ?? []).map((i) => ({ ...i, quantity: Number(i.quantity), line_total: Number(i.line_total) })),
  }))
}

/** El límite es una alerta (§23.8): 0 = sin límite. */
export function isOverLimit(c: { balance: number; credit_limit: number }): boolean {
  return c.credit_limit > 0 && c.balance > c.credit_limit
}

export type AdjustmentDirection = 'increase' | 'decrease'

/** Suma o resta un monto a la deuda sin venta ni pago, con motivo (§23.8). Cualquier usuario activo. */
export async function adjustCustomerBalance(
  client: SupabaseClient,
  params: { idempotencyKey: string; customerId: string; direction: AdjustmentDirection; amount: number; reason: string },
): Promise<void> {
  const { error } = await client.rpc('adjust_customer_balance', {
    p_idempotency_key: params.idempotencyKey,
    p_customer_id: params.customerId,
    p_direction: params.direction,
    p_amount: params.amount,
    p_reason: params.reason,
  })
  if (error) throw error
}
