// Pruebas de la lógica de emisión (emitir.ts) con dependencias simuladas: sin red, sin base de datos, sin
// certificados. Corren con Node (`node --test`) y con Deno.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ArcaError, type CaeSolicitarResult, type CompConsultarResult } from '../arca-homologacion/arca.ts'
import {
  emitCreditNote,
  emitInvoice,
  resolveReceiver,
  resolveReceiverDetails,
  SEGUNDOS_EN_VUELO,
  type EmitDeps,
  type FiscalDocument,
  type ReceiverDetails,
} from './emitir.ts'

const NOW = new Date('2026-11-17T15:00:00Z')
const iso = (secondsAgo: number) => new Date(NOW.getTime() - secondsAgo * 1000).toISOString()

function doc(over: Partial<FiscalDocument> = {}): FiscalDocument {
  return {
    id: 'doc-1',
    sale_id: 'sale-1',
    kind: 'invoice',
    cbte_tipo: 6,
    pto_vta: 11,
    cbte_nro: 6,
    environment: 'homologacion',
    authorization_kind: 'CAE',
    status: 'pending',
    cae: null,
    cae_expires_on: null,
    receiver_doc_type: 99,
    receiver_doc_number: '0',
    receiver_vat_condition_id: 5,
    imp_total: 1210,
    imp_neto: 1000,
    imp_iva: 210,
    iva_breakdown: [{ id: 5, rate: 21, base: 1000, amount: 210 }],
    observations: [],
    created_at: iso(1),
    sent_at: null,
    authorized_at: null,
    ...over,
  }
}

const APROBADO: CaeSolicitarResult = {
  resultado: 'A', cae: '86461234567890', caeVencimiento: '20261127', cbteNro: 6, observations: [], errors: [], events: [],
}

type Calls = { name: string; args: unknown }[]

function build(opts: {
  environment?: string
  /** Ambiente que sirve la función simulada (por defecto, homologación). */
  functionEnvironment?: 'homologacion' | 'produccion'
  begin?: FiscalDocument
  claim?: boolean
  solicitar?: () => Promise<CaeSolicitarResult>
  consultar?: () => Promise<CompConsultarResult>
  ticketStored?: boolean
  login?: () => Promise<{ token: string; sign: string; generationTime: string; expirationTime: string }>
  charged?: number
  invoice?: FiscalDocument | null
  contingency?: boolean
  liveCreditNote?: boolean
  /** Lo que devuelve fiscal_caea_emit, en orden de llamada. */
  caeaEmit?: FiscalDocument[]
  /** Nombre y domicilio guardados en la factura que anula una nota de crédito (§25). */
  receiverDetails?: ReceiverDetails | null
  /** fiscal_receiver_save falla (por ejemplo, la base todavía no tiene la migración de §25). */
  receiverSaveFails?: boolean
} = {}) {
  const caeaQueue = [...(opts.caeaEmit ?? [])]
  const calls: Calls = []
  const rpcCalls: { name: string; args: Record<string, unknown> }[] = []
  const deps: EmitDeps = {
    settings: async () => ({ environment: opts.environment ?? 'homologacion', pto_vta: 11 }),
    chargedAmount: async () => opts.charged ?? 1210,
    findInvoice: async () => opts.invoice ?? null,
    contingencyActive: async () => opts.contingency ?? false,
    hasLiveCreditNote: async () => opts.liveCreditNote ?? false,
    findReceiverDetails: async () => opts.receiverDetails ?? null,
    rpc: (async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args })
      if (name === 'fiscal_ticket_get') {
        return opts.ticketStored === false ? [] : [{ token: 'TOKEN-SECRETO', sign: 'SIGN-SECRETO', expiration_time: '2026-11-18T08:00:00-03:00' }]
      }
      if (name === 'fiscal_ticket_save') return null
      if (name === 'fiscal_begin') return opts.begin ?? doc()
      if (name === 'fiscal_claim') return opts.claim ?? true
      if (name === 'fiscal_receiver_save') {
        if (opts.receiverSaveFails) throw new Error('RPC_ERROR')
        return { document_id: args.p_document_id, name: args.p_name, address: args.p_address }
      }
      if (name === 'fiscal_caea_emit') {
        const next = caeaQueue.shift()
        if (!next) throw new Error('no se esperaba emitir con CAEA')
        return next
      }
      if (name === 'fiscal_finish') {
        const base = opts.begin ?? doc()
        return { ...base, status: args.p_status, cae: args.p_cae, cae_expires_on: args.p_cae_expires_on, observations: args.p_observations, authorized_at: args.p_status === 'authorized' ? NOW.toISOString() : null }
      }
      throw new Error('rpc inesperado ' + name)
    }) as EmitDeps['rpc'],
    environment: opts.functionEnvironment ?? 'homologacion',
    arca: {
      login: opts.login ?? (async () => ({ token: 'T', sign: 'S', generationTime: '2026-11-17T12:00:00-03:00', expirationTime: '2026-11-18T00:00:00-03:00' })),
      ultimo: async (_t, ptoVta, cbteTipo) => {
        calls.push({ name: 'ultimo', args: { ptoVta, cbteTipo } })
        return { ptoVta, cbteTipo, cbteNro: 5, errors: [], events: [] }
      },
      solicitar: async (_t, args) => {
        calls.push({ name: 'solicitar', args })
        return await (opts.solicitar ?? (async () => APROBADO))()
      },
      consultar: async (_t, ptoVta, cbteTipo, cbteNro) => {
        calls.push({ name: 'consultar', args: { ptoVta, cbteTipo, cbteNro } })
        return await (opts.consultar ?? (async () => { throw new Error('no se esperaba consultar') }))()
      },
    },
    now: () => NOW,
  }
  return { deps, calls, rpcCalls }
}

