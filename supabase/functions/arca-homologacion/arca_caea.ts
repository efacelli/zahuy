// Lógica pura de WSFEv1 para la contingencia con CAEA (contrato §22.6): pedir y consultar el código, informar
// lo emitido, informar "sin movimiento" y listar los puntos de venta.
//
// Fuentes (leídas el 2026-11-29): manual del desarrollador WSFEv1 v4.7 (revisión del 2026-09-01) y el WSDL de
// homologación (https://wswhomo.afip.gov.ar/wsfev1/service.asmx?WSDL), de donde sale el orden de los elementos.
// Como arca.ts: no lee variables de entorno, no imprime nada y no guarda secretos.
import {
  ArcaError,
  arcaUrls,
  parseSoapFault,
  soapPost,
  unescapeXml,
  xmlTag,
  xmlTags,
  type ArcaEnvironment,
  type CaeSolicitarArgs,
} from './arca.ts'

const WSFE_NS = 'http://ar.gov.afip.dif.FEV1/'

export type CodeMsg = { code: string; msg: string }

export type CaeaAuth = { token: string; sign: string; cuit: string; environment?: ArcaEnvironment }

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function codeMsgList(block: string | null, item: string): CodeMsg[] {
  if (!block) return []
  return xmlTags(block, item).map((entry) => ({
    code: (xmlTag(entry, 'Code') ?? '').trim(),
    msg: unescapeXml(xmlTag(entry, 'Msg') ?? '').trim(),
  }))
}

const clean = (value: string | null) => (value === null || value.trim() === '' ? null : value.trim())

function envelope(method: string, auth: CaeaAuth, body: string): string {
  if (!/^\d{11}$/.test(auth.cuit)) throw new ArcaError('INVALID_CUIT', 'El CUIT debe tener 11 dígitos')
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" ' +
    `xmlns:ar="${WSFE_NS}"><soapenv:Header/><soapenv:Body><ar:${method}>` +
    `<ar:Auth><ar:Token>${escapeXml(auth.token)}</ar:Token><ar:Sign>${escapeXml(auth.sign)}</ar:Sign>` +
    `<ar:Cuit>${auth.cuit}</ar:Cuit></ar:Auth>${body}</ar:${method}></soapenv:Body></soapenv:Envelope>`
  )
}

function resultOf(xml: string, method: string): string {
  const fault = parseSoapFault(xml)
  if (fault) throw fault
  const result = xmlTag(xml, `${method}Result`)
  if (result === null) throw new ArcaError('WSFE_BAD_RESPONSE', `Respuesta sin ${method}Result`)
  return result
}

function assertPtoVta(ptoVta: number): void {
  if (!Number.isInteger(ptoVta) || ptoVta < 1 || ptoVta > 99998) {
    throw new ArcaError('INVALID_PTO_VTA', 'El punto de venta debe estar entre 1 y 99998')
  }
}

async function call(auth: CaeaAuth, method: string, body: string, fetchImpl: typeof fetch): Promise<string> {
  return await soapPost(arcaUrls(auth.environment).wsfe, `${WSFE_NS}${method}`, envelope(method, auth, body), fetchImpl)
}

// ---------------------------------------------------------------------------
// FECAEASolicitar y FECAEAConsultar
// ---------------------------------------------------------------------------

export type CaeaPeriod = { periodo: number; orden: 1 | 2 }

function periodBody({ periodo, orden }: CaeaPeriod): string {
  const month = periodo % 100
  if (!Number.isInteger(periodo) || periodo < 200001 || periodo > 209912 || month < 1 || month > 12) {
    throw new ArcaError('INVALID_PERIOD', 'El período debe ser AAAAMM')
  }
  if (orden !== 1 && orden !== 2) throw new ArcaError('INVALID_PERIOD', 'La quincena debe ser 1 o 2')
  return `<ar:Periodo>${periodo}</ar:Periodo><ar:Orden>${orden}</ar:Orden>`
}

