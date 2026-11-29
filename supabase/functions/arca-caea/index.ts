// Edge Function `arca-caea`: tarea diaria de la contingencia CAEA (contrato §22.6). La lógica vive en sync.ts.
//
// La llama un cron (GitHub Actions) con el encabezado `x-caea-token`. No usa la sesión de ningún usuario: lee y
// escribe con la clave de servicio, que solo existe dentro de Supabase.
//
//   POST {}                                      -> informa, informa "sin movimiento" y pide el código que falte
//   POST { "action": "retry", "document_id" }    -> vuelve a poner en cola un informe rechazado (a pedido de una persona)
//   -> 200 sin problemas | 409 hay algo para mirar | 401 token | 4xx/5xx error
//
// Secretos (ninguno va al repositorio): CAEA_CRON_TOKEN (32 caracteres o más), ARCA_CUIT, ARCA_CERT_PEM,
// ARCA_KEY_PEM, ARCA_ENVIRONMENT (como en arca-emitir) y ARCA_CAEA_PEDIR ("si" habilita pedir códigos).
// La respuesta se imprime en un registro público: solo códigos y cantidades.
import {
  ArcaError,
  callCompConsultar,
  callUltimoAutorizado,
  requestAccessTicket,
  type ArcaEnvironment,
} from '../arca-homologacion/arca.ts'
import {
  callCaeaConsultar,
  callCaeaInformar,
  callCaeaSolicitar,
  callPtosVenta,
  callSinMovimiento,
} from '../arca-homologacion/arca_caea.ts'
import { syncCaea, type CaeaCode, type ReportRow, type SyncDeps } from './sync.ts'

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function env(name: string): string {
  const value = Deno.env.get(name)
  if (!value) throw new ArcaError('NOT_CONFIGURED', `Falta ${name} en la función`)
  return value
}

/** Comparación en tiempo constante; un token ausente o corto nunca vale. */
function validToken(received: string, expected: string): boolean {
  if (expected.length < 32 || received.length !== expected.length) return false
  let diff = 0
  for (let i = 0; i < expected.length; i++) diff |= received.charCodeAt(i) ^ expected.charCodeAt(i)
  return diff === 0
}

function functionEnvironment(): ArcaEnvironment {
  const value = Deno.env.get('ARCA_ENVIRONMENT')
  if (value === undefined || value === '' || value === 'homologacion') return 'homologacion'
  if (value === 'produccion') return 'produccion'
  throw new ArcaError('NOT_CONFIGURED', 'ARCA_ENVIRONMENT debe ser homologacion o produccion')
}

function database() {
  const url = env('SUPABASE_URL')
  const serviceKey = env('SUPABASE_SERVICE_ROLE_KEY')
  const headers = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' }
  const PAGE = 1000
  return {
    /** Todas las filas de la consulta: PostgREST corta cada respuesta, así que se pide por páginas. */
    async select<T>(path: string): Promise<T[]> {
      const rows: T[] = []
      for (let offset = 0; ; offset += PAGE) {
        const response = await fetch(`${url}/rest/v1/${path}&limit=${PAGE}&offset=${offset}`, { headers })
        if (!response.ok) throw new ArcaError('READ_FAILED', `HTTP ${response.status}`)
        const page = (await response.json()) as T[]
        rows.push(...page)
        if (page.length < PAGE) return rows
      }
    },
    async rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
      const response = await fetch(`${url}/rest/v1/rpc/${name}`, { method: 'POST', headers, body: JSON.stringify(args) })
      const text = await response.text()
      if (!response.ok) {
        let code = 'RPC_ERROR'
        try {
          const message = String((JSON.parse(text) as { message?: string }).message ?? '')
          // Solo códigos de negocio: otros mensajes podrían traer datos.
          if (/^[A-Z_]{3,60}$/.test(message)) code = message
        } catch { /* cuerpo no JSON */ }
        throw new ArcaError(code, code)
      }
      return (text === '' ? null : JSON.parse(text)) as T
    },
  }
}

