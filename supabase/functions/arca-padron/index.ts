// Edge Function `arca-padron`: trae de ARCA los datos de una persona por su CUIT para la factura (contrato §25).
// La lógica vive en padron.ts (probada con simulaciones); este archivo solo conecta:
//   - la sesión del usuario (JWT) con la base,
//   - la función `fiscal_padron_lookup_log` de la base (service_role, nunca expuesta al navegador),
//   - ARCA (servicio ws_sr_constancia_inscripcion). El ambiente lo fija el secreto ARCA_ENVIRONMENT, igual que en
//     arca-emitir: sin él, o con cualquier valor distinto de "produccion", la función trabaja en homologación.
//
//   POST { "cuit": "<11 dígitos>" }   (se aceptan guiones y espacios)
//   -> 200 { ok, found: true, cuit, personType, name, address, keyState, vat: { suggestedConditionId, basis } }
//      404 PADRON_NOT_FOUND | 400 INVALID_CUIT | 401 | 403 | 502/503 error de ARCA
//
// Reglas (CLAUDE.md): ningún secreto en el repo (el certificado y la clave están en secretos de la función), nunca se
// devuelven ni se registran el token, la firma, el certificado, la clave, el CUIT consultado ni los datos de la persona.
import { ArcaError, requestAccessTicket, type ArcaEnvironment } from '../arca-homologacion/arca.ts'
import { callPersona, lookupPadron, PADRON_SERVICE, type PadronDeps } from './padron.ts'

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

/** Usuario activo, con su propia sesión. */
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

/** Ambiente que sirve esta instancia: homologación salvo que el secreto diga exactamente 'produccion'. */
function functionEnvironment(): ArcaEnvironment {
  const value = Deno.env.get('ARCA_ENVIRONMENT')
  if (value === undefined || value === '' || value === 'homologacion') return 'homologacion'
  if (value === 'produccion') return 'produccion'
  throw new ArcaError('NOT_CONFIGURED', 'ARCA_ENVIRONMENT debe ser homologacion o produccion')
}

function makeDeps(environment: ArcaEnvironment): PadronDeps {
  const url = env('SUPABASE_URL')
  const serviceKey = env('SUPABASE_SERVICE_ROLE_KEY')
  const cuit = env('ARCA_CUIT')
  // Los secretos multilínea suelen guardarse con \n literales.
  const certPem = env('ARCA_CERT_PEM').replace(/\\n/g, '\n')
  const keyPem = env('ARCA_KEY_PEM').replace(/\\n/g, '\n')
  const digest = Deno.env.get('ARCA_DIGEST') === 'sha1' ? ('sha1' as const) : ('sha256' as const)
  const headers = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' }
  return {
    environment,
    cuit,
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
    arca: {
      login: () => requestAccessTicket({ certPem, keyPem, digest, environment, service: PADRON_SERVICE }),
      persona: (ticket, idPersona) =>
        callPersona({ token: ticket.token, sign: ticket.sign, cuitRepresentada: cuit, idPersona, environment }),
    },
  }
}

const STATUS: Record<string, number> = {
  INVALID_REQUEST: 400,
  INVALID_CUIT: 400,
  NOT_AUTHENTICATED: 401,
  NOT_AUTHORIZED: 403,
  PADRON_NOT_AUTHORIZED: 503,
  PADRON_UNAVAILABLE: 502,
  TICKET_UNAVAILABLE: 503,
  INVALID_TICKET: 502,
  NOT_CONFIGURED: 500,
}

Deno.serve(async (request: Request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (request.method !== 'POST') return json(405, { ok: false, code: 'METHOD_NOT_ALLOWED' })

  let environment: ArcaEnvironment = 'homologacion'
  try {
    const body = (await request.json().catch(() => null)) as { cuit?: unknown } | null
    if (!body || typeof body.cuit !== 'string' || !/^[\d\s-]{11,20}$/.test(body.cuit)) {
      throw new ArcaError('INVALID_REQUEST', 'Falta el cuit (11 dígitos)')
    }
    const cuit = body.cuit.replace(/[\s-]/g, '')
    environment = functionEnvironment()
    const userId = await authenticate(request)
    const result = await lookupPadron(makeDeps(environment), { cuit, userId })
    if (!result.found) return json(404, { ok: false, environment, code: 'PADRON_NOT_FOUND', message: result.message })
    return json(200, { ok: true, environment, ...result })
  } catch (error) {
    if (error instanceof ArcaError) {
      return json(STATUS[error.code] ?? 502, { ok: false, environment, code: error.code, message: error.message })
    }
    // Nunca se imprime el mensaje (podría traer datos): solo el tipo de error.
    console.error('arca-padron: error inesperado', error instanceof Error ? error.name : 'desconocido')
    return json(500, { ok: false, code: 'INTERNAL_ERROR' })
  }
})
