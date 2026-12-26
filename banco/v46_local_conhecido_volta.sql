-- Undo of v46_local_conhecido.sql. Needed only before going back to an Agenda that reads an unknown type as "not delivered" (v125 or older); volta_avisos_26_12 reads the new types.
-- The two table checks stay wider on purpose: old rows may use the new types, and phones on app v46 must not get stuck.
begin;
set local lock_timeout = '5s';

create or replace function entregas_private.copy_delivery_mark()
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

alter policy "drivers read listed delivery marks" on public.marcacoes_equipe
using (
  exists (
    select 1 from public.listas as l
    where l.motorista_id = (select auth.uid())
      and l.data = marcacoes_equipe.data
      and l.conteudo -> 'stops' @> jsonb_build_array(jsonb_build_object('id', to_jsonb(marcacoes_equipe.parada)))
  )
);

create or replace function public.agenda_eventos(p_senha text, p_desde date)
returns table(id bigint, motorista_id uuid, tipo text, dados jsonb, criado_no_celular timestamptz, recebido_em timestamptz)
language plpgsql
security definer
set search_path to ''
as $function$
begin
  perform privado.agenda_checar(p_senha);
  return query
    select t.id, t.motorista_id, t.tipo, t.dados, t.criado_no_celular, t.recebido_em
    from (select e.id, e.motorista_id, e.tipo, e.dados, e.criado_no_celular, e.recebido_em
          from public.eventos e
          where e.data >= greatest(p_desde, current_date - 31)
            and e.tipo in ('entregue', 'entrega_desfeita', 'nao_entregue', 'falha_desfeita')
          order by e.id desc limit 5000) t
    order by t.id;
end $function$;

commit;
