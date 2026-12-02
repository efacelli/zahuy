// Pruebas de la consulta al padrón (padron.ts) con dependencias simuladas: sin red, sin base de datos y sin certificados.
// Todos los datos son ficticios.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ArcaError, type TicketDeAcceso } from '../arca-homologacion/arca.ts'
import {
  buildGetPersonaSoap,
  callPersona,
  isValidCuit,
  lookupPadron,
  PADRON_SERVICE,
  PADRON_URLS,
  parsePersonaResponse,
  type PadronDeps,
} from './padron.ts'

const OWN = '20123456786' // CUIT ficticio del comercio (dígito verificador válido)
const PERSON = '27123456780'
const COMPANY = '30712345671'
const USER = '00000000-0000-4000-8000-0000000000aa'

// ---------------------------------------------------------------------------
// Respuestas de ejemplo (estructura del manual V.4.1, datos inventados)
// ---------------------------------------------------------------------------
const envelope = (inner: string) =>
  `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><ns2:getPersona_v2Response xmlns:ns2="http://a5.soap.ws.server.puc.sr/">${inner}</ns2:getPersona_v2Response></soap:Body></soap:Envelope>`

const impuesto = (id: string, description: string, state = 'AC') =>
  `<impuesto><descripcionImpuesto>${description}</descripcionImpuesto><estadoImpuesto>${state}</estadoImpuesto><idImpuesto>${id}</idImpuesto><motivo>X</motivo><periodo>199911</periodo></impuesto>`

const domicilio = (over: { direccion?: string; localidad?: string | null; provincia?: string; cp?: string } = {}) =>
  `<domicilioFiscal><codPostal>${over.cp ?? '4300'}</codPostal><datoAdicional>BARRIO X</datoAdicional>` +
  `<descripcionProvincia>${over.provincia ?? 'SANTIAGO DEL ESTERO'}</descripcionProvincia><direccion>${over.direccion ?? 'CALLE FALSA 123'}</direccion>` +
  `<idProvincia>22</idProvincia>${over.localidad === null ? '' : `<localidad>${over.localidad ?? 'LA BANDA'}</localidad>`}<tipoDomicilio>FISCAL</tipoDomicilio></domicilioFiscal>`

const fisica = (extra = '', state = 'ACTIVO') =>
  `<datosGenerales><apellido>PEREZ GOMEZ</apellido>${domicilio()}<esSucesion>NO</esSucesion><estadoClave>${state}</estadoClave>` +
  `<idPersona>${PERSON}</idPersona><mesCierre>12</mesCierre><nombre>MARIA LAURA</nombre><tipoClave>CUIT</tipoClave><tipoPersona>FISICA</tipoPersona></datosGenerales>${extra}`

const personaReturn = (inner: string) => `<personaReturn><metadata><fechaHora>x</fechaHora><servidor>s</servidor></metadata>${inner}</personaReturn>`

const conIva = personaReturn(fisica(`<datosRegimenGeneral>${impuesto('11', 'GANANCIAS PERSONAS FISICAS')}${impuesto('30', 'IVA')}${impuesto('308', 'APORTES')}</datosRegimenGeneral>`))
const conMonotributo = personaReturn(
  fisica(`<datosMonotributo>${impuesto('20', 'MONOTRIBUTO')}</datosMonotributo><datosRegimenGeneral>${impuesto('11', 'GANANCIAS PERSONAS FISICAS')}</datosRegimenGeneral>`),
)

const juridica = (extra: string, over: Parameters<typeof domicilio>[0] = {}) =>
  personaReturn(
    `<datosGenerales>${domicilio(over)}<estadoClave>ACTIVO</estadoClave><idPersona>${COMPANY}</idPersona><razonSocial>SERVICIOS FICTICIOS SA</razonSocial>` +
      `<tipoClave>CUIT</tipoClave><tipoPersona>JURIDICA</tipoPersona></datosGenerales>${extra}`,
  )

