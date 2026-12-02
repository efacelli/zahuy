// Pruebas de la consulta al padrón (padron.ts) con respuestas simuladas: sin red ni certificados. Datos ficticios.
// Corren con Node (`node --test`) y con Deno.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ArcaError } from '../arca-homologacion/arca.ts'
import { buildPersonaSoap, isValidCuit, lookupPersona, parsePersonaResponse, type PadronDeps } from './padron.ts'

// CUIT ficticios con dígito verificador válido.
const CUIT_OK = '20000000001'
const CUIT_MAL_DV = '20000000002'

const envelope = (body: string) =>
  `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>` +
  `<ns2:getPersona_v2Response xmlns:ns2="http://a5.soap.ws.server.puc.sr/"><personaReturn>${body}</personaReturn>` +
  `</ns2:getPersona_v2Response></soap:Body></soap:Envelope>`

const DOMICILIO = '<domicilioFiscal><codPostal>1000</codPostal><descripcionProvincia>CIUDAD AUTONOMA BUENOS AIRES</descripcionProvincia>' +
  '<direccion>CALLE FALSA 123</direccion><localidad>CIUDAD FICTICIA</localidad><tipoDomicilio>FISCAL</tipoDomicilio></domicilioFiscal>'

const FISICA_IVA = envelope(
  `<datosGenerales><apellido>PEREZ</apellido><nombre>JUAN  CARLOS</nombre>${DOMICILIO}<estadoClave>ACTIVO</estadoClave>` +
    `<idPersona>${CUIT_OK}</idPersona><tipoPersona>FISICA</tipoPersona></datosGenerales>` +
    '<datosRegimenGeneral><impuesto><descripcionImpuesto>IVA</descripcionImpuesto><estadoImpuesto>AC</estadoImpuesto><idImpuesto>30</idImpuesto></impuesto>' +
    '<impuesto><descripcionImpuesto>GANANCIAS</descripcionImpuesto><estadoImpuesto>AC</estadoImpuesto><idImpuesto>11</idImpuesto></impuesto></datosRegimenGeneral>' +
    '<metadata><fechaHora>2026-12-02T10:00:00</fechaHora></metadata>',
)

const FISICA_MONO = envelope(
  `<datosGenerales><apellido>GOMEZ</apellido><nombre>ANA</nombre>${DOMICILIO}<estadoClave>ACTIVO</estadoClave><tipoPersona>FISICA</tipoPersona></datosGenerales>` +
    '<datosMonotributo><categoriaMonotributo><descripcionCategoria>A</descripcionCategoria></categoriaMonotributo>' +
    '<impuesto><estadoImpuesto>AC</estadoImpuesto><idImpuesto>20</idImpuesto></impuesto></datosMonotributo>',
)

const JURIDICA_SIN_LOCALIDAD = envelope(
  '<datosGenerales><razonSocial>COMERCIO FICTICIO S.A. &amp; CIA</razonSocial>' +
    '<domicilioFiscal><codPostal>5000</codPostal><descripcionProvincia>CORDOBA</descripcionProvincia><direccion>AV SIEMPRE VIVA 742</direccion></domicilioFiscal>' +
    '<estadoClave>INACTIVO</estadoClave><tipoPersona>JURIDICA</tipoPersona></datosGenerales>',
)

const ERROR_CONSTANCIA = envelope(
  '<errorConstancia><error>Esta pendiente la constitucion del domicilio fiscal electronico</error><idPersona>20000000001</idPersona></errorConstancia>',
)

const FAULT = (msg: string) =>
  `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><soap:Fault><faultcode>soap:Server</faultcode>` +
  `<faultstring>${msg}</faultstring></soap:Fault></soap:Body></soap:Envelope>`

function deps(xml: string | (() => Promise<string>), over: Partial<PadronDeps> = {}) {
  const sent: string[] = []
  const d: PadronDeps = {
    cuitRepresentada: '30000000007',
    ticket: async () => ({ token: 'TOKEN-SECRETO', sign: 'SIGN-SECRETO', generationTime: '', expirationTime: '' }),
    call: async (soap) => {
      sent.push(soap)
      return typeof xml === 'string' ? xml : await xml()
    },
    ...over,
  }
  return { d, sent }
}

test('valida el dígito verificador del CUIT', () => {
  assert.equal(isValidCuit(CUIT_OK), true)
  assert.equal(isValidCuit('30000000007'), true)
  assert.equal(isValidCuit(CUIT_MAL_DV), false)
  assert.equal(isValidCuit('2000000000'), false)
  assert.equal(isValidCuit('20-00000000-1'), false)
})

