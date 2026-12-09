-- Ajustes de deuda y límite como alerta (contrato §23.8, v0.20.0). A pedido de efacelli (2026-12-09).
-- Solo agrega estructura y reemplaza funciones y vistas con la misma firma y las mismas columnas; no modifica
-- ni borra cargos, pagos ni clientes.
--   * customer_account_adjustments: sumar o restar un monto a la deuda sin venta ni pago (deuda anterior de la
--     libreta, corrección, descuento). Inmutable: se corrige con otro ajuste en sentido contrario. Cualquier
--     usuario activo, con motivo; queda quién y cuándo.
--   * El saldo (customer_balance, v_customer_balances, v_customer_account_movements) los incluye.
--   * register_account_sale: el límite de crédito ya no frena la venta; si la pasa, el cargo queda marcado
--     (over_limit) y la caja avisa. Límite 0 = sin límite. El bloqueo manual sigue frenando.

-- ---------------------------------------------------------------------------
-- 1. customer_account_adjustments
-- ---------------------------------------------------------------------------
create table public.customer_account_adjustments (
  id uuid not null default gen_random_uuid(),
  idempotency_key uuid not null,
  customer_id uuid not null,
  direction text not null,
  amount numeric(12, 2) not null,
  reason text not null,
  created_at timestamptz not null default now(),
  created_by uuid not null default auth.uid(),
  constraint customer_account_adjustments_pkey primary key (id),
  constraint customer_account_adjustments_idempotency_key_key unique (idempotency_key),
  constraint customer_account_adjustments_direction_check check (direction in ('increase', 'decrease')),
  constraint customer_account_adjustments_amount_check check (amount > 0),
  constraint customer_account_adjustments_reason_check check (length(trim(reason)) between 1 and 200),
  constraint customer_account_adjustments_customer_id_fkey foreign key (customer_id)
    references public.customers (id) on delete restrict,
  constraint customer_account_adjustments_created_by_fkey foreign key (created_by)
    references public.profiles (id) on delete restrict
);

comment on table public.customer_account_adjustments is
  'Montos sumados o restados a mano a la deuda de un cliente, con motivo (contrato §23.8). Inmutable; solo por adjust_customer_balance.';

create index customer_account_adjustments_customer_id_idx on public.customer_account_adjustments (customer_id, created_at desc);

create trigger customer_account_adjustments_append_only
  before update or delete on public.customer_account_adjustments
  for each row execute function private.reject_modification();
create trigger customer_account_adjustments_no_truncate
  before truncate on public.customer_account_adjustments
  for each statement execute function private.reject_modification();

alter table public.customer_account_adjustments enable row level security;
revoke all on table public.customer_account_adjustments from public, anon, authenticated;
grant select on table public.customer_account_adjustments to authenticated;

create policy customer_account_adjustments_select on public.customer_account_adjustments
  for select to authenticated
  using ((select private.is_active_user()));

-- ---------------------------------------------------------------------------
-- 2. Saldo con los ajustes
-- ---------------------------------------------------------------------------
create or replace function private.customer_balance(p_customer_id uuid)
returns numeric
language sql
stable
security definer
set search_path = ''
as $$
  select (
    coalesce((select sum(c.amount) from public.customer_account_charges c
              where c.customer_id = p_customer_id and c.voided_at is null), 0)
    - coalesce((select sum(p.amount) from public.customer_payments p
                where p.customer_id = p_customer_id and p.voided_at is null), 0)
    + coalesce((select sum(case a.direction when 'increase' then a.amount else -a.amount end)
                from public.customer_account_adjustments a
                where a.customer_id = p_customer_id), 0)
  )::numeric(12, 2);
$$;

create or replace view public.v_customer_balances
with (security_invoker = true)
as
select
  c.id as customer_id,
  c.name,
  c.document_number,
  c.phone,
  c.address,
  c.notes,
  c.credit_limit,
  c.is_blocked,
  c.blocked_reason,
  c.is_active,
  c.over_limit_authorized_until,
  (coalesce(ch.total, 0) - coalesce(py.total, 0) + coalesce(adj.total, 0))::numeric(12, 2) as balance,
  greatest(c.credit_limit - (coalesce(ch.total, 0) - coalesce(py.total, 0) + coalesce(adj.total, 0)), 0)::numeric(12, 2)
    as available_credit,
  ch.last_at as last_charge_at,
  py.last_at as last_payment_at,
  c.vat_condition_id
from public.customers c
left join lateral (
  select sum(x.amount) as total, max(x.created_at) as last_at
  from public.customer_account_charges x where x.customer_id = c.id and x.voided_at is null
) ch on true
left join lateral (
  select sum(x.amount) as total, max(x.created_at) as last_at
  from public.customer_payments x where x.customer_id = c.id and x.voided_at is null
) py on true
left join lateral (
  select sum(case x.direction when 'increase' then x.amount else -x.amount end) as total
  from public.customer_account_adjustments x where x.customer_id = c.id
) adj on true;

create or replace view public.v_customer_account_movements
with (security_invoker = true)
as
select
  c.customer_id,
  'charge'::text as kind,
  c.id as movement_id,
  c.created_at,
  c.amount,
  c.sale_id,
  c.sale_number,
  null::text as payment_method_name,
  null::text as reference,
  c.over_limit,
  c.voided_at,
  null::text as void_reason,
  c.created_by
from public.customer_account_charges c
union all
select
  p.customer_id,
  'payment'::text,
  p.id,
  p.created_at,
  p.amount,
  null::uuid,
  null::bigint,
  pm.name,
  p.reference,
  false,
  p.voided_at,
  p.void_reason,
  p.created_by
