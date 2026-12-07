-- Condición frente al IVA del cliente, para facturarle sin volver a cargar sus datos (contrato v0.18.0, §23.6).
--
-- Migración ADITIVA. No modifica ni borra datos existentes:
--   * columna nueva customers.vat_condition_id (smallint, NULA): los clientes existentes quedan sin condición y la
--     caja la pide (o la trae de ARCA) al facturarles, como hasta ahora;
--   * mismos valores que fiscal_documents.receiver_vat_condition_id (tabla de condiciones de ARCA usada en §22);
--   * encargado y dueño la cargan y editan con los mismos permisos por columna que el resto de la ficha;
--   * v_customer_balances suma la columna AL FINAL (create or replace view solo permite agregar al final).

alter table public.customers add column vat_condition_id smallint;

alter table public.customers add constraint customers_vat_condition_check
  check (vat_condition_id is null or vat_condition_id in (1, 4, 5, 6, 7, 13, 16));

comment on column public.customers.vat_condition_id is
  'Condición frente al IVA del cliente (códigos de ARCA: 1 RI, 4 exento, 5 consumidor final, 6 monotributo, 7 no categorizado, 13 monotributista social, 16 monotributo promovido). Nula = sin cargar. Contrato §23.6.';

grant insert (vat_condition_id) on table public.customers to authenticated;
grant update (vat_condition_id) on table public.customers to authenticated;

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
  (coalesce(ch.total, 0) - coalesce(py.total, 0))::numeric(12, 2) as balance,
  greatest(c.credit_limit - (coalesce(ch.total, 0) - coalesce(py.total, 0)), 0)::numeric(12, 2) as available_credit,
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
) py on true;
