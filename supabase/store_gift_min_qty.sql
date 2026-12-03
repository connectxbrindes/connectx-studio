-- Loja virtual: o brinde da campanha (linha coberta pelo código do cartão)
-- não tem pedido mínimo. Os demais itens seguem com o pedido mínimo da loja.
-- Aplica como patch na definição atual de place_store_order.
do $patch$
declare d text;
begin
  select pg_get_functiondef('public.place_store_order(jsonb,text,jsonb,text,jsonb)'::regprocedure) into d;
  if position('BRINDE_SEM_MINIMO' in d) > 0 then return; end if;
  d := replace(d,
    E'    if v_qty < coalesce(nullif(v_product.store_min_qty, 0), nullif(v_product.min_order_qty, 0), 1) then\n',
    E'    -- BRINDE_SEM_MINIMO: a linha coberta pelo código do cartão não tem pedido mínimo.\n'
    || E'    if (v_gift_idx is null or r.i <> v_gift_idx)\n'
    || E'       and v_qty < coalesce(nullif(v_product.store_min_qty, 0), nullif(v_product.min_order_qty, 0), 1) then\n');
  if position('BRINDE_SEM_MINIMO' in d) = 0 then raise exception 'patch place_store_order falhou'; end if;
  execute d;
end
$patch$;
