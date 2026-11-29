// Pruebas de los mensajes SOAP de CAEA (arca_caea.ts) con respuestas armadas según el manual WSFEv1 v4.7 y el WSDL
// de homologación. Sin red. Datos ficticios.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ArcaError, WSFE_HOMO_URL } from './arca.ts'
import {
  buildCaeaInformarBody,
  callCaeaConsultar,
  callCaeaInformar,
  callCaeaSolicitar,
  callPtosVenta,
  callSinMovimiento,
  type CaeaInformarArgs,
} from './arca_caea.ts'

const AUTH = { token: 'T<&', sign: 'S', cuit: '20000000001' }
const ARGS: CaeaInformarArgs = {
  caea: '12345678901234', generadoEn: '20261118223005', cbteFecha: '20261118', ptoVta: 12, cbteTipo: 6, cbteNro: 3,
  docTipo: 99, docNro: 0, receiverVatConditionId: 5, impTotal: 2300, impNeto: 1987.04, impIva: 312.96,
  iva: [{ id: 4, baseImp: 987.04, importe: 103.64 }, { id: 5, baseImp: 1000, importe: 209.32 }],
}

function fake(responseBody: string) {
  const sent: { url: string; action: string; body: string }[] = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    sent.push({ url, action: (init.headers as Record<string, string>).SOAPAction, body: String(init.body) })
    return new Response(`<soap:Envelope><soap:Body>${responseBody}</soap:Body></soap:Envelope>`, { status: 200 })
  }) as unknown as typeof fetch
  return { sent, fetchImpl }
}

const wrap = (method: string, inner: string) => `<${method}Response><${method}Result>${inner}</${method}Result></${method}Response>`
const CAEA_OK =
  '<ResultGet><CAEA>12345678901234</CAEA><Periodo>202611</Periodo><Orden>2</Orden><FchVigDesde>20261116</FchVigDesde>' +
  '<FchVigHasta>20261130</FchVigHasta><FchTopeInf>20261208</FchTopeInf><FchProceso>20261111090000</FchProceso></ResultGet>'

test('pedir CAEA: manda período y quincena y lee código, vigencia y fecha tope', async () => {
  const { sent, fetchImpl } = fake(wrap('FECAEASolicitar', CAEA_OK))
  const result = await callCaeaSolicitar(AUTH, { periodo: 202611, orden: 2 }, fetchImpl)
  assert.equal(result.caea, '12345678901234')
  assert.equal(result.vigenciaDesde, '20261116')
  assert.equal(result.topeInforme, '20261208')
  assert.equal(sent[0].url, WSFE_HOMO_URL)
  assert.equal(sent[0].action, 'http://ar.gov.afip.dif.FEV1/FECAEASolicitar')
  assert.match(sent[0].body, /<ar:Token>T&lt;&amp;<\/ar:Token>/)
  assert.match(sent[0].body, /<ar:Periodo>202611<\/ar:Periodo><ar:Orden>2<\/ar:Orden>/)
})

test('un error de ARCA al consultar deja el código en null', async () => {
  const { fetchImpl } = fake(wrap('FECAEAConsultar', '<Errors><Err><Code>602</Code><Msg>Sin resultados</Msg></Err></Errors>'))
  const result = await callCaeaConsultar(AUTH, { periodo: 202611, orden: 2 }, fetchImpl)
  assert.equal(result.caea, null)
  assert.deepEqual(result.errors, [{ code: '602', msg: 'Sin resultados' }])
})

test('período o quincena inválidos no se envían', async () => {
  const { sent, fetchImpl } = fake('')
  for (const p of [{ periodo: 202613, orden: 1 }, { periodo: 202611, orden: 3 }]) {
    await assert.rejects(callCaeaSolicitar(AUTH, p as { periodo: number; orden: 1 }, fetchImpl), (e: ArcaError) => e.code === 'INVALID_PERIOD')
  }
  assert.equal(sent.length, 0)
})

