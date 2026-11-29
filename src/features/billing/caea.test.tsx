import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { createFakeSupabase, fakeSession } from '../../test/fakeSupabase'
import { renderApp } from '../../test/renderApp'
import { arcaQrUrl, contingencyReasonError, fortnightLabel, type FiscalDocumentRow } from './billing-api'

/** Contingencia CAEA en las pantallas (contrato §22.6.4). */

const CONTINGENCY = { id: 'c-1', environment: 'homologacion', reason: 'ARCA no responde', started_at: '2026-11-29T13:00:00Z' }

const SETTINGS = {
  id: 'fs-1',
  environment: 'homologacion',
  pto_vta: 11,
  caea_pto_vta: 12,
  issuer_name: 'Razón social de prueba',
  issuer_tax_id: '20000000001',
  issuer_address: 'Calle Falsa 123',
  gross_income_number: '20000000001',
  activity_start_date: '2000-03-01',
}

const SALE: Record<string, unknown> = {
  id: 'sale-14',
  sale_number: 14,
  created_at: '2026-11-29T14:00:00Z',
  status: 'completed',
  total_amount: 1210,
  rounding_amount: 0,
  notes: null,
  voided_at: null,
  void_reason: null,
  cash_session: { status: 'open', cash_register: { name: 'Caja 1' } },
  seller: { full_name: 'Ana Cajera' },
  voider: null,
  sale_items: [
    { product_name: 'Leche entera', product_sku: '000002', quantity: 1, unit_price_with_vat: 1210, line_total: 1210, discount_percent: 0, discount_amount: 0, vat_rate: 21, price_source: 'list', catalog_line_total: null },
  ],
  sale_payments: [{ amount: 1210, tendered_amount: null, reference: null, payment_method: { name: 'Débito', is_cash: false, sort_order: 2 } }],
}

const CAEA_DOC = {
  id: 'doc-1',
  sale_id: 'sale-14',
  kind: 'invoice',
  cbte_tipo: 6,
  pto_vta: 12,
  cbte_nro: 1,
  environment: 'homologacion',
  authorization_kind: 'CAEA',
  status: 'authorized',
  cae: '36481234567890',
  cae_expires_on: '2026-11-30',
  imp_total: 1210,
  imp_neto: 1000,
  imp_iva: 210,
  iva_breakdown: [{ id: 5, rate: 21, base: 1000, amount: 210 }],
  receiver_doc_type: 99,
  receiver_doc_number: '0',
  receiver_vat_condition_id: 5,
  authorized_at: '2026-11-29T14:01:00Z',
  created_at: '2026-11-29T14:01:00Z',
}

function setup({
  role = 'manager' as 'manager' | 'staff',
  path = '/ventas',
  contingency = [CONTINGENCY] as Record<string, unknown>[],
  documents = [] as Record<string, unknown>[],
  reports = [] as Record<string, unknown>[],
  caea = [] as Record<string, unknown>[],
} = {}) {
  const fake = createFakeSupabase(fakeSession(), { role })
  fake.setTable('sales', [SALE])
  fake.setTable('fiscal_settings', [SETTINGS])
  fake.setTable('fiscal_contingencies', contingency)
  fake.setTable('fiscal_documents', documents)
  fake.setTable('arca_caea_reports', reports)
  fake.setTable('v_arca_caea_status', caea)
  renderApp(path, fake.client)
  return { fake, user: userEvent.setup() }
}

async function openSale(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Ver venta n.º 14' }))
  return await screen.findByRole('dialog', { name: 'Venta n.º 14' })
}

describe('contingencia CAEA: reglas puras', () => {
  it('el motivo es obligatorio y de hasta 200 caracteres, como en la base', () => {
    expect(contingencyReasonError('  ')).toMatch(/Escribí el motivo/)
    expect(contingencyReasonError('x'.repeat(201))).toMatch(/200/)
    expect(contingencyReasonError(' ARCA no responde ')).toBeNull()
  })

  it('nombra la quincena', () => {
    expect(fortnightLabel(202611, 2)).toBe('2.ª quincena de noviembre de 2026')
    expect(fortnightLabel(202612, 1)).toBe('1.ª quincena de diciembre de 2026')
  })

  it('el QR de una factura CAEA lleva tipoCodAut = A y el código CAEA', () => {
    const url = arcaQrUrl(CAEA_DOC as unknown as FiscalDocumentRow, '20000000001')!
    const json = JSON.parse(atob(decodeURIComponent(url.split('?p=')[1]!)))
    expect(json).toMatchObject({ ptoVta: 12, nroCmp: 1, tipoCodAut: 'A', codAut: 36481234567890 })
  })
})

