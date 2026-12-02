# arca-padron

Edge Function del contrato §25: con el CUIT del comprador consulta la constancia de inscripción de ARCA
(`ws_sr_constancia_inscripcion`, `getPersona_v2`) y devuelve nombre o razón social, domicilio fiscal, estado de la clave y una
**sugerencia** de condición frente al IVA. Quien factura confirma o corrige los datos; `arca-emitir` los guarda en
`fiscal_document_receivers` y el comprobante los imprime.

- `POST { "cuit": "<11 dígitos>" }` con la sesión del usuario (JWT, `verify_jwt = true`). Usuario activo, cualquier rol.
- `padron.ts`: lógica pura (SOAP, lectura de la respuesta, sugerencia de IVA), probada con `node --test supabase/functions/arca-padron/padron_test.ts`.
- `index.ts`: sesión, ticket de acceso (mismo certificado y secretos `ARCA_*` que `arca-emitir`, servicio propio en `fiscal_tickets`) y registro
  en `padron_lookups` vía `fiscal_padron_lookup_log` (quién y resultado, **nunca el CUIT**).
- El ambiente lo fija `ARCA_ENVIRONMENT` (`homologacion` o `produccion`).

Requisito en ARCA: el certificado del comercio tiene que tener autorizado el servicio `ws_sr_constancia_inscripcion` en el ambiente que se usa.
Si no, responde `PADRON_NOT_AUTHORIZED` (503) y la caja deja cargar los datos a mano.

Despliegue: `npx supabase functions deploy arca-padron --use-api --project-ref <ref>` (con confirmación humana, ver `docs/DEPLOY.md`).
