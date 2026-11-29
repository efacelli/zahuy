-- Facturación ARCA: contingencia con CAEA, capa de base de datos (contrato v0.14.1, §22.6).
--
-- ADITIVA sobre lo aplicado: cuatro tablas nuevas, una vista, funciones nuevas y dos "create or replace"
-- (el trigger de alta de fiscal_documents y fiscal_begin, que ahora comparte el cálculo de importes). No
-- agrega ni cambia columnas y no toca ninguna fila. Sin una contingencia activada (nadie puede activarla
-- sin punto de venta CAEA y un código cargado) la facturación se comporta igual que antes.
--
-- No habla con ARCA: pedir el código, informar y "sin movimiento" son tareas de la Edge Function.

-- ---------------------------------------------------------------------------
-- 1. Tablas
-- ---------------------------------------------------------------------------
create table public.fiscal_contingencies (
  id uuid not null default gen_random_uuid(),
  environment text not null,
  reason text not null,
  started_at timestamptz not null default now(),
  started_by uuid not null,
  ended_at timestamptz,
  ended_by uuid,
  constraint fiscal_contingencies_pkey primary key (id),
  constraint fiscal_contingencies_environment_check check (environment in ('homologacion', 'produccion')),
  constraint fiscal_contingencies_reason_check check (length(btrim(reason)) between 1 and 200),
  constraint fiscal_contingencies_end_check check ((ended_at is null) = (ended_by is null)),
  constraint fiscal_contingencies_started_by_fkey foreign key (started_by) references public.profiles (id) on delete restrict,
  constraint fiscal_contingencies_ended_by_fkey foreign key (ended_by) references public.profiles (id) on delete restrict
);

comment on table public.fiscal_contingencies is
  'Períodos en que se factura con CAEA (contrato §22.6). Se abren y cierran a mano, por RPC. No se borran.';

create unique index fiscal_contingencies_open_key on public.fiscal_contingencies (environment) where ended_at is null;

create table public.arca_caea (
  id uuid not null default gen_random_uuid(),
  environment text not null,
  period integer not null,
  fortnight smallint not null,
  code text not null,
  valid_from date not null,
  valid_to date not null,
  report_deadline date not null,
  requested_at timestamptz not null default now(),
  response_payload jsonb,
  observations jsonb not null default '[]'::jsonb,
  constraint arca_caea_pkey primary key (id),
  constraint arca_caea_period_key unique (environment, period, fortnight),
  constraint arca_caea_environment_check check (environment in ('homologacion', 'produccion')),
  constraint arca_caea_period_check check (period between 200001 and 209912 and period % 100 between 1 and 12),
  constraint arca_caea_fortnight_check check (fortnight in (1, 2)),
  constraint arca_caea_code_check check (code ~ '^[0-9]{14}$'),
  constraint arca_caea_dates_check check (valid_from <= valid_to and report_deadline > valid_to),
  constraint arca_caea_no_secrets_check check (
    response_payload is null or not (response_payload ?| array['token', 'sign', 'Token', 'Sign'])
  )
);

comment on table public.arca_caea is
  'Códigos CAEA otorgados por ARCA, uno por quincena y ambiente (contrato §22.6). Inmutable; solo lo escribe la función.';

create table public.arca_caea_reports (
  id uuid not null default gen_random_uuid(),
  document_id uuid not null,
  caea_id uuid not null,
  status text not null default 'pending',
  sent_at timestamptz,
  reported_at timestamptz,
  response_payload jsonb,
  observations jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  constraint arca_caea_reports_pkey primary key (id),
  constraint arca_caea_reports_document_fkey foreign key (document_id) references public.fiscal_documents (id) on delete restrict,
  constraint arca_caea_reports_caea_fkey foreign key (caea_id) references public.arca_caea (id) on delete restrict,
  constraint arca_caea_reports_status_check check (status in ('pending', 'unknown', 'accepted', 'observed', 'rejected')),
  constraint arca_caea_reports_reported_check check (
    (status in ('accepted', 'observed', 'rejected')) = (reported_at is not null)
  ),
  constraint arca_caea_reports_no_secrets_check check (
    response_payload is null or not (response_payload ?| array['token', 'sign', 'Token', 'Sign'])
  )
);

comment on table public.arca_caea_reports is
  'Informe a ARCA de cada comprobante emitido con CAEA (contrato §22.6). Un rechazado queda; el reintento es otra fila.';

-- A lo sumo un informe no rechazado por comprobante.
create unique index arca_caea_reports_live_document_key
  on public.arca_caea_reports (document_id) where status <> 'rejected';
