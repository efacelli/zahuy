// Lógica de `arca-padron` (contrato §25): consulta la constancia de inscripción de ARCA (`ws_sr_constancia_inscripcion`,
// método getPersona_v2) por el CUIT del comprador y devuelve SOLO lo que hace falta para la factura: nombre o razón social,
// domicilio fiscal, estado de la clave y una sugerencia de condición frente al IVA.
// Fuentes: manual del desarrollador V.4.1 y el WSDL publicado por ARCA (namespace http://a5.soap.ws.server.puc.sr/,
// elementos sin calificar, soapAction vacío).
// Reglas: nunca se devuelve el XML crudo ni impuestos o actividades; nunca se registra el CUIT ni los datos de la persona.
import { ArcaError, parseSoapFault, unescapeXml, xmlTag, xmlTags, type TicketDeAcceso } from '../arca-homologacion/arca.ts'

export const PADRON_SERVICE = 'ws_sr_constancia_inscripcion'

/** IDs de impuestos del padrón que se usan para sugerir la condición (manual V.4.1). */
const IMPUESTO_IVA = '30'
const IMPUESTO_MONOTRIBUTO = '20'
/** Condiciones frente al IVA del receptor (FEParamGetCondicionIvaReceptor). */
const CONDICION = { RESPONSABLE_INSCRIPTO: 1, MONOTRIBUTO: 6 } as const

export type PadronFound = {
  found: true
  personType: 'FISICA' | 'JURIDICA' | null
  name: string | null
  address: string | null
  /** ACTIVO o INACTIVO, como lo informa ARCA. */
  keyState: string | null
  vat: { suggestedConditionId: number | null; basis: 'iva' | 'monotributo' | null }
}
export type PadronNotFound = { found: false; message: string }
export type PadronResult = PadronFound | PadronNotFound

/** CUIT/CUIL: 11 dígitos con el dígito verificador correcto. */
export function isValidCuit(cuit: string): boolean {
  if (!/^\d{11}$/.test(cuit)) return false
  const weights = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2]
  const sum = weights.reduce((acc, w, i) => acc + w * Number(cuit[i]), 0)
  const rest = 11 - (sum % 11)
  const check = rest === 11 ? 0 : rest === 10 ? -1 : rest
  return check === Number(cuit[10])
}

export function buildPersonaSoap(args: { token: string; sign: string; cuitRepresentada: string; idPersona: string }): string {
  const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return (
    '<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:a5="http://a5.soap.ws.server.puc.sr/">' +
    '<soapenv:Header/><soapenv:Body><a5:getPersona_v2>' +
    `<token>${esc(args.token)}</token><sign>${esc(args.sign)}</sign>` +
    `<cuitRepresentada>${args.cuitRepresentada}</cuitRepresentada><idPersona>${args.idPersona}</idPersona>` +
    '</a5:getPersona_v2></soapenv:Body></soapenv:Envelope>'
  )
}

/** Texto de un elemento, sin espacios sobrantes ni saltos de línea; null si falta o está vacío. */
function text(xml: string | null, tag: string): string | null {
  if (xml === null) return null
  const raw = xmlTag(xml, tag)
  if (raw === null) return null
  const clean = unescapeXml(raw).replace(/\s+/g, ' ').trim()
  return clean === '' ? null : clean
}

function cut(value: string | null, max: number): string | null {
  if (value === null) return null
  return value.length > max ? value.slice(0, max).trim() : value
}

/** «Apellido Nombre» de una persona física o la razón social de una jurídica (hasta 100 caracteres). */
export function personName(general: string): string | null {
  const razonSocial = text(general, 'razonSocial')
  if (razonSocial) return cut(razonSocial, 100)
  const full = [text(general, 'apellido'), text(general, 'nombre')].filter(Boolean).join(' ')
  return cut(full === '' ? null : full, 100)
}

/** «dirección, localidad, provincia (CP)», omitiendo lo que falte (hasta 160 caracteres). */
export function fiscalAddress(general: string): string | null {
  const domicilio = xmlTag(general, 'domicilioFiscal')
  if (domicilio === null) return null
  const parts = [text(domicilio, 'direccion'), text(domicilio, 'localidad'), text(domicilio, 'descripcionProvincia')].filter(
    (p): p is string => p !== null,
  )
  const cp = text(domicilio, 'codPostal')
  let address = parts.join(', ')
  if (cp) address = address === '' ? `CP ${cp}` : `${address} (${cp})`
  return cut(address === '' ? null : address, 160)
}

