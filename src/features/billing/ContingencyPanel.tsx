import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Button } from '../../components/ui/Button'
import { describedBy } from '../../components/ui/form-field-ids'
import { FormField } from '../../components/ui/FormField'
import { Modal } from '../../components/ui/Modal'
import { useToast } from '../../components/ui/toast-context'
import { formatDate, formatDateTime } from '../../lib/dates'
import { toAppError } from '../../lib/errors'
import { useSupabase } from '../../lib/supabase-context'
import settingsStyles from '../settings/Settings.module.css'
import {
  CAEA_STATUS_KEY,
  CONTINGENCY_KEY,
  FISCAL_SETTINGS_KEY,
  contingencyReasonError,
  fetchActiveContingency,
  fetchCaeaStatus,
  fetchFiscalSettings,
  fortnightLabel,
  startContingency,
  type CaeaStatusRow,
} from './billing-api'
import styles from './Billing.module.css'

/** AAAA-MM-DD de hoy en Argentina. */
const todayAr = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date())

/** Estado de una quincena en palabras (no solo color). */
function fortnightState(row: CaeaStatusRow, today: string): { text: string; tone: 'ok' | 'warn' | 'danger' } {
  if (row.rejected_documents > 0) return { text: `${row.rejected_documents} con informe rechazado: avisá al administrador`, tone: 'danger' }
  if (row.pending_reports > 0) {
    return today > row.report_deadline
      ? { text: `${row.pending_reports} sin informar y venció la fecha tope`, tone: 'danger' }
      : { text: `${row.pending_reports} pendientes de informar`, tone: 'warn' }
  }
  if (row.documents > 0) return { text: 'Todo informado a ARCA', tone: 'ok' }
  if (row.no_movement_reported_at) return { text: 'Sin movimiento, informado a ARCA', tone: 'ok' }
  if (today > row.valid_to) return { text: 'Sin movimiento, falta informarlo', tone: 'warn' }
  return { text: 'Sin facturas CAEA', tone: 'ok' }
}

/**
 * Contingencia con CAEA en Configuración (§22.6.4): activarla si ARCA no responde y ver el estado de cada quincena.
 * Encargado, dueño y programador (P-76). La base repite todas las validaciones.
 */
