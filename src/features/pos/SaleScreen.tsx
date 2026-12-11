import { useQuery } from '@tanstack/react-query'
import { useEffect, useReducer, useState } from 'react'
import { Button } from '../../components/ui/Button'
import { ConfirmDialog } from '../../components/ui/ConfirmDialog'
import { Icon } from '../../components/ui/Icon'
import { PageHeader } from '../../components/ui/PageHeader'
import { useToast } from '../../components/ui/toast-context'
import { isBarcodeLike, normalizeBarcode, parseScaleLabel, type ScaleLabel } from '../../domain/barcode'
import { DEFAULT_DISCOUNT_RULE, discountError, type DiscountRule } from '../../domain/quantity-discount'
import { SALE_UNIT_LABEL, isIntegerUnit } from '../../domain/units'
import { formatMoney, formatNumber } from '../../lib/format'
import { toAppError } from '../../lib/errors'
import { newIdempotencyKey } from '../../lib/idempotency'
import { parseDecimalInput } from '../../lib/numbers'
import { useSupabase } from '../../lib/supabase-context'
import { useListKeyboard } from '../../lib/use-list-keyboard'
import { useBarcodeScanner } from '../barcode/useBarcodeScanner'
import { searchProducts } from '../movements/movements-api'
import {
  cartQuantity,
  cartReducer,
  lineName,
  mixError,
  parseAmount,
  parseScanInput,
  priceCart,
  quantityError,
  type CartProduct,
} from './cart'
import { CloseSessionDialog } from './CloseSessionDialog'
import { PaymentDialog, type CompletedSale } from './PaymentDialog'
import { FreeItemDialog } from './FreeItemDialog'
import {
  fetchDiscountRule,
  fetchSellable,
  fetchStockForSale,
  findSellableByBarcode,
  supportsManualLines,
  supportsSaleWithoutStock,
  type OpenSession,
} from './pos-api'
import { ScaleItemDialog } from './ScaleItemDialog'
import { SaleSavedNotice, SaleTicket } from './SaleTicket'
import { formatDate } from '../../lib/dates'
import styles from './Pos.module.css'

const SCAN_FIELD = 'pos-scan'
const focusScan = () => window.requestAnimationFrame(() => document.getElementById(SCAN_FIELD)?.focus())