const INPUT = { saleId: 'sale-1', idempotencyKey: '11111111-1111-4111-8111-111111111111', createdBy: 'user-1' }
const finishOf = (rpcCalls: { name: string; args: Record<string, unknown> }[]) => rpcCalls.filter((c) => c.name === 'fiscal_finish')

// ---------------------------------------------------------------------------
test('camino feliz: pide el último a ARCA, reserva el número, reserva el envío y autoriza con CAE', async () => {
  const { deps, calls, rpcCalls } = build()
  const result = await emitInvoice(deps, INPUT)
  assert.equal(result.status, 'authorized')
  assert.equal(result.inProgress, false)
  assert.equal(result.document.cae, '86461234567890')
  assert.equal(result.document.cae_expires_on, '2026-11-27')
  assert.deepEqual(rpcCalls.map((c) => c.name), ['fiscal_ticket_get', 'fiscal_begin', 'fiscal_claim', 'fiscal_finish'])
  const begin = rpcCalls.find((c) => c.name === 'fiscal_begin')!.args
  assert.equal(begin.p_arca_last, 5)
  assert.equal(begin.p_cbte_tipo, 6)
  assert.equal(begin.p_kind, 'invoice')
  assert.equal(begin.p_created_by, 'user-1')
  const solicitar = calls.find((c) => c.name === 'solicitar')!.args as Record<string, unknown>
  assert.equal(solicitar.cbteNro, 6)
  assert.equal(solicitar.cbteFecha, '20261117')
  assert.equal(solicitar.receiverVatConditionId, 5)
  assert.deepEqual(solicitar.iva, [{ id: 5, baseImp: 1000, importe: 210 }])
})

test('nunca guarda ni devuelve el token ni la firma', async () => {
  const { deps, rpcCalls } = build()
  const result = await emitInvoice(deps, INPUT)
  const finish = finishOf(rpcCalls)[0].args
  const guardado = JSON.stringify([finish.p_request, finish.p_response, finish.p_observations])
  assert.ok(!/TOKEN-SECRETO|SIGN-SECRETO|"token"|"sign"/i.test(guardado))
  assert.ok(!/TOKEN-SECRETO|SIGN-SECRETO|"token"|"sign"/i.test(JSON.stringify(result)))
})

test('un documento ya autorizado se devuelve sin volver a pedir nada a ARCA', async () => {
  const { deps, calls, rpcCalls } = build({ begin: doc({ status: 'authorized', cae: '86461234567890', cae_expires_on: '2026-11-27', authorized_at: iso(5) }) })
  const result = await emitInvoice(deps, INPUT)
  assert.equal(result.status, 'authorized')
  assert.equal(calls.some((c) => c.name === 'solicitar'), false)
  assert.equal(rpcCalls.some((c) => c.name === 'fiscal_claim' || c.name === 'fiscal_finish'), false)
})

test('si otra llamada ya reservó el envío, no se envía de nuevo (queda en curso)', async () => {
  const { deps, calls } = build({ claim: false })
  const result = await emitInvoice(deps, INPUT)
  assert.equal(result.inProgress, true)
  assert.equal(result.status, 'pending')
  assert.equal(calls.some((c) => c.name === 'solicitar'), false)
})

test('ARCA rechaza: el documento queda rechazado con la observación', async () => {
  const { deps, rpcCalls } = build({
    solicitar: async () => ({ resultado: 'R', cae: null, caeVencimiento: null, cbteNro: 6, observations: [{ code: '10016', msg: 'número incorrecto' }], errors: [], events: [] }),
  })
  const result = await emitInvoice(deps, INPUT)
  assert.equal(result.status, 'rejected')
  assert.equal(result.inProgress, false)
  assert.equal(finishOf(rpcCalls)[0].args.p_status, 'rejected')
  assert.deepEqual(finishOf(rpcCalls)[0].args.p_observations, [{ code: '10016', msg: 'número incorrecto' }])
})

test('ARCA responde con error de cabecera y sin resultado: rechazado (ARCA no registró nada)', async () => {
  const { deps } = build({
    solicitar: async () => ({ resultado: '', cae: null, caeVencimiento: null, cbteNro: null, observations: [], errors: [{ code: '600', msg: 'token' }], events: [] }),
  })
  assert.equal((await emitInvoice(deps, INPUT)).status, 'rejected')
})

