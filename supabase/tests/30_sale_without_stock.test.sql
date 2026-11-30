-- Venta de productos sin stock cargado (contrato v0.15.0, §24, P-80). Solo datos ficticios.
begin;

create extension if not exists pgtap with schema extensions;

select * from no_plan();

-- ---------------------------------------------------------------------------
-- Esquema
-- ---------------------------------------------------------------------------
select is(
  (select column_default from information_schema.columns
    where table_schema = 'public' and table_name = 'sale_items' and column_name = 'unstocked_quantity'),
  '0', 'sale_items.unstocked_quantity existe con default 0'
);
select is(
  (select count(*)::int from public.sale_items where unstocked_quantity <> 0),
  0, 'las filas anteriores quedan con unstocked_quantity = 0'
);
select is(
  (select pg_get_function_identity_arguments(p.oid) from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname = 'register_sale'),
  'p_idempotency_key uuid, p_cash_session_id uuid, p_items jsonb, p_payments jsonb, p_notes text',
  'register_sale conserva su firma'
);
select is(
  (select relrowsecurity from pg_class where oid = 'public.sale_item_stock_resolutions'::regclass),
  true, 'sale_item_stock_resolutions tiene RLS'
);
select ok(
  not has_table_privilege('authenticated', 'public.sale_item_stock_resolutions', 'INSERT'),
  'sale_item_stock_resolutions no se escribe directo'
);

-- ---------------------------------------------------------------------------
-- Datos ficticios
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-0000000000e1', 'encargada.ss@zahuy.test'),
  ('00000000-0000-4000-8000-0000000000e2', 'empleado.ss@zahuy.test');
update public.profiles set role = 'manager' where id = '00000000-0000-4000-8000-0000000000e1';

insert into public.categories (id, name) values ('00000000-0000-4000-8000-00000000e0c1', 'Categoría sin stock');
insert into public.brands (id, name) values ('00000000-0000-4000-8000-00000000e0b1', 'Marca sin stock');

create temporary table t_p (code text primary key, id uuid) on commit drop;
create temporary table t_c (code text primary key, id uuid) on commit drop;
create temporary table t_s (code text primary key, id uuid) on commit drop;
grant all on t_p, t_c, t_s to authenticated;

create function pg_temp.pid(p text) returns uuid language sql as $$ select id from t_p where code = p $$;
create function pg_temp.sid(c text) returns uuid language sql as $$ select id from t_c where code = c $$;
create function pg_temp.vid(c text) returns uuid language sql as $$ select id from t_s where code = c $$;
create function pg_temp.mid(c text) returns uuid language sql as $$ select id from public.payment_methods where code = c $$;
-- Ítem de producto; ns = valor de allow_without_stock (null = sin el campo).
create function pg_temp.it(p text, q numeric, ns jsonb default null) returns jsonb language sql as
  $$ select jsonb_build_object('product_id', pg_temp.pid(p), 'quantity', q)
     || case when ns is null then '{}'::jsonb else jsonb_build_object('allow_without_stock', ns) end $$;
create function pg_temp.debit(a numeric) returns jsonb language sql as
  $$ select jsonb_build_array(jsonb_build_object('payment_method_id', pg_temp.mid('debit'), 'amount', a, 'tendered_amount', null)) $$;
create function pg_temp.stock_of(p text) returns numeric language sql as $$
  select coalesce(sum(b.quantity_available), 0) from public.product_batches b where b.product_id = pg_temp.pid(p) $$;
create function pg_temp.unstocked(s text) returns numeric language sql as $$
  select sum(i.unstocked_quantity) from public.sale_items i where i.sale_id = pg_temp.vid(s) $$;
create function pg_temp.moved(s text) returns numeric language sql as $$
  select coalesce(sum(m.quantity), 0) from public.stock_movements m join public.sale_items i on i.id = m.sale_item_id
  where i.sale_id = pg_temp.vid(s) and m.movement_type = 'sale' $$;
grant execute on function pg_temp.pid(text), pg_temp.sid(text), pg_temp.vid(text), pg_temp.mid(text),
  pg_temp.it(text, numeric, jsonb), pg_temp.debit(numeric), pg_temp.stock_of(text), pg_temp.unstocked(text),
  pg_temp.moved(text) to authenticated;

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
set local role authenticated;
-- Todos a 1.210 con IVA (1.000 + 21 %).
-- Z0: sin stock. P5: 5 u. EX: solo un lote vencido de 4 u. OK: 50 u.
insert into t_p select 'Z0', (public.create_product(gen_random_uuid(), 'SS Z0 sin stock', '00000000-0000-4000-8000-00000000e0c1',
  '00000000-0000-4000-8000-00000000e0b1', 'unit', 500, 1000, 21)).id;
