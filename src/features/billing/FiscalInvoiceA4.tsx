import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { formatDate } from '../../lib/dates'
import {
  CBTE_LABEL,
  DOC_TYPES,
  VAT_CONDITIONS,
  arDate,
  arcaQrUrl,
  invoiceFileName,
  type FiscalDocumentRow,
  type FiscalSettings,
} from './billing-api'
import { QrCode, type FiscalTicketItem } from './FiscalTicket'
import { downloadInvoicePdf } from './invoice-pdf'
import styles from './FiscalInvoiceA4.module.css'

const COPY_NAMES = ['ORIGINAL', 'DUPLICADO', 'TRIPLICADO']

/** Importes como en el PDF de ARCA: sin separador de miles y con coma decimal (745846,40). */
const amount = (n: number) => n.toFixed(2).replace('.', ',')
const pad = (n: number, size: number) => String(n).padStart(size, '0')

const receiverDoc = (doc: FiscalDocumentRow) => {
  if (doc.receiver_doc_type === DOC_TYPES.NONE) return null
  const kind = doc.receiver_doc_type === DOC_TYPES.CUIT ? 'CUIT' : 'DNI'
  return { kind, number: doc.receiver_doc_number }
}

export interface InvoiceA4Props {
  doc: FiscalDocumentRow
  settings: FiscalSettings
  items: FiscalTicketItem[]
  /** Nombre de fantasía del comercio (Configuración → Ventas y ticket); si falta, va la razón social. */
  storeName: string | null
  /** «Contado» o «Cuenta Corriente». */
  saleCondition: string
  /** Para una nota de crédito: la factura que anula. */
  invoice?: FiscalDocumentRow
  copies: number
}

/**
 * Factura B en hoja A4 con el formato del comprobante en PDF que da ARCA (pedido de `efacelli`): encabezado con la
 * letra, datos del emisor y del comprador, detalle, totales, IVA contenido (Ley 27.743), CAE y código QR. Una página
 * por copia (original, duplicado, triplicado).
 */