export type CaeaResult = {
  /** `null` si ARCA no otorgó o no tiene un código para la quincena (ver `errors`). */
  caea: string | null
  periodo: number | null
  orden: number | null
  /** AAAAMMDD */
  vigenciaDesde: string | null
  vigenciaHasta: string | null
  topeInforme: string | null
  observations: CodeMsg[]
  errors: CodeMsg[]
}

export function parseCaeaResponse(xml: string, method: 'FECAEASolicitar' | 'FECAEAConsultar'): CaeaResult {
  const result = resultOf(xml, method)
  const detail = xmlTag(result, 'ResultGet') ?? ''
  const periodo = clean(xmlTag(detail, 'Periodo'))
  const orden = clean(xmlTag(detail, 'Orden'))
  return {
    caea: clean(xmlTag(detail, 'CAEA')),
    periodo: periodo === null ? null : Number(periodo),
    orden: orden === null ? null : Number(orden),
    vigenciaDesde: clean(xmlTag(detail, 'FchVigDesde')),
    vigenciaHasta: clean(xmlTag(detail, 'FchVigHasta')),
    topeInforme: clean(xmlTag(detail, 'FchTopeInf')),
    observations: codeMsgList(xmlTag(detail, 'Observaciones'), 'Obs'),
    errors: codeMsgList(xmlTag(result, 'Errors'), 'Err'),
  }
}

export async function callCaeaSolicitar(auth: CaeaAuth, period: CaeaPeriod, fetchImpl: typeof fetch = fetch): Promise<CaeaResult> {
  return parseCaeaResponse(await call(auth, 'FECAEASolicitar', periodBody(period), fetchImpl), 'FECAEASolicitar')
}

export async function callCaeaConsultar(auth: CaeaAuth, period: CaeaPeriod, fetchImpl: typeof fetch = fetch): Promise<CaeaResult> {
  return parseCaeaResponse(await call(auth, 'FECAEAConsultar', periodBody(period), fetchImpl), 'FECAEAConsultar')
}

// ---------------------------------------------------------------------------
// FECAEARegInformativo, un comprobante por llamada
// ---------------------------------------------------------------------------

export type CaeaInformarArgs = Omit<CaeSolicitarArgs, 'token' | 'sign' | 'cuit' | 'environment' | 'cbtesAsoc'> & {
  caea: string
  /** AAAAMMDDhhmmss, hora de Argentina, de cuando se generó el comprobante. */
  generadoEn: string
}

const cents = (n: number) => Math.round(n * 100)
const money = (n: number) => (cents(n) / 100).toFixed(2)

