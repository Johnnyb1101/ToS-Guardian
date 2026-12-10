-- Reviewed, one-time installation in the selected private release database only.
-- psql -X -v ON_ERROR_STOP=1 -v expected_database=... -v expected_installer=...
--      -v packet_sha256=<independently verified sealed packet digest> -f this-file
-- The fresh login has no password until the DBA provisions its independent credential.
\set ON_ERROR_STOP on
begin;
set local search_path = pg_catalog;
select set_config('tos_private.expected_database', :'expected_database', true),
       set_config('tos_private.expected_installer', :'expected_installer', true),
       set_config('tos_private.packet_sha256', :'packet_sha256', true);

do $preflight$
begin
  if current_database() <> current_setting('tos_private.expected_database') or
     current_user <> current_setting('tos_private.expected_installer') or session_user <> current_user or
     current_setting('tos_private.packet_sha256') !~ '^[0-9a-f]{64}$' or
     to_regnamespace('tos_release_control') is not null then
    raise exception 'Private bootstrap installation target or pin refused';
  end if;
end $preflight$;

create role tos_govuk_owner_activation_writer login noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
create schema tos_govuk_owner_activation;
revoke all on schema tos_govuk_owner_activation from public;
create table tos_govuk_owner_activation.approval (
  singleton boolean primary key check (singleton),
  db name not null,
  packet_sha256 text not null check (packet_sha256 ~ '^[0-9a-f]{64}$')
);
revoke all on table tos_govuk_owner_activation.approval from public;
insert into tos_govuk_owner_activation.approval
values (true, current_database(), current_setting('tos_private.packet_sha256'));

-- Neither the connector login nor the writer receives the native invoker, table privileges
-- or the ability to choose the packet pin. The definer must already have the native rights.
create function tos_govuk_owner_activation.apply(packet_text text)
returns jsonb language plpgsql security definer set search_path = pg_catalog, pg_temp set row_security = off as $apply$
declare
  target constant text := 'production-govuk-owner';
  target_hash constant text := 'e0adb4c690c7644dd00bcfb4624d5191af9a11b2bdd40820446d843f8fcaf8af';
  packet jsonb;
  auth jsonb;
  release jsonb;
  audit_event jsonb;
  result jsonb;
begin
  if session_user <> 'tos_govuk_owner_activation_writer' or pg_my_temp_schema() <> 0 or
     not exists (select from pg_roles where rolname = session_user and rolcanlogin and
       not (rolsuper or rolbypassrls or rolinherit or rolcreaterole or rolcreatedb or rolreplication)) or
     exists (select from pg_auth_members where member = (session_user::regrole)::oid) or
     to_regnamespace('tos_release_control') is not null or packet_text is null or
     octet_length(packet_text) > 65536 or
     not exists (select from tos_govuk_owner_activation.approval where singleton and db = current_database()
                 and packet_sha256 = encode(sha256(convert_to(packet_text,'UTF8')), 'hex')) then
    raise exception 'Unapproved private activation';
  end if;

  -- Pin the two invoker bodies from proxy 6b818e7. Refuse a changed or older bootstrap.
  if (select count(*) from pg_proc p join pg_language l on l.oid = p.prolang
      join (values
         ('public.prepare_learning_release(jsonb,text)'::regprocedure, '8b37bdcbb2f0b7b8c2f3ad49d62a440f453b4432de6d055c494ee112a2bc831b'),
         ('public.activate_learning_release(text,jsonb,text,jsonb,text,text,bigint,text,jsonb,text)'::regprocedure, '0ac080734655c98ba2e06792434b3f6d6db07e71f4996835ed43efc8253b1361')
      ) expected(routine, hash) on expected.routine = p.oid
      where not p.prosecdef and l.lanname = 'plpgsql' and p.proconfig = array['search_path=pg_catalog, public']
        and encode(sha256(convert_to(replace(p.prosrc, E'\r\n', E'\n'), 'UTF8')), 'hex') = expected.hash) <> 2 then
    raise exception 'Unexpected private activation dependencies';
  end if;

  packet := packet_text::jsonb;
  auth := (packet->>'authorization')::jsonb;
  release := (packet->>'config')::jsonb || jsonb_build_object('configHash',target_hash);
  audit_event := (packet->>'event')::jsonb;
  if auth->'payload'->>'environment' is distinct from target or
     auth->'payload'->>'configHash' is distinct from target_hash or
     auth->'payload'->>'kind' is distinct from 'baseline-bootstrap' or
     auth->'payload'->>'action' is distinct from 'activate' or
     auth->'payload'->'expectedGeneration' is distinct from '0'::jsonb or
     auth->'payload'->'expectedHeadHash' is distinct from 'null'::jsonb or
     auth->'payload'->'expectedConfigHash' is distinct from 'null'::jsonb then
    raise exception 'Invalid private bootstrap binding';
  end if;
  result := public.activate_learning_release(target, release, packet->>'config',
     auth, encode(sha256(convert_to(packet->>'authorization','UTF8')), 'hex'), packet->>'authorization',
     0::bigint, null::text, audit_event, packet->>'eventBody');
  if result->>'status' in ('activated','already-applied') then
    -- The native RPC returns an immutable historical receipt on retries. Confirm it
    -- still names the live, unhalted private state while holding the transaction locks.
    perform 1 from public.learning_active_releases where environment = target and generation = 1
      and config_hash = target_hash and head_hash = audit_event->>'hash' and not halted for share;
    if not found then raise exception 'Private pointer differs from committed receipt'; end if;
    lock table public.learning_guard in share mode;
    if exists (select from public.learning_guard where key = 'halt' and value->'halted' = 'true'::jsonb) or
       result->'event' is distinct from audit_event or
       not exists (select from public.learning_release_events where environment = target and generation = 1
                   and event_hash = audit_event->>'hash' and learning_release_events.event = result->'event') then
      raise exception 'Private activation halted or audit record changed';
    end if;
  end if;
  return result;