export function ContingencyPanel() {
  const client = useSupabase()
  const queryClient = useQueryClient()
  const toast = useToast()
  const settings = useQuery({ queryKey: FISCAL_SETTINGS_KEY, queryFn: () => fetchFiscalSettings(client), staleTime: 60_000 })
  const contingency = useQuery({ queryKey: CONTINGENCY_KEY, queryFn: () => fetchActiveContingency(client), staleTime: 30_000 })
  const status = useQuery({ queryKey: CAEA_STATUS_KEY, queryFn: () => fetchCaeaStatus(client) })

  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  const [reasonError, setReasonError] = useState<string | null>(null)
  const [serverError, setServerError] = useState<string | null>(null)

  const start = useMutation({
    mutationFn: (r: string) => startContingency(client, r),
    onSuccess: async () => {
      setOpen(false)
      await queryClient.invalidateQueries({ queryKey: CONTINGENCY_KEY })
      toast.success('Contingencia activada: las facturas salen con CAEA.')
    },
    onError: (error) => setServerError(toAppError(error).message),
  })

  // Sin facturación, desactivada o sin la migración de CAEA en la base, no hay nada que mostrar.
  if (!settings.data || settings.data.environment === 'off' || status.data === null || status.isPending) return null

  const today = todayAr()
  const rows = status.data ?? []
  const current = rows.find((r) => r.environment === settings.data?.environment && r.valid_from <= today && today <= r.valid_to)
  const active = contingency.data

  function submit() {
    const invalid = contingencyReasonError(reason)
    setReasonError(invalid)
    setServerError(null)
    if (!invalid) start.mutate(reason)
  }

  return (
    <section className={settingsStyles.section} aria-labelledby="caea-title">
      <div className={settingsStyles.sectionHeader}>
        <div>
          <h2 id="caea-title">Contingencia ARCA (CAEA)</h2>
          <p className={settingsStyles.help}>
            Si ARCA no responde, se activa la contingencia: las facturas salen con el código CAEA de la quincena y se informan
            a ARCA cuando vuelve. Mientras dure no se emiten notas de crédito. Nunca se activa sola.
          </p>
        </div>
      </div>

      {active ? (
        <p className={styles.info} role="status">
          <strong>Activa</strong> desde {formatDateTime(active.started_at)}. Motivo: {active.reason}. Se termina desde el aviso de
          arriba.
        </p>
      ) : (
        <div className={styles.actions}>
          <Button
            variant="danger"
            onClick={() => {
              setReason('')
              setReasonError(null)
              setServerError(null)
              setOpen(true)
            }}
          >
            Activar contingencia…
          </Button>
        </div>
      )}

      {settings.data.caea_pto_vta === null && (
        <p className={styles.error} role="alert">
          Falta el punto de venta de CAEA: el dueño lo carga en «Facturación electrónica».
        </p>
      )}
      {settings.data.caea_pto_vta !== null && !current && !status.isPending && (
        <p className={styles.error} role="alert">
          No hay un código CAEA vigente para hoy: si ARCA se cae, no se va a poder facturar en contingencia.
        </p>
      )}

      {rows.length > 0 && (
        <table className={styles.caeaTable}>
          <caption>Códigos CAEA por quincena</caption>
          <thead>
            <tr>
              <th scope="col">Quincena</th>
              <th scope="col">Código</th>
              <th scope="col">Vigencia</th>
              <th scope="col">Informar hasta</th>
              <th scope="col">Facturas</th>
              <th scope="col">Estado</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const state = fortnightState(r, today)
              return (
                <tr key={r.caea_id}>
                  <td>
                    {fortnightLabel(r.period, r.fortnight)}
                    {r === current && <span className={styles.test}>Vigente</span>}
                    {r.environment === 'homologacion' && <span className={styles.docMeta}> · prueba</span>}
                  </td>
                  <td>{r.code}</td>
                  <td>
                    {formatDate(r.valid_from)} al {formatDate(r.valid_to)}
                  </td>
                  <td>{formatDate(r.report_deadline)}</td>
                  <td>{r.documents}</td>
                  <td className={state.tone === 'danger' ? styles.stateDanger : state.tone === 'warn' ? styles.stateWarn : undefined}>
                    {state.text}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
      {settings.data.caea_pto_vta !== null && (
        <p className={settingsStyles.muted}>
          Punto de venta de CAEA: {String(settings.data.caea_pto_vta).padStart(5, '0')}. Los códigos los pide e informa una
          tarea automática todos los días.
        </p>
      )}

      <Modal
        open={open}
        title="Activar contingencia ARCA"
        onClose={() => setOpen(false)}
        busy={start.isPending}
        size="sm"
        footer={
          <>
            <Button onClick={() => setOpen(false)} disabled={start.isPending}>
              Cancelar
            </Button>
            <Button variant="danger" loading={start.isPending} onClick={submit}>
              Activar contingencia
            </Button>
          </>
        }
      >
        <p>
          Activala solo si ARCA no responde. Desde ese momento <strong>todas las facturas</strong> de las dos cajas salen con CAEA
          y no se pueden emitir notas de crédito hasta terminarla.
        </p>
        <FormField label="Motivo" htmlFor="caea-reason" required error={reasonError ?? serverError}>
          <input
            id="caea-reason"
            className="input"
            maxLength={200}
            placeholder="Por ejemplo: ARCA no responde desde las 10:00"
            aria-invalid={reasonError ? true : undefined}
            aria-describedby={describedBy('caea-reason', { error: reasonError ?? serverError })}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </FormField>
      </Modal>
    </section>
  )
}