export function buildCaeaInformarBody(args: CaeaInformarArgs): string {
  assertPtoVta(args.ptoVta)
  if (!Number.isInteger(args.cbteTipo) || args.cbteTipo < 1 || args.cbteTipo > 999) {
    throw new ArcaError('INVALID_CBTE_TIPO', 'Tipo de comprobante inválido')
  }
  if (!Number.isInteger(args.cbteNro) || args.cbteNro < 1) throw new ArcaError('INVALID_CBTE_NRO', 'Número de comprobante inválido')
  if (!/^\d{8}$/.test(args.cbteFecha)) throw new ArcaError('INVALID_DATE', 'La fecha debe ser AAAAMMDD')
  if (!/^\d{14}$/.test(args.generadoEn)) throw new ArcaError('INVALID_DATE', 'La fecha de generación debe ser AAAAMMDDhhmmss')
  if (!/^\d{14}$/.test(args.caea)) throw new ArcaError('INVALID_CAEA', 'El CAEA debe tener 14 dígitos')
  if (!Number.isInteger(args.docTipo) || args.docTipo < 0 || !Number.isInteger(args.docNro) || args.docNro < 0) {
    throw new ArcaError('INVALID_DOC', 'Documento del receptor inválido')
  }
  if (!Number.isInteger(args.receiverVatConditionId) || args.receiverVatConditionId < 1) {
    throw new ArcaError('INVALID_VAT_CONDITION', 'Falta la condición frente al IVA del receptor')
  }
  const amounts = [args.impTotal, args.impNeto, args.impIva, ...args.iva.flatMap((a) => [a.baseImp, a.importe])]
  if (amounts.some((n) => !Number.isFinite(n) || n < 0 || Math.abs(n * 100 - Math.round(n * 100)) > 1e-6)) {
    throw new ArcaError('INVALID_AMOUNTS', 'Los importes deben ser positivos y de hasta 2 decimales')
  }
  const sumIva = args.iva.reduce((t, a) => t + cents(a.importe), 0)
  const sumBase = args.iva.reduce((t, a) => t + cents(a.baseImp), 0)
  if (
    args.iva.length === 0 ||
    cents(args.impNeto) + cents(args.impIva) !== cents(args.impTotal) ||
    sumIva !== cents(args.impIva) ||
    sumBase !== cents(args.impNeto)
  ) {
    throw new ArcaError('INVALID_AMOUNTS', 'Los importes no cierran: neto + IVA = total y las alícuotas deben sumar el neto y el IVA')
  }
  const alicuotas = args.iva
    .map((a) => `<ar:AlicIva><ar:Id>${a.id}</ar:Id><ar:BaseImp>${money(a.baseImp)}</ar:BaseImp><ar:Importe>${money(a.importe)}</ar:Importe></ar:AlicIva>`)
    .join('')
  return (
    '<ar:FeCAEARegInfReq><ar:FeCabReq><ar:CantReg>1</ar:CantReg>' +
    `<ar:PtoVta>${args.ptoVta}</ar:PtoVta><ar:CbteTipo>${args.cbteTipo}</ar:CbteTipo></ar:FeCabReq>` +
    '<ar:FeDetReq><ar:FECAEADetRequest><ar:Concepto>1</ar:Concepto>' +
    `<ar:DocTipo>${args.docTipo}</ar:DocTipo><ar:DocNro>${args.docNro}</ar:DocNro>` +
    `<ar:CbteDesde>${args.cbteNro}</ar:CbteDesde><ar:CbteHasta>${args.cbteNro}</ar:CbteHasta>` +
    `<ar:CbteFch>${args.cbteFecha}</ar:CbteFch><ar:ImpTotal>${money(args.impTotal)}</ar:ImpTotal>` +
    `<ar:ImpTotConc>0.00</ar:ImpTotConc><ar:ImpNeto>${money(args.impNeto)}</ar:ImpNeto>` +
    `<ar:ImpOpEx>0.00</ar:ImpOpEx><ar:ImpTrib>0.00</ar:ImpTrib><ar:ImpIVA>${money(args.impIva)}</ar:ImpIVA>` +
    '<ar:MonId>PES</ar:MonId><ar:MonCotiz>1</ar:MonCotiz>' +
    `<ar:CondicionIVAReceptorId>${args.receiverVatConditionId}</ar:CondicionIVAReceptorId>` +
    `<ar:Iva>${alicuotas}</ar:Iva><ar:CAEA>${args.caea}</ar:CAEA><ar:CbteFchHsGen>${args.generadoEn}</ar:CbteFchHsGen>` +
    '</ar:FECAEADetRequest></ar:FeDetReq></ar:FeCAEARegInfReq>'
  )
}

export type CaeaInformarResult = {
  /** `A` aceptado, `R` rechazado, o vacío si ARCA no llegó a evaluar el comprobante (ver `errors`). */
  resultado: string
  observations: CodeMsg[]
  errors: CodeMsg[]
  events: CodeMsg[]
}