insert into t_p select 'P5', (public.create_product(gen_random_uuid(), 'SS P5 parcial', '00000000-0000-4000-8000-00000000e0c1',
  '00000000-0000-4000-8000-00000000e0b1', 'unit', 500, 1000, 21, p_initial_quantity => 5, p_expires_on => private.today_ar() + 30)).id;
insert into t_p select 'EX', (public.create_product(gen_random_uuid(), 'SS EX vencido', '00000000-0000-4000-8000-00000000e0c1',
  '00000000-0000-4000-8000-00000000e0b1', 'unit', 500, 1000, 21)).id;
select public.receive_stock(gen_random_uuid(), pg_temp.pid('EX'), 4, null, private.today_ar() - 2);
insert into t_p select 'OK', (public.create_product(gen_random_uuid(), 'SS OK con stock', '00000000-0000-4000-8000-00000000e0c1',
  '00000000-0000-4000-8000-00000000e0b1', 'unit', 500, 1000, 21, p_initial_quantity => 50, p_expires_on => private.today_ar() + 30)).id;
reset role;

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000e2", "role": "authenticated"}', true);
set local role authenticated;
insert into t_c select 'S1', (public.open_cash_session(gen_random_uuid(), (select id from public.cash_registers where name = 'Caja 1'), 0)).id;

-- ---------------------------------------------------------------------------
-- Sin el campo: como siempre
-- ---------------------------------------------------------------------------
select throws_ok(
  $$select public.register_sale('cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcd01', pg_temp.sid('S1'), jsonb_build_array(pg_temp.it('Z0', 2)), pg_temp.debit(2420))$$,
  'P0001', 'INSUFFICIENT_STOCK', 'sin allow_without_stock y sin stock -> INSUFFICIENT_STOCK'
);
select throws_ok(
  $$select public.register_sale(gen_random_uuid(), pg_temp.sid('S1'), jsonb_build_array(pg_temp.it('Z0', 2, 'false')), pg_temp.debit(2420))$$,
  'P0001', 'INSUFFICIENT_STOCK', 'allow_without_stock = false -> INSUFFICIENT_STOCK'
);
select throws_ok(
  $$select public.register_sale(gen_random_uuid(), pg_temp.sid('S1'), jsonb_build_array(pg_temp.it('Z0', 2, '"true"')), pg_temp.debit(2420))$$,
  'P0001', 'INSUFFICIENT_STOCK', 'allow_without_stock como texto "true" se ignora -> INSUFFICIENT_STOCK'
);
select throws_ok(
  $$select public.register_sale(gen_random_uuid(), pg_temp.sid('S1'), jsonb_build_array(pg_temp.it('Z0', 2, '1')), pg_temp.debit(2420))$$,
  'P0001', 'INSUFFICIENT_STOCK', 'allow_without_stock = 1 se ignora -> INSUFFICIENT_STOCK'
);

-- Hash sin el campo: igual al de antes (mismo cálculo que v0.10.0).
insert into t_s select 'H0', (public.register_sale(gen_random_uuid(), pg_temp.sid('S1'), jsonb_build_array(pg_temp.it('OK', 1)), pg_temp.debit(1210))).id;
select is(
  (select request_hash from public.sales where id = pg_temp.vid('H0')),
  md5(pg_temp.sid('S1')::text || '|' || pg_temp.pid('OK')::text || ':1.000|' || pg_temp.mid('debit')::text || ':1210.00:'),
  'sin el campo el hash de idempotencia no cambia'
);
select is(pg_temp.unstocked('H0'), 0::numeric, 'venta normal: unstocked_quantity = 0');

-- ---------------------------------------------------------------------------
-- Con allow_without_stock = true
-- ---------------------------------------------------------------------------
-- Reintento con la misma clave después del rechazo: válido (la venta rechazada no guardó nada).
insert into t_s select 'Z', (public.register_sale('cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcd01', pg_temp.sid('S1'),
  jsonb_build_array(pg_temp.it('Z0', 2, 'true')), pg_temp.debit(2420))).id;
