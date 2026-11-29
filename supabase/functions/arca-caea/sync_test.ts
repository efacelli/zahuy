// Pruebas de la tarea diaria de CAEA (sync.ts) con dependencias simuladas: sin red, sin base de datos y sin
// certificados. Todos los datos son ficticios.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ArcaError, type CompConsultarResult } from '../arca-homologacion/arca.ts'
import type { CaeaInformarArgs, CaeaInformarResult, CaeaResult, PuntoDeVenta } from '../arca-homologacion/arca_caea.ts'
import type { FiscalDocument } from '../arca-emitir/emitir.ts'
import { informarArgs, periodsToRequest, syncCaea, todayAr, type CaeaCode, type ReportRow, type SyncDeps } from './sync.ts'

const NOW = new Date('2026-11-20T15:00:00Z') // 20/11 a las 12:00 en Argentina
const CODE = '12345678901234'

function doc(nro: number, over: Partial<FiscalDocument> = {}): FiscalDocument {
  return {
    id: `doc-${nro}`, sale_id: `sale-${nro}`, kind: 'invoice', cbte_tipo: 6, pto_vta: 12, cbte_nro: nro,
    environment: 'homologacion', authorization_kind: 'CAEA', status: 'authorized', cae: CODE, cae_expires_on: '2026-11-30',
    receiver_doc_type: 99, receiver_doc_number: '0', receiver_vat_condition_id: 5,
    imp_total: 1210, imp_neto: 1000, imp_iva: 210, iva_breakdown: [{ id: 5, rate: 21, base: 1000, amount: 210 }],
    observations: [], created_at: '2026-11-18T13:00:00Z', sent_at: null, authorized_at: '2026-11-19T01:30:05Z', ...over,
  }
}

function report(nro: number, over: Partial<ReportRow> = {}, docOver: Partial<FiscalDocument> = {}): ReportRow {
  return {
    id: `rep-${nro}`, document_id: `doc-${nro}`, status: 'pending', sent_at: null, document: doc(nro, docOver),
    caea: { code: CODE, report_deadline: '2026-12-08' }, ...over,
  }
}

const stored = (over: Partial<CaeaCode> = {}): CaeaCode => ({
  id: 'caea-2', period: 202611, fortnight: 2, code: CODE, valid_from: '2026-11-16', valid_to: '2026-11-30',
  report_deadline: '2026-12-08', ...over,
})

const ACCEPTED: CaeaInformarResult = { resultado: 'A', observations: [], errors: [], events: [] }
const GRANTED: CaeaResult = {
  caea: '55555555555555', periodo: 202611, orden: 2, vigenciaDesde: '20261116', vigenciaHasta: '20261130',
  topeInforme: '20261208', observations: [], errors: [],
}
const NOT_GRANTED: CaeaResult = {
  caea: null, periodo: null, orden: null, vigenciaDesde: null, vigenciaHasta: null, topeInforme: null,
  observations: [], errors: [{ code: '15008', msg: 'mensaje con CUIT 20000000001' }],
}
const POINT: PuntoDeVenta = { nro: 12, emisionTipo: 'CAEA', bloqueado: 'N', fechaBaja: null }
const NOT_FOUND: CompConsultarResult = {
  found: false, resultado: null, cae: null, caeVencimiento: null, impTotal: null, cbteNro: null, observations: [],
  errors: [{ code: '602', msg: 'no existe' }],
}

