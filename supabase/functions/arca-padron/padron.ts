// Consulta de los datos de una persona en el padrón de ARCA (contrato §25): servicio `ws_sr_constancia_inscripcion`,
// método `getPersona_v2`. La lógica vive acá, sin Deno ni variables de entorno: recibe sus dependencias y se prueba con
// simulaciones (padron_test.ts).
//
// Reglas (CLAUDE.md y §25):
//  - Devuelve solo lo que necesita la factura: nombre o razón social, domicilio fiscal, estado de la clave y una SUGERENCIA de
//    condición frente al IVA. Nunca el XML crudo, ni impuestos, ni actividades.
//  - No imprime ni guarda el CUIT consultado ni lo devuelto. Cada consulta deja una fila en `padron_lookups` (quién, cuándo y
//    resultado) por `fiscal_padron_lookup_log`.
//  - La condición frente al IVA es una ayuda: el padrón informa impuestos, no la condición (P-82).
import {
  ArcaError,
  parseSoapFault,
  unescapeXml,
  xmlTag,
  xmlTags,
  type ArcaEnvironment,
  type TicketDeAcceso,
} from '../arca-homologacion/arca.ts'
import { getTicket } from '../arca-emitir/emitir.ts'

/** ID del servicio en WSAA y en el Administrador de Relaciones. */
export const PADRON_SERVICE = 'ws_sr_constancia_inscripcion'

/**
 * Direcciones del servicio. La de homologación que figura en el manual V.4.1 (`awshomo.arca.gob.ar`) no resuelve:
 * se usa la de `afip.gov.ar`, probada el 2026-12-02. La de producción resuelve pero está SIN PROBAR (§25.2).
 */
export const PADRON_URLS: Record<ArcaEnvironment, string> = {
  homologacion: 'https://awshomo.afip.gov.ar/sr-padron/webservices/personaServiceA5',
  produccion: 'https://aws.arca.gob.ar/sr-padron/webservices/personaServiceA5',
}

const NS = 'http://a5.soap.ws.server.puc.sr/'
const NAME_MAX = 100
const ADDRESS_MAX = 160

/** Identificadores de impuesto del padrón que el manual documenta (IVA = 30, monotributo = 20). */
const IMPUESTO_IVA = '30'
const IMPUESTO_MONOTRIBUTO = '20'
/** Estado «activo» de un impuesto. */
const ACTIVO = 'AC'

/** Condición frente al IVA del receptor, según ARCA (§22.7, P-65). */
export const CONDICION = { RESPONSABLE_INSCRIPTO: 1, EXENTO: 4, MONOTRIBUTO: 6 } as const

export type SuggestedBasis = 'iva_activo' | 'monotributo' | 'iva_exento' | 'ambiguo' | 'ninguno'

export type PadronFound = {
  found: true
  cuit: string
  personType: string
  name: string | null
  address: string | null
  keyState: string
  vat: { suggestedConditionId: 1 | 4 | 6 | null; basis: SuggestedBasis }
}
export type PadronNotFound = { found: false; message: string }
export type PadronResult = PadronFound | PadronNotFound

// ---------------------------------------------------------------------------
// CUIT
// ---------------------------------------------------------------------------

/** 11 dígitos y dígito verificador correcto (módulo 11 con los pesos de ARCA). */
export function isValidCuit(value: string): boolean {
  if (!/^\d{11}$/.test(value)) return false
  const weights = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2]
  const sum = weights.reduce((total, weight, i) => total + weight * Number(value[i]), 0)
  const remainder = 11 - (sum % 11)
  const check = remainder === 11 ? 0 : remainder
  return check !== 10 && check === Number(value[10])
}

// ---------------------------------------------------------------------------
// Pedido y respuesta SOAP
// ---------------------------------------------------------------------------

export function buildGetPersonaSoap(args: { token: string; sign: string; cuitRepresentada: string; idPersona: string }): string {
  if (!isValidCuit(args.cuitRepresentada) || !isValidCuit(args.idPersona)) throw new ArcaError('INVALID_CUIT', 'CUIT inválido')
  // Token y firma son base64: solo letras, dígitos y +/=.
  if (!/^[A-Za-z0-9+/=\s]+$/.test(args.token) || !/^[A-Za-z0-9+/=\s]+$/.test(args.sign)) {
    throw new ArcaError('INVALID_TICKET', 'El ticket de acceso tiene caracteres inválidos')
  }
  return (
    `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:a5="${NS}"><soapenv:Header/><soapenv:Body>` +
    `<a5:getPersona_v2><token>${args.token}</token><sign>${args.sign}</sign>` +
    `<cuitRepresentada>${args.cuitRepresentada}</cuitRepresentada><idPersona>${args.idPersona}</idPersona>` +
    `</a5:getPersona_v2></soapenv:Body></soapenv:Envelope>`
  )
}

