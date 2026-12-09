-- Historial de compras de los clientes guardados (contrato v0.19.0, §23.7). Solo datos ficticios.
begin;

create extension if not exists pgtap with schema extensions;

select * from no_plan();

select has_table('public', 'sale_customers', 'existe sale_customers');
select has_view('public', 'v_customer_purchases', 'existe v_customer_purchases');
select is(
  (select reloptions::text from pg_class where oid = 'public.v_customer_purchases'::regclass), '{security_invoker=true}',
  'la vista usa security_invoker'
);
select ok(not has_table_privilege('authenticated', 'public.sale_customers', 'INSERT')
  and not has_table_privilege('authenticated', 'public.sale_customers', 'UPDATE')
  and not has_table_privilege('authenticated', 'public.sale_customers', 'DELETE'),
  'la app no escribe sale_customers directo');
select ok(not has_table_privilege('anon', 'public.v_customer_purchases', 'SELECT')
  and not has_function_privilege('anon', 'public.register_customer_sale(uuid, uuid, uuid, jsonb, jsonb, text)', 'execute'),
  'anon no lee ni vende');
select ok(has_function_privilege('authenticated', 'public.register_customer_sale(uuid, uuid, uuid, jsonb, jsonb, text)', 'execute'),
  'authenticated puede vender a un cliente');

insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-0000000000e1', 'encargado.historial@zahuy.test'),
  ('00000000-0000-4000-8000-0000000000e2', 'empleada.historial@zahuy.test');
update public.profiles set role = 'manager' where id = '00000000-0000-4000-8000-0000000000e1';

insert into public.categories (id, name) values ('00000000-0000-4000-8000-00000000e0c1', 'Categoría historial');
insert into public.brands (id, name) values ('00000000-0000-4000-8000-00000000e0b1', 'Marca historial');

create temporary table t_ids (code text primary key, id uuid) on commit drop;
grant all on t_ids to authenticated;
create function pg_temp.id(c text) returns uuid language sql as $$ select id from t_ids where code = c $$;
create function pg_temp.mid(c text) returns uuid language sql as $$ select id from public.payment_methods where code = c $$;
create function pg_temp.items(q numeric) returns jsonb language sql as
  $$ select jsonb_build_array(jsonb_build_object('product_id', pg_temp.id('P'), 'quantity', q)) $$;
create function pg_temp.pay(m text, a numeric) returns jsonb language sql as
  $$ select jsonb_build_array(jsonb_build_object('payment_method_id', pg_temp.mid(m), 'amount', a)) $$;
grant execute on function pg_temp.id(text), pg_temp.mid(text), pg_temp.items(numeric), pg_temp.pay(text, numeric) to authenticated;

select set_config('request.jwt.claims',
  json_build_object('sub', '00000000-0000-4000-8000-0000000000e1', 'role', 'authenticated')::text, true);
set local role authenticated;

insert into t_ids select 'P', (public.create_product(gen_random_uuid(), 'Producto historial', '00000000-0000-4000-8000-00000000e0c1',
  '00000000-0000-4000-8000-00000000e0b1', 'unit', 100, 1000, 21, p_initial_quantity => 20, p_expires_on => private.today_ar() + 90)).id;
insert into public.customers (name, credit_limit) values ('Cliente Historial', 50000);
insert into t_ids select 'C', id from public.customers where name = 'Cliente Historial';
insert into public.customers (name) values ('Otro Cliente Historial');
insert into t_ids select 'D', id from public.customers where name = 'Otro Cliente Historial';
insert into t_ids select 'S', (public.open_cash_session(gen_random_uuid(), (select id from public.cash_registers where name = 'Caja 1'), 0)).id;

-- Venta común (efectivo) a un cliente guardado.
insert into t_ids values ('K', gen_random_uuid());
insert into t_ids select 'V1', (public.register_customer_sale(pg_temp.id('K'), pg_temp.id('S'), pg_temp.id('C'), pg_temp.items(2), pg_temp.pay('cash', 2420))).id;
set constraints all immediate;
set constraints all deferred;
select is((select customer_id from public.sale_customers where sale_id = pg_temp.id('V1')), pg_temp.id('C'),
  'la venta en efectivo queda anotada al cliente');
