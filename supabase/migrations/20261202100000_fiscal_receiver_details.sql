-- Datos del comprador en el comprobante fiscal y registro de consultas al padrón (contrato v0.17.0, §25).
--
-- Migración ADITIVA. No modifica ni borra datos existentes ni cambia funciones en uso:
--   * tabla nueva fiscal_document_receivers: nombre o razón social y domicilio del comprador, una fila por
--     comprobante, solo-agregado. Se guarda APARTE de fiscal_documents (no se agregan columnas ni se cambian
--     fiscal_begin ni fiscal_caea_emit) para que:
--       - el trigger de inmutabilidad de fiscal_documents siga igual;
--       - la migración de CAEA (20261129100000, pendiente en producción) no choque con una firma nueva de
--         fiscal_begin al aplicarse después;
--       - funcione también con la factura CAEA, que nace autorizada.
--   * función fiscal_receiver_save (solo service_role): la escribe arca-emitir al crear el comprobante.
--   * tabla nueva padron_lookups y función fiscal_padron_lookup_log (solo service_role): quién consultó el padrón de ARCA
--     y cuándo, sin el CUIT ni los datos devueltos (P-83).
-- Los comprobantes existentes quedan sin fila: se siguen imprimiendo como hasta ahora.

-- ---------------------------------------------------------------------------
-- 1. fiscal_document_receivers
-- ---------------------------------------------------------------------------
create table public.fiscal_document_receivers (
  id uuid not null default gen_random_uuid(),
  document_id uuid not null,
  name text,
  address text,
  created_at timestamptz not null default now(),
  constraint fiscal_document_receivers_pkey primary key (id),
  constraint fiscal_document_receivers_document_id_key unique (document_id),
  constraint fiscal_document_receivers_document_id_fkey
    foreign key (document_id) references public.fiscal_documents (id) on delete restrict,
  constraint fiscal_document_receivers_name_check check (
    name is null or (name = trim(name) and length(name) between 1 and 100 and name !~ '[\r\n]')
  ),
  constraint fiscal_document_receivers_address_check check (
    address is null or (address = trim(address) and length(address) between 1 and 160 and address !~ '[\r\n]')
  ),
  constraint fiscal_document_receivers_some_check check (name is not null or address is not null)
);

comment on table public.fiscal_document_receivers is
  'Nombre o razón social y domicilio del comprador impresos en el comprobante (contrato §25). Copia informativa: no se envía a ARCA. La escribe arca-emitir. Solo-agregado.';

create trigger fiscal_document_receivers_append_only
  before update or delete on public.fiscal_document_receivers
  for each row execute function private.reject_modification();
create trigger fiscal_document_receivers_no_truncate
  before truncate on public.fiscal_document_receivers
  for each statement execute function private.reject_modification();
create trigger fiscal_document_receivers_audit
  after insert on public.fiscal_document_receivers
  for each row execute function private.write_audit_log();

alter table public.fiscal_document_receivers enable row level security;
revoke all on table public.fiscal_document_receivers from public, anon, authenticated;
grant select on table public.fiscal_document_receivers to authenticated;

-- Ve los datos quien ve el comprobante (la política de fiscal_documents se aplica dentro del exists).
create policy fiscal_document_receivers_select on public.fiscal_document_receivers
  for select to authenticated using (
    (select private.is_active_user())
    and exists (select 1 from public.fiscal_documents d where d.id = fiscal_document_receivers.document_id)
  );

-- ---------------------------------------------------------------------------
-- 2. fiscal_receiver_save
-- ---------------------------------------------------------------------------
-- Guarda nombre y domicilio de un comprobante. Vacíos -> no guarda nada (devuelve null). Si ya había datos,
-- devuelve los que había: lo impreso no cambia (un reintento no los reemplaza).
create function public.fiscal_receiver_save(p_document_id uuid, p_name text, p_address text)
returns public.fiscal_document_receivers
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_name text := nullif(trim(coalesce(p_name, '')), '');
  v_address text := nullif(trim(coalesce(p_address, '')), '');
  v_row public.fiscal_document_receivers;
begin
  if (v_name is not null and (length(v_name) > 100 or v_name ~ '[\r\n]'))
     or (v_address is not null and (length(v_address) > 160 or v_address ~ '[\r\n]')) then
    perform private.raise_business_error('INVALID_RECEIVER_DETAILS');
  end if;
  if not exists (select 1 from public.fiscal_documents d where d.id = p_document_id) then
    perform private.raise_business_error('INVALID_FISCAL_DOCUMENT');
  end if;
  if v_name is null and v_address is null then
    return null;
  end if;

  insert into public.fiscal_document_receivers (document_id, name, address)
  values (p_document_id, v_name, v_address)
  on conflict (document_id) do nothing;

  select * into v_row from public.fiscal_document_receivers r where r.document_id = p_document_id;
  return v_row;
end;
$$;

revoke all on function public.fiscal_receiver_save(uuid, text, text) from public, anon, authenticated;
grant execute on function public.fiscal_receiver_save(uuid, text, text) to service_role;
comment on function public.fiscal_receiver_save(uuid, text, text) is
  'Guarda nombre y domicilio del comprador de un comprobante (la primera vez; después devuelve lo guardado). Solo service_role. Contrato §25.';

-- ---------------------------------------------------------------------------
-- 3. padron_lookups
-- ---------------------------------------------------------------------------
create table public.padron_lookups (
  id uuid not null default gen_random_uuid(),
  user_id uuid not null,
  outcome text not null,
  created_at timestamptz not null default now(),
  constraint padron_lookups_pkey primary key (id),
  constraint padron_lookups_user_id_fkey foreign key (user_id) references public.profiles (id) on delete restrict,
  constraint padron_lookups_outcome_check check (outcome in ('found', 'not_found', 'error'))
);

comment on table public.padron_lookups is
  'Consultas al padrón de ARCA: quién, cuándo y resultado. NO guarda el CUIT ni los datos devueltos (contrato §25, P-83). Solo-agregado.';

create index padron_lookups_created_at_idx on public.padron_lookups (created_at desc);

create trigger padron_lookups_append_only
  before update or delete on public.padron_lookups
  for each row execute function private.reject_modification();
create trigger padron_lookups_no_truncate
  before truncate on public.padron_lookups
  for each statement execute function private.reject_modification();

alter table public.padron_lookups enable row level security;
revoke all on table public.padron_lookups from public, anon, authenticated;
grant select on table public.padron_lookups to authenticated;

create policy padron_lookups_select on public.padron_lookups
  for select to authenticated using ((select private.is_active_user()) and (select private.is_admin()));

create function public.fiscal_padron_lookup_log(p_user_id uuid, p_outcome text)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.padron_lookups (user_id, outcome) values (p_user_id, p_outcome);
$$;

revoke all on function public.fiscal_padron_lookup_log(uuid, text) from public, anon, authenticated;
grant execute on function public.fiscal_padron_lookup_log(uuid, text) to service_role;
comment on function public.fiscal_padron_lookup_log(uuid, text) is
  'Registra una consulta al padrón (quién y resultado, sin CUIT ni datos). Solo service_role. Contrato §25.';