function build(opts: {
  now?: Date
  environment?: 'homologacion' | 'produccion'
  settings?: { environment: string; caea_pto_vta: number | null }
  allowRequest?: boolean
  codes?: CaeaCode[]
  reports?: ReportRow[]
  rejected?: number
  settled?: string[]
  lastNumber?: number
  arcaLast?: number
  claim?: (id: string) => boolean
  informar?: (args: CaeaInformarArgs) => Promise<CaeaInformarResult>
  solicitar?: () => Promise<CaeaResult>
  consultar?: () => Promise<CaeaResult>
  comprobante?: (nro: number) => Promise<CompConsultarResult>
  puntos?: PuntoDeVenta[]
  sinMovimiento?: () => Promise<{ resultado: string; fechaProceso: string | null; errors: { code: string; msg: string }[]; events: [] }>
} = {}) {
  const log: string[] = []
  const rpcCalls: { name: string; args: Record<string, unknown> }[] = []
  const open = [...(opts.reports ?? [])]
  const deps: SyncDeps = {
    environment: opts.environment ?? 'homologacion',
    allowRequest: opts.allowRequest ?? false,
    settings: async () => opts.settings ?? { environment: 'homologacion', caea_pto_vta: 12 },
    codes: async () => opts.codes ?? [stored()],
    openReports: async () => open,
    rejectedCount: async () => opts.rejected ?? 0,
    settledCodeIds: async () => opts.settled ?? [],
    lastNumber: async () => opts.lastNumber ?? 0,
    rpc: (async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args })
      if (name === 'fiscal_ticket_get') return [{ token: 'TOKEN-SECRETO', sign: 'SIGN-SECRETO', expiration_time: '2026-11-21T00:00:00-03:00' }]
      if (name === 'fiscal_caea_report_claim') return opts.claim ? opts.claim(String(args.p_report_id)) : true
      if (name === 'fiscal_caea_report_retry') return { id: `${args.p_document_id}-retry` }
      if (name === 'fiscal_caea_report_finish') {
        const i = open.findIndex((r) => r.id === args.p_report_id)
        if (i >= 0 && args.p_status !== 'unknown') open.splice(i, 1)
        return {}
      }
      if (name === 'fiscal_caea_save' || name === 'fiscal_caea_no_movement_save') return {}
      throw new Error('rpc inesperado ' + name)
    }) as SyncDeps['rpc'],
    arca: {
      login: async () => { throw new Error('no se esperaba pedir otro ticket') },
      ptosVenta: async () => { log.push('ptosVenta'); return { puntos: opts.puntos ?? [POINT], errors: [] } },
      ultimo: async (_t, ptoVta, cbteTipo) => { log.push(`ultimo ${cbteTipo}`); return { ptoVta, cbteTipo, cbteNro: opts.arcaLast ?? 0, errors: [], events: [] } },
      solicitar: async (_t, p) => { log.push(`solicitar ${p.periodo}/${p.orden}`); return await (opts.solicitar ?? (async () => GRANTED))() },
      consultar: async (_t, p) => { log.push(`consultar ${p.periodo}/${p.orden}`); return await (opts.consultar ?? (async () => NOT_GRANTED))() },
      informar: async (_t, args) => { log.push(`informar ${args.cbteTipo}-${args.cbteNro}`); return await (opts.informar ?? (async () => ACCEPTED))(args) },
      sinMovimiento: async (_t, a) => {
        log.push(`sinMovimiento ${a.ptoVta}`)
        return await (opts.sinMovimiento ?? (async () => ({ resultado: 'A', fechaProceso: '20261120', errors: [], events: [] as [] })))()
      },
      consultarComprobante: async (_t, _p, _c, nro) => { log.push(`comprobante ${nro}`); return await (opts.comprobante ?? (async () => NOT_FOUND))(nro) },
    },
    now: () => opts.now ?? NOW,
  }
  return { deps, log, rpcCalls }
}

const finishes = (calls: { name: string; args: Record<string, unknown> }[]) =>
  calls.filter((c) => c.name === 'fiscal_caea_report_finish').map((c) => `${c.args.p_report_id}:${c.args.p_status}`)
const codes = (list: { code: string }[]) => list.map((p) => p.code)

// ---------------------------------------------------------------------------
test('quincenas a pedir: la actual y, desde 5 días antes, la siguiente', () => {
  assert.deepEqual(periodsToRequest('2026-11-10'), [{ periodo: 202611, orden: 1 }])
  assert.deepEqual(periodsToRequest('2026-11-11'), [{ periodo: 202611, orden: 1 }, { periodo: 202611, orden: 2 }])
  assert.deepEqual(periodsToRequest('2026-11-25'), [{ periodo: 202611, orden: 2 }])
  assert.deepEqual(periodsToRequest('2026-11-26'), [{ periodo: 202611, orden: 2 }, { periodo: 202612, orden: 1 }])
  assert.deepEqual(periodsToRequest('2026-12-27'), [{ periodo: 202612, orden: 2 }, { periodo: 202701, orden: 1 }])
  assert.deepEqual(periodsToRequest('2028-02-24'), [{ periodo: 202802, orden: 2 }])
  assert.deepEqual(periodsToRequest('2028-02-25'), [{ periodo: 202802, orden: 2 }, { periodo: 202803, orden: 1 }])
})

test('la fecha es la de Argentina', () => {
  assert.equal(todayAr(new Date('2026-11-16T02:00:00Z')), '2026-11-15')
})

