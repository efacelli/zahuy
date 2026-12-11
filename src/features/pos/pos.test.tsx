import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import { createFakeSupabase, fakeSession } from '../../test/fakeSupabase'
import { renderApp } from '../../test/renderApp'
import { DEFAULT_DISCOUNT_RULE } from '../../domain/quantity-discount'
import { parseScaleLabel } from '../../domain/barcode'
import {
  cartQuantity,
  cartReducer,
  manualDifference,
  mixError,
  parseAmount,
  parseScanInput,
  priceCart,
  priceLine,
  toSaleItem,
  toSaleItems,
  type CartProduct,
} from './cart'
import { planPayments, type PaymentDraft } from './payment'
import { pageRule, readTicketPaper, resetTicketPaperMemory } from './ticket-paper'

const YOGUR = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  sku: '000001',
  name: 'Yogur frutilla',
  sale_unit: 'unit',
  sale_price_with_vat: 412.33,
  is_active: true,
  barcode: '7790000000017',
}
const QUESO = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  sku: '000002',
  name: 'Queso cremoso',
  sale_unit: 'kg',
  sale_price_with_vat: 9000,
  is_active: true,
  barcode: null,
}
const CASH = { id: 'pm-cash', code: 'cash', name: 'Efectivo', is_cash: true, is_active: true, sort_order: 1 }
const DEBIT = { id: 'pm-debit', code: 'debit', name: 'Débito', is_cash: false, is_active: true, sort_order: 2 }
const SESSION = {
  cash_session_id: 'ses-1',
  cash_register_id: 'reg-1',
  cash_register_name: 'Caja 1',
  status: 'open',
  opened_at: '2026-11-15T12:00:00Z',
  opening_amount: 5000,
  sales_count: 0,
  sales_total: 0,
  // P-40: el empleado no ve lo esperado mientras la caja está abierta.
  expected_cash: null,
}

function setup({ sessions = [SESSION] as unknown[] } = {}) {
  const fake = createFakeSupabase(fakeSession(), { role: 'staff' })
  fake.setTable('products', [{ ...YOGUR }, { ...QUESO }])
  fake.setTable('v_cash_session_summary', sessions as Record<string, unknown>[])
  fake.setTable('cash_registers', [
    { id: 'reg-1', name: 'Caja 1', is_active: true },
    { id: 'reg-2', name: 'Caja 2', is_active: true },
  ])
  fake.setTable('payment_methods', [CASH, DEBIT])
  renderApp('/caja', fake.client)
  return { fake, user: userEvent.setup() }
}

beforeEach(() => {
  window.localStorage.clear()
  resetTicketPaperMemory()
})

const scanField = () => screen.getByLabelText('Código o producto')

async function enterSale(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Vender en Caja 1' }))
  await screen.findByRole('heading', { name: 'Caja · Caja 1' })
}

describe('carrito (reglas puras)', () => {
  const p = YOGUR as unknown as CartProduct
  it('escanear dos veces suma en la misma línea; cantidad 0 la quita', () => {
    let lines = cartReducer([], { type: 'add', product: p })
    lines = cartReducer(lines, { type: 'add', product: p, quantity: 2 })
    expect(lines).toHaveLength(1)
    expect(lines[0]!.quantity).toBe(3)
    expect(priceCart(lines, DEFAULT_DISCOUNT_RULE).total).toBe(1236.99)
    expect(cartReducer(lines, { type: 'set', key: lines[0]!.key, quantity: 0 })).toEqual([])
  })

  it('descuento por cantidad: sugerido, elegido y cuentas de la base (§16.2)', () => {
    const six = priceLine({ kind: 'product', key: 'k', product: p, quantity: 6, discountPercent: null, unitPrice: null }, DEFAULT_DISCOUNT_RULE)
    // 6 × 412,33 = 2473,98; 5 % = 123,70 (redondeado); línea = 2350,28.
    expect(six).toMatchObject({ suggestedPercent: 5, appliedPercent: 5, listTotal: 2473.98, discountAmount: 123.7, total: 2350.28 })
    const edited = priceLine({ kind: 'product', key: 'k', product: p, quantity: 6, discountPercent: 0, unitPrice: null }, DEFAULT_DISCOUNT_RULE)
    expect(edited).toMatchObject({ suggestedPercent: 5, appliedPercent: 0, discountAmount: 0, total: 2473.98 })
    // El elegido se conserva al cambiar la cantidad; el sugerido acompaña a la cantidad.
    let lines = cartReducer([], { type: 'add', product: p, quantity: 6 })
    lines = cartReducer(lines, { type: 'discount', key: lines[0]!.key, percent: 12.5 })
    lines = cartReducer(lines, { type: 'add', product: p })
    expect(lines[0]).toMatchObject({ quantity: 7, discountPercent: 12.5 })
    const queso = priceLine({ kind: 'product', key: 'q', product: QUESO as unknown as CartProduct, quantity: 6.5, discountPercent: null, unitPrice: null }, DEFAULT_DISCOUNT_RULE)
    expect(queso.suggestedPercent).toBe(0)
    const cart = priceCart([...lines, { kind: 'product', key: 'x', product: p, quantity: 12, discountPercent: null, unitPrice: null }], DEFAULT_DISCOUNT_RULE)
    expect(cart.discountTotal).toBe(Math.round((360.79 + 494.8) * 100) / 100)
  })

  it('cantidad con asterisco', () => {
    expect(parseScanInput('3*7790000000017')).toEqual({ quantity: 3, text: '7790000000017' })
    expect(parseScanInput('1,5 * queso')).toEqual({ quantity: 1.5, text: 'queso' })
    expect(parseScanInput('7790000000017')).toEqual({ quantity: null, text: '7790000000017' })
  })

  it('cobro: efectivo redondeado, mixto y vuelto', () => {
    const cash: PaymentDraft = { method: { id: 'c', code: 'cash', name: 'Efectivo', is_cash: true }, amount: '', tendered: '2000', reference: '' }
    const debit: PaymentDraft = { method: { id: 'd', code: 'debit', name: 'Débito', is_cash: false }, amount: '1000', tendered: '', reference: '' }
    const onlyCash = planPayments(1237, [cash])
    expect(onlyCash).toMatchObject({ cashAmount: 1200, rounding: -37, toPay: 1200, change: 800, errors: [] })
    expect(onlyCash.payments).toEqual([{ payment_method_id: 'c', amount: 1200, tendered_amount: 2000, reference: null }])

    // Mixto: el total se redondea (1287 → 1300) y el efectivo cubre lo que falta.
    const mixed = planPayments(1287, [debit, { ...cash, tendered: '' }])
    expect(mixed).toMatchObject({ toPay: 1300, cashAmount: 300, rounding: 13, errors: [] })

    const credit: PaymentDraft = { ...debit, method: { id: 'k', code: 'credit', name: 'Crédito', is_cash: false }, amount: '100' }
    expect(planPayments(1237, [debit, credit]).errors[0]).toMatch(/Faltan/)
    // Menos de $50: exacto.
    expect(planPayments(30, [cash])).toMatchObject({ cashAmount: 30, rounding: 0, toPay: 30, change: 1970, errors: [] })
    expect(planPayments(1237, [{ ...cash, tendered: '1000' }]).errors[0]).toMatch(/menor/)
  })

  it('cobro virtual: también redondea, y el monto a cobrar se puede cambiar', () => {
    const debit: PaymentDraft = { method: { id: 'd', code: 'debit', name: 'Débito', is_cash: false }, amount: '', tendered: '', reference: '' }
    expect(planPayments(1237, [debit])).toMatchObject({
      suggested: 1200,
      toPay: 1200,
      rounding: -37,
      payments: [{ payment_method_id: 'd', amount: 1200, tendered_amount: null, reference: null }],
    })
    // El cajero vuelve al monto exacto.
    expect(planPayments(1237, [debit], '1237')).toMatchObject({ toPay: 1237, rounding: 0, errors: [] })
    // No puede alejarse del total en $100 o más.
    expect(planPayments(1237, [debit], '1400').errors[0]).toMatch(/no puede diferir/)
    expect(planPayments(1237, [debit], 'abc').errors[0]).toMatch(/no es válido/)
  })
})

