import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { createFakeSupabase, fakeSession } from '../../test/fakeSupabase'
import { renderApp } from '../../test/renderApp'

const PENDING = {
  sale_item_id: 'item-1',
  sale_id: 'sale-1',
  sale_number: 120,
  sold_at: '2026-11-30T14:00:00Z',
  sold_by_name: 'Eva Empleada',
  product_id: 'prod-1',
  product_sku: '000123',
  product_name: 'Fideos tirabuzón',
  sale_unit: 'unit',
  quantity: 5,
  unstocked_quantity: 3,
  resolved_at: null,
  resolved_by_name: null,
  resolution_note: null,
}
const RESOLVED = {
  ...PENDING,
  sale_item_id: 'item-2',
  sale_number: 99,
  product_name: 'Aceite girasol',
  unstocked_quantity: 1,
  resolved_at: '2026-11-29T18:00:00Z',
  resolved_by_name: 'Enzo Encargado',
  resolution_note: 'Cargué el ingreso',
}

function setup(role: 'manager' | 'staff' = 'manager') {
  const fake = createFakeSupabase(fakeSession(), { role })
  fake.setTable('v_unstocked_sale_items', [PENDING, RESOLVED])
  renderApp('/vendidos-sin-stock', fake.client)
  return { fake, user: userEvent.setup() }
}

describe('vendidos sin stock (§24)', () => {
  it('muestra los pendientes por defecto y filtra los regularizados', async () => {
    const { user } = setup()
    const table = await screen.findByRole('table', { name: 'Productos vendidos sin stock cargado' })
    expect(within(table).getByText('Fideos tirabuzón')).toBeInTheDocument()
    expect(within(table).queryByText('Aceite girasol')).not.toBeInTheDocument()
    expect(screen.getByText('1 pendiente')).toBeInTheDocument()

    await user.selectOptions(screen.getByLabelText('Mostrar'), 'resolved')
    const resolved = screen.getByRole('table', { name: 'Productos vendidos sin stock cargado' })
    expect(within(resolved).getByText('Aceite girasol')).toBeInTheDocument()
    expect(within(resolved).getByText(/Enzo Encargado · Cargué el ingreso/)).toBeInTheDocument()
  })

  it('marcar regularizado llama a la RPC con la nota recortada', async () => {
    const { fake, user } = setup()
    fake.setRpcResult('resolve_unstocked_sale_item', { sale_item_id: 'item-1' })
    await user.click(await screen.findByRole('button', { name: 'Marcar regularizado…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Marcar como regularizado' })
    expect(dialog).toHaveTextContent('no mueve stock')
    await user.type(within(dialog).getByLabelText(/^Nota/), '  Llegó el pedido  ')
    await user.click(within(dialog).getByRole('button', { name: 'Marcar regularizado' }))
    await waitFor(() =>
      expect(fake.rpc).toHaveBeenCalledWith('resolve_unstocked_sale_item', { p_sale_item_id: 'item-1', p_note: 'Llegó el pedido' }),
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('un error de la base queda en el diálogo', async () => {
    const { fake, user } = setup()
    fake.setRpcResult('resolve_unstocked_sale_item', null, { code: 'P0001', message: 'SALE_ITEM_NOT_FOUND' })
    await user.click(await screen.findByRole('button', { name: 'Marcar regularizado…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Marcar como regularizado' })
    await user.click(within(dialog).getByRole('button', { name: 'Marcar regularizado' }))
    expect(await within(dialog).findByText(/ya no está pendiente/)).toBeInTheDocument()
  })

  it('el empleado no tiene la pantalla', async () => {
    setup('staff')
    expect(await screen.findByText(/No tenés permiso|no tenés acceso/i)).toBeInTheDocument()
    expect(screen.queryByRole('table', { name: 'Productos vendidos sin stock cargado' })).not.toBeInTheDocument()
  })
})
