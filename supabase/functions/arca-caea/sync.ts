// Tarea diaria de la contingencia CAEA (contrato §22.6): informar a ARCA lo emitido, informar "sin movimiento" y
// pedir el código de la quincena.
//
// No usa Deno ni lee variables de entorno: recibe sus dependencias y se prueba con simulaciones (sync_test.ts).
//
// Reglas:
//  - Informar y "sin movimiento" son obligaciones sobre lo ya hecho: se cumplen aunque la facturación esté apagada.
//  - Pedir un código crea una obligación: solo si está habilitado (allowRequest), la configuración fiscal está en
//    el ambiente de la función y ARCA confirma el punto de venta CAEA.
//  - Se informa en orden de número. Lo que no se puede resolver con seguridad detiene su serie y queda para una persona.
//  - Un informe sin respuesta no se reenvía a ciegas: primero se consulta el comprobante en ARCA.
//  - El resumen lleva solo códigos y cantidades: se imprime en un registro público. Nunca CUIT, CAEA, documentos,
//    mensajes de ARCA, token ni firma.
import { ARCA_COMPROBANTE_NO_EXISTE, ArcaError, formatArDateTime, type ArcaEnvironment, type CompConsultarResult, type TicketDeAcceso, type UltimoAutorizado } from '../arca-homologacion/arca.ts'
import type { CaeaInformarArgs, CaeaInformarResult, CaeaPeriod, CaeaResult, PuntoDeVenta, SinMovimientoResult } from '../arca-homologacion/arca_caea.ts'
import { getTicket, SEGUNDOS_EN_VUELO, type FiscalDocument } from '../arca-emitir/emitir.ts'

/** ARCA permite pedir el código desde estos días antes de que empiece la quincena. */
export const DIAS_DE_ANTICIPACION = 5
const TIPOS_CAEA = [1, 6]

export type CaeaCode = {
  id: string
  period: number
  fortnight: number
  code: string
  /** AAAA-MM-DD */
  valid_from: string
  valid_to: string
  report_deadline: string
}

export type ReportRow = {
  id: string
  document_id: string
  status: 'pending' | 'unknown'
  sent_at: string | null
  document: FiscalDocument
  caea: { code: string; report_deadline: string }
}

export interface SyncDeps {
  environment: ArcaEnvironment
  /** Secreto de la función: sin él no se piden códigos nuevos. */
  allowRequest: boolean
  settings(): Promise<{ environment: string; caea_pto_vta: number | null }>
  /** Códigos guardados del ambiente. */
  codes(): Promise<CaeaCode[]>
  /** Informes `pending` o `unknown` del ambiente. */
  openReports(): Promise<ReportRow[]>
  /** Comprobantes cuyo informe fue rechazado y no se volvió a intentar. */
  rejectedCount(): Promise<number>
  /** Códigos que ya no necesitan "sin movimiento" en ese punto de venta: informados o con comprobantes. */
  settledCodeIds(ptoVta: number): Promise<string[]>
  /** Mayor número CAEA guardado para el punto de venta y tipo (0 si no hay). */
  lastNumber(ptoVta: number, cbteTipo: number): Promise<number>
  rpc<T>(name: string, args: Record<string, unknown>): Promise<T>
  arca: {
    login(): Promise<TicketDeAcceso>
    ptosVenta(ticket: TicketDeAcceso): Promise<{ puntos: PuntoDeVenta[]; errors: { code: string; msg: string }[] }>
    ultimo(ticket: TicketDeAcceso, ptoVta: number, cbteTipo: number): Promise<UltimoAutorizado>
    solicitar(ticket: TicketDeAcceso, period: CaeaPeriod): Promise<CaeaResult>
    consultar(ticket: TicketDeAcceso, period: CaeaPeriod): Promise<CaeaResult>
    informar(ticket: TicketDeAcceso, args: CaeaInformarArgs): Promise<CaeaInformarResult>
    sinMovimiento(ticket: TicketDeAcceso, args: { ptoVta: number; caea: string }): Promise<SinMovimientoResult>
    consultarComprobante(ticket: TicketDeAcceso, ptoVta: number, cbteTipo: number, cbteNro: number): Promise<CompConsultarResult>
  }
  now(): Date
}

export type Problem = { code: string; ptoVta?: number; cbteTipo?: number; cbteNro?: number; period?: number; fortnight?: number; arcaCodes?: string[] }

export type SyncSummary = {
  ok: boolean
  environment: ArcaEnvironment
  reported: { accepted: number; observed: number; rejected: number; unknown: number }
  noMovement: number
  saved: { period: number; fortnight: number }[]
  problems: Problem[]
  notes: Problem[]
}

