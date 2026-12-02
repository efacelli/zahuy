-- Datos del comprador en el comprobante fiscal y registro de consultas al padrón (contrato v0.17.0, §25).
-- Solo datos ficticios. No habla con ARCA.
begin;

create extension if not exists pgtap with schema extensions;

select * from no_plan();

-- ---------------------------------------------------------------------------
-- Estructura y permisos
-- ---------------------------------------------------------------------------
select is((select count(*)::int from public.fiscal_document_receivers), 0, 'ningún comprobante anterior tiene datos del comprador');
select is((select count(*)::int from public.padron_lookups), 0, 'no hay consultas registradas al migrar');
select is(
  (select count(*)::int from pg_class c where c.oid in ('public.fiscal_document_receivers'::regclass, 'public.padron_lookups'::regclass) and c.relrowsecurity),
  2, 'las dos tablas nuevas tienen RLS'
);
select is(
  (select count(*)::int from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('fiscal_receiver_save', 'fiscal_padron_lookup_log')
     and p.prosecdef and p.proconfig @> array['search_path=""']
     and has_function_privilege('service_role', p.oid, 'execute')
     and not has_function_privilege('authenticated', p.oid, 'execute') and not has_function_privilege('anon', p.oid, 'execute')),
  2, 'las dos funciones nuevas son SECURITY DEFINER, con search_path vacío, y solo las ejecuta service_role'
);

-- ---------------------------------------------------------------------------
-- Datos ficticios
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-0000000000b1', 'enzo.encargado.rec@zahuy.test'),
  ('00000000-0000-4000-8000-0000000000b2', 'eva.empleada.rec@zahuy.test'),
  ('00000000-0000-4000-8000-0000000000b3', 'dora.duena.rec@zahuy.test'),
  ('00000000-0000-4000-8000-0000000000b4', 'paco.programador.rec@zahuy.test'),
  ('00000000-0000-4000-8000-0000000000b5', 'olga.otra.empleada.rec@zahuy.test'),
  ('00000000-0000-4000-8000-0000000000b6', 'ivan.inactivo.rec@zahuy.test');
update public.profiles set role = 'manager' where id = '00000000-0000-4000-8000-0000000000b1';
update public.profiles set role = 'admin' where id = '00000000-0000-4000-8000-0000000000b3';
update public.profiles set role = 'developer' where id = '00000000-0000-4000-8000-0000000000b4';
update public.profiles set role = 'manager', is_active = false where id = '00000000-0000-4000-8000-0000000000b6';

insert into public.categories (id, name) values ('00000000-0000-4000-8000-00000000b0c1', 'Categoría comprador');
insert into public.brands (id, name) values ('00000000-0000-4000-8000-00000000b0b1', 'Marca comprador');

create temporary table t_p (code text primary key, id uuid) on commit drop;
create temporary table t_s (code text primary key, id uuid) on commit drop;
create temporary table t_c (code text primary key, id uuid) on commit drop;
create temporary table t_d (code text primary key, id uuid) on commit drop;
grant all on t_p, t_s, t_c, t_d to authenticated, service_role;

create function pg_temp.pid(c text) returns uuid language sql as $$ select id from t_p where code = c $$;
create function pg_temp.vid(c text) returns uuid language sql as $$ select id from t_s where code = c $$;
create function pg_temp.sid(c text) returns uuid language sql as $$ select id from t_c where code = c $$;
create function pg_temp.did(c text) returns uuid language sql as $$ select id from t_d where code = c $$;
create function pg_temp.mid(c text) returns uuid language sql as $$ select id from public.payment_methods where code = c $$;
create function pg_temp.it(p text, q numeric) returns jsonb language sql as
  $$ select jsonb_build_object('product_id', pg_temp.pid(p), 'quantity', q) $$;
create function pg_temp.debit(a numeric) returns jsonb language sql as
  $$ select jsonb_build_array(jsonb_build_object('payment_method_id', pg_temp.mid('debit'), 'amount', a, 'tendered_amount', null)) $$;