describe('importe manual y líneas libres (§20, reglas puras)', () => {
  const queso = QUESO as unknown as CartProduct
  const yogur = YOGUR as unknown as CartProduct

  it('lee la etiqueta de la balanza: 20 + PLU + gramos + verificador', () => {
    expect(parseScaleLabel('2000005002458')).toEqual({ code: '2000005002458', plu: '00005', weightKg: 0.245 })
    expect(parseScaleLabel('2000005002457')).toBeNull() // verificador mal
    expect(parseScaleLabel('7790000000017')).toBeNull() // otro prefijo
    expect(parseScaleLabel('200000500245')).toBeNull() // largo
  })

  it('líneas manuales y libres: importe fijo, sin descuento, cada una aparte', () => {
    let lines = cartReducer([], { type: 'addManual', product: queso, quantity: 0.245, total: 2327.5, barcode: '2000005002458' })
    lines = cartReducer(lines, { type: 'addManual', product: queso, quantity: 0.3, total: 2700, barcode: null })
    lines = cartReducer(lines, { type: 'addFree', description: '  Pan casero ', vatRate: 10.5, quantity: 2, total: 1500 })
    lines = cartReducer(lines, { type: 'add', product: yogur, quantity: 6 })
    expect(lines.map((l) => l.kind)).toEqual(['product', 'free', 'manual', 'manual'])
    // set/discount no tocan las líneas con importe fijo.
    const manualKey = lines[2]!.key
    expect(cartReducer(lines, { type: 'set', key: manualKey, quantity: 5 })[2]).toEqual(lines[2])
    const cart = priceCart(lines, DEFAULT_DISCOUNT_RULE)
    expect(cart.lines[1]).toMatchObject({ listTotal: 1500, discountAmount: 0, total: 1500 })
    expect(cart.total).toBe(Math.round((2350.28 + 1500 + 2700 + 2327.5) * 100) / 100)
    expect(cart.lines.map(toSaleItem)).toEqual([
      { product_id: YOGUR.id, quantity: 6, discount_percent: 5 },
      { product_id: null, description: 'Pan casero', vat_rate: 10.5, quantity: 2, discount_percent: 0, manual_line_total: 1500 },
      { product_id: QUESO.id, quantity: 0.3, discount_percent: 0, manual_line_total: 2700 },
      { product_id: QUESO.id, quantity: 0.245, discount_percent: 0, manual_line_total: 2327.5 },
    ])
    expect(cartReducer(lines, { type: 'remove', key: manualKey })).toHaveLength(3)
  })

  it('un producto no puede ir a precio de lista y con importe manual a la vez', () => {
    const withList = cartReducer([], { type: 'add', product: queso, quantity: 1 })
    expect(mixError(withList, QUESO.id, 'manual')).toMatch(/precio de Zahuy/)
    expect(mixError(withList, QUESO.id, 'product')).toBeNull()
    const withManual = cartReducer([], { type: 'addManual', product: queso, quantity: 1, total: 9000, barcode: null })
    expect(mixError(withManual, QUESO.id, 'product')).toMatch(/importe de etiqueta/)
    expect(mixError(withManual, YOGUR.id, 'product')).toBeNull()
  })

  it('importe escrito y aviso de diferencia mayor al 20 %', () => {
    expect(parseAmount('2327,50')).toEqual({ value: 2327.5, error: null })
    expect(parseAmount('').error).toMatch(/Escribí el importe/)
    expect(parseAmount('0').error).toMatch(/mayor que cero/)
    expect(parseAmount('10,123').error).toMatch(/2 decimales/)
    expect(manualDifference(2327.5, 2205).warn).toBe(false)
    expect(manualDifference(24500, 2205).warn).toBe(true)
    expect(manualDifference(1000, 2205).warn).toBe(true)
  })
})

