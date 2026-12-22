-- v39 "Salvar este local" — NÃO APLICADO. Aplicar só com o "sim" do Joabe.
-- Só acrescenta: motorista insere e lê os próprios; escritório lê tudo; ninguém altera nem apaga.
create table if not exists public.entregas_locais_salvos (
  id            bigint generated always as identity primary key,
  client_id     text not null unique,                 -- id gerado no celular; repetir o envio não duplica
  data          date not null,                         -- dia da pauta
  parada        text not null,                         -- id da parada (stops[].id)
  codigo_cliente text,                                 -- stops[].cod
  pedidos       text[] not null default '{}',          -- stops[].pedidos[].num
  lat           double precision not null check (lat between -90 and 90),
  lon           double precision not null check (lon between -180 and 180),
  precisao_m    integer not null check (precisao_m >= 0),
  capturado_em  timestamptz not null,                  -- hora do GPS no celular
  motorista_id  uuid not null default auth.uid() references auth.users(id),
  criado_em     timestamptz not null default now()     -- hora que o banco confirmou
);
create index if not exists entregas_locais_salvos_cliente_idx on public.entregas_locais_salvos (codigo_cliente, criado_em desc);

alter table public.entregas_locais_salvos enable row level security;
revoke all on public.entregas_locais_salvos from anon, authenticated;
-- insert só nas colunas do app: motorista_id e criado_em ficam sempre no padrão do banco (auth.uid() / now())
grant select on public.entregas_locais_salvos to authenticated;
grant insert (client_id, data, parada, codigo_cliente, pedidos, lat, lon, precisao_m, capturado_em) on public.entregas_locais_salvos to authenticated;

-- motorista só grava parada que está na lista DELE daquele dia, com o mesmo código de cliente
drop policy if exists "motorista salva local da propria parada" on public.entregas_locais_salvos;
create policy "motorista salva local da propria parada" on public.entregas_locais_salvos
  for insert to authenticated
  with check (
    motorista_id = (select auth.uid())
    and exists (
      select 1 from public.listas l, jsonb_array_elements(l.conteudo -> 'stops') st
      where l.motorista_id = (select auth.uid())
        and l.data = entregas_locais_salvos.data
        and st ->> 'id' = entregas_locais_salvos.parada
        and coalesce(st ->> 'cod', '') = coalesce(entregas_locais_salvos.codigo_cliente, '')
    )
  );
drop policy if exists "motorista le os proprios locais" on public.entregas_locais_salvos;
create policy "motorista le os proprios locais" on public.entregas_locais_salvos
  for select to authenticated using (motorista_id = (select auth.uid()));
drop policy if exists "escritorio le locais salvos" on public.entregas_locais_salvos;
create policy "escritorio le locais salvos" on public.entregas_locais_salvos
  for select to authenticated using ((select public.eh_escritorio()));

-- Leitura da Agenda (sem login: chave pública + senha, no padrão das agenda_*). Só o que a Manuela precisa; sem motorista.
-- cliente_generico: código vazio ou ^0*1$ (1, 01, 0001), mesma regra da Agenda: NÃO sugerir em outra entrega.
create or replace function public.agenda_locais_sugeridos(p_senha text, p_desde date)
returns table(id bigint, codigo_cliente text, pedidos text[], data_origem date, lat double precision, lon double precision,
              precisao_m integer, precisao_boa boolean, cliente_generico boolean)
language plpgsql
security definer
set search_path to ''
as $function$
begin
  perform privado.agenda_checar(p_senha);
  return query
    select s.id, s.codigo_cliente, s.pedidos, s.data, s.lat, s.lon, s.precisao_m,
           s.precisao_m <= 50,
           coalesce(btrim(s.codigo_cliente), '') ~ '^(0*1)?$'
    from public.entregas_locais_salvos s
    where s.data >= coalesce(p_desde, current_date - 365)
    order by s.criado_em desc, s.id desc
    limit 5000;
end $function$;
revoke all on function public.agenda_locais_sugeridos(text, date) from public, authenticated;
grant execute on function public.agenda_locais_sugeridos(text, date) to anon, service_role;
