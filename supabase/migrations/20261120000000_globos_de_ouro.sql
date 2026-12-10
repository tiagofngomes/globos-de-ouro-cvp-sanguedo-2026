-- =============================================================================
--  Globos de Ouro CVP Sanguedo 2026 — esquema da base de dados (Supabase)
-- =============================================================================
--  Princípios:
--   * Todas as regras (datas, fases, voto único, validação) vivem aqui, no
--     servidor. O relógio do telemóvel nunca é usado para decidir nada.
--   * ANONIMATO: a tabela que regista QUEM votou (vote_participation) não tem
--     qualquer ligação à tabela que regista OS VOTOS (vote_tallies). Os votos
--     são guardados apenas como contagens agregadas por candidato — não existe
--     nenhum "boletim" individual que possa ser associado a uma pessoa, nem
--     carimbos temporais que permitam correlações.
--   * O cliente (anon) não tem acesso direto a nenhuma tabela: apenas a
--     funções RPC específicas, com validação e limitação de tentativas.
--   * Administradores: utilizadores do Supabase Auth registados em `admins`.
-- =============================================================================

create extension if not exists pgcrypto with schema extensions;
create extension if not exists unaccent with schema extensions;

-- -----------------------------------------------------------------------------
-- Utilitários
-- -----------------------------------------------------------------------------

-- Normalização de nomes (sem acentos, minúsculas, espaços simples).
create or replace function public.normalize_name(p text)
returns text
language sql
immutable
parallel safe
set search_path = public, extensions
as $$
  select regexp_replace(lower(extensions.unaccent('extensions.unaccent'::regdictionary, coalesce(p, ''))), '\s+', ' ', 'g')
$$;

-- Normalização de números de membro (sem espaços, maiúsculas).
create or replace function public.normalize_member_number(p text)
returns text
language sql
immutable
parallel safe
as $$
  select upper(regexp_replace(coalesce(p, ''), '\s+', '', 'g'))
$$;

create or replace function public.sha256_hex(p text)
returns text
language sql
immutable
set search_path = public, extensions
as $$
  select encode(extensions.digest(coalesce(p, ''), 'sha256'), 'hex')
$$;

-- IP do pedido (fornecido pelo PostgREST/Supabase nos cabeçalhos).
create or replace function public.request_ip()
returns text
language sql
stable
as $$
  select coalesce(
    nullif(trim(split_part(coalesce(current_setting('request.headers', true)::json ->> 'x-forwarded-for', ''), ',', 1)), ''),
    nullif(current_setting('request.headers', true)::json ->> 'cf-connecting-ip', ''),
    'desconhecido'
  )
$$;

-- -----------------------------------------------------------------------------
-- Tabelas
-- -----------------------------------------------------------------------------

create table if not exists public.admins (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);

-- SuperAdmin: a conta da pessoa de fora, que resolve conflitos de vencedores
-- (empates no 1º lugar e pessoas a ganhar mais do que uma categoria) sem que os
-- administradores vejam os resultados da 2ª fase antes da gala.
create table if not exists public.superadmins (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);

-- Registo das decisões do Super Admin (auditoria). Não aparece no site: nenhuma página nem
-- conta o consegue ler (sem permissões nem políticas). Só se consulta diretamente na base de dados.
create table if not exists public.winner_audit (
  id         bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  situacoes  text[] not null default '{}',
  escolha    text not null
);
alter table public.winner_audit add column if not exists classificacao jsonb;

-- Configuração do evento (linha única).
create table if not exists public.event_settings (
  id                     boolean primary key default true check (id),
  phase1_opens_at        timestamptz not null default (timestamp '2026-11-20 00:00:00' at time zone 'Europe/Lisbon'),
  phase1_closes_at       timestamptz not null default (timestamp '2026-12-10 23:59:59' at time zone 'Europe/Lisbon'),
  phase2_opens_at        timestamptz not null default (timestamp '2026-12-11 00:00:00' at time zone 'Europe/Lisbon'),
  phase2_closes_at       timestamptz,               -- definida posteriormente pelo administrador
  gala_at                timestamptz,               -- data da gala (opcional, para contagem decrescente)
  voting_paused          boolean not null default false,
  finalists_per_category integer not null default 5 check (finalists_per_category between 2 and 8),
  finalists_confirmed    boolean not null default false,
  finalists_confirmed_at timestamptz,
  results_published      boolean not null default false,
  updated_at             timestamptz not null default now()
);
insert into public.event_settings (id) values (true) on conflict (id) do nothing;

-- Finalistas por categoria (recomendação para a pré-seleção): entre 2 e 8.
alter table public.event_settings drop constraint if exists event_settings_finalists_per_category_check;
alter table public.event_settings add constraint event_settings_finalists_per_category_check
  check (finalists_per_category between 2 and 8);

-- As fases nunca se sobrepõem, venha a alteração de onde vier:
-- abertura da 1ª < fecho da 1ª <= abertura da 2ª < fecho da 2ª (se definido).
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'event_settings_dates_order') then
    alter table public.event_settings add constraint event_settings_dates_order check (
      phase1_opens_at < phase1_closes_at
      and phase1_closes_at <= phase2_opens_at
      and (phase2_closes_at is null or phase2_closes_at > phase2_opens_at)
    );
  end if;
end
$$;

-- Os resultados só podem ser publicados a partir do dia da gala (hora de Lisboa),
-- para ninguém os publicar por engano mais cedo. Ocultar é sempre possível.
create or replace function public.guard_results_publication()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- depois de publicados, só o Super Admin pode voltar a ocultar os resultados
  if coalesce(old.results_published, false) and not new.results_published
     and auth.uid() is not null and not public.is_superadmin() then
    raise exception 'Só o Super Admin tem permissão para ocultar os resultados.' using errcode = 'P0001';
  end if;
  if new.results_published and not coalesce(old.results_published, false) then
    if new.gala_at is null
       or (now() at time zone 'Europe/Lisbon')::date < (new.gala_at at time zone 'Europe/Lisbon')::date then
      raise exception 'Os resultados só podem ser publicados a partir do dia da gala.' using errcode = 'P0001';
    end if;
    -- empates no 1º lugar ou alguém a ganhar mais do que uma categoria: a pessoa de fora resolve primeiro
    if public.issues_count() > 0 then
      raise exception 'Há uma situação a resolver antes da gala.' using errcode = 'P0001';
    end if;
    if exists (select 1 from public.categories k where k.active and k.kind = 'secret' and k.secret_winner is null) then
      raise exception 'Falta escrever o vencedor de um prémio secreto. Escrevam-no em Categorias antes de publicar.' using errcode = 'P0001';
    end if;
    -- só com a palavra-passe do SuperAdmin
    if auth.uid() is not null and not public.is_superadmin() then
      raise exception 'Só o Super Admin tem permissão para publicar os resultados.' using errcode = 'P0001';
    end if;
    -- registo: fotografia final de todas as categorias no momento da publicação
    insert into public.winner_audit (situacoes, escolha, classificacao)
    values ('{}', 'Resultados publicados', public.audit_snapshot());
    -- os nomes de substituição do ecrã do Super Admin deixam de ser precisos
    delete from public.resolver_aliases where true;
  end if;
  return new;
end
$$;
drop trigger if exists guard_results_publication on public.event_settings;
create trigger guard_results_publication
  before update on public.event_settings
  for each row execute function public.guard_results_publication();

create table if not exists public.categories (
  id          uuid primary key default gen_random_uuid(),
  slug        text not null unique,
  name        text not null,
  description text not null default '',
  icon        text not null default 'trophy',
  sort_order  integer not null default 0,
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);