/** AAAA-MM-DD en Argentina. */
export const todayAr = (now: Date) => formatArDateTime(now).slice(0, 10)

const isoDate = (yyyymmdd: string) => `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}`
const arcaCodes = (list: { code: string }[]) => list.map((e) => e.code).filter((c) => /^[\w.-]{1,40}$/.test(c))
const errorCode = (error: unknown) => (error instanceof ArcaError ? error.code : 'NO_RESPONSE')

/** Quincena de hoy y, a 5 días o menos de que empiece, también la siguiente. */
export function periodsToRequest(today: string): CaeaPeriod[] {
  const [year, month, day] = today.split('-').map(Number)
  const orden: 1 | 2 = day <= 15 ? 1 : 2
  const periods: CaeaPeriod[] = [{ periodo: year * 100 + month, orden }]
  const nextStart = orden === 1 ? Date.UTC(year, month - 1, 16) : Date.UTC(year, month, 1)
  const days = Math.round((nextStart - Date.UTC(year, month - 1, day)) / 86_400_000)
  if (days <= DIAS_DE_ANTICIPACION) {
    const start = new Date(nextStart)
    periods.push({ periodo: start.getUTCFullYear() * 100 + start.getUTCMonth() + 1, orden: orden === 1 ? 2 : 1 })
  }
  return periods
}

/** Datos del informe a partir del comprobante guardado: la fecha y la hora son las de su emisión. */
export function informarArgs(doc: FiscalDocument, caea: string): CaeaInformarArgs {
  if (!doc.authorized_at) throw new ArcaError('INVALID_DOCUMENT', 'El comprobante no tiene fecha de emisión')
  const generated = formatArDateTime(new Date(doc.authorized_at)).slice(0, 19).replace(/[-:T]/g, '')
  return {
    caea,
    generadoEn: generated,
    cbteFecha: generated.slice(0, 8),
    ptoVta: Number(doc.pto_vta),
    cbteTipo: Number(doc.cbte_tipo),
    cbteNro: Number(doc.cbte_nro),
    docTipo: Number(doc.receiver_doc_type),
    docNro: Number(doc.receiver_doc_number),
    receiverVatConditionId: Number(doc.receiver_vat_condition_id),
    impTotal: Number(doc.imp_total),
    impNeto: Number(doc.imp_neto),
    impIva: Number(doc.imp_iva),
    iva: doc.iva_breakdown.map((i) => ({ id: i.id, baseImp: Number(i.base), importe: Number(i.amount) })),
  }
}

type Run = { deps: SyncDeps; summary: SyncSummary; ticket: () => Promise<TicketDeAcceso> }

function finishReport(run: Run, id: string, status: string, response: unknown = null, observations: unknown = []) {
  return run.deps.rpc('fiscal_caea_report_finish', { p_report_id: id, p_status: status, p_response: response, p_observations: observations })
}

/** Envía un informe reservado. Devuelve true si la serie puede seguir con el número siguiente. */
async function sendReport(run: Run, row: ReportRow, at: Problem): Promise<boolean> {
  const { deps, summary } = run
  const ticket = await run.ticket()
  if ((await deps.rpc<boolean>('fiscal_caea_report_claim', { p_report_id: row.id })) !== true) {
    summary.problems.push({ ...at, code: 'REPORT_BLOCKED' })
    return false
  }
  let result: CaeaInformarResult
  try {
    result = await deps.arca.informar(ticket, informarArgs(row.document, row.caea.code))
  } catch (error) {
    await finishReport(run, row.id, 'unknown', null, [{ code: 'NO_RESPONSE' }])
    summary.reported.unknown++
    summary.problems.push({ ...at, code: errorCode(error) })
    return false
  }
  const observations = [...result.observations, ...result.errors, ...result.events]
  if (result.resultado === 'A') {
    const status = result.observations.length > 0 ? 'observed' : 'accepted'
    await finishReport(run, row.id, status, result, observations)
    summary.reported[status]++
    if (status === 'observed') summary.notes.push({ ...at, code: 'REPORT_OBSERVED', arcaCodes: arcaCodes(result.observations) })
    return true
  }
  if (result.resultado === 'R') {
    await finishReport(run, row.id, 'rejected', result, observations)
    summary.reported.rejected++
    summary.problems.push({ ...at, code: 'REPORT_REJECTED', arcaCodes: arcaCodes([...result.observations, ...result.errors]) })
    return false
  }
  // ARCA no se pronunció sobre el comprobante: la próxima vez se consulta.
  await finishReport(run, row.id, 'unknown', result, observations)
  summary.reported.unknown++
  summary.problems.push({ ...at, code: 'REPORT_NOT_EVALUATED', arcaCodes: arcaCodes(result.errors) })
  return false
}

