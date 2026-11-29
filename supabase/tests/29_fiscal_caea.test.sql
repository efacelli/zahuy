-- Contingencia con CAEA, capa de base de datos (contrato v0.14.1, §22.6). Solo datos ficticios.
-- No habla con ARCA: prueba tablas, funciones, permisos y reglas de integridad.
begin;

create extension if not exists pgtap with schema extensions;

select * from no_plan();

-- ---------------------------------------------------------------------------
-- Estado inicial y datos ficticios
-- ---------------------------------------------------------------------------
select is(
  (select (select count(*) from public.fiscal_contingencies) + (select count(*) from public.arca_caea)
        + (select count(*) from public.arca_caea_reports) + (select count(*) from public.arca_caea_no_movement))::int,
  0, 'la migración no crea ninguna fila'
);

insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-0000000000a1', 'enzo.encargado.caea@zahuy.test'),
  ('00000000-0000-4000-8000-0000000000a2', 'eva.empleada.caea@zahuy.test'),
  ('00000000-0000-4000-8000-0000000000a3', 'dora.duena.caea@zahuy.test'),
  ('00000000-0000-4000-8000-0000000000a5', 'ivan.inactivo.caea@zahuy.test'),
  ('00000000-0000-4000-8000-0000000000a6', 'olga.otra.empleada.caea@zahuy.test');
update public.profiles set role = 'manager' where id = '00000000-0000-4000-8000-0000000000a1';
update public.profiles set role = 'admin' where id = '00000000-0000-4000-8000-0000000000a3';
update public.profiles set role = 'manager', is_active = false where id = '00000000-0000-4000-8000-0000000000a5';

insert into public.categories (id, name) values ('00000000-0000-4000-8000-00000000a0c1', 'Categoría CAEA');
insert into public.brands (id, name) values ('00000000-0000-4000-8000-00000000a0b1', 'Marca CAEA');

create temporary table t_p (code text primary key, id uuid) on commit drop;
create temporary table t_s (code text primary key, id uuid) on commit drop;
create temporary table t_c (code text primary key, id uuid) on commit drop;
create temporary table t_d (code text primary key, id uuid) on commit drop;
grant all on t_p, t_s, t_c, t_d to authenticated, service_role;

create function pg_temp.pid(c text) returns uuid language sql as $$ select id from t_p where code = c $$;
create function pg_temp.vid(c text) returns uuid language sql as $$ select id from t_s where code = c $$;
create function pg_temp.sid(c text) returns uuid language sql as $$ select id from t_c where code = c $$;
create function pg_temp.did(c text) returns uuid language sql as $$ select id from t_d where code = c $$;
create function pg_temp.rid(c text) returns uuid language sql as
  $$ select r.id from public.arca_caea_reports r where r.document_id = pg_temp.did(c) order by (r.status = 'rejected'), r.created_at desc limit 1 $$;
create function pg_temp.mid(c text) returns uuid language sql as $$ select id from public.payment_methods where code = c $$;
create function pg_temp.it(p text, q numeric) returns jsonb language sql as
  $$ select jsonb_build_object('product_id', pg_temp.pid(p), 'quantity', q) $$;
create function pg_temp.debit(a numeric) returns jsonb language sql as
  $$ select jsonb_build_array(jsonb_build_object('payment_method_id', pg_temp.mid('debit'), 'amount', a, 'tendered_amount', null)) $$;
grant execute on function pg_temp.pid(text), pg_temp.vid(text), pg_temp.sid(text), pg_temp.did(text), pg_temp.rid(text),
  pg_temp.mid(text), pg_temp.it(text, numeric), pg_temp.debit(numeric) to authenticated, service_role;

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
set local role authenticated;
insert into t_p select 'U21', (public.create_product(gen_random_uuid(), 'CAEA U21', '00000000-0000-4000-8000-00000000a0c1',
  '00000000-0000-4000-8000-00000000a0b1', 'unit', 100, 1000, 21, p_initial_quantity => 100, p_expires_on => private.today_ar() + 90)).id;