create table if not exists public.candidates (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (length(trim(name)) > 1),
  active     boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index if not exists candidates_name_normalized_key on public.candidates (public.normalize_name(name));

-- Depois de os resultados serem publicados, os candidatos ficam fechados (por exemplo, para
-- ninguém mudar o nome de um vencedor). A manutenção direta na base de dados continua possível.
create or replace function public.guard_published_candidates()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is not null and (select results_published from public.event_settings where id) then
    raise exception 'Os resultados já foram publicados: os candidatos já não podem ser alterados.' using errcode = 'P0001';
  end if;
  return coalesce(new, old);
end
$$;
drop trigger if exists guard_published_candidates on public.candidates;
create trigger guard_published_candidates
  before insert or update or delete on public.candidates
  for each row execute function public.guard_published_candidates();

-- Referência opaca de cada finalista no ecrã do Super Admin (é por ela que se escolhe o
-- vencedor, nunca pelo id). O ecrã mostra os nomes verdadeiros; o nome de substituição
-- (first_name, last_name) já não aparece em lado nenhum.
create table if not exists public.resolver_aliases (
  candidate_id uuid primary key references public.candidates (id) on delete cascade,
  token        text not null unique,
  first_name   text not null unique,
  last_name    text not null unique,
  created_at   timestamptz not null default now()
);

-- Números de membro autorizados. Nunca colocar estes números no repositório.
create table if not exists public.members (
  id            uuid primary key default gen_random_uuid(),
  member_number text not null unique check (member_number = public.normalize_member_number(member_number) and length(member_number) > 0),
  active        boolean not null default true,
  -- Preparado para autenticação adicional futura (ex.: PIN entregue em mão).
  -- Se preenchido, o PIN passa a ser obrigatório para votar.
  pin_hash      text,
  has_pin       boolean generated always as (pin_hash is not null) stored,
  created_at    timestamptz not null default now()
);

-- QUEM votou em cada fase. Sem carimbo temporal e sem ligação aos votos.
-- A chave primária impede votos duplicados, incluindo pedidos simultâneos.
create table if not exists public.vote_participation (
  -- restrict: um membro que já votou não pode ser apagado (e reintroduzido
  -- para votar outra vez); deve ser desativado.
  member_id uuid not null references public.members (id) on delete restrict,
  phase     smallint not null check (phase in (1, 2)),
  primary key (member_id, phase)
);

-- OS VOTOS: apenas contagens agregadas. Impossível saber quem votou em quem.
create table if not exists public.vote_tallies (
  phase        smallint not null check (phase in (1, 2)),
  -- restrict: categorias/candidatos com votos não podem ser apagados (só desativados).
  category_id  uuid not null references public.categories (id) on delete restrict,
  candidate_id uuid not null references public.candidates (id) on delete restrict,
  votes        integer not null default 0 check (votes >= 0),
  primary key (phase, category_id, candidate_id)
);

-- Finalistas de cada categoria (apurados a partir da 1.ª fase).
create table if not exists public.finalists (
  category_id  uuid not null references public.categories (id) on delete restrict,
  candidate_id uuid not null references public.candidates (id) on delete restrict,
  phase1_votes integer not null default 0,
  primary key (category_id, candidate_id)
);
-- Empate no 1.º lugar da 2ª fase: os administradores escolhem o vencedor (sempre um só).
alter table public.finalists add column if not exists declared_winner boolean not null default false;

-- Tipos de categoria (o tipo decide o que o sistema faz com ela):
--   'all'    Todas as fases: votada na 1ª e na 2ª fase (o comportamento de sempre).
--   'phase2' Apenas 2ª fase: os administradores escolhem de 2 a 8 pessoas da lista
--            de candidatos; não existe na 1ª fase e essas pessoas são os finalistas.
--   'secret' Prémio secreto: sem votação; o vencedor é escrito à mão e a categoria
--            fica escondida de todos (no servidor) até à gala.
-- Ordem por grupos, sempre: Todas as fases, depois Apenas 2ª fase, depois Prémios secretos.
alter table public.categories add column if not exists kind text not null default 'all';
alter table public.categories add column if not exists secret_winner text;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'categories_kind_check') then
    alter table public.categories add constraint categories_kind_check check (kind in ('all', 'phase2', 'secret'));
  end if;
end
$$;

create or replace function public.category_group(p_kind text)
returns integer
language sql
immutable
parallel safe
as $$
  select case p_kind when 'all' then 0 when 'phase2' then 1 else 2 end
$$;

-- Pessoas escolhidas para as categorias "Apenas 2ª fase" (de 2 a 8 por categoria).
create table if not exists public.category_eligible (
  category_id  uuid not null references public.categories (id) on delete cascade,
  candidate_id uuid not null references public.candidates (id) on delete cascade,
  primary key (category_id, candidate_id)
);

-- Sessões de votação temporárias (o token só é guardado em hash).
create table if not exists public.voting_sessions (
  token_hash text primary key,
  member_id  uuid not null references public.members (id) on delete cascade,
  phase      smallint not null check (phase in (1, 2)),
  expires_at timestamptz not null
);
create index if not exists voting_sessions_member_idx on public.voting_sessions (member_id);

-- Registo de tentativas de acesso (para limitar ataques por tentativa e erro).
create table if not exists public.access_attempts (
  id          bigint generated always as identity primary key,
  ip          text not null,
  member_hash text not null,
  success     boolean not null,
  created_at  timestamptz not null default now()
);
create index if not exists access_attempts_ip_idx on public.access_attempts (ip, created_at);
create index if not exists access_attempts_member_idx on public.access_attempts (member_hash, created_at);

-- -----------------------------------------------------------------------------
-- Segurança: RLS
-- -----------------------------------------------------------------------------

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.admins where user_id = auth.uid())
$$;

alter table public.admins             enable row level security;
alter table public.event_settings     enable row level security;
alter table public.categories         enable row level security;
alter table public.candidates         enable row level security;
alter table public.members            enable row level security;
alter table public.vote_participation enable row level security;
alter table public.vote_tallies       enable row level security;
alter table public.finalists          enable row level security;
alter table public.voting_sessions    enable row level security;
alter table public.access_attempts    enable row level security;
alter table public.category_eligible  enable row level security;
alter table public.superadmins        enable row level security;
alter table public.winner_audit       enable row level security;
alter table public.resolver_aliases   enable row level security;

drop policy if exists admins_self_read on public.admins;
create policy admins_self_read on public.admins for select to authenticated using (user_id = auth.uid());

drop policy if exists admin_all on public.event_settings;
create policy admin_all on public.event_settings for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists admin_all on public.categories;
create policy admin_all on public.categories for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists admin_all on public.candidates;
create policy admin_all on public.candidates for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists admin_all on public.members;
create policy admin_all on public.members for all to authenticated using (public.is_admin()) with check (public.is_admin());
-- vote_tallies: sem leitura direta, nem para administradores. Os totais só são
-- consultados através de admin_results(), que os esconde enquanto a fase está aberta.
drop policy if exists admin_read on public.vote_tallies;
drop policy if exists admin_read on public.finalists;
create policy admin_read on public.finalists for select to authenticated using (public.is_admin());
-- vote_participation, voting_sessions e access_attempts: sem políticas →
-- inacessíveis diretamente, até para administradores.
-- category_eligible: sem políticas nem privilégios; gere-se só pelas funções
-- admin_list_categories() e admin_set_eligible().

-- Privilégios explícitos: funciona quer o projeto conceda acesso automático às
-- novas tabelas ("Grant API access to new tables automatically") quer não.
-- Visitantes (anon) não acedem a nenhuma tabela: tudo passa pelas funções.
revoke all on all tables in schema public from anon, authenticated;
grant select, update on public.event_settings to authenticated;
grant select, insert, update, delete on public.categories, public.candidates to authenticated;
grant select on public.admins, public.finalists to authenticated;

-- O PIN nunca é devolvido ao cliente, nem a administradores: privilégios por coluna.
grant select (id, member_number, active, has_pin, created_at) on public.members to authenticated;
grant insert (member_number, active) on public.members to authenticated;
grant update (active) on public.members to authenticated;
grant delete on public.members to authenticated;
-- vote_participation, voting_sessions e access_attempts: sem privilégios nem políticas.

-- Alterações às categorias que podem partir a votação ficam bloqueadas, venham de onde vierem.
create or replace function public.guard_categories()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  s public.event_settings;
begin
  select * into s from public.event_settings where id;

  if tg_op = 'DELETE' then
    if s.results_published then
      raise exception 'Os resultados já foram publicados: as categorias já não podem ser alteradas.' using errcode = 'P0001';
    end if;
    return old;
  end if;

  -- o vencedor escrito à mão só existe nos prémios secretos
  if new.kind = 'secret' then
    new.secret_winner := nullif(regexp_replace(trim(coalesce(new.secret_winner, '')), '\s+', ' ', 'g'), '');
  else
    new.secret_winner := null;
  end if;

  if tg_op = 'INSERT' then
    if new.kind = 'phase2' and s.finalists_confirmed then
      raise exception 'Os finalistas já foram aprovados: já não é possível criar categorias "Apenas 2ª fase".' using errcode = 'P0001';
    end if;
    if s.results_published then
      raise exception 'Os resultados já foram publicados: já não é possível criar categorias.' using errcode = 'P0001';
    end if;
    return new;
  end if;

  -- UPDATE
  if new.kind is distinct from old.kind and now() >= s.phase1_opens_at then
    raise exception 'O tipo da categoria só pode ser mudado antes de a 1ª fase abrir.' using errcode = 'P0001';
  end if;
  if s.results_published
     and (new.name, new.description, new.icon, new.active, new.secret_winner, new.kind)
         is distinct from (old.name, old.description, old.icon, old.active, old.secret_winner, old.kind) then
    raise exception 'Os resultados já foram publicados: as categorias já não podem ser alteradas.' using errcode = 'P0001';
  end if;
  -- depois da aprovação dos finalistas, uma categoria com votação só pode voltar a ser
  -- ativada se tiver finalistas (sem eles, ninguém conseguiria concluir o voto na 2ª fase)
  if new.active and not old.active and new.kind <> 'secret' and s.finalists_confirmed
     and not exists (select 1 from public.finalists f where f.category_id = new.id) then
    raise exception 'Os finalistas já foram aprovados e esta categoria não tem finalistas: não pode ser ativada agora.' using errcode = 'P0001';
  end if;
  if old.kind = 'phase2' and new.kind <> 'phase2' then
    delete from public.category_eligible where category_id = old.id;
  end if;
  return new;
