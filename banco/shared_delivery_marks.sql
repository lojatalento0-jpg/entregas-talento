-- Publish only delivery status fields. Keep eventos RLS unchanged.
create table public.marcacoes_equipe (
  evento_id bigint primary key references public.eventos(id),
  data date not null,
  parada text not null,
  tipo text not null check (tipo in ('entregue', 'entrega_desfeita', 'nao_entregue', 'falha_desfeita')),
  motivo text,
  nova_data text,
  motorista_id uuid not null
);

create index marcacoes_equipe_data_evento_idx on public.marcacoes_equipe (data, evento_id);
alter table public.marcacoes_equipe enable row level security;
revoke all on public.marcacoes_equipe from public, anon, authenticated;
grant select on public.marcacoes_equipe to authenticated;

create policy "drivers read listed delivery marks"
on public.marcacoes_equipe
for select to authenticated
using (
  exists (
    select 1 from public.listas as l
    where l.motorista_id = (select auth.uid())
      and l.data = marcacoes_equipe.data
      and l.conteudo -> 'stops' @> jsonb_build_array(jsonb_build_object('id', to_jsonb(marcacoes_equipe.parada)))
  )
);

create schema entregas_private;
revoke all on schema entregas_private from public, anon, authenticated;

create function entregas_private.copy_delivery_mark()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.tipo in ('entregue', 'entrega_desfeita', 'nao_entregue', 'falha_desfeita')
     and jsonb_typeof(new.dados -> 'parada') = 'string'
     and length(new.dados ->> 'parada') between 1 and 200 then
    insert into public.marcacoes_equipe (evento_id, data, parada, tipo, motivo, nova_data, motorista_id)
    values (
      new.id, new.data, new.dados ->> 'parada', new.tipo,
      case when new.dados ->> 'motivo' in (
        'Cliente não estava', 'Endereço não encontrado', 'Cliente pediu para outro dia',
        'Entrega não é para hoje (data errada)', 'Material errado ou faltando',
        'Sem acesso para o caminhão'
      ) then new.dados ->> 'motivo' else null end,
      case when new.dados ->> 'nova_data' ~ '^\d{4}-\d{2}-\d{2}$'
        then new.dados ->> 'nova_data' else null end,
      new.motorista_id
    );
  end if;
  return new;
end;
$$;

revoke all on function entregas_private.copy_delivery_mark() from public, anon, authenticated;
create trigger copy_delivery_mark_after_insert
after insert on public.eventos
for each row execute function entregas_private.copy_delivery_mark();

insert into public.marcacoes_equipe (evento_id, data, parada, tipo, motivo, nova_data, motorista_id)
select e.id, e.data, e.dados ->> 'parada', e.tipo,
  case when e.dados ->> 'motivo' in (
    'Cliente não estava', 'Endereço não encontrado', 'Cliente pediu para outro dia',
    'Entrega não é para hoje (data errada)', 'Material errado ou faltando',
    'Sem acesso para o caminhão'
  ) then e.dados ->> 'motivo' else null end,
  case when e.dados ->> 'nova_data' ~ '^\d{4}-\d{2}-\d{2}$'
    then e.dados ->> 'nova_data' else null end,
  e.motorista_id
from public.eventos as e
where e.tipo in ('entregue', 'entrega_desfeita', 'nao_entregue', 'falha_desfeita')
  and jsonb_typeof(e.dados -> 'parada') = 'string'
  and length(e.dados ->> 'parada') between 1 and 200;