test('si ARCA no responde: queda unknown, en curso, y NO se reintenta', async () => {
  const { deps, calls, rpcCalls } = build({ solicitar: async () => { throw new Error('tiempo agotado') } })
  const result = await emitInvoice(deps, INPUT)
  assert.equal(result.status, 'unknown')
  assert.equal(result.inProgress, true)
  assert.equal(calls.filter((c) => c.name === 'solicitar').length, 1)
  assert.equal(finishOf(rpcCalls)[0].args.p_status, 'unknown')
})

test('una respuesta parcial no se decide a ciegas: queda unknown', async () => {
  const { deps } = build({ solicitar: async () => ({ ...APROBADO, resultado: 'P', cae: null, caeVencimiento: null }) })
  const result = await emitInvoice(deps, INPUT)
  assert.equal(result.status, 'unknown')
})

// ---------------------------------------------------------------------------
test(`unknown reciente (menos de ${SEGUNDOS_EN_VUELO} s): no se concilia todavía`, async () => {
  const { deps, calls } = build({ begin: doc({ status: 'unknown', sent_at: iso(30) }) })
  const result = await emitInvoice(deps, INPUT)
  assert.equal(result.status, 'unknown')
  assert.equal(result.inProgress, true)
  assert.equal(calls.some((c) => c.name === 'consultar' || c.name === 'solicitar'), false)
})

test('unknown viejo y ARCA lo tiene con el mismo importe: se autoriza con el CAE de ARCA', async () => {
  const { deps, calls, rpcCalls } = build({
    begin: doc({ status: 'unknown', sent_at: iso(600) }),
    consultar: async () => ({ found: true, resultado: 'A', cae: '86461234567891', caeVencimiento: '20261127', impTotal: 1210, cbteNro: 6, observations: [], errors: [] }),
  })
  const result = await emitInvoice(deps, INPUT)
  assert.equal(result.status, 'authorized')
  assert.deepEqual(calls.find((c) => c.name === 'consultar')!.args, { ptoVta: 11, cbteTipo: 6, cbteNro: 6 })
  assert.equal(calls.some((c) => c.name === 'solicitar'), false)
  assert.equal(finishOf(rpcCalls)[0].args.p_cae, '86461234567891')
})

test('unknown viejo y ARCA lo tiene con OTRO importe: no se toca nada, lo resuelve una persona', async () => {
  const { deps, rpcCalls } = build({
    begin: doc({ status: 'unknown', sent_at: iso(600) }),
    consultar: async () => ({ found: true, resultado: 'A', cae: '86461234567891', caeVencimiento: '20261127', impTotal: 999, cbteNro: 6, observations: [], errors: [] }),
  })
  const result = await emitInvoice(deps, INPUT)
  assert.equal(result.status, 'unknown')
  assert.equal(result.reconcile, 'MISMATCH_WITH_ARCA')
  assert.equal(finishOf(rpcCalls).length, 0)
})

test('unknown viejo y ARCA confirma que no existe (602): se da por rechazado y se puede volver a emitir', async () => {
  const { deps, rpcCalls } = build({
    begin: doc({ status: 'unknown', sent_at: iso(600) }),
    consultar: async () => ({ found: false, resultado: null, cae: null, caeVencimiento: null, impTotal: null, cbteNro: null, observations: [], errors: [{ code: '602', msg: 'no existe' }] }),
  })
  const result = await emitInvoice(deps, INPUT)
  assert.equal(result.status, 'rejected')
  assert.equal(finishOf(rpcCalls)[0].args.p_status, 'rejected')
})

test('unknown viejo y la consulta falla por otro motivo: sigue unknown, sin rechazar', async () => {
  const { deps, rpcCalls } = build({
    begin: doc({ status: 'unknown', sent_at: iso(600) }),
    consultar: async () => ({ found: false, resultado: null, cae: null, caeVencimiento: null, impTotal: null, cbteNro: null, observations: [], errors: [{ code: '500', msg: 'servidor' }] }),
  })
  const result = await emitInvoice(deps, INPUT)
  assert.equal(result.status, 'unknown')
  assert.equal(result.reconcile, 'CONSULT_FAILED')
  assert.equal(finishOf(rpcCalls).length, 0)
})

test('pending ya enviado hace rato (se cayó la función a mitad de camino): se concilia, no se reenvía', async () => {
  const { deps, calls } = build({
    begin: doc({ status: 'pending', sent_at: iso(900) }),
    consultar: async () => ({ found: false, resultado: null, cae: null, caeVencimiento: null, impTotal: null, cbteNro: null, observations: [], errors: [{ code: '602', msg: 'no existe' }] }),
  })
  const result = await emitInvoice(deps, INPUT)
  assert.equal(result.status, 'rejected')
  assert.equal(calls.some((c) => c.name === 'solicitar'), false)
})

