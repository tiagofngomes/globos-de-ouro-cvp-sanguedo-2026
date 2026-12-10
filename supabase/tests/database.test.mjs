// Testa a migração num Postgres real (PGlite/WASM) com um ambiente semelhante ao Supabase:
// regras de voto, anonimato, limitação de tentativas, empates, fases e permissões.
import { PGlite } from '@electric-sql/pglite'
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto'
import { unaccent } from '@electric-sql/pglite/contrib/unaccent'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Executar com: npm run test:db
// --sem-grants simula um projeto criado com "Grant API access to new tables
// automatically" desligado (sem privilégios automáticos nas tabelas novas).
const autoGrants = !process.argv.includes('--sem-grants')
console.log(`Cenário: privilégios automáticos nas tabelas ${autoGrants ? 'LIGADOS' : 'DESLIGADOS'}
`)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const migration = fs.readFileSync(`${root}/supabase/migrations/20261120000000_globos_de_ouro.sql`, 'utf8')
const seed = fs.readFileSync(`${root}/supabase/seed.sql`, 'utf8')

const db = new PGlite({ extensions: { pgcrypto, unaccent } })
let failures = 0
const ok = (cond, msg) => {
  console.log(`${cond ? '✔' : '✘'} ${msg}`)
  if (!cond) failures++
}
const one = async (sql, params) => (await db.query(sql, params)).rows[0]
const val = async (sql, params) => Object.values(await one(sql, params))[0]

// ---- ambiente estilo Supabase
await db.exec(`
  create schema if not exists extensions;
  create role anon nologin; create role authenticated nologin;
  grant usage on schema public to anon, authenticated;
  grant usage on schema extensions to anon, authenticated;
  ${autoGrants ? 'alter default privileges in schema public grant all on tables to anon, authenticated;' : ''}
  alter default privileges in schema public grant all on functions to anon, authenticated;
  alter default privileges in schema public grant all on sequences to anon, authenticated;
  create schema auth; grant usage on schema auth to anon, authenticated;
  create table auth.users (id uuid primary key default gen_random_uuid(), email text);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant execute on function auth.uid() to anon, authenticated;
`)
// O Supabase recusa (extensão safeupdate) DELETE/UPDATE sem WHERE em pedidos vindos do site.
// O PGlite não tem essa proteção, por isso verifica-se no próprio SQL.
{
  // cada instrução (separada por ";") que começa por DELETE ou UPDATE tem de ter WHERE
  const statements = migration
    .replace(/--[^\n]*/g, '')
    .split(';')
    .map((st) =>
      st
        .split(/\b(?:begin|then|loop|else)\b/i)
        .pop()
        .trim(),
    )
  const unsafe = statements.filter((st) => /^(delete\s+from|update)\s/i.test(st) && !/\bwhere\b/i.test(st))
  ok(unsafe.length === 0, `nenhum DELETE/UPDATE sem WHERE na migração${unsafe.length ? ': ' + unsafe.map((u) => u.slice(0, 60)).join(' | ') : ''}`)
}
await db.exec(migration)
await db.exec(seed)
ok(true, 'migração e seed aplicados')