insert into t_p select 'U10', (public.create_product(gen_random_uuid(), 'CAEA U10', '00000000-0000-4000-8000-00000000a0c1',
  '00000000-0000-4000-8000-00000000a0b1', 'unit', 100, 1000, 10.5, p_initial_quantity => 100, p_expires_on => private.today_ar() + 90)).id;
reset role;

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000a2", "role": "authenticated"}', true);
set local role authenticated;
insert into t_c select 'S1', (public.open_cash_session(gen_random_uuid(), (select id from public.cash_registers where name = 'Caja 1'), 0)).id;
insert into t_s
  select 'V' || n, (public.register_sale(gen_random_uuid(), pg_temp.sid('S1'), jsonb_build_array(pg_temp.it('U21', 1)), pg_temp.debit(1210))).id
  from generate_series(1, 9) n;
-- Con dos alícuotas y redondeo: 2.315 se cobra 2.300.
insert into t_s select 'R', (public.register_sale(gen_random_uuid(), pg_temp.sid('S1'),
  jsonb_build_array(pg_temp.it('U21', 1), pg_temp.it('U10', 1)), pg_temp.debit(2300))).id;
reset role;

-- ---------------------------------------------------------------------------
-- Permisos de las funciones y de las tablas
-- ---------------------------------------------------------------------------
select is(
  (select count(*)::int from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'fiscal\_caea\_%'
     and (has_function_privilege('authenticated', p.oid, 'execute') or has_function_privilege('anon', p.oid, 'execute')
          or not has_function_privilege('service_role', p.oid, 'execute'))),
  0, 'las funciones fiscal_caea_* solo las ejecuta service_role'
);
select is(
  (select count(*)::int from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'fiscal\_caea\_%'), 6,
  'hay seis funciones fiscal_caea_*'
);
select is(
  (select count(*)::int from unnest(array['fiscal_contingencies', 'arca_caea', 'arca_caea_reports', 'arca_caea_no_movement']) t,
    unnest(array['insert', 'update', 'delete']) op
    where has_table_privilege('authenticated', 'public.' || t, op) or has_table_privilege('anon', 'public.' || t, 'select')),
  0, 'la app no escribe ninguna tabla de CAEA y anon no las lee'
);
set local role anon;
select throws_ok($$select public.start_fiscal_contingency('x')$$, '42501', null, 'anon no activa la contingencia');
select throws_ok($$select public.end_fiscal_contingency()$$, '42501', null, 'anon no la desactiva');
reset role;

-- ---------------------------------------------------------------------------
-- Activación: condiciones y roles
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
set local role authenticated;
select throws_ok($$select public.start_fiscal_contingency('ARCA caída')$$, 'P0001', 'FISCAL_DISABLED', 'ambiente off -> FISCAL_DISABLED');
reset role;
update public.fiscal_settings set environment = 'homologacion', pto_vta = 11;
set local role authenticated;
select throws_ok($$select public.start_fiscal_contingency('ARCA caída')$$, 'P0001', 'CAEA_PTO_VTA_REQUIRED', 'sin punto de venta CAEA no se activa');
reset role;
update public.fiscal_settings set caea_pto_vta = 12;
set local role authenticated;
select throws_ok($$select public.start_fiscal_contingency('ARCA caída')$$, 'P0001', 'CAEA_NOT_AVAILABLE', 'sin código vigente no se activa');
select throws_ok($$select public.start_fiscal_contingency('   ')$$, 'P0001', 'REASON_REQUIRED', 'el motivo es obligatorio');
select throws_ok($$select public.fiscal_caea_emit(gen_random_uuid(), pg_temp.vid('V1'), 6::smallint, gen_random_uuid())$$,
  '42501', null, 'authenticated no ejecuta fiscal_caea_emit');
reset role;