// ---------------------------------------------------------------------------
test('ambiente off: FISCAL_DISABLED y no se llama a nadie', async () => {
  const { deps, rpcCalls } = build({ environment: 'off' })
  await assert.rejects(() => emitInvoice(deps, INPUT), (e: unknown) => e instanceof ArcaError && e.code === 'FISCAL_DISABLED')
  assert.equal(rpcCalls.length, 0)
})

test('ambiente producción con una función de homologación: no emite (PRODUCTION_NOT_IMPLEMENTED)', async () => {
  const { deps, rpcCalls, calls } = build({ environment: 'produccion' })
  await assert.rejects(() => emitInvoice(deps, INPUT), (e: unknown) => e instanceof ArcaError && e.code === 'PRODUCTION_NOT_IMPLEMENTED')
  assert.equal(rpcCalls.length, 0)
  assert.equal(calls.length, 0)
})

test('función de producción con la configuración en producción: emite y usa el ticket de producción', async () => {
  const { deps, calls, rpcCalls } = build({ environment: 'produccion', functionEnvironment: 'produccion' })
  const result = await emitInvoice(deps, INPUT)
  assert.equal(result.status, 'authorized')
  assert.ok(calls.some((c) => c.name === 'solicitar'))
  const ticket = rpcCalls.find((c) => c.name === 'fiscal_ticket_get')!.args
  assert.equal(ticket.p_environment, 'produccion')
})

test('función de producción con la configuración en homologación: ENVIRONMENT_MISMATCH y no llama a nadie', async () => {
  const { deps, rpcCalls, calls } = build({ environment: 'homologacion', functionEnvironment: 'produccion' })
  await assert.rejects(() => emitInvoice(deps, INPUT), (e: unknown) => e instanceof ArcaError && e.code === 'ENVIRONMENT_MISMATCH')
  assert.equal(rpcCalls.length, 0)
  assert.equal(calls.length, 0)
})

test('la función de producción también apaga con off y exige punto de venta', async () => {
  const off = build({ environment: 'off', functionEnvironment: 'produccion' })
  await assert.rejects(() => emitInvoice(off.deps, INPUT), (e: unknown) => e instanceof ArcaError && e.code === 'FISCAL_DISABLED')
  const sinPunto = build({ environment: 'produccion', functionEnvironment: 'produccion' })
  sinPunto.deps.settings = async () => ({ environment: 'produccion', pto_vta: null })
  await assert.rejects(() => emitInvoice(sinPunto.deps, INPUT), (e: unknown) => e instanceof ArcaError && e.code === 'NOT_CONFIGURED')
})

test('un ambiente fiscal desconocido no emite', async () => {
  const { deps, rpcCalls } = build({ environment: 'pruebas' })
  await assert.rejects(() => emitInvoice(deps, INPUT), (e: unknown) => e instanceof ArcaError && e.code === 'NOT_CONFIGURED')
  assert.equal(rpcCalls.length, 0)
})

test('desde $10.000.000 hay que identificar al comprador', async () => {
  const { deps } = build({ charged: 10_000_000 })
  await assert.rejects(() => emitInvoice(deps, INPUT), (e: unknown) => e instanceof ArcaError && e.code === 'IDENTIFICATION_REQUIRED')
  const ok = build({ charged: 10_000_000 })
  const result = await emitInvoice(ok.deps, { ...INPUT, receiver: { docType: 96, docNumber: '12345678', vatConditionId: 5 } })
  assert.equal(result.status, 'authorized')
})

test('sin ticket guardado: se pide uno a ARCA y se guarda', async () => {
  const { deps, rpcCalls } = build({ ticketStored: false })
  await emitInvoice(deps, INPUT)
  assert.deepEqual(rpcCalls.slice(0, 2).map((c) => c.name), ['fiscal_ticket_get', 'fiscal_ticket_save'])
})

test('ARCA ya entregó un ticket que no tenemos guardado: TICKET_UNAVAILABLE', async () => {
  const { deps } = build({ ticketStored: false, login: async () => { throw new ArcaError('coe.alreadyAuthenticated', 'ya posee un TA valido') } })
  await assert.rejects(() => emitInvoice(deps, INPUT), (e: unknown) => e instanceof ArcaError && e.code === 'TICKET_UNAVAILABLE')
})

// ---------------------------------------------------------------------------
test('Factura A: responsable inscripto con CUIT; monotributo también', () => {
  assert.equal(resolveReceiver({ vatConditionId: 1, docType: 80, docNumber: '20000000001' }).cbteTipo, 1)
  assert.equal(resolveReceiver({ vatConditionId: 6, docType: 80, docNumber: '20000000001' }).cbteTipo, 1)
})
test('Factura B: consumidor final, exento y no categorizado', () => {
  assert.equal(resolveReceiver(undefined).cbteTipo, 6)
  assert.equal(resolveReceiver({ vatConditionId: 4 }).cbteTipo, 6)
  assert.equal(resolveReceiver({ vatConditionId: 7 }).cbteTipo, 6)
})
for (const [name, input] of [
  ['A sin CUIT', { vatConditionId: 1 }],
  ['A con DNI', { vatConditionId: 1, docType: 96, docNumber: '12345678' }],
  ['CUIT corto', { vatConditionId: 1, docType: 80, docNumber: '123' }],
  ['DNI corto', { docType: 96, docNumber: '123' }],
  ['sin identificar con documento', { docType: 99, docNumber: '12345678' }],
  ['tipo de documento desconocido', { docType: 55, docNumber: '1' }],
  ['condición inválida', { vatConditionId: 0 }],
] as const) {
  test(`receptor inválido: ${name}`, () => {
    assert.throws(() => resolveReceiver(input), (e: unknown) => e instanceof ArcaError && e.code === 'INVALID_RECEIVER')
  })
}

