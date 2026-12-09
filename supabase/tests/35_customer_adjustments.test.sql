-- Ajustes de deuda y límite como alerta (contrato v0.20.0, §23.8). Solo datos ficticios.
begin;

create extension if not exists pgtap with schema extensions;

select * from no_plan();

select has_table('public', 'customer_account_adjustments', 'existe customer_account_adjustments');
select ok(not has_table_privilege('authenticated', 'public.customer_account_adjustments', 'INSERT')
  and not has_table_privilege('authenticated', 'public.customer_account_adjustments', 'UPDATE')
  and not has_table_privilege('authenticated', 'public.customer_account_adjustments', 'DELETE'),
  'la app no escribe los ajustes directo');
select ok(has_function_privilege('authenticated', 'public.adjust_customer_balance(uuid, uuid, text, numeric, text)', 'execute')
  and not has_function_privilege('anon', 'public.adjust_customer_balance(uuid, uuid, text, numeric, text)', 'execute'),
  'authenticated ajusta; anon no');
select is(
  (select reloptions::text from pg_class where oid = 'public.v_customer_account_movements'::regclass), '{security_invoker=true}',
  'la vista de movimientos sigue con security_invoker'
);

insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-0000000000f1', 'encargado.ajustes@zahuy.test'),
  ('00000000-0000-4000-8000-0000000000f2', 'empleada.ajustes@zahuy.test');
update public.profiles set role = 'manager' where id = '00000000-0000-4000-8000-0000000000f1';

insert into public.categories (id, name) values ('00000000-0000-4000-8000-00000000f0c1', 'Categoría ajustes');
insert into public.brands (id, name) values ('00000000-0000-4000-8000-00000000f0b1', 'Marca ajustes');

create temporary table t_ids (code text primary key, id uuid) on commit drop;
grant all on t_ids to authenticated;
create function pg_temp.id(c text) returns uuid language sql as $$ select id from t_ids where code = c $$;
create function pg_temp.mid(c text) returns uuid language sql as $$ select id from public.payment_methods where code = c $$;
create function pg_temp.balance(c text) returns numeric language sql as
  $$ select balance from public.v_customer_balances where customer_id = pg_temp.id(c) $$;
grant execute on function pg_temp.id(text), pg_temp.mid(text), pg_temp.balance(text) to authenticated;

-- El encargado da de alta el cliente y el producto y abre la caja; todo lo demás lo hace una EMPLEADA.
select set_config('request.jwt.claims',
  json_build_object('sub', '00000000-0000-4000-8000-0000000000f1', 'role', 'authenticated')::text, true);
set local role authenticated;
insert into public.customers (name, credit_limit) values ('Cliente Ajustes', 3000);
insert into t_ids select 'C', id from public.customers where name = 'Cliente Ajustes';
insert into t_ids select 'P', (public.create_product(gen_random_uuid(), 'Producto ajustes', '00000000-0000-4000-8000-00000000f0c1',
  '00000000-0000-4000-8000-00000000f0b1', 'unit', 100, 1000, 21, p_initial_quantity => 10, p_expires_on => private.today_ar() + 90)).id;
insert into t_ids select 'S', (public.open_cash_session(gen_random_uuid(), (select id from public.cash_registers where name = 'Caja 1'), 0)).id;
reset role;

select set_config('request.jwt.claims',
  json_build_object('sub', '00000000-0000-4000-8000-0000000000f2', 'role', 'authenticated')::text, true);
set local role authenticated;

-- Sumar: deuda anterior de la libreta.
insert into t_ids values ('K1', gen_random_uuid());
select lives_ok($$select public.adjust_customer_balance(pg_temp.id('K1'), pg_temp.id('C'), 'increase', 2500, '  Deuda de la libreta  ')$$,
  'la empleada suma una deuda anterior');
select is(pg_temp.balance('C'), 2500.00::numeric, 'deuda: 2.500');
select is((select reason from public.customer_account_adjustments where idempotency_key = pg_temp.id('K1')), 'Deuda de la libreta',
  'el motivo queda sin espacios de más');
select is((select created_by from public.customer_account_adjustments where idempotency_key = pg_temp.id('K1')),
  '00000000-0000-4000-8000-0000000000f2'::uuid, 'queda quién lo hizo');
select lives_ok($$select public.adjust_customer_balance(pg_temp.id('K1'), pg_temp.id('C'), 'increase', 2500, 'Deuda de la libreta')$$,
  'el reintento con la misma clave no falla');
select is(pg_temp.balance('C'), 2500.00::numeric, 'ni suma dos veces');
select throws_ok($$select public.adjust_customer_balance(pg_temp.id('K1'), pg_temp.id('C'), 'increase', 100, 'Otro')$$,
  'P0001', 'IDEMPOTENCY_CONFLICT', 'la misma clave con otro monto es un conflicto');

-- Validaciones.
select throws_ok($$select public.adjust_customer_balance(gen_random_uuid(), pg_temp.id('C'), 'increase', 0, 'x')$$,
  'P0001', 'INVALID_AMOUNT', 'monto cero');
select throws_ok($$select public.adjust_customer_balance(gen_random_uuid(), pg_temp.id('C'), 'increase', -5, 'x')$$,
  'P0001', 'INVALID_AMOUNT', 'monto negativo');
