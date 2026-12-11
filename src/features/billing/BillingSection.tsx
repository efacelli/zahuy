import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '../../components/ui/Button'
import { Icon } from '../../components/ui/Icon'
import { useToast } from '../../components/ui/toast-context'
import { formatDate } from '../../lib/dates'
import { formatMoney } from '../../lib/format'
import { toAppError } from '../../lib/errors'
import { newIdempotencyKey } from '../../lib/idempotency'
import { useSupabase } from '../../lib/supabase-context'
import {
  CAEA_REPORT_LABEL,
  CBTE_LABEL,
  CONTINGENCY_KEY,
  caeaReportsKey,
  fetchActiveContingency,
  fetchCaeaReports,
  FISCAL_SETTINGS_KEY,
  FISCAL_STATUS_LABEL,
  documentsKey,
  emitFiscalDocument,
  fetchFiscalSettings,
  fetchSaleDocuments,
  fiscalMessage,
  formatCbteNumber,
  A4_COPIES,
  isA4Printable,
  EMPTY_RECEIVER,
  receiverError,
  receiverFromCustomer,
  toReceiver,
  type EmitOutcome,
  type EmitRequest,
  type FiscalDocumentRow,
  type ReceiverForm,
} from './billing-api'
import { FiscalTicket, type FiscalTicketItem } from './FiscalTicket'
import { DownloadInvoicePdf, InvoiceA4Preview, PrintInvoiceA4, type InvoiceA4Props } from './FiscalInvoiceA4'
import { fetchStoreInfo, STORE_INFO_KEY } from '../settings/sales-settings-api'
import { ReceiverFields } from './ReceiverFields'
import { fetchCustomer, fetchSaleCustomerId } from '../customers/customers-api'
import styles from './Billing.module.css'

/** Cada cuántos segundos se vuelve a consultar un comprobante sin confirmar, y cuántas veces como máximo. */
const POLL_SECONDS = 20
const POLL_MAX = 12

const LIVE: FiscalDocumentRow['status'][] = ['authorized', 'pending', 'unknown']

/**
 * Facturación electrónica de una venta, dentro de su detalle (contrato §22). Solo aparece si la base la tiene
 * y está activada (ambiente distinto de «off») o si la venta ya tiene comprobantes.
 */