grant execute on function pg_temp.pid(text), pg_temp.vid(text), pg_temp.sid(text), pg_temp.did(text), pg_temp.mid(text),
  pg_temp.it(text, numeric), pg_temp.debit(numeric) to authenticated, service_role;

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000b1", "role": "authenticated"}', true);
set local role authenticated;
insert into t_p select 'U21', (public.create_product(gen_random_uuid(), 'Comprador U21', '00000000-0000-4000-8000-00000000b0c1',
  '00000000-0000-4000-8000-00000000b0b1', 'unit', 100, 1000, 21, p_initial_quantity => 100, p_expires_on => private.today_ar() + 90)).id;
reset role;

-- La empleada Eva vende cuatro veces: dos a nombre de un cliente (A y B con CUIT) y dos más.
select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000b2", "role": "authenticated"}', true);
set local role authenticated;
insert into t_c select 'S1', (public.open_cash_session(gen_random_uuid(), (select id from public.cash_registers where name = 'Caja 1'), 0)).id;
insert into t_s select 'V1', (public.register_sale(gen_random_uuid(), pg_temp.sid('S1'), jsonb_build_array(pg_temp.it('U21', 1)), pg_temp.debit(1210))).id;
insert into t_s select 'V2', (public.register_sale(gen_random_uuid(), pg_temp.sid('S1'), jsonb_build_array(pg_temp.it('U21', 1)), pg_temp.debit(1210))).id;
insert into t_s select 'V3', (public.register_sale(gen_random_uuid(), pg_temp.sid('S1'), jsonb_build_array(pg_temp.it('U21', 1)), pg_temp.debit(1210))).id;
reset role;

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000b3", "role": "authenticated"}', true);
set local role authenticated;
update public.fiscal_settings set environment = 'homologacion', pto_vta = 11;
reset role;

-- F1: Factura A a un responsable inscripto (CUIT). F2: Factura B a consumidor final sin identificar. F3: Factura B con DNI.
set local role service_role;
insert into t_d select 'F1', (public.fiscal_begin('11111111-1111-4111-8111-1111111111b1', pg_temp.vid('V1'), 'invoice', 1::smallint, 0,
  '00000000-0000-4000-8000-0000000000b2', 80::smallint, '30000000007', 1::smallint)).id;
insert into t_d select 'F2', (public.fiscal_begin('22222222-2222-4222-8222-2222222222b2', pg_temp.vid('V2'), 'invoice', 6::smallint, 0,
  '00000000-0000-4000-8000-0000000000b2')).id;
insert into t_d select 'F3', (public.fiscal_begin('33333333-3333-4333-8333-3333333333b3', pg_temp.vid('V3'), 'invoice', 6::smallint, 0,
  '00000000-0000-4000-8000-0000000000b2', 96::smallint, '12345678', 5::smallint)).id;
reset role;

-- ---------------------------------------------------------------------------
-- fiscal_receiver_save
-- ---------------------------------------------------------------------------
set local role service_role;
select is(
  (select name || ' | ' || address from public.fiscal_receiver_save(pg_temp.did('F1'), '  Servicios Ficticios SA  ', ' Calle Falsa 123, La Banda, Santiago del Estero (4300) ')),
  'Servicios Ficticios SA | Calle Falsa 123, La Banda, Santiago del Estero (4300)',
  'F1 (Factura A): guarda nombre y domicilio sin espacios sobrantes'
);
select is(
  (select name from public.fiscal_receiver_save(pg_temp.did('F1'), 'Otro nombre', 'Otro domicilio')),
  'Servicios Ficticios SA',
  'repetirlo devuelve lo que ya estaba: no cambia lo impreso'
);
select is(
  (select address from public.fiscal_receiver_save(pg_temp.did('F3'), null, 'Solo domicilio 45')),
  'Solo domicilio 45', 'F3 (Factura B con DNI): alcanza con el domicilio'
);
reset role;
select is((select count(*)::int from public.fiscal_document_receivers), 2, 'quedaron dos filas, una por comprobante');