select throws_ok($$select public.adjust_customer_balance(gen_random_uuid(), pg_temp.id('C'), 'increase', 10.555, 'x')$$,
  'P0001', 'INVALID_AMOUNT', 'más de 2 decimales');
select throws_ok($$select public.adjust_customer_balance(gen_random_uuid(), pg_temp.id('C'), 'increase', 10, '   ')$$,
  'P0001', 'REASON_REQUIRED', 'sin motivo');
select throws_ok($$select public.adjust_customer_balance(gen_random_uuid(), pg_temp.id('C'), 'other', 10, 'x')$$,
  'P0001', 'INVALID_ADJUSTMENT', 'sentido inválido');
select throws_ok($$select public.adjust_customer_balance(gen_random_uuid(), gen_random_uuid(), 'increase', 10, 'x')$$,
  'P0001', 'CUSTOMER_NOT_FOUND', 'cliente inexistente');

-- Restar: corrección sin plata, nunca más que la deuda.
select throws_ok($$select public.adjust_customer_balance(gen_random_uuid(), pg_temp.id('C'), 'decrease', 2500.01, 'Descuento')$$,
  'P0001', 'ADJUSTMENT_EXCEEDS_BALANCE', 'no se resta más que la deuda');
select lives_ok($$select public.adjust_customer_balance(gen_random_uuid(), pg_temp.id('C'), 'decrease', 500, 'Descuento acordado')$$,
  'se resta una corrección');
select is(pg_temp.balance('C'), 2000.00::numeric, 'deuda: 2.000');

-- Movimientos.
select is((select count(*)::int from public.v_customer_account_movements where customer_id = pg_temp.id('C')), 2, 'dos movimientos');
select is((select reference from public.v_customer_account_movements
  where customer_id = pg_temp.id('C') and kind = 'adjustment_decrease'), 'Descuento acordado', 'el motivo se ve en el movimiento');
select is((select count(*)::int from public.v_customer_account_movements
  where customer_id = pg_temp.id('C') and kind = 'adjustment_increase'), 1, 'la suma figura como adjustment_increase');

-- Un pago no puede superar la deuda con ajustes incluidos.
select throws_ok($$select public.register_customer_payment(gen_random_uuid(), pg_temp.id('S'), pg_temp.id('C'), pg_temp.mid('cash'), 2000.01)$$,
  'P0001', 'PAYMENT_EXCEEDS_BALANCE', 'el pago se compara con la deuda que incluye los ajustes');
select lives_ok($$select public.register_customer_payment(gen_random_uuid(), pg_temp.id('S'), pg_temp.id('C'), pg_temp.mid('cash'), 1000)$$,
  'paga una parte');
select is(pg_temp.balance('C'), 1000.00::numeric, 'deuda: 1.000');

-- El límite avisa, no frena: 1.000 + 2.420 = 3.420 > 3.000.
insert into t_ids select 'V', (public.register_account_sale(gen_random_uuid(), pg_temp.id('S'), pg_temp.id('C'),
  jsonb_build_array(jsonb_build_object('product_id', pg_temp.id('P'), 'quantity', 2)),
  jsonb_build_array(jsonb_build_object('payment_method_id', pg_temp.mid('account'), 'amount', 2420)))).id;
set constraints all immediate;
set constraints all deferred;
select is((select over_limit from public.customer_account_charges where sale_id = pg_temp.id('V')), true,
  'la empleada fía por encima del límite y queda marcado');
select is(pg_temp.balance('C'), 3420.00::numeric, 'deuda: 3.420');
reset role;

-- Límite 0 = sin límite: nunca marca.
update public.customers set credit_limit = 0 where id = pg_temp.id('C');
set local role authenticated;
insert into t_ids select 'V0', (public.register_account_sale(gen_random_uuid(), pg_temp.id('S'), pg_temp.id('C'),
  jsonb_build_array(jsonb_build_object('product_id', pg_temp.id('P'), 'quantity', 1)),
  jsonb_build_array(jsonb_build_object('payment_method_id', pg_temp.mid('account'), 'amount', 1210)))).id;
set constraints all immediate;
set constraints all deferred;
select is((select over_limit from public.customer_account_charges where sale_id = pg_temp.id('V0')), false, 'sin límite no marca');
reset role;

-- El bloqueo manual sigue frenando.
update public.customers set is_blocked = true, blocked_reason = 'Prueba' where id = pg_temp.id('C');
set local role authenticated;
select throws_ok($$select public.register_account_sale(gen_random_uuid(), pg_temp.id('S'), pg_temp.id('C'),
  jsonb_build_array(jsonb_build_object('product_id', pg_temp.id('P'), 'quantity', 1)),
  jsonb_build_array(jsonb_build_object('payment_method_id', pg_temp.mid('account'), 'amount', 1210)))$$,
  'P0001', 'ACCOUNT_BLOCKED', 'un cliente bloqueado no compra fiado');
reset role;

-- Inmutable.
select throws_ok($$update public.customer_account_adjustments set amount = 1 where customer_id = pg_temp.id('C')$$,
  '42501', null, 'los ajustes no se modifican');
select throws_ok($$delete from public.customer_account_adjustments where customer_id = pg_temp.id('C')$$,
  '42501', null, 'ni se borran');

select * from finish();
rollback;