end
$$;
drop trigger if exists guard_categories on public.categories;
create trigger guard_categories
  before insert or update or delete on public.categories
  for each row execute function public.guard_categories();

-- -----------------------------------------------------------------------------
-- Lógica de fases (sempre com a hora do servidor)
-- -----------------------------------------------------------------------------

create or replace function public.compute_phase(s public.event_settings)
returns text
language sql
stable
as $$
  select case
    when s.results_published                          then 'results'
    when now() < s.phase1_opens_at                    then 'pre_voting'
    when now() <= s.phase1_closes_at                  then case when s.voting_paused then 'paused' else 'phase1' end
    when not s.finalists_confirmed
      or now() < s.phase2_opens_at                    then 'counting'
    when s.phase2_closes_at is null
      or now() <= s.phase2_closes_at                  then case when s.voting_paused then 'paused' else 'phase2' end
    else 'awaiting_gala'
  end
$$;

-- Proposta de finalistas: ranking da 1.ª fase com deteção de empates na
-- última posição de acesso à final.
create or replace function public.finalist_proposal()
returns table (
  category_id  uuid,
  candidate_id uuid,
  candidate_name text,
  votes        integer,
  rank_pos     integer,
  status       text      -- 'qualified' | 'tied' | 'out'
)
language sql
stable
security definer
set search_path = public
as $$
  with s as (select finalists_per_category as n from public.event_settings limit 1),
  ranked as (
    select t.category_id, t.candidate_id, c.name as candidate_name, t.votes,
           row_number() over (partition by t.category_id order by t.votes desc, c.name) as rn
    from public.vote_tallies t
    join public.candidates c on c.id = t.candidate_id
    join public.categories k on k.id = t.category_id and k.active and k.kind = 'all'
    where t.phase = 1 and t.votes > 0
  ),
  cutoff as (
    select r.category_id, r.votes as cut_votes
    from ranked r, s
    where r.rn = s.n
  ),
  counts as (
    select r.category_id,
           count(*) filter (where r.votes >= coalesce(cu.cut_votes, 0)) as at_or_above
    from ranked r
    left join cutoff cu on cu.category_id = r.category_id
    group by r.category_id
  )
  select r.category_id, r.candidate_id, r.candidate_name, r.votes, r.rn::integer,
         case
           when cu.cut_votes is null                         then 'qualified'          -- menos de N candidatos votados
           when r.votes > cu.cut_votes                       then 'qualified'
           when r.votes = cu.cut_votes and co.at_or_above > s.n then 'tied'            -- empate na última vaga
           when r.votes = cu.cut_votes                       then 'qualified'
           else 'out'
         end
  from ranked r
  cross join s
  left join cutoff cu on cu.category_id = r.category_id
  left join counts co on co.category_id = r.category_id
  order by r.category_id, r.rn
$$;

-- Os finalistas nunca são aprovados sozinhos: a 2ª fase só abre depois de os
-- administradores aprovarem a seleção (admin_set_finalists).
drop function if exists public.admin_auto_finalize();
drop function if exists public.try_auto_finalize();

-- -----------------------------------------------------------------------------
-- RPC públicas
-- -----------------------------------------------------------------------------

create or replace function public.get_public_state()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  s public.event_settings;
  ph text;
begin
  select * into s from public.event_settings where id;
  ph := public.compute_phase(s);

  return jsonb_build_object(
    'server_now',        now(),
    'phase',             ph,
    'phase1_opens_at',   s.phase1_opens_at,
    'phase1_closes_at',  s.phase1_closes_at,
    'phase2_opens_at',   s.phase2_opens_at,
    'phase2_closes_at',  s.phase2_closes_at,
    'gala_at',           s.gala_at,
    'finalists_per_category', s.finalists_per_category,
    'codes_numeric', not exists (select 1 from public.members m where m.active and m.member_number !~ '^[0-9]+$'),
    -- "Apenas 2ª fase" só aparece depois do fecho da 1ª fase; os prémios secretos
    -- só depois de os resultados serem publicados (até lá não existem para ninguém)
    'categories', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', c.id, 'slug', c.slug, 'name', c.name,
               'description', c.description, 'icon', c.icon, 'sort_order', c.sort_order, 'kind', c.kind)
             order by public.category_group(c.kind), c.sort_order, c.name)
      from public.categories c
     where c.active
       and (c.kind = 'all'
            or (c.kind = 'phase2' and now() > s.phase1_closes_at)
            or (c.kind = 'secret' and s.results_published))), '[]'::jsonb)
  );
end
$$;

-- Passo 1 da votação: valida o número de membro e abre uma sessão temporária.
-- Devolve sempre JSON (nunca exceções) para que as tentativas falhadas fiquem
-- registadas e contem para a limitação de tentativas.
create or replace function public.start_voting_session(p_member_number text, p_pin text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_ip      text := public.request_ip();
  v_number  text := public.normalize_member_number(p_member_number);
  v_hash    text := public.sha256_hex(v_number);
  v_member  public.members;
  v_s       public.event_settings;
  v_phase   text;
  v_phase_n smallint;
  v_token   text;
  v_expires timestamptz := now() + interval '45 minutes';
  ip_fails  integer;
  num_fails integer;
begin
  -- Limpeza oportunista de registos antigos.
  delete from public.access_attempts where created_at < now() - interval '2 days';
  delete from public.voting_sessions where expires_at < now();

  select count(*) into ip_fails from public.access_attempts
   where ip = v_ip and not success and created_at > now() - interval '15 minutes';
  select count(*) into num_fails from public.access_attempts
   where member_hash = v_hash and not success and created_at > now() - interval '15 minutes';

  if ip_fails >= 10 or num_fails >= 5 then
    return jsonb_build_object('ok', false, 'error', 'too_many_attempts');
  end if;

  select * into v_s from public.event_settings where id;
  v_phase := public.compute_phase(v_s);
  if v_phase not in ('phase1', 'phase2') then
    return jsonb_build_object('ok', false, 'error', 'voting_closed', 'phase', v_phase);
  end if;
  v_phase_n := case when v_phase = 'phase1' then 1 else 2 end;

  if length(v_number) = 0 or length(v_number) > 32 then
    insert into public.access_attempts (ip, member_hash, success) values (v_ip, v_hash, false);
    return jsonb_build_object('ok', false, 'error', 'not_authorized');
  end if;

  select * into v_member from public.members where member_number = v_number and active;
  if not found then
    insert into public.access_attempts (ip, member_hash, success) values (v_ip, v_hash, false);
    return jsonb_build_object('ok', false, 'error', 'not_authorized');
  end if;

  if v_member.pin_hash is not null then
    if p_pin is null or length(p_pin) = 0 then
      return jsonb_build_object('ok', false, 'error', 'pin_required');
    end if;
    if extensions.crypt(p_pin, v_member.pin_hash) <> v_member.pin_hash then
      insert into public.access_attempts (ip, member_hash, success) values (v_ip, v_hash, false);
      return jsonb_build_object('ok', false, 'error', 'invalid_pin');
    end if;
  end if;

  if exists (select 1 from public.vote_participation where member_id = v_member.id and phase = v_phase_n) then
    insert into public.access_attempts (ip, member_hash, success) values (v_ip, v_hash, true);
    return jsonb_build_object('ok', false, 'error', 'already_voted', 'phase', v_phase);
  end if;

  insert into public.access_attempts (ip, member_hash, success) values (v_ip, v_hash, true);

  delete from public.voting_sessions where member_id = v_member.id;
  v_token := encode(extensions.gen_random_bytes(32), 'hex');
  insert into public.voting_sessions (token_hash, member_id, phase, expires_at)
  values (public.sha256_hex(v_token), v_member.id, v_phase_n, v_expires);

  return jsonb_build_object(
    'ok', true,
    'token', v_token,
    'phase', v_phase,
    'expires_at', v_expires,
    'candidates', case when v_phase_n = 1 then coalesce((
        select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name) order by c.name)
        from public.candidates c where c.active), '[]'::jsonb)
      else '[]'::jsonb end,
    'finalists', case when v_phase_n = 2 then coalesce((
        select jsonb_agg(jsonb_build_object('category_id', f.category_id, 'candidate_id', c.id, 'name', c.name) order by c.name)
        from public.finalists f join public.candidates c on c.id = f.candidate_id), '[]'::jsonb)
      else '[]'::jsonb end
  );