select is((select total_amount from public.sales where id = pg_temp.vid('Z')), 2420.00::numeric, 'Z: sin stock se cobra igual, 2 x 1.210');
select is(pg_temp.unstocked('Z'), 2::numeric, 'Z: las 2 unidades quedan como vendidas sin stock');
select is(pg_temp.moved('Z'), 0::numeric, 'Z: ningún movimiento de stock');
select is(pg_temp.stock_of('Z0'), 0::numeric, 'Z: el stock sigue en 0, nunca negativo');
select is(
  (select id from public.register_sale('cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcd01', pg_temp.sid('S1'),
    jsonb_build_array(pg_temp.it('Z0', 2, 'true')), pg_temp.debit(2420))),
  pg_temp.vid('Z'), 'Z: el reintento con la misma clave devuelve la misma venta'
);
select throws_ok(
  $$select public.register_sale('cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcd01', pg_temp.sid('S1'), jsonb_build_array(pg_temp.it('Z0', 2)), pg_temp.debit(2420))$$,
  'P0001', 'IDEMPOTENCY_CONFLICT', 'Z: misma clave sin el campo es otra solicitud -> IDEMPOTENCY_CONFLICT'
);

-- Parcial: 5 en stock, se venden 8.
insert into t_s select 'P', (public.register_sale(gen_random_uuid(), pg_temp.sid('S1'),
  jsonb_build_array(pg_temp.it('P5', 8, 'true')), pg_temp.debit(9196))).id; -- 8 u.: 5 % sugerido por cantidad
select is(pg_temp.moved('P'), 5::numeric, 'P: descuenta las 5 que había');
select is(pg_temp.unstocked('P'), 3::numeric, 'P: las otras 3 quedan como faltante');
select is(pg_temp.stock_of('P5'), 0::numeric, 'P: el stock queda en 0');

-- Solo lote vencido: no se toca.
insert into t_s select 'E', (public.register_sale(gen_random_uuid(), pg_temp.sid('S1'),
  jsonb_build_array(pg_temp.it('EX', 3, 'true')), pg_temp.debit(3630))).id;
select is(pg_temp.moved('E'), 0::numeric, 'E: el lote vencido no se vende (P-15)');
select is(pg_temp.unstocked('E'), 3::numeric, 'E: todo queda como faltante');
select is(pg_temp.stock_of('EX'), 4::numeric, 'E: el lote vencido conserva sus 4 u.');

-- Con stock suficiente: igual que una venta normal.
insert into t_s select 'K', (public.register_sale(gen_random_uuid(), pg_temp.sid('S1'),
  jsonb_build_array(pg_temp.it('OK', 4, 'true')), pg_temp.debit(4840))).id;
select is(pg_temp.unstocked('K'), 0::numeric, 'K: con stock suficiente no hay faltante');
select is(pg_temp.moved('K'), 4::numeric, 'K: descuenta las 4');

-- Dos líneas del mismo producto: alcanza con que una lo pida. Mezcla con uno con stock y una línea libre.
insert into t_s select 'M', (public.register_sale(gen_random_uuid(), pg_temp.sid('S1'),
  jsonb_build_array(pg_temp.it('Z0', 1), pg_temp.it('Z0', 1, 'true'), pg_temp.it('OK', 1, 'true'),
    jsonb_build_object('product_id', null, 'description', 'Bolsa', 'vat_rate', 21, 'quantity', 1,
                       'manual_line_total', 100, 'allow_without_stock', true)),
  pg_temp.debit(3730))).id;
select results_eq(
  $$select coalesce(i.product_name, ''), i.quantity, i.unstocked_quantity, i.price_source from public.sale_items i
    where i.sale_id = pg_temp.vid('M') order by i.product_name$$,
  $$values ('Bolsa'::text, 1.000::numeric, 0.000::numeric, 'free'::text), ('SS OK con stock', 1, 0, 'list'), ('SS Z0 sin stock', 2, 2, 'list')$$,
  'M: Z0 suma 2 sin stock, OK sale de su lote y la línea libre ignora el campo'
);

