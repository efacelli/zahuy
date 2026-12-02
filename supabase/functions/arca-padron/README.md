# `arca-padron`: datos del comprador desde el padrón de ARCA

Contrato §25. La lógica está en `padron.ts` (sin Deno ni variables de entorno) y se prueba con simulaciones en
`padron_test.ts`. **No está desplegada en ningún proyecto.**

Consulta el servicio de constancia de inscripción (`ws_sr_constancia_inscripcion`, método `getPersona_v2`) por el CUIT
del comprador y devuelve solo lo que necesita la factura. La pantalla de la caja (efacelli) lo ofrece al completar un CUIT.

## Llamada

`POST` con la sesión de quien factura (`verify_jwt = true`; además se comprueba que el usuario esté activo).

```json
{ "cuit": "30-71234567-1" }
```

Se aceptan guiones y espacios. Respuesta `200`:

```json
{
  "ok": true, "environment": "homologacion", "found": true, "cuit": "30712345671",
  "personType": "JURIDICA", "name": "SERVICIOS FICTICIOS SA", "address": "AV SIEMPRE VIVA 742, CORDOBA (5000)",
  "keyState": "ACTIVO", "vat": { "suggestedConditionId": null, "basis": "ninguno" }
}
```

- `name`: «Apellido Nombre» de una persona física o la razón social (hasta 100 caracteres).
- `address`: «dirección, localidad, provincia (CP)», sin lo que falte (hasta 160).
- `keyState`: `ACTIVO` o `INACTIVO`. La caja lo avisa; no bloquea nada.
- `vat.suggestedConditionId` es **una sugerencia** (P-82): `1` si el IVA figura activo, `6` si está en monotributo, `4`
  si figura como IVA exento, y `null` si no se puede decidir de manera unívoca (`basis`: `iva_activo`, `monotributo`,
  `iva_exento`, `ambiguo` o `ninguno`). Quien factura la confirma o la cambia.
- Nunca se devuelve el XML de ARCA, ni impuestos ni actividades.

| Código | HTTP | Qué significa |
|---|---|---|
| `INVALID_REQUEST` / `INVALID_CUIT` | 400 | Falta el CUIT, o no tiene 11 dígitos con dígito verificador válido |
| `NOT_AUTHENTICATED` / `NOT_AUTHORIZED` | 401 / 403 | Sin sesión, o usuario inactivo |
| `PADRON_NOT_FOUND` | 404 | ARCA no tiene datos de ese CUIT (el mensaje de ARCA va en `message`; hay más de un motivo) |
| `PADRON_NOT_AUTHORIZED` | 503 | El servicio no está autorizado para el certificado (alta en el Administrador de Relaciones o WSASS) |
| `PADRON_UNAVAILABLE` | 502 | ARCA no responde o devolvió un error |
| `TICKET_UNAVAILABLE` | 503 | ARCA ya entregó un ticket de acceso que no está guardado: esperar a que venza (hasta 12 horas) |

## Qué guarda y qué no

- **No guarda datos de la persona.** El nombre y el domicilio se guardan recién al emitir el comprobante, por `arca-emitir`
  (`fiscal_receiver_save`, §25.3).
- Cada consulta deja una fila en `padron_lookups` (quién, cuándo y si encontró, no encontró o hubo un error) mediante
  `fiscal_padron_lookup_log`, **sin el CUIT consultado ni los datos devueltos** (P-83). Si el registro falla, la consulta sigue:
  no frena a quien factura.
- Los registros de la función no incluyen el CUIT ni los datos: solo el tipo de error.

## Secretos y ambiente

Los mismos que `arca-emitir` (`ARCA_CUIT`, `ARCA_CERT_PEM`, `ARCA_KEY_PEM`, `ARCA_ENVIRONMENT`, `ARCA_DIGEST`); ninguno va al
repositorio. Un ambiente por función: sin `ARCA_ENVIRONMENT`, o con cualquier valor distinto de `produccion`, trabaja en
homologación. El ticket de acceso del servicio se guarda aparte del de facturación (`fiscal_ticket_*`, servicio
`ws_sr_constancia_inscripcion`).

**Antes de usarla en un ambiente hay que autorizar el servicio** para el certificado de ese ambiente (en homologación, en
WSASS: «Crear Autorización a Servicio»; en producción, en el Administrador de Relaciones). Cada ambiente por separado.

## Direcciones de ARCA

| Ambiente | Dirección | Estado |
|---|---|---|
| Homologación | `https://awshomo.afip.gov.ar/sr-padron/webservices/personaServiceA5` | Probada el 2026-12-02. El manual V.4.1 indica `awshomo.arca.gob.ar`, que **no resuelve** |
| Producción | `https://aws.arca.gob.ar/sr-padron/webservices/personaServiceA5` | La dirección resuelve; **sin probar** |

## Pruebas

```powershell
node --test supabase/functions/arca-padron/padron_test.ts
```

Cubren el CUIT, el pedido SOAP, la lectura de la respuesta (persona física y jurídica, monotributo, IVA exento, casos ambiguos,
CUIT inexistente, clave inactiva, domicilio sin localidad), las fallas de ARCA, el ticket de acceso y el registro de consultas.
No se prueba contra ARCA real en CI.