-- ---------------------------------------------------------------------------
-- Guardar el código
-- ---------------------------------------------------------------------------
create function pg_temp.save_current(c text) returns uuid language sql as $$
  select (public.fiscal_caea_save('homologacion', to_char(private.today_ar(), 'YYYYMM')::int,
    (case when extract(day from private.today_ar()) <= 15 then 1 else 2 end)::smallint, c,
    private.today_ar() - 1, private.today_ar() + 5, private.today_ar() + 13)).id
$$;
grant execute on function pg_temp.save_current(text) to service_role;

set local role service_role;
insert into t_d select 'CAEA', pg_temp.save_current('12345678901234');
select is(pg_temp.save_current('12345678901234'), pg_temp.did('CAEA'), 'repetir el mismo código no duplica');
select throws_ok($$select pg_temp.save_current('99999999999999')$$, 'P0001', 'IDEMPOTENCY_CONFLICT', 'otro código para la misma quincena se rechaza');
select throws_ok(
  $$select public.fiscal_caea_save('homologacion', 203001, 1::smallint, '123', date '2030-01-01', date '2030-01-15', date '2030-01-23')$$,
  '23514', null, 'un código que no tiene 14 dígitos se rechaza');
select throws_ok(
  $$select public.fiscal_caea_save('homologacion', 203001, 1::smallint, '12345678901234', date '2030-01-01', date '2030-01-15',
    date '2030-01-23', '{"token": "x"}')$$,
  '23514', null, 'no se guarda una respuesta con token');
reset role;
select throws_ok($$update public.arca_caea set code = '11111111111111'$$, '42501', null, 'el código guardado no se modifica');
select throws_ok($$delete from public.arca_caea$$, '42501', null, 'ni se borra');

-- ---------------------------------------------------------------------------
-- Antes de la contingencia: un comprobante CAE autorizado (V8) y otro sin confirmar (V3)
-- ---------------------------------------------------------------------------
set local role service_role;
insert into t_d select 'CAE8', (public.fiscal_begin(gen_random_uuid(), pg_temp.vid('V8'), 'invoice', 6::smallint, 0, '00000000-0000-4000-8000-0000000000a2')).id;
select public.fiscal_finish(pg_temp.did('CAE8'), 'authorized', '11111111111111', private.today_ar() + 10, '{}', '{}', '[]');
insert into t_d select 'CAE3', (public.fiscal_begin(gen_random_uuid(), pg_temp.vid('V3'), 'invoice', 6::smallint, 0, '00000000-0000-4000-8000-0000000000a2')).id;
select throws_ok(
  $$select public.fiscal_caea_emit(gen_random_uuid(), pg_temp.vid('V1'), 6::smallint, '00000000-0000-4000-8000-0000000000a2')$$,
  'P0001', 'CONTINGENCY_NOT_ACTIVE', 'sin contingencia no se emite con CAEA');
reset role;

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000a2", "role": "authenticated"}', true);
set local role authenticated;
select throws_ok($$select public.start_fiscal_contingency('ARCA caída')$$, 'P0001', 'NOT_AUTHORIZED', 'la empleada no activa la contingencia');
reset role;
select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000a5", "role": "authenticated"}', true);
set local role authenticated;
select throws_ok($$select public.start_fiscal_contingency('ARCA caída')$$, 'P0001', 'NOT_AUTHORIZED', 'un encargado inactivo tampoco');
reset role;
select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
set local role authenticated;
select is((select reason from public.start_fiscal_contingency('  ARCA caída  ')), 'ARCA caída', 'el encargado la activa');
select throws_ok($$select public.start_fiscal_contingency('otra vez')$$, 'P0001', 'CONTINGENCY_ALREADY_ACTIVE', 'no hay dos contingencias abiertas');
reset role;

-- ---------------------------------------------------------------------------
-- Emisión durante la contingencia
-- ---------------------------------------------------------------------------
set local role service_role;
select throws_ok(
  $$select public.fiscal_begin(gen_random_uuid(), pg_temp.vid('V4'), 'invoice', 6::smallint, 0, '00000000-0000-4000-8000-0000000000a2')$$,
  'P0001', 'CONTINGENCY_ACTIVE', 'durante la contingencia no nace un comprobante nuevo con CAE');
