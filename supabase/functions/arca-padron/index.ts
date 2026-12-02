// Edge Function `arca-padron` (contrato §25): datos del comprador desde la constancia de inscripción de ARCA.
// La lógica vive en padron.ts (probada con simulaciones); este archivo solo conecta la sesión, la base y ARCA.
//
//   POST { "cuit": "<11 dígitos>" } con la sesión de quien factura (JWT)
//   -> 200 { ok: true, found: true, cuit, personType, name, address, keyState, vat: { suggestedConditionId, basis } }
//   -> 404 { ok: false, found: false, code: 'PADRON_NOT_FOUND', message }
//   -> 400 INVALID_CUIT | 401 NOT_AUTHENTICATED | 403 NOT_AUTHORIZED | 503 PADRON_NOT_AUTHORIZED / TICKET_UNAVAILABLE | 502 PADRON_UNAVAILABLE
//
// Reglas (CLAUDE.md, §25): el ambiente lo fija el secreto ARCA_ENVIRONMENT (como arca-emitir); mismo certificado;
// nunca se devuelve el XML crudo, el token ni la firma; NUNCA se registra el CUIT consultado ni lo devuelto. Cada consulta
// deja una fila en padron_lookups (quién, cuándo y resultado).
import {
  ArcaError,
  PADRON_HOMO_URL,
  PADRON_PROD_URL,
  requestAccessTicket,
  soapPost,
  type ArcaEnvironment,
} from '../arca-homologacion/arca.ts'
import { getTicket } from '../arca-emitir/emitir.ts'
import { lookupPersona, PADRON_SERVICE } from './padron.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function env(name: string): string {
  const value = Deno.env.get(name)
  if (!value) throw new ArcaError('NOT_CONFIGURED', `Falta ${name} en la función`)
  return value
}

function functionEnvironment(): ArcaEnvironment {
  const value = Deno.env.get('ARCA_ENVIRONMENT')
  if (value === undefined || value === '' || value === 'homologacion') return 'homologacion'
  if (value === 'produccion') return 'produccion'
  throw new ArcaError('NOT_CONFIGURED', 'ARCA_ENVIRONMENT debe ser homologacion o produccion')
}

/** Usuario activo con su propia sesión. */
async function authenticate(request: Request): Promise<string> {
  const authorization = request.headers.get('Authorization') ?? ''
  const url = env('SUPABASE_URL')
  const anonKey = env('SUPABASE_ANON_KEY')
  if (!authorization.startsWith('Bearer ')) throw new ArcaError('NOT_AUTHENTICATED', 'Sin sesión')
  const headers = { apikey: anonKey, Authorization: authorization }
  const userResponse = await fetch(`${url}/auth/v1/user`, { headers })
  if (!userResponse.ok) throw new ArcaError('NOT_AUTHENTICATED', 'Sesión inválida')
  const user = (await userResponse.json()) as { id?: string }
  if (!user.id || !UUID.test(user.id)) throw new ArcaError('NOT_AUTHENTICATED', 'Sesión inválida')
  const profile = await fetch(`${url}/rest/v1/profiles?select=is_active&id=eq.${user.id}`, { headers })
  const rows = profile.ok ? ((await profile.json()) as { is_active: boolean }[]) : []
  if (rows[0]?.is_active !== true) throw new ArcaError('NOT_AUTHORIZED', 'Usuario inactivo')
  return user.id
}

const STATUS: Record<string, number> = {
  INVALID_REQUEST: 400,
  INVALID_CUIT: 400,
  NOT_AUTHENTICATED: 401,
  NOT_AUTHORIZED: 403,
  PADRON_NOT_AUTHORIZED: 503,
  TICKET_UNAVAILABLE: 503,
  NOT_CONFIGURED: 501,
}

const MESSAGES: Record<string, string> = {
  PADRON_NOT_AUTHORIZED: 'El servicio de padrón de ARCA todavía no está autorizado para este comercio.',
  TICKET_UNAVAILABLE: 'ARCA no está disponible por unos minutos. Cargá los datos a mano.',
}

Deno.serve(async (request: Request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (request.method !== 'POST') return json(405, { ok: false, code: 'METHOD_NOT_ALLOWED' })

  const url = Deno.env.get('SUPABASE_URL') ?? ''
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
  const service = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' }
  const rpc = async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
    const response = await fetch(`${url}/rest/v1/rpc/${name}`, { method: 'POST', headers: service, body: JSON.stringify(args) })
    const body = await response.text()
    if (!response.ok) throw new ArcaError('RPC_ERROR', 'Error de la base')
    return (body ? JSON.parse(body) : null) as T
  }
  /** Quién consultó y con qué resultado (nunca el CUIT). Si falla, la consulta sigue. */
  const log = async (userId: string, outcome: 'found' | 'not_found' | 'error') => {
    await rpc('fiscal_padron_lookup_log', { p_user_id: userId, p_outcome: outcome }).catch(() => {})
  }

  let userId: string | null = null
  try {
    const body = (await request.json().catch(() => null)) as { cuit?: unknown } | null
    const cuit = typeof body?.cuit === 'string' ? body.cuit.replace(/\D/g, '') : ''
    if (!cuit) throw new ArcaError('INVALID_REQUEST', 'Falta el CUIT')
    const environment = functionEnvironment()
    userId = await authenticate(request)

    const certPem = env('ARCA_CERT_PEM').replace(/\\n/g, '\n')
    const keyPem = env('ARCA_KEY_PEM').replace(/\\n/g, '\n')
    const digest = Deno.env.get('ARCA_DIGEST') === 'sha1' ? ('sha1' as const) : ('sha256' as const)
    const padronUrl = environment === 'produccion' ? PADRON_PROD_URL : PADRON_HOMO_URL

    const result = await lookupPersona(
      {
        cuitRepresentada: env('ARCA_CUIT'),
        ticket: () =>
          getTicket(
            { rpc, arca: { login: () => requestAccessTicket({ certPem, keyPem, digest, environment, service: PADRON_SERVICE }) } },
            environment,
            PADRON_SERVICE,
          ),
        call: async (soap) => {
          try {
            return await soapPost(padronUrl, '', soap)
          } catch (error) {
            if (error instanceof ArcaError && error.code === 'URL_NOT_ALLOWED') throw error
            throw new ArcaError('PADRON_UNAVAILABLE', 'ARCA no respondió')
          }
        },
      },
      cuit,
    )

    await log(userId, result.found ? 'found' : 'not_found')
    if (!result.found) return json(404, { ok: false, found: false, code: 'PADRON_NOT_FOUND', message: result.message })
    return json(200, { ok: true, cuit, ...result })
  } catch (error) {
    if (userId) await log(userId, 'error')
    if (error instanceof ArcaError) {
      return json(STATUS[error.code] ?? 502, { ok: false, code: STATUS[error.code] ? error.code : 'PADRON_UNAVAILABLE', message: MESSAGES[error.code] })
    }
    // Nunca se imprime el mensaje (podría traer datos): solo el tipo de error.
    console.error('arca-padron: error inesperado', error instanceof Error ? error.name : 'desconocido')
    return json(500, { ok: false, code: 'INTERNAL_ERROR' })
  }
})