describe('aviso de contingencia', () => {
  it('el empleado ve el aviso en todas las pantallas pero no puede terminarla', async () => {
    setup({ role: 'staff', path: '/productos' })
    const banner = await screen.findByRole('status', { name: 'Contingencia ARCA activa' })
    expect(banner).toHaveTextContent('Las facturas salen con CAEA')
    expect(banner).toHaveTextContent('no se emiten notas de crédito')
    expect(banner).toHaveTextContent('Motivo: ARCA no responde')
    expect(within(banner).queryByRole('button', { name: /Terminar/ })).not.toBeInTheDocument()
  })

  it('sin contingencia no aparece', async () => {
    setup({ contingency: [], path: '/productos' })
    await screen.findByRole('heading', { level: 1 })
    expect(screen.queryByRole('status', { name: 'Contingencia ARCA activa' })).not.toBeInTheDocument()
  })

  it('el encargado la termina después de confirmar', async () => {
    const { fake, user } = setup({ path: '/productos' })
    fake.setRpcResult('end_fiscal_contingency', { ...CONTINGENCY, ended_at: '2026-11-29T15:00:00Z' })
    const banner = await screen.findByRole('status', { name: 'Contingencia ARCA activa' })
    await user.click(within(banner).getByRole('button', { name: 'Terminar contingencia…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Terminar la contingencia' })
    expect(fake.rpc).not.toHaveBeenCalledWith('end_fiscal_contingency', expect.anything())
    await user.click(within(dialog).getByRole('button', { name: 'Terminar contingencia' }))
    await waitFor(() => expect(fake.rpc).toHaveBeenCalledWith('end_fiscal_contingency'))
  })
})

describe('contingencia en Configuración', () => {
  it('activa la contingencia con un motivo y la base valida el resto', async () => {
    const { fake, user } = setup({ contingency: [], path: '/configuracion' })
    fake.setRpcResult('start_fiscal_contingency', null, { code: 'P0001', message: 'CAEA_NOT_AVAILABLE' })
    const panel = await screen.findByRole('region', { name: 'Contingencia ARCA (CAEA)' })
    expect(within(panel).getByRole('alert')).toHaveTextContent('No hay un código CAEA vigente para hoy')
    await user.click(within(panel).getByRole('button', { name: 'Activar contingencia…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Activar contingencia ARCA' })
    await user.click(within(dialog).getByRole('button', { name: 'Activar contingencia' }))
    expect(within(dialog).getByText(/Escribí el motivo/)).toBeInTheDocument()
    expect(fake.rpc).not.toHaveBeenCalledWith('start_fiscal_contingency', expect.anything())
    await user.type(within(dialog).getByLabelText(/^Motivo/), 'ARCA no responde')
    await user.click(within(dialog).getByRole('button', { name: 'Activar contingencia' }))
    await waitFor(() => expect(fake.rpc).toHaveBeenCalledWith('start_fiscal_contingency', { p_reason: 'ARCA no responde' }))
    expect(await within(dialog).findByText(/No hay un código CAEA vigente para esta quincena/)).toBeInTheDocument()
  })

  it('muestra cada quincena con su estado en palabras', async () => {
    setup({
      contingency: [],
      path: '/configuracion',
      caea: [
        { caea_id: 'a-2', environment: 'homologacion', period: 202611, fortnight: 2, code: '36481234567890', valid_from: '2026-11-16', valid_to: '2026-11-30', report_deadline: '2026-12-08', documents: 3, pending_reports: 2, rejected_documents: 0, no_movement_reported_at: null },
        { caea_id: 'a-1', environment: 'homologacion', period: 202611, fortnight: 1, code: '36481234567889', valid_from: '2026-11-01', valid_to: '2026-11-15', report_deadline: '2026-11-23', documents: 0, pending_reports: 0, rejected_documents: 0, no_movement_reported_at: '2026-11-16T09:30:00Z' },
      ],
    })
    const table = await screen.findByRole('table', { name: 'Códigos CAEA por quincena' })
    const rows = within(table).getAllByRole('row')
    expect(rows[1]).toHaveTextContent('2.ª quincena de noviembre de 2026')
    expect(rows[1]).toHaveTextContent('08/12/2026')
    expect(rows[1]).toHaveTextContent(/2 (pendientes de informar|sin informar)/)
    expect(rows[2]).toHaveTextContent('Sin movimiento, informado a ARCA')
  })
})

describe('base sin la migración de CAEA', () => {
  it('Configuración no muestra el panel y no hay aviso', async () => {
    const fake = createFakeSupabase(fakeSession(), { role: 'manager' })
    fake.setTable('fiscal_settings', [SETTINGS])
    fake.setTable('fiscal_contingencies', null, { code: '42P01', message: 'relation does not exist' })
    fake.setTable('v_arca_caea_status', null, { code: '42P01', message: 'relation does not exist' })
    renderApp('/configuracion', fake.client)
    await screen.findByRole('heading', { level: 1, name: 'Configuración' })
    expect(screen.queryByRole('region', { name: 'Contingencia ARCA (CAEA)' })).not.toBeInTheDocument()
    expect(screen.queryByRole('status', { name: 'Contingencia ARCA activa' })).not.toBeInTheDocument()
  })
})

describe('venta facturada con CAEA', () => {
  it('el comprobante impreso dice CAEA n.º y el detalle muestra el informe pendiente; no hay nota de crédito', async () => {
    const { user } = setup({ documents: [CAEA_DOC], reports: [{ document_id: 'doc-1', status: 'pending', reported_at: null, created_at: '2026-11-29T14:01:00Z' }] })
    const dialog = await openSale(user)
    const section = await within(dialog).findByRole('region', { name: 'Facturación electrónica' })
    expect(await within(section).findByText(/Emitida en contingencia · Pendiente de informar a ARCA/)).toBeInTheDocument()
    expect(section).toHaveTextContent('CAEA 36481234567890')
    expect(section).toHaveTextContent('Durante la contingencia no se emiten notas de crédito.')
    expect(within(section).queryByRole('button', { name: /Nota de crédito/ })).not.toBeInTheDocument()
    const ticket = within(dialog).getByLabelText('Comprobante fiscal')
    expect(ticket).toHaveTextContent('CAEA n.º 36481234567890')
    expect(ticket).toHaveTextContent('Vencimiento del CAEA 30/11/2026')
    expect(ticket).toHaveTextContent('N.º 00012-00000001')
  })

  it('terminada la contingencia, la nota de crédito espera a que ARCA acepte el informe', async () => {
    const { user } = setup({ contingency: [], documents: [CAEA_DOC], reports: [{ document_id: 'doc-1', status: 'pending', reported_at: null, created_at: '2026-11-29T14:01:00Z' }] })
    const dialog = await openSale(user)
    const section = await within(dialog).findByRole('region', { name: 'Facturación electrónica' })
    expect(await within(section).findByText(/cuando ARCA acepte el informe/)).toBeInTheDocument()
    expect(within(section).queryByRole('button', { name: /Nota de crédito/ })).not.toBeInTheDocument()
  })

  it('con el informe aceptado y sin contingencia, se puede emitir la nota de crédito', async () => {
    const { user } = setup({ contingency: [], documents: [CAEA_DOC], reports: [{ document_id: 'doc-1', status: 'accepted', reported_at: '2026-12-01T09:30:00Z', created_at: '2026-11-29T14:01:00Z' }] })
    const dialog = await openSale(user)
    const section = await within(dialog).findByRole('region', { name: 'Facturación electrónica' })
    expect(await within(section).findByText(/Emitida en contingencia · Informada a ARCA/)).toBeInTheDocument()
    expect(within(section).getByRole('button', { name: 'Nota de crédito…' })).toBeInTheDocument()
  })

  it('con la contingencia activa, facturar avisa que sale con CAEA y el aviso de éxito lo dice', async () => {
    const { fake, user } = setup()
    fake.setFunctionResult('arca-emitir', 200, { ok: true, status: 'authorized', document: { ...CAEA_DOC, authorization_kind: 'CAEA' } })
    const dialog = await openSale(user)
    const section = await within(dialog).findByRole('region', { name: 'Facturación electrónica' })
    expect(await within(section).findByText('Contingencia activa: la factura sale con CAEA, sin esperar a ARCA.')).toBeInTheDocument()
    await user.click(within(section).getByRole('button', { name: 'Facturar…' }))
    await user.click(within(section).getByRole('button', { name: 'Emitir factura' }))
    expect(await screen.findByText(/La factura salió con CAEA \(contingencia\)/)).toBeInTheDocument()
  })
})