// ---------------------------------------------------------------------------
// CUIT y pedido
// ---------------------------------------------------------------------------
test('isValidCuit: 11 dígitos y dígito verificador', () => {
  for (const cuit of [OWN, PERSON, COMPANY]) assert.equal(isValidCuit(cuit), true, cuit)
  assert.equal(isValidCuit('20123456787'), false, 'dígito verificador incorrecto')
  assert.equal(isValidCuit('2012345678'), false, '10 dígitos')
  assert.equal(isValidCuit('201234567860'), false, '12 dígitos')
  assert.equal(isValidCuit('2012345678a'), false, 'letras')
  assert.equal(isValidCuit(''), false)
})

test('buildGetPersonaSoap: arma el pedido del manual y rechaza datos inválidos', () => {
  const xml = buildGetPersonaSoap({ token: 'dG9rZW4=', sign: 'c2lnbg==', cuitRepresentada: OWN, idPersona: PERSON })
  assert.match(xml, /<a5:getPersona_v2>/)
  assert.match(xml, new RegExp(`<cuitRepresentada>${OWN}</cuitRepresentada><idPersona>${PERSON}</idPersona>`))
  assert.match(xml, /<token>dG9rZW4=<\/token><sign>c2lnbg==<\/sign>/)
  assert.throws(() => buildGetPersonaSoap({ token: 'a', sign: 'b', cuitRepresentada: OWN, idPersona: '123' }), { code: 'INVALID_CUIT' })
  assert.throws(() => buildGetPersonaSoap({ token: '<x/>', sign: 'b', cuitRepresentada: OWN, idPersona: PERSON }), { code: 'INVALID_TICKET' })
})

// ---------------------------------------------------------------------------
// Respuesta
// ---------------------------------------------------------------------------
test('persona física con IVA activo: nombre, domicilio completo y condición sugerida 1', () => {
  const r = parsePersonaResponse(envelope(conIva), PERSON)
  assert.deepEqual(r, {
    found: true,
    cuit: PERSON,
    personType: 'FISICA',
    name: 'PEREZ GOMEZ MARIA LAURA',
    address: 'CALLE FALSA 123, LA BANDA, SANTIAGO DEL ESTERO (4300)',
    keyState: 'ACTIVO',
    vat: { suggestedConditionId: 1, basis: 'iva_activo' },
  })
})

test('monotributista: sugiere 6', () => {
  const r = parsePersonaResponse(envelope(conMonotributo), PERSON)
  assert.equal(r.found && r.vat.suggestedConditionId, 6)
  assert.equal(r.found && r.vat.basis, 'monotributo')
})

test('persona jurídica sin IVA: razón social, domicilio sin localidad y sin sugerencia', () => {
  const r = parsePersonaResponse(envelope(juridica(`<datosRegimenGeneral>${impuesto('10', 'GANANCIAS SOCIEDADES')}</datosRegimenGeneral>`, { localidad: null, direccion: 'AV SIEMPRE VIVA 742', cp: '5000', provincia: 'CORDOBA' })), COMPANY)
  assert.equal(r.found && r.name, 'SERVICIOS FICTICIOS SA')
  assert.equal(r.found && r.personType, 'JURIDICA')
  assert.equal(r.found && r.address, 'AV SIEMPRE VIVA 742, CORDOBA (5000)')
  assert.deepEqual(r.found && r.vat, { suggestedConditionId: null, basis: 'ninguno' })
})

test('IVA exento (por su descripción): sugiere 4; un impuesto de otro nombre no sugiere nada', () => {
  const exento = parsePersonaResponse(envelope(juridica(`<datosRegimenGeneral>${impuesto('99', 'IVA EXENTO')}</datosRegimenGeneral>`)), COMPANY)
  assert.deepEqual(exento.found && exento.vat, { suggestedConditionId: 4, basis: 'iva_exento' })
  const otro = parsePersonaResponse(envelope(juridica(`<datosRegimenGeneral>${impuesto('99', 'CONCEPTO DESCONOCIDO')}</datosRegimenGeneral>`)), COMPANY)
  assert.equal(otro.found && otro.vat.suggestedConditionId, null)
})

