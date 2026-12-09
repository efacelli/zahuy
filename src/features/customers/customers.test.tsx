import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import { createFakeSupabase, fakeSession } from '../../test/fakeSupabase'
import { renderApp } from '../../test/renderApp'

const JUANA = {
  customer_id: 'cus-1',
  name: 'Juana Ficticia',
  document_number: '20111222',
  phone: '3850000000',
  address: null,
  notes: null,
  credit_limit: 5000,
  is_blocked: false,
  blocked_reason: null,
  is_active: true,
  over_limit_authorized_until: null,
  balance: 1500,
  available_credit: 3500,
  last_charge_at: '2026-11-20T15:00:00Z',
  last_payment_at: null,
  vat_condition_id: null,
}
const EMPRESA = {
  ...JUANA,
  customer_id: 'cus-3',
  name: 'Comercio Ficticio SA',
  document_number: '30000000007',
  address: 'Calle Falsa 123, Ciudad',
  vat_condition_id: 1,
  balance: 0,
  available_credit: 5000,
}
const BRUNO = { ...JUANA, customer_id: 'cus-2', name: 'Bruno Bloqueado', document_number: null, is_blocked: true, balance: 0, available_credit: 5000 }
const CASH = { id: 'pm-cash', code: 'cash', name: 'Efectivo', is_cash: true, is_active: true, sort_order: 1 }
const ACCOUNT = { id: 'pm-account', code: 'account', name: 'Cuenta corriente', is_cash: false, is_active: true, sort_order: 6 }
const SESSION = {
  cash_session_id: 'ses-1',
  cash_register_id: 'reg-1',
  cash_register_name: 'Caja 1',
  status: 'open',
  opened_at: '2026-11-24T12:00:00Z',
  opening_amount: 0,
  sales_count: 0,
  sales_total: 0,
}

function setup(path: string, role: 'manager' | 'staff' = 'manager') {
  const fake = createFakeSupabase(fakeSession(), { role })
  fake.setTable('v_customer_balances', [{ ...JUANA }, { ...BRUNO }, { ...EMPRESA }])
  fake.setTable('v_customer_account_movements', [
    { customer_id: 'cus-1', kind: 'charge', movement_id: 'ch-1', created_at: '2026-11-20T15:00:00Z', amount: 1500, sale_number: 7,
      payment_method_name: null, reference: null, over_limit: false, voided_at: null, void_reason: null },
  ])
  fake.setTable('v_cash_session_summary', [SESSION])
  fake.setTable('payment_methods', [CASH, ACCOUNT])
  fake.setTable('cash_registers', [{ id: 'reg-1', name: 'Caja 1', is_active: true }])
  fake.setTable('products', [
    { id: 'p-1', sku: '000001', name: 'Yerba', sale_unit: 'unit', sale_price_with_vat: 1000, is_active: true, barcode: '7790000000017' },
  ])
  renderApp(path, fake.client)
  return { fake, user: userEvent.setup() }
}