end
$$;

-- Passo 2: submissão de todos os votos de uma só vez (transação atómica).
-- p_votes: [{ "category_id": "...", "candidate_id": "..." }, ...]
create or replace function public.submit_ballot(p_token text, p_votes jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_session public.voting_sessions;
  v_s       public.event_settings;
  v_phase   text;
  v_phase_n smallint;
  v_active  integer;
  v_given   integer;
  v_valid   integer;
begin
  if p_token is null or p_votes is null or jsonb_typeof(p_votes) <> 'array' then
    return jsonb_build_object('ok', false, 'error', 'invalid_ballot');
  end if;

  select * into v_session from public.voting_sessions
   where token_hash = public.sha256_hex(p_token) and expires_at > now()
   for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'session_expired');
  end if;

  select * into v_s from public.event_settings where id;
  v_phase := public.compute_phase(v_s);
  v_phase_n := case v_phase when 'phase1' then 1 when 'phase2' then 2 else null end;
  if v_phase_n is null or v_phase_n <> v_session.phase then
    delete from public.voting_sessions where token_hash = v_session.token_hash;
    return jsonb_build_object('ok', false, 'error', 'voting_closed', 'phase', v_phase);
  end if;

  -- Um voto (e apenas um) por cada categoria ativa votada nesta fase: na 1ª fase só
  -- "Todas as fases"; na 2ª também "Apenas 2ª fase". Os prémios secretos nunca se votam.
  select count(*) into v_active from public.categories
   where active and (kind = 'all' or (kind = 'phase2' and v_phase_n = 2));
  select count(*), count(distinct (e ->> 'category_id')) into v_given, v_valid
    from jsonb_array_elements(p_votes) e;
  if v_given <> v_active or v_valid <> v_active then
    return jsonb_build_object('ok', false, 'error', 'invalid_ballot');
  end if;

  -- Validação de cada par categoria/candidato.
  if v_phase_n = 1 then
    select count(*) into v_valid
      from jsonb_array_elements(p_votes) e
      join public.categories k on k.id::text = e ->> 'category_id' and k.active and k.kind = 'all'
      join public.candidates c on c.id::text = e ->> 'candidate_id' and c.active;
  else
    select count(*) into v_valid
      from jsonb_array_elements(p_votes) e
      join public.categories k on k.id::text = e ->> 'category_id' and k.active and k.kind in ('all', 'phase2')
      join public.finalists f on f.category_id = k.id and f.candidate_id::text = e ->> 'candidate_id';
  end if;
  if v_valid <> v_active then
    return jsonb_build_object('ok', false, 'error', 'invalid_ballot');
  end if;

  -- Bloqueio do número nesta fase. A chave primária garante que, mesmo em
  -- pedidos simultâneos, apenas um é aceite.
  begin
    insert into public.vote_participation (member_id, phase) values (v_session.member_id, v_phase_n);
  exception when unique_violation then
    delete from public.voting_sessions where token_hash = v_session.token_hash;
    return jsonb_build_object('ok', false, 'error', 'already_voted');
  end;

  insert into public.vote_tallies (phase, category_id, candidate_id, votes)
  select v_phase_n, (e ->> 'category_id')::uuid, (e ->> 'candidate_id')::uuid, 1
    from jsonb_array_elements(p_votes) e
  on conflict (phase, category_id, candidate_id) do update set votes = public.vote_tallies.votes + 1;

  delete from public.voting_sessions where member_id = v_session.member_id;

  return jsonb_build_object('ok', true, 'phase', v_phase);
end
$$;

-- Resultados públicos: apenas depois de o administrador os publicar.
create or replace function public.get_public_results()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  s public.event_settings;
begin
  select * into s from public.event_settings where id;
  if not s.results_published then
    return jsonb_build_object('published', false);
  end if;
  return jsonb_build_object(
    'published', true,
    'categories', coalesce((
      select jsonb_agg(jsonb_build_object(
        'category_id', k.id, 'name', k.name, 'icon', k.icon, 'description', k.description, 'kind', k.kind,
        -- Só os vencedores: nem números de votos, nem a ordem dos outros finalistas.
        'finalists', case when k.kind = 'secret'
          -- prémio secreto: só o vencedor escrito à mão
          then case when k.secret_winner is null then '[]'::jsonb
                    else jsonb_build_array(jsonb_build_object('candidate_id', k.id, 'name', k.secret_winner, 'winner', true)) end
          else (
          select coalesce(jsonb_agg(jsonb_build_object('candidate_id', w.candidate_id, 'name', c.name, 'winner', true)
                        order by c.name), '[]'::jsonb)
            from public.category_winners() w
            join public.candidates c on c.id = w.candidate_id
           where w.category_id = k.id and w.is_winner) end
      ) order by public.category_group(k.kind), k.sort_order, k.name)
      from public.categories k where k.active), '[]'::jsonb)
  );
end
$$;

-- -----------------------------------------------------------------------------
-- RPC de administração (todas verificam is_admin())
-- -----------------------------------------------------------------------------

create or replace function public.assert_admin()
returns void
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'Acesso reservado a administradores' using errcode = '42501';
  end if;
end
$$;

-- ANONIMATO: enquanto uma fase está aberta, os totais dessa fase ficam escondidos
-- (os administradores veem apenas a participação). Como a lista de códigos mostra
-- quais já foram utilizados, ver os totais a mudar em tempo real permitiria
-- adivinhar em quem um código votou.
-- SURPRESA: os resultados da 2ª fase só ficam visíveis aos administradores depois de
-- publicados (depois da gala). Até lá, nem quem gere o site sabe quem ganhou.
create or replace function public.results_visible(p_phase integer)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select case p_phase
           when 1 then now() > s.phase1_closes_at
           when 2 then s.results_published
           else false
         end
    from public.event_settings s
   where s.id
$$;

-- A 2ª fase já terminou? (os vencedores já estão definidos pelos votos)
create or replace function public.phase2_closed()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select s.results_published or (s.finalists_confirmed and s.phase2_closes_at is not null and now() > s.phase2_closes_at)
    from public.event_settings s
   where s.id
$$;

-- Vencedor da 2ª fase por categoria (sempre um só). Sem escolha: o mais votado. Com
-- escolha da pessoa de fora (empate, ou para não haver ninguém com dois prémios): o escolhido.
create or replace function public.category_winners()
returns table (category_id uuid, candidate_id uuid, votes integer, is_winner boolean, tied boolean, decided boolean)
language sql
stable
security definer
set search_path = public
as $$
  with r as (
    select f.category_id, f.candidate_id, coalesce(t.votes, 0) as votes, f.declared_winner
      from public.finalists f
      join public.categories k on k.id = f.category_id and k.active
      left join public.vote_tallies t on t.phase = 2 and t.category_id = f.category_id and t.candidate_id = f.candidate_id
  ),
  m as (
    select r.category_id, max(r.votes) as mx, bool_or(r.declared_winner) as decided,
           count(*) filter (where r.votes = (select max(r2.votes) from r r2 where r2.category_id = r.category_id)) as at_top
      from r group by r.category_id
  )
  select r.category_id, r.candidate_id, r.votes,
         case when m.decided then r.declared_winner else (r.votes = m.mx and m.mx > 0 and m.at_top = 1) end,
         m.mx > 0 and m.at_top > 1,
         m.decided
    from r join m on m.category_id = r.category_id
$$;

-- Os administradores já não escolhem vencedores (veriam os resultados): agora é a pessoa de fora.
drop function if exists public.admin_set_winners(uuid, jsonb);

-- Situações a resolver antes da gala (cada pessoa ganha no máximo uma categoria votada):
--   'tie'    empate no 1º lugar ainda sem escolha;
--   'multi'  a mesma pessoa em 1º lugar em mais do que uma categoria votada.
-- Os prémios secretos (vencedor escrito à mão) não entram nesta verificação: se escrevem
-- o nome à mão, é porque querem mesmo dar aquele prémio àquela pessoa.
-- Válvula de segurança: se for impossível (ex.: as mesmas pessoas finalistas em todas as
-- categorias), a pessoa de fora pode aceitar a repetição escolhendo-a explicitamente em
-- TODAS as categorias em causa. Basta uma dessas categorias não ter sido escolhida por ela
-- (ex.: alguém que sobe e já ganha outra) para a situação aparecer logo.
create or replace function public.winner_issues()
returns table (kind text, category_id uuid, candidate_id uuid)
language sql
stable
security definer
set search_path = public
as $$
  with w as (select * from public.category_winners()),
  wins as (select w.category_id, w.candidate_id, w.decided from w where w.is_winner),
  ties as (select distinct w.category_id from w where w.tied and not w.decided),
  multi as (select wins.candidate_id from wins group by wins.candidate_id having count(*) > 1 and not bool_and(wins.decided))
  select 'tie'::text, t.category_id, null::uuid from ties t
  union all
  select 'multi'::text, wins.category_id, wins.candidate_id from wins where wins.candidate_id in (select m.candidate_id from multi m)