select is(
  (select (public.fiscal_begin(gen_random_uuid(), pg_temp.vid('V3'), 'invoice', 6::smallint, 0, '00000000-0000-4000-8000-0000000000a2')).id),
  pg_temp.did('CAE3'), 'el comprobante sin confirmar se puede retomar para conciliarlo');
select results_eq(
  $$select id, authorization_kind, status from public.fiscal_caea_emit(gen_random_uuid(), pg_temp.vid('V3'), 6::smallint,
    '00000000-0000-4000-8000-0000000000a2')$$,
  $$values (pg_temp.did('CAE3'), 'CAE'::text, 'pending'::text)$$,
  'una venta con comprobante sin confirmar no se factura con CAEA');
select throws_ok(
  $$select public.fiscal_begin(gen_random_uuid(), pg_temp.vid('V8'), 'credit_note', 8::smallint, 0,
    '00000000-0000-4000-8000-0000000000a1', 99::smallint, '0', 5::smallint, pg_temp.did('CAE8'))$$,
  'P0001', 'CONTINGENCY_CREDIT_NOTE_NOT_ALLOWED', 'no hay notas de crédito durante la contingencia');

insert into t_d select 'A1', (public.fiscal_caea_emit('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', pg_temp.vid('V1'), 6::smallint,
  '00000000-0000-4000-8000-0000000000a2')).id;
reset role;
select results_eq(
  $$select d.status, d.authorization_kind, d.pto_vta, d.cbte_nro, d.cae, d.cae_expires_on, d.imp_total, d.authorized_at is not null
    from public.fiscal_documents d where d.id = pg_temp.did('A1')$$,
  $$values ('authorized'::text, 'CAEA'::text, 12, 1::bigint, '12345678901234'::text, private.today_ar() + 5, 1210.00::numeric, true)$$,
  'nace autorizado, en el punto de venta 12, número 1, con el código y su vigencia');
select results_eq(
  $$select r.status, r.caea_id, r.sent_at is null from public.arca_caea_reports r where r.document_id = pg_temp.did('A1')$$,
  $$values ('pending'::text, pg_temp.did('CAEA'), true)$$, 'con su informe pendiente');

set local role service_role;
select is(
  (select (public.fiscal_caea_emit('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', pg_temp.vid('V1'), 6::smallint, '00000000-0000-4000-8000-0000000000a2')).id),
  pg_temp.did('A1'), 'repetir con la misma clave devuelve el mismo comprobante');
select is(
  (select (public.fiscal_caea_emit(gen_random_uuid(), pg_temp.vid('V1'), 6::smallint, '00000000-0000-4000-8000-0000000000a2')).id),
  pg_temp.did('A1'), 'otra clave sobre la misma venta tampoco duplica');
select throws_ok(
  $$select public.fiscal_caea_emit('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', pg_temp.vid('V2'), 6::smallint, '00000000-0000-4000-8000-0000000000a2')$$,
  'P0001', 'IDEMPOTENCY_CONFLICT', 'la misma clave en otra venta se rechaza');
insert into t_d select 'A2', (public.fiscal_caea_emit(gen_random_uuid(), pg_temp.vid('V2'), 6::smallint, '00000000-0000-4000-8000-0000000000a2')).id;
insert into t_d select 'AR', (public.fiscal_caea_emit(gen_random_uuid(), pg_temp.vid('R'), 1::smallint,
  '00000000-0000-4000-8000-0000000000a2', 80::smallint, '20000000001', 1::smallint)).id;