test('informar: orden de elementos del WSDL, con CAEA y fecha de generación al final del detalle', () => {
  const body = buildCaeaInformarBody(ARGS)
  const order = ['CantReg', 'PtoVta', 'CbteTipo', 'Concepto', 'DocTipo', 'DocNro', 'CbteDesde', 'CbteHasta', 'CbteFch', 'ImpTotal',
    'ImpTotConc', 'ImpNeto', 'ImpOpEx', 'ImpTrib', 'ImpIVA', 'MonId', 'MonCotiz', 'CondicionIVAReceptorId', 'Iva', 'CAEA', 'CbteFchHsGen']
  const positions = order.map((name) => body.indexOf(`<ar:${name}>`))
  assert.ok(positions.every((p, i) => p >= 0 && (i === 0 || p > positions[i - 1])), String(positions))
  assert.match(body, /<ar:ImpTotal>2300\.00<\/ar:ImpTotal>/)
  assert.match(body, /<ar:CAEA>12345678901234<\/ar:CAEA><ar:CbteFchHsGen>20261118223005<\/ar:CbteFchHsGen>/)
})

test('informar: datos inválidos o importes que no cierran se frenan antes de ARCA', () => {
  assert.throws(() => buildCaeaInformarBody({ ...ARGS, caea: '1' }), (e: ArcaError) => e.code === 'INVALID_CAEA')
  assert.throws(() => buildCaeaInformarBody({ ...ARGS, generadoEn: '20261118' }), (e: ArcaError) => e.code === 'INVALID_DATE')
  assert.throws(() => buildCaeaInformarBody({ ...ARGS, impTotal: 2301 }), (e: ArcaError) => e.code === 'INVALID_AMOUNTS')
})

test('informar: lee aceptado, observaciones y rechazo del comprobante', async () => {
  const detail = (r: string) =>
    '<FeCabResp><Resultado>A</Resultado></FeCabResp><FeDetResp><FECAEADetResponse>' +
    `<Resultado>${r}</Resultado><Observaciones><Obs><Code>702</Code><Msg>fuera de vigencia</Msg></Obs></Observaciones>` +
    '</FECAEADetResponse></FeDetResp>'
  const { sent, fetchImpl } = fake(wrap('FECAEARegInformativo', detail('R')))
  const result = await callCaeaInformar(AUTH, ARGS, fetchImpl)
  assert.equal(result.resultado, 'R')
  assert.deepEqual(result.observations, [{ code: '702', msg: 'fuera de vigencia' }])
  assert.equal(sent[0].action, 'http://ar.gov.afip.dif.FEV1/FECAEARegInformativo')
})

test('informar: sin detalle del comprobante no hay resultado, aunque la cabecera diga R', async () => {
  const { fetchImpl } = fake(wrap('FECAEARegInformativo',
    '<FeCabResp><Resultado>R</Resultado></FeCabResp><Errors><Err><Code>600</Code><Msg>token</Msg></Err></Errors>'))
  const result = await callCaeaInformar(AUTH, ARGS, fetchImpl)
  assert.equal(result.resultado, '')
  assert.equal(result.errors[0].code, '600')
})

test('sin movimiento: manda punto de venta y código y lee el resultado', async () => {
  const { sent, fetchImpl } = fake(wrap('FECAEASinMovimientoInformar',
    '<CAEA>12345678901234</CAEA><FchProceso>20261201</FchProceso><PtoVta>12</PtoVta><Resultado>A</Resultado>'))
  const result = await callSinMovimiento(AUTH, { ptoVta: 12, caea: '12345678901234' }, fetchImpl)
  assert.equal(result.resultado, 'A')
  assert.match(sent[0].body, /<ar:PtoVta>12<\/ar:PtoVta><ar:CAEA>12345678901234<\/ar:CAEA>/)
})

test('puntos de venta: lee tipo, bloqueo y baja', async () => {
  const { fetchImpl } = fake(wrap('FEParamGetPtosVenta',
    '<ResultGet><PtoVenta><Nro>11</Nro><EmisionTipo>CAE</EmisionTipo><Bloqueado>N</Bloqueado><FchBaja>NULL</FchBaja></PtoVenta>' +
    '<PtoVenta><Nro>12</Nro><EmisionTipo>CAEA</EmisionTipo><Bloqueado>N</Bloqueado></PtoVenta></ResultGet>'))
  const { puntos } = await callPtosVenta(AUTH, fetchImpl)
  assert.deepEqual(puntos[1], { nro: 12, emisionTipo: 'CAEA', bloqueado: 'N', fechaBaja: null })
  assert.equal(puntos[0].fechaBaja, null)
})

test('un SOAP Fault se convierte en ArcaError', async () => {
  const { fetchImpl } = fake('<soap:Fault><faultcode>soap:Server</faultcode><faultstring>caído</faultstring></soap:Fault>')
  await assert.rejects(callPtosVenta(AUTH, fetchImpl), ArcaError)
})
