import { zodResolver } from '@hookform/resolvers/zod'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { useForm, useWatch } from 'react-hook-form'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { ConfirmDialog } from '../../components/ui/ConfirmDialog'
import { FormField } from '../../components/ui/FormField'
import { describedBy } from '../../components/ui/form-field-ids'
import { Icon } from '../../components/ui/Icon'
import { barcodeWarning } from '../../domain/barcode'
import { SALE_UNIT_LABEL, SALE_UNITS, formatQuantity } from '../../domain/units'
import {
  VAT_RATES,
  formatVatRate,
  marginPercent,
  priceWithVatPreview,
  salePriceFromFinal,
  salePriceFromMargin,
  toDecimalInput,
} from '../../domain/vat'
import { formatDate, todayInAppTimeZone } from '../../lib/dates'
import { formatMoney } from '../../lib/format'
import { newIdempotencyKey } from '../../lib/idempotency'
import { parseDecimalInput } from '../../lib/numbers'
import { enterMovesToNextField } from '../../lib/focus-next'
import { useSupabase } from '../../lib/supabase-context'
import {
  createProduct,
  productErrorMessage,
  toCreateProductParams,
  toUpdateProductPayload,
  updateProduct,
  type CreatedProduct,
} from './api'
import { usePermissions } from '../auth/useProfile'
import { CatalogCombobox } from './CatalogCombobox'
import { adjustStockTo, fetchStockInfo } from './stock-adjust'
import {
  emptyProductForm,
  productFormSchema,
  productFormWarnings,
  type ProductFormOutput,
  type ProductFormValues,
} from './product-form-schema'
import styles from './ProductForm.module.css'

/** Producto a editar: su id, su SKU (solo lectura) y los valores actuales. */
export interface EditingProduct {
  id: string
  sku: string
  values: ProductFormValues
}

interface ProductFormProps {
  onCancel: () => void
  /** Alta: se llama con el producto creado (trae el SKU asignado por la base). */
  onCreated?: (product: CreatedProduct) => void
  /** Edición: si se indica, el formulario edita ese producto en lugar de crear uno. */
  editing?: EditingProduct
  onSaved?: (product: CreatedProduct) => void
  /** Alta: código de barras ya leído con el lector (llega desde `?codigo=`). */
  initialBarcode?: string
}

/**
 * Alta de producto con stock inicial opcional (contrato §8.4, `create_product`)
 * o edición de sus datos (UPDATE directo con RLS, §5.5). En la edición de un producto «Por unidades» se cargan
 * las unidades que hay: si cambian, se registra un ajuste auditable (§8.7), nunca se pisa el stock.
 */