reset role;
select is((select cbte_nro from public.fiscal_documents where id = pg_temp.did('A2')), 2::bigint, 'el siguiente toma el número 2');
select results_eq(
  $$select cbte_tipo, cbte_nro, imp_total, imp_neto, imp_iva from public.fiscal_documents where id = pg_temp.did('AR')$$,
  $$values (1::smallint, 1::bigint, 2300.00::numeric, 1987.04::numeric, 312.96::numeric)$$,
  'Factura A: serie propia y el mismo cálculo de importe cobrado que con CAE');
select is((select count(*)::int from public.fiscal_documents where sale_id = pg_temp.vid('V1')), 1, 'una sola factura por venta');

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
set local role authenticated;
select public.void_sale(gen_random_uuid(), pg_temp.vid('V4'), 'Anulación de prueba');
select throws_ok($$select public.void_sale(gen_random_uuid(), pg_temp.vid('V1'), 'Prueba con factura CAEA')$$,
  'P0001', 'FISCAL_DOCUMENT_EXISTS', 'una venta con factura CAEA no se anula sin nota de crédito');
reset role;
set local role service_role;
select throws_ok(
  $$select public.fiscal_caea_emit(gen_random_uuid(), pg_temp.vid('V4'), 6::smallint, '00000000-0000-4000-8000-0000000000a2')$$,
  'P0001', 'SALE_VOIDED', 'una venta anulada no se factura');
select throws_ok(
  $$insert into public.fiscal_documents (sale_id, kind, cbte_tipo, pto_vta, cbte_nro, environment, authorization_kind,
      imp_total, imp_neto, imp_iva, iva_breakdown, idempotency_key, created_by)
    values (pg_temp.vid('V5'), 'invoice', 6, 11, 99, 'homologacion', 'CAEA', 1210, 1000, 210,
      '[{"id": 5, "rate": 21.00, "base": 1000.00, "amount": 210.00}]', gen_random_uuid(), '00000000-0000-4000-8000-0000000000a2')$$,
  'P0001', 'INVALID_FISCAL_DOCUMENT', 'un comprobante CAEA fuera de su punto de venta se rechaza aunque lo escriba service_role');
reset role;

-- ---------------------------------------------------------------------------
-- Lectura por rol
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000a2", "role": "authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.fiscal_contingencies), 1, 'la empleada ve que hay contingencia');
select is((select count(*)::int from public.arca_caea_reports), 3, 'y los informes de sus ventas');
select is((select count(*)::int from public.arca_caea) + (select count(*)::int from public.v_arca_caea_status), 0, 'pero no los códigos');
select throws_ok($$select public.end_fiscal_contingency()$$, 'P0001', 'NOT_AUTHORIZED', 'no desactiva la contingencia');
reset role;
select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000a6", "role": "authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.arca_caea_reports), 0, 'otra empleada no ve informes ajenos');
reset role;
select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000a5", "role": "authenticated"}', true);
set local role authenticated;
select is(
  (select count(*)::int from public.fiscal_contingencies) + (select count(*)::int from public.arca_caea)
  + (select count(*)::int from public.arca_caea_reports), 0, 'un usuario inactivo no lee nada');
reset role;

-- ---------------------------------------------------------------------------
-- Fin de la contingencia
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000a3", "role": "authenticated"}', true);
set local role authenticated;
select is((select ended_by from public.end_fiscal_contingency()), '00000000-0000-4000-8000-0000000000a3'::uuid, 'el dueño la desactiva');
select throws_ok($$select public.end_fiscal_contingency()$$, 'P0001', 'CONTINGENCY_NOT_ACTIVE', 'no se desactiva dos veces');
select is((select count(*)::int from public.arca_caea_reports where status = 'pending'), 3, 'los informes pendientes quedan');
reset role;
select throws_ok($$update public.fiscal_contingencies set reason = 'editado'$$, 'P0001', 'FISCAL_DOCUMENT_IMMUTABLE', 'una contingencia cerrada no se edita');
select throws_ok($$delete from public.fiscal_contingencies$$, '42501', null, 'ni se borra');
select ok((select count(*) from public.audit_log where table_name = 'fiscal_contingencies') >= 2, 'activar y desactivar quedan auditados');

