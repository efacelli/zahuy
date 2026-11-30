-- Reintento de void_sale, también en ventas sin movimientos de stock (contrato v0.15.1, §15.6).
-- Solo datos ficticios.
begin;

create extension if not exists pgtap with schema extensions;

select * from no_plan();

select is(
  (select relrowsecurity from pg_class where oid = 'public.sale_voids'::regclass),
  true, 'sale_voids tiene RLS'
);
select ok(
  not has_table_privilege('authenticated', 'public.sale_voids', 'INSERT'),
  'sale_voids no se escribe directo'
);

-- ---------------------------------------------------------------------------
-- Datos ficticios
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-0000000000a1', 'encargada.vr@zahuy.test'),
  ('00000000-0000-4000-8000-0000000000a2', 'empleado.vr@zahuy.test');
update public.profiles set role = 'manager' where id = '00000000-0000-4000-8000-0000000000a1';

insert into public.categories (id, name) values ('00000000-0000-4000-8000-00000000a0c1', 'Categoría anulación');
insert into public.brands (id, name) values ('00000000-0000-4000-8000-00000000a0b1', 'Marca anulación');

create temporary table t_p (code text primary key, id uuid) on commit drop;
create temporary table t_s (code text primary key, id uuid) on commit drop;
grant all on t_p, t_s to authenticated;

create function pg_temp.pid(p text) returns uuid language sql as $$ select id from t_p where code = p $$;
create function pg_temp.vid(c text) returns uuid language sql as $$ select id from t_s where code = c $$;
create function pg_temp.cash() returns uuid language sql as
  $$ select id from public.cash_sessions where status = 'open' and opened_by = '00000000-0000-4000-8000-0000000000a1' $$;
create function pg_temp.debit(a numeric) returns jsonb language sql as $$
  select jsonb_build_array(jsonb_build_object('payment_method_id', (select id from public.payment_methods where code = 'debit'), 'amount', a)) $$;
create function pg_temp.it(p text, q numeric) returns jsonb language sql as $$
  select jsonb_build_array(jsonb_build_object('product_id', pg_temp.pid(p), 'quantity', q, 'allow_without_stock', true)) $$;
create function pg_temp.free_item() returns jsonb language sql as $$
  select jsonb_build_array(jsonb_build_object('product_id', null, 'description', 'Línea libre', 'vat_rate', 21, 'quantity', 1, 'manual_line_total', 500)) $$;
create function pg_temp.void(k uuid, s text) returns public.sales language sql as
  $$ select public.void_sale(k, pg_temp.vid(s), 'Anulación de prueba') $$;
grant execute on function pg_temp.pid(text), pg_temp.vid(text), pg_temp.cash(), pg_temp.debit(numeric),
  pg_temp.it(text, numeric), pg_temp.free_item(), pg_temp.void(uuid, text) to authenticated;

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
set local role authenticated;
-- Z0: sin stock. OK: 10 u. Los dos a 1.210 con IVA.
insert into t_p select 'Z0', (public.create_product(gen_random_uuid(), 'VR Z0 sin stock', '00000000-0000-4000-8000-00000000a0c1',
  '00000000-0000-4000-8000-00000000a0b1', 'unit', 500, 1000, 21)).id;
insert into t_p select 'OK', (public.create_product(gen_random_uuid(), 'VR OK con stock', '00000000-0000-4000-8000-00000000a0c1',
  '00000000-0000-4000-8000-00000000a0b1', 'unit', 500, 1000, 21, p_initial_quantity => 10, p_expires_on => private.today_ar() + 30)).id;
select public.open_cash_session(gen_random_uuid(), (select id from public.cash_registers where name = 'Caja 1'), 0);

insert into t_s select 'ZERO', (public.register_sale(gen_random_uuid(), pg_temp.cash(), pg_temp.it('Z0', 2), pg_temp.debit(2420))).id;
insert into t_s select 'FREE', (public.register_sale(gen_random_uuid(), pg_temp.cash(), pg_temp.free_item(), pg_temp.debit(500))).id;
insert into t_s select 'MOVE', (public.register_sale(gen_random_uuid(), pg_temp.cash(), pg_temp.it('OK', 3), pg_temp.debit(3630))).id;
insert into t_s select 'OTHER', (public.register_sale(gen_random_uuid(), pg_temp.cash(), pg_temp.it('Z0', 1), pg_temp.debit(1210))).id;

-- ---------------------------------------------------------------------------
-- Una anulación rechazada no guarda la clave
-- ---------------------------------------------------------------------------
select throws_ok(
  $$select public.void_sale('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a101', pg_temp.vid('ZERO'), '  ')$$,
  'P0001', 'REASON_REQUIRED', 'sin motivo no se anula'
);
select is((select count(*)::int from public.sale_voids where sale_id = pg_temp.vid('ZERO')), 0, 'el rechazo no guarda la clave');

