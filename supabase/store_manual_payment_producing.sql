-- Loja virtual: enquanto não há pagamento online, o pedido com valor a pagar
-- (checkout "manual" — a equipe combina o pagamento pelo celular) entra
-- direto em produção, igual ao brinde gratuito. Quando o Mercado Pago estiver
-- ativo, o checkout não fica "manual" e o pedido segue pendente até o pagamento.
create or replace function public.store_checkout_manual_to_producing()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status = 'manual' and old.status is distinct from 'manual' then
    update orders
       set status = 'producing', status_changed_at = now()
     where checkout_id = new.id and status = 'pending';
  end if;
  return new;
end;
$$;

drop trigger if exists store_checkout_manual_to_producing on store_checkouts;
create trigger store_checkout_manual_to_producing
  after update of status on store_checkouts
  for each row execute function public.store_checkout_manual_to_producing();
