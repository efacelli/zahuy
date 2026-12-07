import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Button } from '../../components/ui/Button'
import { FormField } from '../../components/ui/FormField'
import { Icon } from '../../components/ui/Icon'
import { useSupabase } from '../../lib/supabase-context'
import { CUSTOMERS_KEY, fetchCustomers } from '../customers/customers-api'
import {
  DOC_TYPES,
  RECEIVER_ADDRESS_MAX,
  RECEIVER_NAME_MAX,
  VAT_CONDITIONS,
  lookupPadron,
  receiverFromCustomer,
  receiverWarning,
  type ReceiverForm,
} from './billing-api'
import styles from './Billing.module.css'

/**
 * Datos del cliente para la factura: sin identificar sale a consumidor final (Factura B). Identificado, lleva además
 * nombre y domicilio (P-81), que con un CUIT se pueden traer del padrón de ARCA (§25) y siempre se pueden corregir.
 * Si el cliente está guardado (§23), se elige de la lista y se completan sus datos y su condición frente al IVA (§23.6).
 */
export function ReceiverFields({
  idPrefix,
  value,
  onChange,
  error,
}: {
  /** Prefijo de los `id` para que dos formularios en la misma pantalla no choquen. */
  idPrefix: string
  value: ReceiverForm
  onChange: (value: ReceiverForm) => void
  error: string | null
}) {
  const client = useSupabase()
  const [lookup, setLookup] = useState<{ busy: boolean; tone: 'info' | 'warn' | null; text: string | null }>({
    busy: false,
    tone: null,
    text: null,
  })
  const cuit = value.docNumber.replace(/\D/g, '')
  const canLookup = value.docType === DOC_TYPES.CUIT && cuit.length === 11
  const warning = receiverWarning(value)
  const customers = useQuery({
    queryKey: CUSTOMERS_KEY,
    queryFn: () => fetchCustomers(client),
    enabled: value.identify,
    staleTime: 60_000,
  })
  const savedCustomers = (customers.data ?? []).filter((c) => c.is_active && c.document_number)
  const [customerId, setCustomerId] = useState('')

  const pickCustomer = (id: string) => {
    setCustomerId(id)
    const customer = savedCustomers.find((c) => c.customer_id === id)
    if (!customer) return
    onChange(receiverFromCustomer(customer, value))
    setLookup(
      customer.vat_condition_id === null
        ? { busy: false, tone: 'warn', text: 'El cliente no tiene cargada la condición frente al IVA: revisala o traela de ARCA.' }
        : { busy: false, tone: 'info', text: 'Datos del cliente guardado. Revisalos antes de facturar.' },
    )
  }

  async function fetchFromArca() {
    setLookup({ busy: true, tone: null, text: null })
    const result = await lookupPadron(client, cuit).catch(() => null)
    if (!result || !result.ok) {
      setLookup({ busy: false, tone: 'warn', text: result?.message ?? 'No se pudo consultar ARCA. Cargá los datos a mano.' })
      return
    }
    onChange({
      ...value,
      name: result.name ?? value.name,
      address: result.address ?? value.address,
      vatConditionId: result.suggestedConditionId ?? value.vatConditionId,
    })
    const notes = [
      result.keyState === 'INACTIVO' && 'ARCA informa la clave INACTIVA: confirmá los datos con el cliente.',
      result.suggestedConditionId === null && 'ARCA no permite deducir la condición frente al IVA: elegila vos.',
    ].filter(Boolean)
    setLookup({
      busy: false,
      tone: notes.length > 0 ? 'warn' : 'info',
      text: ['Datos traídos de ARCA. Revisalos antes de facturar.', ...notes].join(' '),
    })
  }

  return (
    <>
      <label>
        <input type="checkbox" checked={value.identify} onChange={(e) => onChange({ ...value, identify: e.target.checked })} />{' '}
        Identificar al cliente (si no, sale a consumidor final)
      </label>
      {value.identify && (
        <div className={styles.fields}>
          {savedCustomers.length > 0 && (
            <FormField label="Cliente guardado" htmlFor={`${idPrefix}-customer`} hint="Opcional: completa los datos con la ficha del cliente.">
              <select id={`${idPrefix}-customer`} className="select" value={customerId} onChange={(e) => pickCustomer(e.target.value)}>
                <option value="">Elegí un cliente…</option>
                {savedCustomers.map((c) => (
                  <option key={c.customer_id} value={c.customer_id}>
                    {c.name} ({c.document_number})
                  </option>
                ))}
              </select>
            </FormField>
          )}
          <FormField label="Condición frente al IVA" htmlFor={`${idPrefix}-vat`}>
            <select
              id={`${idPrefix}-vat`}
              className="select"
              value={value.vatConditionId}
              onChange={(e) => onChange({ ...value, vatConditionId: Number(e.target.value) })}
            >
              {VAT_CONDITIONS.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label} (Factura {c.factura})
                </option>
              ))}
            </select>
          </FormField>
          <FormField label="Tipo de documento" htmlFor={`${idPrefix}-doctype`}>
            <select
              id={`${idPrefix}-doctype`}
              className="select"
              value={value.docType}
              onChange={(e) => onChange({ ...value, docType: Number(e.target.value) })}
            >
              <option value={DOC_TYPES.CUIT}>CUIT</option>
              <option value={DOC_TYPES.DNI}>DNI</option>
            </select>
          </FormField>
          <FormField label="Número" htmlFor={`${idPrefix}-docnumber`} error={error}>
            <span className={styles.lookupRow}>
              <input
                id={`${idPrefix}-docnumber`}
                className="input"
                inputMode="numeric"
                autoComplete="off"
                aria-invalid={error ? true : undefined}
                value={value.docNumber}
                onChange={(e) => {
                  onChange({ ...value, docNumber: e.target.value })
                  setLookup({ busy: false, tone: null, text: null })
                }}
              />
              {value.docType === DOC_TYPES.CUIT && (
                <Button size="sm" loading={lookup.busy} disabled={!canLookup} onClick={() => void fetchFromArca()}>
                  Traer datos de ARCA
                </Button>
              )}
            </span>
          </FormField>
          <FormField label="Nombre o razón social" htmlFor={`${idPrefix}-name`}>
            <input
              id={`${idPrefix}-name`}
              className="input"
              autoComplete="off"
              maxLength={RECEIVER_NAME_MAX}
              value={value.name}
              onChange={(e) => onChange({ ...value, name: e.target.value })}
            />
          </FormField>
          <FormField label="Domicilio" htmlFor={`${idPrefix}-address`}>
            <input
              id={`${idPrefix}-address`}
              className="input"
              autoComplete="off"
              maxLength={RECEIVER_ADDRESS_MAX}
              value={value.address}
              onChange={(e) => onChange({ ...value, address: e.target.value })}
            />
          </FormField>
        </div>
      )}
      {value.identify && lookup.text && (
        <p className={lookup.tone === 'warn' ? styles.warn : styles.info} role="status">
          {lookup.tone === 'warn' && <Icon name="alerts" size={16} />} {lookup.text}
        </p>
      )}
      {warning && !lookup.busy && (
        <p className={styles.warn} role="note">
          <Icon name="alerts" size={16} /> {warning}
        </p>
      )}
    </>
  )
}