export function ProductForm({ onCreated, onCancel, editing, onSaved, initialBarcode }: ProductFormProps) {
  const client = useSupabase()
  const queryClient = useQueryClient()
  const today = todayInAppTimeZone()
  const schema = useMemo(() => productFormSchema(today), [today])

  // Una clave por intento de alta; se conserva en los reintentos hasta que se crea el producto.
  const [idempotencyKey] = useState(newIdempotencyKey)
  const [pending, setPending] = useState<ProductFormOutput | null>(null)
  const [serverError, setServerError] = useState<string | null>(null)
  // Unidades que hay (edición «Por unidades»): texto del campo, error y la clave del ajuste.
  const [stockText, setStockText] = useState<string | null>(null)
  const [stockError, setStockError] = useState<string | null>(null)
  const [stockExpiresOn, setStockExpiresOn] = useState('')
  const [stockKey] = useState(newIdempotencyKey)
  const [pendingStock, setPendingStock] = useState<{ output: ProductFormOutput; target: number } | null>(null)

  const {
    register,
    handleSubmit,
    control,
    setValue,
    formState: { errors },
  } = useForm<ProductFormValues, unknown, ProductFormOutput>({
    resolver: zodResolver(schema),
    defaultValues: editing?.values ?? { ...emptyProductForm(today), barcode: initialBarcode ?? '' },
    mode: 'onTouched',
  })

  const values = useWatch({ control }) as ProductFormValues
  /** Se compra suelto (§3): 1 unidad por caja; no se cargan ni se muestran cajas. */
  const byUnit = String(values.units_per_box ?? '').trim() === '1'
  const warnings = productFormWarnings(values, today)
  const unit = values.sale_unit ?? 'unit'
  const stockInfo = useQuery({
    queryKey: ['products', 'stock-info', editing?.id],
    queryFn: () => fetchStockInfo(client, editing!.id),
    enabled: Boolean(editing),
  })
  const editsStock = Boolean(editing) && byUnit && stockInfo.data !== undefined
  const currentStock = stockInfo.data?.stock ?? 0
  const stockValue = stockText ?? (stockInfo.data ? toDecimalInput(currentStock, 3) : '')
  const stockLabel = unit === 'unit' ? 'Unidades' : `Cantidad (${SALE_UNIT_LABEL[unit].toLowerCase()})`
  /** Unidades que quedan cargadas, o null si el texto no es válido (el error queda en stockError). */
  const parseStock = (): number | null => {
    const n = parseDecimalInput(stockValue)
    if (n === null || n < 0) return null
    if (unit === 'unit' && !Number.isInteger(n)) return null
    return n
  }
  const stockTarget = editsStock ? parseStock() : null
  const needsExpiry = editsStock && stockTarget !== null && stockTarget > currentStock && !stockInfo.data!.hasBatches
  const hasInitialStock = (values.initial_quantity ?? '').trim() !== ''
  const salePrice = parseDecimalInput(values.sale_price ?? '')
  const finalPricePreview = salePrice === null ? null : priceWithVatPreview(salePrice, Number(values.vat_rate))
  const costPrice = parseDecimalInput(values.cost_price ?? '')
  const margin = marginPercent(costPrice, salePrice)
  const canCreateCatalogs = usePermissions().manageInventory
  // Calculadora de precio (como el sistema anterior): ganancia % o precio final → precio sin IVA.
  const [priceFocus, setPriceFocus] = useState<'margin' | 'final' | null>(null)
  const [marginText, setMarginText] = useState('')
  const [finalText, setFinalText] = useState('')
  const setSalePrice = (n: number) =>
    setValue('sale_price', toDecimalInput(n, 4), { shouldValidate: true, shouldDirty: true })

  const mutation = useMutation({
    mutationFn: async ({ output, target }: { output: ProductFormOutput; target?: number }) => {
      if (!editing) return createProduct(client, toCreateProductParams(output, idempotencyKey))
      const product = await updateProduct(client, editing.id, toUpdateProductPayload(output, editing.values.scale_plu !== ''))
      if (target !== undefined && stockInfo.data) {
        await adjustStockTo(client, {
          productId: editing.id,
          current: stockInfo.data.stock,
          target,
          hasBatches: stockInfo.data.hasBatches,
          expiresOn: stockExpiresOn || null,
          idempotencyKey: stockKey,
        })
      }
      return product
    },
    onSuccess: async (product) => {
      setPending(null)
      setPendingStock(null)
      await queryClient.invalidateQueries({ queryKey: ['products'] })
      await queryClient.invalidateQueries({ queryKey: ['movements'] })
      if (editing) onSaved?.(product)
      else onCreated?.(product)
    },
    onError: (error) => {
      setPending(null)
      setPendingStock(null)
      void stockInfo.refetch()
      setServerError(productErrorMessage(error, Boolean(editing)))
    },
  })

  const onValid = (output: ProductFormOutput) => {
    setServerError(null)
    // Si afecta stock, se confirma antes (CLAUDE.md, UI).
    if (output.initial_stock) return setPending(output)
    if (editsStock) {
      if (stockTarget === null) {
        setStockError(unit === 'unit' ? 'Poné una cantidad entera, 0 o más.' : 'Poné una cantidad, 0 o más.')
        return document.getElementById('product-stock')?.focus()
      }
      if (needsExpiry && !stockExpiresOn) {
        setStockError('Poné el vencimiento: el producto todavía no tiene stock cargado.')
        return document.getElementById('product-stock_expires_on')?.focus()
      }
      if (stockTarget !== currentStock) return setPendingStock({ output, target: stockTarget })
    }
    mutation.mutate({ output })
  }

  const err = (name: keyof ProductFormValues) => errors[name]?.message
  const field = (name: keyof ProductFormValues, hint?: string) => ({
    id: `product-${name}`,
    'aria-invalid': err(name) ? true : undefined,
    'aria-describedby': describedBy(`product-${name}`, { hint, error: err(name) }),
  })

  return (
    // Delegación: el Enter de cada campo avanza al siguiente (los campos son los interactivos).
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <form className={styles.form} onSubmit={handleSubmit(onValid)} onKeyDown={enterMovesToNextField} noValidate>
      {serverError && (
        <p className={styles.serverError} role="alert">
          <Icon name="error" size={18} /> {serverError}
        </p>
      )}

      <fieldset className={styles.group}>
        <legend>Producto</legend>
        <div className={styles.grid4}>
          <FormField
            label="Código de barras"
            htmlFor="product-barcode"
            error={err('barcode')}
            hint={barcodeWarning(values.barcode ?? '') ?? undefined}
          >
            <input
              className="input"
              inputMode="numeric"
              autoComplete="off"
              placeholder="Escaneá o escribí"
              {...field('barcode')}
              {...register('barcode')}
              onKeyDown={(e) => {
                // El lector termina con Enter: pasar al nombre en lugar de enviar el formulario.
                if (e.key === 'Enter') {
                  e.preventDefault()
                  document.getElementById('product-name')?.focus()
                }
              }}
            />
          </FormField>
          <div className={styles.span3}>
            <FormField label="Nombre" htmlFor="product-name" required error={err('name')}>
              <input className="input" autoComplete="off" {...field('name')} {...register('name')} />
            </FormField>
          </div>
          <CatalogCombobox
            id="product-category_id"
            label="Categoría"
            table="categories"
            name="category_id"
            control={control}
            required
            error={err('category_id')}
            canCreate={canCreateCatalogs}
          />
          <CatalogCombobox
            id="product-brand_id"
            label="Marca"
            table="brands"
            name="brand_id"
            control={control}
            required
            error={err('brand_id')}
            canCreate={canCreateCatalogs}
          />
          <CatalogCombobox
            id="product-supplier_id"
            label="Proveedor"
            table="suppliers"
            name="supplier_id"
            control={control}
            required={false}
            error={err('supplier_id')}
            canCreate={canCreateCatalogs}
          />
          <FormField label="Unidad de venta" htmlFor="product-sale_unit" required error={err('sale_unit')}>
            <select className="select" {...field('sale_unit')} {...register('sale_unit')}>
              {SALE_UNITS.map((u) => (
                <option key={u} value={u}>
                  {SALE_UNIT_LABEL[u]}
                </option>
              ))}
            </select>
          </FormField>
          {(unit === 'kg' || (values.scale_plu ?? '').trim() !== '') && (
            <FormField
              label="PLU de balanza"
              htmlFor="product-scale_plu"
              error={err('scale_plu')}
              hint="Número del producto en la balanza (hasta 5 dígitos). Con él, la caja reconoce la etiqueta sola."
            >
              <input
                className="input"
                inputMode="numeric"
                autoComplete="off"
                placeholder="Ej. 5"
                {...field('scale_plu', 'hint')}
                {...register('scale_plu')}
              />
            </FormField>
          )}
        </div>
        <details className={styles.more} open={Boolean(values.description)}>
          <summary>Descripción (opcional)</summary>
          <FormField label="Descripción" htmlFor="product-description" error={err('description')}>
            <textarea className="textarea" rows={2} {...field('description')} {...register('description')} />
          </FormField>
        </details>
        {editing && <p className={styles.groupHelp}>SKU {editing.sku} (lo asignó el sistema; no se cambia).</p>}
      </fieldset>

      <fieldset className={styles.group}>
        <legend>Precios</legend>
        <div className={styles.grid4}>
          <FormField label="Costo (sin IVA)" htmlFor="product-cost_price" required error={err('cost_price')}>
            <input className="input" inputMode="decimal" autoComplete="off" placeholder="0,00" {...field('cost_price')} {...register('cost_price')} />
          </FormField>
          <FormField label="Ganancia %" htmlFor="product-margin" hint="Calcula el precio desde el costo.">
            <input
              id="product-margin"
              className="input"
              inputMode="decimal"
              autoComplete="off"
              placeholder="Ej. 35"
              value={priceFocus === 'margin' ? marginText : margin === null ? '' : toDecimalInput(margin, 2)}
              onFocus={() => {
                setPriceFocus('margin')
                setMarginText(margin === null ? '' : toDecimalInput(margin, 2))
              }}
              onBlur={() => setPriceFocus(null)}
              onChange={(e) => {
                setMarginText(e.target.value)
                const pct = parseDecimalInput(e.target.value)
                if (pct !== null && costPrice !== null && costPrice > 0) setSalePrice(salePriceFromMargin(costPrice, pct))
              }}
            />
          </FormField>
          <FormField label="Precio final (con IVA)" htmlFor="product-final_price" hint="El de góndola; calcula el precio sin IVA.">
            <input
              id="product-final_price"
              className="input"
              inputMode="decimal"
              autoComplete="off"
              placeholder="0,00"
              value={priceFocus === 'final' ? finalText : finalPricePreview === null ? '' : toDecimalInput(finalPricePreview, 2)}
              onFocus={() => {
                setPriceFocus('final')
                setFinalText(finalPricePreview === null ? '' : toDecimalInput(finalPricePreview, 2))
              }}
              onBlur={() => setPriceFocus(null)}
              onChange={(e) => {
                setFinalText(e.target.value)
                const final = parseDecimalInput(e.target.value)
                if (final !== null && final >= 0) setSalePrice(salePriceFromFinal(final, Number(values.vat_rate)))
              }}
            />
          </FormField>
          <FormField label="IVA" htmlFor="product-vat_rate" required error={err('vat_rate')}>
            <select className="select" {...field('vat_rate')} {...register('vat_rate')}>
              {VAT_RATES.map((r) => (
                <option key={r} value={String(r)}>
                  {formatVatRate(r)}
                </option>
              ))}
            </select>
          </FormField>
          <FormField
            label="Precio de venta (sin IVA)"
            htmlFor="product-sale_price"
            required
            error={err('sale_price')}
            hint="Es el que se guarda; el final lo calcula el sistema."
          >
            <input className="input" inputMode="decimal" autoComplete="off" placeholder="0,00" {...field('sale_price')} {...register('sale_price')} />
          </FormField>
          <div className={styles.finalPrice} aria-live="polite">
            <span>Queda en góndola</span>
            <strong>{finalPricePreview === null ? '—' : formatMoney(finalPricePreview)}</strong>
          </div>
        </div>
      </fieldset>

      <fieldset className={styles.group}>
        <legend>Stock</legend>
        <div className={styles.grid4}>
          <FormField label="Stock mínimo" htmlFor="product-min_stock" error={err('min_stock')}>
            <input className="input" inputMode="decimal" autoComplete="off" {...field('min_stock')} {...register('min_stock')} />
          </FormField>
          {editsStock ? (
            <FormField label={stockLabel} htmlFor="product-stock" required error={stockError ?? undefined} hint="Las que hay ahora. Si cambian, se registra un ajuste.">
              <input
                className="input"
                id="product-stock"
                inputMode={unit === 'unit' ? 'numeric' : 'decimal'}
                autoComplete="off"
                aria-invalid={stockError ? true : undefined}
                aria-describedby={describedBy('product-stock', { hint: 'x', error: stockError ?? undefined })}
                value={stockValue}
                onChange={(e) => {
                  setStockText(e.target.value)
                  setStockError(null)
                }}
              />
            </FormField>
          ) : (
            !byUnit && (
              <FormField label="Unidades por caja" htmlFor="product-units_per_box" required error={err('units_per_box')}>
                <input className="input" inputMode="numeric" autoComplete="off" {...field('units_per_box')} {...register('units_per_box')} />
              </FormField>
            )
          )}
          {needsExpiry && (
            <FormField label="Vencimiento" htmlFor="product-stock_expires_on" required>
              <input
                type="date"
                className="input"
                id="product-stock_expires_on"
                value={stockExpiresOn}
                onChange={(e) => {
                  setStockExpiresOn(e.target.value)
                  setStockError(null)
                }}
              />
            </FormField>
          )}
          <div className={styles.checkboxField}>
            <input
              type="checkbox"
              id="product-by_unit"
              checked={byUnit}
              onChange={(e) => {
                // Por unidades = 1 por caja y sin cajas en depósito: no se muestra el desglose en cajas.
                const opts = { shouldDirty: true, shouldValidate: true }
                if (e.target.checked) {
                  setValue('units_per_box', '1', opts)
                  setValue('boxes_quantity', '0', opts)
                } else {
                  setValue('units_per_box', '12', opts)
                }
              }}
            />
            <label htmlFor="product-by_unit">Por unidades (sin cajas)</label>
          </div>
          {!byUnit && (
            <FormField label="Cajas en depósito" htmlFor="product-boxes_quantity" error={err('boxes_quantity')}>
              <input className="input" inputMode="numeric" autoComplete="off" {...field('boxes_quantity')} {...register('boxes_quantity')} />
            </FormField>
          )}
          <div className={styles.checkboxField}>
            <input type="checkbox" id="product-is_active" {...register('is_active')} />
            <label htmlFor="product-is_active">Producto activo</label>
          </div>
        </div>
        {!editing && (
          <>
            <p className={styles.groupHelp}>
              Stock inicial (opcional): si ya hay mercadería, se crea el primer lote. Si no, dejalo vacío y cargalo
              después con «Ingresar mercadería» en la ficha del producto.
            </p>
            <div className={styles.grid4}>
              <FormField
                label={`Cantidad inicial (${SALE_UNIT_LABEL[unit].toLowerCase()})`}
                htmlFor="product-initial_quantity"
                error={err('initial_quantity')}
              >
                <input className="input" inputMode="decimal" autoComplete="off" {...field('initial_quantity')} {...register('initial_quantity')} />
              </FormField>
              <FormField label="Fecha de ingreso" htmlFor="product-received_on" required={hasInitialStock} error={err('received_on')}>
                <input type="date" className="input" max={today} {...field('received_on')} {...register('received_on')} />
              </FormField>
              <FormField label="Vencimiento" htmlFor="product-expires_on" required={hasInitialStock} error={err('expires_on')}>
                <input type="date" className="input" {...field('expires_on')} {...register('expires_on')} />
              </FormField>
              <FormField label="Número de lote" htmlFor="product-batch_number" error={err('batch_number')}>
                <input className="input" autoComplete="off" {...field('batch_number')} {...register('batch_number')} />
              </FormField>
            </div>
          </>
        )}
      </fieldset>

      {warnings.length > 0 && (
        <ul className={styles.warnings} aria-label="Advertencias">
          {warnings.map((w) => (
            <li key={w}>
              <Badge tone="warning">Revisar</Badge> {w}
            </li>
          ))}
        </ul>
      )}

      <div className={styles.actions}>
        <Button onClick={onCancel} disabled={mutation.isPending}>
          Cancelar
        </Button>
        <Button type="submit" variant="primary" loading={mutation.isPending && !pending}>
          {editing ? 'Guardar cambios' : 'Guardar producto'}
        </Button>
      </div>

      <ConfirmDialog
        open={pendingStock !== null}
        title="Confirmar cambio de stock"
        confirmLabel="Guardar y ajustar stock"
        busy={mutation.isPending}
        onConfirm={() => pendingStock && mutation.mutate(pendingStock)}
        onCancel={() => setPendingStock(null)}
      >
        {pendingStock && (
          <>
            <p>
              {stockLabel}: <strong>{formatQuantity(currentStock, unit)}</strong> →{' '}
              <strong>{formatQuantity(pendingStock.target, unit)}</strong>
            </p>
            <p>
              Se registra un ajuste de {pendingStock.target > currentStock ? '+' : '−'}
              {formatQuantity(Math.abs(pendingStock.target - currentStock), unit)} con el motivo «Conteo desde Editar
              producto», y queda en Movimientos de stock.
            </p>
          </>
        )}
      </ConfirmDialog>

      <ConfirmDialog
        open={pending !== null}
        title="Confirmar alta con stock"
        confirmLabel="Crear producto e ingresar stock"
        busy={mutation.isPending}
        onConfirm={() => pending && mutation.mutate({ output: pending })}
        onCancel={() => setPending(null)}
      >
        {pending?.initial_stock && (
          <dl className={styles.summary}>
            <dt>Producto</dt>
            <dd>{pending.name}</dd>
            <dt>Ingreso</dt>
            <dd>{formatQuantity(pending.initial_stock.quantity, pending.sale_unit)}</dd>
            <dt>Fecha de ingreso</dt>
            <dd>{formatDate(pending.initial_stock.received_on)}</dd>
            <dt>Vencimiento</dt>
            <dd>{formatDate(pending.initial_stock.expires_on)}</dd>
            <dt>Precio sin IVA</dt>
            <dd>{formatMoney(pending.sale_price)}</dd>
            <dt>Precio final (estimado)</dt>
            <dd>{formatMoney(priceWithVatPreview(pending.sale_price, pending.vat_rate))}</dd>
          </dl>
        )}
      </ConfirmDialog>
    </form>
  )
}