describe('clientes y cuentas corrientes (§23)', () => {
  it('lista los clientes con su deuda y el encargado puede crear uno', async () => {
    const { fake, user } = setup('/clientes')
    const table = await screen.findByRole('table', { name: 'Clientes con cuenta corriente' })
    expect(within(table).getByRole('link', { name: 'Juana Ficticia' })).toBeInTheDocument()
    expect(within(table).getByText('Bloqueado')).toBeInTheDocument()
    expect(screen.getByText(/Deuda total: \$\s1\.500,00/)).toBeInTheDocument()

    await user.type(screen.getByLabelText('Buscar cliente'), 'bruno')
    expect(within(table).queryByText('Juana Ficticia')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Nuevo cliente' }))
    const dialog = await screen.findByRole('dialog', { name: 'Nuevo cliente' })
    await user.click(within(dialog).getByRole('button', { name: 'Guardar' }))
    expect(within(dialog).getByText('Escribí el nombre.')).toBeInTheDocument()
    await user.type(within(dialog).getByLabelText(/^Nombre/), 'Carla Nueva')
    await user.type(within(dialog).getByLabelText(/^DNI o CUIT/), '30.111.222')
    await user.type(within(dialog).getByLabelText(/^Límite de alerta/), '20000')
    await user.selectOptions(within(dialog).getByLabelText(/Condición frente al IVA/), '6')
    await user.click(within(dialog).getByRole('button', { name: 'Guardar' }))
    await waitFor(() => expect(fake.writes.some((w) => w.table === 'customers' && w.op === 'insert')).toBe(true))
    expect(fake.writes.find((w) => w.table === 'customers')?.payload).toMatchObject({
      name: 'Carla Nueva',
      document_number: '30111222',
      credit_limit: 20000,
      is_blocked: false,
      vat_condition_id: 6,
    })
  })

  it('editar un cliente conserva su condición y se puede dejar sin cargar (§23.6)', async () => {
    const { fake, user } = setup('/clientes')
    await screen.findByRole('table', { name: 'Clientes con cuenta corriente' })
    await user.click(await screen.findByRole('link', { name: 'Comercio Ficticio SA' }))
    await user.click(await screen.findByRole('button', { name: /Editar/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Editar Comercio Ficticio SA' })
    expect(within(dialog).getByLabelText(/Condición frente al IVA/)).toHaveValue('1')
    await user.selectOptions(within(dialog).getByLabelText(/Condición frente al IVA/), '')
    await user.click(within(dialog).getByRole('button', { name: 'Guardar' }))
    await waitFor(() => expect(fake.writes.some((w) => w.table === 'customers' && w.op === 'update')).toBe(true))
    expect(fake.writes.find((w) => w.op === 'update')?.payload).toMatchObject({ vat_condition_id: null })
  })

  it('el empleado ve los clientes pero no los administra', async () => {
    setup('/clientes', 'staff')
    await screen.findByRole('table', { name: 'Clientes con cuenta corriente' })
    expect(screen.queryByRole('button', { name: 'Nuevo cliente' })).not.toBeInTheDocument()
  })

  it('cobra una parte de la deuda en la caja abierta', async () => {
    const { fake, user } = setup('/clientes/cus-1')
    expect(await screen.findByText(/Compra fiada \(venta n\.º 7\)/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Registrar pago' }))
    const dialog = await screen.findByRole('dialog', { name: 'Cobrar deuda de Juana Ficticia' })
    const amount = within(dialog).getByLabelText(/^Monto/)
    await user.clear(amount)
    await user.type(amount, '2000')
    await user.click(within(dialog).getByRole('button', { name: 'Registrar pago' }))
    expect(within(dialog).getByRole('alert')).toHaveTextContent('no puede superar la deuda')

    fake.setRpcResult('register_customer_payment', { id: 'pay-1' })
    await user.clear(amount)
    await user.type(amount, '1000')
    await user.type(within(dialog).getByLabelText(/^Recibido/), '1500')
    expect(within(dialog).getByRole('status')).toHaveTextContent(/Vuelto: \$\s500,00/)
    await user.click(within(dialog).getByRole('button', { name: 'Registrar pago' }))
    await waitFor(() => expect(fake.rpc).toHaveBeenCalledWith('register_customer_payment', expect.anything()))
    const [, params] = fake.rpc.mock.calls.find(([n]) => n === 'register_customer_payment') as [string, Record<string, unknown>]
    expect(params).toMatchObject({
      p_cash_session_id: 'ses-1',
      p_customer_id: 'cus-1',
      p_payment_method_id: 'pm-cash',
      p_amount: 1000,
      p_tendered_amount: 1500,
    })
  })

  it('en la caja, vender a cuenta corriente pide el cliente y usa register_account_sale', async () => {
    const { fake, user } = setup('/caja', 'staff')
    await user.click(await screen.findByRole('button', { name: 'Vender en Caja 1' }))
    await user.type(await screen.findByLabelText('Código o producto'), '7790000000017{Enter}')
    await screen.findByRole('table', { name: 'Productos del carrito' })
    await user.type(screen.getByLabelText('Código o producto'), '{Enter}')
    const dialog = await screen.findByRole('dialog', { name: 'Cobrar' })
    await user.click(within(dialog).getByRole('button', { name: 'Todo con Cuenta corriente' }))
    await user.click(within(dialog).getByRole('button', { name: 'Confirmar venta' }))
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Elegí el cliente de la cuenta corriente.')
    expect(fake.rpc).not.toHaveBeenCalled()

    // Límite de 5.000: debe 1.500 y compra 1.000 → no pasa, sin alerta.
    await user.selectOptions(within(dialog).getByLabelText('Cliente'), 'cus-1')
    expect(within(dialog).getByText(/Debe \$\s1\.500,00 · con esta compra va a deber \$\s2\.500,00/)).toBeInTheDocument()
    expect(within(dialog).queryByText(/pasa su límite/)).not.toBeInTheDocument()

    fake.setRpcResult('register_account_sale', { id: 'sale-1', sale_number: 20, total_amount: 1000, created_at: '2026-11-24T15:00:00Z' })
    await user.click(within(dialog).getByRole('button', { name: 'Confirmar venta' }))
    const ticket = await screen.findByRole('dialog', { name: 'Venta n.º 20 registrada' })
    expect(ticket).toHaveTextContent('Cuenta corriente · Juana Ficticia')
    const [name, params] = fake.rpc.mock.calls.at(-1) as [string, Record<string, unknown>]
    expect(name).toBe('register_account_sale')
    expect(params).toMatchObject({
      p_cash_session_id: 'ses-1',
      p_customer_id: 'cus-1',
      p_allow_over_limit: false,
      p_payments: [{ payment_method_id: 'pm-account', amount: 1000, tendered_amount: null, reference: null }],
    })
  })
})

describe('historial de compras del cliente (§23.7)', () => {
  beforeEach(() => window.localStorage.clear())

  it('un cliente sin compras muestra el estado vacío', async () => {
    setup('/clientes/cus-1')
    expect(await screen.findByText('Sin compras')).toBeInTheDocument()
  })

  it('lista las compras con productos, cantidades y anuladas', async () => {
    const fake = createFakeSupabase(fakeSession(), { role: 'manager' })
    fake.setTable('v_customer_balances', [{ ...JUANA }])
    fake.setTable('v_customer_account_movements', [])
    fake.setTable('v_customer_purchases', [
      {
        customer_id: 'cus-1', sale_id: 'sale-9', sale_number: 9, created_at: '2026-12-08T14:30:00Z', total_amount: 6460,
        status: 'completed', voided_at: null, on_account: false,
        items: [
          { product_name: 'Queso Tybo', quantity: 0.22, sale_unit: 'kg', line_total: 3960 },
          { product_name: 'Yerba', quantity: 2, sale_unit: 'unit', line_total: 2500 },
        ],
      },
      {
        customer_id: 'cus-1', sale_id: 'sale-7', sale_number: 7, created_at: '2026-11-20T15:00:00Z', total_amount: 1500,
        status: 'voided', voided_at: '2026-11-20T16:00:00Z', on_account: true,
        items: [{ product_name: 'Pan casero', quantity: 1, sale_unit: null, line_total: 1500 }],
      },
    ])
    renderApp('/clientes/cus-1', fake.client)
    const table = await screen.findByRole('table', { name: 'Compras del cliente' })
    const rows = within(table).getAllByRole('row')
    expect(rows[1]).toHaveTextContent('Venta n.º 9')
    expect(rows[1]).toHaveTextContent(/0,22 kg Queso Tybo/)
    expect(rows[1]).toHaveTextContent(/2 u\. Yerba/)
    expect(rows[1]).toHaveTextContent(/\$\s6\.460,00/)
    expect(rows[2]).toHaveTextContent('a cuenta corriente')
    expect(rows[2]).toHaveTextContent('Pan casero')
    expect(within(rows[2]!).getByText('Venta anulada')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Ver compras anteriores' })).not.toBeInTheDocument()
  })

  it('en la caja, un cobro en efectivo con cliente elegido usa register_customer_sale', async () => {
    const { fake, user } = setup('/caja', 'staff')
    await user.click(await screen.findByRole('button', { name: 'Vender en Caja 1' }))
    await user.type(await screen.findByLabelText('Código o producto'), '7790000000017{Enter}')
    await screen.findByRole('table', { name: 'Productos del carrito' })
    await user.type(screen.getByLabelText('Código o producto'), '{Enter}')
    const dialog = await screen.findByRole('dialog', { name: 'Cobrar' })
    await user.selectOptions(await within(dialog).findByLabelText('Cliente (opcional)'), 'cus-1')
    expect(dialog).toHaveTextContent('La compra queda en el historial del cliente.')
    expect(dialog).not.toHaveTextContent(/Debe \$/)
    fake.setRpcResult('register_customer_sale', { id: 'sale-2', sale_number: 21, total_amount: 1000, created_at: '2026-12-09T15:00:00Z' })
    await user.click(within(dialog).getByRole('button', { name: 'Confirmar venta' }))
    await screen.findByRole('dialog', { name: 'Venta n.º 21 registrada' })
    const [name, params] = fake.rpc.mock.calls.at(-1) as [string, Record<string, unknown>]
    expect(name).toBe('register_customer_sale')
    expect(params).toMatchObject({ p_cash_session_id: 'ses-1', p_customer_id: 'cus-1' })
    expect(params).not.toHaveProperty('p_allow_over_limit')
  })

  it('sin elegir cliente, la venta sigue siendo común', async () => {
    const { fake, user } = setup('/caja', 'staff')
    await user.click(await screen.findByRole('button', { name: 'Vender en Caja 1' }))
    await user.type(await screen.findByLabelText('Código o producto'), '7790000000017{Enter}')
    await screen.findByRole('table', { name: 'Productos del carrito' })
    await user.type(screen.getByLabelText('Código o producto'), '{Enter}')
    const dialog = await screen.findByRole('dialog', { name: 'Cobrar' })
    await within(dialog).findByLabelText('Cliente (opcional)')
    fake.setRpcResult('register_sale', { id: 'sale-3', sale_number: 22, total_amount: 1000, created_at: '2026-12-09T15:00:00Z' })
    await user.click(within(dialog).getByRole('button', { name: 'Confirmar venta' }))
    await screen.findByRole('dialog', { name: 'Venta n.º 22 registrada' })
    expect(fake.rpc.mock.calls.at(-1)?.[0]).toBe('register_sale')
  })
})

describe('factura a un cliente guardado (§23.6)', () => {
  // La caja recuerda la sesión elegida: cada prueba empieza desde la lista de cajas.
  beforeEach(() => window.localStorage.clear())
  function setupInvoice() {
    const ctx = setup('/caja', 'staff')
    ctx.fake.setTable('fiscal_settings', [{ id: 'fs-1', environment: 'produccion', pto_vta: 11 }])
    ctx.fake.setTable('fiscal_documents', [])
    ctx.fake.setFunctionResult('arca-emitir', 503, { ok: false, code: 'TICKET_UNAVAILABLE' })
    return ctx
  }
  async function openPayment(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: 'Vender en Caja 1' }))
    await user.type(await screen.findByLabelText('Código o producto'), '7790000000017{Enter}')
    await screen.findByRole('table', { name: 'Productos del carrito' })
    await user.type(screen.getByLabelText('Código o producto'), '{Enter}')
    return screen.findByRole('dialog', { name: 'Cobrar' })
  }

  it('fiado a un cliente con CUIT y condición: la factura sale con sus datos sin cargarlos', async () => {
    const { fake, user } = setupInvoice()
    const dialog = await openPayment(user)
    await user.click(within(dialog).getByRole('button', { name: 'Todo con Cuenta corriente' }))
    await user.selectOptions(within(dialog).getByLabelText('Cliente'), 'cus-3')
    await user.click(within(dialog).getByRole('button', { name: 'Factura (ARCA)' }))

    await waitFor(() => expect(within(dialog).getByLabelText(/^Número/)).toHaveValue('30000000007'))
    expect(within(dialog).getByLabelText(/Identificar al cliente/)).toBeChecked()
    expect(within(dialog).getByLabelText(/Tipo de documento/)).toHaveValue('80')
    expect(within(dialog).getByLabelText(/Condición frente al IVA/)).toHaveValue('1')
    expect(within(dialog).getByLabelText(/Nombre o razón social/)).toHaveValue('Comercio Ficticio SA')
    expect(within(dialog).getByLabelText(/^Domicilio/)).toHaveValue('Calle Falsa 123, Ciudad')

    fake.setRpcResult('register_account_sale', { id: 'sale-9', sale_number: 21, total_amount: 1000, created_at: '2026-12-07T15:00:00Z' })
    await user.click(within(dialog).getByRole('button', { name: 'Confirmar y facturar' }))
    await screen.findByRole('dialog', { name: 'Venta n.º 21 registrada' })
    await waitFor(() => expect(fake.functions.invoke.mock.calls.some((c) => c[0] === 'arca-emitir')).toBe(true))
    const emit = fake.functions.invoke.mock.calls.find((c) => c[0] === 'arca-emitir')![1] as { body: Record<string, unknown> }
    expect(emit.body.receiver).toEqual({
      docType: 80,
      docNumber: '30000000007',
      vatConditionId: 1,
      name: 'Comercio Ficticio SA',
      address: 'Calle Falsa 123, Ciudad',
    })
  })

  it('cobro común: se elige el cliente guardado; sin condición cargada avisa y con DNI queda consumidor final', async () => {
    const { user } = setupInvoice()
    const dialog = await openPayment(user)
    await user.click(within(dialog).getByRole('button', { name: 'Factura (ARCA)' }))
    await user.click(within(dialog).getByLabelText(/Identificar al cliente/))
    const picker = await within(dialog).findByLabelText(/Cliente guardado/)
    // Solo clientes activos con documento: Bruno no tiene documento.
    expect(within(picker).queryByRole('option', { name: /Bruno/ })).not.toBeInTheDocument()
    await user.selectOptions(picker, 'cus-1')
    expect(within(dialog).getByLabelText(/Tipo de documento/)).toHaveValue('96')
    expect(within(dialog).getByLabelText(/^Número/)).toHaveValue('20111222')
    expect(within(dialog).getByLabelText(/Condición frente al IVA/)).toHaveValue('5')
    expect(within(dialog).getByLabelText(/Nombre o razón social/)).toHaveValue('Juana Ficticia')
    expect(within(dialog).getByText(/no tiene cargada la condición frente al IVA/)).toBeInTheDocument()
    // Sin domicilio en la ficha: el aviso de §25 sigue y no bloquea.
    expect(within(dialog).getByRole('note')).toHaveTextContent(/Falta el domicilio/)
    expect(within(dialog).getByRole('button', { name: 'Confirmar y facturar' })).toBeEnabled()
  })
})

describe('deuda: sumar, restar y límite como alerta (§23.8)', () => {
  beforeEach(() => window.localStorage.clear())

  it('la lista muestra lo que debe, sin límite ni disponible', async () => {
    setup('/clientes')
    const table = await screen.findByRole('table', { name: 'Clientes con cuenta corriente' })
    expect(within(table).queryByText('Límite')).not.toBeInTheDocument()
    expect(within(table).queryByText('Disponible')).not.toBeInTheDocument()
    const juana = within(table).getByRole('link', { name: 'Juana Ficticia' }).closest('tr')!
    expect(juana).toHaveTextContent(/\$\s1\.500,00/)
    expect(juana).toHaveTextContent('Con deuda')
    const empresa = within(table).getByRole('link', { name: 'Comercio Ficticio SA' }).closest('tr')!
    expect(empresa).toHaveTextContent('Nada')
    expect(empresa).toHaveTextContent('Al día')
  })

  it('una empleada suma una deuda anterior con motivo y ve cómo queda', async () => {
    const { fake, user } = setup('/clientes/cus-1', 'staff')
    await user.click(await screen.findByRole('button', { name: '+ Sumar a la deuda' }))
    const dialog = await screen.findByRole('dialog', { name: 'Sumar a la deuda de Juana Ficticia' })
    await user.click(within(dialog).getByRole('button', { name: 'Sumar a la deuda' }))
    expect(within(dialog).getByText('Escribí el monto, por ejemplo 2500.')).toBeInTheDocument()
    expect(within(dialog).getByText('Escribí el motivo: queda registrado.')).toBeInTheDocument()
    expect(fake.rpc).not.toHaveBeenCalled()

    await user.type(within(dialog).getByLabelText(/^Monto/), '2500')
    expect(within(dialog).getByRole('status')).toHaveTextContent(/Debe ahora: \$\s1\.500,00 → después: \$\s4\.000,00/)
    await user.click(within(dialog).getByRole('button', { name: 'Deuda anterior (libreta)' }))
    fake.setRpcResult('adjust_customer_balance', { id: 'adj-1' })
    await user.click(within(dialog).getByRole('button', { name: 'Sumar a la deuda' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    const [name, params] = fake.rpc.mock.calls.at(-1) as [string, Record<string, unknown>]
    expect(name).toBe('adjust_customer_balance')
    expect(params).toMatchObject({ p_customer_id: 'cus-1', p_direction: 'increase', p_amount: 2500, p_reason: 'Deuda anterior (libreta)' })
  })

  it('restar no deja pasar la deuda y ofrece registrar el pago si pagó', async () => {
    const { fake, user } = setup('/clientes/cus-1', 'staff')
    await user.click(await screen.findByRole('button', { name: '− Restar de la deuda' }))
    const dialog = await screen.findByRole('dialog', { name: 'Restar de la deuda de Juana Ficticia' })
    expect(dialog).toHaveTextContent('sin que entre plata a la caja')
    await user.type(within(dialog).getByLabelText(/^Monto/), '2000')
    await user.type(within(dialog).getByLabelText(/^Motivo/), 'Descuento{Enter}')
    expect(within(dialog).getByText(/No se puede restar más de lo que debe/)).toBeInTheDocument()
    expect(fake.rpc).not.toHaveBeenCalled()

    await user.clear(within(dialog).getByLabelText(/^Monto/))
    await user.type(within(dialog).getByLabelText(/^Monto/), '500')
    fake.setRpcResult('adjust_customer_balance', { id: 'adj-2' })
    await user.type(within(dialog).getByLabelText(/^Motivo/), '{Enter}')
    await waitFor(() => expect(fake.rpc).toHaveBeenCalledWith('adjust_customer_balance', expect.objectContaining({ p_direction: 'decrease', p_amount: 500, p_reason: 'Descuento' })))

    await user.click(await screen.findByRole('button', { name: '− Restar de la deuda' }))
    const again = await screen.findByRole('dialog', { name: 'Restar de la deuda de Juana Ficticia' })
    await user.click(within(again).getByRole('button', { name: 'registrá el pago' }))
    expect(await screen.findByRole('dialog', { name: 'Cobrar deuda de Juana Ficticia' })).toBeInTheDocument()
  })

  it('el estado de cuenta muestra los ajustes y el saldo después de cada movimiento', async () => {
    const fake = createFakeSupabase(fakeSession(), { role: 'staff' })
    fake.setTable('v_customer_balances', [{ ...JUANA, balance: 6000, credit_limit: 5000 }])
    fake.setTable('v_customer_account_movements', [
      { customer_id: 'cus-1', kind: 'adjustment_decrease', movement_id: 'a-2', created_at: '2026-12-09T12:00:00Z', amount: 500, sale_number: null,
        payment_method_name: null, reference: 'Descuento acordado', over_limit: false, voided_at: null, void_reason: null },
      { customer_id: 'cus-1', kind: 'charge', movement_id: 'ch-1', created_at: '2026-12-08T12:00:00Z', amount: 1500, sale_number: 7,
        payment_method_name: null, reference: null, over_limit: true, voided_at: null, void_reason: null },
      { customer_id: 'cus-1', kind: 'adjustment_increase', movement_id: 'a-1', created_at: '2026-12-01T12:00:00Z', amount: 5000, sale_number: null,
        payment_method_name: null, reference: 'Deuda anterior (libreta)', over_limit: false, voided_at: null, void_reason: null },
    ])
    renderApp('/clientes/cus-1', fake.client)
    expect(await screen.findByRole('alert')).toHaveTextContent(/Debe más que su límite de \$\s5\.000,00.*solo un aviso/)
    expect(screen.queryByRole('button', { name: /Autorizar/ })).not.toBeInTheDocument()
    const table = await screen.findByRole('table', { name: 'Compras fiadas, pagos y ajustes de la deuda' })
    const rows = within(table).getAllByRole('row')
    expect(rows[1]).toHaveTextContent(/Se restó de la deuda · Descuento acordado.*− \$\s500,00.*\$\s6\.000,00/)
    expect(rows[2]).toHaveTextContent(/Compra fiada \(venta n\.º 7\).*Con esta compra pasó su límite.*\+ \$\s1\.500,00.*\$\s6\.500,00/)
    expect(rows[3]).toHaveTextContent(/Se sumó a la deuda · Deuda anterior \(libreta\).*\+ \$\s5\.000,00.*\$\s5\.000,00/)
  })

  it('en la caja, fiar por encima del límite solo avisa', async () => {
    const { fake, user } = setup('/caja', 'staff')
    fake.setTable('v_customer_balances', [{ ...JUANA, balance: 4500 }])
    await user.click(await screen.findByRole('button', { name: 'Vender en Caja 1' }))
    await user.type(await screen.findByLabelText('Código o producto'), '7790000000017{Enter}')
    await screen.findByRole('table', { name: 'Productos del carrito' })
    await user.type(screen.getByLabelText('Código o producto'), '{Enter}')
    const dialog = await screen.findByRole('dialog', { name: 'Cobrar' })
    await user.click(within(dialog).getByRole('button', { name: 'Todo con Cuenta corriente' }))
    await user.selectOptions(within(dialog).getByLabelText('Cliente'), 'cus-1')
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/pasa su límite de \$\s5\.000,00. Se puede fiar igual/)
    expect(within(dialog).queryByRole('checkbox')).not.toBeInTheDocument()
    fake.setRpcResult('register_account_sale', { id: 'sale-9', sale_number: 30, total_amount: 1000, created_at: '2026-12-09T15:00:00Z' })
    await user.click(within(dialog).getByRole('button', { name: 'Confirmar venta' }))
    await screen.findByRole('dialog', { name: 'Venta n.º 30 registrada' })
  })
})