export function SaleScreen({ session, onLeave }: { session: OpenSession; onLeave: () => void }) {
  const client = useSupabase()
  const [lines, dispatch] = useReducer(cartReducer, [])
  const [text, setText] = useState('')
  const [message, setMessage] = useState<{ tone: 'error' | 'warn' | 'info'; text: string } | null>(null)
  const [paying, setPaying] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)
  const [closing, setClosing] = useState(false)
  const [ticket, setTicket] = useState<CompletedSale | null>(null)
  /** Venta guardada sin ticket que tiene vuelto para entregar. */
  const [saved, setSaved] = useState<CompletedSale | null>(null)
  const toast = useToast()
  /** Una clave por carrito: si se corta la conexión al cobrar, reintentar no duplica la venta (§15.6). */
  const [saleKey, setSaleKey] = useState(newIdempotencyKey)
  const rule = useQuery({ queryKey: ['discount-rule'], queryFn: () => fetchDiscountRule(client), staleTime: 300_000 })
  const discountRule = rule.data ?? DEFAULT_DISCOUNT_RULE
  const cart = priceCart(lines, discountRule)
  /** §20: sin la migración la base cobraría el precio de lista, así que no se ofrece. */
  const manual = useQuery({ queryKey: ['pos-manual-support'], queryFn: () => supportsManualLines(client), staleTime: 300_000 })
  const manualEnabled = manual.data === true
  const [scale, setScale] = useState<{ label: ScaleLabel | null; repeated: boolean } | null>(null)
  const [freeOpen, setFreeOpen] = useState(false)
  /** §24 (P-80): con la migración, lo que no tiene stock cargado se vende igual y queda anotado para el encargado. */
  const withoutStock = useQuery({
    queryKey: ['pos-without-stock-support'],
    queryFn: () => supportsSaleWithoutStock(client),
    staleTime: 300_000,
  })
  const withoutStockEnabled = withoutStock.data === true
  /** Stock vendible de cada producto del carrito, leído al agregarlo (para el aviso; decide la base). */
  const [stock, setStock] = useState<Record<string, number>>({})
  const total = cart.total

  /** Avisa (no bloquea) si el carrito pide más de lo que hay cargado. `quantity` = lo que va a quedar en el carrito. */
  async function checkStock(product: CartProduct, quantity: number) {
    try {
      const { sellable: available, expired, expiredOn } = await fetchStockForSale(client, product.id)
      setStock((prev) => ({ ...prev, [product.id]: available }))
      if (quantity <= available) return
      const have = available > 0 ? ` (hay ${formatNumber(available)})` : ''
      // Hay stock cargado pero vencido: casi siempre un vencimiento mal escrito al cargarlo. Se dice, no "sin stock".
      const why =
        expired > 0
          ? `tiene ${formatNumber(expired)} cargado con vencimiento pasado${expiredOn ? ` (${formatDate(expiredOn)})` : ''} y lo vencido no se vende${have}. Revisá la fecha del lote en la ficha del producto`
          : `sin stock cargado${have}`
      setMessage(
        withoutStockEnabled
          ? { tone: 'warn', text: `${product.name}: ${why}. Se vende igual y queda anotado para el encargado.` }
          : { tone: 'error', text: `${product.name}: ${expired > 0 ? why : `no hay stock cargado suficiente${have}`}. La venta no se va a poder cobrar.` },
      )
    } catch {
      // Sin el dato no se avisa: la base igual registra el faltante (o rechaza, sin la migración).
    }
  }

  const { quantity: multiplier, text: searchText } = parseScanInput(text)
  const isCode = isBarcodeLike(searchText)
  const results = useQuery({
    queryKey: ['pos-search', searchText],
    queryFn: () => searchProducts(client, searchText),
    enabled: searchText.length >= 2 && !isCode,
    staleTime: 30_000,
  })

  const { active: markedIndex, listRef: resultsRef, onKeyDown: listKeyDown, reset: resetMarked } = useListKeyboard(!isCode && searchText.length >= 2 ? (results.data?.length ?? 0) : 0)

  // F12 cobra desde cualquier lado de la pantalla.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'F12' || document.querySelector('[role="dialog"]')) return
      event.preventDefault()
      if (lines.length > 0) setPaying(true)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [lines.length])

  function add(product: CartProduct) {
    const quantity = multiplier ?? 1
    const problem = mixError(lines, product.id, 'product') ?? quantityError(quantity, product.sale_unit)
    if (problem) {
      setMessage({ tone: 'error', text: `${product.name}: ${problem}` })
      return
    }
    dispatch({ type: 'add', product, quantity })
    setMessage(null)
    setText('')
    focusScan()
    void checkStock(product, cartQuantity(lines, product.id) + quantity)
  }

  /** Primero se busca el código entre los productos; si no está, puede ser una etiqueta de balanza (§20.1). */
  async function handleCode(code: string) {
    const product = await findSellableByBarcode(client, code)
    if (product) return add(product)
    setText('')
    const label = parseScaleLabel(code)
    if (!label) {
      setMessage({ tone: 'error', text: `No hay ningún producto activo con el código ${code}. Buscalo por nombre.` })
      return
    }
    if (!manualEnabled) {
      setMessage({ tone: 'error', text: 'Las etiquetas de balanza todavía no están habilitadas en la base.' })
      return
    }
    setMessage(null)
    setScale({ label, repeated: lines.some((l) => l.kind === 'manual' && l.barcode === label.code) })
  }

  // Si el foco quedó en un botón, el lector igual suma al carrito.
  useBarcodeScanner((code) => {
    if (scale || freeOpen) return
    handleCode(code).catch((e: unknown) => setMessage({ tone: 'error', text: toAppError(e).message }))
  })

  async function onEnter() {
    if (searchText === '') {
      if (lines.length > 0 && text.trim() === '') setPaying(true)
      return
    }
    try {
      if (isCode) {
        await handleCode(normalizeBarcode(searchText))
        return
      }
      const only = results.data?.length === 1 ? results.data[0] : undefined
      if (only) add(await fetchSellable(client, only.id))
    } catch (e) {
      setMessage({ tone: 'error', text: toAppError(e).message })
    }
  }

  async function pick(productId: string) {
    try {
      add(await fetchSellable(client, productId))
    } catch (e) {
      setMessage({ tone: 'error', text: toAppError(e).message })
    }
  }

  function newSale() {
    dispatch({ type: 'clear' })
    setStock({})
    setSaleKey(newIdempotencyKey())
    setTicket(null)
    setSaved(null)
    setMessage(null)
    focusScan()
  }

  return (
    <>
      <PageHeader
        title={`Caja · ${session.cash_register_name}`}
        description="Escaneá los productos. Para varias unidades: cantidad, asterisco y código (3*779…). Enter con el campo vacío o F12 para cobrar."
        actions={
          <>
            <Button onClick={onLeave}>Cambiar de caja</Button>
            <Button onClick={() => setClosing(true)} disabled={lines.length > 0}>
              Cerrar caja
            </Button>
          </>
        }
      />

      <div className={styles.saleGrid}>
        <section className={styles.card} aria-label="Carrito">
          <div className={styles.scan}>
            <label htmlFor={SCAN_FIELD} className={styles.scanLabel}>
              Código o producto
            </label>
            <input
              id={SCAN_FIELD}
              type="search"
              className={`input ${styles.scanInput}`}
              autoComplete="off"
              placeholder="Escaneá o escribí el nombre"
              value={text}
              // oxlint-disable-next-line jsx-a11y/no-autofocus -- la caja vive en este campo: el lector escribe acá
              autoFocus
              onChange={(e) => {
                setMessage(null)
                setText(e.target.value)
                resetMarked()
              }}
              onKeyDown={(e) => {
                if (listKeyDown(e)) return
                if (e.key === 'Enter') {
                  e.preventDefault()
                  const marked = markedIndex >= 0 ? results.data?.[markedIndex] : undefined
                  if (marked) void pick(marked.id)
                  else void onEnter()
                }
              }}
            />
            {message && (
              <p
                className={message.tone === 'error' ? styles.scanError : message.tone === 'warn' ? styles.scanWarn : styles.muted}
                role="alert"
              >
                {message.text}
              </p>
            )}
            <div className={styles.cartActions}>
              <Button
                size="sm"
                disabled={!manualEnabled}
                title={manualEnabled ? undefined : 'Todavía no está habilitado en la base.'}
                onClick={() => setScale({ label: null, repeated: false })}
              >
                Producto de balanza
              </Button>
              <Button
                size="sm"
                disabled={!manualEnabled}
                title={manualEnabled ? undefined : 'Todavía no está habilitado en la base.'}
                onClick={() => setFreeOpen(true)}
              >
                Producto sin cargar
              </Button>
            </div>
            {!isCode && searchText.length >= 2 && (
              <ul ref={resultsRef} className={styles.results} aria-label="Productos encontrados">
                {results.isPending && <li className={styles.muted}>Buscando…</li>}
                {results.data?.length === 0 && <li className={styles.muted}>No hay productos activos con ese texto.</li>}
                {results.data?.map((p, i) => (
                  <li key={p.id} data-list-item>
                    <button
                      type="button"
                      className={`${styles.result} ${i === markedIndex ? styles.resultActive : ''}`}
                      aria-current={i === markedIndex ? 'true' : undefined}
                      onClick={() => void pick(p.id)}
                    >
                      <span>{p.name}</span>
                      <span className={styles.muted}>SKU {p.sku}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {lines.length === 0 ? (
            <p className={styles.empty}>
              <Icon name="inbox" size={28} />
              El carrito está vacío.
            </p>
          ) : (
            <div className={styles.cartScroll}>
            <table className={styles.cart} aria-label="Productos del carrito">
              <thead>
                <tr>
                  <th scope="col">Producto</th>
                  <th scope="col" className={styles.num}>
                    Cantidad
                  </th>
                  <th scope="col" className={styles.num}>
                    Precio
                  </th>
                  <th scope="col" className={styles.num}>
                    Descuento
                  </th>
                  <th scope="col" className={styles.num}>
                    Subtotal
                  </th>
                  <th scope="col">
                    <span className="visually-hidden">Quitar</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {cart.lines.map((l) => {
                  const name = lineName(l)
                  const available = l.kind === 'free' ? undefined : stock[l.product.id]
                  const short = available !== undefined && l.kind !== 'free' && cartQuantity(lines, l.product.id) > available
                  return (
                    <tr key={l.key}>
                      <td>
                        {name}
                        {l.kind === 'product' && <span className={styles.muted}> · SKU {l.product.sku}</span>}
                        {l.kind === 'product' && l.unitPrice !== null && <span className={styles.lineTag}>Precio cambiado</span>}
                        {l.kind === 'manual' && <span className={styles.lineTag}>Importe de etiqueta · SKU {l.product.sku}</span>}
                        {l.kind === 'free' && (
                          <span className={styles.lineTag}>Sin cargar · IVA {formatNumber(l.vatRate)} %</span>
                        )}
                        {short && (
                          <span className={styles.stockTag}>
                            <Icon name="warning" size={14} /> Sin stock cargado
                            {available > 0 ? ` (hay ${formatNumber(available)})` : ''}
                          </span>
                        )}
                      </td>
                      <td className={styles.num}>
                        {l.kind === 'product' ? (
                          <QuantityInput
                            label={`Cantidad de ${name}`}
                            value={l.quantity}
                            integer={isIntegerUnit(l.product.sale_unit)}
                            unit={SALE_UNIT_LABEL[l.product.sale_unit].toLowerCase()}
                            onChange={(quantity) => dispatch({ type: 'set', key: l.key, quantity })}
                          />
                        ) : (
                          `${formatNumber(l.quantity)}${l.kind === 'manual' ? ' kg' : ''}`
                        )}
                      </td>
                      <td className={styles.num}>
                        {l.kind === 'product' ? (
                          <PriceInput
                            label={`Precio de ${name}`}
                            catalog={l.product.sale_price_with_vat}
                            edited={l.unitPrice}
                            onChange={(unitPrice) => {
                              // Volver al precio de Zahuy con una etiqueta de balanza del mismo producto mezclaría precios (§20.2).
                              const scale = unitPrice === null && lines.some((x) => x.kind === 'manual' && x.product.id === l.product.id)
                              if (scale) {
                                return setMessage({
                                  tone: 'error',
                                  text: `${name} también está con importe de etiqueta: dejalo con el precio cambiado o quitá esa línea.`,
                                })
                              }
                              dispatch({ type: 'price', key: l.key, unitPrice })
                            }}
                            onError={(text) => setMessage({ tone: 'error', text: `${name}: ${text}` })}
                          />
                        ) : l.kind === 'free' && l.quantity > 1 ? (
                          formatMoney(Math.round((l.manualTotal / l.quantity) * 100) / 100)
                        ) : (
                          <span className={styles.muted}>—</span>
                        )}
                      </td>
                      <td className={styles.num}>
                        {l.kind === 'product' && l.unitPrice === null ? (
                          <DiscountInput
                            label={`Descuento de ${name}`}
                            applied={l.appliedPercent}
                            suggested={l.suggestedPercent}
                            isCustom={l.discountPercent !== null}
                            rule={discountRule}
                            onChange={(percent) => dispatch({ type: 'discount', key: l.key, percent })}
                            onError={(text) => setMessage({ tone: 'error', text: `${name}: ${text}` })}
                          />
                        ) : (
                          <span className={styles.muted}>—</span>
                        )}
                      </td>
                      <td className={styles.num}>
                        {l.discountAmount > 0 && <s className={styles.muted}>{formatMoney(l.listTotal)}</s>}{' '}
                        <strong>{formatMoney(l.total)}</strong>
                      </td>
                      <td>
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Quitar ${name}`}
                          onClick={() => {
                            dispatch({ type: 'remove', key: l.key })
                            focusScan()
                          }}
                        >
                          <Icon name="close" size={16} />
                        </Button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
            </div>
          )}
        </section>

        <aside className={`${styles.card} ${styles.totals}`} aria-label="Total">
          <p className={styles.totalLabel}>Total</p>
          <p className={styles.total} aria-live="polite">
            {formatMoney(total)}
          </p>
          {cart.discountTotal > 0 && (
            <p className={styles.discountTotal}>Descuentos: −{formatMoney(cart.discountTotal)}</p>
          )}
          <p className={styles.muted}>
            {lines.length} {lines.length === 1 ? 'producto' : 'productos'}. Precios con IVA.
          </p>
          <Button variant="primary" className={styles.payButton} disabled={lines.length === 0} onClick={() => setPaying(true)}>
            Cobrar (F12)
          </Button>
          <Button variant="ghost" disabled={lines.length === 0} onClick={() => setConfirmClear(true)}>
            Vaciar carrito
          </Button>
          <p className={styles.notice}>Comprobante interno: no es factura.</p>
        </aside>
      </div>

      {paying && (
        <PaymentDialog
          session={session}
          cart={cart}
          idempotencyKey={saleKey}
          allowWithoutStock={withoutStockEnabled}
          onCancel={() => {
            setPaying(false)
            focusScan()
          }}
          onDone={(sale, { withTicket }) => {
            setPaying(false)
            if (withTicket) {
              setTicket(sale)
            } else if (sale.change > 0) {
              setSaved(sale)
            } else {
              toast.success(`Venta n.º ${sale.saleNumber} guardada sin ticket. El stock ya se descontó.`)
              newSale()
            }
          }}
        />
      )}

      {scale && (
        <ScaleItemDialog
          label={scale.label}
          repeated={scale.repeated}
          onCancel={() => {
            setScale(null)
            focusScan()
          }}
          onAdd={(item) => {
            const problem = mixError(lines, item.product.id, 'manual')
            if (problem) {
              setMessage({ tone: 'error', text: problem })
            } else {
              dispatch({ type: 'addManual', ...item })
              setMessage(null)
              void checkStock(item.product, cartQuantity(lines, item.product.id) + item.quantity)
            }
            setScale(null)
            focusScan()
          }}
        />
      )}

      {freeOpen && (
        <FreeItemDialog
          onCancel={() => {
            setFreeOpen(false)
            focusScan()
          }}
          onAdd={(item) => {
            dispatch({ type: 'addFree', ...item })
            setFreeOpen(false)
            setMessage(null)
            focusScan()
          }}
        />
      )}

      {ticket && <SaleTicket sale={ticket} registerName={session.cash_register_name} onNext={newSale} />}
      {saved && <SaleSavedNotice sale={saved} onNext={newSale} />}

      <ConfirmDialog
        open={confirmClear}
        title="Vaciar el carrito"
        confirmLabel="Vaciar"
        tone="danger"
        onCancel={() => setConfirmClear(false)}
        onConfirm={() => {
          setConfirmClear(false)
          newSale()
        }}
      >
        Se quitan los {lines.length} productos del carrito. No se registra ninguna venta.
      </ConfirmDialog>

      {closing && <CloseSessionDialog session={session} onCancel={() => setClosing(false)} onClosed={onLeave} />}
    </>
  )
}

function QuantityInput({
  label,
  value,
  integer,
  unit,
  onChange,
}: {
  label: string
  value: number
  integer: boolean
  unit: string
  onChange: (quantity: number) => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const shown = draft ?? String(value).replace('.', ',')
  const commit = () => {
    if (draft === null) return
    const n = parseDecimalInput(draft)
    if (n !== null && n > 0 && (!integer || Number.isInteger(n))) onChange(n)
    setDraft(null)
  }
  return (
    <span className={styles.qty}>
      {integer && (
        <Button size="sm" variant="ghost" aria-label={`Restar uno: ${label}`} onClick={() => onChange(value - 1)}>
          −
        </Button>
      )}
      <input
        className={`input ${styles.qtyInput}`}
        inputMode="decimal"
        aria-label={`${label} (${unit})`}
        value={shown}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            commit()
            focusScan()
          }
        }}
      />
      {integer && (
        <Button size="sm" variant="ghost" aria-label={`Sumar uno: ${label}`} onClick={() => onChange(value + 1)}>
          +
        </Button>
      )}
    </span>
  )
}

/**
 * Precio unitario con IVA de la línea (P-88): cualquier usuario lo puede cambiar en la caja. Vacío o igual al de
 * Zahuy vuelve al precio de Zahuy. Con precio cambiado la línea no lleva descuento por cantidad.
 */
function PriceInput({
  label,
  catalog,
  edited,
  onChange,
  onError,
}: {
  label: string
  catalog: number
  edited: number | null
  onChange: (unitPrice: number | null) => void
  onError: (text: string) => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const shown = draft ?? toMoneyInput(edited ?? catalog)
  const commit = () => {
    if (draft === null) return
    setDraft(null)
    if (draft.trim() === '') return onChange(null)
    const amount = parseAmount(draft)
    if (amount.value === null) return onError(amount.error ?? 'Precio inválido.')
    onChange(amount.value === catalog ? null : amount.value)
  }
  return (
    <span className={styles.discount}>
      <span className={styles.discountField}>
        $
        <input
          className={`input ${styles.priceInput}`}
          inputMode="decimal"
          aria-label={label}
          value={shown}
          onFocus={(e) => e.target.select()}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              commit()
              focusScan()
            }
            if (e.key === 'Escape') setDraft(null)
          }}
        />
      </span>
      {edited !== null && (
        <button type="button" className={styles.discountReset} onClick={() => onChange(null)}>
          De Zahuy: {formatMoney(catalog)}
        </button>
      )}
    </span>
  )
}

const toMoneyInput = (n: number) => n.toFixed(2).replace('.', ',')

function DiscountInput({
  label,
  applied,
  suggested,
  isCustom,
  rule,
  onChange,
  onError,
}: {
  label: string
  applied: number
  suggested: number
  isCustom: boolean
  rule: DiscountRule
  onChange: (percent: number | null) => void
  onError: (text: string) => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const shown = draft ?? String(applied).replace('.', ',')
  const commit = () => {
    if (draft === null) return
    setDraft(null)
    // Vacío: vuelve al sugerido.
    if (draft.trim() === '') return onChange(null)
    const n = parseDecimalInput(draft)
    const problem = n === null ? 'El descuento no es un número.' : discountError(n, rule)
    if (problem || n === null) return onError(problem ?? '')
    onChange(n === suggested ? null : n)
  }
  return (
    <span className={styles.discount}>
      <span className={styles.discountField}>
        <input
          className={`input ${styles.discountInput}`}
          inputMode="decimal"
          aria-label={`${label} (%)`}
          value={shown}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              commit()
              focusScan()
            }
          }}
        />
        %
      </span>
      {isCustom ? (
        <button type="button" className={styles.discountReset} onClick={() => onChange(null)}>
          Sugerido: {String(suggested).replace('.', ',')} %
        </button>
      ) : (
        suggested > 0 && <span className={styles.muted}>Sugerido</span>
      )}
    </span>
  )
}