test('el informe usa la fecha y hora de emisión en Argentina y los importes guardados', () => {
  const args = informarArgs(doc(1), CODE)
  assert.equal(args.generadoEn, '20261118223005')
  assert.equal(args.cbteFecha, '20261118')
  assert.deepEqual(args.iva, [{ id: 5, baseImp: 1000, importe: 210 }])
})

test('sin nada pendiente no se habla con ARCA', async () => {
  const { deps, log, rpcCalls } = build()
  const summary = await syncCaea(deps)
  assert.equal(summary.ok, true)
  assert.deepEqual(log, [])
  assert.deepEqual(rpcCalls, [])
})

test('informa en orden de número aunque lleguen desordenados', async () => {
  const { deps, log, rpcCalls } = build({ reports: [report(2), report(1)] })
  const summary = await syncCaea(deps)
  assert.deepEqual(log, ['informar 6-1', 'informar 6-2'])
  assert.deepEqual(finishes(rpcCalls), ['rep-1:accepted', 'rep-2:accepted'])
  assert.equal(summary.reported.accepted, 2)
  assert.equal(summary.ok, true)
})

test('aceptado con observaciones queda observado y la serie sigue', async () => {
  const { deps, rpcCalls } = build({
    reports: [report(1), report(2)],
    informar: async (a) => (a.cbteNro === 1 ? { ...ACCEPTED, observations: [{ code: '1000', msg: 'obs' }] } : ACCEPTED),
  })
  const summary = await syncCaea(deps)
  assert.deepEqual(finishes(rpcCalls), ['rep-1:observed', 'rep-2:accepted'])
  assert.equal(summary.ok, true)
  assert.deepEqual(codes(summary.notes), ['REPORT_OBSERVED'])
})

test('un rechazo detiene su serie y no las demás', async () => {
  const { deps, log, rpcCalls } = build({
    reports: [report(1), report(2), report(1, { id: 'rep-a1', document_id: 'doc-a1' }, { cbte_tipo: 1 })],
    informar: async (a) => (a.cbteTipo === 6 ? { ...ACCEPTED, resultado: 'R', observations: [{ code: '702', msg: 'x' }] } : ACCEPTED),
  })
  const summary = await syncCaea(deps)
  assert.deepEqual(log, ['informar 1-1', 'informar 6-1'])
  assert.deepEqual(finishes(rpcCalls), ['rep-a1:accepted', 'rep-1:rejected'])
  assert.equal(summary.ok, false)
  assert.deepEqual(summary.problems[0].arcaCodes, ['702'])
})

test('sin respuesta queda unknown y no se manda el siguiente', async () => {
  const { deps, log, rpcCalls } = build({ reports: [report(1), report(2)], informar: async () => { throw new Error('corte') } })
  const summary = await syncCaea(deps)
  assert.deepEqual(log, ['informar 6-1'])
  assert.deepEqual(finishes(rpcCalls), ['rep-1:unknown'])
  assert.deepEqual(codes(summary.problems), ['NO_RESPONSE'])
})

test('respuesta sin pronunciarse sobre el comprobante: unknown, no rechazado', async () => {
  const { deps, rpcCalls } = build({
    reports: [report(1)], informar: async () => ({ resultado: '', observations: [], errors: [{ code: '600', msg: 'x' }], events: [] }),
  })
  const summary = await syncCaea(deps)
  assert.deepEqual(finishes(rpcCalls), ['rep-1:unknown'])
  assert.deepEqual(codes(summary.problems), ['REPORT_NOT_EVALUATED'])
})

test('un unknown se consulta; si ARCA lo tiene igual, queda aceptado sin reenviar', async () => {
  const { deps, log, rpcCalls } = build({
    reports: [report(1, { status: 'unknown', sent_at: '2026-11-20T10:00:00Z' })],
    comprobante: async () => ({ ...NOT_FOUND, found: true, resultado: 'A', cae: CODE, impTotal: 1210, errors: [] }),
  })
  await syncCaea(deps)
  assert.deepEqual(log, ['comprobante 1'])
  assert.deepEqual(finishes(rpcCalls), ['rep-1:accepted'])
})

test('si ARCA tiene otro importe o código, no se toca y avisa', async () => {
  for (const other of [{ impTotal: 999, cae: CODE }, { impTotal: 1210, cae: '99999999999999' }]) {
    const { deps, rpcCalls } = build({
      reports: [report(1, { status: 'unknown' })],
      comprobante: async () => ({ ...NOT_FOUND, found: true, resultado: 'A', errors: [], ...other }),
    })
    const summary = await syncCaea(deps)
    assert.deepEqual(finishes(rpcCalls), [])
    assert.deepEqual(codes(summary.problems), ['MISMATCH_WITH_ARCA'])
  }
})

