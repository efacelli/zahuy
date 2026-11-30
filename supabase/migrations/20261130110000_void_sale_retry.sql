-- Reintento de void_sale en ventas sin movimientos de stock (contrato v0.15.1, §15.6).
--
-- Hasta ahora el reintento se reconocía por la clave guardada en los movimientos compensatorios. Una venta
-- que no descontó stock (solo líneas libres, §20.8, o todo vendido sin stock, §24) no tiene movimientos, así
-- que repetir la misma anulación respondía ALREADY_VOIDED aunque ya estuviera hecha.
--
-- Migración ADITIVA. No modifica ni borra datos existentes:
--   * tabla nueva sale_voids: la clave de cada anulación (una fila por venta, solo-agregado);
--   * void_sale (create or replace, misma firma y permisos): guarda la clave y la reconoce al reintentar.
-- Las ventas anuladas antes de esta migración no tienen fila: las que tienen movimientos se siguen
-- reconociendo por ellos, como antes.

-- ---------------------------------------------------------------------------
-- 1. sale_voids
-- ---------------------------------------------------------------------------
create table public.sale_voids (
  sale_id uuid not null,
  idempotency_key uuid not null,
  created_at timestamptz not null default now(),
  constraint sale_voids_pkey primary key (sale_id),
  constraint sale_voids_idempotency_key_key unique (idempotency_key),
  constraint sale_voids_sale_id_fkey foreign key (sale_id) references public.sales (id) on delete restrict
);

comment on table public.sale_voids is
  'Clave de idempotencia de cada anulación de venta (§15.6). La escribe void_sale. Solo-agregado.';

create trigger sale_voids_append_only
  before update or delete on public.sale_voids
  for each row execute function private.reject_modification();
create trigger sale_voids_no_truncate
  before truncate on public.sale_voids
  for each statement execute function private.reject_modification();

alter table public.sale_voids enable row level security;
revoke all on table public.sale_voids from public, anon, authenticated;
grant select on table public.sale_voids to authenticated;

create policy sale_voids_select on public.sale_voids
  for select to authenticated
  using ((select private.is_active_user()) and (select private.is_manager_or_admin()));

-- ---------------------------------------------------------------------------
-- 2. void_sale
-- ---------------------------------------------------------------------------
create or replace function public.void_sale(
  p_idempotency_key uuid,
  p_sale_id uuid,
  p_reason text
)
returns public.sales
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_sale public.sales;
  v_session public.cash_sessions;
  v_move public.stock_movements;
  v_batch public.product_batches;
begin
  if not private.is_manager_or_admin() then
    perform private.raise_business_error('NOT_AUTHORIZED');
  end if;

  perform private.lock_idempotency_key(p_idempotency_key);

  select * into v_sale from public.sales x where x.id = p_sale_id for update;
  if not found then
    perform private.raise_business_error('SALE_NOT_FOUND');
  end if;

  -- Reintento: la venta ya fue anulada con ESTA clave. Los movimientos cubren las anulaciones
  -- anteriores a sale_voids.
  if v_sale.status = 'voided' then
    if exists (
      select 1 from public.sale_voids v
      where v.sale_id = v_sale.id and v.idempotency_key = p_idempotency_key
    ) or exists (
      select 1 from public.stock_movements m
      join public.sale_items i on i.id = (
        select o.sale_item_id from public.stock_movements o where o.id = m.reverses_movement_id
      )
      where m.operation_key = p_idempotency_key and i.sale_id = v_sale.id
    ) then
      return v_sale;
    end if;
    perform private.raise_business_error('ALREADY_VOIDED');
  end if;

  if exists (select 1 from public.sales x where x.idempotency_key = p_idempotency_key)
     or exists (select 1 from public.sale_voids v where v.idempotency_key = p_idempotency_key)
     or exists (select 1 from public.cash_sessions s where s.idempotency_key = p_idempotency_key)
     or exists (select 1 from public.stock_movements m
                where m.idempotency_key = p_idempotency_key or m.operation_key = p_idempotency_key)
     or exists (select 1 from public.products p where p.creation_key = p_idempotency_key) then
    perform private.raise_business_error('IDEMPOTENCY_CONFLICT');
  end if;

  if coalesce(length(trim(p_reason)), 0) = 0 then
    perform private.raise_business_error('REASON_REQUIRED');
  end if;

  -- Solo con la sesión de caja abierta (P-32). FOR SHARE: no se cierra mientras se anula.
  select * into v_session from public.cash_sessions s where s.id = v_sale.cash_session_id for share;
  if v_session.status <> 'open' then
    perform private.raise_business_error('CASH_SESSION_CLOSED');
  end if;

  -- Bloquea los lotes en el mismo orden FEFO que usa la venta.
  perform 1 from public.product_batches b
  where b.id in (
    select m.batch_id from public.stock_movements m
    join public.sale_items i on i.id = m.sale_item_id
    where i.sale_id = v_sale.id and m.movement_type = 'sale'::public.movement_type
  )
  order by b.expires_on nulls last, b.received_on, b.id
  for update;

  for v_move in
    select m.* from public.stock_movements m
    join public.sale_items i on i.id = m.sale_item_id
    where i.sale_id = v_sale.id and m.movement_type = 'sale'::public.movement_type
    order by m.id
  loop
    select * into v_batch from public.product_batches b where b.id = v_move.batch_id;
    -- Compensación al MISMO lote, con reverses_movement_id (un movimiento se revierte una sola vez).
    perform private.apply_batch_movement(
      gen_random_uuid(), p_idempotency_key, v_batch, 'adjustment_in'::public.movement_type,
      v_move.quantity, p_reason, null, now(), v_move.id
    );
  end loop;

  update public.sales x
  set status = 'voided', voided_at = now(), voided_by = (select auth.uid()), void_reason = trim(p_reason)
  where x.id = v_sale.id
  returning * into v_sale;

  insert into public.sale_voids (sale_id, idempotency_key) values (v_sale.id, p_idempotency_key);

  return v_sale;
end;
$$;