select is((select count(*)::int from public.customer_account_charges where sale_id = pg_temp.id('V1')), 0,
  'y no genera deuda');
select is(
  (public.register_customer_sale(pg_temp.id('K'), pg_temp.id('S'), pg_temp.id('C'), pg_temp.items(2), pg_temp.pay('cash', 2420))).id,
  pg_temp.id('V1'), 'el reintento devuelve la misma venta');
select is((select count(*)::int from public.sale_customers where sale_id = pg_temp.id('V1')), 1, 'sin duplicar la fila');
select throws_ok($$select public.register_customer_sale(pg_temp.id('K'), pg_temp.id('S'), pg_temp.id('D'), pg_temp.items(2), pg_temp.pay('cash', 2420))$$,
  'P0001', 'IDEMPOTENCY_CONFLICT', 'la misma clave con otro cliente es un conflicto');
select throws_ok($$select public.register_customer_sale(gen_random_uuid(), pg_temp.id('S'), gen_random_uuid(), pg_temp.items(1), pg_temp.pay('cash', 1210))$$,
  'P0001', 'CUSTOMER_NOT_FOUND', 'cliente inexistente -> rechazada');

-- Venta fiada: el cargo la anota sola.
insert into t_ids select 'V2', (public.register_account_sale(gen_random_uuid(), pg_temp.id('S'), pg_temp.id('C'), pg_temp.items(1), pg_temp.pay('account', 1210))).id;
set constraints all immediate;
set constraints all deferred;
select is((select customer_id from public.sale_customers where sale_id = pg_temp.id('V2')), pg_temp.id('C'),
  'la venta fiada también queda en el historial');

-- Venta sin cliente: no aparece.
insert into t_ids select 'V3', (public.register_sale(gen_random_uuid(), pg_temp.id('S'), pg_temp.items(1), pg_temp.pay('cash', 1210))).id;
select is((select count(*)::int from public.sale_customers where sale_id = pg_temp.id('V3')), 0, 'una venta sin cliente no se anota');

-- La vista.
select is((select count(*)::int from public.v_customer_purchases where customer_id = pg_temp.id('C')), 2, 'el cliente tiene 2 compras');
select is((select total_amount from public.v_customer_purchases where sale_id = pg_temp.id('V1')), 2420.00::numeric, 'con su total');
select is((select on_account from public.v_customer_purchases where sale_id = pg_temp.id('V2')), true, 'marca la fiada');
select is((select on_account from public.v_customer_purchases where sale_id = pg_temp.id('V1')), false, 'y la común');
select is(
  (select items from public.v_customer_purchases where sale_id = pg_temp.id('V1')),
  '[{"product_name": "Producto historial", "quantity": 2, "sale_unit": "unit", "line_total": 2420.00}]'::jsonb,
  'con los productos, la cantidad, la unidad y el importe');

-- Una venta anulada sigue en el historial, marcada.
select lives_ok($$select public.void_sale(gen_random_uuid(), pg_temp.id('V1'), 'Prueba historial')$$, 'se anula la venta');
select is((select status::text from public.v_customer_purchases where sale_id = pg_temp.id('V1')), 'voided', 'y figura anulada');

-- Inmutable.
reset role;
select throws_ok($$update public.sale_customers set customer_id = pg_temp.id('D') where sale_id = pg_temp.id('V2')$$,
  '42501', null, 'sale_customers no se modifica');
select throws_ok($$delete from public.sale_customers where sale_id = pg_temp.id('V2')$$, '42501', null, 'ni se borra');

-- La empleada ve solo sus ventas (misma regla que sales).
select set_config('request.jwt.claims',
  json_build_object('sub', '00000000-0000-4000-8000-0000000000e2', 'role', 'authenticated')::text, true);
set local role authenticated;
select is((select count(*)::int from public.v_customer_purchases where customer_id = pg_temp.id('C')), 0,
  'la empleada no ve ventas de otros');
select throws_ok($$insert into public.sale_customers (sale_id, customer_id) values (pg_temp.id('V3'), pg_temp.id('C'))$$,
  '42501', null, 'ni puede anotar una venta a mano');
reset role;

select * from finish();
rollback;