from public.customer_payments p
join public.payment_methods pm on pm.id = p.payment_method_id
union all
-- Ajustes (v0.20.0): kind 'adjustment_increase' | 'adjustment_decrease'; el motivo va en reference.
select
  a.customer_id,
  'adjustment_' || a.direction,
  a.id,
  a.created_at,
  a.amount,
  null::uuid,
  null::bigint,
  null::text,
  a.reason,
  false,
  null::timestamptz,
  null::text,
  a.created_by
from public.customer_account_adjustments a;

comment on view public.v_customer_account_movements is
  'Cargos (ventas a cuenta), pagos y ajustes de cada cliente, incluidos los anulados. Contrato §23 y §23.8.';

-- ---------------------------------------------------------------------------
-- 3. adjust_customer_balance
-- ---------------------------------------------------------------------------
create function public.adjust_customer_balance(
  p_idempotency_key uuid,
  p_customer_id uuid,
  p_direction text,
  p_amount numeric,
  p_reason text
)
returns public.customer_account_adjustments
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.customer_account_adjustments;
  v_reason text := trim(coalesce(p_reason, ''));
begin
  if not private.is_active_user() then
    perform private.raise_business_error('NOT_AUTHORIZED');
  end if;
  perform private.lock_idempotency_key(p_idempotency_key);

  -- Reintento.
  select * into v_row from public.customer_account_adjustments a where a.idempotency_key = p_idempotency_key;
  if found then
    if v_row.customer_id <> p_customer_id or v_row.direction <> p_direction or v_row.amount <> p_amount then
      perform private.raise_business_error('IDEMPOTENCY_CONFLICT');
    end if;
    return v_row;
  end if;

  if p_direction is null or p_direction not in ('increase', 'decrease') then
    perform private.raise_business_error('INVALID_ADJUSTMENT');
  end if;
  if p_amount is null or p_amount <= 0 or p_amount <> round(p_amount, 2) or p_amount >= 10000000000 then
    perform private.raise_business_error('INVALID_AMOUNT');
  end if;
  if v_reason = '' then
    perform private.raise_business_error('REASON_REQUIRED');
  end if;
  if length(v_reason) > 200 then
    perform private.raise_business_error('INVALID_ADJUSTMENT');
  end if;

  -- Mismo bloqueo que las ventas a cuenta y los pagos: el saldo no cambia mientras se compara.
  perform 1 from public.customers c where c.id = p_customer_id for update;
  if not found then
    perform private.raise_business_error('CUSTOMER_NOT_FOUND');
  end if;

  if p_direction = 'decrease' and p_amount > private.customer_balance(p_customer_id) then
    perform private.raise_business_error('ADJUSTMENT_EXCEEDS_BALANCE');
  end if;

  insert into public.customer_account_adjustments (idempotency_key, customer_id, direction, amount, reason, created_by)
  values (p_idempotency_key, p_customer_id, p_direction, p_amount, v_reason, (select auth.uid()))
  returning * into v_row;
  return v_row;
end;
$$;

revoke all on function public.adjust_customer_balance(uuid, uuid, text, numeric, text) from public, anon;
grant execute on function public.adjust_customer_balance(uuid, uuid, text, numeric, text) to authenticated;

comment on function public.adjust_customer_balance(uuid, uuid, text, numeric, text) is
  'Suma (increase) o resta (decrease) un monto a la deuda del cliente, con motivo. Cualquier usuario activo. No resta más que la deuda. Idempotente. Contrato §23.8.';

-- ---------------------------------------------------------------------------
-- 4. register_account_sale: el límite avisa, no frena
-- ---------------------------------------------------------------------------
create or replace function public.register_account_sale(
  p_idempotency_key uuid,
  p_cash_session_id uuid,
  p_customer_id uuid,
  p_items jsonb,
  p_payments jsonb,
  p_notes text default null,
  p_allow_over_limit boolean default false
)
returns public.sales
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_customer public.customers;
  v_sale public.sales;
  v_charge public.customer_account_charges;
  v_amount numeric;
  v_over boolean;
begin
  if not private.is_active_user() then
    perform private.raise_business_error('NOT_AUTHORIZED');
  end if;

  select * into v_customer from public.customers c where c.id = p_customer_id for update;
  if not found then
    perform private.raise_business_error('CUSTOMER_NOT_FOUND');
  end if;

  v_sale := public.register_sale(p_idempotency_key, p_cash_session_id, p_items, p_payments, p_notes);

  -- Reintento: la venta ya tenía su cargo.
  select * into v_charge from public.customer_account_charges c where c.sale_id = v_sale.id;
  if found then
    if v_charge.customer_id <> p_customer_id then
      perform private.raise_business_error('IDEMPOTENCY_CONFLICT');
    end if;
    return v_sale;
  end if;

  if not v_customer.is_active then
    perform private.raise_business_error('CUSTOMER_NOT_FOUND');
  end if;

  select sp.amount into v_amount
  from public.sale_payments sp
  join public.payment_methods pm on pm.id = sp.payment_method_id and pm.code = 'account'
  where sp.sale_id = v_sale.id;
  if v_amount is null then
    perform private.raise_business_error('ACCOUNT_PAYMENT_REQUIRED');
  end if;

  if v_customer.is_blocked then
    perform private.raise_business_error('ACCOUNT_BLOCKED');
  end if;

  -- v0.20.0: el límite es una alerta. 0 = sin límite. p_allow_over_limit y la autorización ya no hacen falta.
  v_over := v_customer.credit_limit > 0
    and private.customer_balance(v_customer.id) + v_amount > v_customer.credit_limit;

  insert into public.customer_account_charges (sale_id, sale_number, customer_id, amount, over_limit, created_by)
  values (v_sale.id, v_sale.sale_number, v_customer.id, v_amount, v_over, (select auth.uid()));

  return v_sale;
end;
$$;
