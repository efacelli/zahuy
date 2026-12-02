-- Datos del comprador en el comprobante y registro de consultas al padrón (contrato v0.17.0, §25).
-- Solo datos ficticios. No habla con ARCA.
begin;

create extension if not exists pgtap with schema extensions;

select * from no_plan();

-- ---------------------------------------------------------------------------
-- Estructura y permisos
-- ---------------------------------------------------------------------------
select is((select relrowsecurity from pg_class where oid = 'public.fiscal_document_receivers'::regclass), true,
  'fiscal_document_receivers tiene RLS');
select is((select relrowsecurity from pg_class where oid = 'public.padron_lookups'::regclass), true, 'padron_lookups tiene RLS');
select ok(not has_table_privilege('authenticated', 'public.fiscal_document_receivers', 'INSERT'), 'la app no escribe datos del comprador');
select ok(not has_table_privilege('authenticated', 'public.padron_lookups', 'INSERT'), 'la app no escribe consultas al padrón');
select ok(not has_table_privilege('anon', 'public.fiscal_document_receivers', 'SELECT'), 'anon no lee datos del comprador');
select ok(not has_table_privilege('anon', 'public.padron_lookups', 'SELECT'), 'anon no lee consultas al padrón');
select ok(
  not has_function_privilege('authenticated', 'public.fiscal_receiver_save(uuid, text, text)', 'execute')
  and not has_function_privilege('anon', 'public.fiscal_receiver_save(uuid, text, text)', 'execute')
  and has_function_privilege('service_role', 'public.fiscal_receiver_save(uuid, text, text)', 'execute'),
  'fiscal_receiver_save solo para service_role'
);
select ok(
  not has_function_privilege('authenticated', 'public.fiscal_padron_lookup_log(uuid, text)', 'execute')
  and not has_function_privilege('anon', 'public.fiscal_padron_lookup_log(uuid, text)', 'execute')
  and has_function_privilege('service_role', 'public.fiscal_padron_lookup_log(uuid, text)', 'execute'),
  'fiscal_padron_lookup_log solo para service_role'
);
select hasnt_column('public', 'padron_lookups', 'cuit', 'padron_lookups no guarda el CUIT consultado');
-- fiscal_begin sigue con su firma de siempre (no se le agregaron parámetros).
select is(
  (select count(*)::int from pg_proc where proname = 'fiscal_begin' and pronamespace = 'public'::regnamespace), 1,
  'fiscal_begin tiene una sola firma'
);

-- ---------------------------------------------------------------------------
-- Datos ficticios
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-0000000000c1', 'encargado.comprador@zahuy.test'),
  ('00000000-0000-4000-8000-0000000000c2', 'empleada.comprador@zahuy.test'),
  ('00000000-0000-4000-8000-0000000000c3', 'otra.empleada.comprador@zahuy.test'),
  ('00000000-0000-4000-8000-0000000000c4', 'duena.comprador@zahuy.test');
update public.profiles set role = 'manager' where id = '00000000-0000-4000-8000-0000000000c1';
update public.profiles set role = 'admin' where id = '00000000-0000-4000-8000-0000000000c4';

insert into public.categories (id, name) values ('00000000-0000-4000-8000-00000000c0c1', 'Categoría comprador');
insert into public.brands (id, name) values ('00000000-0000-4000-8000-00000000c0b1', 'Marca comprador');

create temporary table t_ids (code text primary key, id uuid) on commit drop;
grant all on t_ids to authenticated, service_role;
create function pg_temp.id(c text) returns uuid language sql as $$ select id from t_ids where code = c $$;
grant execute on function pg_temp.id(text) to authenticated, service_role;

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000c1", "role": "authenticated"}', true);
set local role authenticated;
insert into t_ids select 'P', (public.create_product(gen_random_uuid(), 'Comprador U21', '00000000-0000-4000-8000-00000000c0c1',
  '00000000-0000-4000-8000-00000000c0b1', 'unit', 100, 1000, 21, p_initial_quantity => 10, p_expires_on => private.today_ar() + 90)).id;
reset role;

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000c2", "role": "authenticated"}', true);
set local role authenticated;
insert into t_ids select 'S', (public.open_cash_session(gen_random_uuid(), (select id from public.cash_registers where name = 'Caja 1'), 0)).id;
insert into t_ids select 'V', (public.register_sale(gen_random_uuid(), pg_temp.id('S'),
  jsonb_build_array(jsonb_build_object('product_id', pg_temp.id('P'), 'quantity', 1)),
  jsonb_build_array(jsonb_build_object('payment_method_id', (select id from public.payment_methods where code = 'debit'), 'amount', 1210)))).id;
insert into t_ids select 'V2', (public.register_sale(gen_random_uuid(), pg_temp.id('S'),
  jsonb_build_array(jsonb_build_object('product_id', pg_temp.id('P'), 'quantity', 1)),
  jsonb_build_array(jsonb_build_object('payment_method_id', (select id from public.payment_methods where code = 'debit'), 'amount', 1210)))).id;
reset role;

update public.fiscal_settings set environment = 'homologacion', pto_vta = 11;