test('emite Factura A cuando el receptor es responsable inscripto con CUIT', async () => {
  const { deps, rpcCalls, calls } = build({ begin: doc({ cbte_tipo: 1, receiver_doc_type: 80, receiver_doc_number: '20000000001', receiver_vat_condition_id: 1 }) })
  await emitInvoice(deps, { ...INPUT, receiver: { vatConditionId: 1, docType: 80, docNumber: '20000000001' } })
  assert.equal(rpcCalls.find((c) => c.name === 'fiscal_begin')!.args.p_cbte_tipo, 1)
  assert.deepEqual(calls.find((c) => c.name === 'ultimo')!.args, { ptoVta: 11, cbteTipo: 1 })
})

// ---------------------------------------------------------------------------
// Notas de crédito (contrato §22.5)
// ---------------------------------------------------------------------------
const FACTURA_B = doc({ id: 'inv-1', status: 'authorized', cbte_nro: 3, cae: '86461234567890', cae_expires_on: '2026-11-27', authorized_at: iso(60) })

test('nota de crédito: tipo de la factura + 2, asociada a la factura, mismos importes y receptor', async () => {
  const nota = doc({ id: 'nc-1', kind: 'credit_note', cbte_tipo: 8, cbte_nro: 1 })
  const { deps, calls, rpcCalls } = build({ invoice: FACTURA_B, begin: nota })
  const result = await emitCreditNote(deps, INPUT)
  assert.equal(result.status, 'authorized')
  const begin = rpcCalls.find((c) => c.name === 'fiscal_begin')!.args
  assert.equal(begin.p_kind, 'credit_note')
  assert.equal(begin.p_cbte_tipo, 8)
  assert.equal(begin.p_original_document_id, 'inv-1')
  assert.equal(begin.p_receiver_vat_condition_id, 5)
  assert.deepEqual(calls.find((c) => c.name === 'ultimo')!.args, { ptoVta: 11, cbteTipo: 8 })
  const solicitar = calls.find((c) => c.name === 'solicitar')!.args as Record<string, unknown>
  assert.deepEqual(solicitar.cbtesAsoc, [{ tipo: 6, ptoVta: 11, nro: 3 }])
  assert.equal(solicitar.impTotal, 1210)
})

test('nota de crédito de una Factura A lleva el tipo 3', async () => {
  const facturaA = doc({ id: 'inv-2', status: 'authorized', cbte_tipo: 1, cbte_nro: 9, receiver_doc_type: 80, receiver_doc_number: '20000000001', receiver_vat_condition_id: 1, cae: '86461234567890', cae_expires_on: '2026-11-27', authorized_at: iso(60) })
  const { deps, rpcCalls } = build({ invoice: facturaA, begin: doc({ kind: 'credit_note', cbte_tipo: 3, cbte_nro: 1 }) })
  await emitCreditNote(deps, INPUT)
  assert.equal(rpcCalls.find((c) => c.name === 'fiscal_begin')!.args.p_cbte_tipo, 3)
})

test('sin factura autorizada no hay nota de crédito (NO_INVOICE) y no se llama a ARCA', async () => {
  const sin = build({ invoice: null })
  await assert.rejects(() => emitCreditNote(sin.deps, INPUT), (e: unknown) => e instanceof ArcaError && e.code === 'NO_INVOICE')
  assert.equal(sin.calls.length, 0)
  const pendiente = build({ invoice: doc({ status: 'pending' }) })
  await assert.rejects(() => emitCreditNote(pendiente.deps, INPUT), (e: unknown) => e instanceof ArcaError && e.code === 'NO_INVOICE')
})

test('la nota de crédito también respeta los ambientes (off y producción)', async () => {
  for (const [environment, code] of [['off', 'FISCAL_DISABLED'], ['produccion', 'PRODUCTION_NOT_IMPLEMENTED']] as const) {
    const { deps } = build({ environment, invoice: FACTURA_B })
    await assert.rejects(() => emitCreditNote(deps, INPUT), (e: unknown) => e instanceof ArcaError && e.code === code)
  }
})

// ---------------------------------------------------------------------------
// Contingencia CAEA (contrato §22.6)
// ---------------------------------------------------------------------------
const CAEA_DOC = doc({
  authorization_kind: 'CAEA', status: 'authorized', pto_vta: 12, cbte_nro: 1,
  cae: '12345678901234', cae_expires_on: '2026-11-30', authorized_at: iso(0),
})
const names = (calls: { name: string }[]) => calls.map((c) => c.name)

