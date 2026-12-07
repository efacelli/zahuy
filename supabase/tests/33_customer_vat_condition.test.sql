-- Condición frente al IVA del cliente (contrato v0.18.0, §23.6). Solo datos ficticios.
begin;

create extension if not exists pgtap with schema extensions;

select * from no_plan();

select has_column('public', 'customers', 'vat_condition_id', 'customers tiene vat_condition_id');
select col_is_null('public', 'customers', 'vat_condition_id', 'vat_condition_id es nula (clientes existentes sin cargar)');
select col_type_is('public', 'customers', 'vat_condition_id', 'smallint', 'vat_condition_id es smallint');
select has_column('public', 'v_customer_balances', 'vat_condition_id', 'v_customer_balances expone vat_condition_id');
select is(
  (select attname::text from pg_attribute where attrelid = 'public.v_customer_balances'::regclass and attnum > 0 and not attisdropped
   order by attnum desc limit 1),
  'vat_condition_id', 'la columna nueva va al final de la vista'
);
select is(
  (select reloptions::text from pg_class where oid = 'public.v_customer_balances'::regclass), '{security_invoker=true}',
  'la vista sigue con security_invoker'
);
select ok(has_column_privilege('authenticated', 'public.customers', 'vat_condition_id', 'UPDATE'), 'la app puede editarla (con RLS)');
select ok(not has_table_privilege('anon', 'public.v_customer_balances', 'SELECT'), 'anon no lee la vista');

insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-0000000000d1', 'encargado.iva@zahuy.test'),
  ('00000000-0000-4000-8000-0000000000d2', 'empleada.iva@zahuy.test');
update public.profiles set role = 'manager' where id = '00000000-0000-4000-8000-0000000000d1';

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
set local role authenticated;

-- Un cliente cargado sin condición (como los existentes) sigue disponible y sale nulo.
insert into public.customers (name, document_number, address)
values ('Cliente Sin Condición', '20000000001', 'Calle Falsa 123');
select is((select vat_condition_id from public.v_customer_balances where document_number = '20000000001'), null,
  'cliente sin condición -> nula');

select lives_ok(
  $$insert into public.customers (name, document_number, vat_condition_id)
    values ('Comercio Ficticio SA', '30000000007', 1)$$,
  'el encargado da de alta un cliente responsable inscripto'
);
select lives_ok(
  $$update public.customers set vat_condition_id = 6 where document_number = '20000000001'$$,
  'el encargado le carga la condición a un cliente existente'
);
select is((select vat_condition_id from public.v_customer_balances where document_number = '20000000001'), 6::smallint,
  'la vista devuelve la condición cargada');
select throws_ok(
  $$update public.customers set vat_condition_id = 2 where document_number = '20000000001'$$,
  '23514', null, 'condición inexistente -> rechazada'
);
reset role;

select set_config('request.jwt.claims', '{"sub": "00000000-0000-4000-8000-0000000000d2", "role": "authenticated"}', true);
set local role authenticated;
select is((select vat_condition_id from public.v_customer_balances where document_number = '30000000007'), 1::smallint,
  'la empleada la ve (para facturar)');
update public.customers set vat_condition_id = 4 where document_number = '30000000007';
reset role;
select is((select vat_condition_id from public.customers where document_number = '30000000007'), 1::smallint,
  'la empleada no la cambia (RLS)');
select ok(
  exists (select 1 from public.audit_log where table_name = 'customers'
          and record_id = (select id from public.customers where document_number = '20000000001') and action = 'update'),
  'el cambio de condición queda en la auditoría'
);

select * from finish();
rollback;
