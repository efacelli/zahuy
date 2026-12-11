import { useState } from 'react'
import { Button } from '../../components/ui/Button'
import { FormField } from '../../components/ui/FormField'
import { Modal } from '../../components/ui/Modal'
import { formatMoney } from '../../lib/format'
import { parseAmount, type FreeVatRate } from './cart'
import styles from './Pos.module.css'

export interface FreeItem {
  description: string
  vatRate: FreeVatRate
  quantity: number
  total: number
}

/** Tope de seguridad de la base (§20.8, P-87): antes eran 80 caracteres. */
const MAX_DESCRIPTION = 500

/** Producto que no está cargado en Zahuy (§20.8): no descuenta stock. */
export function FreeItemDialog({ onCancel, onAdd }: { onCancel: () => void; onAdd: (item: FreeItem) => void }) {
  const [description, setDescription] = useState('')
  const [vatRate, setVatRate] = useState<FreeVatRate>(21)
  const [quantityText, setQuantityText] = useState('1')
  const [amountText, setAmountText] = useState('')
  const [showErrors, setShowErrors] = useState(false)

  const text = description.trim()
  const descriptionError = text === '' ? 'Escribí qué es (por ejemplo, «Pan casero»).' : null
  const quantity = /^\d+$/.test(quantityText.trim()) ? Number(quantityText) : null
  const quantityError = quantity === null || quantity < 1 ? 'Escribí una cantidad entera, 1 o más.' : null
  /** Precio de una unidad (P-88): el total es cantidad × precio. */
  const amount = parseAmount(amountText)
  const total = amount.value !== null && quantity !== null && quantity >= 1 ? Math.round(amount.value * quantity * 100) / 100 : null

  function confirm() {
    setShowErrors(true)
    if (descriptionError || quantityError || amount.value === null || quantity === null) return
    onAdd({ description: text, vatRate, quantity, total: Math.round(amount.value * quantity * 100) / 100 })
  }

  return (
    <Modal
      open
      size="md"
      title="Producto sin cargar"
      onClose={onCancel}
      footer={
        <>
          <Button onClick={onCancel}>Cancelar</Button>
          <Button variant="primary" onClick={confirm}>
            Agregar al carrito
          </Button>
        </>
      }
    >
      <div className={styles.dialogForm}>
        <p className={styles.muted}>
          Para cobrar algo que no está en Zahuy. No descuenta stock; el encargado lo ve después para darlo de alta.
        </p>
        <FormField label="Descripción" htmlFor="free-description" required error={showErrors ? (descriptionError ?? undefined) : undefined}>
          <input
            id="free-description"
            className="input"
            autoComplete="off"
            maxLength={MAX_DESCRIPTION}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </FormField>
        <div className={styles.dialogRow}>
          <FormField label="Cantidad" htmlFor="free-quantity" required error={showErrors ? (quantityError ?? undefined) : undefined}>
            <input
              id="free-quantity"
              className="input"
              inputMode="numeric"
              autoComplete="off"
              value={quantityText}
              onChange={(e) => setQuantityText(e.target.value)}
            />
          </FormField>
          <FormField label="IVA" htmlFor="free-vat" required>
            <select
              id="free-vat"
              className="select"
              value={String(vatRate)}
              onChange={(e) => setVatRate(Number(e.target.value) as FreeVatRate)}
            >
              <option value="21">21 %</option>
              <option value="10.5">10,5 %</option>
            </select>
          </FormField>
        </div>
        <FormField
          label="Precio por unidad"
          htmlFor="free-amount"
          required
          hint="Lo que vale una unidad, con IVA. Se multiplica por la cantidad."
          error={showErrors ? (amount.error ?? undefined) : undefined}
        >
          <input
            id="free-amount"
            className="input"
            inputMode="decimal"
            autoComplete="off"
            value={amountText}
            onChange={(e) => setAmountText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                confirm()
              }
            }}
          />
        </FormField>
        <p className={styles.freeTotal} aria-live="polite">
          Total: <strong>{total === null ? '—' : formatMoney(total)}</strong>
          {total !== null && quantity !== null && quantity > 1 && (
            <span className={styles.muted}>
              {' '}
              ({quantity} × {formatMoney(amount.value!)})
            </span>
          )}
        </p>
      </div>
    </Modal>
  )
}
