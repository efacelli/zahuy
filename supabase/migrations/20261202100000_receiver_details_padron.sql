-- Datos del comprador en el comprobante fiscal y registro de consultas al padrón de ARCA (contrato v0.17.0, §25).
--
-- Migración ADITIVA. No modifica ni borra datos existentes y no toca ninguna función ni disparador en uso
-- (fiscal_begin, fiscal_finish, fiscal_caea_emit y los disparadores de fiscal_documents quedan como están):
--   * tabla nueva fiscal_document_receivers: nombre y domicilio del comprador de un comprobante, uno por comprobante,
--     solo-agregado. Los comprobantes anteriores quedan sin fila y se imprimen como hasta ahora;
--   * función fiscal_receiver_save (solo service_role): la escribe la función de emisión y es idempotente;
--   * tabla nueva padron_lookups: quién consultó el padrón y cuándo, sin el CUIT ni los datos devueltos;
--   * función fiscal_padron_lookup_log (solo service_role).
-- Funciona igual en una base que ya tiene la contingencia con CAEA y en una que todavía no la tiene.

-- ---------------------------------------------------------------------------
-- 1. fiscal_document_receivers
-- ---------------------------------------------------------------------------
create table public.fiscal_document_receivers (
  document_id uuid not null,
  name text,
  address text,
  created_at timestamptz not null default now(),
  constraint fiscal_document_receivers_pkey primary key (document_id),
  constraint fiscal_document_receivers_document_id_fkey foreign key (document_id)
    references public.fiscal_documents (id) on delete restrict,
  constraint fiscal_document_receivers_name_check
    check (name is null or (name = trim(name) and length(name) between 1 and 100 and name !~ '[[:cntrl:]]')),
  constraint fiscal_document_receivers_address_check
    check (address is null or (address = trim(address) and length(address) between 1 and 160 and address !~ '[[:cntrl:]]')),
  constraint fiscal_document_receivers_any_check check (name is not null or address is not null)
);

comment on table public.fiscal_document_receivers is
  'Nombre o razón social y domicilio del comprador, tal como se imprimen en el comprobante (§25). No se envían a ARCA. Solo-agregado.';

create trigger fiscal_document_receivers_append_only
  before update or delete on public.fiscal_document_receivers
  for each row execute function private.reject_modification();
create trigger fiscal_document_receivers_no_truncate
  before truncate on public.fiscal_document_receivers
  for each statement execute function private.reject_modification();

alter table public.fiscal_document_receivers enable row level security;
revoke all on table public.fiscal_document_receivers from public, anon, authenticated;
grant select on table public.fiscal_document_receivers to authenticated;

-- Lo ve quien ve el comprobante: la política de fiscal_documents se aplica dentro de la subconsulta.
create policy fiscal_document_receivers_select on public.fiscal_document_receivers
  for select to authenticated
  using (exists (select 1 from public.fiscal_documents d where d.id = fiscal_document_receivers.document_id));

-- ---------------------------------------------------------------------------
-- 2. fiscal_receiver_save
-- ---------------------------------------------------------------------------
create function public.fiscal_receiver_save(p_document_id uuid, p_name text, p_address text)
returns public.fiscal_document_receivers
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_doc public.fiscal_documents;
  v_row public.fiscal_document_receivers;
  v_name text := nullif(trim(p_name), '');
  v_address text := nullif(trim(p_address), '');
begin
  select * into v_doc from public.fiscal_documents d where d.id = p_document_id;
  if not found then
    perform private.raise_business_error('INVALID_FISCAL_DOCUMENT');
  end if;
  -- Un consumidor final sin identificar no lleva datos del comprador.
  if v_doc.receiver_doc_type = 99 then
    perform private.raise_business_error('INVALID_RECEIVER');
  end if;
  if (v_name is null and v_address is null)
     or coalesce(length(v_name), 0) > 100 or coalesce(length(v_address), 0) > 160
     or v_name ~ '[[:cntrl:]]' or v_address ~ '[[:cntrl:]]' then
    perform private.raise_business_error('INVALID_RECEIVER');
  end if;

  perform pg_advisory_xact_lock(hashtextextended('comprador:' || p_document_id::text, 0));
  -- Idempotente: lo primero que se guardó es lo que quedó impreso; un reintento devuelve esa fila.
  select * into v_row from public.fiscal_document_receivers r where r.document_id = p_document_id;
  if found then
    return v_row;
  end if;
  insert into public.fiscal_document_receivers (document_id, name, address)
  values (p_document_id, v_name, v_address)
  returning * into v_row;
  return v_row;
end;
$$;

comment on function public.fiscal_receiver_save(uuid, text, text) is
  'Guarda el nombre y el domicilio del comprador de un comprobante (una sola vez, idempotente). Solo service_role. Contrato §25.';

revoke all on function public.fiscal_receiver_save(uuid, text, text) from public, anon, authenticated;
grant execute on function public.fiscal_receiver_save(uuid, text, text) to service_role;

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
  'Quién consultó el padrón de ARCA, cuándo y con qué resultado (§25, P-83). No guarda el CUIT consultado ni los datos devueltos. Solo-agregado.';

create index padron_lookups_user_id_idx on public.padron_lookups (user_id, created_at desc);

create trigger padron_lookups_append_only
  before update or delete on public.padron_lookups
  for each row execute function private.reject_modification();
create trigger padron_lookups_no_truncate
  before truncate on public.padron_lookups
  for each statement execute function private.reject_modification();

alter table public.padron_lookups enable row level security;
revoke all on table public.padron_lookups from public, anon, authenticated;
grant select on table public.padron_lookups to authenticated;

-- Solo el dueño y el programador (private.is_admin acepta ambos roles).
create policy padron_lookups_select on public.padron_lookups
  for select to authenticated
  using ((select private.is_active_user()) and (select private.is_admin()));

-- ---------------------------------------------------------------------------
-- 4. fiscal_padron_lookup_log
-- ---------------------------------------------------------------------------
create function public.fiscal_padron_lookup_log(p_user_id uuid, p_outcome text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if p_user_id is null or p_outcome is null or p_outcome not in ('found', 'not_found', 'error') then
    perform private.raise_business_error('INVALID_REQUEST');
  end if;
  insert into public.padron_lookups (user_id, outcome) values (p_user_id, p_outcome) returning id into v_id;
  return v_id;
end;
$$;

comment on function public.fiscal_padron_lookup_log(uuid, text) is
  'Registra una consulta al padrón de ARCA: quién y con qué resultado, sin el CUIT ni los datos. Solo service_role. Contrato §25.';

revoke all on function public.fiscal_padron_lookup_log(uuid, text) from public, anon, authenticated;
grant execute on function public.fiscal_padron_lookup_log(uuid, text) to service_role;