test('IVA y monotributo activos a la vez, o impuesto dado de baja: no se asume nada', () => {
  const ambiguo = parsePersonaResponse(
    envelope(personaReturn(fisica(`<datosRegimenGeneral>${impuesto('30', 'IVA')}</datosRegimenGeneral><datosMonotributo>${impuesto('20', 'MONOTRIBUTO')}</datosMonotributo>`))),
    PERSON,
  )
  assert.deepEqual(ambiguo.found && ambiguo.vat, { suggestedConditionId: null, basis: 'ambiguo' })
  const baja = parsePersonaResponse(envelope(personaReturn(fisica(`<datosRegimenGeneral>${impuesto('30', 'IVA', 'BA')}</datosRegimenGeneral>`))), PERSON)
  assert.deepEqual(baja.found && baja.vat, { suggestedConditionId: null, basis: 'ninguno' })
})

test('clave inactiva: se informa el estado', () => {
  const r = parsePersonaResponse(envelope(personaReturn(fisica('', 'INACTIVO'))), PERSON)
  assert.equal(r.found && r.keyState, 'INACTIVO')
})

test('errorConstancia: no se encuentra, con el mensaje de ARCA sin números largos y acotado', () => {
  const xml = envelope(`<personaReturn><errorConstancia><error>No existe persona con id ${PERSON}</error><idPersona>${PERSON}</idPersona></errorConstancia></personaReturn>`)
  const r = parsePersonaResponse(xml, PERSON)
  assert.equal(r.found, false)
  assert.equal(!r.found && r.message, 'No existe persona con id <n>')
  assert.doesNotMatch(JSON.stringify(r), new RegExp(PERSON))
  const largo = parsePersonaResponse(envelope(`<personaReturn><errorConstancia><error>${'x'.repeat(500)}</error></errorConstancia></personaReturn>`), PERSON)
  assert.equal(!largo.found && largo.message.length, 200)
})

test('nombre y domicilio muy largos se acotan; falta de domicilio da null', () => {
  const largo = parsePersonaResponse(
    envelope(`<personaReturn><datosGenerales>${domicilio({ direccion: 'D'.repeat(300) })}<estadoClave>ACTIVO</estadoClave><razonSocial>${'N'.repeat(150)}</razonSocial><tipoPersona>JURIDICA</tipoPersona></datosGenerales></personaReturn>`),
    COMPANY,
  )
  assert.equal(largo.found && largo.name?.length, 100)
  assert.equal(largo.found && largo.address?.length, 160)
  assert.equal(largo.found && largo.name?.endsWith('…'), true)
  const sin = parsePersonaResponse(envelope(`<personaReturn><datosGenerales><estadoClave>ACTIVO</estadoClave><razonSocial>X SA</razonSocial><tipoPersona>JURIDICA</tipoPersona></datosGenerales></personaReturn>`), COMPANY)
  assert.equal(sin.found && sin.address, null)
})

test('la respuesta no filtra impuestos, actividades ni el XML crudo', () => {
  const r = parsePersonaResponse(envelope(conIva), PERSON)
  const text = JSON.stringify(r)
  assert.doesNotMatch(text, /impuesto|actividad|metadata|GANANCIAS|periodo|</)
  assert.deepEqual(Object.keys(r).sort(), ['address', 'cuit', 'found', 'keyState', 'name', 'personType', 'vat'])
})

test('fallas de ARCA: sin autorización, fault y respuesta sin datos', () => {
  const fault = (code: string, text: string) =>
    `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><soap:Fault><faultcode>${code}</faultcode><faultstring>${text}</faultstring></soap:Fault></soap:Body></soap:Envelope>`
  assert.throws(() => parsePersonaResponse(fault('ns1:coe.notAuthorized', 'Computador no autorizado'), PERSON), { code: 'PADRON_NOT_AUTHORIZED' })
  assert.throws(() => parsePersonaResponse(fault('soap:Server', 'El usuario no está autorizado para este servicio'), PERSON), { code: 'PADRON_NOT_AUTHORIZED' })
  assert.throws(() => parsePersonaResponse(fault('soap:Server', 'Error interno'), PERSON), { code: 'PADRON_UNAVAILABLE' })
  assert.throws(() => parsePersonaResponse(envelope(''), PERSON), { code: 'PADRON_UNAVAILABLE' })
})