set local role service_role;
select throws_ok(
  $$select public.fiscal_caea_emit(gen_random_uuid(), pg_temp.vid('V5'), 6::smallint, '00000000-0000-4000-8000-0000000000a2')$$,
  'P0001', 'CONTINGENCY_NOT_ACTIVE', 'terminada la contingencia no se emite con CAEA');
select is(
  (select (public.fiscal_caea_emit('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', pg_temp.vid('V1'), 6::smallint, '00000000-0000-4000-8000-0000000000a2')).id),
  pg_temp.did('A1'), 'pero un reintento de algo ya emitido sigue devolviéndolo');
select throws_ok(
  $$select public.fiscal_begin(gen_random_uuid(), pg_temp.vid('V1'), 'credit_note', 8::smallint, 0,
    '00000000-0000-4000-8000-0000000000a1', 99::smallint, '0', 5::smallint, pg_temp.did('A1'))$$,
  'P0001', 'CAEA_REPORT_PENDING', 'sin informar la factura CAEA no hay nota de crédito');

-- ---------------------------------------------------------------------------
-- Informes: orden, rechazo, reintento y sin respuesta
-- ---------------------------------------------------------------------------
select is(public.fiscal_caea_report_claim(pg_temp.rid('A2')), false, 'el número 2 no se informa antes que el 1');
select is(public.fiscal_caea_report_claim(pg_temp.rid('A1')), true, 'se reserva el envío del número 1');
select is(public.fiscal_caea_report_claim(pg_temp.rid('A1')), false, 'una sola vez');
select is((select status from public.fiscal_caea_report_finish(pg_temp.rid('A1'), 'rejected', '{}', '[{"code": 1}]')), 'rejected', 'ARCA rechaza el número 1');
select is(public.fiscal_caea_report_claim(pg_temp.rid('A2')), false, 'con el 1 rechazado, el 2 no se envía');
reset role;

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
set local role authenticated;
select results_eq(
  $$select documents, pending_reports, rejected_documents, no_movement_reported_at is null from public.v_arca_caea_status$$,
  $$values (3, 2, 1, true)$$, 'el encargado ve el estado: 3 comprobantes, 2 pendientes y 1 rechazado');
select public.start_fiscal_contingency('ARCA caída de nuevo');
reset role;
set local role service_role;
select throws_ok(
  $$select public.fiscal_caea_emit(gen_random_uuid(), pg_temp.vid('V5'), 6::smallint, '00000000-0000-4000-8000-0000000000a2')$$,
  'P0001', 'CAEA_SERIES_BLOCKED', 'un rechazo detiene la emisión de esa serie');
select lives_ok(
  $$select public.fiscal_caea_emit(gen_random_uuid(), pg_temp.vid('V6'), 1::smallint, '00000000-0000-4000-8000-0000000000a2',
    80::smallint, '20000000001', 1::smallint)$$, 'la otra serie sigue');

insert into t_d select 'RETRY', (public.fiscal_caea_report_retry(pg_temp.did('A1'))).id;
select is((select (public.fiscal_caea_report_retry(pg_temp.did('A1'))).id), pg_temp.did('RETRY'), 'pedir el reintento dos veces no duplica');
select is(public.fiscal_caea_report_claim(pg_temp.did('RETRY')), true, 'el reintento se envía');
select is((select status from public.fiscal_caea_report_finish(pg_temp.did('RETRY'), 'unknown')), 'unknown', 'sin respuesta queda unknown');
select is(public.fiscal_caea_report_claim(pg_temp.did('RETRY')), false, 'un unknown no se reenvía: se consulta');
select throws_ok($$update public.arca_caea_reports set status = 'pending' where id = pg_temp.did('RETRY')$$,
  'P0001', 'INVALID_FISCAL_TRANSITION', 'unknown no vuelve a pending');