export function BillingSection({
  saleId,
  saleStatus,
  items,
  autoInvoice,
}: {
  saleId: string
  saleStatus: 'completed' | 'voided'
  /** Detalle de la venta para el comprobante impreso. */
  items: FiscalTicketItem[]
  /**
   * Factura pedida al cobrar en la caja: se emite sola, una vez, con esta clave (un reintento no duplica el
   * comprobante). Si falla, la venta queda cobrada y se puede volver a intentar desde acá o desde Ventas.
   */
  autoInvoice?: { key: string; receiver: ReceiverForm }
}) {
  const client = useSupabase()
  const toast = useToast()
  const queryClient = useQueryClient()
  const settings = useQuery({ queryKey: FISCAL_SETTINGS_KEY, queryFn: () => fetchFiscalSettings(client), staleTime: 60_000 })
  const documents = useQuery({ queryKey: documentsKey(saleId), queryFn: () => fetchSaleDocuments(client, saleId) })
  /** Si la venta fue a cuenta corriente, su cliente completa la factura (§23.6). Si no se puede leer, se carga a mano. */
  const saleCustomer = useQuery({
    queryKey: ['sale-customer', saleId],
    queryFn: async () => {
      const id = await fetchSaleCustomerId(client, saleId).catch(() => null)
      return id ? fetchCustomer(client, id).catch(() => null) : null
    },
    staleTime: 300_000,
  })
  const contingency = useQuery({ queryKey: CONTINGENCY_KEY, queryFn: () => fetchActiveContingency(client), staleTime: 30_000 })
  const caeaIds = (documents.data ?? []).filter((d) => d.authorization_kind === 'CAEA').map((d) => d.id)
  const reports = useQuery({
    queryKey: [...caeaReportsKey(saleId), caeaIds.join(',')],
    queryFn: () => fetchCaeaReports(client, caeaIds),
    enabled: caeaIds.length > 0,
  })

  /** Qué formulario está abierto; la clave se genera al abrirlo para que un reintento no duplique el comprobante. */
  const [open, setOpen] = useState<{ action: EmitRequest['action']; key: string } | null>(null)
  const [receiver, setReceiver] = useState<ReceiverForm>(autoInvoice?.receiver ?? EMPTY_RECEIVER)
  const [formError, setFormError] = useState<string | null>(null)
  const [message, setMessage] = useState<{ tone: 'error' | 'info'; text: string } | null>(null)

  const emit = useMutation({
    mutationFn: (request: EmitRequest) => emitFiscalDocument(client, request),
    onSuccess: async (outcome: EmitOutcome, request) => {
      await queryClient.invalidateQueries({ queryKey: documentsKey(saleId) })
      await queryClient.invalidateQueries({ queryKey: caeaReportsKey(saleId) })
      const what = request.action === 'credit_note' ? 'La nota de crédito' : 'La factura'
      if (outcome.ok && outcome.document?.authorization_kind === 'CAEA') {
        toast.success('La factura salió con CAEA (contingencia). Se informa a ARCA automáticamente.')
        setOpen(null)
        setMessage(null)
      } else if (outcome.ok) {
        toast.success(`${what} quedó autorizada por ARCA.`)
        setOpen(null)
        setMessage(null)
      } else if (outcome.inProgress) {
        setOpen(null)
        setMessage({
          tone: 'info',
          text: outcome.reconcile
            ? 'ARCA y Zahuy tienen importes distintos para este comprobante: avisá al administrador.'
            : `${what} todavía no está confirmada por ARCA. Esperá unos segundos y tocá «Consultar estado».`,
        })
      } else if (outcome.status === 'rejected') {
        setOpen(null)
        setMessage({ tone: 'error', text: `ARCA rechazó ${what.toLowerCase()}. Podés volver a intentarlo.` })
      } else {
        setMessage({ tone: 'error', text: fiscalMessage(outcome.code) })
        // Un 409 de contingencia puede deberse a que otra caja la activó o la terminó recién.
        if (outcome.code?.startsWith('CONTINGENCY') || outcome.code?.startsWith('CAEA')) {
          void queryClient.invalidateQueries({ queryKey: CONTINGENCY_KEY })
        }
      }
    },
    onError: (e) => setMessage({ tone: 'error', text: toAppError(e).message }),
  })

  const rows = documents.data ?? []
  const live = rows.find((d) => d.kind === 'invoice' && LIVE.includes(d.status))
  const credit = rows.find((d) => d.kind === 'credit_note' && LIVE.includes(d.status))
  const pendingOne = live && live.status !== 'authorized' ? live : credit && credit.status !== 'authorized' ? credit : null

  // Un comprobante sin confirmar se vuelve a consultar solo, cada tanto, mientras esta pantalla esté abierta.
  const { mutate: emitMutate } = emit
  const pendingKind = pendingOne?.kind ?? null
  useEffect(() => {
    if (!pendingKind) return
    let tries = 0
    const timer = window.setInterval(() => {
      tries += 1
      if (tries > POLL_MAX) {
        window.clearInterval(timer)
        return
      }
      emitMutate({ action: pendingKind, sale_id: saleId, idempotency_key: newIdempotencyKey() })
    }, POLL_SECONDS * 1000)
    return () => window.clearInterval(timer)
  }, [pendingKind, saleId, emitMutate])

  // Factura pedida al cobrar: se envía una sola vez, cuando se sabe que está activada y que la venta no tiene otra.
  const autoSent = useRef(false)
  const settingsData = settings.data
  const documentsData = documents.data
  useEffect(() => {
    if (!autoInvoice || autoSent.current || !settingsData || !documentsData) return
    autoSent.current = true
    if (settingsData.environment === 'off') return
    if (documentsData.some((d) => d.kind === 'invoice' && LIVE.includes(d.status))) return
    emitMutate({ action: 'invoice', sale_id: saleId, idempotency_key: autoInvoice.key, receiver: toReceiver(autoInvoice.receiver) })
  }, [autoInvoice, settingsData, documentsData, saleId, emitMutate])

  /** Qué comprobante autorizado se muestra e imprime (por defecto, el último). */
  const [viewId, setViewId] = useState<string | null>(null)
  /** Factura B en hoja A4: cuántas copias (se recuerda en este equipo) y si se está imprimiendo. */
  const [copies, setCopies] = useState(readA4Copies)
  const [printingA4, setPrintingA4] = useState(false)
  const [downloadingPdf, setDownloadingPdf] = useState(false)
  /** Factura B: se ve como la hoja A4 de ARCA; «Ver como ticket» muestra el formato de la térmica. */
  const [asTicket, setAsTicket] = useState(false)
  const stopPrintingA4 = useCallback(() => setPrintingA4(false), [])
  const pdfDone = useCallback(
    (error: unknown) => {
      setDownloadingPdf(false)
      if (error) toast.error('No se pudo armar el PDF. Probá de nuevo o usá «Imprimir factura A4».')
    },
    [toast],
  )
  const store = useQuery({ queryKey: STORE_INFO_KEY, queryFn: () => fetchStoreInfo(client), staleTime: 300_000 })

  if (!settings.data) return null
  if (settings.data.environment === 'off' && rows.length === 0) return null

  const canInvoice = settings.data.environment !== 'off' && saleStatus === 'completed' && !live
  const inContingency = Boolean(contingency.data)
  const liveReport = live?.authorization_kind === 'CAEA' ? reports.data?.[live.id] : undefined
  /** Factura CAEA que ARCA todavía no aceptó: su nota de crédito tiene que esperar (§22.6.2, punto 5). */
  const caeaNotReported = live?.authorization_kind === 'CAEA' && !(liveReport && ['accepted', 'observed'].includes(liveReport.status))
  const canCredit = live?.status === 'authorized' && !credit && !inContingency && !caeaNotReported
  const authorized = rows.filter((d) => d.status === 'authorized')
  const shown = authorized.find((d) => d.id === viewId) ?? authorized[authorized.length - 1] ?? null
  const shownInvoice = shown?.kind === 'credit_note' ? rows.find((d) => d.kind === 'invoice' && d.status === 'authorized') : undefined

  const a4View = shown !== null && isA4Printable(shown) && !asTicket
  const a4Props: Omit<InvoiceA4Props, 'copies'> | null = shown && {
    doc: shown,
    settings: settings.data,
    items,
    invoice: shownInvoice,
    storeName: store.data?.store_name ?? null,
    saleCondition: saleCustomer.data ? 'Cuenta Corriente' : 'Contado',
  }

  function openForm(action: EmitRequest['action']) {
    setMessage(null)
    setFormError(null)
    const known = saleCustomer.data
    setReceiver(known?.document_number ? receiverFromCustomer(known, EMPTY_RECEIVER) : EMPTY_RECEIVER)
    setOpen({ action, key: newIdempotencyKey() })
  }

  function submit() {
    if (!open) return
    const invalid = open.action === 'invoice' ? receiverError(receiver) : null
    setFormError(invalid)
    if (invalid) return
    const request: EmitRequest = { action: open.action, sale_id: saleId, idempotency_key: open.key }
    if (open.action === 'invoice') request.receiver = toReceiver(receiver)
    setMessage(null)
    emit.mutate(request)
  }

  return (
    <section className={styles.section} aria-label="Facturación electrónica">
      <h3 className={styles.heading}>
        Facturación electrónica
        {settings.data.environment === 'homologacion' && (
          <span className={styles.test}>Ambiente de prueba: sin validez fiscal</span>
        )}
      </h3>

      {message && (
        <p className={message.tone === 'error' ? styles.error : styles.info} role={message.tone === 'error' ? 'alert' : 'status'}>
          {message.tone === 'error' && <Icon name="error" size={18} />} {message.text}
        </p>
      )}

      {rows.length > 0 && (
        <ul className={styles.list} aria-label="Comprobantes de la venta">
          {rows.map((d) => (
            <li key={d.id} className={styles.doc}>
              <span>
                <strong>{CBTE_LABEL[d.cbte_tipo] ?? `Comprobante ${d.cbte_tipo}`}</strong> {formatCbteNumber(d.pto_vta, d.cbte_nro)}
                {' · '}
                {FISCAL_STATUS_LABEL[d.status]}
              </span>
              <span>{formatMoney(d.imp_total)}</span>
              {d.status === 'authorized' && d.cae && (
                <span className={styles.docMeta}>
                  {d.authorization_kind === 'CAEA' ? 'CAEA' : 'CAE'} {d.cae}
                  {d.cae_expires_on ? ` · vence ${formatDate(d.cae_expires_on)}` : ''}
                </span>
              )}
              {d.authorization_kind === 'CAEA' && (
                <span className={styles.caeaReport}>
                  Emitida en contingencia · {reports.data?.[d.id] ? CAEA_REPORT_LABEL[reports.data[d.id]!.status] : CAEA_REPORT_LABEL.pending}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}

      {!open && emit.isPending && !live && (
        <p className={styles.info} role="status">
          Pidiendo la autorización a ARCA…
        </p>
      )}

      {!open && live?.status === 'authorized' && !credit && (inContingency || caeaNotReported) && (
        <p className={styles.info} role="status">
          {inContingency
            ? 'Durante la contingencia no se emiten notas de crédito.'
            : 'La nota de crédito de esta factura se puede emitir cuando ARCA acepte el informe de la factura CAEA.'}
        </p>
      )}
      {!open && canInvoice && inContingency && (
        <p className={styles.info} role="status">
          Contingencia activa: la factura sale con CAEA, sin esperar a ARCA.
        </p>
      )}

      {!open && (
        <div className={styles.actions}>
          {canInvoice && <Button onClick={() => openForm('invoice')}>Facturar…</Button>}
          {canCredit && <Button onClick={() => openForm('credit_note')}>Nota de crédito…</Button>}
          {pendingOne && (
            <Button
              loading={emit.isPending}
              onClick={() => emit.mutate({ action: pendingOne.kind, sale_id: saleId, idempotency_key: newIdempotencyKey() })}
            >
              Consultar estado
            </Button>
          )}
        </div>
      )}

      {open?.action === 'invoice' && (
        <div className={styles.form}>
          <ReceiverFields idPrefix="bill" value={receiver} onChange={setReceiver} error={formError} />
          <div className={styles.actions}>
            <Button onClick={() => setOpen(null)} disabled={emit.isPending}>
              Volver
            </Button>
            <Button variant="primary" loading={emit.isPending} onClick={submit}>
              Emitir factura
            </Button>
          </div>
        </div>
      )}

      {open?.action === 'credit_note' && (
        <div className={styles.form}>
          <p className={styles.info}>
            Se emite una nota de crédito por el total de la factura. Después de autorizada, la venta se puede anular.
          </p>
          <div className={styles.actions}>
            <Button onClick={() => setOpen(null)} disabled={emit.isPending}>
              Volver
            </Button>
            <Button variant="danger" loading={emit.isPending} onClick={submit}>
              Emitir nota de crédito
            </Button>
          </div>
        </div>
      )}

      {shown && (
        <>
          {authorized.length > 1 && (
            <div className={styles.viewer}>
              <label htmlFor="bill-view">Comprobante para ver e imprimir</label>
              <select id="bill-view" className="select" value={shown.id} onChange={(e) => setViewId(e.target.value)}>
                {authorized.map((d) => (
                  <option key={d.id} value={d.id}>
                    {CBTE_LABEL[d.cbte_tipo] ?? 'Comprobante'} {formatCbteNumber(d.pto_vta, d.cbte_nro)}
                  </option>
                ))}
              </select>
            </div>
          )}
          {isA4Printable(shown) && (
            <div className={styles.a4}>
              <label htmlFor="bill-a4-copies">Hoja A4</label>
              <select
                id="bill-a4-copies"
                className="select"
                value={copies}
                onChange={(e) => {
                  const n = Number(e.target.value)
                  setCopies(n)
                  writeA4Copies(n)
                }}
              >
                {A4_COPIES.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
              <Button onClick={() => setPrintingA4(true)}>Imprimir factura A4</Button>
              <Button loading={downloadingPdf} onClick={() => setDownloadingPdf(true)}>
                Descargar PDF
              </Button>
              <Button variant="ghost" onClick={() => setAsTicket((v) => !v)}>
                {asTicket ? 'Ver como factura A4' : 'Ver como ticket'}
              </Button>
            </div>
          )}
          {a4View && a4Props && <InvoiceA4Preview {...a4Props} />}
          {/* El comprobante para la térmica se imprime con «Imprimir ticket» aunque en pantalla se vea la hoja A4. */}
          <div className={a4View ? styles.screenHidden : undefined}>
            <FiscalTicket doc={shown} settings={settings.data} items={items} invoice={shownInvoice} />
          </div>
          {printingA4 && a4Props && (
            <PrintInvoiceA4 {...a4Props} copies={copies} onDone={stopPrintingA4} />
          )}
          {downloadingPdf && a4Props && <DownloadInvoicePdf {...a4Props} copies={copies} onDone={pdfDone} />}
        </>
      )}
    </section>
  )
}

const A4_COPIES_KEY = 'zahuy.a4-copies'

function readA4Copies(): number {
  try {
    const n = Number(localStorage.getItem(A4_COPIES_KEY))
    return n >= 1 && n <= 3 ? n : 1
  } catch {
    return 1
  }
}

function writeA4Copies(n: number) {
  try {
    localStorage.setItem(A4_COPIES_KEY, String(n))
  } catch {
    // Sin almacenamiento: se usa la elección solo esta vez.
  }
}