describe('pantalla de caja', () => {
  it('sin las tablas de ventas en la base, avisa que todavía no está habilitada', async () => {
    const fake = createFakeSupabase(fakeSession())
    fake.setTable('v_cash_session_summary', null, { code: 'PGRST205', message: 'not found' })
    renderApp('/caja', fake.client)
    expect(await screen.findByText('La caja todavía no está habilitada')).toBeInTheDocument()
  })

  it('abre una caja con el efectivo inicial', async () => {
    const { fake, user } = setup({ sessions: [] })
    fake.setRpcResult('open_cash_session', { id: 'ses-9' })
    await user.type(await screen.findByLabelText(/^Efectivo inicial/), '5000')
    await user.click(screen.getByRole('button', { name: 'Abrir caja' }))
    await waitFor(() => expect(fake.rpc).toHaveBeenCalledOnce())
    const [name, params] = fake.rpc.mock.calls[0] as [string, Record<string, unknown>]
    expect(name).toBe('open_cash_session')
    expect(params).toMatchObject({ p_cash_register_id: 'reg-1', p_opening_amount: 5000 })
  })

  it('escanear suma al carrito; efectivo con redondeo, vuelto y ticket interno', async () => {
    const { fake, user } = setup()
    fake.setRpcResult('register_sale', { id: 'sale-1', sale_number: 15, total_amount: 1236.99, created_at: '2026-11-15T15:00:00Z' })
    fake.setTable('sales_settings', [
      {
        id: 'sales-1',
        rounding_multiple: 100,
        quantity_discount_step: 6,
        quantity_discount_percent: 5,
        quantity_discount_max_percent: 30,
        store_name: 'Almacén de prueba',
        store_address: 'Calle Falsa 123',
        store_tax_id: '20123456786',
      },
    ])
    await enterSale(user)

    await user.type(scanField(), '7790000000017{Enter}')
    await user.type(scanField(), '2*7790000000017{Enter}')
    const cart = await screen.findByRole('table', { name: 'Productos del carrito' })
    expect(within(cart).getByLabelText(/^Cantidad de Yogur frutilla/)).toHaveValue('3')
    expect(screen.getByLabelText('Total')).toHaveTextContent('1.236,99')

    // Enter con el campo vacío abre el cobro (todo en efectivo por defecto).
    await user.type(scanField(), '{Enter}')
    const dialog = await screen.findByRole('dialog', { name: 'Cobrar' })
    expect(within(dialog).getByText('A cobrar')).toBeInTheDocument()
    await user.type(within(dialog).getByLabelText('Recibido'), '2000')
    expect(within(dialog).getByRole('status')).toHaveTextContent(/Vuelto: \$\s800,00/)
    await user.click(within(dialog).getByRole('button', { name: 'Confirmar venta' }))

    await waitFor(() => expect(fake.rpc).toHaveBeenCalledOnce())
    const [name, params] = fake.rpc.mock.calls[0] as [string, Record<string, unknown>]
    expect(name).toBe('register_sale')
    expect(params).toMatchObject({
      p_cash_session_id: 'ses-1',
      p_items: [{ product_id: YOGUR.id, quantity: 3, discount_percent: 0 }],
      p_payments: [{ payment_method_id: 'pm-cash', amount: 1200, tendered_amount: 2000, reference: null }],
    })
    const ticket = await screen.findByRole('dialog', { name: 'Venta n.º 15 registrada' })
    expect(within(ticket).getByText('NO VÁLIDO COMO FACTURA')).toBeInTheDocument()
    // Encabezado con los datos del comercio cargados en Configuración (§18).
    expect(within(ticket).getByRole('img', { name: 'Almacén de prueba' })).toBeInTheDocument()
    expect(ticket).toHaveTextContent('Calle Falsa 123')
    expect(ticket).toHaveTextContent('CUIT 20-12345678-6')
    // El redondeo no se imprime: el total del ticket es lo cobrado (1.236,99 → 1.200).
    const printed = ticket.querySelector('[data-print="ticket"]') as HTMLElement
    expect(printed).not.toHaveTextContent(/Redondeo/)
    expect(within(printed).getByRole('rowheader', { name: 'Total' }).closest('tr')).toHaveTextContent(/1\.200,00/)

    // Papel del ticket: térmica de 80 mm por defecto; el cambio se recuerda en el equipo.
    const body = ticket.querySelector('[data-print="ticket"]')
    expect(body).toHaveAttribute('data-paper', '80mm')
    await user.selectOptions(within(ticket).getByLabelText('Papel'), 'Térmica 58 mm')
    expect(body).toHaveAttribute('data-paper', '58mm')
    expect(window.localStorage.getItem('zahuy.ticket.papel')).toBe('58mm')

    await user.click(within(ticket).getByRole('button', { name: 'Nueva venta' }))
    expect(await screen.findByText('El carrito está vacío.')).toBeInTheDocument()
  })

  it('«Guardar sin ticket» sin vuelto: registra la venta igual y vuelve al carrito vacío, sin ticket', async () => {
    const { fake, user } = setup()
    fake.setRpcResult('register_sale', { id: 'sale-2', sale_number: 16, total_amount: 400, created_at: '2026-11-15T15:00:00Z' })
    await enterSale(user)
    await user.type(scanField(), '7790000000017{Enter}')
    await screen.findByRole('table', { name: 'Productos del carrito' })
    await user.type(scanField(), '{Enter}')
    const dialog = await screen.findByRole('dialog', { name: 'Cobrar' })
    await user.click(within(dialog).getByRole('button', { name: 'Guardar sin ticket' }))

    // La venta se registra igual (descuenta stock); la base recibe lo mismo que con ticket.
    await waitFor(() => expect(fake.rpc).toHaveBeenCalledOnce())
    const [name, params] = fake.rpc.mock.calls[0] as [string, Record<string, unknown>]
    expect(name).toBe('register_sale')
    expect(params).toMatchObject({ p_cash_session_id: 'ses-1', p_items: [{ product_id: YOGUR.id, quantity: 1 }] })

    // No aparece el ticket y el carrito queda listo para la próxima venta.
    expect(await screen.findByText('El carrito está vacío.')).toBeInTheDocument()
    expect(screen.queryByText('NO VÁLIDO COMO FACTURA')).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: /registrada/ })).not.toBeInTheDocument()
    expect(await screen.findByText(/Venta n\.º 16 guardada sin ticket/)).toBeInTheDocument()
  })

  it('«Guardar sin ticket» con vuelto: muestra solo el vuelto, sin ticket', async () => {
    const { fake, user } = setup()
    fake.setRpcResult('register_sale', { id: 'sale-3', sale_number: 17, total_amount: 1236.99, created_at: '2026-11-15T15:00:00Z' })
    await enterSale(user)
    await user.type(scanField(), '7790000000017{Enter}')
    await user.type(scanField(), '2*7790000000017{Enter}')
    await screen.findByRole('table', { name: 'Productos del carrito' })
    await user.type(scanField(), '{Enter}')
    const dialog = await screen.findByRole('dialog', { name: 'Cobrar' })
    await user.type(within(dialog).getByLabelText('Recibido'), '2000')
    await user.click(within(dialog).getByRole('button', { name: 'Guardar sin ticket' }))

    await waitFor(() => expect(fake.rpc).toHaveBeenCalledOnce())
    const notice = await screen.findByRole('dialog', { name: 'Venta n.º 17 guardada sin ticket' })
    expect(notice).toHaveTextContent(/Vuelto: \$\s800,00/)
    expect(notice).toHaveTextContent('el stock ya se descontó')
    expect(screen.queryByText('NO VÁLIDO COMO FACTURA')).not.toBeInTheDocument()
    await user.click(within(notice).getByRole('button', { name: 'Nueva venta' }))
    expect(await screen.findByText('El carrito está vacío.')).toBeInTheDocument()
  })

  it('6 unidades: sugiere 5 %, el cajero lo cambia y la base recibe lo que se ve', async () => {
    const { fake, user } = setup()
    fake.setRpcResult('register_sale', { id: 'sale-9', sale_number: 20, total_amount: 2226.58, created_at: '2026-11-15T15:00:00Z' })
    await enterSale(user)
    await user.type(scanField(), '6*7790000000017{Enter}')
    const cart = await screen.findByRole('table', { name: 'Productos del carrito' })
    // Después de cada Enter el foco vuelve al buscador en el próximo cuadro: se espera antes de seguir.
    const focusBack = () => waitFor(() => expect(scanField()).toHaveFocus())
    await focusBack()
    const discount = within(cart).getByLabelText('Descuento de Yogur frutilla (%)')
    expect(discount).toHaveValue('5')
    expect(within(cart).getByText('Sugerido')).toBeInTheDocument()
    expect(screen.getByLabelText('Total')).toHaveTextContent('2.350,28')
    expect(screen.getByLabelText('Total')).toHaveTextContent(/Descuentos: −\$\s123,70/)

    // Fuera del tope: avisa y queda el anterior.
    await user.clear(discount)
    await user.type(discount, '40{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent('entre 0 y 30 %')
    await focusBack()
    expect(discount).toHaveValue('5')

    // Lo sube a 10 %: 2473,98 − 247,40 = 2226,58.
    await user.clear(discount)
    await user.type(discount, '10{Enter}')
    await focusBack()
    expect(screen.getByLabelText('Total')).toHaveTextContent('2.226,58')
    const reset = within(cart).getByRole('button', { name: 'Sugerido: 5 %' })
    expect(reset).toBeInTheDocument()

    await user.type(scanField(), '{Enter}')
    const dialog = await screen.findByRole('dialog', { name: 'Cobrar' })
    await user.click(within(dialog).getByRole('button', { name: 'Confirmar venta' }))
    await waitFor(() => expect(fake.rpc).toHaveBeenCalledOnce())
    const [, params] = fake.rpc.mock.calls[0] as [string, Record<string, unknown>]
    expect(params).toMatchObject({
      p_items: [{ product_id: YOGUR.id, quantity: 6, discount_percent: 10 }],
      p_payments: [{ payment_method_id: 'pm-cash', amount: 2200 }],
    })
    const ticket = await screen.findByRole('dialog', { name: 'Venta n.º 20 registrada' })
    expect(within(ticket).getByText(/Desc\. 10 %/)).toBeInTheDocument()
  })

  it('el cajero cambia el precio de un producto cargado: cantidad × precio, sin descuento (P-88)', async () => {
    const { fake, user } = setup()
    fake.setRpcResult('register_sale', { id: 'sale-9', sale_number: 21, total_amount: 1000, created_at: '2026-11-15T15:00:00Z' })
    await enterSale(user)
    await user.type(scanField(), '6*7790000000017{Enter}')
    const cart = await screen.findByRole('table', { name: 'Productos del carrito' })
    const focusBack = () => waitFor(() => expect(scanField()).toHaveFocus())
    await focusBack()
    const price = within(cart).getByLabelText('Precio de Yogur frutilla')
    expect(price).toHaveValue('412,33')

    // Precio inválido: avisa y queda el de Zahuy.
    await user.clear(price)
    await user.type(price, '0{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent('mayor que cero')
    await focusBack()
    expect(price).toHaveValue('412,33')

    await user.clear(price)
    await user.type(price, '250{Enter}')
    await focusBack()
    expect(within(cart).getByText('Precio cambiado')).toBeInTheDocument()
    // 6 × 250 = 1500 y sin descuento por cantidad.
    expect(screen.getByLabelText('Total')).toHaveTextContent('1.500,00')
    expect(within(cart).queryByLabelText('Descuento de Yogur frutilla (%)')).not.toBeInTheDocument()

    // Volver al de Zahuy y cambiarlo otra vez.
    await user.click(within(cart).getByRole('button', { name: /^De Zahuy/ }))
    expect(screen.getByLabelText('Total')).toHaveTextContent('2.350,28')
    await user.clear(price)
    await user.type(price, '166,67{Enter}')
    await focusBack()
    // 6 × 166,67 = 1000,02.
    expect(screen.getByLabelText('Total')).toHaveTextContent('1.000,02')

    await user.type(scanField(), '{Enter}')
    const dialog = await screen.findByRole('dialog', { name: 'Cobrar' })
    await user.click(within(dialog).getByRole('button', { name: 'Confirmar venta' }))
    await waitFor(() => expect(fake.rpc).toHaveBeenCalledOnce())
    const [, params] = fake.rpc.mock.calls[0] as [string, Record<string, unknown>]
    expect(params).toMatchObject({
      p_items: [{ product_id: YOGUR.id, quantity: 6, discount_percent: 0, manual_line_total: 1000.02 }],
    })
  })

  it('todo con débito: redondea igual (412,33 → 400)', async () => {
    const { fake, user } = setup()
    fake.setRpcResult('register_sale', { id: 'sale-2', sale_number: 16, total_amount: 412.33, created_at: '2026-11-15T15:00:00Z' })
    await enterSale(user)
    await user.type(scanField(), '7790000000017{Enter}')
    await user.click(screen.getByRole('button', { name: 'Cobrar (F12)' }))
    const dialog = await screen.findByRole('dialog', { name: 'Cobrar' })
    await user.click(await within(dialog).findByRole('button', { name: 'Todo con Débito' }))
    expect(within(dialog).getByLabelText('A cobrar')).toHaveValue('400')
    await user.click(within(dialog).getByRole('button', { name: 'Confirmar venta' }))
    await waitFor(() => expect(fake.rpc).toHaveBeenCalledOnce())
    expect((fake.rpc.mock.calls[0] as [string, Record<string, unknown>])[1]).toMatchObject({
      p_payments: [{ payment_method_id: 'pm-debit', amount: 400, tendered_amount: null }],
    })
  })

  it('el cajero puede cambiar el monto a cobrar (por ejemplo, al exacto)', async () => {
    const { fake, user } = setup()
    fake.setRpcResult('register_sale', { id: 'sale-3', sale_number: 17, total_amount: 412.33, created_at: '2026-11-15T15:00:00Z' })
    await enterSale(user)
    await user.type(scanField(), '7790000000017{Enter}')
    await user.click(screen.getByRole('button', { name: 'Cobrar (F12)' }))
    const dialog = await screen.findByRole('dialog', { name: 'Cobrar' })
    await user.click(await within(dialog).findByRole('button', { name: 'Todo con Débito' }))
    const charged = within(dialog).getByLabelText('A cobrar')
    await user.clear(charged)
    await user.type(charged, '412,33')
    await user.click(within(dialog).getByRole('button', { name: 'Confirmar venta' }))
    await waitFor(() => expect(fake.rpc).toHaveBeenCalledOnce())
    expect((fake.rpc.mock.calls[0] as [string, Record<string, unknown>])[1]).toMatchObject({
      p_payments: [{ payment_method_id: 'pm-debit', amount: 412.33 }],
    })
  })

  it('sin stock: muestra el error y el carrito queda como estaba', async () => {
    const { fake, user } = setup()
    fake.setRpcResult('register_sale', null, { code: 'P0001', message: 'INSUFFICIENT_STOCK' })
    await enterSale(user)
    await user.type(scanField(), '7790000000017{Enter}')
    await user.type(scanField(), '{Enter}')
    const dialog = await screen.findByRole('dialog', { name: 'Cobrar' })
    await user.click(within(dialog).getByRole('button', { name: 'Confirmar venta' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('No hay stock suficiente')
    await user.click(within(dialog).getByRole('button', { name: 'Volver al carrito' }))
    expect(screen.getByRole('table', { name: 'Productos del carrito' })).toBeInTheDocument()
  })

  it('buscar por nombre: las flechas marcan un resultado y Enter lo agrega', async () => {
    const { user } = setup()
    await enterSale(user)
    await user.type(scanField(), 'yo')
    const list = await screen.findByRole('list', { name: 'Productos encontrados' })
    const names = await waitFor(() => {
      const buttons = within(list).getAllByRole('button')
      expect(buttons.length).toBeGreaterThan(1)
      return buttons.map((b) => b.firstElementChild?.textContent ?? '')
    })
    // Sin marcar, varios resultados: Enter no agrega nada.
    await user.keyboard('{Enter}')
    expect(screen.getByText('El carrito está vacío.')).toBeInTheDocument()
    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{ArrowUp}{ArrowDown}')
    expect(within(list).getAllByRole('button')[1]).toHaveAttribute('aria-current', 'true')
    await user.keyboard('{Enter}')
    const cart = await screen.findByRole('table', { name: 'Productos del carrito' })
    expect(cart).toHaveTextContent(names[1]!)
  })

  it('código desconocido: avisa y no agrega nada', async () => {
    const { user } = setup()
    await enterSale(user)
    await user.type(scanField(), '7799999999999{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent('No hay ningún producto activo con el código 7799999999999')
    expect(screen.getByText('El carrito está vacío.')).toBeInTheDocument()
  })
})

describe('caja: balanza y productos sin cargar (§20)', () => {
  it('sin la migración en la base: botones deshabilitados y la etiqueta no se cobra', async () => {
    const { fake, user } = setup()
    fake.setTable('sale_items', null, { code: '42703', message: 'column sale_items.price_source does not exist' })
    await enterSale(user)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Producto de balanza' })).toBeDisabled())
    expect(screen.getByRole('button', { name: 'Producto sin cargar' })).toBeDisabled()
    await user.type(scanField(), '2000005002458{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent('todavía no están habilitadas')
    expect(screen.getByText('El carrito está vacío.')).toBeInTheDocument()
  })

  it('etiqueta de balanza: elige el producto, escribe el importe y la base lo recibe', async () => {
    const { fake, user } = setup()
    fake.setRpcResult('register_sale', { id: 'sale-5', sale_number: 30, total_amount: 3827.5, created_at: '2026-11-17T15:00:00Z' })
    await enterSale(user)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Producto de balanza' })).toBeEnabled())

    await user.type(scanField(), '2000005002458{Enter}')
    const dialog = await screen.findByRole('dialog', { name: 'Producto de balanza' })
    expect(dialog).toHaveTextContent('0,245')
    // Sin elegir producto no agrega.
    await user.click(within(dialog).getByRole('button', { name: 'Agregar al carrito' }))
    expect(within(dialog).getByText('Elegí qué producto es.')).toBeInTheDocument()
    await user.click(await within(dialog).findByRole('button', { name: /Queso cremoso/ }))
    // El importe sale solo: 0,245 kg × 9000 = 2205.
    expect(within(dialog).getByLabelText(/^Importe de la etiqueta/)).toHaveValue('2205')
    expect(within(dialog).getByLabelText(/^Importe de la etiqueta/)).toHaveFocus()
    // 24.500 difiere más de 20 %: avisa pero deja seguir.
    await user.clear(within(dialog).getByLabelText(/^Importe de la etiqueta/))
    await user.type(within(dialog).getByLabelText(/^Importe de la etiqueta/), '24500')
    expect(dialog).toHaveTextContent('2.205,00')
    expect(dialog).toHaveTextContent(/difiere 1.011 %.*Se puede cobrar igual/)
    await user.clear(within(dialog).getByLabelText(/^Importe de la etiqueta/))
    await user.type(within(dialog).getByLabelText(/^Importe de la etiqueta/), '2327,50')
    await user.click(within(dialog).getByRole('button', { name: 'Agregar al carrito' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    const cart = screen.getByRole('table', { name: 'Productos del carrito' })
    expect(within(cart).getByText(/Importe de etiqueta/)).toBeInTheDocument()

    // La misma etiqueta otra vez: avisa que se repite.
    await user.type(scanField(), '2000005002458{Enter}')
    const again = await screen.findByRole('dialog', { name: 'Producto de balanza' })
    expect(within(again).getByRole('alert')).toHaveTextContent('ya está en el carrito')
    await user.click(within(again).getByRole('button', { name: 'Cancelar' }))

    // Línea libre.
    await user.click(screen.getByRole('button', { name: 'Producto sin cargar' }))
    const free = await screen.findByRole('dialog', { name: 'Producto sin cargar' })
    await user.click(within(free).getByRole('button', { name: 'Agregar al carrito' }))
    expect(free).toHaveTextContent(/descripción/i)
    await user.type(within(free).getByLabelText(/^Descripción/), 'Pan casero')
    await user.selectOptions(within(free).getByLabelText(/^IVA/), '10.5')
    // Precio de una unidad: 3 × 500 = 1500 (P-88).
    await user.clear(within(free).getByLabelText(/^Cantidad/))
    await user.type(within(free).getByLabelText(/^Cantidad/), '3')
    await user.type(within(free).getByLabelText(/^Precio por unidad/), '500')
    expect(free).toHaveTextContent('Total: $ 1.500,00 (3 × $ 500,00)')
    await user.click(within(free).getByRole('button', { name: 'Agregar al carrito' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByLabelText('Total')).toHaveTextContent('3.827,50')

    await user.click(screen.getByRole('button', { name: 'Cobrar (F12)' }))
    const pay = await screen.findByRole('dialog', { name: 'Cobrar' })
    await user.click(within(pay).getByRole('button', { name: 'Confirmar venta' }))
    await waitFor(() => expect(fake.rpc).toHaveBeenCalledOnce())
    const [, params] = fake.rpc.mock.calls[0] as [string, Record<string, unknown>]
    expect(params).toMatchObject({
      p_items: [
        { product_id: null, description: 'Pan casero', vat_rate: 10.5, quantity: 3, discount_percent: 0, manual_line_total: 1500 },
        { product_id: QUESO.id, quantity: 0.245, discount_percent: 0, manual_line_total: 2327.5 },
      ],
    })
    expect(await screen.findByRole('dialog', { name: 'Venta n.º 30 registrada' })).toHaveTextContent('Pan casero')
  })

  it('balanza a mano: peso escrito; no mezcla con el mismo producto a precio de lista', async () => {
    const { user } = setup()
    await enterSale(user)
    await user.type(scanField(), '0,5*queso')
    await user.click(await screen.findByRole('button', { name: /Queso cremoso/ }))
    await screen.findByRole('table', { name: 'Productos del carrito' })

    await user.click(screen.getByRole('button', { name: 'Producto de balanza' }))
    const dialog = await screen.findByRole('dialog', { name: 'Producto de balanza' })
    await user.type(within(dialog).getByLabelText(/^Peso \(kg\)/), '0,3')
    await user.click(await within(dialog).findByRole('button', { name: /Queso cremoso/ }))
    await user.type(within(dialog).getByLabelText(/^Importe de la etiqueta/), '2700')
    await user.click(within(dialog).getByRole('button', { name: 'Agregar al carrito' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('ya está en el carrito con el precio de Zahuy')
    expect(screen.queryByText(/Importe de etiqueta/)).not.toBeInTheDocument()
  })
})

describe('papel del ticket', () => {
  it('un valor guardado inválido vuelve al de por defecto', () => {
    window.localStorage.setItem('zahuy.ticket.papel', 'a3')
    expect(readTicketPaper()).toBe('80mm')
    window.localStorage.setItem('zahuy.ticket.papel', 'comun')
    expect(readTicketPaper()).toBe('comun')
  })

  it('las térmicas imprimen sin margen; la hoja común con margen', () => {
    expect(pageRule('58mm')).toBe('@page { margin: 0; }')
    expect(pageRule('comun')).toContain('12mm')
  })
})

describe('caja: el PLU de la etiqueta reconoce el producto (§21)', () => {
  const JAMON = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', sku: '000009', name: 'Jamón cocido', sale_unit: 'kg', sale_price_with_vat: 12000, is_active: true, scale_plu: '00007', barcode: null }

  function setupPlu(withPlu = true) {
    const result = setup()
    // El queso tiene el PLU 00005 (el de la etiqueta 2000005002458); el jamón, el 00007.
    result.fake.setTable('products', [{ ...YOGUR }, { ...QUESO, scale_plu: withPlu ? '00005' : null }, { ...JAMON }])
    return result
  }

  it('al escanear la etiqueta, el producto con ese PLU ya viene elegido', async () => {
    const { user } = setupPlu()
    await enterSale(user)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Producto de balanza' })).toBeEnabled())
    await user.type(scanField(), '2000005002458{Enter}')
    const dialog = await screen.findByRole('dialog', { name: 'Producto de balanza' })
    const note = await within(dialog).findByRole('status')
    expect(note).toHaveTextContent('Producto reconocido por el PLU 00005: Queso cremoso')
    await waitFor(() => expect(within(dialog).getByLabelText(/^Importe de la etiqueta/)).toHaveFocus())
    expect(within(dialog).getByRole('button', { name: /Queso cremoso/ })).toHaveAttribute('aria-pressed', 'true')
    // El importe ya viene calculado: se agrega con Enter.
    expect(within(dialog).getByLabelText(/^Importe de la etiqueta/)).toHaveValue('2205')
    await user.type(within(dialog).getByLabelText(/^Importe de la etiqueta/), '{Enter}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await user.type(scanField(), '2000005002458{Enter}')
    const again = await screen.findByRole('dialog', { name: 'Producto de balanza' })
    await user.clear(within(again).getByLabelText(/^Importe de la etiqueta/))
    await user.type(within(again).getByLabelText(/^Importe de la etiqueta/), '2327,50')
    await user.click(within(again).getByRole('button', { name: 'Agregar al carrito' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByLabelText('Total')).toHaveTextContent('4.532,50')
    const cart = screen.getByRole('table', { name: 'Productos del carrito' })
    expect(within(cart).getAllByText(/Queso cremoso/)).toHaveLength(2)
    expect(within(cart).getAllByText(/Importe de etiqueta/)).toHaveLength(2)
  })

  it('el cajero puede cambiarlo si no es', async () => {
    const { user } = setupPlu()
    await enterSale(user)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Producto de balanza' })).toBeEnabled())
    await user.type(scanField(), '2000005002458{Enter}')
    const dialog = await screen.findByRole('dialog', { name: 'Producto de balanza' })
    await within(dialog).findByRole('status')
    await user.click(within(dialog).getByRole('button', { name: /Jamón cocido/ }))
    expect(within(dialog).queryByRole('status')).not.toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: /Jamón cocido/ })).toHaveAttribute('aria-pressed', 'true')
    expect(within(dialog).getByRole('button', { name: /Queso cremoso/ })).toHaveAttribute('aria-pressed', 'false')
  })

  it('si ningún producto tiene ese PLU, se elige a mano como antes', async () => {
    const { user } = setupPlu(false)
    await enterSale(user)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Producto de balanza' })).toBeEnabled())
    await user.type(scanField(), '2000005002458{Enter}')
    const dialog = await screen.findByRole('dialog', { name: 'Producto de balanza' })
    expect(await within(dialog).findByRole('button', { name: /Queso cremoso/ })).toHaveAttribute('aria-pressed', 'false')
    expect(within(dialog).queryByRole('status')).not.toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Agregar al carrito' }))
    expect(within(dialog).getByText('Elegí qué producto es.')).toBeInTheDocument()
  })

  it('etiqueta con PLU 00000 (la balanza no lo cargó): pide elegir y calcula el importe', async () => {
    const { user } = setupPlu()
    await enterSale(user)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Producto de balanza' })).toBeEnabled())
    // Etiqueta real de la Kretz: 2 00000 00220 0 → 0,220 kg sin PLU.
    await user.type(scanField(), '2000000002200{Enter}')
    const dialog = await screen.findByRole('dialog', { name: 'Producto de balanza' })
    expect(dialog).toHaveTextContent('no trae el número de PLU')
    expect(dialog).not.toHaveTextContent('PLU 00000')
    await user.click(await within(dialog).findByRole('button', { name: /Jamón cocido/ }))
    // 0,220 × 12000 = 2640.
    expect(within(dialog).getByLabelText(/^Importe de la etiqueta/)).toHaveValue('2640')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByLabelText('Total')).toHaveTextContent('2.640,00')
  })

  it('con el peso escrito a mano no hay PLU: no se reconoce nada', async () => {
    const { user } = setupPlu()
    await enterSale(user)
    await waitFor(() => expect(screen.getByRole('button', { name: 
'Producto de balanza' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Producto de balanza' }))
    const dialog = await screen.findByRole('dialog', { name: 'Producto de balanza' })
    await within(dialog).findByRole('button', { name: /Queso cremoso/ })
    expect(within(dialog).queryByRole('status')).not.toBeInTheDocument()
  })
})

describe('caja: venta sin stock cargado (§24, P-80)', () => {
  const yogur = YOGUR as CartProduct
  const queso = QUESO as CartProduct

  it('toSaleItems pide vender sin stock en los productos (no en las líneas libres); cartQuantity suma lista y balanza', () => {
    let lines = cartReducer([], { type: 'add', product: yogur, quantity: 2 })
    lines = cartReducer(lines, { type: 'addManual', product: queso, quantity: 0.25, total: 2250, barcode: null })
    lines = cartReducer(lines, { type: 'addManual', product: queso, quantity: 0.5, total: 4500, barcode: null })
    lines = cartReducer(lines, { type: 'addFree', description: 'Bolsa', vatRate: 21, quantity: 1, total: 100 })
    const priced = priceCart(lines, DEFAULT_DISCOUNT_RULE).lines
    expect(toSaleItems(priced, true).map((i) => 'allow_without_stock' in i && i.allow_without_stock)).toEqual([false, true, true, true])
    expect(toSaleItems(priced, false).some((i) => 'allow_without_stock' in i)).toBe(false)
    expect(cartQuantity(lines, QUESO.id)).toBe(0.75)
    expect(cartQuantity(lines, YOGUR.id)).toBe(2)
  })

  it('avisa sin bloquear y la base recibe allow_without_stock', async () => {
    const { fake, user } = setup()
    // Un lote vigente con 1 u. y uno vencido con 5 (no cuenta).
    fake.setTable('v_batch_status', [
      { product_id: YOGUR.id, quantity_available: 1, expiry_status: 'expires_upcoming' },
      { product_id: YOGUR.id, quantity_available: 5, expiry_status: 'expired', expires_on: '2026-02-08' },
    ])
    fake.setRpcResult('register_sale', { id: 'sale-ns', sale_number: 40, total_amount: 1236.99, created_at: '2026-11-30T15:00:00Z' })
    await enterSale(user)

    await user.type(scanField(), '3*7790000000017{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Yogur frutilla: tiene 5 cargado con vencimiento pasado (08/02/2026) y lo vencido no se vende (hay 1). Revisá la fecha del lote en la ficha del producto. Se vende igual y queda anotado para el encargado.',
    )
    const cart = screen.getByRole('table', { name: 'Productos del carrito' })
    expect(within(cart).getByText(/Sin stock cargado/)).toHaveTextContent('Sin stock cargado (hay 1)')

    await user.type(scanField(), '{Enter}')
    const dialog = await screen.findByRole('dialog', { name: 'Cobrar' })
    await user.click(within(dialog).getByRole('button', { name: 'Confirmar venta' }))
    await waitFor(() => expect(fake.rpc).toHaveBeenCalledOnce())
    expect(fake.rpc.mock.calls[0]![1]).toMatchObject({
      p_items: [{ product_id: YOGUR.id, quantity: 3, allow_without_stock: true }],
    })
  })

  it('sin ningún lote dice "sin stock cargado"', async () => {
    const { fake, user } = setup()
    fake.setTable('v_batch_status', [])
    await enterSale(user)
    await user.type(scanField(), '7790000000017{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Yogur frutilla: sin stock cargado. Se vende igual y queda anotado para el encargado.',
    )
  })

  it('con stock suficiente no avisa', async () => {
    const { fake, user } = setup()
    fake.setTable('v_batch_status', [{ product_id: YOGUR.id, quantity_available: 10, expiry_status: 'no_expiry' }])
    await enterSale(user)
    await user.type(scanField(), '7790000000017{Enter}')
    await screen.findByRole('table', { name: 'Productos del carrito' })
    await waitFor(() => expect(fake.from).toHaveBeenCalledWith('v_batch_status'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText(/Sin stock cargado/)).not.toBeInTheDocument()
  })

  it('sin la migración: avisa que no se va a poder cobrar y no manda el campo', async () => {
    const { fake, user } = setup()
    fake.setTable('sale_items', null, { code: '42703', message: 'column sale_items.unstocked_quantity does not exist' })
    fake.setTable('v_batch_status', [])
    fake.setRpcResult('register_sale', null, { code: 'P0001', message: 'INSUFFICIENT_STOCK' })
    await enterSale(user)
    await user.type(scanField(), '7790000000017{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Yogur frutilla: no hay stock cargado suficiente. La venta no se va a poder cobrar.',
    )
    await user.type(scanField(), '{Enter}')
    const dialog = await screen.findByRole('dialog', { name: 'Cobrar' })
    await user.click(within(dialog).getByRole('button', { name: 'Confirmar venta' }))
    await waitFor(() => expect(fake.rpc).toHaveBeenCalledOnce())
    expect((fake.rpc.mock.calls[0]![1] as { p_items: object[] }).p_items[0]).not.toHaveProperty('allow_without_stock')
  })
})

describe('caja: factura ARCA al cobrar (§22)', () => {
  const INVOICE_DOC = {
    id: 'doc-f',
    sale_id: 'sale-f',
    kind: 'invoice',
    cbte_tipo: 1,
    pto_vta: 11,
    cbte_nro: 7,
    environment: 'produccion',
    status: 'authorized',
    authorization_kind: 'CAE',
    cae: '86461234567890',
    cae_expires_on: '2026-12-11',
    imp_total: 412.33,
    imp_neto: 340.77,
    imp_iva: 71.56,
    iva_breakdown: [{ id: 5, rate: 21, base: 340.77, amount: 71.56 }],
    receiver_doc_type: 80,
    receiver_doc_number: '20000000001',
    receiver_vat_condition_id: 1,
    authorized_at: '2026-12-01T15:00:00Z',
    created_at: '2026-12-01T15:00:00Z',
  }

  async function payDialog(user: ReturnType<typeof userEvent.setup>) {
    await enterSale(user)
    await user.type(scanField(), '7790000000017{Enter}')
    await screen.findByRole('table', { name: 'Productos del carrito' })
    await user.type(scanField(), '{Enter}')
    return await screen.findByRole('dialog', { name: 'Cobrar' })
  }

  it('sin facturación activada no se ofrece elegir el comprobante', async () => {
    const { user } = setup()
    const dialog = await payDialog(user)
    expect(within(dialog).queryByRole('group', { name: 'Comprobante' })).not.toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Guardar sin ticket' })).toBeInTheDocument()
  })

  it('factura A: valida el CUIT, cobra, emite sola y deja la factura para imprimir', async () => {
    const { fake, user } = setup()
    fake.setTable('fiscal_settings', [{ id: 'fs-1', environment: 'produccion', pto_vta: 11 }])
    fake.setTable('fiscal_documents', [])
    fake.setRpcResult('register_sale', { id: 'sale-f', sale_number: 50, total_amount: 412.33, created_at: '2026-12-01T15:00:00Z' })
    fake.functions.invoke.mockImplementationOnce(async () => {
      fake.setTable('fiscal_documents', [INVOICE_DOC])
      return { data: { ok: true, status: 'authorized', inProgress: false, document: INVOICE_DOC }, error: null }
    })
    const dialog = await payDialog(user)

    // Por defecto, ticket interno (P-64: se factura a pedido del cliente).
    const choice = within(dialog).getByRole('group', { name: 'Comprobante' })
    expect(within(choice).getByRole('button', { name: 'Ticket interno' })).toHaveAttribute('aria-pressed', 'true')
    await user.click(within(choice).getByRole('button', { name: 'Factura (ARCA)' }))
    expect(within(dialog).queryByRole('button', { name: 'Guardar sin ticket' })).not.toBeInTheDocument()

    await user.click(within(dialog).getByLabelText(/Identificar al cliente/))
    await user.selectOptions(within(dialog).getByLabelText(/Condición frente al IVA/), 'Responsable inscripto (Factura A)')
    await user.type(within(dialog).getByLabelText(/^Número/), '123')
    await user.click(within(dialog).getByRole('button', { name: 'Confirmar y facturar' }))
    expect(await within(dialog).findByText('El CUIT tiene 11 dígitos, sin guiones.')).toBeInTheDocument()
    expect(fake.rpc).not.toHaveBeenCalled()

    await user.clear(within(dialog).getByLabelText(/^Número/))
    await user.type(within(dialog).getByLabelText(/^Número/), '20000000001')
    await user.click(within(dialog).getByRole('button', { name: 'Confirmar y facturar' }))
    await waitFor(() => expect(fake.rpc).toHaveBeenCalledOnce())
    expect((fake.rpc.mock.calls[0] as [string])[0]).toBe('register_sale')

    const ticket = await screen.findByRole('dialog', { name: 'Venta n.º 50 registrada' })
    await waitFor(() => expect(fake.functions.invoke).toHaveBeenCalledOnce())
    const [name, options] = fake.functions.invoke.mock.calls[0] as [string, { body: Record<string, unknown> }]
    expect(name).toBe('arca-emitir')
    expect(options.body).toMatchObject({
      action: 'invoice',
      sale_id: 'sale-f',
      receiver: { docType: 80, docNumber: '20000000001', vatConditionId: 1 },
    })
    expect(options.body.idempotency_key).toEqual(expect.any(String))

    // Autorizada: se imprime la factura, no el ticket interno.
    expect(await within(ticket).findByLabelText('Comprobante fiscal')).toBeInTheDocument()
    await waitFor(() => expect(within(ticket).queryByText('NO VÁLIDO COMO FACTURA')).not.toBeInTheDocument())
    expect(fake.functions.invoke).toHaveBeenCalledOnce()
  })

  it('si ARCA falla, la venta queda cobrada con el ticket interno y se puede reintentar', async () => {
    const { fake, user } = setup()
    fake.setTable('fiscal_settings', [{ id: 'fs-1', environment: 'produccion', pto_vta: 11 }])
    fake.setTable('fiscal_documents', [])
    fake.setRpcResult('register_sale', { id: 'sale-g', sale_number: 51, total_amount: 412.33, created_at: '2026-12-01T15:00:00Z' })
    fake.setFunctionResult('arca-emitir', 503, { ok: false, code: 'TICKET_UNAVAILABLE' })
    const dialog = await payDialog(user)
    await user.click(within(dialog).getByRole('button', { name: 'Factura (ARCA)' }))
    await user.click(within(dialog).getByRole('button', { name: 'Confirmar y facturar' }))

    const ticket = await screen.findByRole('dialog', { name: 'Venta n.º 51 registrada' })
    expect(await within(ticket).findByText(/ARCA no está disponible/)).toBeInTheDocument()
    expect(within(ticket).getByText('NO VÁLIDO COMO FACTURA')).toBeInTheDocument()
    expect(within(ticket).getByRole('button', { name: 'Facturar…' })).toBeInTheDocument()
    const options = fake.functions.invoke.mock.calls[0]![1] as { body: Record<string, unknown> }
    expect(options.body.receiver).toBeUndefined()
  })
})

describe('caja: datos del comprador desde ARCA (§25)', () => {
  async function payWithInvoice(user: ReturnType<typeof userEvent.setup>) {
    await enterSale(user)
    await user.type(scanField(), '7790000000017{Enter}')
    await screen.findByRole('table', { name: 'Productos del carrito' })
    await user.type(scanField(), '{Enter}')
    const dialog = await screen.findByRole('dialog', { name: 'Cobrar' })
    await user.click(within(dialog).getByRole('button', { name: 'Factura (ARCA)' }))
    await user.click(within(dialog).getByLabelText(/Identificar al cliente/))
    return dialog
  }

  it('trae nombre, domicilio y condición sugerida; la factura los manda a arca-emitir', async () => {
    const { fake, user } = setup()
    fake.setTable('fiscal_settings', [{ id: 'fs-1', environment: 'produccion', pto_vta: 11 }])
    fake.setTable('fiscal_documents', [])
    fake.setRpcResult('register_sale', { id: 'sale-h', sale_number: 60, total_amount: 412.33, created_at: '2026-12-02T15:00:00Z' })
    fake.setFunctionResult('arca-padron', 200, {
      ok: true,
      found: true,
      name: 'Comercio Ficticio SA',
      address: 'Calle Falsa 123, Ciudad (1000)',
      keyState: 'ACTIVO',
      vat: { suggestedConditionId: 1, basis: 'iva' },
    })
    fake.setFunctionResult('arca-emitir', 503, { ok: false, code: 'TICKET_UNAVAILABLE' })
    const dialog = await payWithInvoice(user)

    // Sin nombre ni domicilio se avisa, sin bloquear (P-86).
    expect(within(dialog).getByRole('note')).toHaveTextContent(/Falta el nombre o razón social y el domicilio/)
    const traer = within(dialog).getByRole('button', { name: 'Traer datos de ARCA' })
    expect(traer).toBeDisabled()
    await user.type(within(dialog).getByLabelText(/^Número/), '20000000001')
    await user.click(traer)

    await waitFor(() => expect(within(dialog).getByLabelText(/Nombre o razón social/)).toHaveValue('Comercio Ficticio SA'))
    expect(within(dialog).getByLabelText(/^Domicilio/)).toHaveValue('Calle Falsa 123, Ciudad (1000)')
    expect(within(dialog).getByLabelText(/Condición frente al IVA/)).toHaveValue('1')
    expect(within(dialog).getByText(/Datos traídos de ARCA/)).toBeInTheDocument()
    expect(within(dialog).queryByRole('note')).not.toBeInTheDocument()
    const padron = fake.functions.invoke.mock.calls.find((c) => c[0] === 'arca-padron')!
    expect(padron[1]).toEqual({ body: { cuit: '20000000001' } })

    await user.click(within(dialog).getByRole('button', { name: 'Confirmar y facturar' }))
    await screen.findByRole('dialog', { name: 'Venta n.º 60 registrada' })
    await waitFor(() => expect(fake.functions.invoke.mock.calls.some((c) => c[0] === 'arca-emitir')).toBe(true))
    const emit = fake.functions.invoke.mock.calls.find((c) => c[0] === 'arca-emitir')![1] as { body: Record<string, unknown> }
    expect(emit.body.receiver).toEqual({
      docType: 80,
      docNumber: '20000000001',
      vatConditionId: 1,
      name: 'Comercio Ficticio SA',
      address: 'Calle Falsa 123, Ciudad (1000)',
    })
  })

  it('si ARCA no tiene el CUIT, se cargan a mano y se puede facturar igual', async () => {
    const { fake, user } = setup()
    fake.setTable('fiscal_settings', [{ id: 'fs-1', environment: 'produccion', pto_vta: 11 }])
    fake.setTable('fiscal_documents', [])
    fake.setFunctionResult('arca-padron', 404, { ok: false, found: false, code: 'PADRON_NOT_FOUND' })
    const dialog = await payWithInvoice(user)
    await user.type(within(dialog).getByLabelText(/^Número/), '20000000001')
    await user.click(within(dialog).getByRole('button', { name: 'Traer datos de ARCA' }))
    expect(await within(dialog).findByText(/ARCA no tiene datos de ese CUIT/)).toBeInTheDocument()
    await user.type(within(dialog).getByLabelText(/Nombre o razón social/), 'Cliente Manual')
    expect(within(dialog).getByRole('note')).toHaveTextContent(/Falta el domicilio/)
    expect(within(dialog).getByRole('button', { name: 'Confirmar y facturar' })).toBeEnabled()
  })
})