$$;

-- Quantas situações há por resolver (cada empate e cada pessoa repetida).
create or replace function public.issues_count()
returns integer
language sql
stable
security definer
set search_path = public
as $$
  select ((select count(*) from public.winner_issues() i where i.kind = 'tie')
        + (select count(distinct i.candidate_id) from public.winner_issues() i where i.kind = 'multi'))::integer
$$;

-- Fotografia completa para o registo: em cada categoria votada, todos os finalistas com os votos
-- verdadeiros, o mais votado, o vencedor e se foi escolhido pelo Super Admin; e os prémios secretos.
create or replace function public.audit_snapshot()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with w as (select w.*, c.name from public.category_winners() w join public.candidates c on c.id = w.candidate_id)
  select jsonb_build_object(
    'categorias', coalesce((
      select jsonb_agg(jsonb_build_object(
               'categoria', k.name,
               'votos', (select coalesce(jsonb_agg(jsonb_build_object('nome', x.name, 'votos', x.votes) order by x.votes desc, x.name), '[]'::jsonb)
                           from w x where x.category_id = k.id),
               'mais_votado', (select string_agg(x.name, ' e ' order by x.name) from w x
                                where x.category_id = k.id and x.votes > 0
                                  and x.votes = (select max(x2.votes) from w x2 where x2.category_id = k.id)),
               'vencedor', (select string_agg(x.name, ' e ' order by x.name) from w x where x.category_id = k.id and x.is_winner),
               'escolhido_pelo_super_admin', exists (select 1 from public.finalists f where f.category_id = k.id and f.declared_winner))
             order by public.category_group(k.kind), k.sort_order)
        from public.categories k
       where k.active and k.kind in ('all', 'phase2')), '[]'::jsonb),
    'premios_secretos', coalesce((
      select jsonb_agg(jsonb_build_object('categoria', k.name, 'vencedor', k.secret_winner) order by k.sort_order)
        from public.categories k
       where k.active and k.kind = 'secret'), '[]'::jsonb)
  )
$$;

-- As situações por resolver, em texto (para o registo de decisões).
create or replace function public.issues_text()
returns text[]
language sql
stable
security definer
set search_path = public
as $$
  with w as (select * from public.category_winners()),
  i as (select * from public.winner_issues()),
  fin as (
    select w.category_id, w.candidate_id, c.name, w.votes
      from w join public.candidates c on c.id = w.candidate_id
  )
  select coalesce(array_agg(t order by t), '{}') from (
    select 'Empate no 1º lugar em ' || k.name || ': ' ||
           (select string_agg(f.name || ' (' || f.votes || case when f.votes = 1 then ' voto)' else ' votos)' end, ', ' order by f.name)
              from fin f where f.category_id = k.id and f.votes = (select max(f2.votes) from fin f2 where f2.category_id = k.id)) as t
      from (select distinct category_id from i where kind = 'tie') x
      join public.categories k on k.id = x.category_id
    union all
    select p.name || ' em 1º lugar em ' ||
           string_agg(k.name || ' (' || f.votes || case when f.votes = 1 then ' voto)' else ' votos)' end, ' e ' order by k.name)
      from i
      join public.categories k on k.id = i.category_id
      join fin f on f.category_id = i.category_id and f.candidate_id = i.candidate_id
      join public.candidates p on p.id = i.candidate_id
     where i.kind = 'multi'
     group by p.name
  ) s
$$;

create or replace function public.is_superadmin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.superadmins where user_id = auth.uid())
$$;

create or replace function public.assert_superadmin()
returns void
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.is_superadmin() then
    raise exception 'Acesso reservado ao SuperAdmin' using errcode = '42501';
  end if;
end
$$;

-- Nomes de substituição para TODOS os finalistas (de uma só vez), para o ecrã do Super Admin.
-- Regras: nenhuma palavra de um nome de substituição existe nos nomes verdadeiros (sem acentos
-- nem maiúsculas); nenhum primeiro nome e nenhum apelido se repete. Cada vez que é chamada,
-- volta a verificar e troca só os que deixaram de cumprir (por exemplo, um candidato novo).
create or replace function public.resolver_ensure_aliases()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cand  uuid;
  v_first text;
  v_last  text;
  v_n     integer;
  v_firsts text[] := array['Afonso', 'Alice', 'Amélia', 'Aurora', 'Benedita', 'Bernardo', 'Brás', 'Caetano', 'Camila', 'Carminho', 'Cecília', 'Clara', 'Clotilde', 'Constança', 'Dinis', 'Duarte', 'Elisa', 'Emília', 'Estela', 'Eva', 'Fausto', 'Flávia', 'Florbela', 'Francisca', 'Gaspar', 'Gil', 'Graça', 'Guilherme', 'Helena', 'Henrique', 'Hugo', 'Ilda', 'Irene', 'Íris', 'Isaura', 'Jacinto', 'Jaime', 'Joaquim', 'Judite', 'Júlio', 'Laura', 'Leandro', 'Leonor', 'Lídia', 'Lourenço', 'Lúcio', 'Luísa', 'Madalena', 'Mafalda', 'Manuela', 'Matias', 'Matilde', 'Mauro', 'Natália', 'Noémia', 'Norberto', 'Octávio', 'Olga', 'Olívia', 'Óscar', 'Otília', 'Pilar', 'Quitéria', 'Raquel', 'Raul', 'Rebeca', 'Romeu', 'Rosário', 'Salvador', 'Samuel', 'Sebastião', 'Silvana', 'Simão', 'Telmo', 'Teodoro', 'Tomé', 'Úrsula', 'Valentim', 'Valéria', 'Vera', 'Vicente', 'Violeta', 'Virgílio', 'Xavier', 'Yara', 'Zélia', 'Zita', 'Abel', 'Adelaide', 'Aires', 'Amadeu', 'Anselmo', 'Aurélio', 'Celeste', 'Crispim', 'Delfina', 'Elvira', 'Ernesto', 'Fabrício', 'Gervásio', 'Glória', 'Herculano', 'Hortense', 'Inácio', 'Leonel', 'Lucinda', 'Marcelo', 'Noel', 'Orlando', 'Palmira', 'Ricardina', 'Severino', 'Tarcísio', 'Ulisses', 'Vitorino', 'Zacarias'];
  v_lasts text[] := array['Albuquerque', 'Almada', 'Amaral', 'Arruda', 'Bacelar', 'Barreto', 'Bettencourt', 'Bivar', 'Brandão', 'Cabral', 'Caldeira', 'Calado', 'Câmara', 'Carmona', 'Castelo', 'Cerqueira', 'Cortês', 'Damasceno', 'Dantas', 'Drummond', 'Espinosa', 'Falcão', 'Fragoso', 'Frazão', 'Galvão', 'Garrido', 'Gouveia', 'Guedes', 'Jardim', 'Lacerda', 'Leitão', 'Loureiro', 'Macedo', 'Magalhães', 'Malheiro', 'Matoso', 'Medeiros', 'Menezes', 'Moniz', 'Nóbrega', 'Novais', 'Pacheco', 'Paiva', 'Palhares', 'Pimentel', 'Portela', 'Quaresma', 'Queirós', 'Rebelo', 'Resende', 'Sampaio', 'Saraiva', 'Seixas', 'Sequeira', 'Simas', 'Sottomayor', 'Valadares', 'Valente', 'Veloso', 'Viana', 'Vilaça', 'Zuzarte', 'Abrantes', 'Antas', 'Aragão', 'Arnaut', 'Baião', 'Belchior', 'Bulhões', 'Cardim', 'Couceiro', 'Faustino', 'Feijó', 'Gamboa', 'Godinho', 'Henriques', 'Lemos', 'Lobato', 'Mascarenhas', 'Meireles', 'Mesquita', 'Noronha', 'Pestana', 'Prates', 'Quintela', 'Rosado', 'Salgueiro', 'Serpa', 'Tamagnini', 'Tojal', 'Trindade', 'Varela', 'Vidal'];