test('contingencia: la factura sale con CAEA sin llamar a ARCA', async () => {
  const { deps, calls, rpcCalls } = build({ contingency: true, caeaEmit: [CAEA_DOC] })
  const result = await emitInvoice(deps, INPUT)
  assert.equal(result.status, 'authorized')
  assert.equal(result.document.authorization_kind, 'CAEA')
  assert.equal(result.document.pto_vta, 12)
  assert.deepEqual(calls, [])
  assert.deepEqual(names(rpcCalls), ['fiscal_caea_emit'])
  assert.equal(rpcCalls[0].args.p_cbte_tipo, 6)
  assert.equal(rpcCalls[0].args.p_idempotency_key, INPUT.idempotencyKey)
})

test('contingencia: Factura A con CUIT usa el tipo 1', async () => {
  const { deps, rpcCalls } = build({ contingency: true, caeaEmit: [CAEA_DOC] })
  await emitInvoice(deps, { ...INPUT, receiver: { docType: 80, docNumber: '20000000001', vatConditionId: 1 } })
  assert.equal(rpcCalls[0].args.p_cbte_tipo, 1)
})

test('contingencia: desde el umbral se sigue exigiendo identificar', async () => {
  const { deps, rpcCalls } = build({ contingency: true, charged: 10_000_000 })
  await assert.rejects(emitInvoice(deps, INPUT), (e: ArcaError) => e.code === 'IDENTIFICATION_REQUIRED')
  assert.deepEqual(rpcCalls, [])
})

test('contingencia: con la configuración apagada no se emite', async () => {
  const { deps, rpcCalls } = build({ contingency: true, environment: 'off' })
  await assert.rejects(emitInvoice(deps, INPUT), (e: ArcaError) => e.code === 'FISCAL_DISABLED')
  assert.deepEqual(rpcCalls, [])
})

test('contingencia: un CAE nunca enviado se reserva, se descarta y se emite con CAEA', async () => {
  const { deps, calls, rpcCalls } = build({ contingency: true, begin: doc(), caeaEmit: [doc(), CAEA_DOC] })
  const result = await emitInvoice(deps, INPUT)
  assert.equal(result.document.authorization_kind, 'CAEA')
  assert.deepEqual(names(rpcCalls), ['fiscal_caea_emit', 'fiscal_claim', 'fiscal_finish', 'fiscal_caea_emit'])
  assert.equal(finishOf(rpcCalls)[0].args.p_status, 'rejected')
  assert.deepEqual(calls, [])
})

test('contingencia: si otra llamada reservó ese CAE, no se descarta ni se emite con CAEA', async () => {
  const { deps, rpcCalls } = build({ contingency: true, claim: false, caeaEmit: [doc()] })
  const result = await emitInvoice(deps, INPUT)
  assert.equal(result.inProgress, true)
  assert.equal(result.document.authorization_kind, 'CAE')
  assert.deepEqual(names(rpcCalls), ['fiscal_caea_emit', 'fiscal_claim'])
})

test('contingencia: un CAE enviado y ARCA caída queda sin confirmar (nunca CAEA)', async () => {
  const pending = doc({ status: 'unknown', sent_at: iso(SEGUNDOS_EN_VUELO + 60) })
  const { deps, rpcCalls } = build({
    contingency: true, caeaEmit: [pending], consultar: async () => { throw new Error('ARCA caída') },
  })
  const result = await emitInvoice(deps, INPUT)
  assert.equal(result.status, 'unknown')
  assert.equal(result.inProgress, true)
  assert.equal(result.reconcile, 'CONSULT_FAILED')
  assert.deepEqual(finishOf(rpcCalls), [])
})

test('contingencia: un CAE enviado que ARCA confirma queda autorizado con su CAE', async () => {
  const pending = doc({ status: 'unknown', sent_at: iso(SEGUNDOS_EN_VUELO + 60) })
  const { deps, calls } = build({
    contingency: true,
    begin: pending,
    caeaEmit: [pending],
    consultar: async () => ({
      found: true, resultado: 'A', cae: '86461234567890', caeVencimiento: '20261127', impTotal: 1210, cbteNro: 6,
      observations: [], errors: [],
    }),
  })
  const result = await emitInvoice(deps, INPUT)
  assert.equal(result.status, 'authorized')
  assert.equal(result.document.authorization_kind, 'CAE')
  assert.deepEqual(names(calls), ['consultar'])
})

test('contingencia: no se emite una nota de crédito nueva', async () => {
  const invoice = doc({ status: 'authorized', cae: '86461234567890' })
  const { deps, calls, rpcCalls } = build({ contingency: true, invoice })
  await assert.rejects(emitCreditNote(deps, INPUT), (e: ArcaError) => e.code === 'CONTINGENCY_CREDIT_NOTE_NOT_ALLOWED')
  assert.deepEqual(calls, [])
  assert.deepEqual(rpcCalls, [])
})