export function FiscalInvoiceA4({ doc, settings, items, storeName, saleCondition, invoice, copies }: InvoiceA4Props) {
  const isCredit = doc.cbte_tipo === 8
  const letter = 'B'
  const title = isCredit ? 'NOTA DE CRÉDITO' : 'FACTURA'
  const qrUrl = arcaQrUrl(doc, settings.issuer_tax_id)
  const receiver = receiverDoc(doc)
  const condition = VAT_CONDITIONS.find((c) => c.id === doc.receiver_vat_condition_id)?.label ?? 'Consumidor Final'
  const authCode = doc.authorization_kind === 'CAEA' ? 'CAEA' : 'CAE'
  const issued = doc.authorized_at ? formatDate(arDate(doc.authorized_at)) : '—'
  const itemsTotal = items.reduce((t, i) => t + i.lineTotal, 0)
  const adjustment = Math.round((doc.imp_total - itemsTotal) * 100) / 100

  const page = (copy: string) => (
    <section key={copy} className={styles.page} data-a4-page aria-label={`${CBTE_LABEL[doc.cbte_tipo] ?? 'Comprobante'} en A4: ${copy.toLowerCase()}`}>
      <div className={styles.frame}>
        <p className={styles.copy}>{copy}</p>
        {doc.environment !== 'produccion' && <p className={styles.test}>PRUEBA · SIN VALIDEZ FISCAL</p>}

        <div className={styles.header}>
          <div className={styles.issuer}>
            <p className={styles.storeName}>{storeName ?? settings.issuer_name ?? ''}</p>
            <p>
              <b>Razón Social:</b> {settings.issuer_name ?? '—'}
            </p>
            <p>
              <b>Domicilio Comercial:</b> {settings.issuer_address ?? '—'}
            </p>
            <p>
              <b>Condición frente al IVA: IVA Responsable Inscripto</b>
            </p>
          </div>
          <div className={styles.letter}>
            <span>{letter}</span>
            <small>COD. {pad(doc.cbte_tipo, 3)}</small>
          </div>
          <div className={styles.number}>
            <p className={styles.title}>{title}</p>
            <p>
              <b>Punto de Venta:</b> <strong>{pad(doc.pto_vta, 5)}</strong>
              <b className={styles.gap}>Comp. Nro:</b> <strong>{pad(doc.cbte_nro, 8)}</strong>
            </p>
            <p>
              <b>Fecha de Emisión:</b> <strong>{issued}</strong>
            </p>
            <p className={styles.spaced}>
              <b>CUIT:</b> {settings.issuer_tax_id ?? '—'}
            </p>
            <p>
              <b>Ingresos Brutos:</b> {settings.gross_income_number ?? '—'}
            </p>
            <p>
              <b>Fecha de Inicio de Actividades:</b>{' '}
              {settings.activity_start_date ? formatDate(settings.activity_start_date) : '—'}
            </p>
          </div>
        </div>

        <div className={styles.receiver}>
          <p>
            <b>{receiver?.kind ?? 'CUIT'}:</b> {receiver?.number ?? ''}
          </p>
          <p>
            <b>Apellido y Nombre / Razón Social:</b> {doc.receiver_name ?? (receiver ? '' : 'Consumidor Final')}
          </p>
          <p>
            <b>Condición frente al IVA:</b> {condition}
          </p>
          <p>
            <b>Domicilio:</b> {doc.receiver_address ?? ''}
          </p>
          <p>
            <b>Condición de venta:</b> {saleCondition}
          </p>
          {invoice && (
            <p>
              <b>Comprobante asociado:</b> {CBTE_LABEL[invoice.cbte_tipo] ?? 'Factura'} {pad(invoice.pto_vta, 5)}-
              {pad(invoice.cbte_nro, 8)}
            </p>
          )}
        </div>

        <table className={styles.items}>
          <thead>
            <tr>
              <th>Código</th>
              <th>Producto / Servicio</th>
              <th>Cantidad</th>
              <th>U. Medida</th>
              <th>Precio Unit.</th>
              <th>% Bonif</th>
              <th>Imp. Bonif.</th>
              <th>Subtotal</th>
            </tr>
          </thead>
          <tbody>
            {items.map((i, n) => {
              const bonif = i.discountAmount ?? 0
              const unitPrice = i.quantity > 0 ? (i.lineTotal + bonif) / i.quantity : i.lineTotal
              return (
                <tr key={n}>
                  <td>{i.code ?? ''}</td>
                  <td className={styles.desc}>{i.name}</td>
                  <td className={styles.num}>{i.quantity.toFixed(Number.isInteger(i.quantity) ? 2 : 3).replace('.', ',')}</td>
                  <td>{Number.isInteger(i.quantity) ? 'unidades' : 'kilogramos'}</td>
                  <td className={styles.num}>{amount(unitPrice)}</td>
                  <td className={styles.num}>{amount(i.discountPercent ?? 0)}</td>
                  <td className={styles.num}>{amount(bonif)}</td>
                  <td className={styles.num}>{amount(i.lineTotal)}</td>
                </tr>
              )
            })}
            {adjustment !== 0 && (
              <tr>
                <td colSpan={7}>Ajuste por redondeo</td>
                <td className={styles.num}>{amount(adjustment)}</td>
              </tr>
            )}
          </tbody>
        </table>

        <div className={styles.totals}>
          <dl>
            <dt>Subtotal: $</dt>
            <dd>{amount(doc.imp_total)}</dd>
            <dt>Importe Otros Tributos: $</dt>
            <dd>{amount(0)}</dd>
            <dt className={styles.total}>Importe Total: $</dt>
            <dd className={styles.total}>{amount(doc.imp_total)}</dd>
          </dl>
          <div className={styles.transparency}>
            <p className={styles.law}>Régimen de Transparencia Fiscal al Consumidor (Ley 27.743)</p>
            <p>
              <b>IVA Contenido: $</b> <b className={styles.gap}>{amount(doc.imp_iva)}</b>
            </p>
            <p>
              <b>Otros Impuestos Nacionales Indirectos: $</b> <b className={styles.gap}>{amount(0)}</b>
            </p>
          </div>
        </div>

        <div className={styles.footer}>
          <div className={styles.qr}>{qrUrl && <QrCode text={qrUrl} />}</div>
          <div className={styles.arca}>
            <p className={styles.arcaName}>ARCA</p>
            <p>
              <b>
                <i>Comprobante Autorizado</i>
              </b>
            </p>
            <p className={styles.small}>
              <i>Esta Agencia no se responsabiliza por los datos ingresados en el detalle de la operación</i>
            </p>
          </div>
          <p className={styles.pageNo}>
            <b>Pág. 1/1</b>
          </p>
          <div className={styles.cae}>
            <p>
              <b>{authCode} N°:</b> {doc.cae ?? '—'}
            </p>
            <p>
              <b>Fecha de Vto. de {authCode}:</b> {doc.cae_expires_on ? formatDate(doc.cae_expires_on) : '—'}
            </p>
          </div>
        </div>
      </div>
    </section>
  )

  return <div className={styles.sheet}>{COPY_NAMES.slice(0, Math.max(1, Math.min(3, copies))).map(page)}</div>
}