end $apply$;

revoke all on function tos_govuk_owner_activation.apply(text) from public;
grant usage on schema tos_govuk_owner_activation to tos_govuk_owner_activation_writer;
grant execute on function tos_govuk_owner_activation.apply(text) to tos_govuk_owner_activation_writer;

do $privileges$
declare
  writer constant name := 'tos_govuk_owner_activation_writer';
  relation regclass;
begin
  -- Database-level default grants can name ordinary application roles explicitly.
  -- A public-schema ACL revocation alone would leave those grants in place.
  if exists (select from pg_class c cross join lateral aclexplode(c.relacl) a
             where c.oid = 'tos_govuk_owner_activation.approval'::regclass and a.grantee <> c.relowner) or
     exists (select from pg_namespace n cross join lateral aclexplode(n.nspacl) a
             where n.nspname = 'tos_govuk_owner_activation' and a.grantee <> n.nspowner
               and (a.grantee <> writer::regrole or a.privilege_type <> 'USAGE' or a.is_grantable)) or
     exists (select from pg_proc p cross join lateral aclexplode(p.proacl) a
             where p.oid = 'tos_govuk_owner_activation.apply(text)'::regprocedure and a.grantee <> p.proowner
               and (a.grantee <> writer::regrole or a.privilege_type <> 'EXECUTE' or a.is_grantable)) then
    raise exception 'Private installation inherited unexpected default privileges';
  end if;
  foreach relation in array array['tos_govuk_owner_activation.approval'::regclass,
      'public.learning_releases'::regclass, 'public.learning_active_releases'::regclass,
      'public.learning_release_events'::regclass, 'public.learning_release_consumptions'::regclass,
      'public.learning_guard'::regclass, 'public.site_database'::regclass] loop
    if has_any_column_privilege(writer, relation, 'INSERT,UPDATE,REFERENCES') or
       has_table_privilege(writer, relation, 'DELETE,TRUNCATE,TRIGGER,MAINTAIN') then
      raise exception 'Writer already has unscoped table privileges';
    end if;
  end loop;
  if has_function_privilege(writer,'public.prepare_learning_release(jsonb,text)','EXECUTE') or
     has_function_privilege(writer,'public.set_learning_release_halt(text,boolean)','EXECUTE') or
     has_function_privilege(writer,'public.activate_learning_release(text,jsonb,text,jsonb,text,text,bigint,text,jsonb,text)','EXECUTE') or
     has_schema_privilege(writer,'tos_govuk_owner_activation','CREATE') or
     has_schema_privilege(writer,'public','CREATE') then
    raise exception 'Writer already has unscoped release privileges';
  end if;
end $privileges$;
commit;
