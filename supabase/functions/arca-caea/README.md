# `arca-caea`: tarea diaria de la contingencia CAEA

Contrato §22.6. La lógica está en `sync.ts` (sin Deno ni variables de entorno) y los mensajes a ARCA en
`../arca-homologacion/arca_caea.ts`. **No está desplegada en ningún proyecto.**

## Qué hace en cada corrida

1. **Informa** lo emitido con CAEA, en orden de número. Un rechazo o una respuesta que no se entiende detiene esa
   serie. Un envío sin respuesta se consulta (`FECompConsultar`) antes de reenviar, pasados 2 minutos.
2. Informa **«sin movimiento»** de las quincenas terminadas sin comprobantes.
3. **Pide el código** de la quincena actual y, desde 5 días antes, el de la siguiente. Solo si `ARCA_CAEA_PEDIR=si`,
   la configuración fiscal está en el ambiente de la función y la numeración de ARCA no va por delante de la de la
   base. En producción además exige que ARCA confirme el punto de venta CAEA.

Los pasos 1 y 2 corren aunque la facturación esté apagada: son obligaciones sobre lo ya hecho.

## Llamada

`POST` con el encabezado `x-caea-token`. `verify_jwt = false`: no la llama un usuario.

| Cuerpo | Efecto |
|---|---|
| `{}` | La corrida completa |
| `{"action": "retry", "document_id": "<uuid>"}` | Vuelve a poner en cola un informe **rechazado**, cuando una persona ya corrigió la causa |

`200` sin problemas; `409` hay algo para mirar (el detalle va en `problems`); `401` token incorrecto. La respuesta
se imprime en el registro de GitHub Actions, que es público: lleva solo códigos y cantidades.

| `problems[].code` | Qué significa |
|---|---|
| `REPORT_REJECTED` / `REPORT_REJECTED_PENDING` | ARCA rechazó un informe: la serie queda detenida hasta resolverlo |
| `REPORT_BLOCKED` | Hay un número anterior sin aceptar |
| `NO_RESPONSE` / `REPORT_NOT_EVALUATED` / `CONSULT_FAILED` | ARCA no contestó o no evaluó; se vuelve a intentar |
| `MISMATCH_WITH_ARCA` | ARCA tiene ese número con otro importe o código: lo resuelve una persona |
| `REPORT_OVERDUE` | Hay informes con la fecha tope vencida |
| `NO_MOVEMENT_REJECTED` | ARCA no aceptó el «sin movimiento» |
| `CAEA_NOT_GRANTED` | ARCA no entregó el código |
| `CAEA_PTO_VTA_NOT_CONFIRMED` | El punto de venta no figura como CAEA activo |
| `NUMBERING_MISMATCH` | ARCA tiene comprobantes de ese punto de venta que la base no conoce |

## Secretos (ninguno va al repositorio)

| Nombre | Dónde | Qué es |
|---|---|---|
| `CAEA_CRON_TOKEN` | función y GitHub | Token al azar de 32 caracteres o más |
| `CAEA_URL` | GitHub | Dirección de la función |
| `ARCA_CUIT`, `ARCA_CERT_PEM`, `ARCA_KEY_PEM`, `ARCA_ENVIRONMENT` | función | Los mismos de `arca-emitir` |
| `ARCA_CAEA_PEDIR` | función | `si` habilita pedir códigos. **Cada código otorgado genera una obligación** |

## Desplegar (🔒, lo hace una persona con orden explícita)

1. Migración `20261129100000_fiscal_caea.sql` aplicada (en producción: backup verificado antes).
2. Desplegar `arca-emitir` y `arca-caea`.
3. **Homologación primero** (staging), con `ARCA_CAEA_PEDIR=si`: pedir, consultar, emitir en contingencia, informar y
   «sin movimiento».
4. Cargar el punto de venta CAEA en Configuración → Facturación electrónica.
5. En producción, `ARCA_CAEA_PEDIR=si` solo después de lo anterior. Desde el primer código hay que informar cada
   quincena, se use o no.
6. Los secretos `CAEA_URL` y `CAEA_CRON_TOKEN` en GitHub apuntan a **un** proyecto. GitHub pausa los cron de un
   repositorio público tras 60 días sin actividad: revisar que siga corriendo.

## Pruebas

```bash
npm install --no-save node-forge@1.3.1
node --test supabase/functions/arca-caea/sync_test.ts supabase/functions/arca-homologacion/arca_caea_test.ts
```

Con dependencias simuladas. Además, el 2026-11-29 se corrieron `arca-caea` y `arca-emitir` cargados en Node contra
una base local descartable y un ARCA simulado. **No se probó contra ARCA ni en el runtime de Supabase (Deno).**
Las respuestas simuladas salen del manual WSFEv1 v4.7 y del WSDL de homologación.