set local role service_role;
select throws_ok($$select public.fiscal_receiver_save(pg_temp.did('F2'), 'Alguien', 'Algún lugar 1')$$, 'P0001', 'INVALID_RECEIVER',
  'un consumidor final sin identificar no lleva datos del comprador');
select throws_ok($$select public.fiscal_receiver_save(gen_random_uuid(), 'Alguien', 'Algún lugar 1')$$, 'P0001', 'INVALID_FISCAL_DOCUMENT',
  'un comprobante inexistente se rechaza');
select throws_ok($$select public.fiscal_receiver_save(pg_temp.did('F1'), null, null)$$, 'P0001', 'INVALID_RECEIVER', 'sin nombre ni domicilio, se rechaza');
select throws_ok($$select public.fiscal_receiver_save(pg_temp.did('F1'), '   ', '')$$, 'P0001', 'INVALID_RECEIVER', 'vacíos tras recortar, se rechaza');
reset role;

-- ---------------------------------------------------------------------------
-- Restricciones de la tabla: largo y caracteres (se prueban insertando directo, con el rol con todos los permisos)
-- ---------------------------------------------------------------------------
select throws_ok(
  $$insert into public.fiscal_document_receivers (document_id, name) values (pg_temp.did('F2'), repeat('x', 101))$$,
  '23514', null, 'la restricción de la tabla rechaza un nombre de más de 100 caracteres'
);
select throws_ok(
  $$insert into public.fiscal_document_receivers (document_id, address) values (pg_temp.did('F2'), repeat('x', 161))$$,
  '23514', null, 'la restricción de la tabla rechaza un domicilio de más de 160 caracteres'
);
select throws_ok(
  $$insert into public.fiscal_document_receivers (document_id, name) values (pg_temp.did('F2'), E'Nombre\nen dos líneas')$$,
  '23514', null, 'la restricción de la tabla rechaza saltos de línea'
);
select throws_ok(
  $$insert into public.fiscal_document_receivers (document_id, name, address) values (pg_temp.did('F2'), null, null)$$,
  '23514', null, 'la restricción de la tabla exige al menos un dato'
);

-- ---------------------------------------------------------------------------
-- Quién ve los datos, y solo-agregado
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000b2", "role": "authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.fiscal_document_receivers), 2, 'la empleada que vendió ve los datos de sus comprobantes');
select throws_ok($$insert into public.fiscal_document_receivers (document_id, name) values (gen_random_uuid(), 'X')$$, '42501', null, 'la app no inserta datos del comprador');
select throws_ok($$update public.fiscal_document_receivers set name = 'Otro'$$, '42501', null, 'la app no los modifica');
select throws_ok($$delete from public.fiscal_document_receivers$$, '42501', null, 'la app no los borra');
select throws_ok(
  $$select public.fiscal_receiver_save(pg_temp.did('F1'), 'X', 'Y')$$, '42501', null, 'la app no ejecuta fiscal_receiver_save'
);
reset role;

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000b5", "role": "authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.fiscal_document_receivers), 0, 'otra empleada no ve los de ventas ajenas');
reset role;
select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000b1", "role": "authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.fiscal_document_receivers), 2, 'el encargado ve todos');
reset role;
select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000b6", "role": "authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.fiscal_document_receivers), 0, 'un usuario inactivo no ve ninguno');
reset role;
set local role anon;
select throws_ok($$select * from public.fiscal_document_receivers$$, '42501', null, 'anon no los lee');
reset role;

select throws_ok($$update public.fiscal_document_receivers set name = 'Otro'$$, '42501', null, 'ni siquiera el rol con todos los permisos los edita');
select throws_ok($$delete from public.fiscal_document_receivers$$, '42501', null, 'ni los borra');
select throws_ok($$truncate public.fiscal_document_receivers$$, '42501', null, 'ni los vacía');