test('si ARCA no lo tiene, se reintenta el mismo número', async () => {
  const { deps, log, rpcCalls } = build({ reports: [report(1, { status: 'unknown' })] })
  await syncCaea(deps)
  assert.deepEqual(log, ['comprobante 1', 'informar 6-1'])
  assert.deepEqual(finishes(rpcCalls), ['rep-1:rejected', 'doc-1-retry:accepted'])
  assert.ok(rpcCalls.some((c) => c.name === 'fiscal_caea_report_retry' && c.args.p_document_id === 'doc-1'))
})

test('si la consulta falla, no se rechaza ni se reenvía', async () => {
  const { deps, log, rpcCalls } = build({
    reports: [report(1, { status: 'unknown' })], comprobante: async () => ({ ...NOT_FOUND, errors: [{ code: '600', msg: 'x' }] }),
  })
  const summary = await syncCaea(deps)
  assert.deepEqual(log, ['comprobante 1'])
  assert.deepEqual(finishes(rpcCalls), [])
  assert.deepEqual(codes(summary.problems), ['CONSULT_FAILED'])
})

test('un envío reciente de otra ejecución no se toca', async () => {
  const { deps, log, rpcCalls } = build({ reports: [report(1, { sent_at: '2026-11-20T14:59:30Z' }), report(2)] })
  await syncCaea(deps)
  assert.deepEqual(log, [])
  assert.deepEqual(rpcCalls, [])
})

test('un unknown recién enviado todavía no se consulta', async () => {
  const { deps, log, rpcCalls } = build({ reports: [report(1, { status: 'unknown', sent_at: '2026-11-20T14:59:30Z' })] })
  await syncCaea(deps)
  assert.deepEqual(log, [])
  assert.deepEqual(rpcCalls, [])
})

test('un envío viejo sin cerrar pasa a unknown y se consulta', async () => {
  const { deps, log, rpcCalls } = build({
    reports: [report(1, { sent_at: '2026-11-20T12:00:00Z' })],
    comprobante: async () => ({ ...NOT_FOUND, found: true, resultado: 'A', cae: CODE, impTotal: 1210, errors: [] }),
  })
  await syncCaea(deps)
  assert.deepEqual(finishes(rpcCalls), ['rep-1:unknown', 'rep-1:accepted'])
  assert.deepEqual(log, ['comprobante 1'])
})

test('si la base no deja reservar el envío, avisa y no envía', async () => {
  const { deps, log } = build({ reports: [report(2)], claim: () => false })
  const summary = await syncCaea(deps)
  assert.deepEqual(log, [])
  assert.deepEqual(codes(summary.problems), ['REPORT_BLOCKED'])
})

test('avisa de rechazos sin resolver y de informes vencidos', async () => {
  const { deps } = build({ rejected: 1, reports: [report(1, { caea: { code: CODE, report_deadline: '2026-11-19' } })], claim: () => false })
  const summary = await syncCaea(deps)
  assert.deepEqual(codes(summary.problems), ['REPORT_BLOCKED', 'REPORT_REJECTED_PENDING', 'REPORT_OVERDUE'])
})

test('sin movimiento: solo quincenas terminadas y sin resolver', async () => {
  const old = stored({ id: 'caea-1', fortnight: 1, valid_from: '2026-11-01', valid_to: '2026-11-15', report_deadline: '2026-11-23' })
  const { deps, log, rpcCalls } = build({ codes: [old, stored()] })
  const summary = await syncCaea(deps)
  assert.deepEqual(log, ['sinMovimiento 12'])
  assert.equal(summary.noMovement, 1)
  assert.ok(rpcCalls.some((c) => c.name === 'fiscal_caea_no_movement_save' && c.args.p_caea_id === 'caea-1'))

  const done = build({ codes: [old], settled: ['caea-1'] })
  await syncCaea(done.deps)
  assert.deepEqual(done.log, [])
})

test('sin movimiento rechazado por ARCA no se guarda', async () => {
  const { deps, rpcCalls } = build({
    codes: [stored({ id: 'caea-1', valid_to: '2026-11-15' })],
    sinMovimiento: async () => ({ resultado: 'R', fechaProceso: null, errors: [{ code: '1209', msg: 'x' }], events: [] }),
  })
  const summary = await syncCaea(deps)
  assert.equal(rpcCalls.some((c) => c.name === 'fiscal_caea_no_movement_save'), false)
  assert.deepEqual(codes(summary.problems), ['NO_MOVEMENT_REJECTED'])
})