/** Procesa un informe de la serie. Devuelve true si se puede seguir con el siguiente. */
async function processReport(run: Run, row: ReportRow): Promise<boolean> {
  const { deps, summary } = run
  const doc = row.document
  const at = { code: '', ptoVta: Number(doc.pto_vta), cbteTipo: Number(doc.cbte_tipo), cbteNro: Number(doc.cbte_nro) }

  if (row.status === 'pending' && row.sent_at === null) return await sendReport(run, row, at)
  // Recién enviado: puede estar en camino o procesándose. Ni se consulta ni se reenvía todavía.
  if (row.sent_at !== null && (deps.now().getTime() - Date.parse(row.sent_at)) / 1000 < SEGUNDOS_EN_VUELO) return false
  if (row.status === 'pending') await finishReport(run, row.id, 'unknown', null, [{ code: 'NO_RESPONSE' }])

  const ticket = await run.ticket()
  const found = await deps.arca.consultarComprobante(ticket, at.ptoVta, at.cbteTipo, at.cbteNro)
  if (found.found) {
    const same =
      found.resultado === 'A' && found.cae === row.caea.code &&
      found.impTotal !== null && Math.abs(found.impTotal - Number(doc.imp_total)) < 0.005
    if (!same) {
      summary.problems.push({ ...at, code: 'MISMATCH_WITH_ARCA' })
      return false
    }
    await finishReport(run, row.id, 'accepted', found, [{ code: 'RECONCILED' }])
    summary.reported.accepted++
    return true
  }
  if (!found.errors.some((e) => e.code === ARCA_COMPROBANTE_NO_EXISTE)) {
    summary.problems.push({ ...at, code: 'CONSULT_FAILED', arcaCodes: arcaCodes(found.errors) })
    return false
  }
  // ARCA no lo tiene: es seguro volver a informar el mismo comprobante, con el mismo número.
  await finishReport(run, row.id, 'rejected', found, [{ code: 'NOT_REGISTERED' }])
  const retry = await deps.rpc<{ id: string }>('fiscal_caea_report_retry', { p_document_id: row.document_id })
  return await sendReport(run, { ...row, id: retry.id, status: 'pending', sent_at: null }, at)
}

async function sendPendingReports(run: Run): Promise<void> {
  const rows = [...(await run.deps.openReports())].sort(
    (a, b) =>
      Number(a.document.pto_vta) - Number(b.document.pto_vta) ||
      Number(a.document.cbte_tipo) - Number(b.document.cbte_tipo) ||
      Number(a.document.cbte_nro) - Number(b.document.cbte_nro),
  )
  const stopped = new Set<string>()
  for (const row of rows) {
    const series = `${row.document.pto_vta}/${row.document.cbte_tipo}`
    if (stopped.has(series)) continue
    try {
      if (!(await processReport(run, row))) stopped.add(series)
    } catch (error) {
      stopped.add(series)
      run.summary.problems.push({
        code: errorCode(error),
        ptoVta: Number(row.document.pto_vta),
        cbteTipo: Number(row.document.cbte_tipo),
        cbteNro: Number(row.document.cbte_nro),
      })
    }
  }
}

async function reportNoMovement(run: Run, ptoVta: number, today: string): Promise<void> {
  const { deps, summary } = run
  const settled = new Set(await deps.settledCodeIds(ptoVta))
  for (const code of await deps.codes()) {
    if (code.valid_to >= today || settled.has(code.id)) continue
    const at = { period: code.period, fortnight: code.fortnight, ptoVta }
    try {
      const result = await deps.arca.sinMovimiento(await run.ticket(), { ptoVta, caea: code.code })
      if (result.resultado !== 'A') {
        summary.problems.push({ ...at, code: 'NO_MOVEMENT_REJECTED', arcaCodes: arcaCodes(result.errors) })
        continue
      }
      await deps.rpc('fiscal_caea_no_movement_save', { p_caea_id: code.id, p_pto_vta: ptoVta, p_response: result })
      summary.noMovement++
    } catch (error) {
      summary.problems.push({ ...at, code: errorCode(error) })
    }
  }
}