/** ¿Tiene ese impuesto activo (estado AC) en ese bloque? */
function activeTax(block: string | null, id: string): boolean {
  if (block === null) return false
  return xmlTags(block, 'impuesto').some((imp) => text(imp, 'idImpuesto') === id && text(imp, 'estadoImpuesto') === 'AC')
}

/**
 * Sugerencia de condición frente al IVA (P-82): IVA activo -> responsable inscripto; monotributo -> monotributo; si no se
 * puede decidir de manera unívoca, null (la elige quien factura). IVA exento queda sin sugerencia hasta confirmar en
 * homologación su identificador de impuesto.
 */
export function suggestVat(personaXml: string): PadronFound['vat'] {
  const general = xmlTag(personaXml, 'datosRegimenGeneral')
  const mono = xmlTag(personaXml, 'datosMonotributo')
  const iva = activeTax(general, IMPUESTO_IVA)
  const monotributo = activeTax(mono, IMPUESTO_MONOTRIBUTO) || (mono !== null && xmlTag(mono, 'categoriaMonotributo') !== null)
  if (iva && !monotributo) return { suggestedConditionId: CONDICION.RESPONSABLE_INSCRIPTO, basis: 'iva' }
  if (monotributo && !iva) return { suggestedConditionId: CONDICION.MONOTRIBUTO, basis: 'monotributo' }
  return { suggestedConditionId: null, basis: null }
}

/** Interpreta la respuesta de getPersona_v2. Un SOAP Fault de «no existe» es «no encontrado»; los demás, errores. */
export function parsePersonaResponse(xml: string): PadronResult {
  const fault = parseSoapFault(xml)
  if (fault) {
    if (/no existe persona/i.test(fault.message)) return { found: false, message: 'ARCA no tiene una persona con ese CUIT.' }
    if (/autoriz|token|sign|cuitRepresentada/i.test(fault.message)) {
      throw new ArcaError('PADRON_NOT_AUTHORIZED', 'El servicio de padrón no está autorizado para este certificado')
    }
    throw new ArcaError('PADRON_ERROR', 'ARCA respondió con un error al consultar el padrón')
  }
  const persona = xmlTag(xml, 'personaReturn')
  if (persona === null) throw new ArcaError('PADRON_BAD_RESPONSE', 'Respuesta del padrón sin personaReturn')
  const general = xmlTag(persona, 'datosGenerales')
  if (general === null) {
    const error = xmlTag(persona, 'errorConstancia')
    const message = error ? xmlTags(error, 'error').map((e) => unescapeXml(e).trim()).filter(Boolean)[0] : null
    // El mensaje de ARCA no trae datos de la persona; se recorta igual por las dudas.
    return { found: false, message: cut(message ?? 'ARCA no devolvió la constancia de ese CUIT.', 200)! }
  }
  const tipo = text(general, 'tipoPersona')
  return {
    found: true,
    personType: tipo === 'FISICA' || tipo === 'JURIDICA' ? tipo : null,
    name: personName(general),
    address: fiscalAddress(general),
    keyState: text(general, 'estadoClave'),
    vat: suggestVat(persona),
  }
}

export type PadronDeps = {
  /** Ticket de acceso del servicio del padrón (guardado en la base o pedido a WSAA). */
  ticket(): Promise<TicketDeAcceso>
  /** POST SOAP al padrón; devuelve el XML. */
  call(soap: string): Promise<string>
  /** CUIT del comercio (el que figura en el certificado). */
  cuitRepresentada: string
}

export async function lookupPersona(deps: PadronDeps, cuit: string): Promise<PadronResult> {
  if (!isValidCuit(cuit)) throw new ArcaError('INVALID_CUIT', 'El CUIT no es válido')
  let ticket: TicketDeAcceso
  try {
    ticket = await deps.ticket()
  } catch (error) {
    // WSAA rechaza el pedido de ticket si el certificado no tiene autorizado este servicio.
    if (error instanceof ArcaError && /notAuthorized|cms\.cert|no.*autoriz/i.test(`${error.code} ${error.message}`)) {
      throw new ArcaError('PADRON_NOT_AUTHORIZED', 'El servicio de padrón no está autorizado para este certificado')
    }
    throw error
  }
  const xml = await deps.call(buildPersonaSoap({ token: ticket.token, sign: ticket.sign, cuitRepresentada: deps.cuitRepresentada, idPersona: cuit }))
  return parsePersonaResponse(xml)
}