create index arca_caea_reports_document_id_idx on public.arca_caea_reports (document_id);
create index arca_caea_reports_caea_id_idx on public.arca_caea_reports (caea_id);

create table public.arca_caea_no_movement (
  caea_id uuid not null,
  pto_vta integer not null,
  reported_at timestamptz not null default now(),
  response_payload jsonb,
  constraint arca_caea_no_movement_pkey primary key (caea_id, pto_vta),
  constraint arca_caea_no_movement_caea_fkey foreign key (caea_id) references public.arca_caea (id) on delete restrict,
  constraint arca_caea_no_movement_pto_vta_check check (pto_vta between 1 and 99998),
  constraint arca_caea_no_movement_no_secrets_check check (
    response_payload is null or not (response_payload ?| array['token', 'sign', 'Token', 'Sign'])
  )
);

comment on table public.arca_caea_no_movement is
  'Quincenas informadas a ARCA como "sin movimiento" por punto de venta (contrato §22.6). Inmutable.';

-- ---------------------------------------------------------------------------
-- 2. Protecciones (valen para cualquier escritor)
-- ---------------------------------------------------------------------------
-- Una contingencia solo se cierra, una vez.
create function private.fiscal_contingencies_check_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.ended_at is not null or new.ended_at is null
     or (to_jsonb(new) - array['ended_at', 'ended_by']) is distinct from (to_jsonb(old) - array['ended_at', 'ended_by']) then
    perform private.raise_business_error('FISCAL_DOCUMENT_IMMUTABLE');
  end if;
  return new;
end;
$$;

create function private.arca_caea_reports_check_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_changing text[] := array['status', 'sent_at', 'reported_at', 'response_payload', 'observations'];
begin
  if old.status in ('accepted', 'observed', 'rejected')
     or (to_jsonb(new) - v_changing) is distinct from (to_jsonb(old) - v_changing)
     or (old.sent_at is not null and new.sent_at is distinct from old.sent_at) then
    perform private.raise_business_error('FISCAL_DOCUMENT_IMMUTABLE');
  end if;
  if old.status = 'unknown' and new.status = 'pending' then
    perform private.raise_business_error('INVALID_FISCAL_TRANSITION');
  end if;
  return new;
end;
$$;

create trigger fiscal_contingencies_check_update
  before update on public.fiscal_contingencies
  for each row execute function private.fiscal_contingencies_check_update();
create trigger fiscal_contingencies_no_delete
  before delete on public.fiscal_contingencies
  for each row execute function private.reject_modification();
create trigger fiscal_contingencies_audit
  after insert or update on public.fiscal_contingencies
  for each row execute function private.write_audit_log();

create trigger arca_caea_immutable
  before update or delete on public.arca_caea
  for each row execute function private.reject_modification();
create trigger arca_caea_audit
  after insert on public.arca_caea
  for each row execute function private.write_audit_log();

create trigger arca_caea_reports_check_update
  before update on public.arca_caea_reports
  for each row execute function private.arca_caea_reports_check_update();
create trigger arca_caea_reports_no_delete
  before delete on public.arca_caea_reports
  for each row execute function private.reject_modification();
create trigger arca_caea_reports_audit
  after insert or update on public.arca_caea_reports
  for each row execute function private.write_audit_log();

create trigger arca_caea_no_movement_immutable
  before update or delete on public.arca_caea_no_movement
  for each row execute function private.reject_modification();

-- ---------------------------------------------------------------------------
-- 3. Alta de comprobantes: reglas de la contingencia
-- ---------------------------------------------------------------------------
-- Igual que la versión de 20261121110000, más: con contingencia abierta no nace ningún comprobante con CAE;
-- uno con CAEA solo es factura, con contingencia abierta y en el punto de venta CAEA; la nota de crédito de
-- una factura CAEA sale con CAE en el punto de venta habitual y con la original ya informada y aceptada.
create or replace function private.fiscal_documents_check_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_settings public.fiscal_settings;
  v_sale public.sales;
  v_original public.fiscal_documents;
  v_sum_base numeric;
  v_sum_vat numeric;
  v_contingency boolean;