test('arma el pedido getPersona_v2 como dice el WSDL (elementos sin calificar)', () => {
  const soap = buildPersonaSoap({ token: 'T<1>', sign: 'S&2', cuitRepresentada: '30000000007', idPersona: CUIT_OK })
  assert.match(soap, /xmlns:a5="http:\/\/a5\.soap\.ws\.server\.puc\.sr\/"/)
  assert.match(soap, /<a5:getPersona_v2><token>T&lt;1&gt;<\/token><sign>S&amp;2<\/sign>/)
  assert.match(soap, /<cuitRepresentada>30000000007<\/cuitRepresentada><idPersona>20000000001<\/idPersona>/)
})

test('persona física con IVA activo: apellido y nombre, domicilio completo y sugiere responsable inscripto', () => {
  const r = parsePersonaResponse(FISICA_IVA)
  assert.deepEqual(r, {
    found: true,
    personType: 'FISICA',
    name: 'PEREZ JUAN CARLOS',
    address: 'CALLE FALSA 123, CIUDAD FICTICIA, CIUDAD AUTONOMA BUENOS AIRES (1000)',
    keyState: 'ACTIVO',
    vat: { suggestedConditionId: 1, basis: 'iva' },
  })
})

test('monotributo: sugiere monotributo', () => {
  const r = parsePersonaResponse(FISICA_MONO)
  assert.equal(r.found, true)
  if (r.found) assert.deepEqual(r.vat, { suggestedConditionId: 6, basis: 'monotributo' })
})

test('persona jurídica sin IVA activo y sin localidad: razón social, domicilio con lo que haya y sin sugerencia', () => {
  const r = parsePersonaResponse(JURIDICA_SIN_LOCALIDAD)
  assert.equal(r.found, true)
  if (!r.found) return
  assert.equal(r.name, 'COMERCIO FICTICIO S.A. & CIA')
  assert.equal(r.address, 'AV SIEMPRE VIVA 742, CORDOBA (5000)')
  assert.equal(r.keyState, 'INACTIVO')
  assert.deepEqual(r.vat, { suggestedConditionId: null, basis: null })
})

test('errorConstancia sin datos generales: no encontrado, con el mensaje de ARCA', () => {
  const r = parsePersonaResponse(ERROR_CONSTANCIA)
  assert.deepEqual(r, { found: false, message: 'Esta pendiente la constitucion del domicilio fiscal electronico' })
})

test('«No existe persona» es no encontrado; un fault de autorización es PADRON_NOT_AUTHORIZED; otro, PADRON_ERROR', () => {
  assert.equal(parsePersonaResponse(FAULT('No existe persona con ese Id')).found, false)
  assert.throws(() => parsePersonaResponse(FAULT('El token no esta autorizado para el servicio')), (e: ArcaError) => e.code === 'PADRON_NOT_AUTHORIZED')
  assert.throws(() => parsePersonaResponse(FAULT('Error interno')), (e: ArcaError) => e.code === 'PADRON_ERROR')
  assert.throws(() => parsePersonaResponse('<html>caido</html>'), (e: ArcaError) => e.code === 'PADRON_BAD_RESPONSE')
})

test('lookupPersona: CUIT inválido no llama a ARCA', async () => {
  const { d, sent } = deps(FISICA_IVA)
  await assert.rejects(lookupPersona(d, CUIT_MAL_DV), (e: ArcaError) => e.code === 'INVALID_CUIT')
  assert.equal(sent.length, 0)
})

test('lookupPersona: manda el CUIT del comercio como representada y el consultado como idPersona', async () => {
  const { d, sent } = deps(FISICA_IVA)
  const r = await lookupPersona(d, CUIT_OK)
  assert.equal(r.found, true)
  assert.match(sent[0], /<cuitRepresentada>30000000007<\/cuitRepresentada><idPersona>20000000001<\/idPersona>/)
})

test('lookupPersona: certificado sin el servicio autorizado -> PADRON_NOT_AUTHORIZED', async () => {
  const { d } = deps(FISICA_IVA, {
    ticket: async () => {
      throw new ArcaError('cms.cert.notAuthorized', 'Certificado no autorizado a acceder al servicio')
    },
  })
  await assert.rejects(lookupPersona(d, CUIT_OK), (e: ArcaError) => e.code === 'PADRON_NOT_AUTHORIZED')
})

test('el resultado no trae el XML crudo, impuestos ni el token', async () => {
  const { d } = deps(FISICA_IVA)
  const r = await lookupPersona(d, CUIT_OK)
  const out = JSON.stringify(r)
  assert.ok(!/TOKEN-SECRETO|SIGN-SECRETO|GANANCIAS|<|idImpuesto|metadata/.test(out))
})

test('nombre y domicilio se recortan a 100 y 160 caracteres', () => {
  const largo = 'X'.repeat(300)
  const r = parsePersonaResponse(
    envelope(`<datosGenerales><razonSocial>${largo}</razonSocial><domicilioFiscal><direccion>${largo}</direccion></domicilioFiscal><tipoPersona>JURIDICA</tipoPersona></datosGenerales>`),
  )
  assert.equal(r.found, true)
  if (!r.found) return
  assert.equal(r.name!.length, 100)
  assert.equal(r.address!.length, 160)
})