/** Mensaje de ARCA sin números largos (podrían ser un CUIT) y acotado. */
function safeMessage(text: string | null): string {
  return unescapeXml(text ?? '')
    .replace(/\s+/g, ' ')
    .replace(/\d{8,}/g, '<n>')
    .trim()
    .slice(0, 200)
}

const clean = (value: string | null): string | null => {
  const text = unescapeXml(value ?? '').replace(/\s+/g, ' ').trim()
  return text === '' ? null : text
}

function limit(value: string | null, max: number): string | null {
  if (value === null) return null
  return value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`
}

/** «Apellido Nombre» de una persona física, o la razón social; lo que haya. */
export function personName(general: string): string | null {
  const razon = clean(xmlTag(general, 'razonSocial'))
  const apellido = clean(xmlTag(general, 'apellido'))
  const nombre = clean(xmlTag(general, 'nombre'))
  const person = [apellido, nombre].filter((x): x is string => x !== null).join(' ')
  const type = (clean(xmlTag(general, 'tipoPersona')) ?? '').toUpperCase()
  const name = type === 'JURIDICA' ? (razon ?? (person || null)) : person || razon
  return limit(name || null, NAME_MAX)
}

/** «Dirección, localidad, provincia (CP)», omitiendo lo que falte. */
export function personAddress(general: string): string | null {
  const domicilio = xmlTag(general, 'domicilioFiscal')
  if (domicilio === null) return null
  const parts = [clean(xmlTag(domicilio, 'direccion')), clean(xmlTag(domicilio, 'localidad')), clean(xmlTag(domicilio, 'descripcionProvincia'))].filter(
    (x): x is string => x !== null,
  )
  const postal = clean(xmlTag(domicilio, 'codPostal'))
  const text = `${parts.join(', ')}${postal ? ` (${postal})` : ''}`.trim()
  return limit(text === '' ? null : text, ADDRESS_MAX)
}

/**
 * Sugerencia de condición frente al IVA (P-82, respondida por el contador): inscripto en IVA → responsable inscripto;
 * monotributo → monotributista; IVA exento → exento. Si no se puede decidir de manera unívoca, `null`: la elige quien factura.
 * El identificador del impuesto «IVA exento» no figura en el manual: se reconoce por su descripción y, si ARCA la escribe
 * distinta, no hay sugerencia (nunca una equivocada).
 */
export function suggestVat(xml: string): PadronFound['vat'] {
  const impuestos = (block: string | null) =>
    block === null
      ? []
      : xmlTags(block, 'impuesto').map((i) => ({
          id: (clean(xmlTag(i, 'idImpuesto')) ?? '').trim(),
          state: (clean(xmlTag(i, 'estadoImpuesto')) ?? '').toUpperCase(),
          description: (clean(xmlTag(i, 'descripcionImpuesto')) ?? '').toUpperCase(),
        }))
  const general = impuestos(xmlTag(xml, 'datosRegimenGeneral'))
  const mono = impuestos(xmlTag(xml, 'datosMonotributo'))
  const iva = general.some((i) => i.id === IMPUESTO_IVA && i.state === ACTIVO)
  const monotributo = mono.some((i) => i.id === IMPUESTO_MONOTRIBUTO && i.state === ACTIVO)
  const exento = general.some((i) => i.state === ACTIVO && /\bIVA\b.*\bEXENT/.test(i.description))
  const matches = [iva, monotributo, exento].filter(Boolean).length
  if (matches > 1) return { suggestedConditionId: null, basis: 'ambiguo' }
  if (iva) return { suggestedConditionId: CONDICION.RESPONSABLE_INSCRIPTO, basis: 'iva_activo' }
  if (monotributo) return { suggestedConditionId: CONDICION.MONOTRIBUTO, basis: 'monotributo' }
  if (exento) return { suggestedConditionId: CONDICION.EXENTO, basis: 'iva_exento' }
  return { suggestedConditionId: null, basis: 'ninguno' }
}

/** Una falta de autorización del servicio, venga de WSAA o del propio servicio. */
export function isNotAuthorized(code: string, message: string): boolean {
  return /notAuthorized/i.test(code) || /no\s+(esta|está)\s+autorizad|no\s+tiene\s+autoriz|no\s+autorizad/i.test(message)
}

export function parsePersonaResponse(xml: string, cuit: string): PadronResult {
  const fault = parseSoapFault(xml)
  if (fault) {
    throw new ArcaError(isNotAuthorized(fault.code, fault.message) ? 'PADRON_NOT_AUTHORIZED' : 'PADRON_UNAVAILABLE', 'El padrón de ARCA devolvió un error')
  }
  const result = xmlTag(xml, 'personaReturn')
  if (result === null) throw new ArcaError('PADRON_UNAVAILABLE', 'Respuesta del padrón sin personaReturn')
  const general = xmlTag(result, 'datosGenerales')
  const error = xmlTag(result, 'errorConstancia')
  if (general === null) {
    return { found: false, message: safeMessage(error === null ? null : xmlTag(error, 'error')) || 'El padrón no tiene datos de ese CUIT' }
  }
  return {
    found: true,
    cuit,
    personType: (clean(xmlTag(general, 'tipoPersona')) ?? '').toUpperCase(),
    name: personName(general),
    address: personAddress(general),
    keyState: (clean(xmlTag(general, 'estadoClave')) ?? '').toUpperCase(),
    vat: suggestVat(result),
  }
}

/** Llama a `getPersona_v2`. Solo habla con las direcciones de ARCA de arriba. */
export async function callPersona(
  args: { token: string; sign: string; cuitRepresentada: string; idPersona: string; environment: ArcaEnvironment },
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const url = PADRON_URLS[args.environment]
  if (!Object.values(PADRON_URLS).includes(url)) throw new ArcaError('URL_NOT_ALLOWED', 'Dirección de ARCA no permitida')
  let response: Response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '' },
      body: buildGetPersonaSoap(args),
      signal: AbortSignal.timeout(20_000),
    })
  } catch (error) {
    if (error instanceof ArcaError) throw error
    throw new ArcaError('PADRON_UNAVAILABLE', 'No se pudo hablar con el padrón de ARCA')
  }
  const text = await response.text()
  // Un SOAP Fault llega con HTTP 500: el parser lo convierte en el error que corresponda.
  if (!response.ok && !text.includes('faultstring')) throw new ArcaError('PADRON_UNAVAILABLE', `El padrón respondió HTTP ${response.status}`)
  return text
}

// ---------------------------------------------------------------------------
// Consulta completa
// ---------------------------------------------------------------------------

export interface PadronDeps {
  environment: ArcaEnvironment
  /** CUIT del comercio (el que representa): sale de los secretos de la función. */
  cuit: string
  rpc<T>(name: string, args: Record<string, unknown>): Promise<T>
  arca: {
    login(): Promise<TicketDeAcceso>
    persona(ticket: TicketDeAcceso, idPersona: string): Promise<string>
  }
}

export type Outcome = 'found' | 'not_found' | 'error'

async function logLookup(deps: PadronDeps, userId: string, outcome: Outcome): Promise<void> {
  try {
    await deps.rpc('fiscal_padron_lookup_log', { p_user_id: userId, p_outcome: outcome })
  } catch {
    // El registro no frena a quien factura (y si la base todavía no lo tiene, tampoco). Nunca se imprime el motivo.
  }
}

/** Consulta el padrón por CUIT para quien pidió el dato (`userId`) y deja constancia de la consulta. */
export async function lookupPadron(deps: PadronDeps, input: { cuit: string; userId: string }): Promise<PadronResult> {
  if (!isValidCuit(input.cuit)) throw new ArcaError('INVALID_CUIT', 'El CUIT debe tener 11 dígitos y un dígito verificador válido')
  let result: PadronResult
  try {
    let ticket: TicketDeAcceso
    try {
      ticket = await getTicket(deps, deps.environment, PADRON_SERVICE)
    } catch (error) {
      if (error instanceof ArcaError && isNotAuthorized(error.code, error.message)) {
        throw new ArcaError('PADRON_NOT_AUTHORIZED', 'El servicio de padrón no está autorizado para este certificado')
      }
      throw error
    }
    result = parsePersonaResponse(await deps.arca.persona(ticket, input.cuit), input.cuit)
  } catch (error) {
    await logLookup(deps, input.userId, 'error')
    throw error
  }
  await logLookup(deps, input.userId, result.found ? 'found' : 'not_found')
  return result
}