test('contingencia: una nota de crédito que ya existía se puede retomar', async () => {
  const invoice = doc({ status: 'authorized', cae: '86461234567890' })
  const note = doc({ kind: 'credit_note', cbte_tipo: 8, status: 'authorized', cae: '86461234567891' })
  const { deps } = build({ contingency: true, invoice, begin: note, liveCreditNote: true })
  const result = await emitCreditNote(deps, INPUT)
  assert.equal(result.status, 'authorized')
})

test('la nota de crédito de una factura CAEA asocia su punto de venta y sale con CAE en el habitual', async () => {
  const note = doc({ kind: 'credit_note', cbte_tipo: 8 })
  const { deps, calls, rpcCalls } = build({ invoice: CAEA_DOC, begin: note })
  await emitCreditNote(deps, INPUT)
  assert.deepEqual((calls.find((c) => c.name === 'solicitar')!.args as Record<string, unknown>).cbtesAsoc, [{ tipo: 6, ptoVta: 12, nro: 1 }])
  assert.deepEqual(calls.find((c) => c.name === 'ultimo')!.args, { ptoVta: 11, cbteTipo: 8 })
  assert.equal(names(rpcCalls).includes('fiscal_caea_emit'), false)
})

// ---------------------------------------------------------------------------
// Nombre y domicilio del comprador (§25)
// ---------------------------------------------------------------------------
const CUIT_A = { docType: 80, docNumber: '30712345671', vatConditionId: 1 }
const saveOf = (rpcCalls: { name: string; args: Record<string, unknown> }[]) => rpcCalls.filter((c) => c.name === 'fiscal_receiver_save')

test('resolveReceiverDetails: recorta, acepta solo uno de los dos y nada si no llega ninguno', () => {
  const receiver = resolveReceiver(CUIT_A).receiver
  assert.deepEqual(resolveReceiverDetails({ ...CUIT_A, name: '  Servicios Ficticios SA ', address: ' Calle Falsa 123 ' }, receiver), {
    name: 'Servicios Ficticios SA',
    address: 'Calle Falsa 123',
  })
  assert.deepEqual(resolveReceiverDetails({ ...CUIT_A, address: 'Solo domicilio 1' }, receiver), { name: null, address: 'Solo domicilio 1' })
  assert.equal(resolveReceiverDetails(CUIT_A, receiver), null)
  assert.equal(resolveReceiverDetails({ ...CUIT_A, name: '   ', address: '' }, receiver), null)
  assert.equal(resolveReceiverDetails(undefined, resolveReceiver(undefined).receiver), null)
})

test('resolveReceiverDetails: rechaza consumidor final, largos, saltos de línea y tipos inválidos', () => {
  const receiver = resolveReceiver(CUIT_A).receiver
  const final = resolveReceiver(undefined).receiver
  assert.throws(() => resolveReceiverDetails({ name: 'Alguien' }, final), { code: 'INVALID_RECEIVER' })
  assert.throws(() => resolveReceiverDetails({ ...CUIT_A, name: 'x'.repeat(101) }, receiver), { code: 'INVALID_RECEIVER' })
  assert.throws(() => resolveReceiverDetails({ ...CUIT_A, address: 'x'.repeat(161) }, receiver), { code: 'INVALID_RECEIVER' })
  assert.throws(() => resolveReceiverDetails({ ...CUIT_A, name: 'Uno\nDos' }, receiver), { code: 'INVALID_RECEIVER' })
  assert.throws(() => resolveReceiverDetails({ ...CUIT_A, address: 'Tab\taqui' }, receiver), { code: 'INVALID_RECEIVER' })
  assert.throws(() => resolveReceiverDetails({ ...CUIT_A, name: 5 as unknown as string }, receiver), { code: 'INVALID_RECEIVER' })
  assert.equal(resolveReceiverDetails({ ...CUIT_A, name: 'x'.repeat(100), address: 'y'.repeat(160) }, receiver)?.name?.length, 100)
})

test('factura con nombre y domicilio: se guardan después de reservar el número y antes de reservar el envío', async () => {
  const { deps, rpcCalls } = build()
  const result = await emitInvoice(deps, { ...INPUT, receiver: { ...CUIT_A, name: ' Servicios Ficticios SA ', address: 'Calle Falsa 123, La Banda (4300)' } })
  assert.equal(result.status, 'authorized')
  assert.deepEqual(rpcCalls.map((c) => c.name), ['fiscal_ticket_get', 'fiscal_begin', 'fiscal_receiver_save', 'fiscal_claim', 'fiscal_finish'])
  assert.deepEqual(saveOf(rpcCalls)[0].args, { p_document_id: 'doc-1', p_name: 'Servicios Ficticios SA', p_address: 'Calle Falsa 123, La Banda (4300)' })
})