test('con la facturación apagada se informa igual, pero no se pide ningún código', async () => {
  const { deps, log } = build({ settings: { environment: 'off', caea_pto_vta: 12 }, allowRequest: true, codes: [], reports: [report(1)] })
  await syncCaea(deps)
  assert.deepEqual(log, ['informar 6-1'])
})

test('sin habilitación no se pide el código', async () => {
  const { deps, log } = build({ codes: [] })
  const summary = await syncCaea(deps)
  assert.deepEqual(log, [])
  assert.deepEqual(codes(summary.notes), ['CAEA_REQUEST_DISABLED'])
})

test('habilitado: comprueba el punto de venta y la numeración, pide y guarda con las fechas de ARCA', async () => {
  const { deps, log, rpcCalls } = build({ codes: [], allowRequest: true })
  const summary = await syncCaea(deps)
  assert.deepEqual(log, ['ptosVenta', 'ultimo 1', 'ultimo 6', 'solicitar 202611/2'])
  const save = rpcCalls.find((c) => c.name === 'fiscal_caea_save')!.args
  assert.equal(save.p_code, '55555555555555')
  assert.equal(save.p_valid_from, '2026-11-16')
  assert.equal(save.p_report_deadline, '2026-12-08')
  assert.deepEqual(summary.saved, [{ period: 202611, fortnight: 2 }])
})

test('si ya estaba otorgado se consulta y se guarda ese', async () => {
  const { deps, log, rpcCalls } = build({ codes: [], allowRequest: true, solicitar: async () => NOT_GRANTED, consultar: async () => GRANTED })
  await syncCaea(deps)
  assert.deepEqual(log.slice(-2), ['solicitar 202611/2', 'consultar 202611/2'])
  assert.ok(rpcCalls.some((c) => c.name === 'fiscal_caea_save'))
})

test('si ARCA no lo otorga, no se guarda y el resumen no repite sus mensajes', async () => {
  const { deps, rpcCalls } = build({ codes: [], allowRequest: true, solicitar: async () => NOT_GRANTED })
  const summary = await syncCaea(deps)
  assert.equal(rpcCalls.some((c) => c.name === 'fiscal_caea_save'), false)
  assert.deepEqual(codes(summary.problems), ['CAEA_NOT_GRANTED'])
  assert.deepEqual(summary.problems[0].arcaCodes, ['15008'])
  assert.ok(!JSON.stringify(summary).includes('20000000001'))
})

test('en producción no se pide si ARCA no confirma el punto de venta', async () => {
  for (const puntos of [[], [{ ...POINT, emisionTipo: 'CAE' }], [{ ...POINT, bloqueado: 'S' }], [{ ...POINT, fechaBaja: '20261101' }]]) {
    const { deps, log } = build({
      environment: 'produccion', settings: { environment: 'produccion', caea_pto_vta: 12 }, codes: [], allowRequest: true, puntos,
    })
    const summary = await syncCaea(deps)
    assert.deepEqual(log, ['ptosVenta'])
    assert.deepEqual(codes(summary.problems), ['CAEA_PTO_VTA_NOT_CONFIRMED'])
  }
})

test('si ARCA tiene números que Zahuy no conoce, no se pide', async () => {
  const { deps, log } = build({ codes: [], allowRequest: true, arcaLast: 5, lastNumber: 3 })
  const summary = await syncCaea(deps)
  assert.equal(log.some((l) => l.startsWith('solicitar')), false)
  assert.deepEqual(codes(summary.problems), ['NUMBERING_MISMATCH'])
})

test('una falla al pedir el ticket no impide terminar y no expone nada', async () => {
  const { deps } = build({ reports: [report(1)] })
  deps.rpc = (async () => { throw new ArcaError('TICKET_UNAVAILABLE', 'detalle') }) as SyncDeps['rpc']
  const summary = await syncCaea(deps)
  assert.equal(summary.ok, false)
  assert.deepEqual(codes(summary.problems), ['TICKET_UNAVAILABLE'])
})

test('el resumen no lleva token, firma ni el CAEA', async () => {
  const { deps } = build({ codes: [], allowRequest: true, reports: [report(1)] })
  const text = JSON.stringify(await syncCaea(deps))
  assert.ok(!/TOKEN-SECRETO|SIGN-SECRETO|12345678901234|55555555555555/.test(text))
})