/** El punto de venta tiene que ser de CAEA, sin bloqueo ni baja, y su numeración no puede ir por delante de la nuestra. */
async function checkPointOfSale(run: Run, ptoVta: number): Promise<boolean> {
  const { deps, summary } = run
  const ticket = await run.ticket()
  const { puntos, errors } = await deps.arca.ptosVenta(ticket)
  const point = puntos.find((p) => p.nro === ptoVta)
  const valid = !!point && point.emisionTipo.toUpperCase().includes('CAEA') && point.bloqueado !== 'S' && point.fechaBaja === null
  if (!valid) {
    const problem = { code: 'CAEA_PTO_VTA_NOT_CONFIRMED', ptoVta, arcaCodes: arcaCodes(errors) }
    // En producción no se pide nada sin la confirmación de ARCA; en homologación queda anotado y se intenta.
    if (deps.environment === 'produccion') {
      summary.problems.push(problem)
      return false
    }
    summary.notes.push(problem)
  }
  for (const cbteTipo of TIPOS_CAEA) {
    const last = await deps.arca.ultimo(ticket, ptoVta, cbteTipo)
    if ((last.cbteNro ?? 0) > (await deps.lastNumber(ptoVta, cbteTipo))) {
      summary.problems.push({ code: 'NUMBERING_MISMATCH', ptoVta, cbteTipo })
      return false
    }
  }
  return true
}

async function requestCodes(run: Run, ptoVta: number, today: string): Promise<void> {
  const { deps, summary } = run
  const stored = await deps.codes()
  const missing = periodsToRequest(today).filter((p) => !stored.some((c) => c.period === p.periodo && c.fortnight === p.orden))
  if (missing.length === 0) return
  if (!deps.allowRequest) {
    summary.notes.push({ code: 'CAEA_REQUEST_DISABLED' })
    return
  }
  if (!(await checkPointOfSale(run, ptoVta))) return

  for (const period of missing) {
    const at = { period: period.periodo, fortnight: period.orden }
    try {
      const ticket = await run.ticket()
      let result = await deps.arca.solicitar(ticket, period)
      // Si ya estaba otorgado (por ejemplo, se perdió la respuesta), ARCA no da otro: se consulta.
      if (!result.caea) {
        const existing = await deps.arca.consultar(ticket, period)
        result = existing.caea ? existing : result
      }
      if (!result.caea || !result.vigenciaDesde || !result.vigenciaHasta || !result.topeInforme) {
        summary.problems.push({ ...at, code: 'CAEA_NOT_GRANTED', arcaCodes: arcaCodes(result.errors) })
        continue
      }
      await deps.rpc('fiscal_caea_save', {
        p_environment: deps.environment,
        p_period: period.periodo,
        p_fortnight: period.orden,
        p_code: result.caea,
        p_valid_from: isoDate(result.vigenciaDesde),
        p_valid_to: isoDate(result.vigenciaHasta),
        p_report_deadline: isoDate(result.topeInforme),
        p_response: result,
        p_observations: result.observations,
      })
      summary.saved.push(at)
      if (result.observations.length > 0) {
        summary.notes.push({ ...at, code: 'CAEA_OBSERVED', arcaCodes: arcaCodes(result.observations) })
      }
    } catch (error) {
      summary.problems.push({ ...at, code: errorCode(error) })
    }
  }
}

export async function syncCaea(deps: SyncDeps): Promise<SyncSummary> {
  const summary: SyncSummary = {
    ok: true,
    environment: deps.environment,
    reported: { accepted: 0, observed: 0, rejected: 0, unknown: 0 },
    noMovement: 0,
    saved: [],
    problems: [],
    notes: [],
  }
  // El ticket de acceso se pide recién cuando hace falta hablar con ARCA.
  let ticket: Promise<TicketDeAcceso> | null = null
  const run: Run = {
    deps,
    summary,
    ticket: () => {
      ticket ??= getTicket(deps, deps.environment).catch((error) => {
        ticket = null
        throw error
      })
      return ticket
    },
  }
  const today = todayAr(deps.now())
  const settings = await deps.settings()

  /** Un paso que falla no impide los demás. */
  const step = async (code: string, work: () => Promise<void>) => {
    try {
      await work()
    } catch (error) {
      summary.problems.push({ code: error instanceof ArcaError ? error.code : code })
    }
  }

  await step('REPORT_STEP_FAILED', () => sendPendingReports(run))
  const ptoVta = settings.caea_pto_vta
  if (ptoVta) {
    await step('NO_MOVEMENT_STEP_FAILED', () => reportNoMovement(run, ptoVta, today))
    if (settings.environment === deps.environment) {
      await step('REQUEST_STEP_FAILED', () => requestCodes(run, ptoVta, today))
    }
  }
  await step('STATUS_STEP_FAILED', async () => {
    if ((await deps.rejectedCount()) > 0) summary.problems.push({ code: 'REPORT_REJECTED_PENDING' })
    // Lo que siga sin informar pasada la fecha tope.
    if ((await deps.openReports()).some((r) => r.caea.report_deadline < today)) summary.problems.push({ code: 'REPORT_OVERDUE' })
  })

  summary.ok = summary.problems.length === 0
  return summary
}