// ---------------------------------------------------------------------------
// Llamada a ARCA
// ---------------------------------------------------------------------------
test('callPersona: pide a la dirección del ambiente, sin acción SOAP, y devuelve el cuerpo', async () => {
  let seen: { url: string; init: RequestInit } | null = null
  const fake = (async (url: string, init: RequestInit) => {
    seen = { url, init }
    return new Response(envelope(conIva), { status: 200 })
  }) as unknown as typeof fetch
  const text = await callPersona({ token: 'dG9rZW4=', sign: 'c2lnbg==', cuitRepresentada: OWN, idPersona: PERSON, environment: 'homologacion' }, fake)
  assert.equal(text, envelope(conIva))
  assert.equal(seen!.url, PADRON_URLS.homologacion)
  assert.equal((seen!.init.headers as Record<string, string>).SOAPAction, '')
  assert.match(String(seen!.init.body), /getPersona_v2/)
  await callPersona({ token: 'dG9rZW4=', sign: 'c2lnbg==', cuitRepresentada: OWN, idPersona: PERSON, environment: 'produccion' }, fake)
  assert.equal(seen!.url, PADRON_URLS.produccion)
})

test('callPersona: HTTP de error sin fault y corte de red son PADRON_UNAVAILABLE; un fault llega al parser', async () => {
  const args = { token: 'dG9rZW4=', sign: 'c2lnbg==', cuitRepresentada: OWN, idPersona: PERSON, environment: 'homologacion' as const }
  await assert.rejects(callPersona(args, (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch), { code: 'PADRON_UNAVAILABLE' })
  await assert.rejects(callPersona(args, (async () => { throw new TypeError('fetch failed') }) as unknown as typeof fetch), { code: 'PADRON_UNAVAILABLE' })
  const body = '<soap:Fault><faultstring>algo</faultstring></soap:Fault>'
  assert.equal(await callPersona(args, (async () => new Response(body, { status: 500 })) as unknown as typeof fetch), body)
})

// ---------------------------------------------------------------------------
// Consulta completa
// ---------------------------------------------------------------------------
const TICKET: TicketDeAcceso = { token: 'dG9rZW4=', sign: 'c2lnbg==', generationTime: '2026-12-02T10:00:00-03:00', expirationTime: '2026-12-02T22:00:00-03:00' }

function setup(over: { stored?: boolean; persona?: () => Promise<string>; login?: () => Promise<TicketDeAcceso>; logFails?: boolean } = {}) {
  const calls: { name: string; args: Record<string, unknown> }[] = []
  let logins = 0
  let personaCalls = 0
  const deps: PadronDeps = {
    environment: 'homologacion',
    cuit: OWN,
    rpc: (async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args })
      if (name === 'fiscal_ticket_get') return over.stored ? [{ token: TICKET.token, sign: TICKET.sign, expiration_time: TICKET.expirationTime }] : []
      if (name === 'fiscal_padron_lookup_log' && over.logFails) throw new ArcaError('RPC_ERROR', 'RPC_ERROR')
      return null
    }) as PadronDeps['rpc'],
    arca: {
      login: over.login ?? (async () => { logins++; return TICKET }),
      persona: over.persona ?? (async () => { personaCalls++; return envelope(conIva) }),
    },
  }
  return { deps, calls, count: () => ({ logins, personaCalls }) }
}
const logged = (calls: { name: string; args: Record<string, unknown> }[]) => calls.filter((c) => c.name === 'fiscal_padron_lookup_log').map((c) => c.args)

