-- Historial de compras de los clientes guardados (contrato §23.7, v0.19.0).
-- Solo agrega estructura y completa la tabla nueva con las ventas fiadas que ya existen: no modifica ni borra
-- ventas, cargos ni clientes.
--   * sale_customers: a qué cliente guardado se le hizo cada venta (una fila por venta, inmutable). `sales` es
--     append-only, por eso el cliente va en una tabla aparte, igual que customer_account_charges.
--   * register_customer_sale: venta común (sin cuenta corriente) a un cliente guardado, en una sola transacción.
--   * Las ventas fiadas se anotan solas: un trigger copia cada cargo nuevo a sale_customers.
--   * v_customer_purchases: lo que compró cada cliente (fecha, total y productos), para su ficha.

-- ---------------------------------------------------------------------------
-- 1. sale_customers
-- ---------------------------------------------------------------------------
create table public.sale_customers (
  sale_id uuid not null,
  customer_id uuid not null,
  created_at timestamptz not null default now(),
  created_by uuid not null default auth.uid(),
  constraint sale_customers_pkey primary key (sale_id),
  constraint sale_customers_sale_id_fkey foreign key (sale_id) references public.sales (id) on delete restrict,
  constraint sale_customers_customer_id_fkey foreign key (customer_id) references public.customers (id) on delete restrict,
  constraint sale_customers_created_by_fkey foreign key (created_by) references public.profiles (id) on delete restrict
);

comment on table public.sale_customers is
  'Cliente guardado de cada venta (contrato §23.7). Inmutable; se escribe solo por register_customer_sale o por el cargo de una venta fiada.';

create index sale_customers_customer_id_idx on public.sale_customers (customer_id, created_at desc);

create trigger sale_customers_append_only
  before update or delete on public.sale_customers
  for each row execute function private.reject_modification();
create trigger sale_customers_no_truncate
  before truncate on public.sale_customers
  for each statement execute function private.reject_modification();

alter table public.sale_customers enable row level security;
revoke all on table public.sale_customers from public, anon, authenticated;
grant select on table public.sale_customers to authenticated;

-- Se ve si se ve la venta: el empleado, las suyas; el encargado y el dueño, todas (misma regla que sales).
create policy sale_customers_select on public.sale_customers
  for select to authenticated
  using ((select private.is_active_user()) and exists (select 1 from public.sales s where s.id = sale_id));

-- ---------------------------------------------------------------------------
-- 2. Ventas fiadas: el cargo anota al cliente de la venta
-- ---------------------------------------------------------------------------
create function private.sale_customer_from_charge()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.sale_customers (sale_id, customer_id, created_at, created_by)
  values (new.sale_id, new.customer_id, new.created_at, new.created_by)
  on conflict (sale_id) do nothing;
  return new;
end;
$$;

revoke all on function private.sale_customer_from_charge() from public;

create trigger customer_account_charges_sale_customer
  after insert on public.customer_account_charges
  for each row execute function private.sale_customer_from_charge();

-- Las ventas fiadas que ya existen (también las anuladas: la ficha las muestra como anuladas).
insert into public.sale_customers (sale_id, customer_id, created_at, created_by)
select c.sale_id, c.customer_id, c.created_at, c.created_by
from public.customer_account_charges c
on conflict (sale_id) do nothing;

do $$
declare
  v_missing bigint;
begin
  select count(*) into v_missing
  from public.customer_account_charges c
  where not exists (select 1 from public.sale_customers sc where sc.sale_id = c.sale_id and sc.customer_id = c.customer_id);
  if v_missing > 0 then
    raise exception 'sale_customers: % ventas fiadas sin su cliente', v_missing;
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- 3. register_customer_sale
-- ---------------------------------------------------------------------------
create function public.register_customer_sale(
  p_idempotency_key uuid,
  p_cash_session_id uuid,
  p_customer_id uuid,
  p_items jsonb,
  p_payments jsonb,
  p_notes text default null
)
returns public.sales
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_customer public.customers;
  v_sale public.sales;
  v_existing uuid;
begin
  if not private.is_active_user() then
    perform private.raise_business_error('NOT_AUTHORIZED');
  end if;

  select * into v_customer from public.customers c where c.id = p_customer_id for share;
  if not found then
    perform private.raise_business_error('CUSTOMER_NOT_FOUND');
  end if;

  -- Un pago `account` no pasa por acá: sin cargo, register_sale lo rechaza (ACCOUNT_CUSTOMER_REQUIRED).
  v_sale := public.register_sale(p_idempotency_key, p_cash_session_id, p_items, p_payments, p_notes);

  -- Reintento: la venta ya tenía cliente.
  select sc.customer_id into v_existing from public.sale_customers sc where sc.sale_id = v_sale.id;
  if found then
    if v_existing <> p_customer_id then
      perform private.raise_business_error('IDEMPOTENCY_CONFLICT');
    end if;
    return v_sale;
  end if;

  -- Va después del reintento; el error deshace toda la venta.
  if not v_customer.is_active then
    perform private.raise_business_error('CUSTOMER_NOT_FOUND');
  end if;

  insert into public.sale_customers (sale_id, customer_id, created_by)
  values (v_sale.id, v_customer.id, (select auth.uid()));

  return v_sale;
end;
$$;

revoke all on function public.register_customer_sale(uuid, uuid, uuid, jsonb, jsonb, text) from public, anon;
grant execute on function public.register_customer_sale(uuid, uuid, uuid, jsonb, jsonb, text) to authenticated;

comment on function public.register_customer_sale(uuid, uuid, uuid, jsonb, jsonb, text) is
  'Venta común a un cliente guardado: register_sale y la fila de sale_customers en una transacción. Idempotente. Contrato §23.7.';

-- ---------------------------------------------------------------------------
-- 4. v_customer_purchases
-- ---------------------------------------------------------------------------
create view public.v_customer_purchases with (security_invoker = true) as
select
  sc.customer_id,
  s.id as sale_id,
  s.sale_number,
  s.created_at,
  s.total_amount,
  s.status,
  s.voided_at,
  exists (select 1 from public.customer_account_charges c where c.sale_id = s.id) as on_account,
  coalesce(
    (
      select jsonb_agg(
        jsonb_build_object(
          'product_name', si.product_name,
          'quantity', si.quantity,
          'sale_unit', p.sale_unit,
          'line_total', si.line_total
        )
        order by si.product_name
      )
      from public.sale_items si
      left join public.products p on p.id = si.product_id
      where si.sale_id = s.id
    ),
    '[]'::jsonb
  ) as items
from public.sale_customers sc
join public.sales s on s.id = sc.sale_id;

revoke all on table public.v_customer_purchases from public, anon, authenticated;
grant select on table public.v_customer_purchases to authenticated;

comment on view public.v_customer_purchases is
  'Compras de cada cliente guardado: fecha, total, estado y productos (contrato §23.7). Sigue la RLS de sales.';