begin
  delete from public.resolver_aliases a
   where exists (select 1 from public.candidates c, unnest(string_to_array(public.normalize_name(c.name), ' ')) as w(word)
                  where w.word in (public.normalize_name(a.first_name), public.normalize_name(a.last_name)));
  for v_cand in
    select distinct f.candidate_id from public.finalists f
     where not exists (select 1 from public.resolver_aliases a where a.candidate_id = f.candidate_id)
  loop
    select x.n into v_first from unnest(v_firsts) as x(n)
     where public.normalize_name(x.n) not in (select w.word from public.candidates c, unnest(string_to_array(public.normalize_name(c.name), ' ')) as w(word))
       and public.normalize_name(x.n) not in (select public.normalize_name(a.first_name) from public.resolver_aliases a)
     order by random() limit 1;
    select x.n into v_last from unnest(v_lasts) as x(n)
     where public.normalize_name(x.n) not in (select w.word from public.candidates c, unnest(string_to_array(public.normalize_name(c.name), ' ')) as w(word))
       and public.normalize_name(x.n) not in (select public.normalize_name(a.last_name) from public.resolver_aliases a)
     order by random() limit 1;
    if v_first is null or v_last is null then
      select count(*) + 1 into v_n from public.resolver_aliases;
      v_first := coalesce(v_first, 'Pessoa ' || v_n);
      v_last := coalesce(v_last, 'N' || v_n);
    end if;
    insert into public.resolver_aliases (candidate_id, token, first_name, last_name)
    values (v_cand, replace(gen_random_uuid()::text, '-', ''), v_first, v_last);
  end loop;
end
$$;

-- Categorias que o Super Admin pode ver: as que têm uma situação a resolver e, a seguir, as
-- que podem entrar por causa de uma escolha (onde ganha alguém que é finalista nas anteriores).
create or replace function public.resolver_reach()
returns table (category_id uuid)
language sql
stable
security definer
set search_path = public
as $$
  with recursive w as (select * from public.category_winners()),
  reach(cat) as (
    select distinct i.category_id from public.winner_issues() i
    union
    select w2.category_id
      from reach r
      join w w1 on w1.category_id = r.cat
      join w w2 on w2.candidate_id = w1.candidate_id and w2.is_winner
  )
  select r.cat from reach r
$$;

-- Ecrã do Super Admin: só as categorias com situação a resolver e as que podem entrar por
-- causa de uma escolha, com os votos e os nomes verdadeiros. A escolha é feita pela
-- referência opaca de cada pessoa (nunca pelo id). Só depois do fecho da 2ª fase e antes
-- da publicação.
create or replace function public.superadmin_overview()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  s public.event_settings;
begin
  perform public.assert_superadmin();
  select * into s from public.event_settings where id;
  if s.results_published then
    return jsonb_build_object('ok', false, 'error', 'Os resultados já foram publicados.');
  end if;
  if not public.phase2_closed() then
    return jsonb_build_object('ok', false, 'error', 'A 2ª fase ainda não terminou.');
  end if;
  perform public.resolver_ensure_aliases();
  return jsonb_build_object(
    'ok', true,
    'categories', coalesce((
      select jsonb_agg(jsonb_build_object(
               'category_id', k.id, 'name', k.name, 'kind', k.kind,
               'decided', exists (select 1 from public.finalists f where f.category_id = k.id and f.declared_winner),
               'finalists', (select coalesce(jsonb_agg(jsonb_build_object('token', a.token, 'name', c.name,
                                                                          'votes', w.votes, 'is_winner', w.is_winner)
                                                       order by w.votes desc, c.name), '[]'::jsonb)
                               from public.category_winners() w
                               join public.resolver_aliases a on a.candidate_id = w.candidate_id
                               join public.candidates c on c.id = w.candidate_id
                              where w.category_id = k.id))
             order by public.category_group(k.kind), k.sort_order)
        from public.categories k
       where k.id in (select r.category_id from public.resolver_reach() r)), '[]'::jsonb),
    'issues', coalesce((select jsonb_agg(jsonb_build_object('kind', i.kind, 'category_id', i.category_id, 'token', a.token))
                          from public.winner_issues() i
                          left join public.resolver_aliases a on a.candidate_id = i.candidate_id), '[]'::jsonb)
  );
end
$$;