-- ---------------------------------------------------------------------------
-- Venta sin movimientos: todo vendido sin stock
-- ---------------------------------------------------------------------------
select is((pg_temp.void('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a101', 'ZERO')).status::text, 'voided', 'sin stock: se anula');
select is(
  (pg_temp.void('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a101', 'ZERO')).id, pg_temp.vid('ZERO'),
  'sin stock: repetir con la misma clave devuelve la venta'
);
select is((select count(*)::int from public.sale_voids where sale_id = pg_temp.vid('ZERO')), 1, 'sin stock: una sola fila');
select throws_ok(
  $$select pg_temp.void(gen_random_uuid(), 'ZERO')$$,
  'P0001', 'ALREADY_VOIDED', 'sin stock: otra clave -> ALREADY_VOIDED'
);

-- ---------------------------------------------------------------------------
-- Venta sin movimientos: solo una línea libre
-- ---------------------------------------------------------------------------
select is((pg_temp.void('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a102', 'FREE')).status::text, 'voided', 'línea libre: se anula');
select is(
  (pg_temp.void('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a102', 'FREE')).id, pg_temp.vid('FREE'),
  'línea libre: repetir con la misma clave devuelve la venta'
);

-- ---------------------------------------------------------------------------
-- La clave de una anulación no sirve para otra venta
-- ---------------------------------------------------------------------------
select throws_ok(
  $$select pg_temp.void('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a101', 'OTHER')$$,
  'P0001', 'IDEMPOTENCY_CONFLICT', 'clave de otra anulación -> IDEMPOTENCY_CONFLICT'
);
select is((select status::text from public.sales where id = pg_temp.vid('OTHER')), 'completed', 'la otra venta sigue en pie');
-- Anulada otra venta, la clave ajena no la da por hecha.
select throws_ok(
  $$select pg_temp.void('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a101', 'FREE')$$,
  'P0001', 'ALREADY_VOIDED', 'venta anulada con otra clave -> ALREADY_VOIDED'
);

-- ---------------------------------------------------------------------------
-- Venta con movimientos
-- ---------------------------------------------------------------------------
select is((pg_temp.void('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a103', 'MOVE')).status::text, 'voided', 'con stock: se anula');
select is(
  (pg_temp.void('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a103', 'MOVE')).id, pg_temp.vid('MOVE'),
  'con stock: repetir con la misma clave devuelve la venta'
);
select is(
  (select sum(quantity_available) from public.product_batches where product_id = pg_temp.pid('OK')),
  10::numeric, 'con stock: se devuelve una sola vez'
);

-- Con la caja ya cerrada, el reintento sigue devolviendo la venta.
select public.close_cash_session(pg_temp.cash(), 0);
select is(
  (pg_temp.void('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a101', 'ZERO')).id, pg_temp.vid('ZERO'),
  'caja cerrada: repetir devuelve la venta'
);
select throws_ok(
  $$select pg_temp.void(gen_random_uuid(), 'OTHER')$$,
  'P0001', 'CASH_SESSION_CLOSED', 'caja cerrada: una anulación nueva se rechaza'
);
reset role;

-- ---------------------------------------------------------------------------
-- Anulación anterior a sale_voids: se reconoce por los movimientos
-- ---------------------------------------------------------------------------
alter table public.sale_voids disable trigger sale_voids_append_only;
delete from public.sale_voids where sale_id = pg_temp.vid('MOVE');
alter table public.sale_voids enable trigger sale_voids_append_only;

set local role authenticated;
select is(
  (pg_temp.void('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a103', 'MOVE')).id, pg_temp.vid('MOVE'),
  'sin fila en sale_voids: la venta con movimientos se sigue reconociendo'
);
reset role;

-- ---------------------------------------------------------------------------
-- Permisos y solo-agregado
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000a2", "role": "authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.sale_voids), 0, 'la persona empleada no ve las claves');
select throws_ok(
  $$select pg_temp.void('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a101', 'ZERO')$$,
  'P0001', 'NOT_AUTHORIZED', 'la persona empleada no anula, tampoco como reintento'
);
select throws_ok(
  $$insert into public.sale_voids (sale_id, idempotency_key) values (gen_random_uuid(), gen_random_uuid())$$,
  '42501', null, 'la app no inserta en sale_voids'
);
reset role;

select throws_ok(
  $$update public.sale_voids set idempotency_key = gen_random_uuid()$$,
  '42501', null, 'sale_voids no se edita'
);
select throws_ok(
  $$delete from public.sale_voids$$,
  '42501', null, 'sale_voids no se borra'
);

select * from finish();
rollback;