test('sin nombre ni domicilio no se llama a fiscal_receiver_save (el comportamiento de antes no cambia)', async () => {
  const { deps, rpcCalls } = build()
  await emitInvoice(deps, { ...INPUT, receiver: CUIT_A })
  assert.equal(saveOf(rpcCalls).length, 0)
})

test('consumidor final con nombre: INVALID_RECEIVER y no se llama a nadie', async () => {
  const { deps, calls, rpcCalls } = build()
  await assert.rejects(emitInvoice(deps, { ...INPUT, receiver: { name: 'Alguien' } }), { code: 'INVALID_RECEIVER' })
  assert.equal(calls.length + rpcCalls.length, 0)
})

test('si no se pueden guardar los datos del comprador, no se reserva el envío ni se llama a ARCA para emitir', async () => {
  const { deps, calls, rpcCalls } = build({ receiverSaveFails: true })
  await assert.rejects(emitInvoice(deps, { ...INPUT, receiver: { ...CUIT_A, name: 'X SA' } }))
  assert.equal(rpcCalls.some((c) => c.name === 'fiscal_claim'), false)
  assert.equal(calls.some((c) => c.name === 'solicitar'), false)
})

test('reintento sobre un comprobante ya autorizado: se vuelven a enviar los datos (idempotente) y no se llama a ARCA', async () => {
  const { deps, calls, rpcCalls } = build({ begin: doc({ status: 'authorized', cae: '86461234567890', cae_expires_on: '2026-11-27', authorized_at: iso(60) }) })
  const result = await emitInvoice(deps, { ...INPUT, receiver: { ...CUIT_A, name: 'X SA', address: 'Y 1' } })
  assert.equal(result.status, 'authorized')
  assert.equal(saveOf(rpcCalls).length, 1)
  assert.equal(calls.some((c) => c.name === 'solicitar'), false)
})

test('la solicitud a ARCA y lo que se registra no llevan el nombre ni el domicilio', async () => {
  const { deps, calls, rpcCalls } = build()
  await emitInvoice(deps, { ...INPUT, receiver: { ...CUIT_A, name: 'NOMBRE-SECRETO SA', address: 'DOMICILIO-SECRETO 1' } })
  const solicitud = JSON.stringify(calls.find((c) => c.name === 'solicitar')!.args)
  assert.doesNotMatch(solicitud, /SECRETO/)
  const finish = JSON.stringify(finishOf(rpcCalls))
  assert.doesNotMatch(finish, /SECRETO/)
})

test('nota de crédito: hereda el nombre y el domicilio de la factura que anula', async () => {
  const invoice = doc({ status: 'authorized', cae: '86461234567890', cae_expires_on: '2026-11-27', receiver_doc_type: 80, receiver_doc_number: '30712345671', receiver_vat_condition_id: 1, cbte_tipo: 1 })
  const { deps, rpcCalls } = build({ invoice, receiverDetails: { name: 'Servicios Ficticios SA', address: 'Calle Falsa 123' } })
  await emitCreditNote(deps, INPUT)
  assert.deepEqual(saveOf(rpcCalls)[0].args, { p_document_id: 'doc-1', p_name: 'Servicios Ficticios SA', p_address: 'Calle Falsa 123' })
})

test('nota de crédito de una factura sin datos del comprador: no guarda nada', async () => {
  const invoice = doc({ status: 'authorized', cae: '86461234567890', cae_expires_on: '2026-11-27' })
  const { deps, rpcCalls } = build({ invoice, receiverDetails: null })
  await emitCreditNote(deps, INPUT)
  assert.equal(saveOf(rpcCalls).length, 0)
})

test('contingencia: los datos del comprador se guardan en el comprobante con CAEA', async () => {
  const issued = doc({ id: 'doc-caea', authorization_kind: 'CAEA', status: 'authorized', cae: '12345678901234', cae_expires_on: '2026-11-30', authorized_at: NOW.toISOString() })
  const { deps, rpcCalls } = build({ contingency: true, caeaEmit: [issued] })
  const result = await emitInvoice(deps, { ...INPUT, receiver: { ...CUIT_A, name: 'X SA', address: 'Y 1' } })
  assert.equal(result.document.authorization_kind, 'CAEA')
  assert.deepEqual(saveOf(rpcCalls).map((c) => c.args.p_document_id), ['doc-caea'])
})

test('contingencia: un CAE nunca enviado se descarta y los datos van al comprobante nuevo', async () => {
  const stale = doc({ id: 'doc-viejo', status: 'pending', sent_at: null })
  const issued = doc({ id: 'doc-caea', authorization_kind: 'CAEA', status: 'authorized', cae: '12345678901234', cae_expires_on: '2026-11-30', authorized_at: NOW.toISOString() })
  const { deps, rpcCalls } = build({ contingency: true, caeaEmit: [stale, issued] })
  await emitInvoice(deps, { ...INPUT, receiver: { ...CUIT_A, name: 'X SA', address: 'Y 1' } })
  assert.deepEqual(saveOf(rpcCalls).map((c) => c.args.p_document_id), ['doc-viejo', 'doc-caea'])
})