-- O Super Admin escolhe o vencedor de uma categoria pela referência opaca da pessoa (ou volta
-- ao mais votado, p_candidate nulo). Só nas categorias que ele pode ver, ou para confirmar
-- quem já está à frente. O registo guarda sempre os nomes verdadeiros.
drop function if exists public.superadmin_set_winner(uuid, uuid);
create or replace function public.superadmin_set_winner(p_category uuid, p_candidate text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_situacoes text[];
  v_cand uuid;
begin
  perform public.assert_superadmin();
  if (select results_published from public.event_settings where id) then
    return jsonb_build_object('ok', false, 'error', 'Os resultados já foram publicados: os vencedores já não podem ser mudados.');
  end if;
  if not public.phase2_closed() then
    return jsonb_build_object('ok', false, 'error', 'A 2ª fase ainda não terminou.');
  end if;
  if not exists (select 1 from public.categories where id = p_category and active and kind in ('all', 'phase2')) then
    return jsonb_build_object('ok', false, 'error', 'Categoria inválida.');
  end if;
  if p_candidate is not null then
    select a.candidate_id into v_cand from public.resolver_aliases a where a.token = p_candidate;
    if v_cand is null or not exists (select 1 from public.finalists where category_id = p_category and candidate_id = v_cand) then
      return jsonb_build_object('ok', false, 'error', 'Esta pessoa não é finalista nesta categoria.');
    end if;
  end if;
  if not exists (select 1 from public.resolver_reach() r where r.category_id = p_category)
     and not exists (select 1 from public.finalists f where f.category_id = p_category and f.declared_winner)
     and not exists (select 1 from public.category_winners() w where w.category_id = p_category and w.is_winner and w.candidate_id = v_cand) then
    return jsonb_build_object('ok', false, 'error', 'Esta categoria não tem nenhuma situação a resolver.');
  end if;
  -- registo (auditoria): as situações deste momento e a escolha feita (com os nomes verdadeiros)
  v_situacoes := public.issues_text();
  if v_cand is null then
    update public.finalists set declared_winner = false where category_id = p_category and declared_winner;
  else
    update public.finalists set declared_winner = (candidate_id = v_cand) where category_id = p_category;
  end if;
  insert into public.winner_audit (situacoes, escolha, classificacao)
  select v_situacoes,
         'Em ' || k.name || ': ' ||
         coalesce((select 'escolhido ' || c.name || ' (' || coalesce(t.votes, 0) || case when coalesce(t.votes, 0) = 1 then ' voto)' else ' votos)' end
                     from public.candidates c
                     left join public.vote_tallies t on t.phase = 2 and t.category_id = p_category and t.candidate_id = c.id
                    where c.id = v_cand), 'volta ao mais votado'),
         public.audit_snapshot()
    from public.categories k where k.id = p_category;
  return public.superadmin_overview();
end
$$;

-- Dados da gala verdadeira: só a partir do dia da gala (hora de Lisboa) e sem situações
-- por resolver. Antes disso, só o modo treino (com nomes à sorte).
create or replace function public.admin_gala_data()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  s public.event_settings;
begin
  perform public.assert_admin();
  select * into s from public.event_settings where id;
  if not public.phase2_closed() then
    return jsonb_build_object('ok', false, 'error', 'phase2_open');
  end if;
  if not s.results_published
     and (s.gala_at is null or (now() at time zone 'Europe/Lisbon')::date < (s.gala_at at time zone 'Europe/Lisbon')::date) then
    return jsonb_build_object('ok', false, 'error', 'before_gala');
  end if;
  if public.issues_count() > 0 then
    return jsonb_build_object('ok', false, 'error', 'issues');
  end if;
  -- antes da publicação, a gala verdadeira só abre com a palavra-passe do SuperAdmin
  if not s.results_published and not public.is_superadmin() then
    return jsonb_build_object('ok', false, 'error', 'superadmin');
  end if;
  return jsonb_build_object('ok', true, 'rows', coalesce((
    select jsonb_agg(jsonb_build_object('category_id', w.category_id, 'candidate_id', w.candidate_id, 'candidate_name', c.name,
                                        'votes', w.votes, 'is_finalist', true, 'is_winner', w.is_winner))
      from public.category_winners() w
      join public.candidates c on c.id = w.candidate_id), '[]'::jsonb));
end
$$;

-- O SuperAdmin publica os resultados (as mesmas regras: dia da gala, nada por resolver, prémios secretos escritos).
create or replace function public.superadmin_publish_results()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.assert_superadmin();
  update public.event_settings set results_published = true, updated_at = now() where id;
  return jsonb_build_object('ok', true);
exception when raise_exception then
  return jsonb_build_object('ok', false, 'error', sqlerrm);
end
$$;

-- Finalistas aprovados, sem votos (para a página Finalistas durante a 2ª fase e depois).
create or replace function public.admin_list_finalists()
returns table (category_id uuid, candidate_id uuid, candidate_name text)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  perform public.assert_admin();
  return query
    select f.category_id, f.candidate_id, c.name
      from public.finalists f
      join public.candidates c on c.id = f.candidate_id
     order by c.name;
end
$$;

-- Códigos de voto com indicação de "utilizado" em cada fase (nunca em quem votou).
create or replace function public.admin_list_members()
returns table (id uuid, member_number text, active boolean, created_at timestamptz, voted_phase1 boolean, voted_phase2 boolean)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  perform public.assert_admin();
  return query
    select m.id, m.member_number, m.active, m.created_at,
           exists (select 1 from public.vote_participation p where p.member_id = m.id and p.phase = 1),
           exists (select 1 from public.vote_participation p where p.member_id = m.id and p.phase = 2)
      from public.members m
     order by length(m.member_number), m.member_number;
end
$$;

create or replace function public.admin_overview()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  s public.event_settings;
begin
  perform public.assert_admin();
  select * into s from public.event_settings where id;
  return jsonb_build_object(
    'server_now', now(),
    'phase', public.compute_phase(s),
    'settings', to_jsonb(s),
    'members_total',  (select count(*) from public.members),
    'members_active', (select count(*) from public.members where active),
    'phase1_voters',  (select count(*) from public.vote_participation where phase = 1),
    'phase2_voters',  (select count(*) from public.vote_participation where phase = 2),
    'candidates_active', (select count(*) from public.candidates where active),
    'categories_active', (select count(*) from public.categories where active),
    'finalists_count',   (select count(*) from public.finalists),
    'results_visible', jsonb_build_object('phase1', public.results_visible(1), 'phase2', public.results_visible(2)),
    -- (antigo: os administradores escolhiam os empates; agora é a pessoa de fora)
    'winner_ties', '[]'::jsonb,
    -- a 2ª fase já terminou, e quantas situações há a resolver (só o número, sem nomes)
    'phase2_closed', public.phase2_closed(),
    'issues', case when public.phase2_closed() and not s.results_published then public.issues_count() else 0 end,
    -- prémios secretos ativos ainda sem o vencedor escrito (bloqueiam a gala e a publicação)
    'secret_missing', (select coalesce(jsonb_agg(k.id order by k.sort_order), '[]'::jsonb)
                         from public.categories k where k.active and k.kind = 'secret' and k.secret_winner is null),
    -- empates só depois do fecho da 1ª fase (antes disso seria revelar resultados)
    'ties', case when public.results_visible(1)
                 then (select coalesce(jsonb_agg(distinct p.category_id), '[]'::jsonb) from public.finalist_proposal() p where p.status = 'tied')
                 else '[]'::jsonb end
  );
end
$$;

-- Resultados por fase. Fase 2: inclui todos os finalistas (mesmo com 0 votos) e o vencedor.
drop function if exists public.admin_results(integer);
create or replace function public.admin_results(p_phase integer)
returns table (category_id uuid, candidate_id uuid, candidate_name text, votes integer, is_finalist boolean, is_winner boolean)
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.assert_admin();
  -- com a fase aberta não devolve nada (ver results_visible)
  if not public.results_visible(p_phase) then
    return;
  end if;
  if p_phase = 1 then
    return query
      select t.category_id, t.candidate_id, c.name, t.votes,
             exists (select 1 from public.finalists f where f.category_id = t.category_id and f.candidate_id = t.candidate_id),
             false
        from public.vote_tallies t join public.candidates c on c.id = t.candidate_id
       where t.phase = 1 and t.votes > 0
       order by t.category_id, t.votes desc, c.name;
  else
    return query
      select w.category_id, w.candidate_id, c.name, w.votes, true, w.is_winner
        from public.category_winners() w
        join public.candidates c on c.id = w.candidate_id
       order by w.category_id, w.votes desc, c.name;
  end if;
end
$$;

create or replace function public.admin_finalist_proposal()
returns table (category_id uuid, candidate_id uuid, candidate_name text, votes integer, rank_pos integer, status text)
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.assert_admin();
  if not public.results_visible(1) then
    return;
  end if;
  return query select p.category_id, p.candidate_id, p.candidate_name, p.votes, p.rank_pos, p.status from public.finalist_proposal() p;
end
$$;

-- Aprovação dos finalistas pelos administradores (a única forma de abrir a 2ª fase).
-- Cada categoria ativa tem de ter entre 2 e 8 finalistas (ou 1, se só uma pessoa
-- teve votos nessa categoria). Uma categoria sem votos tem de ser desativada.
-- Categorias "Apenas 2ª fase": os finalistas são as pessoas escolhidas em Categorias
-- (só as que continuam ativas), de 2 a 8. Os prémios secretos não entram aqui.
-- p_selection: { "<category_id>": ["<candidate_id>", ...], ... }
create or replace function public.admin_set_finalists(p_selection jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  k record;
  v_voted integer;
  v_sel integer;
begin
  perform public.assert_admin();
  if now() <= (select phase1_closes_at from public.event_settings where id) then
    return jsonb_build_object('ok', false, 'error', 'A 1ª fase ainda está aberta.');
  end if;
  if exists (select 1 from public.vote_participation where phase = 2) then
    return jsonb_build_object('ok', false, 'error', 'A 2ª fase já tem votos: não é possível alterar os finalistas.');
  end if;

  for k in select c.id, c.name, c.kind from public.categories c
            where c.active and c.kind in ('all', 'phase2')
            order by public.category_group(c.kind), c.sort_order loop
    if k.kind = 'phase2' then
      select count(*) into v_sel from public.category_eligible e
        join public.candidates c on c.id = e.candidate_id and c.active
       where e.category_id = k.id;
      if v_sel < 2 or v_sel > 8 then
        return jsonb_build_object('ok', false, 'error',
          format('A categoria "%s" (apenas 2ª fase) precisa de 2 a 8 pessoas ativas escolhidas em Categorias.', k.name));
      end if;
      continue;
    end if;
    select count(*) into v_voted from public.vote_tallies t where t.phase = 1 and t.category_id = k.id and t.votes > 0;
    select count(distinct x.value) into v_sel
      from jsonb_array_elements_text(coalesce(p_selection -> k.id::text, '[]'::jsonb)) as x(value);
    if v_voted = 0 then
      return jsonb_build_object('ok', false, 'error',
        format('A categoria "%s" não teve votos na 1ª fase. Desative-a em Categorias para poder aprovar.', k.name));
    end if;
    if v_sel < least(2, v_voted) or v_sel > 8 then
      return jsonb_build_object('ok', false, 'error', 'Cada categoria tem de ter entre 2 e 8 finalistas.');
    end if;
  end loop;

  delete from public.finalists where true; -- "where" obrigatório no Supabase (safeupdate)
  -- "Apenas 2ª fase": entram as pessoas escolhidas (ativas)
  insert into public.finalists (category_id, candidate_id, phase1_votes)
  select e.category_id, e.candidate_id, 0
    from public.category_eligible e
    join public.categories cat on cat.id = e.category_id and cat.active and cat.kind = 'phase2'
    join public.candidates c on c.id = e.candidate_id and c.active
  on conflict do nothing;
  for k in select c.id from public.categories c where c.active and c.kind = 'all' loop
    insert into public.finalists (category_id, candidate_id, phase1_votes)
    select k.id, x.value::uuid, coalesce((select t.votes from public.vote_tallies t
                                     where t.phase = 1 and t.category_id = k.id and t.candidate_id = x.value::uuid), 0)
      from jsonb_array_elements_text(p_selection -> k.id::text) as x(value)
    on conflict do nothing;
  end loop;

  update public.event_settings
     set finalists_confirmed = true, finalists_confirmed_at = now(), updated_at = now()
   where id;
  return jsonb_build_object('ok', true);
end
$$;

create or replace function public.admin_reset_finalists()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.assert_admin();
  if exists (select 1 from public.vote_participation where phase = 2) then
    return jsonb_build_object('ok', false, 'error', 'A 2ª fase já tem votos: não é possível repor os finalistas.');
  end if;
  delete from public.finalists where true; -- "where" obrigatório no Supabase (safeupdate)
  update public.event_settings set finalists_confirmed = false, finalists_confirmed_at = null, updated_at = now() where id;
  return jsonb_build_object('ok', true);
end
$$;

create or replace function public.admin_import_members(p_numbers text[])
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_inserted integer;
  v_total integer;
begin
  perform public.assert_admin();
  with clean as (
    select distinct public.normalize_member_number(n) as num
      from unnest(coalesce(p_numbers, '{}')) n
     where length(public.normalize_member_number(n)) between 1 and 32
  ), ins as (
    insert into public.members (member_number) select num from clean
    on conflict (member_number) do nothing
    returning 1
  )
  select (select count(*) from ins), (select count(*) from clean) into v_inserted, v_total;
  return jsonb_build_object('inserted', v_inserted, 'skipped', v_total - v_inserted);
end
$$;

-- Define (ou remove, com NULL) o PIN opcional de um membro.
create or replace function public.admin_set_member_pin(p_member_id uuid, p_pin text)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  perform public.assert_admin();
  update public.members
     set pin_hash = case when p_pin is null or length(p_pin) = 0 then null
                         else extensions.crypt(p_pin, extensions.gen_salt('bf')) end
   where id = p_member_id;
end
$$;

create or replace function public.admin_import_candidates(p_names text[])
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_inserted integer;
  v_total integer;
begin
  perform public.assert_admin();
  with clean as (
    select distinct on (public.normalize_name(n)) regexp_replace(trim(n), '\s+', ' ', 'g') as name
      from unnest(coalesce(p_names, '{}')) n
     where length(trim(n)) > 1
  ), ins as (
    insert into public.candidates (name) select name from clean
    on conflict do nothing
    returning 1
  )
  select (select count(*) from ins), (select count(*) from clean) into v_inserted, v_total;
  return jsonb_build_object('inserted', v_inserted, 'skipped', v_total - v_inserted);
end
$$;

-- Apaga os votos de uma fase (útil para testes antes da votação real).
create or replace function public.admin_reset_votes(p_phase integer, p_confirmation text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.assert_admin();
  if (select results_published from public.event_settings where id) then
    return jsonb_build_object('ok', false, 'error', 'Os resultados já foram publicados: os votos já não podem ser apagados.');
  end if;
  if p_confirmation is distinct from 'APAGAR' then
    return jsonb_build_object('ok', false, 'error', 'Confirmação inválida.');
  end if;
  delete from public.vote_tallies where phase = p_phase;
  delete from public.vote_participation where phase = p_phase;
  delete from public.voting_sessions where phase = p_phase;
  if p_phase = 2 then
    update public.finalists set declared_winner = false where declared_winner;
    delete from public.resolver_aliases where true;
  end if;
  return jsonb_build_object('ok', true);
end
$$;

-- Categorias para o painel (inclui o tipo, o vencedor dos prémios secretos e as
-- pessoas escolhidas nas categorias "Apenas 2ª fase"), pela ordem dos grupos.
create or replace function public.admin_list_categories()
returns table (id uuid, slug text, name text, description text, icon text, sort_order integer, active boolean,
               created_at timestamptz, kind text, secret_winner text, eligible uuid[])
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  perform public.assert_admin();
  return query
    select c.id, c.slug, c.name, c.description, c.icon, c.sort_order, c.active, c.created_at, c.kind, c.secret_winner,
           coalesce((select array_agg(e.candidate_id order by e.candidate_id) from public.category_eligible e where e.category_id = c.id), '{}'::uuid[])
      from public.categories c
     order by public.category_group(c.kind), c.sort_order, c.name;
end
$$;

-- Pessoas de uma categoria "Apenas 2ª fase": de 2 a 8, da lista de candidatos.
-- Só se pode mudar até à aprovação dos finalistas (depois disso são os finalistas).
create or replace function public.admin_set_eligible(p_category uuid, p_candidates jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ids uuid[];
  v_ok integer;
begin
  perform public.assert_admin();
  if not exists (select 1 from public.categories where id = p_category and kind = 'phase2') then
    return jsonb_build_object('ok', false, 'error', 'Esta categoria não é "Apenas 2ª fase".');
  end if;
  if (select finalists_confirmed from public.event_settings where id) then
    return jsonb_build_object('ok', false, 'error',
      'Os finalistas já foram aprovados: as pessoas desta categoria já não podem ser mudadas.');
  end if;
  select array_agg(distinct x.value::uuid) into v_ids from jsonb_array_elements_text(coalesce(p_candidates, '[]'::jsonb)) as x(value);
  if v_ids is null or array_length(v_ids, 1) < 2 or array_length(v_ids, 1) > 8 then
    return jsonb_build_object('ok', false, 'error', 'Escolham entre 2 e 8 pessoas.');
  end if;
  select count(*) into v_ok from public.candidates c where c.id = any(v_ids) and c.active;
  if v_ok <> array_length(v_ids, 1) then
    return jsonb_build_object('ok', false, 'error', 'Só podem ser escolhidas pessoas ativas da lista de candidatos.');
  end if;
  delete from public.category_eligible where category_id = p_category;
  insert into public.category_eligible (category_id, candidate_id) select p_category, unnest(v_ids);
  return jsonb_build_object('ok', true);
end
$$;

-- -----------------------------------------------------------------------------
-- Permissões das funções
-- -----------------------------------------------------------------------------

revoke execute on all functions in schema public from public, anon, authenticated;

grant execute on function public.normalize_name(text)                 to anon, authenticated;
grant execute on function public.normalize_member_number(text)        to anon, authenticated;
grant execute on function public.is_admin()                           to anon, authenticated;
grant execute on function public.compute_phase(public.event_settings) to authenticated;
grant execute on function public.get_public_state()                   to anon, authenticated;
grant execute on function public.start_voting_session(text, text)     to anon, authenticated;
grant execute on function public.submit_ballot(text, jsonb)           to anon, authenticated;
grant execute on function public.get_public_results()                 to anon, authenticated;

grant execute on function public.admin_overview()                     to authenticated;
grant execute on function public.admin_results(integer)               to authenticated;
grant execute on function public.admin_finalist_proposal()            to authenticated;
grant execute on function public.admin_set_finalists(jsonb)           to authenticated;
grant execute on function public.admin_reset_finalists()              to authenticated;
grant execute on function public.admin_import_members(text[])         to authenticated;
grant execute on function public.admin_set_member_pin(uuid, text)     to authenticated;
grant execute on function public.admin_import_candidates(text[])      to authenticated;
grant execute on function public.admin_reset_votes(integer, text)     to authenticated;
grant execute on function public.admin_gala_data()                    to authenticated;
grant execute on function public.admin_list_finalists()               to authenticated;
grant execute on function public.is_superadmin()                      to authenticated;
grant execute on function public.superadmin_overview()                to authenticated;
grant execute on function public.superadmin_set_winner(uuid, text)    to authenticated;
grant execute on function public.superadmin_publish_results()         to authenticated;
grant execute on function public.admin_list_members()                 to authenticated;
grant execute on function public.admin_list_categories()              to authenticated;
grant execute on function public.admin_set_eligible(uuid, jsonb)      to authenticated;

-- Funções internas: nunca expostas diretamente.
revoke execute on function public.finalist_proposal()  from public, anon, authenticated;
revoke execute on function public.results_visible(integer) from public, anon, authenticated;
revoke execute on function public.category_winners() from public, anon, authenticated;
revoke execute on function public.guard_results_publication() from public, anon, authenticated;
revoke execute on function public.guard_categories() from public, anon, authenticated;
revoke execute on function public.guard_published_candidates() from public, anon, authenticated;
revoke execute on function public.phase2_closed() from public, anon, authenticated;
revoke execute on function public.winner_issues() from public, anon, authenticated;
revoke execute on function public.issues_count() from public, anon, authenticated;
revoke execute on function public.issues_text() from public, anon, authenticated;
revoke execute on function public.resolver_ensure_aliases() from public, anon, authenticated;
revoke execute on function public.resolver_reach() from public, anon, authenticated;
revoke execute on function public.audit_snapshot() from public, anon, authenticated;
revoke execute on function public.assert_superadmin() from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- Categorias iniciais
-- -----------------------------------------------------------------------------

insert into public.categories (slug, name, description, icon, sort_order) values
  ('revelacao', 'Prémio Revelação do Ano', 'Reconhecer e valorizar novos talentos que se destacaram pelo seu desempenho este ano.', 'sparkles', 1),
  ('inovacao', 'Prémio de Inovação e Criatividade', 'Reconhecer e valorizar a originalidade, a criatividade e a capacidade de inovar.', 'lightbulb', 2),
  ('carreira', 'Prémio de Carreira', 'Homenagear e valorizar um percurso de voluntariado, reconhecendo a dedicação e o legado ao longo dos anos.', 'award', 3),
  ('eficiencia', 'Prémio de Eficiência', 'Reconhecer e valorizar quem contribui para a melhoria contínua, transformando desafios em resultados concretos.', 'zap', 4),
  ('voluntariado', 'Prémio Espírito de Voluntariado', 'Reconhecer e valorizar a dedicação, o altruísmo e o espírito solidário de quem está sempre disponível para ajudar, cumprindo os Princípios Fundamentais da Cruz Vermelha.', 'heart', 5),
  ('dedicacao', 'Prémio de Dedicação', 'Homenagear e valorizar a dedicação, a lealdade e o contributo de quem veste a camisola.', 'medal', 6)
on conflict (slug) do nothing;
