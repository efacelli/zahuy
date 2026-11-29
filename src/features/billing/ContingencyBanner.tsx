import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Button } from '../../components/ui/Button'
import { ConfirmDialog } from '../../components/ui/ConfirmDialog'
import { Icon } from '../../components/ui/Icon'
import { useToast } from '../../components/ui/toast-context'
import { formatDateTime } from '../../lib/dates'
import { toAppError } from '../../lib/errors'
import { useSupabase } from '../../lib/supabase-context'
import { usePermissions } from '../auth/useProfile'
import { CAEA_STATUS_KEY, CONTINGENCY_KEY, endContingency, fetchActiveContingency } from './billing-api'
import styles from './Billing.module.css'

/** Cada cuánto se vuelve a mirar si hay contingencia (la otra caja pudo activarla o terminarla). */
const REFRESH_MS = 60_000

/**
 * Aviso arriba de todas las pantallas mientras hay una contingencia CAEA abierta (§22.6.4). Lo ve todo usuario
 * activo; el encargado, el dueño y el programador además la pueden terminar. Sin contingencia no muestra nada.
 */
export function ContingencyBanner() {
  const client = useSupabase()
  const queryClient = useQueryClient()
  const toast = useToast()
  const permissions = usePermissions()
  const [confirming, setConfirming] = useState(false)
  const contingency = useQuery({
    queryKey: CONTINGENCY_KEY,
    queryFn: () => fetchActiveContingency(client),
    refetchInterval: REFRESH_MS,
    staleTime: 30_000,
  })

  const end = useMutation({
    mutationFn: () => endContingency(client),
    onSuccess: async () => {
      setConfirming(false)
      await queryClient.invalidateQueries({ queryKey: CONTINGENCY_KEY })
      await queryClient.invalidateQueries({ queryKey: CAEA_STATUS_KEY })
      toast.success('Contingencia terminada: las facturas vuelven a salir con CAE.')
    },
    onError: (error) => {
      setConfirming(false)
      toast.error(toAppError(error).message)
      void queryClient.invalidateQueries({ queryKey: CONTINGENCY_KEY })
    },
  })

  const active = contingency.data
  if (!active) return null

  return (
    <div className={styles.contingency} role="status" aria-label="Contingencia ARCA activa">
      <Icon name="warning" size={20} />
      <p>
        <strong>Contingencia ARCA activa{active.environment === 'homologacion' ? ' (ambiente de prueba)' : ''}.</strong> Las facturas
        salen con CAEA y se informan a ARCA después; no se emiten notas de crédito.{' '}
        <span className={styles.contingencyMeta}>
          Desde {formatDateTime(active.started_at)} · Motivo: {active.reason}
        </span>
      </p>
      {permissions.manageContingency && (
        <Button size="sm" onClick={() => setConfirming(true)}>
          Terminar contingencia…
        </Button>
      )}
      <ConfirmDialog
        open={confirming}
        title="Terminar la contingencia"
        confirmLabel="Terminar contingencia"
        busy={end.isPending}
        onConfirm={() => end.mutate()}
        onCancel={() => setConfirming(false)}
      >
        <p>
          Terminala solo cuando ARCA vuelva a responder. Desde ese momento las facturas salen otra vez con CAE. Lo emitido con
          CAEA se sigue informando a ARCA solo.
        </p>
      </ConfirmDialog>
    </div>
  )
}
