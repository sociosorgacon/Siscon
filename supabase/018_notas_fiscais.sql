-- Siscon — Notas Fiscais (NFS-e da Orgacon) (rodar depois do 017). Seguro rodar de novo.
-- O Siscon guarda as notas a emitir; quem EMITE é o emissor NFS-e do computador do escritório (certificado A1 fica só lá):
--   rascunho → (botão "Finalizar e emitir") a_emitir → emitindo → emitida (número e chave) ou erro (mensagem).
-- A tabela é lida e atualizada pelo emissor com um usuário do Supabase (mesma regra de acesso: só logado).

alter table clientes add column if not exists cep text;   -- CEP do tomador (a NFS-e usa; CPF não precisa)

create table if not exists notas_fiscais (
  id            uuid primary key default gen_random_uuid(),
  cliente_id    uuid references clientes(id) on delete set null,
  cliente_nome  text not null,
  cnpj          text not null,                 -- CNPJ/CPF do tomador, só números (cópia do cadastro na hora de emitir)
  cep           text,
  data          date not null,                 -- data de competência da NFS-e (é por ela que a tela filtra o mês)
  valor         numeric(12,2) not null check (valor > 0),
  ref           text,                          -- referência do honorário (ex.: 10/2026, "9 e 10")
  status        text not null default 'rascunho'
                check (status in ('rascunho', 'a_emitir', 'emitindo', 'emitida', 'erro', 'cancelada')),
  p_trib_sn     numeric(5,2),                  -- % de tributos do Simples informado ao finalizar
  enviado_em    timestamptz,                   -- quando clicou em "Finalizar e emitir"
  enviado_por   text,
  numero_nfse   text,
  chave_acesso  text,
  emitida_em    timestamptz,
  erro          text,
  observacoes   text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists notas_fiscais_data on notas_fiscais (data);
create index if not exists notas_fiscais_status on notas_fiscais (status);
alter table notas_fiscais enable row level security;
drop policy if exists "logados" on notas_fiscais;
create policy "logados" on notas_fiscais for all to authenticated using (true) with check (true);

-- Nota emitida não muda de valor/data/tomador nem pode ser apagada (cancelamento é feito na Receita e marcado como cancelada)
create or replace function notas_fiscais_trava() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    if old.status in ('emitida', 'emitindo') then raise exception 'Nota já emitida (ou em emissão) não pode ser excluída.'; end if;
    return old;
  end if;
  if old.status = 'emitida' and (new.valor, new.data, new.cnpj) is distinct from (old.valor, old.data, old.cnpj) then
    raise exception 'Nota já emitida: valor, data e tomador não podem ser alterados.';
  end if;
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists notas_fiscais_trava on notas_fiscais;
create trigger notas_fiscais_trava before update or delete on notas_fiscais for each row execute function notas_fiscais_trava();

-- Restaurar backup passa a incluir as notas fiscais
create or replace function restaurar_backup(p_backup jsonb, p_tabelas text[]) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  -- ordem para apagar (filhas antes das mães) e para gravar (mães antes das filhas)
  ordem_apagar text[] := array['recibo_itens', 'asaas_eventos', 'recibos', 'certificados_cobrados', 'notas_fiscais', 'despesas_fixas', 'despesas',
                               'honorarios', 'clientes', 'asaas_cobrancas', 'salarios_minimos', 'configuracoes'];
  ordem_gravar text[] := array['configuracoes', 'salarios_minimos', 'clientes', 'honorarios', 'despesas', 'despesas_fixas',
                               'recibos', 'recibo_itens', 'asaas_eventos', 'asaas_cobrancas', 'certificados_cobrados', 'notas_fiscais'];
  obrigatorias text[] := array['configuracoes', 'clientes', 'honorarios', 'despesas', 'recibos', 'recibo_itens'];
  t text; colunas text; n int; ultimo bigint; chamado boolean; maior bigint; resultado jsonb := '{}';
begin
  if auth.uid() is null then raise exception 'Restauração permitida só para usuário logado.'; end if;
  if p_tabelas is null or cardinality(p_tabelas) = 0 then raise exception 'Nenhuma tabela para restaurar.'; end if;
  foreach t in array p_tabelas loop
    if not (t = any(ordem_gravar)) then raise exception 'Tabela desconhecida no backup: %', t; end if;
    if jsonb_typeof(p_backup -> t) is distinct from 'array' then raise exception 'O backup não tem a tabela %.', t; end if;
  end loop;
  foreach t in array obrigatorias loop
    if not (t = any(p_tabelas)) then raise exception 'Backup incompleto: falta a tabela % (restauração recusada).', t; end if;
  end loop;
  if jsonb_array_length(p_backup -> 'clientes') = 0 then raise exception 'Backup sem clientes: restauração recusada.'; end if;

  select last_value, is_called into ultimo, chamado from recibo_numero_seq;

  foreach t in array ordem_apagar loop
    if t = any(p_tabelas) then execute format('delete from %I', t); end if;
  end loop;

  foreach t in array ordem_gravar loop
    continue when not (t = any(p_tabelas));
    -- só as colunas da tabela que aparecem no backup (as outras ficam com o padrão)
    select string_agg(quote_ident(c.column_name), ', ' order by c.ordinal_position) into colunas
    from information_schema.columns c
    where c.table_schema = 'public' and c.table_name = t and c.is_generated = 'NEVER'
      and c.column_name in (select distinct k from jsonb_array_elements(p_backup -> t) e, jsonb_object_keys(e) k);
    n := 0;
    if colunas is not null and jsonb_array_length(p_backup -> t) > 0 then
      execute format('insert into %I (%s) select %s from jsonb_populate_recordset(null::%I, $1)', t, colunas, colunas, t)
        using p_backup -> t;
      get diagnostics n = row_count;
    end if;
    resultado := resultado || jsonb_build_object(t, n);
  end loop;

  -- próximo recibo = maior número já usado + 1 (nunca reaproveita número de recibo já entregue)
  maior := greatest(case when chamado then ultimo else 0 end, coalesce((select max(numero) from recibos), 0));
  if maior > 0 then perform setval('recibo_numero_seq', maior, true); else perform setval('recibo_numero_seq', 1, false); end if;
  return resultado;
end $$;

revoke execute on function restaurar_backup(jsonb, text[]) from public, anon;
grant execute on function restaurar_backup(jsonb, text[]) to authenticated;

select 'restaurar_backup instalada' as ok;

select count(*) as notas_fiscais from notas_fiscais;