-- ---------------------------------------------------------------------------
-- Vista y regularización
-- ---------------------------------------------------------------------------
select is((select count(*)::int from public.v_unstocked_sale_items), 0, 'la vista no devuelve filas al empleado');
select throws_ok(
  $$select public.resolve_unstocked_sale_item((select id from public.sale_items where sale_id = pg_temp.vid('Z')))$$,
  'P0001', 'NOT_AUTHORIZED', 'el empleado no regulariza -> NOT_AUTHORIZED'
);
reset role;

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
set local role authenticated;
select results_eq(
  $$select sale_number, product_sku is not null, unstocked_quantity, sold_by_name is not null, resolved_at is null
    from public.v_unstocked_sale_items v join t_s s on s.id = v.sale_id where s.code = 'P'$$,
  $$select (select sale_number from public.sales where id = pg_temp.vid('P')), true, 3.000::numeric, true, true$$,
  'la encargada ve el faltante de P, pendiente'
);
select is(
  (select count(*)::int from public.v_unstocked_sale_items v join t_s s on s.id = v.sale_id where s.code in ('Z', 'P', 'E', 'M', 'K', 'H0')),
  4, 'la vista muestra Z, P, E y M (no K ni H0, sin faltante)'
);

select is(
  (public.resolve_unstocked_sale_item((select id from public.sale_items where sale_id = pg_temp.vid('P')), '  Cargué el ingreso  ')).note,
  'Cargué el ingreso', 'regularizar recorta la nota'
);
select is(
  (public.resolve_unstocked_sale_item((select id from public.sale_items where sale_id = pg_temp.vid('P')), 'otra')).note,
  'Cargué el ingreso', 'regularizar dos veces devuelve la fila original'
);
select is(
  (select resolved_by_name is not null and resolved_at is not null from public.v_unstocked_sale_items v where v.sale_id = pg_temp.vid('P')),
  true, 'la vista muestra quién y cuándo regularizó'
);
select is(
  (public.resolve_unstocked_sale_item((select id from public.sale_items where sale_id = pg_temp.vid('E')), '   ')).note,
  null, 'nota vacía -> NULL'
);
select throws_ok(
  $$select public.resolve_unstocked_sale_item((select id from public.sale_items where sale_id = pg_temp.vid('Z')), repeat('x', 201))$$,
  'P0001', 'INVALID_NOTE', 'nota de 201 caracteres -> INVALID_NOTE'
);
select throws_ok(
  $$select public.resolve_unstocked_sale_item((select id from public.sale_items where sale_id = pg_temp.vid('K')))$$,
  'P0001', 'SALE_ITEM_NOT_FOUND', 'ítem sin faltante -> SALE_ITEM_NOT_FOUND'
);
select throws_ok(
  $$select public.resolve_unstocked_sale_item(gen_random_uuid())$$,
  'P0001', 'SALE_ITEM_NOT_FOUND', 'ítem inexistente -> SALE_ITEM_NOT_FOUND'
);
select throws_ok(
  $$insert into public.sale_item_stock_resolutions (sale_item_id, resolved_by)
    values ((select id from public.sale_items where sale_id = pg_temp.vid('Z')), '00000000-0000-4000-8000-0000000000e1')$$,
  '42501', null, 'no se inserta directo en sale_item_stock_resolutions'
);

-- Anular una venta con faltante: devuelve solo lo descontado y sale de la vista.
select lives_ok(
  $$select public.void_sale(gen_random_uuid(), pg_temp.vid('M'), 'Prueba de anulación')$$,
  'M: la encargada anula la venta con faltante'
);
select is(pg_temp.stock_of('OK'), 45::numeric, 'M: vuelve solo la unidad descontada de OK (50 - 1 - 4 + 1 - 1 = 45)');
select is(pg_temp.stock_of('Z0'), 0::numeric, 'M: Z0 sigue en 0 (lo vendido sin stock no vuelve a ningún lote)');
select is(
  (select count(*)::int from public.v_unstocked_sale_items where sale_id = pg_temp.vid('M')),
  0, 'M: la venta anulada sale de la vista'
);
select throws_ok(
  $$select public.resolve_unstocked_sale_item((select id from public.sale_items where sale_id = pg_temp.vid('M') and product_id = pg_temp.pid('Z0')))$$,
  'P0001', 'SALE_ITEM_NOT_FOUND', 'ítem de una venta anulada -> SALE_ITEM_NOT_FOUND'
);
reset role;

-- Las restricciones de la tabla.
select throws_ok(
  $$update public.sale_item_stock_resolutions set note = 'x'$$,
  null, null, 'sale_item_stock_resolutions es solo-agregado'
);

select * from finish();
rollback;