select is((select status from public.fiscal_caea_report_finish(pg_temp.did('RETRY'), 'accepted', '{}')), 'accepted', 'la consulta lo confirma');
select is((select status from public.fiscal_caea_report_finish(pg_temp.did('RETRY'), 'accepted', '{}')), 'accepted', 'repetir el resultado no cambia nada');
select throws_ok($$select public.fiscal_caea_report_finish(pg_temp.did('RETRY'), 'rejected')$$,
  'P0001', 'FISCAL_DOCUMENT_IMMUTABLE', 'un informe aceptado no cambia');
select is(public.fiscal_caea_report_claim(pg_temp.rid('A2')), true, 'ahora sí se envía el 2');
select is((select status from public.fiscal_caea_report_finish(pg_temp.rid('A2'), 'observed', '{}', '[{"code": 2}]')), 'observed', 'aceptado con observaciones');
select lives_ok(
  $$select public.fiscal_caea_emit(gen_random_uuid(), pg_temp.vid('V5'), 6::smallint, '00000000-0000-4000-8000-0000000000a2')$$,
  'resuelto el rechazo, la serie vuelve a emitir');
reset role;
select throws_ok($$delete from public.arca_caea_reports$$, '42501', null, 'los informes no se borran');
select is(
  (select count(*)::int from public.arca_caea_reports where document_id = pg_temp.did('A1')), 2,
  'el rechazo queda guardado junto al reintento aceptado');

-- ---------------------------------------------------------------------------
-- Nota de crédito de una factura CAEA: con CAE, en el punto de venta habitual
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
set local role authenticated;
select public.end_fiscal_contingency();
reset role;
set local role service_role;
select results_eq(
  $$select pto_vta, authorization_kind, status from public.fiscal_begin(gen_random_uuid(), pg_temp.vid('V1'), 'credit_note', 8::smallint, 0,
    '00000000-0000-4000-8000-0000000000a1', 99::smallint, '0', 5::smallint, pg_temp.did('A1'))$$,
  $$values (11, 'CAE'::text, 'pending'::text)$$,
  'informada y aceptada: la nota de crédito sale con CAE en el punto de venta 11');

-- ---------------------------------------------------------------------------
-- Sin movimiento
-- ---------------------------------------------------------------------------
select throws_ok($$select public.fiscal_caea_no_movement_save(pg_temp.did('CAEA'), 13)$$,
  'P0001', 'CAEA_PERIOD_OPEN', 'con la quincena abierta no se informa sin movimiento');
insert into t_d select 'OLD', (public.fiscal_caea_save('homologacion', 202001, 1::smallint, '22222222222222',
  date '2020-01-01', date '2020-01-15', date '2020-01-23')).id;
select is((select pto_vta from public.fiscal_caea_no_movement_save(pg_temp.did('OLD'), 12)), 12, 'quincena terminada y sin comprobantes: se registra');
select is((select pto_vta from public.fiscal_caea_no_movement_save(pg_temp.did('OLD'), 12)), 12, 'repetir no duplica');
insert into t_d select 'OLD2', (public.fiscal_caea_save('homologacion', 202001, 2::smallint, '33333333333333',
  date '2020-01-16', date '2020-01-31', date '2020-02-08')).id;
reset role;
-- Un comprobante ligado a ese código (fila armada a mano: no se puede emitir en una quincena pasada).
insert into public.arca_caea_reports (document_id, caea_id, status, reported_at)
  values (pg_temp.did('A1'), pg_temp.did('OLD2'), 'rejected', now());
set local role service_role;
select throws_ok($$select public.fiscal_caea_no_movement_save(pg_temp.did('OLD2'), 12)$$,
  'P0001', 'CAEA_HAS_DOCUMENTS', 'con comprobantes en ese punto de venta no es sin movimiento');
reset role;
select is((select count(*)::int from public.arca_caea_no_movement), 1, 'quedó un solo registro sin movimiento');
select throws_ok($$delete from public.arca_caea_no_movement$$, '42501', null, 'y no se borra');

select * from finish();
rollback;