-- Un comprobante ya autorizado conserva sus datos y sigue sin poder editarse.
set local role service_role;
select is((select status from public.fiscal_finish(pg_temp.did('F1'), 'authorized', '86461234567890', date '2026-11-27',
  '{"cbte": 1}'::jsonb, '{"resultado": "A"}'::jsonb)), 'authorized', 'F1 se autoriza con CAE');
select is((select name from public.fiscal_receiver_save(pg_temp.did('F1'), 'Tarde', 'Tarde 1')), 'Servicios Ficticios SA',
  'después de autorizado, los datos siguen siendo los guardados');
reset role;
select throws_ok($$update public.fiscal_documents set cae = '99999999999999' where id = pg_temp.did('F1')$$, 'P0001', 'FISCAL_DOCUMENT_IMMUTABLE',
  'el comprobante autorizado sigue inmutable');

-- ---------------------------------------------------------------------------
-- padron_lookups y fiscal_padron_lookup_log
-- ---------------------------------------------------------------------------
set local role service_role;
select lives_ok($$select public.fiscal_padron_lookup_log('00000000-0000-4000-8000-0000000000b2', 'found')$$, 'se registra una consulta encontrada');
select lives_ok($$select public.fiscal_padron_lookup_log('00000000-0000-4000-8000-0000000000b2', 'not_found')$$, 'y una no encontrada');
select lives_ok($$select public.fiscal_padron_lookup_log('00000000-0000-4000-8000-0000000000b1', 'error')$$, 'y un error');
select throws_ok($$select public.fiscal_padron_lookup_log('00000000-0000-4000-8000-0000000000b2', 'cualquiera')$$, 'P0001', 'INVALID_REQUEST', 'un resultado desconocido se rechaza');
select throws_ok($$select public.fiscal_padron_lookup_log(null, 'found')$$, 'P0001', 'INVALID_REQUEST', 'sin persona, se rechaza');
select throws_ok($$select public.fiscal_padron_lookup_log(gen_random_uuid(), 'found')$$, '23503', null, 'una persona que no existe, se rechaza');
reset role;
select is((select count(*)::int from public.padron_lookups), 3, 'quedaron tres consultas registradas');
select is(
  (select count(*)::int from information_schema.columns where table_schema = 'public' and table_name = 'padron_lookups'
     and column_name in ('id', 'user_id', 'outcome', 'created_at')),
  4, 'la tabla guarda solo id, persona, resultado y fecha (ni CUIT ni datos)'
);
select is(
  (select count(*)::int from information_schema.columns where table_schema = 'public' and table_name = 'padron_lookups'), 4, 'y no tiene más columnas'
);

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000b3", "role": "authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.padron_lookups), 3, 'el dueño ve las consultas');
reset role;
select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000b4", "role": "authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.padron_lookups), 3, 'el programador también');
reset role;
select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000b1", "role": "authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.padron_lookups), 0, 'el encargado no');
reset role;
select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000b2", "role": "authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.padron_lookups), 0, 'ni la empleada');
select throws_ok($$insert into public.padron_lookups (user_id, outcome) values ('00000000-0000-4000-8000-0000000000b2', 'found')$$, '42501', null,
  'la app no escribe en padron_lookups');
select throws_ok($$select public.fiscal_padron_lookup_log('00000000-0000-4000-8000-0000000000b2', 'found')$$, '42501', null, 'la app no ejecuta fiscal_padron_lookup_log');
reset role;
set local role anon;
select throws_ok($$select * from public.padron_lookups$$, '42501', null, 'anon no la lee');
reset role;
select throws_ok($$update public.padron_lookups set outcome = 'found'$$, '42501', null, 'padron_lookups no se edita');
select throws_ok($$delete from public.padron_lookups$$, '42501', null, 'no se borra');
select throws_ok($$truncate public.padron_lookups$$, '42501', null, 'no se vacía');

select * from finish();
rollback;