set local role service_role;
-- Factura A (responsable inscripto con CUIT ficticio) y una B sin identificar.
insert into t_ids select 'D', (public.fiscal_begin(gen_random_uuid(), pg_temp.id('V'), 'invoice', 1::smallint, 0,
  '00000000-0000-4000-8000-0000000000c2', 80::smallint, '20000000001', 1::smallint)).id;
insert into t_ids select 'D2', (public.fiscal_begin(gen_random_uuid(), pg_temp.id('V2'), 'invoice', 6::smallint, 0,
  '00000000-0000-4000-8000-0000000000c2')).id;

-- ---------------------------------------------------------------------------
-- fiscal_receiver_save
-- ---------------------------------------------------------------------------
select is(public.fiscal_receiver_save(pg_temp.id('D2'), '  ', null), null, 'sin nombre ni domicilio no guarda nada');
select is((select count(*)::int from public.fiscal_document_receivers), 0, 'nada guardado para la B sin identificar');

select is(
  (select name || ' | ' || address from public.fiscal_receiver_save(pg_temp.id('D'), '  Comercio Ficticio SA  ', 'Calle Falsa 123, Ciudad (1000)')),
  'Comercio Ficticio SA | Calle Falsa 123, Ciudad (1000)', 'guarda nombre y domicilio recortados'
);
select is(
  (select name from public.fiscal_receiver_save(pg_temp.id('D'), 'Otro Nombre', 'Otro domicilio')), 'Comercio Ficticio SA',
  'un segundo guardado devuelve lo primero (lo impreso no cambia)'
);
select is((select count(*)::int from public.fiscal_document_receivers where document_id = pg_temp.id('D')), 1, 'una sola fila por comprobante');
select throws_ok(
  $$select public.fiscal_receiver_save(pg_temp.id('D2'), repeat('x', 101), null)$$,
  'P0001', 'INVALID_RECEIVER_DETAILS', 'nombre de más de 100 caracteres -> INVALID_RECEIVER_DETAILS'
);
select throws_ok(
  $$select public.fiscal_receiver_save(pg_temp.id('D2'), 'Nombre', E'Calle 1\nPiso 2')$$,
  'P0001', 'INVALID_RECEIVER_DETAILS', 'domicilio con salto de línea -> INVALID_RECEIVER_DETAILS'
);
select throws_ok(
  $$select public.fiscal_receiver_save(gen_random_uuid(), 'Nombre', 'Domicilio')$$,
  'P0001', 'INVALID_FISCAL_DOCUMENT', 'comprobante inexistente -> INVALID_FISCAL_DOCUMENT'
);
select lives_ok($$select public.fiscal_receiver_save(pg_temp.id('D2'), 'Solo Nombre', null)$$, 'se puede guardar solo el nombre');

-- El comprobante autorizado sigue inmutable y sus datos del comprador se pueden guardar igual (factura CAEA, que nace autorizada).
select lives_ok(
  $$select public.fiscal_finish(pg_temp.id('D'), 'authorized', '12345678901234', private.today_ar() + 10)$$,
  'el comprobante se autoriza con sus datos del comprador'
);
reset role;
select throws_ok($$update public.fiscal_document_receivers set name = 'Cambiado'$$, '42501', null, 'los datos del comprador no se editan');
select throws_ok($$delete from public.fiscal_document_receivers$$, '42501', null, 'los datos del comprador no se borran');
select is(
  (select count(*)::int from public.audit_log where table_name = 'fiscal_document_receivers'), 2,
  'cada alta queda en la auditoría'
);

-- ---------------------------------------------------------------------------
-- Quién ve los datos del comprador: quien ve el comprobante
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000c2", "role": "authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.fiscal_document_receivers), 2, 'la empleada ve los de las ventas que cobró');
reset role;
select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000c3", "role": "authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.fiscal_document_receivers), 0, 'otra empleada no los ve');
reset role;
select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000c1", "role": "authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.fiscal_document_receivers), 2, 'el encargado los ve');
reset role;

-- ---------------------------------------------------------------------------
-- padron_lookups
-- ---------------------------------------------------------------------------
set local role service_role;
select lives_ok($$select public.fiscal_padron_lookup_log('00000000-0000-4000-8000-0000000000c2', 'found')$$, 'registra una consulta encontrada');
select lives_ok($$select public.fiscal_padron_lookup_log('00000000-0000-4000-8000-0000000000c2', 'error')$$, 'registra una consulta con error');
select throws_ok($$select public.fiscal_padron_lookup_log('00000000-0000-4000-8000-0000000000c2', 'otra')$$, '23514', null, 'resultado inválido se rechaza');
reset role;
select throws_ok($$delete from public.padron_lookups$$, '42501', null, 'las consultas no se borran');

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000c2", "role": "authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.padron_lookups), 0, 'la empleada no ve el registro de consultas');
reset role;
select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000c1", "role": "authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.padron_lookups), 0, 'el encargado no ve el registro de consultas');
reset role;
select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000c4", "role": "authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.padron_lookups), 2, 'la dueña ve el registro de consultas');
reset role;

select * from finish();
rollback;