function makeDeps(environment: ArcaEnvironment): SyncDeps {
  const db = database()
  const cuit = env('ARCA_CUIT')
  const certPem = env('ARCA_CERT_PEM').replace(/\\n/g, '\n')
  const keyPem = env('ARCA_KEY_PEM').replace(/\\n/g, '\n')
  const digest = Deno.env.get('ARCA_DIGEST') === 'sha1' ? ('sha1' as const) : ('sha256' as const)
  const auth = (ticket: { token: string; sign: string }) => ({ token: ticket.token, sign: ticket.sign, cuit, environment })
  return {
    environment,
    allowRequest: Deno.env.get('ARCA_CAEA_PEDIR') === 'si',
    settings: async () => {
      const rows = await db.select<{ environment: string; caea_pto_vta: number | null }>(
        'fiscal_settings?select=environment,caea_pto_vta&order=created_at',
      )
      if (!rows[0]) throw new ArcaError('NOT_CONFIGURED', 'No hay configuración fiscal')
      return rows[0]
    },
    codes: () =>
      db.select<CaeaCode>(
        `arca_caea?select=id,period,fortnight,code,valid_from,valid_to,report_deadline&environment=eq.${environment}&order=period,fortnight`,
      ),
    openReports: () =>
      db.select<ReportRow>(
        'arca_caea_reports?select=id,document_id,status,sent_at,document:fiscal_documents!inner(*),caea:arca_caea(code,report_deadline)' +
          `&status=in.(pending,unknown)&document.environment=eq.${environment}&order=created_at,id`,
      ),
    rejectedCount: async () => {
      const rows = await db.select<{ rejected_documents: number }>(
        `v_arca_caea_status?select=rejected_documents&environment=eq.${environment}&rejected_documents=gt.0&order=caea_id`,
      )
      return rows.reduce((t, r) => t + Number(r.rejected_documents), 0)
    },
    settledCodeIds: async (ptoVta) => {
      const done = await db.select<{ caea_id: string }>(`arca_caea_no_movement?select=caea_id&pto_vta=eq.${ptoVta}&order=caea_id`)
      const used = await db.select<{ caea_id: string }>(
        `arca_caea_reports?select=caea_id,document:fiscal_documents!inner(pto_vta)&document.pto_vta=eq.${ptoVta}&order=id`,
      )
      return [...done, ...used].map((r) => r.caea_id)
    },
    lastNumber: async (ptoVta, cbteTipo) => {
      const response = await db.select<{ cbte_nro: number }>(
        `fiscal_documents?select=cbte_nro&environment=eq.${environment}&pto_vta=eq.${ptoVta}&cbte_tipo=eq.${cbteTipo}` +
          '&authorization_kind=eq.CAEA&status=eq.authorized&order=cbte_nro.desc',
      )
      return Number(response[0]?.cbte_nro ?? 0)
    },
    rpc: db.rpc,
    arca: {
      login: () => requestAccessTicket({ certPem, keyPem, digest, environment }),
      ptosVenta: (ticket) => callPtosVenta(auth(ticket)),
      ultimo: (ticket, ptoVta, cbteTipo) => callUltimoAutorizado({ ...auth(ticket), ptoVta, cbteTipo }),
      solicitar: (ticket, period) => callCaeaSolicitar(auth(ticket), period),
      consultar: (ticket, period) => callCaeaConsultar(auth(ticket), period),
      informar: (ticket, args) => callCaeaInformar(auth(ticket), args),
      sinMovimiento: (ticket, args) => callSinMovimiento(auth(ticket), args),
      consultarComprobante: (ticket, ptoVta, cbteTipo, cbteNro) =>
        callCompConsultar({ ...auth(ticket), ptoVta, cbteTipo, cbteNro }),
    },
    now: () => new Date(),
  }
}

Deno.serve(async (request: Request) => {
  if (request.method !== 'POST') return json(405, { ok: false, code: 'METHOD_NOT_ALLOWED' })
  if (!validToken(request.headers.get('x-caea-token') ?? '', Deno.env.get('CAEA_CRON_TOKEN') ?? '')) {
    return json(401, { ok: false, code: 'NOT_AUTHORIZED' })
  }
  try {
    const body = (await request.json().catch(() => ({}))) as { action?: string; document_id?: string }
    const action = body.action ?? 'sync'
    if (action === 'retry') {
      if (!UUID.test(body.document_id ?? '')) return json(400, { ok: false, code: 'INVALID_REQUEST' })
      const report = await database().rpc<{ status: string }>('fiscal_caea_report_retry', { p_document_id: body.document_id })
      return json(200, { ok: true, status: report.status })
    }
    if (action !== 'sync') return json(400, { ok: false, code: 'INVALID_REQUEST' })
    const summary = await syncCaea(makeDeps(functionEnvironment()))
    return json(summary.ok ? 200 : 409, summary)
  } catch (error) {
    if (error instanceof ArcaError) return json(502, { ok: false, code: error.code })
    console.error('arca-caea: error inesperado', error instanceof Error ? error.name : 'desconocido')
    return json(500, { ok: false, code: 'INTERNAL_ERROR' })
  }
})