/**
 * Imprime la factura en A4 y vuelve: monta las hojas fuera del diálogo, marca el body para que la impresión muestre
 * solo eso (y no el ticket) y, al cerrar el cuadro de impresión, se desmonta.
 */
export function PrintInvoiceA4({ onDone, ...props }: InvoiceA4Props & { onDone: () => void }) {
  useEffect(() => {
    document.body.setAttribute('data-print-a4', '')
    // El navegador usa el título de la página como nombre del PDF («Guardar como PDF»).
    const title = document.title
    document.title = invoiceFileName(props.doc)
    const cleanup = () => {
      document.body.removeAttribute('data-print-a4')
      document.title = title
      onDone()
    }
    const frame = requestAnimationFrame(() => {
      window.print()
      cleanup()
    })
    return () => {
      cancelAnimationFrame(frame)
      document.body.removeAttribute('data-print-a4')
      document.title = title
    }
  }, [onDone, props.doc])
  return createPortal(
    <div className={styles.printRoot} data-print="a4">
      <style media="print">{'@page { size: A4; margin: 8mm; }'}</style>
      <FiscalInvoiceA4 {...props} />
    </div>,
    document.body,
  )
}

/**
 * Descarga la factura A4 como PDF: dibuja las hojas fuera de la vista (al tamaño real, sin la escala de la vista
 * previa), arma el archivo y avisa al terminar con `onDone(error)`.
 */
export function DownloadInvoicePdf({ onDone, ...props }: InvoiceA4Props & { onDone: (error: unknown) => void }) {
  const root = useRef<HTMLDivElement>(null)
  const done = useRef(onDone)
  useEffect(() => {
    done.current = onDone
  })
  useEffect(() => {
    let cancelled = false
    const pages = [...(root.current?.querySelectorAll<HTMLElement>('[data-a4-page]') ?? [])]
    downloadInvoicePdf(pages, invoiceFileName(props.doc)).then(
      () => !cancelled && done.current(null),
      (error: unknown) => !cancelled && done.current(error),
    )
    return () => {
      cancelled = true
    }
  }, [props.doc])
  return createPortal(
    <div ref={root} className={styles.pdfSource} aria-hidden="true">
      <FiscalInvoiceA4 {...props} />
    </div>,
    document.body,
  )
}

/** Vista previa en pantalla (una sola copia, achicada). */
export function InvoiceA4Preview(props: Omit<InvoiceA4Props, 'copies'>) {
  return (
    <div className={styles.preview}>
      <FiscalInvoiceA4 {...props} copies={1} />
    </div>
  )
}