export function parseCaeaInformarResponse(xml: string): CaeaInformarResult {
  const result = resultOf(xml, 'FECAEARegInformativo')
  const detail = xmlTag(result, 'FECAEADetResponse')
  return {
    // Solo cuenta el resultado del comprobante: sin detalle, ARCA no se pronunció sobre él.
    resultado: detail === null ? '' : (xmlTag(detail, 'Resultado') ?? '').trim(),
    observations: codeMsgList(detail === null ? null : xmlTag(detail, 'Observaciones'), 'Obs'),
    errors: codeMsgList(xmlTag(result, 'Errors'), 'Err'),
    events: codeMsgList(xmlTag(result, 'Events'), 'Evt'),
  }
}

export async function callCaeaInformar(auth: CaeaAuth, args: CaeaInformarArgs, fetchImpl: typeof fetch = fetch): Promise<CaeaInformarResult> {
  return parseCaeaInformarResponse(await call(auth, 'FECAEARegInformativo', buildCaeaInformarBody(args), fetchImpl))
}

// ---------------------------------------------------------------------------
// FECAEASinMovimientoInformar
// ---------------------------------------------------------------------------

export type SinMovimientoResult = { resultado: string; fechaProceso: string | null; errors: CodeMsg[]; events: CodeMsg[] }

export function parseSinMovimientoResponse(xml: string): SinMovimientoResult {
  const result = resultOf(xml, 'FECAEASinMovimientoInformar')
  return {
    resultado: (xmlTag(result, 'Resultado') ?? '').trim(),
    fechaProceso: clean(xmlTag(result, 'FchProceso')),
    errors: codeMsgList(xmlTag(result, 'Errors'), 'Err'),
    events: codeMsgList(xmlTag(result, 'Events'), 'Evt'),
  }
}

export async function callSinMovimiento(
  auth: CaeaAuth,
  args: { ptoVta: number; caea: string },
  fetchImpl: typeof fetch = fetch,
): Promise<SinMovimientoResult> {
  assertPtoVta(args.ptoVta)
  if (!/^\d{14}$/.test(args.caea)) throw new ArcaError('INVALID_CAEA', 'El CAEA debe tener 14 dígitos')
  const body = `<ar:PtoVta>${args.ptoVta}</ar:PtoVta><ar:CAEA>${args.caea}</ar:CAEA>`
  return parseSinMovimientoResponse(await call(auth, 'FECAEASinMovimientoInformar', body, fetchImpl))
}

// ---------------------------------------------------------------------------
// FEParamGetPtosVenta
// ---------------------------------------------------------------------------

export type PuntoDeVenta = { nro: number; emisionTipo: string; bloqueado: string; fechaBaja: string | null }

export function parsePtosVentaResponse(xml: string): { puntos: PuntoDeVenta[]; errors: CodeMsg[] } {
  const result = resultOf(xml, 'FEParamGetPtosVenta')
  const list = xmlTag(result, 'ResultGet') ?? ''
  return {
    puntos: xmlTags(list, 'PtoVenta').map((entry) => {
      const baja = clean(xmlTag(entry, 'FchBaja'))
      return {
        nro: Number(xmlTag(entry, 'Nro')),
        emisionTipo: unescapeXml(xmlTag(entry, 'EmisionTipo') ?? '').trim(),
        bloqueado: (xmlTag(entry, 'Bloqueado') ?? '').trim(),
        // Por las dudas, un texto "NULL" se toma como sin fecha.
        fechaBaja: baja === null || baja.toUpperCase() === 'NULL' ? null : baja,
      }
    }),
    errors: codeMsgList(xmlTag(result, 'Errors'), 'Err'),
  }
}

export async function callPtosVenta(auth: CaeaAuth, fetchImpl: typeof fetch = fetch): Promise<{ puntos: PuntoDeVenta[]; errors: CodeMsg[] }> {
  return parsePtosVentaResponse(await call(auth, 'FEParamGetPtosVenta', '', fetchImpl))
}