const asAnon = async (ip = '10.0.0.1') => {
  await db.exec(
    `reset role; select set_config('request.jwt.claim.sub', '', false); select set_config('request.headers', '{"x-forwarded-for":"${ip}, 172.0.0.1"}', false); set role anon;`,
  )
}
// dono da base de dados (manutenção direta): sem utilizador do site
const asSuper = () => db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false);`)
const asUser = async (uid) => {
  await db.exec(`reset role; select set_config('request.jwt.claim.sub', '${uid}', false); set role authenticated;`)
}

// ---- datas: as fases nunca se sobrepõem (garantido pela base de dados)
const badDate = async (sql) => {
  try {
    await db.exec(sql)
    return false
  } catch (e) {
    return /dates_order|check constraint/i.test(e.message)
  }
}
ok(
  await badDate(`update public.event_settings set phase1_closes_at = phase1_opens_at - interval '1 day' where id`),
  'recusa fecho da 1ª fase antes da abertura',
)
ok(
  await badDate(`update public.event_settings set phase2_opens_at = phase1_closes_at - interval '1 hour' where id`),
  'recusa 2ª fase a abrir antes do fecho da 1ª',
)
ok(
  await badDate(`update public.event_settings set phase2_closes_at = phase2_opens_at - interval '1 hour' where id`),
  'recusa fecho da 2ª fase antes da abertura',
)
ok(!(await badDate(`update public.event_settings set phase2_closes_at = phase2_opens_at + interval '5 days' where id`)), 'aceita datas pela ordem certa')
await db.exec(`update public.event_settings set phase2_closes_at = null where id`)

// ---- dados
await asSuper()
await db.exec(`insert into public.members (member_number) select g::text from generate_series(1001, 1030) g;`)
const cats = (await db.query(`select id from public.categories order by sort_order`)).rows.map((r) => r.id)
const cands = (await db.query(`select id, name from public.candidates order by name`)).rows
ok(cats.length === 6 && cands.length === 20, '6 categorias e 20 candidatos')

// ---- estado público
await asAnon()
let st = await val(`select public.get_public_state()`)
ok(st.phase === 'phase1', `fase atual = phase1 (${st.phase})`)
ok(st.categories.length === 6, 'estado público inclui as categorias')
ok(st.codes_numeric === true, 'códigos só com números: teclado numérico')

// ---- anon sem acesso direto
for (const t of ['members', 'vote_tallies', 'vote_participation', 'candidates', 'event_settings', 'superadmins']) {
  let denied = false
  try {
    const r = await db.query(`select * from public.${t}`)
    denied = r.rows.length === 0
  } catch {
    denied = true
  }
  ok(denied, `anon não lê ${t}`)
}
let blocked = false
try {
  await db.query(`select public.admin_overview()`)
} catch {
  blocked = true
}
ok(blocked, 'anon não executa funções de administração')

// ---- sessão e voto
let s = await val(`select public.start_voting_session('9999')`)
ok(s.ok === false && s.error === 'not_authorized', 'número desconhecido é recusado')
s = await val(`select public.start_voting_session(' 1001 ')`)
ok(s.ok === true && s.candidates.length === 20 && s.token, 'número válido abre sessão com a lista de candidatos')
const ballot = (pick) => JSON.stringify(cats.map((c, i) => ({ category_id: c, candidate_id: pick(i) })))
let r = await val(`select public.submit_ballot($1, $2::jsonb)`, [s.token, JSON.stringify(JSON.parse(ballot((i) => cands[i].id)).slice(0, 5))])
ok(r.ok === false && r.error === 'invalid_ballot', 'boletim incompleto é recusado')
r = await val(`select public.submit_ballot($1, $2::jsonb)`, [
  s.token,
  JSON.stringify(cats.map((c) => ({ category_id: c, candidate_id: '00000000-0000-0000-0000-000000000000' }))),
])
ok(r.ok === false && r.error === 'invalid_ballot', 'candidato inexistente é recusado')
r = await val(`select public.submit_ballot($1, $2::jsonb)`, [s.token, ballot((i) => cands[i].id)])
ok(r.ok === true, 'boletim completo é aceite')
r = await val(`select public.submit_ballot($1, $2::jsonb)`, [s.token, ballot((i) => cands[i].id)])
ok(r.ok === false && r.error === 'session_expired', 'o mesmo token não pode ser reutilizado')
s = await val(`select public.start_voting_session('1001')`)
ok(s.ok === false && s.error === 'already_voted', 'número bloqueado após votar na fase 1')

// duas sessões do mesmo membro abertas "em paralelo": só uma pode votar
const s2a = await val(`select public.start_voting_session('1002')`)
await asAnon('10.0.0.9')
const s2b = await val(`select public.start_voting_session('1002')`)
r = await val(`select public.submit_ballot($1, $2::jsonb)`, [s2a.token, ballot((i) => cands[i].id)])
ok(r.ok === false, 'sessão antiga é invalidada quando o membro abre nova sessão')
r = await val(`select public.submit_ballot($1, $2::jsonb)`, [s2b.token, ballot((i) => cands[i].id)])
ok(r.ok === true, 'sessão mais recente vota')

// ---- anonimato: participação e votos não têm ligação
await asSuper()
const cols = (await db.query(`select column_name from information_schema.columns where table_name = 'vote_tallies'`)).rows.map((r) => r.column_name)
ok(!cols.some((c) => /member|time|created|session/.test(c)), `vote_tallies sem ligação a membros nem carimbos temporais (${cols.join(', ')})`)
const pcols = (await db.query(`select column_name from information_schema.columns where table_name = 'vote_participation'`)).rows.map((r) => r.column_name)
ok(pcols.length === 2, `vote_participation só tem membro e fase (${pcols.join(', ')})`)

// ---- limitação de tentativas
await asAnon('66.66.66.66')
let last
for (let k = 0; k < 11; k++) last = await val(`select public.start_voting_session($1)`, [`X${k}`])
ok(last.error === 'too_many_attempts', 'IP bloqueado após 10 tentativas falhadas')
s = await val(`select public.start_voting_session('1003')`)
ok(s.error === 'too_many_attempts', 'bloqueio aplica-se mesmo a números válidos a partir desse IP')
await asAnon('10.1.1.1')
s = await val(`select public.start_voting_session('1003')`)
ok(s.ok === true, 'outros IPs continuam a poder votar')

// ---- PIN opcional
await asSuper()
const adminId = await val(`insert into auth.users (email) values ('admin@x.pt') returning id`)
await db.query(`insert into public.admins (user_id) values ($1)`, [adminId])
// SuperAdmin (a pessoa de fora): é também administrador, com o botão Resolver
const superId = await val(`insert into auth.users (email) values ('super@x.pt') returning id`)
await db.query(`insert into public.admins (user_id) values ($1)`, [superId])
await db.query(`insert into public.superadmins (user_id) values ($1)`, [superId])
const m5 = await val(`select id from public.members where member_number = '1005'`)
await asUser(adminId)
await db.query(`select public.admin_set_member_pin($1, '4321')`, [m5])
let pinHidden = false
try {
  await db.query(`select pin_hash from public.members`)
} catch {
  pinHidden = true
}
ok(pinHidden, 'administrador não consegue ler o hash do PIN')
const hasPin = await val(`select has_pin from public.members where id = $1`, [m5])
ok(hasPin === true, 'has_pin visível ao administrador')

// ---- operações diretas do painel (tabelas)
const tryq = async (sql, params) => {
  try {
    await db.query(sql, params)
    return true
  } catch (e) {
    console.log('   ↳', e.message)
    return false
  }
}
ok(await tryq(`select * from public.event_settings`), 'admin lê as definições')
ok(await tryq(`update public.event_settings set updated_at = now() where id`), 'admin altera as definições')
ok(await tryq(`select * from public.categories`), 'admin lê categorias')
ok(await tryq(`update public.categories set description = description where true`), 'admin edita categorias')
ok(await tryq(`insert into public.candidates (name) values ('Teste Temporário')`), 'admin cria candidato')
ok(await tryq(`update public.candidates set active = true where name = 'Teste Temporário'`), 'admin edita candidato')
ok(await tryq(`delete from public.candidates where name = 'Teste Temporário'`), 'admin apaga candidato sem votos')
ok(await tryq(`insert into public.members (member_number) values ('T-1')`), 'admin cria membro')
ok(await tryq(`update public.members set active = false where member_number = 'T-1'`), 'admin desativa membro')
ok(await tryq(`delete from public.members where member_number = 'T-1'`), 'admin apaga membro sem votos')
ok(!(await tryq(`select * from public.vote_tallies`)), 'admin NÃO lê os totais diretamente (só pelas funções)')
ok(await tryq(`select * from public.finalists`), 'admin lê finalistas')
ok(!(await tryq(`select * from public.vote_participation`)), 'admin NÃO lê quem votou (vote_participation)')
ok(!(await tryq(`select * from public.superadmins`)), 'admin NÃO lê a lista de SuperAdmins')
ok(!(await tryq(`insert into public.superadmins (user_id) values ('${adminId}')`)), 'admin NÃO se consegue tornar SuperAdmin')
ok((await val(`select public.is_superadmin()`)) === false, 'o admin normal não é SuperAdmin')
await asAnon('10.2.2.2')
s = await val(`select public.start_voting_session('1005')`)
ok(s.error === 'pin_required', 'PIN pedido quando definido')
s = await val(`select public.start_voting_session('1005', '0000')`)
ok(s.error === 'invalid_pin', 'PIN errado recusado')
s = await val(`select public.start_voting_session('1005', '4321')`)
ok(s.ok === true, 'PIN certo aceite')

// ---- administração
const otherId = await (async () => {
  await asSuper()
  return val(`insert into auth.users (email) values ('x@x.pt') returning id`)
})()
await asUser(otherId)
blocked = false
try {
  await db.query(`select public.admin_overview()`)
} catch {
  blocked = true
}
ok(blocked, 'utilizador autenticado sem ser admin é recusado')
blocked = false
try {
  const rr = await db.query(`select * from public.members`)
  blocked = rr.rows.length === 0
} catch {
  blocked = true
}
ok(blocked, 'utilizador autenticado sem ser admin não vê membros')

await asUser(adminId)
const ov = await val(`select public.admin_overview()`)
ok(ov.phase1_voters === 2 && ov.members_active === 30, `overview: ${ov.phase1_voters} votantes, ${ov.members_active} membros`)
// com a 1ª fase aberta: vê-se a participação, mas não os resultados
ok(ov.results_visible.phase1 === false && ov.results_visible.phase2 === false, 'resultados marcados como escondidos com a fase aberta')
ok((await db.query(`select * from public.admin_results(1)`)).rows.length === 0, 'admin_results(1) não devolve nada com a 1ª fase aberta')
ok((await db.query(`select * from public.admin_finalist_proposal()`)).rows.length === 0, 'proposta de finalistas escondida com a 1ª fase aberta')
const lm = (await db.query(`select * from public.admin_list_members()`)).rows
ok(
  lm.length === 30 && lm.filter((m) => m.voted_phase1).length === 2 && lm.every((m) => !m.voted_phase2),
  'lista de códigos indica os 2 já utilizados na 1ª fase',
)
ok(!Object.keys(lm[0]).some((k) => /cand|categ|vote(?!d_)/.test(k)), 'lista de códigos não tem qualquer informação sobre os votos')
ok(lm[0].member_number === '1001' && lm[9].member_number === '1010', 'códigos ordenados')
const imp = await val(`select public.admin_import_members(array['2001',' 2002 ','2001','1001',''])`)
ok(imp.inserted === 2, `importação de membros ignora duplicados (${JSON.stringify(imp)})`)
const impc = await val(`select public.admin_import_candidates(array['Zé Novo','ze novo','Ana Sofia Martins','X'])`)
ok(impc.inserted === 1, `importação de candidatos ignora duplicados/acentos (${JSON.stringify(impc)})`)
let delBlocked = false
try {
  await db.query(`delete from public.candidates where id = $1`, [cands[0].id])
} catch {
  delBlocked = true
}
ok(delBlocked, 'candidato com votos não pode ser apagado')
r = await val(`select public.admin_set_finalists('{}'::jsonb)`)
ok(r.ok === false, 'não é possível confirmar finalistas com a fase 1 aberta')

// ---- apuramento com empate na 5.ª posição
await asSuper()
await db.exec(`delete from public.vote_tallies;`)
const c0 = cats[0]
// categoria 0: votos 10,9,8,7,5,5,5,1 -> empate na 5.ª vaga entre 3 candidatos
const votes0 = [10, 9, 8, 7, 5, 5, 5, 1]
for (let k = 0; k < votes0.length; k++) await db.query(`insert into public.vote_tallies values (1, $1, $2, $3)`, [c0, cands[k].id, votes0[k]])
// restantes categorias: sem empates
for (const c of cats.slice(2)) for (let k = 0; k < 7; k++) await db.query(`insert into public.vote_tallies values (1, $1, $2, $3)`, [c, cands[k].id, 20 - k])
// categoria 1: um candidato com 50 votos e DEZ empatados com 5 -> os administradores escolhem 4 dos 10
const c1 = cats[1]
await db.query(`insert into public.vote_tallies values (1, $1, $2, 50)`, [c1, cands[0].id])
for (let k = 1; k <= 10; k++) await db.query(`insert into public.vote_tallies values (1, $1, $2, 5)`, [c1, cands[k].id])
await db.exec(`update public.event_settings set phase1_closes_at = now() - interval '2 hours', phase2_opens_at = now() - interval '1 hour';`)
await asAnon('10.3.3.3')
st = await val(`select public.get_public_state()`)
ok(st.phase === 'counting', `com empate, a final não abre sozinha (fase: ${st.phase})`)
await asUser(adminId)
const prop = (await db.query(`select * from public.admin_finalist_proposal()`)).rows.filter((p) => p.category_id === c0)
ok(
  prop.filter((p) => p.status === 'qualified').length === 4 && prop.filter((p) => p.status === 'tied').length === 3,
  'empate detetado: 4 apurados + 3 empatados',
)
const prop1 = (await db.query(`select * from public.admin_finalist_proposal()`)).rows.filter((p) => p.category_id === c1)
ok(
  prop1.filter((p) => p.status === 'qualified').length === 1 && prop1.filter((p) => p.status === 'tied').length === 10,
  '1 com 50 votos + 10 empatados com 5: 1 apurado + 10 empatados para decidir',
)
const ovTies = await val(`select public.admin_overview()`)
ok(ovTies.ties.length === 2 && ovTies.ties.includes(c0) && ovTies.ties.includes(c1), 'as 2 categorias com empate são sinalizadas ao administrador')
let autoGone = false
try {
  await db.query(`select public.admin_auto_finalize()`)
} catch {
  autoGone = true
}
ok(autoGone, 'já não existe apuramento automático')

// entre 2 e 8 finalistas por categoria
const selWith = (count) => {
  const out = {}
  for (const c of cats) out[c] = cands.slice(0, 5).map((x) => x.id)
  out[c1] = cands.slice(0, count).map((x) => x.id)
  return out
}
r = await val(`select public.admin_set_finalists($1::jsonb)`, [JSON.stringify(selWith(1))])
ok(r.ok === false && /entre 2 e 8/.test(r.error), 'recusa 1 finalista numa categoria')
r = await val(`select public.admin_set_finalists($1::jsonb)`, [JSON.stringify(selWith(9))])
ok(r.ok === false && /entre 2 e 8/.test(r.error), 'recusa 9 finalistas numa categoria')
ok((await val(`select count(*)::int from public.finalists`)) === 0, 'nada fica gravado quando a seleção é recusada')
let badN = false
try {
  await db.exec(`update public.event_settings set finalists_per_category = 9 where id`)
} catch {
  badN = true
}
ok(badN, 'número recomendado de finalistas tem de estar entre 2 e 8')

const sel = {}
for (const c of cats) {
  const rows = (await db.query(`select * from public.admin_finalist_proposal()`)).rows.filter((p) => p.category_id === c && p.status !== 'out')
  sel[c] = rows.slice(0, 5).map((p) => p.candidate_id)
}
r = await val(`select public.admin_set_finalists($1::jsonb)`, [JSON.stringify(sel)])
ok(r.ok === true, 'administrador resolve o empate e confirma os finalistas')
const nf = await val(`select count(*)::int from public.finalists`)
ok(nf === 30, `30 finalistas (${nf})`)
const fin1 = (await db.query(`select candidate_id from public.finalists where category_id = $1`, [c1])).rows.map((r) => r.candidate_id).sort()
ok(JSON.stringify(fin1) === JSON.stringify([...sel[c1]].sort()), 'na categoria dos 10 empatados passam exatamente os 4 escolhidos + o de 50 votos')

// ---- fase 2
await asAnon('10.4.4.4')
st = await val(`select public.get_public_state()`)
ok(st.phase === 'phase2', `final aberta (fase: ${st.phase})`)
s = await val(`select public.start_voting_session('1001')`)
ok(s.ok === true && s.finalists.length === 30 && s.candidates.length === 0, 'quem votou na fase 1 pode votar na final; recebe só finalistas')
const notFinalist = cands[7].id
r = await val(`select public.submit_ballot($1, $2::jsonb)`, [
  s.token,
  JSON.stringify(cats.map((c) => ({ category_id: c, candidate_id: c === c0 ? notFinalist : sel[c][0] }))),
])
ok(r.ok === false && r.error === 'invalid_ballot', 'voto em não finalista é recusado')
r = await val(`select public.submit_ballot($1, $2::jsonb)`, [s.token, JSON.stringify(cats.map((c) => ({ category_id: c, candidate_id: sel[c][1] })))])
ok(r.ok === true, 'voto na final aceite')
s = await val(`select public.start_voting_session('1001')`)
ok(s.error === 'already_voted', 'bloqueado após votar na final')

// ---- resultados
const errOf = async (sql, params) => {
  try {
    await db.query(sql, params)
    return null
  } catch (e) {
    return e.message
  }
}
// referência opaca de uma pessoa no ecrã do Super Admin (lida como dono da base de dados, só nos testes)
const tokOf = async (candidateId, back) => {
  await asSuper()
  const t = (await db.query(`select token from public.resolver_aliases where candidate_id = $1`, [candidateId])).rows[0]?.token ?? null
  if (back) await asUser(back)
  return t
}
const norm = (x) => x.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim()
// O Super Admin escolhe um vencedor por categoria sem ninguém repetido (os nomes que vê são os de substituição)
const resolveAll = async () => {
  await asUser(superId)
  let o = await val(`select public.superadmin_overview()`)
  if (!o.ok) return false
  const used = new Set()
  for (const k of o.categories) {
    // sem ninguém livre (impossível cumprir): fica a escolha explícita do mais votado
    const pick = k.finalists.find((f) => !used.has(f.name.toLowerCase())) ?? k.finalists[0]
    used.add(pick.name.toLowerCase())
    o = await val(`select public.superadmin_set_winner($1, $2)`, [k.category_id, pick.token])
    if (!o.ok) return false
  }
  return o.issues.length === 0
}
let pub = await val(`select public.get_public_results()`)
ok(pub.published === false, 'resultados privados durante a votação')
await asUser(adminId)
r = await val(`select public.admin_set_finalists($1::jsonb)`, [JSON.stringify(sel)])
ok(r.ok === false, 'finalistas bloqueados depois de existirem votos na final')
ok((await db.query(`select * from public.admin_results(2)`)).rows.length === 0, 'resultados da 2ª fase escondidos enquanto está aberta')
ok((await db.query(`select * from public.admin_results(1)`)).rows.length > 0, 'resultados da 1ª fase visíveis depois do fecho')
await db.exec(`update public.event_settings set phase2_closes_at = now() - interval '1 minute' where id;`)
ok((await db.query(`select * from public.admin_results(2)`)).rows.length === 0, 'SURPRESA: depois do fecho, os resultados da 2ª fase continuam escondidos aos administradores')
let ovClosed = await val(`select public.admin_overview()`)
ok(ovClosed.phase2_closed === true && ovClosed.results_visible.phase2 === false, 'painel: 2ª fase terminada, resultados marcados como escondidos')
ok(typeof ovClosed.issues === 'number', `painel só recebe o número de situações a resolver (${ovClosed.issues})`)
ok(/SuperAdmin/.test(await errOf(`select public.superadmin_overview()`)), 'admin normal NÃO abre o ecrã do SuperAdmin')
ok((await val(`select public.admin_gala_data()`)).error === 'before_gala', 'gala verdadeira fechada antes do dia da gala')
await asUser(superId)
const res2 = await val(`select public.superadmin_overview()`)
ok(
  res2.ok === true && res2.categories.length === 6 && res2.categories.flatMap((k) => k.finalists).length === 30 &&
    res2.categories.flatMap((k) => k.finalists).filter((f) => f.votes === 1).length === 6,
  'SuperAdmin vê os 30 finalistas com os votos (6 com 1 voto)',
)
ok(ovClosed.issues === res2.issues.filter((i) => i.kind === 'tie').length + new Set(res2.issues.filter((i) => i.kind === 'multi').map((i) => i.token)).size,
  'o número do painel bate certo com as situações do SuperAdmin')
await asAnon('10.5.5.5')
st = await val(`select public.get_public_state()`)
ok(st.phase === 'awaiting_gala', `após fecho: ${st.phase}`)
s = await val(`select public.start_voting_session('1010')`)
ok(s.error === 'voting_closed', 'sem votações após o fecho')
await asUser(adminId)
// publicar só a partir do dia da gala
const tryPublish = async () => {
  try {
    await db.exec(`update public.event_settings set results_published = true where id;`)
    return true
  } catch (e) {
    return /dia da gala/.test(e.message) ? false : e.message
  }
}
ok((await tryPublish()) === false, 'sem dia da gala definido, não deixa publicar')
await db.exec(`update public.event_settings set gala_at = now() + interval '3 days' where id;`)
ok((await tryPublish()) === false, 'antes do dia da gala, não deixa publicar')
await db.exec(`update public.event_settings set gala_at = now() where id;`)
ok(await resolveAll(), 'SuperAdmin resolve as situações (cada pessoa ganha no máximo uma categoria)')
{
  // aqui as 6 categorias têm os mesmos 5 finalistas: é impossível não repetir ninguém
  await asUser(superId)
  const o = await val(`select public.superadmin_overview()`)
  await asSuper()
  const dec = (await db.query(`select count(distinct category_id)::int c, count(distinct candidate_id)::int p from public.finalists where declared_winner`)).rows[0]
  await asUser(superId)
  ok(o.issues.length === 0 && o.categories.length === 0 && dec.c === 6 && dec.p === 5, 'impossível cumprir: fica resolvido só com a escolha explícita em todas as categorias (e o ecrã deixa de mostrar o que quer que seja)')
}
await asUser(adminId)
ok((await val(`select public.admin_overview()`)).issues === 0, 'painel: sem situações a resolver')
ok(/Só o Super Admin tem permissão/.test(await tryPublish()), 'admin normal NÃO publica (só o Super Admin)')
ok(/SuperAdmin/.test(await errOf(`select public.superadmin_publish_results()`)), 'admin normal NÃO usa a publicação do SuperAdmin')
await asUser(superId)
ok((await val(`select public.superadmin_publish_results()`)).ok === true, 'no dia da gala, o SuperAdmin publica')
await asUser(adminId)
ok((await db.query(`select * from public.admin_results(2)`)).rows.length === 30, 'depois de publicar, os resultados da 2ª fase ficam visíveis aos administradores')
await asAnon('10.6.6.6')
pub = await val(`select public.get_public_results()`)
const cat0 = pub.categories[0]
ok(pub.published && cat0.finalists.filter((f) => f.winner).length === 1 && cat0.finalists[0].winner, 'resultados publicados com vencedor')
ok(!JSON.stringify(pub).includes('"votes"'), 'resultados públicos não revelam número de votos')
ok(pub.categories.every((k) => k.finalists.every((f) => f.winner)), 'resultados públicos só trazem os vencedores (nem a ordem dos outros finalistas)')

// ---- depois de publicar, fica tudo fechado (ninguém do site consegue "javardar")
await asUser(adminId)
r = await val(`select public.admin_reset_votes(2, 'APAGAR')`)
ok(r.ok === false && /publicados/.test(r.error), 'depois de publicar: ninguém apaga os votos')
ok(/Só o Super Admin/.test(await errOf(`update public.event_settings set results_published = false where id`)), 'depois de publicar: admin normal não oculta os resultados')
ok(/publicados/.test(await errOf(`update public.candidates set name = name || ' X' where id = $1`, [cands[0].id])), 'depois de publicar: ninguém muda o nome de um candidato')
ok(/publicados/.test(await errOf(`insert into public.candidates (name) values ('Novo Depois')`)), 'depois de publicar: ninguém cria candidatos')
ok(/publicados/.test(await errOf(`delete from public.candidates where id = $1`, [cands[19].id])), 'depois de publicar: ninguém apaga candidatos')
ok(/publicados/.test(await errOf(`update public.categories set name = name || ' X' where id = $1`, [cats[0]])), 'depois de publicar: ninguém muda o nome de uma categoria')
ok(/publicados/.test(await errOf(`insert into public.categories (slug, name) values ('depois', 'Prémio Depois')`)), 'depois de publicar: ninguém cria categorias')
ok(!(await errOf(`update public.categories set sort_order = sort_order where id = $1`, [cats[0]])), 'depois de publicar: a ordem continua a poder mudar')
await asUser(superId)
ok(!(await errOf(`update public.event_settings set results_published = false where id`)), 'o Super Admin pode ocultar os resultados')
await asUser(adminId)

// ---- reset de testes
await asUser(adminId)
r = await val(`select public.admin_reset_votes(2, 'nao')`)
ok(r.ok === false, 'reset exige confirmação')
r = await val(`select public.admin_reset_votes(2, 'APAGAR')`)
ok(r.ok === true && (await val(`select public.admin_overview()`)).phase2_voters === 0, 'reset apaga votos da fase 2')

// ---- sem empates a 2ª fase continua à espera da aprovação
r = await val(`select public.admin_reset_finalists()`)
ok(r.ok === true, 'finalistas repostos (sem votos na final)')
await asSuper()
await db.exec(`update public.event_settings set results_published = false, phase2_closes_at = null where id;`)
await db.query(`update public.vote_tallies set votes = 6 where phase = 1 and category_id = $1 and candidate_id = $2`, [c0, cands[4].id])
for (let k = 1; k <= 4; k++)
  await db.query(`update public.vote_tallies set votes = $3 where phase = 1 and category_id = $1 and candidate_id = $2`, [c1, cands[k].id, 5 + k])
await asAnon('10.7.7.7')
st = await val(`select public.get_public_state()`)
ok(st.phase === 'counting', `sem empates e com a data passada, a 2ª fase NÃO abre sem aprovação (fase: ${st.phase})`)
await asUser(adminId)
const ovReady = await val(`select public.admin_overview()`)
ok(ovReady.ties.length === 0 && ovReady.settings.finalists_confirmed === false, 'painel: sem empates, à espera da aprovação')
const sel3 = {}
for (const c of cats) {
  const rows = (await db.query(`select * from public.admin_finalist_proposal()`)).rows.filter((p) => p.category_id === c && p.status === 'qualified')
  sel3[c] = rows.map((p) => p.candidate_id).slice(0, c === c0 ? 3 : c === c1 ? 2 : 5)
}
sel3[cats[2]] = (await db.query(`select * from public.admin_finalist_proposal()`)).rows
  .filter((p) => p.category_id === cats[2])
  .slice(0, 7)
  .map((p) => p.candidate_id)
r = await val(`select public.admin_set_finalists($1::jsonb)`, [JSON.stringify(sel3)])
ok(r.ok === true, 'aprovação com 3, 2, 7 e 5 finalistas em categorias diferentes')
await asAnon('10.8.8.8')
st = await val(`select public.get_public_state()`)
ok(st.phase === 'phase2', `depois da aprovação, a 2ª fase abre logo (fase: ${st.phase})`)
s = await val(`select public.start_voting_session('1020')`)
const per = (c) => s.finalists.filter((f) => f.category_id === c).length
ok(s.ok === true && per(c0) === 3 && per(c1) === 2 && per(cats[2]) === 7 && per(cats[3]) === 5, 'na 2ª fase aparecem exatamente os aprovados (3, 2, 7, 5)')

// ---- casos raros: categoria em que só 1 pessoa teve votos, ou nenhuma
await asUser(adminId)
r = await val(`select public.admin_reset_finalists()`)
ok(r.ok === true, 'finalistas repostos para os casos raros')
await asSuper()
const cx = await val(`insert into public.categories (slug, name, sort_order) values ('teste-raro', 'Prémio Teste Raro', 99) returning id`)
await db.query(`insert into public.vote_tallies values (1, $1, $2, 4)`, [cx, cands[0].id])
await asUser(adminId)
const selRare = { ...sel3, [cx]: [cands[0].id] }
r = await val(`select public.admin_set_finalists($1::jsonb)`, [JSON.stringify(selRare)])
ok(r.ok === true, 'categoria em que só 1 pessoa teve votos: aprova com 1 finalista')
r = await val(`select public.admin_reset_finalists()`)
await asSuper()
await db.query(`delete from public.vote_tallies where category_id = $1`, [cx])
await asUser(adminId)
r = await val(`select public.admin_set_finalists($1::jsonb)`, [JSON.stringify({ ...sel3, [cx]: [] })])
ok(r.ok === false && /não teve votos/.test(r.error), 'categoria sem votos: pede para a desativar')
await asSuper()
await db.query(`update public.categories set active = false where id = $1`, [cx])
await asUser(adminId)
r = await val(`select public.admin_set_finalists($1::jsonb)`, [JSON.stringify(sel3)])
ok(r.ok === true, 'depois de desativar a categoria sem votos, aprova normalmente')

// ---- SURPRESA: empates no 1º lugar e pessoas a ganhar duas categorias. Resolve a pessoa de fora (SuperAdmin)
console.log('\n— Situações a resolver (SuperAdmin) —')
await asSuper()
await db.exec(`delete from public.vote_tallies where phase = 2`)
// categoria 0: 2 empatados no topo (5 e 5) e um com 2
const [tA, tB, tC] = sel3[c0]
await db.query(`insert into public.vote_tallies values (2, $1, $2, 5), (2, $1, $3, 5), (2, $1, $4, 2)`, [c0, tA, tB, tC])
// uma pessoa (X) em 1º lugar em duas categorias (p e q)
const rest = cats.filter((x) => x !== c0 && sel3[x]?.length)
let X = null, p = null, q = null
for (const a of rest)
  for (const b of rest)
    if (!X && a !== b) {
      const shared = sel3[a].find((id) => sel3[b].includes(id) && id !== tA && id !== tB)
      if (shared) [X, p, q] = [shared, a, b]
    }
ok(X !== null, 'cenário: há uma pessoa finalista em duas categorias')
await db.query(`insert into public.vote_tallies values (2, $1, $2, 7), (2, $3, $2, 6)`, [p, X, q])
// nas outras categorias: um vencedor claro e diferente de todos
const usedW = new Set([tA, tB, X])
const otherWinner = {}
for (const c of rest.filter((x) => x !== p && x !== q)) {
  const w = sel3[c].find((id) => !usedW.has(id))
  if (!w) continue // sem ninguém livre: esta categoria fica sem votos (sem vencedor)
  usedW.add(w)
  otherWinner[c] = w
  await db.query(`insert into public.vote_tallies values (2, $1, $2, 7)`, [c, w])
}
// em q, um segundo lugar livre (que sobe se X ficar com p)
const qSecond = sel3[q].find((id) => !usedW.has(id))
ok(!!qSecond, 'cenário: em q há um segundo lugar livre')
await db.query(`insert into public.vote_tallies values (2, $1, $2, 3)`, [q, qSecond])
await db.exec(`update public.event_settings set phase2_closes_at = now() - interval '1 minute', gala_at = now() where id`)

// o administrador normal só sabe que há 2 situações (1 empate + 1 pessoa repetida), sem nomes
await asUser(adminId)
let ovW = await val(`select public.admin_overview()`)
const xName = cands.find((c) => c.id === X).name
ok(ovW.issues === 2 && ovW.winner_ties.length === 0, `painel: 2 situações a resolver (${ovW.issues})`)
ok(!JSON.stringify(ovW).includes(X) && !JSON.stringify(ovW).includes(xName), 'o painel não revela quem está envolvido')
ok((await db.query(`select * from public.admin_results(2)`)).rows.length === 0, 'admin normal continua sem ver os resultados da 2ª fase')
ok(/SuperAdmin/.test(await errOf(`select public.superadmin_overview()`)), 'admin normal NÃO abre o ecrã do SuperAdmin')
ok(/SuperAdmin/.test(await errOf(`select public.superadmin_set_winner($1, $2)`, [c0, 'qualquer'])), 'admin normal NÃO escolhe vencedores')
ok(/does not exist|não existe/.test(await errOf(`select public.admin_set_winners($1, '[]'::jsonb)`, [c0])), 'a antiga escolha pelos administradores já não existe')
ok((await val(`select public.admin_gala_data()`)).error === 'issues', 'gala verdadeira fechada enquanto houver situações a resolver')
ok(/situação a resolver/.test(await errOf(`update public.event_settings set results_published = true where id`)), 'não deixa publicar com situações a resolver')
await asAnon('10.9.9.8')
ok(!!(await errOf(`select public.superadmin_overview()`)), 'anónimo NÃO abre o ecrã do SuperAdmin')
ok(!!(await errOf(`select public.winner_issues()`)), 'anónimo NÃO vê as situações')
await asUser(otherId)
ok(/SuperAdmin/.test(await errOf(`select public.superadmin_overview()`)), 'utilizador sem ser admin NÃO abre o ecrã do SuperAdmin')

// a pessoa de fora vê nomes e votos e resolve
await asUser(superId)
ok((await val(`select public.is_superadmin()`)) === true, 'SuperAdmin reconhecido')
let so = await val(`select public.superadmin_overview()`)
const kindsOf = (o) => o.issues.map((i) => i.kind).sort().join(',')
ok(so.ok === true && kindsOf(so) === 'multi,multi,tie', `SuperAdmin vê o empate e a pessoa repetida (${kindsOf(so)})`)
// ---- ecrã do Super Admin: nomes verdadeiros; a escolha é pela referência opaca (nunca pelo id)
{
  const json = JSON.stringify(so)
  ok(!cands.some((c) => json.includes(c.id)), 'o ecrã do Super Admin não recebe nenhum id verdadeiro')
  await asSuper()
  const al = (await db.query(`select first_name, last_name from public.resolver_aliases`)).rows
  const nFin = await val(`select count(distinct candidate_id)::int from public.finalists`)
  const words = new Set(cands.flatMap((c) => norm(c.name).split(' ')))
  await asUser(superId)
  ok(al.length === nFin, `todos os finalistas recebem logo um nome de substituição (${al.length} de ${nFin})`)
  ok(al.every((a) => !words.has(norm(a.first_name)) && !words.has(norm(a.last_name))), 'nenhuma palavra dos nomes de substituição existe nos nomes verdadeiros')
  ok(new Set(al.map((a) => a.first_name)).size === al.length && new Set(al.map((a) => a.last_name)).size === al.length, 'nenhum primeiro nome nem apelido se repete')
  {
    const shownNames = so.categories.flatMap((k) => k.finalists.map((f) => f.name))
    const aliasNames = new Set(al.map((a) => `${a.first_name} ${a.last_name}`))
    ok(shownNames.length > 0 && shownNames.every((n) => cands.some((c) => c.name === n)) && !shownNames.some((n) => aliasNames.has(n)),
      'o ecrã do Super Admin mostra os nomes verdadeiros (nunca os de substituição)')
  }
  const again = await val(`select public.superadmin_overview()`)
  const names = (o) => JSON.stringify(o.categories.flatMap((k) => k.finalists.map((f) => f.token + f.name)).sort())
  ok(names(again) === names(so), 'sair e voltar a entrar: as mesmas referências e os mesmos nomes')
  {
    // um candidato verdadeiro com uma palavra igual a um nome de substituição: esse nome é trocado sozinho
    await asSuper()
    const victim = (await db.query(`select candidate_id, first_name, last_name from public.resolver_aliases limit 1`)).rows[0]
    const ghost = await val(`insert into public.candidates (name, active) values ($1, false) returning id`, [`${victim.first_name} Teste`])
    await asUser(superId)
    const after = await val(`select public.superadmin_overview()`)
    await asSuper()
    const now = (await db.query(`select first_name, last_name from public.resolver_aliases where candidate_id = $1`, [victim.candidate_id])).rows[0]
    const others = (await db.query(`select count(*)::int n from public.resolver_aliases where candidate_id <> $1`, [victim.candidate_id])).rows[0].n
    await db.query(`delete from public.candidates where id = $1`, [ghost])
    await asUser(superId)
    ok(after.ok && now && now.first_name !== victim.first_name && others === al.length - 1, 'um nome real igual a um de substituição: só esse é trocado, automaticamente')
    so = after
  }
  const shown = new Set(so.categories.map((k) => k.category_id))
  ok([c0, p, q].every((c) => shown.has(c)), 'o ecrã mostra as categorias em conflito')
  const quiet = cats.filter((c) => !shown.has(c))
  ok(quiet.length >= 1, `categorias sem nada a ver com o conflito ficam escondidas (${quiet.length})`)
}
const tX = await tokOf(X, superId)
ok(
  so.issues.filter((i) => i.kind === 'multi').every((i) => i.token === tX) &&
    so.issues.filter((i) => i.kind === 'multi').map((i) => i.category_id).sort().join() === [p, q].sort().join(),
  'a pessoa repetida aparece nas duas categorias certas',
)
const k0 = so.categories.find((k) => k.category_id === c0)
ok(k0.finalists[0].votes === 5 && k0.finalists[1].votes === 5 && !k0.finalists.some((f) => f.is_winner), 'empate: nenhum vencedor até escolher')
r = await val(`select public.superadmin_set_winner($1, $2)`, [c0, 'referencia-inventada'])
ok(r.ok === false && /não é finalista/.test(r.error), 'não deixa escolher com uma referência inventada')
r = await val(`select public.superadmin_set_winner($1, $2)`, [c0, cands[19].id])
ok(r.ok === false && /não é finalista/.test(r.error), 'não deixa escolher com o id verdadeiro de uma pessoa')
const tokB = await tokOf(tB, superId)
so = await val(`select public.superadmin_set_winner($1, $2)`, [c0, tokB])
ok(so.ok === true && kindsOf(so) === 'multi,multi' && so.categories.find((k) => k.category_id === c0).finalists.find((f) => f.is_winner).token === tokB,
  'escolhe o vencedor do empate: fica só a pessoa repetida')
// conflito em cascata: em q, sobe alguém que já ganha outra categoria → aviso logo, e essa categoria já vinha no ecrã
const cascadeCat = Object.keys(otherWinner).find((c) => sel3[q].includes(otherWinner[c]))
if (cascadeCat) {
  ok(so.categories.some((k) => k.category_id === cascadeCat), 'a categoria que pode entrar por cascata já vem no ecrã')
  const tC = await tokOf(otherWinner[cascadeCat], superId)
  so = await val(`select public.superadmin_set_winner($1, $2)`, [q, tC])
  ok(so.issues.length === 2 && so.issues.every((i) => i.kind === 'multi' && i.token === tC), 'cascata: quem sobe e já ganha outra categoria é sinalizado logo')
  ok(!cands.some((c) => JSON.stringify(so).includes(c.id)), 'cascata: continua sem nenhum id verdadeiro')
}
const tQ2 = await tokOf(qSecond, superId)
so = await val(`select public.superadmin_set_winner($1, $2)`, [q, tQ2])
ok(so.ok === true && so.issues.length === 0 && so.categories.length === 0, 'X fica com p; em q sobe o seguinte: tudo resolvido, e o ecrã deixa de mostrar o que quer que seja')
so = await val(`select public.superadmin_set_winner($1, null)`, [q])
ok(kindsOf(so) === 'multi,multi', 'voltar ao mais votado faz reaparecer a situação')
so = await val(`select public.superadmin_set_winner($1, $2)`, [q, tQ2])
{
  // categoria sem nada a ver: o Super Admin não consegue mexer
  const free = Object.keys(otherWinner).find((c) => c !== cascadeCat)
  if (free) {
    const other = sel3[free].find((id) => id !== otherWinner[free])
    const tO = await tokOf(other, superId)
    r = await val(`select public.superadmin_set_winner($1, $2)`, [free, tO])
    ok(r.ok === false && /nenhuma situação/.test(r.error), 'numa categoria sem conflito, o Super Admin não consegue mudar o vencedor')
  }
}

// registo de decisões (auditoria): guardado, mas ninguém do site o consegue ler
await asSuper()
const audit = (await db.query(`select situacoes, escolha from public.winner_audit order by id`)).rows
const tieAudit = audit.find((a) => a.situacoes.some((s) => s.startsWith('Empate no 1º lugar')))
ok(audit.length >= 5 && tieAudit && /votos/.test(tieAudit.situacoes.join()) && /escolhido .* \(\d+ votos\)/.test(tieAudit.escolha), `registo guarda situações e escolhas (${audit.length} linhas)`)
ok(audit.some((a) => a.situacoes.some((s) => s.includes(' em 1º lugar em ') && s.includes(' e '))), 'registo descreve a pessoa em 1º em duas categorias')
{
  const last = (await db.query(`select classificacao from public.winner_audit order by id desc limit 1`)).rows[0].classificacao
  const all = last.categorias
  ok(all.length >= 5 && all.every((k) => Array.isArray(k.votos) && 'mais_votado' in k && 'vencedor' in k), `cada escolha guarda a fotografia de todas as categorias (${all.length})`)
  const changed = all.filter((k) => k.mais_votado && k.vencedor && k.mais_votado !== k.vencedor)
  ok(changed.length >= 1 && changed.every((k) => k.escolhido_pelo_super_admin), 'a fotografia mostra onde o vencedor não é o mais votado (e que foi escolha do Super Admin)')
}
for (const [who, id] of [['admin', adminId], ['Super Admin', superId]]) {
  await asUser(id)
  ok(!!(await errOf(`select * from public.winner_audit`)), `${who} NÃO lê o registo`)
  ok(!!(await errOf(`insert into public.winner_audit (escolha) values ('x')`)), `${who} NÃO escreve no registo`)
  ok(!!(await errOf(`select public.issues_text()`)), `${who} NÃO usa a função do registo`)
  ok(!!(await errOf(`select public.audit_snapshot()`)), `${who} NÃO usa a fotografia do registo`)
  ok(!!(await errOf(`select * from public.resolver_aliases`)), `${who} NÃO lê a correspondência dos nomes de substituição`)
  ok(!!(await errOf(`select public.resolver_ensure_aliases()`)), `${who} NÃO cria nomes de substituição diretamente`)
  ok(!!(await errOf(`select * from public.resolver_reach()`)), `${who} NÃO usa a função das categorias visíveis`)
}
await asAnon('10.9.9.7')
ok(!!(await errOf(`select * from public.winner_audit`)), 'anónimo NÃO lê o registo')
ok(!!(await errOf(`select * from public.resolver_aliases`)), 'anónimo NÃO lê a correspondência dos nomes de substituição')

// já sem situações: gala verdadeira e publicação
await asUser(adminId)
ok((await val(`select public.admin_overview()`)).issues === 0, 'painel: sem situações')
ok((await db.query(`select * from public.admin_results(2)`)).rows.length === 0, 'mesmo resolvido, o admin normal continua sem ver os resultados')
ok((await val(`select public.admin_gala_data()`)).error === 'superadmin', 'gala verdadeira: o admin normal precisa da palavra-passe do SuperAdmin')
await asUser(superId)
const gala = await val(`select public.admin_gala_data()`)
{
  await asSuper()
  const aliasNames = (await db.query(`select first_name || ' ' || last_name n from public.resolver_aliases`)).rows.map((x) => x.n)
  ok(gala.rows.length > 0 && gala.rows.every((x) => cands.some((c) => c.name === x.candidate_name)) && !gala.rows.some((x) => aliasNames.includes(x.candidate_name)),
    'a gala usa os nomes verdadeiros, nunca os de substituição')
}
await asUser(adminId)
const galaWin = (c) => gala.rows.filter((x) => x.category_id === c && x.is_winner).map((x) => x.candidate_id)
ok(
  gala.ok === true && galaWin(c0).join() === tB && galaWin(p).join() === X && galaWin(q).join() === qSecond && [c0, p, q, ...Object.keys(otherWinner)].every((c) => galaWin(c).length === 1),
  'gala verdadeira no dia da gala: um vencedor por categoria, os escolhidos',
)
await asSuper()
await db.exec(`update public.event_settings set gala_at = now() + interval '1 day' where id`)
await asUser(adminId)
ok((await val(`select public.admin_gala_data()`)).error === 'before_gala', 'antes do dia da gala, a gala verdadeira não abre')
await asSuper()
await db.exec(`update public.event_settings set gala_at = now() where id`)
await asUser(superId)
ok((await val(`select public.superadmin_publish_results()`)).ok === true, 'resolvido: o SuperAdmin publica')
await asSuper()
ok((await val(`select count(*)::int from public.resolver_aliases`)) === 0, 'ao publicar, os nomes de substituição são apagados')
await asUser(superId)
await asSuper()
{
  const pubRow = (await db.query(`select escolha, classificacao from public.winner_audit order by id desc limit 1`)).rows[0]
  ok(pubRow.escolha === 'Resultados publicados' && pubRow.classificacao.categorias.length >= 5, 'na publicação fica a fotografia final de todas as categorias')
}
await asUser(superId)
await asUser(adminId)
ok((await val(`select public.admin_gala_data()`)).ok === true, 'depois de publicar, a gala abre para qualquer admin')
await asAnon('10.9.9.9')
const pubW = await val(`select public.get_public_results()`)
const pubWin = (c) => pubW.categories.find((k) => k.category_id === c).finalists.filter((f) => f.winner)
ok(pubWin(c0).length === 1 && pubWin(q).length === 1 && pubWin(p).length === 1, 'página pública: um vencedor por categoria')
await asUser(superId)
ok(/publicados/.test((await val(`select public.superadmin_set_winner($1, $2)`, [c0, tA])).error), 'depois de publicar, os vencedores ficam fechados')
ok(/publicados/.test((await val(`select public.superadmin_overview()`)).error), 'depois de publicar, o ecrã do SuperAdmin fecha')
await asUser(adminId)
ok((await db.query(`select * from public.admin_results(2)`)).rows.length > 0, 'depois de publicar, os administradores veem os resultados')
await asSuper()
await db.exec(`update public.event_settings set results_published = false where id`)

// =============================================================================
// ---- tipos de categoria: Todas as fases, Apenas 2ª fase e Prémio secreto
// =============================================================================
console.log('\n— Tipos de categoria —')
await asUser(adminId)
ok(
  /tipo da categoria/.test(await errOf(`update public.categories set kind = 'phase2' where id = $1`, [cats[5]])),
  'com a 1ª fase já aberta, o tipo de uma categoria não pode ser mudado',
)
const cDefault = await val(`insert into public.categories (slug, name, sort_order) values ('teste-omissao', 'Prémio Por Omissão', 50) returning kind`)
ok(cDefault === 'all', 'uma categoria nova é "Todas as fases" por omissão')
await db.exec(`delete from public.categories where slug = 'teste-omissao'`)

// recomeço limpo: antes da 1ª fase, sem votos nem finalistas
await asSuper()
await db.exec(`
  delete from public.vote_tallies where true;
  delete from public.vote_participation where true;
  delete from public.voting_sessions where true;
  delete from public.finalists where true;
  update public.event_settings set phase1_opens_at = now() + interval '1 day', phase1_closes_at = now() + interval '2 days',
    phase2_opens_at = now() + interval '3 days', phase2_closes_at = null, gala_at = null, results_published = false,
    finalists_confirmed = false, finalists_confirmed_at = null where id;