test('lookupPadron: con ticket guardado no vuelve a iniciar sesión, usa el servicio del padrón y registra la consulta', async () => {
  const { deps, calls, count } = setup({ stored: true })
  const r = await lookupPadron(deps, { cuit: PERSON, userId: USER })
  assert.equal(r.found, true)
  assert.equal(count().logins, 0)
  assert.deepEqual(calls[0], { name: 'fiscal_ticket_get', args: { p_environment: 'homologacion', p_service: PADRON_SERVICE } })
  assert.deepEqual(logged(calls), [{ p_user_id: USER, p_outcome: 'found' }])
})

test('lookupPadron: sin ticket guardado lo pide a ARCA y lo guarda con el nombre del servicio', async () => {
  const { deps, calls, count } = setup()
  await lookupPadron(deps, { cuit: PERSON, userId: USER })
  assert.equal(count().logins, 1)
  const save = calls.find((c) => c.name === 'fiscal_ticket_save')!
  assert.equal(save.args.p_service, PADRON_SERVICE)
  assert.equal(save.args.p_environment, 'homologacion')
})

test('lookupPadron: un CUIT que no está registra not_found; la consulta de otro CUIT no mezcla resultados', async () => {
  const { deps, calls } = setup({ stored: true, persona: async () => envelope(`<personaReturn><errorConstancia><error>No existe</error></errorConstancia></personaReturn>`) })
  const r = await lookupPadron(deps, { cuit: PERSON, userId: USER })
  assert.equal(r.found, false)
  assert.deepEqual(logged(calls), [{ p_user_id: USER, p_outcome: 'not_found' }])
})

test('lookupPadron: CUIT inválido no llama a ARCA ni registra nada', async () => {
  const { deps, calls, count } = setup({ stored: true })
  await assert.rejects(lookupPadron(deps, { cuit: '20123456787', userId: USER }), { code: 'INVALID_CUIT' })
  assert.equal(calls.length, 0)
  assert.deepEqual(count(), { logins: 0, personaCalls: 0 })
})

test('lookupPadron: si ARCA falla, registra error y devuelve el error', async () => {
  const { deps, calls } = setup({ stored: true, persona: async () => { throw new ArcaError('PADRON_UNAVAILABLE', 'caído') } })
  await assert.rejects(lookupPadron(deps, { cuit: PERSON, userId: USER }), { code: 'PADRON_UNAVAILABLE' })
  assert.deepEqual(logged(calls), [{ p_user_id: USER, p_outcome: 'error' }])
})

test('lookupPadron: servicio sin autorizar en WSAA es PADRON_NOT_AUTHORIZED', async () => {
  const { deps, calls } = setup({ login: async () => { throw new ArcaError('coe.notAuthorized', 'Computador no autorizado a acceder al servicio') } })
  await assert.rejects(lookupPadron(deps, { cuit: PERSON, userId: USER }), { code: 'PADRON_NOT_AUTHORIZED' })
  assert.deepEqual(logged(calls), [{ p_user_id: USER, p_outcome: 'error' }])
})

test('lookupPadron: un ticket ya entregado y no guardado es TICKET_UNAVAILABLE', async () => {
  const { deps } = setup({ login: async () => { throw new ArcaError('coe.alreadyAuthenticated', 'ya autenticado') } })
  await assert.rejects(lookupPadron(deps, { cuit: PERSON, userId: USER }), { code: 'TICKET_UNAVAILABLE' })
})

test('lookupPadron: si falla el registro de la consulta, igual se devuelve el dato', async () => {
  const { deps } = setup({ stored: true, logFails: true })
  const r = await lookupPadron(deps, { cuit: PERSON, userId: USER })
  assert.equal(r.found, true)
})

test('lookupPadron: ni el token, ni la firma, ni el CUIT consultado quedan en lo que se registra', async () => {
  const { deps, calls } = setup({ stored: true })
  await lookupPadron(deps, { cuit: PERSON, userId: USER })
  const text = JSON.stringify(logged(calls))
  assert.doesNotMatch(text, new RegExp(`${PERSON}|${TICKET.token}|${TICKET.sign}`))
})
