import { FormField } from '../../components/ui/FormField'
import { DOC_TYPES, VAT_CONDITIONS, type ReceiverForm } from './billing-api'
import styles from './Billing.module.css'

/** Datos del cliente para la factura: sin identificar sale a consumidor final (Factura B). */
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
  return (
    <>
      <label>
        <input type="checkbox" checked={value.identify} onChange={(e) => onChange({ ...value, identify: e.target.checked })} />{' '}
        Identificar al cliente (si no, sale a consumidor final)
      </label>
      {value.identify && (
        <div className={styles.fields}>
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
            <input
              id={`${idPrefix}-docnumber`}
              className="input"
              inputMode="numeric"
              autoComplete="off"
              aria-invalid={error ? true : undefined}
              value={value.docNumber}
              onChange={(e) => onChange({ ...value, docNumber: e.target.value })}
            />
          </FormField>
        </div>
      )}
    </>
  )
}

