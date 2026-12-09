import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Button } from '../../components/ui/Button'
import { FormField } from '../../components/ui/FormField'
import { Modal } from '../../components/ui/Modal'
import { useToast } from '../../components/ui/toast-context'
import { toAppError } from '../../lib/errors'
import { formatMoney } from '../../lib/format'
import { newIdempotencyKey } from '../../lib/idempotency'
import { parseDecimalInput } from '../../lib/numbers'
import { useSupabase } from '../../lib/supabase-context'
import { adjustCustomerBalance, CUSTOMERS_KEY, type AdjustmentDirection, type CustomerBalance } from './customers-api'
import styles from './Customers.module.css'

const SUGGESTED_REASONS: Record<AdjustmentDirection, string[]> = {
  increase: ['Deuda anterior (libreta)', 'Compra no registrada en la caja', 'Corrección de un error'],
  decrease: ['Descuento acordado', 'Corrección de un error', 'Deuda perdonada'],
}

/**
 * Sumar o restar un monto a la deuda sin venta ni pago (§23.8). Restar no mueve plata: si el cliente pagó,
 * va «Registrar pago», que entra a la caja.
 */
export function CustomerAdjustDialog({
  customer,
  direction,
  onClose,
  onPayInstead,
}: {
  customer: CustomerBalance
  direction: AdjustmentDirection
  onClose: () => void
  onPayInstead: () => void
}) {
  const client = useSupabase()
  const queryClient = useQueryClient()
  const toast = useToast()
  const [key] = useState(newIdempotencyKey)
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const [showErrors, setShowErrors] = useState(false)
  const [serverError, setServerError] = useState<string | null>(null)
  const increase = direction === 'increase'

  const value = parseDecimalInput(amount.trim())
  const amountError =
    value === null || !(value > 0)
      ? 'Escribí el monto, por ejemplo 2500.'
      : Math.round(value * 100) / 100 !== value
        ? 'Como máximo 2 decimales.'
        : !increase && value > customer.balance
          ? `No se puede restar más de lo que debe (${formatMoney(customer.balance)}).`
          : null
  const reasonError = reason.trim() === '' ? 'Escribí el motivo: queda registrado.' : null
  const after = value !== null && !amountError ? Math.round((customer.balance + (increase ? value : -value)) * 100) / 100 : null

  const save = useMutation({
    mutationFn: () =>
      adjustCustomerBalance(client, {
        idempotencyKey: key,
        customerId: customer.customer_id,
        direction,
        amount: value ?? 0,
        reason: reason.trim(),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: CUSTOMERS_KEY })
      toast.success(`${increase ? 'Se sumó' : 'Se restó'} ${formatMoney(value ?? 0)}. Ahora debe ${formatMoney(after ?? 0)}.`)
      onClose()
    },
    onError: (e) => setServerError(toAppError(e).message),
  })

  function submit() {
    setShowErrors(true)
    setServerError(null)
    if (!amountError && !reasonError) save.mutate()
  }

  return (
    <Modal
      open
      title={increase ? `Sumar a la deuda de ${customer.name}` : `Restar de la deuda de ${customer.name}`}
      onClose={onClose}
      busy={save.isPending}
      footer={
        <>
          <Button onClick={onClose} disabled={save.isPending}>
            Cancelar
          </Button>
          <Button variant="primary" loading={save.isPending} onClick={submit}>
            {increase ? 'Sumar a la deuda' : 'Restar de la deuda'}
          </Button>
        </>
      }
    >
      {!increase && (
        <p className={styles.notice}>
          Esto baja la deuda <strong>sin que entre plata a la caja</strong> (descuento o corrección). Si el cliente pagó,{' '}
          <Button size="sm" variant="ghost" onClick={onPayInstead}>
            registrá el pago
          </Button>
        </p>
      )}
      {serverError && (
        <p className={styles.error} role="alert">
          {serverError}
        </p>
      )}
      <div className={styles.form}>
        <FormField label="Monto" htmlFor="adj-amount" required error={showErrors ? (amountError ?? undefined) : undefined}>
          <input
            id="adj-amount"
            className="input"
            inputMode="decimal"
            autoComplete="off"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </FormField>
        <FormField
          label="Motivo"
          htmlFor="adj-reason"
          required
          hint="Queda registrado con tu usuario y la fecha."
          error={showErrors ? (reasonError ?? undefined) : undefined}
        >
          <input
            id="adj-reason"
            className="input"
            maxLength={200}
            autoComplete="off"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                submit()
              }
            }}
          />
        </FormField>
        <span className={styles.reasonChips}>
          {SUGGESTED_REASONS[direction].map((r) => (
            <Button key={r} size="sm" variant={reason === r ? 'primary' : 'secondary'} aria-pressed={reason === r} onClick={() => setReason(r)}>
              {r}
            </Button>
          ))}
        </span>
      </div>
      <p className={styles.balanceChange} role="status">
        Debe ahora: <strong>{formatMoney(customer.balance)}</strong>
        {after !== null && (
          <>
            {' '}
            → después: <strong>{formatMoney(after)}</strong>
          </>
        )}
      </p>
    </Modal>
  )
}