begin
  if new.status <> 'pending' then
    perform private.raise_business_error('INVALID_FISCAL_DOCUMENT');
  end if;
  select * into v_settings from public.fiscal_settings;
  if v_settings.environment is null or v_settings.environment = 'off' or new.environment <> v_settings.environment then
    perform private.raise_business_error('FISCAL_DISABLED');
  end if;
  select * into v_sale from public.sales where id = new.sale_id;
  if not found then
    perform private.raise_business_error('SALE_NOT_FOUND');
  end if;

  -- El comprobante lleva lo cobrado (total + redondeo) y su desglose por alícuota suma el neto y el IVA.
  select coalesce(sum((e ->> 'base')::numeric), 0), coalesce(sum((e ->> 'amount')::numeric), 0)
    into v_sum_base, v_sum_vat
  from jsonb_array_elements(new.iva_breakdown) e;
  if new.imp_total <> v_sale.total_amount + v_sale.rounding_amount
     or v_sum_base <> new.imp_neto or v_sum_vat <> new.imp_iva then
    perform private.raise_business_error('FISCAL_AMOUNT_MISMATCH');
  end if;

  if new.kind = 'invoice' and v_sale.status <> 'completed' then
    perform private.raise_business_error('SALE_VOIDED');
  end if;

  v_contingency := exists (
    select 1 from public.fiscal_contingencies c where c.environment = new.environment and c.ended_at is null
  );
  if new.authorization_kind = 'CAEA' then
    if new.kind <> 'invoice' or not v_contingency or new.pto_vta is distinct from v_settings.caea_pto_vta then
      perform private.raise_business_error('INVALID_FISCAL_DOCUMENT');
    end if;
  elsif v_contingency then
    if new.kind = 'credit_note' then
      perform private.raise_business_error('CONTINGENCY_CREDIT_NOTE_NOT_ALLOWED');
    end if;
    perform private.raise_business_error('CONTINGENCY_ACTIVE');
  end if;

  if new.kind = 'credit_note' then
    select * into v_original from public.fiscal_documents where id = new.original_document_id;
    if not found or v_original.kind <> 'invoice' or v_original.status <> 'authorized'
       or v_original.sale_id <> new.sale_id or v_original.environment <> new.environment
       or new.cbte_tipo <> v_original.cbte_tipo + 2 then
      perform private.raise_business_error('INVALID_FISCAL_DOCUMENT');
    end if;
    if v_original.authorization_kind = 'CAEA' then
      if new.pto_vta is distinct from v_settings.pto_vta then
        perform private.raise_business_error('INVALID_FISCAL_DOCUMENT');
      end if;
      if not exists (
        select 1 from public.arca_caea_reports r
        where r.document_id = v_original.id and r.status in ('accepted', 'observed')
      ) then
        perform private.raise_business_error('CAEA_REPORT_PENDING');
      end if;
    elsif v_original.pto_vta <> new.pto_vta then
      perform private.raise_business_error('INVALID_FISCAL_DOCUMENT');
    end if;
  end if;
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Importes del comprobante: un solo cálculo para CAE y CAEA (contrato §22.4)
-- ---------------------------------------------------------------------------
create function private.fiscal_sale_amounts(
  p_sale_id uuid,
  out charged numeric,
  out neto numeric,
  out iva numeric,
  out breakdown jsonb
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_sale public.sales;
  v_unsupported int;
  v_gross_total numeric(12, 2);
  v_delta numeric(12, 2);
  v_allocated numeric(12, 2) := 0;
  v_groups_total int;
  v_n int := 0;
  v_group record;
  v_gross numeric(12, 2);
  v_base numeric(12, 2);
  v_vat numeric(12, 2);
  v_share numeric(12, 2);
begin
  neto := 0;
  iva := 0;
  breakdown := '[]'::jsonb;

  select * into v_sale from public.sales where id = p_sale_id;
  if not found then
    perform private.raise_business_error('SALE_NOT_FOUND');
  end if;

  select count(*) filter (where i.vat_rate not in (10.50, 21.00)) into v_unsupported
  from public.sale_items i where i.sale_id = p_sale_id;
  if v_unsupported > 0 then
    perform private.raise_business_error('FISCAL_UNSUPPORTED_VAT');
  end if;

  -- Importe del comprobante = lo cobrado (total + redondeo del efectivo).
  charged := v_sale.total_amount + v_sale.rounding_amount;
  select sum(i.net_amount + i.vat_amount), count(distinct i.vat_rate)
    into v_gross_total, v_groups_total
  from public.sale_items i where i.sale_id = p_sale_id;
  v_delta := charged - v_gross_total;

  for v_group in
    select i.vat_rate as rate, sum(i.net_amount) as base, sum(i.vat_amount) as vat
    from public.sale_items i where i.sale_id = p_sale_id
    group by i.vat_rate order by i.vat_rate
  loop
    v_n := v_n + 1;
    if v_delta = 0 then
      -- Sin redondeo: los importes de los ítems, tal cual.
      v_base := v_group.base;
      v_vat := v_group.vat;
    else
      v_gross := v_group.base + v_group.vat;
      -- El redondeo se reparte proporcionalmente al bruto; la última alícuota absorbe el resto de centavos.
      if v_n = v_groups_total then
        v_share := v_delta - v_allocated;
      else
        v_share := round(v_delta * v_gross / v_gross_total, 2);
        v_allocated := v_allocated + v_share;
      end if;
      v_gross := v_gross + v_share;
      v_base := round(v_gross / (1 + v_group.rate / 100), 2);
      v_vat := v_gross - v_base;
    end if;
    neto := neto + v_base;
    iva := iva + v_vat;
    breakdown := breakdown || jsonb_build_object(
      'id', case when v_group.rate = 10.50 then 4 else 5 end,
      'rate', v_group.rate,
      'base', v_base,
      'amount', v_vat
    );
  end loop;
end;
$$;

-- Mismo comportamiento que la versión de 20261121110000; el cálculo pasa a private.fiscal_sale_amounts.
create or replace function public.fiscal_begin(
  p_idempotency_key uuid,
  p_sale_id uuid,
  p_kind text,
  p_cbte_tipo smallint,
  p_arca_last bigint,
  p_created_by uuid,
  p_receiver_doc_type smallint default 99,
  p_receiver_doc_number text default '0',
  p_receiver_vat_condition_id smallint default 5,
  p_original_document_id uuid default null
)
returns public.fiscal_documents
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_settings public.fiscal_settings;
  v_doc public.fiscal_documents;
  v_amounts record;
  v_next bigint;
begin
  select * into v_settings from public.fiscal_settings;
  if v_settings.environment is null or v_settings.environment = 'off' then
    perform private.raise_business_error('FISCAL_DISABLED');
  end if;

  perform private.lock_idempotency_key(p_idempotency_key);
  perform pg_advisory_xact_lock(
    hashtextextended('fiscal:' || v_settings.environment || ':' || v_settings.pto_vta || ':' || p_cbte_tipo, 0)
  );

  -- Reintento: misma clave y misma venta devuelve el documento ya creado.
  select * into v_doc from public.fiscal_documents where idempotency_key = p_idempotency_key;
  if found then
    if v_doc.sale_id = p_sale_id and v_doc.kind = p_kind then
      return v_doc;
    end if;
    perform private.raise_business_error('IDEMPOTENCY_CONFLICT');
  end if;

  -- Si la venta ya tiene un comprobante vivo de ese tipo, se devuelve (se retoma, no se duplica).
  select * into v_doc from public.fiscal_documents
  where sale_id = p_sale_id and kind = p_kind and status in ('pending', 'authorized', 'unknown');
  if found then
    return v_doc;
  end if;

  select * into v_amounts from private.fiscal_sale_amounts(p_sale_id);

  select greatest(coalesce(p_arca_last, 0), coalesce(max(d.cbte_nro), 0)) + 1 into v_next
  from public.fiscal_documents d
  where d.environment = v_settings.environment and d.pto_vta = v_settings.pto_vta and d.cbte_tipo = p_cbte_tipo
    and d.status <> 'rejected';

  insert into public.fiscal_documents (
    sale_id, kind, original_document_id, cbte_tipo, pto_vta, cbte_nro, environment,
    receiver_doc_type, receiver_doc_number, receiver_vat_condition_id,
    imp_total, imp_neto, imp_iva, iva_breakdown, idempotency_key, created_by
  )
  values (
    p_sale_id, p_kind, p_original_document_id, p_cbte_tipo, v_settings.pto_vta, v_next, v_settings.environment,
    coalesce(p_receiver_doc_type, 99), coalesce(p_receiver_doc_number, '0'), coalesce(p_receiver_vat_condition_id, 5),
    v_amounts.charged, v_amounts.neto, v_amounts.iva, v_amounts.breakdown, p_idempotency_key, p_created_by
  )
  returning * into v_doc;

  return v_doc;
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. Activar y desactivar la contingencia (app: encargado, dueño y programador)
-- ---------------------------------------------------------------------------
create function public.start_fiscal_contingency(p_reason text)
returns public.fiscal_contingencies
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_settings public.fiscal_settings;
  v_row public.fiscal_contingencies;
  v_reason text := btrim(coalesce(p_reason, ''));
begin
  if not private.is_active_user() or not private.is_manager_or_admin() then
    perform private.raise_business_error('NOT_AUTHORIZED');
  end if;
  if length(v_reason) not between 1 and 200 then
    perform private.raise_business_error('REASON_REQUIRED');
  end if;
  -- Bloquear la configuración serializa dos activaciones simultáneas.
  select * into v_settings from public.fiscal_settings for update;
  if v_settings.environment is null or v_settings.environment = 'off' then
    perform private.raise_business_error('FISCAL_DISABLED');
  end if;
  if v_settings.caea_pto_vta is null then
    perform private.raise_business_error('CAEA_PTO_VTA_REQUIRED');
  end if;
  if exists (
    select 1 from public.fiscal_contingencies c where c.environment = v_settings.environment and c.ended_at is null
  ) then
    perform private.raise_business_error('CONTINGENCY_ALREADY_ACTIVE');
  end if;
  -- Sin un código vigente no se podría facturar: con la contingencia activa tampoco sale nada con CAE.
  if not exists (
    select 1 from public.arca_caea a
    where a.environment = v_settings.environment and private.today_ar() between a.valid_from and a.valid_to
  ) then
    perform private.raise_business_error('CAEA_NOT_AVAILABLE');
  end if;

  insert into public.fiscal_contingencies (environment, reason, started_by)
  values (v_settings.environment, v_reason, (select auth.uid()))
  returning * into v_row;
  return v_row;
end;
$$;

create function public.end_fiscal_contingency()
returns public.fiscal_contingencies
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.fiscal_contingencies;
begin
  if not private.is_active_user() or not private.is_manager_or_admin() then
    perform private.raise_business_error('NOT_AUTHORIZED');
  end if;
  -- La del ambiente actual; si el ambiente se apagó, la que haya quedado abierta.
  select c.* into v_row from public.fiscal_contingencies c
  where c.ended_at is null
  order by (c.environment = (select s.environment from public.fiscal_settings s)) desc, c.started_at desc
  limit 1
  for update;
  if not found then
    perform private.raise_business_error('CONTINGENCY_NOT_ACTIVE');
  end if;
  update public.fiscal_contingencies
     set ended_at = now(), ended_by = (select auth.uid())
   where id = v_row.id
   returning * into v_row;
  return v_row;
end;
$$;

-- ---------------------------------------------------------------------------
-- 6. Funciones de la Edge Function (solo service_role)
-- ---------------------------------------------------------------------------
create function public.fiscal_caea_save(
  p_environment text,
  p_period integer,
  p_fortnight smallint,
  p_code text,
  p_valid_from date,
  p_valid_to date,
  p_report_deadline date,
  p_response jsonb default null,
  p_observations jsonb default '[]'::jsonb
)
returns public.arca_caea
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.arca_caea;
begin
  perform pg_advisory_xact_lock(hashtextextended('caea:' || p_environment || ':' || p_period || ':' || p_fortnight, 0));
  select * into v_row from public.arca_caea a
  where a.environment = p_environment and a.period = p_period and a.fortnight = p_fortnight;
  if found then
    if v_row.code = p_code then
      return v_row;
    end if;
    perform private.raise_business_error('IDEMPOTENCY_CONFLICT');
  end if;
  insert into public.arca_caea (
    environment, period, fortnight, code, valid_from, valid_to, report_deadline, response_payload, observations
  )
  values (
    p_environment, p_period, p_fortnight, p_code, p_valid_from, p_valid_to, p_report_deadline, p_response,
    coalesce(p_observations, '[]'::jsonb)
  )
  returning * into v_row;
  return v_row;
end;
$$;

-- Emite una factura con CAEA sin hablar con ARCA: el comprobante nace autorizado y con su informe pendiente.
create function public.fiscal_caea_emit(
  p_idempotency_key uuid,
  p_sale_id uuid,
  p_cbte_tipo smallint,
  p_created_by uuid,
  p_receiver_doc_type smallint default 99,
  p_receiver_doc_number text default '0',
  p_receiver_vat_condition_id smallint default 5
)
returns public.fiscal_documents
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_settings public.fiscal_settings;
  v_doc public.fiscal_documents;
  v_caea public.arca_caea;
  v_amounts record;
  v_next bigint;
  v_now timestamptz;
  v_today date;
begin
  select * into v_settings from public.fiscal_settings;
  if v_settings.environment is null or v_settings.environment = 'off' then
    perform private.raise_business_error('FISCAL_DISABLED');
  end if;

  perform private.lock_idempotency_key(p_idempotency_key);
  -- Mismo bloqueo por serie que fiscal_begin: la numeración sirve para las dos cajas.
  perform pg_advisory_xact_lock(hashtextextended(
    'fiscal:' || v_settings.environment || ':' || coalesce(v_settings.caea_pto_vta, 0) || ':' || p_cbte_tipo, 0
  ));

  select * into v_doc from public.fiscal_documents where idempotency_key = p_idempotency_key;
  if found then
    if v_doc.sale_id = p_sale_id and v_doc.kind = 'invoice' then
      return v_doc;
    end if;
    perform private.raise_business_error('IDEMPOTENCY_CONFLICT');
  end if;

  -- Un comprobante vivo (también uno con CAE sin confirmar) se devuelve: nunca se factura dos veces.
  select * into v_doc from public.fiscal_documents
  where sale_id = p_sale_id and kind = 'invoice' and status in ('pending', 'authorized', 'unknown');
  if found then
    return v_doc;
  end if;

  -- FOR SHARE: desactivar la contingencia espera a que terminen las emisiones en curso.
  perform 1 from public.fiscal_contingencies c
  where c.environment = v_settings.environment and c.ended_at is null
  for share;
  if not found then
    perform private.raise_business_error('CONTINGENCY_NOT_ACTIVE');
  end if;
  if v_settings.caea_pto_vta is null then
    perform private.raise_business_error('CAEA_PTO_VTA_REQUIRED');
  end if;

  -- La hora se toma después de los bloqueos: un número mayor nunca tiene fecha anterior.
  v_now := clock_timestamp();
  v_today := (v_now at time zone 'America/Argentina/Buenos_Aires')::date;
  select * into v_caea from public.arca_caea a
  where a.environment = v_settings.environment and v_today between a.valid_from and a.valid_to
    and not exists (
      select 1 from public.arca_caea_no_movement m where m.caea_id = a.id and m.pto_vta = v_settings.caea_pto_vta
    );
  if not found then
    perform private.raise_business_error('CAEA_NOT_AVAILABLE');
  end if;

  -- Un informe rechazado y sin reintento detiene la serie: no se renumera ni se sigue emitiendo.
  if exists (
    select 1 from public.fiscal_documents d
    where d.environment = v_settings.environment and d.pto_vta = v_settings.caea_pto_vta
      and d.cbte_tipo = p_cbte_tipo and d.authorization_kind = 'CAEA'
      and not exists (select 1 from public.arca_caea_reports r where r.document_id = d.id and r.status <> 'rejected')
  ) then
    perform private.raise_business_error('CAEA_SERIES_BLOCKED');
  end if;

  select * into v_amounts from private.fiscal_sale_amounts(p_sale_id);

  select coalesce(max(d.cbte_nro), 0) + 1 into v_next
  from public.fiscal_documents d
  where d.environment = v_settings.environment and d.pto_vta = v_settings.caea_pto_vta and d.cbte_tipo = p_cbte_tipo
    and d.status <> 'rejected';

  insert into public.fiscal_documents (
    sale_id, kind, cbte_tipo, pto_vta, cbte_nro, environment, authorization_kind,
    receiver_doc_type, receiver_doc_number, receiver_vat_condition_id,
    imp_total, imp_neto, imp_iva, iva_breakdown, idempotency_key, created_by
  )
  values (
    p_sale_id, 'invoice', p_cbte_tipo, v_settings.caea_pto_vta, v_next, v_settings.environment, 'CAEA',
    coalesce(p_receiver_doc_type, 99), coalesce(p_receiver_doc_number, '0'), coalesce(p_receiver_vat_condition_id, 5),
    v_amounts.charged, v_amounts.neto, v_amounts.iva, v_amounts.breakdown, p_idempotency_key, p_created_by
  )
  returning * into v_doc;

  update public.fiscal_documents
     set status = 'authorized', cae = v_caea.code, cae_expires_on = v_caea.valid_to, authorized_at = v_now
   where id = v_doc.id
   returning * into v_doc;

  insert into public.arca_caea_reports (document_id, caea_id) values (v_doc.id, v_caea.id);

  return v_doc;
end;
$$;

-- Reserva el envío de un informe. Solo en orden: los números anteriores de la serie ya deben estar aceptados.
create function public.fiscal_caea_report_claim(p_report_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_claimed uuid;
begin
  update public.arca_caea_reports r
     set sent_at = now()
    from public.fiscal_documents d
   where r.id = p_report_id and d.id = r.document_id and r.status = 'pending' and r.sent_at is null
     and not exists (
       select 1 from public.fiscal_documents prev
       where prev.environment = d.environment and prev.pto_vta = d.pto_vta and prev.cbte_tipo = d.cbte_tipo
         and prev.authorization_kind = 'CAEA' and prev.cbte_nro < d.cbte_nro
         and not exists (
           select 1 from public.arca_caea_reports pr
           where pr.document_id = prev.id and pr.status in ('accepted', 'observed')
         )
     )
  returning r.id into v_claimed;
  return v_claimed is not null;
end;
$$;

create function public.fiscal_caea_report_finish(
  p_report_id uuid,
  p_status text,
  p_response jsonb default null,
  p_observations jsonb default '[]'::jsonb
)
returns public.arca_caea_reports
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.arca_caea_reports;
begin
  if p_status is null or p_status not in ('unknown', 'accepted', 'observed', 'rejected') then
    perform private.raise_business_error('INVALID_FISCAL_TRANSITION');
  end if;
  select * into v_row from public.arca_caea_reports where id = p_report_id for update;
  if not found then
    perform private.raise_business_error('INVALID_FISCAL_DOCUMENT');
  end if;
  -- Repetir el mismo resultado final no cambia nada.
  if v_row.status = p_status and p_status <> 'unknown' then
    return v_row;
  end if;
  update public.arca_caea_reports
     set status = p_status,
         reported_at = case when p_status = 'unknown' then null else now() end,
         response_payload = p_response,
         observations = coalesce(p_observations, '[]'::jsonb)
   where id = p_report_id
   returning * into v_row;
  return v_row;
end;
$$;

-- Después de un rechazo, una persona corrige la causa y pide volver a informar el mismo comprobante.
create function public.fiscal_caea_report_retry(p_document_id uuid)
returns public.arca_caea_reports
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.arca_caea_reports;
  v_caea_id uuid;
begin
  perform 1 from public.fiscal_documents where id = p_document_id and authorization_kind = 'CAEA' for update;
  if not found then
    perform private.raise_business_error('INVALID_FISCAL_DOCUMENT');
  end if;
  select * into v_row from public.arca_caea_reports where document_id = p_document_id and status <> 'rejected';
  if found then
    return v_row;
  end if;
  select r.caea_id into v_caea_id from public.arca_caea_reports r where r.document_id = p_document_id limit 1;
  if v_caea_id is null then
    perform private.raise_business_error('INVALID_FISCAL_DOCUMENT');
  end if;
  insert into public.arca_caea_reports (document_id, caea_id) values (p_document_id, v_caea_id) returning * into v_row;
  return v_row;
end;
$$;

create function public.fiscal_caea_no_movement_save(p_caea_id uuid, p_pto_vta integer, p_response jsonb default null)
returns public.arca_caea_no_movement
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caea public.arca_caea;
  v_row public.arca_caea_no_movement;
begin
  perform pg_advisory_xact_lock(hashtextextended('caea-sin-movimiento:' || p_caea_id || ':' || p_pto_vta, 0));
  select * into v_caea from public.arca_caea where id = p_caea_id;
  if not found then
    perform private.raise_business_error('CAEA_NOT_AVAILABLE');
  end if;
  select * into v_row from public.arca_caea_no_movement where caea_id = p_caea_id and pto_vta = p_pto_vta;
  if found then
    return v_row;
  end if;
  -- Recién terminada la quincena: antes todavía se podría emitir.
  if private.today_ar() <= v_caea.valid_to then
    perform private.raise_business_error('CAEA_PERIOD_OPEN');
  end if;
  if exists (
    select 1 from public.arca_caea_reports r
    join public.fiscal_documents d on d.id = r.document_id
    where r.caea_id = p_caea_id and d.pto_vta = p_pto_vta
  ) then
    perform private.raise_business_error('CAEA_HAS_DOCUMENTS');
  end if;
  insert into public.arca_caea_no_movement (caea_id, pto_vta, response_payload)
  values (p_caea_id, p_pto_vta, p_response)
  returning * into v_row;
  return v_row;
end;
$$;

-- ---------------------------------------------------------------------------
-- 7. RLS, permisos y vista
-- ---------------------------------------------------------------------------
alter table public.fiscal_contingencies enable row level security;
alter table public.arca_caea enable row level security;
alter table public.arca_caea_reports enable row level security;
alter table public.arca_caea_no_movement enable row level security;

revoke all on table public.fiscal_contingencies, public.arca_caea, public.arca_caea_reports, public.arca_caea_no_movement
  from public, anon, authenticated;
grant select on table public.fiscal_contingencies, public.arca_caea, public.arca_caea_reports, public.arca_caea_no_movement
  to authenticated;

-- La caja necesita saber si hay contingencia.
create policy fiscal_contingencies_select on public.fiscal_contingencies
  for select to authenticated using ((select private.is_active_user()));
create policy arca_caea_select on public.arca_caea
  for select to authenticated using ((select private.is_manager_or_admin()));
create policy arca_caea_no_movement_select on public.arca_caea_no_movement
  for select to authenticated using ((select private.is_manager_or_admin()));
-- Igual que el comprobante: la subconsulta aplica la RLS de fiscal_documents a quien consulta.
create policy arca_caea_reports_select on public.arca_caea_reports
  for select to authenticated using (
    exists (select 1 from public.fiscal_documents d where d.id = arca_caea_reports.document_id)
  );

create view public.v_arca_caea_status
with (security_invoker = true)
as
select
  a.id as caea_id,
  a.environment,
  a.period,
  a.fortnight,
  a.code,
  a.valid_from,
  a.valid_to,
  a.report_deadline,
  r.documents,
  r.pending_reports,
  r.rejected_documents,
  n.reported_at as no_movement_reported_at
from public.arca_caea a
left join lateral (
  select
    count(distinct x.document_id)::int as documents,
    (count(*) filter (where x.status in ('pending', 'unknown')))::int as pending_reports,
    -- Comprobantes cuyo informe fue rechazado y todavía no se volvió a intentar.
    (count(distinct x.document_id) filter (
      where not exists (
        select 1 from public.arca_caea_reports y where y.document_id = x.document_id and y.status <> 'rejected'
      )
    ))::int as rejected_documents
  from public.arca_caea_reports x
  where x.caea_id = a.id
) r on true
left join lateral (
  select max(m.reported_at) as reported_at from public.arca_caea_no_movement m where m.caea_id = a.id
) n on true;

revoke all on table public.v_arca_caea_status from public, anon, authenticated;
grant select on table public.v_arca_caea_status to authenticated;

revoke all on function private.fiscal_contingencies_check_update() from public;
revoke all on function private.arca_caea_reports_check_update() from public;
revoke all on function private.fiscal_sale_amounts(uuid) from public;

revoke all on function public.start_fiscal_contingency(text) from public, anon;
revoke all on function public.end_fiscal_contingency() from public, anon;
grant execute on function public.start_fiscal_contingency(text) to authenticated;
grant execute on function public.end_fiscal_contingency() to authenticated;

-- create or replace conserva los permisos de fiscal_begin (solo service_role); se reafirman por claridad.
revoke all on function public.fiscal_begin(uuid, uuid, text, smallint, bigint, uuid, smallint, text, smallint, uuid) from public, anon, authenticated;
grant execute on function public.fiscal_begin(uuid, uuid, text, smallint, bigint, uuid, smallint, text, smallint, uuid) to service_role;

revoke all on function public.fiscal_caea_save(text, integer, smallint, text, date, date, date, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.fiscal_caea_emit(uuid, uuid, smallint, uuid, smallint, text, smallint) from public, anon, authenticated;
revoke all on function public.fiscal_caea_report_claim(uuid) from public, anon, authenticated;
revoke all on function public.fiscal_caea_report_finish(uuid, text, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.fiscal_caea_report_retry(uuid) from public, anon, authenticated;
revoke all on function public.fiscal_caea_no_movement_save(uuid, integer, jsonb) from public, anon, authenticated;
grant execute on function public.fiscal_caea_save(text, integer, smallint, text, date, date, date, jsonb, jsonb) to service_role;
grant execute on function public.fiscal_caea_emit(uuid, uuid, smallint, uuid, smallint, text, smallint) to service_role;
grant execute on function public.fiscal_caea_report_claim(uuid) to service_role;
grant execute on function public.fiscal_caea_report_finish(uuid, text, jsonb, jsonb) to service_role;
grant execute on function public.fiscal_caea_report_retry(uuid) to service_role;
grant execute on function public.fiscal_caea_no_movement_save(uuid, integer, jsonb) to service_role;

comment on function public.start_fiscal_contingency(text) is
  'Activa la contingencia CAEA. Encargado, dueño y programador. Contrato §22.6.';
comment on function public.end_fiscal_contingency() is
  'Desactiva la contingencia CAEA. Encargado, dueño y programador. Los informes pendientes quedan. Contrato §22.6.';