`)
await asUser(adminId)
ok((await val(`select public.admin_overview()`)).phase === 'pre_voting', 'cenário limpo antes da 1ª fase')
const P = await val(
  `insert into public.categories (slug, name, description, icon, sort_order, kind) values ('so-2a', 'Prémio Só 2ª Fase', 'Teste', 'star', 1, 'phase2') returning id`,
)
const S = await val(
  `insert into public.categories (slug, name, description, icon, sort_order, kind, secret_winner) values ('secreto', 'Prémio Secreto Teste', 'Surpresa', 'crown', 1, 'secret', '  Maria   da Silva ') returning id`,
)
ok((await val(`select secret_winner from public.categories where id = $1`, [S])) === 'Maria da Silva', 'nome do vencedor secreto fica arrumado (espaços)')
ok(!(await errOf(`update public.categories set kind = 'phase2' where id = $1`, [cats[5]])), 'antes da 1ª fase, o tipo pode ser mudado')
await db.query(`update public.categories set kind = 'all', secret_winner = 'Não Devia' where id = $1`, [cats[5]])
ok((await val(`select secret_winner from public.categories where id = $1`, [cats[5]])) === null, 'só os prémios secretos guardam um vencedor escrito à mão')

// pessoas da categoria "Apenas 2ª fase": de 2 a 8, ativas
const ids = (a, b) => JSON.stringify(cands.slice(a, b).map((x) => x.id))
r = await val(`select public.admin_set_eligible($1, $2::jsonb)`, [P, ids(0, 1)])
ok(r.ok === false && /entre 2 e 8/.test(r.error), 'recusa 1 pessoa na "Apenas 2ª fase"')
r = await val(`select public.admin_set_eligible($1, $2::jsonb)`, [P, ids(0, 9)])
ok(r.ok === false && /entre 2 e 8/.test(r.error), 'recusa 9 pessoas na "Apenas 2ª fase"')
r = await val(`select public.admin_set_eligible($1, $2::jsonb)`, [cats[0], ids(0, 3)])
ok(r.ok === false, 'não deixa escolher pessoas numa categoria "Todas as fases"')
await db.query(`update public.candidates set active = false where id = $1`, [cands[19].id])
r = await val(`select public.admin_set_eligible($1, $2::jsonb)`, [P, ids(17, 20)])
ok(r.ok === false && /ativas/.test(r.error), 'só aceita pessoas ativas da lista de candidatos')
await db.query(`update public.candidates set active = true where id = $1`, [cands[19].id])
r = await val(`select public.admin_set_eligible($1, $2::jsonb)`, [P, ids(10, 18)])
ok(r.ok === true, 'aceita 8 pessoas (o máximo)')
r = await val(`select public.admin_set_eligible($1, $2::jsonb)`, [P, ids(10, 17)])
ok(r.ok === true, 'aceita 7 pessoas e substitui a lista anterior')
const lc = (await db.query(`select * from public.admin_list_categories()`)).rows
ok(
  lc.findIndex((c) => c.id === P) > lc.findLastIndex((c) => c.kind === 'all') && lc[lc.length - 1].id === S,
  'ordem por grupos: Todas as fases, depois Apenas 2ª fase, depois Prémios secretos',
)
ok(lc.find((c) => c.id === P).eligible.length === 7 && lc.find((c) => c.id === S).secret_winner === 'Maria da Silva', 'painel recebe as pessoas e o vencedor secreto')

// quem não é administrador não chega a nada disto
await asAnon('10.20.0.1')
for (const sql of [`select * from public.category_eligible`, `select * from public.admin_list_categories()`]) {
  let denied = false
  try {
    denied = (await db.query(sql)).rows.length === 0
  } catch {
    denied = true
  }
  ok(denied, `visitante não acede: ${sql.slice(14, 50)}`)
}
ok(!!(await errOf(`select public.admin_set_eligible($1, '[]'::jsonb)`, [P])), 'visitante não muda as pessoas')
await asUser(otherId)
ok(!!(await errOf(`select * from public.admin_list_categories()`)), 'utilizador sem ser admin é recusado')

// antes e durante a 1ª fase: nem a "Apenas 2ª fase" nem o prémio secreto existem para o público
await asAnon('10.20.0.2')
st = await val(`select public.get_public_state()`)
ok(st.categories.length === 6 && !JSON.stringify(st).includes('Prémio Só 2ª Fase') && !JSON.stringify(st).includes('Secreto'), 'antes da 1ª fase: público só vê as "Todas as fases"')
await asSuper()
await db.exec(`update public.event_settings set phase1_opens_at = now() - interval '1 hour' where id`)
await asUser(adminId)
ok(/tipo da categoria/.test(await errOf(`update public.categories set kind = 'all' where id = $1`, [P])), 'com a 1ª fase aberta, o tipo fica fechado')
ok(!(await errOf(`update public.categories set secret_winner = 'Maria Da Silva' where id = $1`, [S])), 'o vencedor secreto pode ser mudado durante a votação')
r = await val(`select public.admin_set_eligible($1, $2::jsonb)`, [P, ids(10, 17)])
ok(r.ok === true, 'as pessoas da "Apenas 2ª fase" podem ser mudadas durante a 1ª fase')
await asAnon('10.20.0.3')
st = await val(`select public.get_public_state()`)
ok(
  st.phase === 'phase1' && st.categories.length === 6 && st.categories.every((c) => c.kind === 'all') && !JSON.stringify(st).includes('Maria'),
  'na 1ª fase: público só vê as "Todas as fases" (nada do prémio secreto)',
)
const allCats = st.categories.map((c) => c.id)
s = await val(`select public.start_voting_session('1011')`)
const b1 = (list) => JSON.stringify(list.map((c, i) => ({ category_id: c, candidate_id: cands[i].id })))
r = await val(`select public.submit_ballot($1, $2::jsonb)`, [s.token, b1([...allCats.slice(0, 5), P])])
ok(r.ok === false && r.error === 'invalid_ballot', '1ª fase: voto na "Apenas 2ª fase" é recusado')
r = await val(`select public.submit_ballot($1, $2::jsonb)`, [s.token, b1([...allCats, P])])
ok(r.ok === false && r.error === 'invalid_ballot', '1ª fase: boletim com categoria a mais é recusado')
r = await val(`select public.submit_ballot($1, $2::jsonb)`, [s.token, b1([...allCats.slice(0, 5), S])])
ok(r.ok === false && r.error === 'invalid_ballot', '1ª fase: voto no prémio secreto é recusado')
r = await val(`select public.submit_ballot($1, $2::jsonb)`, [s.token, b1(allCats)])
ok(r.ok === true, '1ª fase: boletim só com as "Todas as fases" é aceite')
ok((await val(`select public.get_public_results()`)).published === false, 'resultados continuam privados')

// fecho da 1ª fase: a "Apenas 2ª fase" aparece (em último), o secreto continua escondido
await asSuper()
for (const c of allCats) for (let k = 0; k < 6; k++) await db.query(`insert into public.vote_tallies values (1, $1, $2, $3) on conflict do nothing`, [c, cands[k].id, 30 - k])
await db.exec(`update public.event_settings set phase1_closes_at = now() - interval '2 minutes', phase2_opens_at = now() - interval '1 minute' where id`)
await asAnon('10.20.0.4')
st = await val(`select public.get_public_state()`)
ok(
  st.phase === 'counting' && st.categories.length === 7 && st.categories[6].id === P && st.categories[6].kind === 'phase2' && !JSON.stringify(st).includes('Secreto'),
  'depois do fecho da 1ª fase: a "Apenas 2ª fase" aparece em último; o secreto não',
)
await asUser(adminId)
const prp = (await db.query(`select * from public.admin_finalist_proposal()`)).rows
ok(!prp.some((p) => p.category_id === P || p.category_id === S), 'a proposta de finalistas só tem as "Todas as fases"')
const selK = {}
for (const c of allCats) selK[c] = prp.filter((p) => p.category_id === c).slice(0, 5).map((p) => p.candidate_id)
// com só 1 pessoa ativa na "Apenas 2ª fase", não aprova
r = await val(`select public.admin_set_eligible($1, $2::jsonb)`, [P, ids(10, 12)])
await db.query(`update public.candidates set active = false where id = $1`, [cands[11].id])
r = await val(`select public.admin_set_finalists($1::jsonb)`, [JSON.stringify(selK)])
ok(r.ok === false && /apenas 2ª fase/.test(r.error), 'não aprova com menos de 2 pessoas ativas na "Apenas 2ª fase"')
await db.query(`update public.candidates set active = true where id = $1`, [cands[11].id])
r = await val(`select public.admin_set_eligible($1, $2::jsonb)`, [P, ids(10, 17)])
await db.query(`update public.candidates set active = false where id = $1`, [cands[16].id])
r = await val(`select public.admin_set_finalists($1::jsonb)`, [JSON.stringify(selK)])
ok(r.ok === true, 'aprovação: as "Todas as fases" pela seleção e a "Apenas 2ª fase" pelas pessoas escolhidas')
await db.query(`update public.candidates set active = true where id = $1`, [cands[16].id])
const finP = (await db.query(`select candidate_id from public.finalists where category_id = $1`, [P])).rows.map((x) => x.candidate_id).sort()
ok(JSON.stringify(finP) === JSON.stringify(cands.slice(10, 16).map((x) => x.id).sort()), 'finalistas da "Apenas 2ª fase" = as 6 pessoas ativas (a desativada fica de fora)')
ok((await val(`select count(*)::int from public.finalists where category_id = $1`, [S])) === 0, 'o prémio secreto não tem finalistas')

// depois da aprovação: a lista fecha e não se criam novas "Apenas 2ª fase"
r = await val(`select public.admin_set_eligible($1, $2::jsonb)`, [P, ids(0, 3)])
ok(r.ok === false && /já foram aprovados/.test(r.error), 'depois da aprovação, as pessoas da "Apenas 2ª fase" ficam fechadas')
ok(
  /já foram aprovados/.test(await errOf(`insert into public.categories (slug, name, kind) values ('tarde', 'Prémio Tarde', 'phase2')`)),
  'depois da aprovação, não se cria uma "Apenas 2ª fase"',
)
ok(
  /não tem finalistas/.test(await errOf(`update public.categories set active = true where id = $1`, [cx])),
  'depois da aprovação, uma categoria sem finalistas não pode ser ativada (partiria o voto na 2ª fase)',
)
ok(!(await errOf(`update public.categories set active = false where id = $1`, [P])), 'a "Apenas 2ª fase" pode ser desativada como as outras')
ok(!(await errOf(`update public.categories set active = true where id = $1`, [P])), 'e voltar a ser ativada (tem finalistas)')

// 2ª fase: a "Apenas 2ª fase" entra no boletim; o secreto nunca
await asAnon('10.20.0.5')
st = await val(`select public.get_public_state()`)
ok(st.phase === 'phase2' && st.categories.length === 7 && st.categories[6].id === P, `2ª fase aberta com 7 categorias (${st.phase})`)
s = await val(`select public.start_voting_session('1012')`)
ok(s.ok === true && s.finalists.filter((f) => f.category_id === P).length === 6, 'na 2ª fase aparecem as 6 pessoas da "Apenas 2ª fase"')
const b2 = (withP, extra) =>
  JSON.stringify([
    ...allCats.map((c) => ({ category_id: c, candidate_id: selK[c][0] })),
    ...(withP ? [{ category_id: P, candidate_id: finP[0] }] : []),
    ...(extra ? [extra] : []),
  ])
r = await val(`select public.submit_ballot($1, $2::jsonb)`, [s.token, b2(false)])
ok(r.ok === false && r.error === 'invalid_ballot', '2ª fase: boletim sem a "Apenas 2ª fase" é recusado')
r = await val(`select public.submit_ballot($1, $2::jsonb)`, [s.token, b2(true, { category_id: S, candidate_id: cands[0].id })])
ok(r.ok === false && r.error === 'invalid_ballot', '2ª fase: voto no prémio secreto é recusado')
r = await val(`select public.submit_ballot($1, $2::jsonb)`, [s.token, JSON.stringify([...JSON.parse(b2(false)), { category_id: P, candidate_id: cands[0].id }])])
ok(r.ok === false && r.error === 'invalid_ballot', '2ª fase: voto em quem não foi escolhido na "Apenas 2ª fase" é recusado')
r = await val(`select public.submit_ballot($1, $2::jsonb)`, [s.token, b2(true)])
ok(r.ok === true, '2ª fase: boletim com as 7 categorias é aceite')

// gala e publicação: o prémio secreto precisa do vencedor escrito
await asSuper()
await db.exec(`update public.event_settings set phase2_closes_at = now() - interval '1 minute', gala_at = now() where id`)
await asUser(adminId)
const S2 = await val(`insert into public.categories (slug, name, sort_order, kind) values ('secreto-2', 'Segundo Secreto', 2, 'secret') returning id`)
let ovS = await val(`select public.admin_overview()`)
ok(JSON.stringify(ovS.secret_missing) === JSON.stringify([S2]) && ovS.winner_ties.length === 0, 'painel sinaliza o prémio secreto sem vencedor escrito')
const pubErr = await errOf(`update public.event_settings set results_published = true where id`)
ok(/prémio secreto|situação a resolver/.test(pubErr ?? ''), 'não deixa publicar com um prémio secreto sem vencedor')
await db.query(`update public.categories set secret_winner = 'João Convidado' where id = $1`, [S2])
ovS = await val(`select public.admin_overview()`)
ok(ovS.secret_missing.length === 0, 'com o vencedor escrito, o aviso desaparece')
ok(await resolveAll(), 'SuperAdmin deixa um vencedor diferente em cada categoria')
// o vencedor de uma categoria votada é também o vencedor escrito de um prémio secreto
await asUser(superId)
await val(`select public.superadmin_set_winner($1, null)`, [P]) // volta ao mais votado
// o nome verdadeiro de quem ganha P (lido como dono da base de dados: o ecrã do Super Admin nunca o mostra)
await asSuper()
const winP = {
  name: await val(
    `select c.name from public.category_winners() w join public.candidates c on c.id = w.candidate_id where w.category_id = $1 and w.is_winner`,
    [P],
  ),
}
await asUser(adminId)
await db.query(`update public.categories set secret_winner = $2 where id = $1`, [S2, winP.name.toUpperCase()])
ok((await val(`select public.admin_overview()`)).issues === 0, 'quem ganha um prémio secreto e também uma categoria votada NÃO gera situação (escrito à mão)')
await asUser(superId)
ok((await val(`select public.superadmin_overview()`)).issues.length === 0, 'o Super Admin também não vê nenhuma situação')
await asUser(adminId)
ok((await val(`select public.admin_gala_data()`)).error !== 'issues', 'a gala não fica bloqueada por isso')
await asUser(adminId)
await db.query(`update public.categories set secret_winner = 'João Convidado' where id = $1`, [S2])
ok(await resolveAll(), 'tudo resolvido outra vez')
await asUser(superId)
ok((await val(`select public.superadmin_publish_results()`)).ok === true, 'publica com os prémios secretos preenchidos')
await asUser(adminId)
await asAnon('10.20.0.6')
const pubK = await val(`select public.get_public_results()`)
const kinds = pubK.categories.map((c) => c.kind).join(',')
ok(kinds === 'all,all,all,all,all,all,phase2,secret,secret', `resultados pela ordem dos grupos (${kinds})`)
const sk = pubK.categories.filter((c) => c.kind === 'secret')
ok(
  sk[0].finalists.length === 1 && sk[0].finalists[0].name === 'Maria Da Silva' && sk[0].finalists[0].winner && sk[1].finalists[0].name === 'João Convidado',
  'prémios secretos aparecem nos prémios com o vencedor escrito à mão',
)
ok(pubK.categories.find((c) => c.kind === 'phase2').finalists.filter((f) => f.winner).length === 1, 'a "Apenas 2ª fase" tem o seu vencedor')
st = await val(`select public.get_public_state()`)
ok(st.categories.length === 9 && st.categories[8].kind === 'secret', 'depois de publicar, os prémios secretos aparecem também nos prémios da noite')
await asUser(adminId)
ok(/publicados/.test(await errOf(`update public.categories set secret_winner = 'Outra Pessoa' where id = $1`, [S])), 'depois de publicar, o prémio secreto fica fechado')
ok(/publicados/.test(await errOf(`delete from public.categories where id = $1`, [S])), 'depois de publicar, o prémio secreto não pode ser apagado')
ok(!(await errOf(`update public.categories set sort_order = 3 where id = $1`, [S])), 'mudar a ordem continua a ser possível')
await asSuper()
await db.exec(`update public.event_settings set results_published = false where id`)

console.log(failures ? `\n${failures} FALHA(S)` : '\nTodos os testes passaram.')
process.exit(failures ? 1 : 0)
