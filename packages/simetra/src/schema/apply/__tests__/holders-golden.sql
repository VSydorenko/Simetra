function:public.global_role_assignments_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.global_role_assignments_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['authenticator', 'pgbouncer', 'supabase_admin', 'supabase_auth_admin', 'supabase_etl_admin', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin', 'supabase_storage_admin']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.team_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid
   AND s.scope = a.team_id
   AND s.member = a.subject
  LEFT JOIN public.team_roles c
    ON c.team_id = a.team_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.team_id AS scope_key
FROM public.team_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'global', NULL::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006008'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.global_role_assignments_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.global_role_assignments_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['simetra_auth']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'global', NULL::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.global_roles_delta_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.global_roles_delta_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['authenticator', 'pgbouncer', 'supabase_admin', 'supabase_auth_admin', 'supabase_etl_admin', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin', 'supabase_storage_admin']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.team_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid
   AND s.scope = a.team_id
   AND s.member = a.subject
  LEFT JOIN public.team_roles c
    ON c.team_id = a.team_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.team_id AS scope_key
FROM public.team_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'global', NULL::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006008'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.global_roles_delta_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.global_roles_delta_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['simetra_auth']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'global', NULL::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.global_roles_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.global_roles_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['authenticator', 'pgbouncer', 'supabase_admin', 'supabase_auth_admin', 'supabase_etl_admin', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin', 'supabase_storage_admin']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.team_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid
   AND s.scope = a.team_id
   AND s.member = a.subject
  LEFT JOIN public.team_roles c
    ON c.team_id = a.team_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.team_id AS scope_key
FROM public.team_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'global', NULL::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006008'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.global_roles_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.global_roles_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['simetra_auth']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'global', NULL::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.org_member_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.org_member_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['authenticator', 'pgbouncer', 'supabase_admin', 'supabase_auth_admin', 'supabase_etl_admin', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin', 'supabase_storage_admin']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights'), ('scopes'), ('values')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.team_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid
   AND s.scope = a.team_id
   AND s.member = a.subject
  LEFT JOIN public.team_roles c
    ON c.team_id = a.team_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.team_id AS scope_key
FROM public.team_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'global', NULL::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006008'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'scopes') THEN
    INSERT INTO simetra.rights_tx_scopes (xid, scope_kind_id, scope, member, catalog)
    SELECT txid_current(), s.scope_kind_id, s.scope, s.member, s.catalog FROM simetra.rights_my_scopes_live() s WHERE s.scope IS NOT NULL AND s.member IS NOT NULL;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'scopes', v_actor);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'values') THEN
    INSERT INTO simetra.rights_tx_values (xid, dimension_id, value)
    SELECT txid_current(), d.dimension_id, d.value FROM (SELECT '00000000-0000-4000-8000-000000006060'::uuid AS dimension_id, v.value FROM simetra.rights_dimension_values_live('00000000-0000-4000-8000-000000006060'::uuid) AS v(value)) d;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'values', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.org_member_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.org_member_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['simetra_auth']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights'), ('scopes'), ('values')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'global', NULL::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'scopes') THEN
    INSERT INTO simetra.rights_tx_scopes (xid, scope_kind_id, scope, member, catalog)
    SELECT txid_current(), s.scope_kind_id, s.scope, s.member, s.catalog FROM simetra.rights_my_scopes_live() s WHERE s.scope IS NOT NULL AND s.member IS NOT NULL;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'scopes', v_actor);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'values') THEN
    INSERT INTO simetra.rights_tx_values (xid, dimension_id, value)
    SELECT txid_current(), d.dimension_id, d.value FROM (SELECT '00000000-0000-4000-8000-000000006060'::uuid AS dimension_id, v.value FROM simetra.rights_dimension_values_live('00000000-0000-4000-8000-000000006060'::uuid) AS v(value)) d;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'values', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.org_role_assignments_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.org_role_assignments_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['authenticator', 'pgbouncer', 'supabase_admin', 'supabase_auth_admin', 'supabase_etl_admin', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin', 'supabase_storage_admin']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.team_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid
   AND s.scope = a.team_id
   AND s.member = a.subject
  LEFT JOIN public.team_roles c
    ON c.team_id = a.team_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.team_id AS scope_key
FROM public.team_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'global', NULL::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006008'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.org_role_assignments_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.org_role_assignments_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['authenticator', 'pgbouncer', 'supabase_admin', 'supabase_auth_admin', 'supabase_etl_admin', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin', 'supabase_storage_admin']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
  FROM public.role_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
   AND k.key = src.role_key
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.member = src.member_id
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
   AND k.key = src.role_key
  WHERE src.member_id = (SELECT simetra.current_user_id())
    AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = src.member_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = src.member_id AND f.scope_kind_id IS NULL))
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id
UNION ALL
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.level = x.source_level
 AND r.level_id IS NOT DISTINCT FROM x.source_level_id
WHERE x.storage = 'source') t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = m.user_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = m.user_id AND f.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid AND f.scope = m.org_id))
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.org_role_assignments_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.org_role_assignments_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['authenticator', 'pgbouncer', 'supabase_admin', 'supabase_auth_admin', 'supabase_etl_admin', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin', 'supabase_storage_admin']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
  FROM public.role_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
   AND k.key = src.role_key
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.member = src.member_id
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
   AND k.key = src.role_key
  WHERE src.member_id = (SELECT simetra.current_user_id())
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id
UNION ALL
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.level = x.source_level
 AND r.level_id IS NOT DISTINCT FROM x.source_level_id
WHERE x.storage = 'source') t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.org_role_assignments_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.org_role_assignments_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['simetra_auth']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'global', NULL::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.org_role_assignments_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.org_role_assignments_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['simetra_auth']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
  FROM public.role_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
   AND k.key = src.role_key
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.member = src.member_id
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
   AND k.key = src.role_key
  WHERE src.member_id = (SELECT simetra.current_user_id())
    AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = src.member_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = src.member_id AND f.scope_kind_id IS NULL))
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id
UNION ALL
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.level = x.source_level
 AND r.level_id IS NOT DISTINCT FROM x.source_level_id
WHERE x.storage = 'source') t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = m.user_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = m.user_id AND f.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid AND f.scope = m.org_id))
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.org_roles_delta_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.org_roles_delta_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['authenticator', 'pgbouncer', 'supabase_admin', 'supabase_auth_admin', 'supabase_etl_admin', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin', 'supabase_storage_admin']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.team_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid
   AND s.scope = a.team_id
   AND s.member = a.subject
  LEFT JOIN public.team_roles c
    ON c.team_id = a.team_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.team_id AS scope_key
FROM public.team_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'global', NULL::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006008'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.org_roles_delta_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.org_roles_delta_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['authenticator', 'pgbouncer', 'supabase_admin', 'supabase_auth_admin', 'supabase_etl_admin', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin', 'supabase_storage_admin']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
  FROM public.role_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
   AND k.key = src.role_key
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.member = src.member_id
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
   AND k.key = src.role_key
  WHERE src.member_id = (SELECT simetra.current_user_id())
    AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = src.member_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = src.member_id AND f.scope_kind_id IS NULL))
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id
UNION ALL
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.level = x.source_level
 AND r.level_id IS NOT DISTINCT FROM x.source_level_id
WHERE x.storage = 'source') t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = m.user_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = m.user_id AND f.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid AND f.scope = m.org_id))
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.org_roles_delta_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.org_roles_delta_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['authenticator', 'pgbouncer', 'supabase_admin', 'supabase_auth_admin', 'supabase_etl_admin', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin', 'supabase_storage_admin']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
  FROM public.role_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
   AND k.key = src.role_key
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.member = src.member_id
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
   AND k.key = src.role_key
  WHERE src.member_id = (SELECT simetra.current_user_id())
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id
UNION ALL
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.level = x.source_level
 AND r.level_id IS NOT DISTINCT FROM x.source_level_id
WHERE x.storage = 'source') t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.org_roles_delta_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.org_roles_delta_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['simetra_auth']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'global', NULL::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.org_roles_delta_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.org_roles_delta_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['simetra_auth']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
  FROM public.role_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
   AND k.key = src.role_key
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.member = src.member_id
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
   AND k.key = src.role_key
  WHERE src.member_id = (SELECT simetra.current_user_id())
    AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = src.member_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = src.member_id AND f.scope_kind_id IS NULL))
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id
UNION ALL
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.level = x.source_level
 AND r.level_id IS NOT DISTINCT FROM x.source_level_id
WHERE x.storage = 'source') t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = m.user_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = m.user_id AND f.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid AND f.scope = m.org_id))
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.org_roles_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.org_roles_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['authenticator', 'pgbouncer', 'supabase_admin', 'supabase_auth_admin', 'supabase_etl_admin', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin', 'supabase_storage_admin']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.team_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid
   AND s.scope = a.team_id
   AND s.member = a.subject
  LEFT JOIN public.team_roles c
    ON c.team_id = a.team_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.team_id AS scope_key
FROM public.team_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'global', NULL::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006008'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.org_roles_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.org_roles_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['authenticator', 'pgbouncer', 'supabase_admin', 'supabase_auth_admin', 'supabase_etl_admin', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin', 'supabase_storage_admin']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
  FROM public.role_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
   AND k.key = src.role_key
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.member = src.member_id
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
   AND k.key = src.role_key
  WHERE src.member_id = (SELECT simetra.current_user_id())
    AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = src.member_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = src.member_id AND f.scope_kind_id IS NULL))
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id
UNION ALL
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.level = x.source_level
 AND r.level_id IS NOT DISTINCT FROM x.source_level_id
WHERE x.storage = 'source') t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = m.user_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = m.user_id AND f.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid AND f.scope = m.org_id))
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.org_roles_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.org_roles_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['authenticator', 'pgbouncer', 'supabase_admin', 'supabase_auth_admin', 'supabase_etl_admin', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin', 'supabase_storage_admin']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
  FROM public.role_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
   AND k.key = src.role_key
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.member = src.member_id
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
   AND k.key = src.role_key
  WHERE src.member_id = (SELECT simetra.current_user_id())
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id
UNION ALL
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.level = x.source_level
 AND r.level_id IS NOT DISTINCT FROM x.source_level_id
WHERE x.storage = 'source') t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.org_roles_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.org_roles_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['simetra_auth']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'global', NULL::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.org_roles_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.org_roles_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['simetra_auth']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
  FROM public.role_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
   AND k.key = src.role_key
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.member = src.member_id
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
   AND k.key = src.role_key
  WHERE src.member_id = (SELECT simetra.current_user_id())
    AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = src.member_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = src.member_id AND f.scope_kind_id IS NULL))
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id
UNION ALL
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.level = x.source_level
 AND r.level_id IS NOT DISTINCT FROM x.source_level_id
WHERE x.storage = 'source') t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = m.user_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = m.user_id AND f.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid AND f.scope = m.org_id))
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.project_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.project_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['authenticator', 'pgbouncer', 'supabase_admin', 'supabase_auth_admin', 'supabase_etl_admin', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin', 'supabase_storage_admin']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.team_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid
   AND s.scope = a.team_id
   AND s.member = a.subject
  LEFT JOIN public.team_roles c
    ON c.team_id = a.team_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.team_id AS scope_key
FROM public.team_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'global', NULL::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006008'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.project_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.project_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['authenticator', 'pgbouncer', 'supabase_admin', 'supabase_auth_admin', 'supabase_etl_admin', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin', 'supabase_storage_admin']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
  FROM public.role_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
   AND k.key = src.role_key
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.member = src.member_id
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
   AND k.key = src.role_key
  WHERE src.member_id = (SELECT simetra.current_user_id())
    AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = src.member_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = src.member_id AND f.scope_kind_id IS NULL))
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id
UNION ALL
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.level = x.source_level
 AND r.level_id IS NOT DISTINCT FROM x.source_level_id
WHERE x.storage = 'source') t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = m.user_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = m.user_id AND f.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid AND f.scope = m.org_id))
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.project_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.project_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['authenticator', 'pgbouncer', 'supabase_admin', 'supabase_auth_admin', 'supabase_etl_admin', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin', 'supabase_storage_admin']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
  FROM public.role_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
   AND k.key = src.role_key
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.member = src.member_id
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
   AND k.key = src.role_key
  WHERE src.member_id = (SELECT simetra.current_user_id())
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id
UNION ALL
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.level = x.source_level
 AND r.level_id IS NOT DISTINCT FROM x.source_level_id
WHERE x.storage = 'source') t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.project_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.project_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['simetra_auth']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'global', NULL::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.project_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.project_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['simetra_auth']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
  FROM public.role_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
   AND k.key = src.role_key
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.member = src.member_id
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
   AND k.key = src.role_key
  WHERE src.member_id = (SELECT simetra.current_user_id())
    AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = src.member_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = src.member_id AND f.scope_kind_id IS NULL))
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id
UNION ALL
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.level = x.source_level
 AND r.level_id IS NOT DISTINCT FROM x.source_level_id
WHERE x.storage = 'source') t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = m.user_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = m.user_id AND f.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid AND f.scope = m.org_id))
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.team_member_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.team_member_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['authenticator', 'pgbouncer', 'supabase_admin', 'supabase_auth_admin', 'supabase_etl_admin', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin', 'supabase_storage_admin']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights'), ('scopes'), ('values')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.team_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid
   AND s.scope = a.team_id
   AND s.member = a.subject
  LEFT JOIN public.team_roles c
    ON c.team_id = a.team_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.team_id AS scope_key
FROM public.team_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'global', NULL::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006008'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'scopes') THEN
    INSERT INTO simetra.rights_tx_scopes (xid, scope_kind_id, scope, member, catalog)
    SELECT txid_current(), s.scope_kind_id, s.scope, s.member, s.catalog FROM simetra.rights_my_scopes_live() s WHERE s.scope IS NOT NULL AND s.member IS NOT NULL;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'scopes', v_actor);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'values') THEN
    INSERT INTO simetra.rights_tx_values (xid, dimension_id, value)
    SELECT txid_current(), d.dimension_id, d.value FROM (SELECT '00000000-0000-4000-8000-000000006060'::uuid AS dimension_id, v.value FROM simetra.rights_dimension_values_live('00000000-0000-4000-8000-000000006060'::uuid) AS v(value)) d;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'values', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.team_role_assignments_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.team_role_assignments_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['authenticator', 'pgbouncer', 'supabase_admin', 'supabase_auth_admin', 'supabase_etl_admin', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin', 'supabase_storage_admin']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.team_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid
   AND s.scope = a.team_id
   AND s.member = a.subject
  LEFT JOIN public.team_roles c
    ON c.team_id = a.team_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.team_id AS scope_key
FROM public.team_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'global', NULL::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006008'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.team_roles_delta_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.team_roles_delta_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['authenticator', 'pgbouncer', 'supabase_admin', 'supabase_auth_admin', 'supabase_etl_admin', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin', 'supabase_storage_admin']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.team_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid
   AND s.scope = a.team_id
   AND s.member = a.subject
  LEFT JOIN public.team_roles c
    ON c.team_id = a.team_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.team_id AS scope_key
FROM public.team_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'global', NULL::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006008'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.team_roles_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.team_roles_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['authenticator', 'pgbouncer', 'supabase_admin', 'supabase_auth_admin', 'supabase_etl_admin', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin', 'supabase_storage_admin']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.team_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid
   AND s.scope = a.team_id
   AND s.member = a.subject
  LEFT JOIN public.team_roles c
    ON c.team_id = a.team_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.team_id AS scope_key
FROM public.team_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'global', NULL::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006008'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.users_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.users_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['authenticator', 'pgbouncer', 'supabase_admin', 'supabase_auth_admin', 'supabase_etl_admin', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin', 'supabase_storage_admin']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights'), ('scopes'), ('scopeSets')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
  FROM public.role_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
   AND k.key = src.role_key
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.member = src.member_id
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
   AND k.key = src.role_key
  WHERE src.member_id = (SELECT simetra.current_user_id())
    AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = src.member_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = src.member_id AND f.scope_kind_id IS NULL))
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id
UNION ALL
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.level = x.source_level
 AND r.level_id IS NOT DISTINCT FROM x.source_level_id
WHERE x.storage = 'source') t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = m.user_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = m.user_id AND f.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid AND f.scope = m.org_id))
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'scopes') THEN
    INSERT INTO simetra.rights_tx_scopes (xid, scope_kind_id, scope, member, catalog)
    SELECT txid_current(), s.scope_kind_id, s.scope, s.member, s.catalog FROM simetra.rights_my_scopes_live() s WHERE s.scope IS NOT NULL AND s.member IS NOT NULL;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'scopes', v_actor);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'scopeSets') THEN
    INSERT INTO simetra.rights_tx_scope_sets (xid, scope_kind_id, scope)
    SELECT txid_current(), d.scope_kind_id, d.scope FROM (SELECT '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, v.scope FROM simetra.rights_scope_set_live('00000000-0000-4000-8000-000000006001'::uuid) AS v(scope)) d;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'scopeSets', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.users_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.users_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['authenticator', 'pgbouncer', 'supabase_admin', 'supabase_auth_admin', 'supabase_etl_admin', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin', 'supabase_storage_admin']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights'), ('scopes'), ('values')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.team_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid
   AND s.scope = a.team_id
   AND s.member = a.subject
  LEFT JOIN public.team_roles c
    ON c.team_id = a.team_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.team_id AS scope_key
FROM public.team_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'global', NULL::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006008'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'scopes') THEN
    INSERT INTO simetra.rights_tx_scopes (xid, scope_kind_id, scope, member, catalog)
    SELECT txid_current(), s.scope_kind_id, s.scope, s.member, s.catalog FROM simetra.rights_my_scopes_live() s WHERE s.scope IS NOT NULL AND s.member IS NOT NULL;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'scopes', v_actor);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'values') THEN
    INSERT INTO simetra.rights_tx_values (xid, dimension_id, value)
    SELECT txid_current(), d.dimension_id, d.value FROM (SELECT '00000000-0000-4000-8000-000000006060'::uuid AS dimension_id, v.value FROM simetra.rights_dimension_values_live('00000000-0000-4000-8000-000000006060'::uuid) AS v(value)) d;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'values', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.users_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.users_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['simetra_auth']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights'), ('scopes'), ('scopeSets')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
  FROM public.role_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
   AND k.key = src.role_key
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.member = src.member_id
  UNION ALL
  SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
         NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_grant src
  JOIN simetra.rights_source_keys() k
    ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
   AND k.key = src.role_key
  WHERE src.member_id = (SELECT simetra.current_user_id())
    AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = src.member_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = src.member_id AND f.scope_kind_id IS NULL))
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id
UNION ALL
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.level = x.source_level
 AND r.level_id IS NOT DISTINCT FROM x.source_level_id
WHERE x.storage = 'source') t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = m.user_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = m.user_id AND f.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid AND f.scope = m.org_id))
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'scopes') THEN
    INSERT INTO simetra.rights_tx_scopes (xid, scope_kind_id, scope, member, catalog)
    SELECT txid_current(), s.scope_kind_id, s.scope, s.member, s.catalog FROM simetra.rights_my_scopes_live() s WHERE s.scope IS NOT NULL AND s.member IS NOT NULL;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'scopes', v_actor);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'scopeSets') THEN
    INSERT INTO simetra.rights_tx_scope_sets (xid, scope_kind_id, scope)
    SELECT txid_current(), d.scope_kind_id, d.scope FROM (SELECT '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, v.scope FROM simetra.rights_scope_set_live('00000000-0000-4000-8000-000000006001'::uuid) AS v(scope)) d;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'scopeSets', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:public.users_simetra_rights_snapshot()
CREATE OR REPLACE FUNCTION public.users_simetra_rights_snapshot() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_action text;
  v_actor uuid;
BEGIN
  SELECT c.action INTO v_action FROM simetra.command_current() c;
  IF v_action IS NULL OR (coalesce(current_setting('simetra.rights_maintenance', true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY['simetra_auth']::text[])) THEN RETURN NULL; END IF;
  v_actor := simetra.current_user_id();
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT EXISTS (SELECT 1 FROM (VALUES ('rights'), ('scopes'), ('values')) f(fact) WHERE NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM simetra.rights_tx_header WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_header WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_typed WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_typed WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_containers WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_containers WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_deltas WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_deltas WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_holders WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_holders WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_start WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_start WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scopes WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scopes WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_values WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_values WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
    DELETE FROM simetra.rights_tx_scope_sets WHERE ctid = ANY (ARRAY(SELECT ctid FROM simetra.rights_tx_scope_sets WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'global', NULL::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
    FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'scopes') THEN
    INSERT INTO simetra.rights_tx_scopes (xid, scope_kind_id, scope, member, catalog)
    SELECT txid_current(), s.scope_kind_id, s.scope, s.member, s.catalog FROM simetra.rights_my_scopes_live() s WHERE s.scope IS NOT NULL AND s.member IS NOT NULL;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'scopes', v_actor);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'values') THEN
    INSERT INTO simetra.rights_tx_values (xid, dimension_id, value)
    SELECT txid_current(), d.dimension_id, d.value FROM (SELECT '00000000-0000-4000-8000-000000006060'::uuid AS dimension_id, v.value FROM simetra.rights_dimension_values_live('00000000-0000-4000-8000-000000006060'::uuid) AS v(value)) d;
    INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'values', v_actor);
  END IF;
  RETURN NULL;
END
$simetra$;

;;

function:simetra.invitation_accept(bytea)
CREATE OR REPLACE FUNCTION simetra.invitation_accept(p_hash bytea)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = ''
SET row_security = off
AS $simetra$
DECLARE
  v_actor uuid;
  v_member uuid;
  v_kind uuid;
  v_scope uuid;
  v_assignments jsonb;
  v_expires timestamp with time zone;
  v_issuer uuid;
  v_context text;
BEGIN
  v_actor := (SELECT simetra.current_user_id());
  IF v_actor IS NULL OR coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ? 'act', false) THEN
    INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'actor', NULL, NULL, NULL, v_actor);
    RETURN jsonb_build_object('outcome', 'failed', 'reason', 'actor');
  END IF;
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current()) OR EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = txid_current()) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
  END IF;
  PERFORM pg_advisory_xact_lock(1397312841, hashtext(v_actor::text));
  IF (SELECT count(*) FROM simetra.invitation_journal j WHERE j.actor = v_actor AND j.event = 'failed' AND j.at > now() - interval '1 hour') >= 10 THEN
    RETURN jsonb_build_object('outcome', 'rate-limited', 'reason', 'rate-limited');
  END IF;
  SELECT i.member, i.scope_kind_id, i.scope, i.assignments, i.expires_at, i.issued_by INTO v_member, v_kind, v_scope, v_assignments, v_expires, v_issuer FROM simetra.invitations i WHERE i.secret_hash = p_hash;
  IF NOT FOUND THEN
    INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'unknown', NULL, NULL, NULL, v_actor);
    RETURN jsonb_build_object('outcome', 'failed', 'reason', 'unknown');
  END IF;
  IF v_expires <= now() THEN
    INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'expired', v_kind, v_scope, v_member, v_actor);
    RETURN jsonb_build_object('outcome', 'failed', 'reason', 'expired');
  END IF;
  IF v_kind = '00000000-0000-4000-8000-000000006001'::uuid THEN
    PERFORM 1 FROM public.org_member m WHERE m.id = v_member AND m.org_id = v_scope AND m.user_id IS NULL AND NOT m.deletion_mark FOR UPDATE;
    IF NOT FOUND THEN
      DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid;
      INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'member-gone', v_kind, v_scope, v_member, v_actor);
      RETURN jsonb_build_object('outcome', 'failed', 'reason', 'member-gone');
    END IF;
    PERFORM 1 FROM simetra.invitations i WHERE i.secret_hash = p_hash FOR UPDATE;
    IF NOT FOUND THEN
      INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'unknown', NULL, NULL, NULL, v_actor);
      RETURN jsonb_build_object('outcome', 'failed', 'reason', 'unknown');
    END IF;
    PERFORM 1 FROM public.org_role_assignments a WHERE a.subject = v_member AND a.org_id = v_scope AND NOT a.deletion_mark FOR SHARE;
    PERFORM 1 FROM public.org_roles c WHERE c.org_id = v_scope AND c.id IN (SELECT a.custom_role FROM public.org_role_assignments a WHERE a.subject = v_member AND a.org_id = v_scope AND NOT a.deletion_mark) FOR SHARE;
    IF (SELECT coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'version', a.version) || CASE WHEN a.custom_role IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('customRole', jsonb_build_object('id', c.id, 'version', c.version, 'deltas', (SELECT encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(d) ORDER BY d.id), '[]'::jsonb)::text, 'UTF8')), 'hex') FROM public.org_roles_delta d WHERE d.parent_id = a.custom_role AND d.org_id = a.org_id))) END ORDER BY a.id), '[]'::jsonb)
FROM public.org_role_assignments a
LEFT JOIN public.org_roles c ON c.id = a.custom_role AND c.org_id = a.org_id
WHERE a.subject = v_member AND a.org_id = v_scope AND NOT a.deletion_mark) IS DISTINCT FROM v_assignments THEN
      DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid;
      INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'changed', v_kind, v_scope, v_member, v_actor);
      RETURN jsonb_build_object('outcome', 'failed', 'reason', 'changed');
    END IF;
    IF EXISTS (SELECT 1 FROM public.org_member m WHERE m.org_id = v_scope AND m.user_id = v_actor) THEN
      INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'already-member', v_kind, v_scope, v_member, v_actor);
      RETURN jsonb_build_object('outcome', 'failed', 'reason', 'already-member');
    END IF;
    IF NOT EXISTS (
  SELECT 1
  FROM simetra.rights_detail_of(v_issuer) g
  WHERE g.action = 'administerRights'
    AND g.object = 'org_role_assignments'
    AND g.level = 'scope' AND g.level_id = '00000000-0000-4000-8000-000000006001'::uuid AND g.scope = v_scope
) THEN DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid; INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'issuer', v_kind, v_scope, v_member, v_actor); RETURN jsonb_build_object('outcome', 'failed', 'reason', 'issuer'); END IF;
    IF NOT EXISTS (SELECT 1 FROM public.org_member r WHERE r.id = v_member AND (EXISTS (SELECT 1 FROM simetra.rights_scope_set_of(v_issuer, '00000000-0000-4000-8000-000000006001'::uuid) AS v(value) WHERE v.value = r.org_id)) AND ((EXISTS (SELECT 1 FROM simetra.rights_detail_of(v_issuer) g WHERE g.level = 'scope' AND g.scope = r.org_id AND g.object = 'org_member' AND g.action = 'update' AND g.extent = 'any' AND g.dimension_id IS NOT DISTINCT FROM NULL) AND TRUE))) THEN DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid; INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'issuer', v_kind, v_scope, v_member, v_actor); RETURN jsonb_build_object('outcome', 'failed', 'reason', 'issuer'); END IF;
    IF EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, (a.doc ->> 'org_id')::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.org_role_assignments l WHERE l.id = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM jsonb_array_elements(v_assignments) e))) a
LEFT JOIN LATERAL (SELECT to_jsonb(l) AS doc FROM public.org_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND (r.doc ->> 'org_id')::uuid = v_scope
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.org_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND (d.doc ->> 'org_id')::uuid = v_scope) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM jsonb_array_elements(v_assignments) e)) AND (a.doc ->> 'org_id')::uuid = v_scope
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) EXCEPT (SELECT NULL::text, NULL::text, NULL::text, NULL::uuid, NULL::text, NULL::uuid, NULL::uuid, NULL::uuid WHERE false)) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM (SELECT d.level, d.level_id, d.scope, d.container, d.object, d.action, d.extent, d.dimension_id, false AS full_access FROM simetra.rights_detail_of(v_issuer) d
UNION ALL SELECT 'global'::text, NULL::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006001'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006008'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_issuer) s WHERE s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM (SELECT d.level, d.level_id, d.scope, d.container, d.object, d.action, d.extent, d.dimension_id, false AS full_access FROM simetra.rights_detail_of(v_issuer) d
UNION ALL SELECT 'global'::text, NULL::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006001'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006008'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_issuer) s WHERE s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM (SELECT d.level, d.level_id, d.scope, d.container, d.object, d.action, d.extent, d.dimension_id, false AS full_access FROM simetra.rights_detail_of(v_issuer) d
UNION ALL SELECT 'global'::text, NULL::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006001'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006008'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_issuer) s WHERE ((s.level = 'scope' AND s.level_id = '00000000-0000-4000-8000-000000006001'::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid; INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'issuer', v_kind, v_scope, v_member, v_actor); RETURN jsonb_build_object('outcome', 'failed', 'reason', 'issuer'); END IF;
    v_context := current_setting('simetra.command', true);
    BEGIN
      PERFORM set_config('simetra.command', jsonb_build_object('action', 'acceptInvitation', 'object', 'org_member', 'root', v_member)::text, true);
      UPDATE public.org_member m SET user_id = v_actor WHERE m.id = v_member;
      IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = 'rights' AND h.actor = v_actor) OR NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = 'scopes' AND h.actor = v_actor) THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
      END IF;
      IF (SELECT coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'version', a.version) || CASE WHEN a.custom_role IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('customRole', jsonb_build_object('id', c.id, 'version', c.version, 'deltas', (SELECT encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(d) ORDER BY d.id), '[]'::jsonb)::text, 'UTF8')), 'hex') FROM public.org_roles_delta d WHERE d.parent_id = a.custom_role AND d.org_id = a.org_id))) END ORDER BY a.id), '[]'::jsonb)
FROM public.org_role_assignments a
LEFT JOIN public.org_roles c ON c.id = a.custom_role AND c.org_id = a.org_id
WHERE a.subject = v_member AND a.org_id = v_scope AND NOT a.deletion_mark) IS DISTINCT FROM v_assignments THEN
        RAISE EXCEPTION USING ERRCODE = 'SIACH';
      END IF;
      IF v_issuer IS DISTINCT FROM v_actor THEN
        IF NOT EXISTS (
  SELECT 1
  FROM simetra.rights_detail_of(v_issuer) g
  WHERE g.action = 'administerRights'
    AND g.object = 'org_role_assignments'
    AND g.level = 'scope' AND g.level_id = '00000000-0000-4000-8000-000000006001'::uuid AND g.scope = v_scope
) THEN RAISE EXCEPTION USING ERRCODE = 'SIAIS'; END IF;
        IF NOT EXISTS (SELECT 1 FROM public.org_member r WHERE r.id = v_member AND (EXISTS (SELECT 1 FROM simetra.rights_scope_set_of(v_issuer, '00000000-0000-4000-8000-000000006001'::uuid) AS v(value) WHERE v.value = r.org_id)) AND ((EXISTS (SELECT 1 FROM simetra.rights_detail_of(v_issuer) g WHERE g.level = 'scope' AND g.scope = r.org_id AND g.object = 'org_member' AND g.action = 'update' AND g.extent = 'any' AND g.dimension_id IS NOT DISTINCT FROM NULL) AND TRUE))) THEN RAISE EXCEPTION USING ERRCODE = 'SIAIS'; END IF;
        IF EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, (a.doc ->> 'org_id')::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.org_role_assignments l WHERE l.id = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM jsonb_array_elements(v_assignments) e))) a
LEFT JOIN LATERAL (SELECT to_jsonb(l) AS doc FROM public.org_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND (r.doc ->> 'org_id')::uuid = v_scope
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.org_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND (d.doc ->> 'org_id')::uuid = v_scope) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM jsonb_array_elements(v_assignments) e)) AND (a.doc ->> 'org_id')::uuid = v_scope
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) EXCEPT (SELECT NULL::text, NULL::text, NULL::text, NULL::uuid, NULL::text, NULL::uuid, NULL::uuid, NULL::uuid WHERE false)) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM (SELECT d.level, d.level_id, d.scope, d.container, d.object, d.action, d.extent, d.dimension_id, false AS full_access FROM simetra.rights_detail_of(v_issuer) d
UNION ALL SELECT 'global'::text, NULL::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006001'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006008'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_issuer) s WHERE s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM (SELECT d.level, d.level_id, d.scope, d.container, d.object, d.action, d.extent, d.dimension_id, false AS full_access FROM simetra.rights_detail_of(v_issuer) d
UNION ALL SELECT 'global'::text, NULL::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006001'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006008'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_issuer) s WHERE s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM (SELECT d.level, d.level_id, d.scope, d.container, d.object, d.action, d.extent, d.dimension_id, false AS full_access FROM simetra.rights_detail_of(v_issuer) d
UNION ALL SELECT 'global'::text, NULL::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006001'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006008'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_issuer) s WHERE ((s.level = 'scope' AND s.level_id = '00000000-0000-4000-8000-000000006001'::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = 'SIAIS'; END IF;
      END IF;
    EXCEPTION WHEN SQLSTATE 'SIACH' THEN
      DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid;
      INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'changed', v_kind, v_scope, v_member, v_actor);
      RETURN jsonb_build_object('outcome', 'failed', 'reason', 'changed');
    WHEN SQLSTATE 'SIAIS' THEN
      DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid;
      INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'issuer', v_kind, v_scope, v_member, v_actor);
      RETURN jsonb_build_object('outcome', 'failed', 'reason', 'issuer');
    END;
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id, provenance, assignment)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id, 'invitation', t.assignment FROM (WITH assignments AS (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id, a.id AS assignment
  FROM public.org_role_assignments a
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.id = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM jsonb_array_elements(v_assignments) e))
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id, x.assignment
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.provenance = 'invitation' AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.provenance = 'invitation' AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), h.level, h.level_id, h.scope FROM (SELECT DISTINCT 'scope'::text AS level, '00000000-0000-4000-8000-000000006001'::uuid AS level_id, t.scope
FROM (
  WITH assignments AS (
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id, a.id AS assignment
    FROM public.org_role_assignments a
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
      AND a.id = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM jsonb_array_elements(v_assignments) e))
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id, x.assignment
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
) t
JOIN simetra.rights_full_access_roles() f
  ON f.role_id = t.archetype
 AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid
WHERE t.custom_role IS NULL) h;
    INSERT INTO simetra.rights_tx_scopes (xid, scope_kind_id, scope, member, catalog) VALUES (txid_current(), '00000000-0000-4000-8000-000000006001'::uuid, v_scope, v_member, true);
    DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid;
    INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('accepted', NULL, v_kind, v_scope, v_member, v_actor);
    PERFORM set_config('simetra.command', v_context, true);
    RETURN jsonb_build_object('outcome', 'accepted', 'scopeKind', v_kind, 'scope', v_scope, 'member', v_member);
  END IF;
  IF v_kind = '00000000-0000-4000-8000-000000006008'::uuid THEN
    PERFORM 1 FROM public.team_member m WHERE m.id = v_member AND m.team_id = v_scope AND m.user_id IS NULL AND NOT m.deletion_mark FOR UPDATE;
    IF NOT FOUND THEN
      DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid;
      INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'member-gone', v_kind, v_scope, v_member, v_actor);
      RETURN jsonb_build_object('outcome', 'failed', 'reason', 'member-gone');
    END IF;
    PERFORM 1 FROM simetra.invitations i WHERE i.secret_hash = p_hash FOR UPDATE;
    IF NOT FOUND THEN
      INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'unknown', NULL, NULL, NULL, v_actor);
      RETURN jsonb_build_object('outcome', 'failed', 'reason', 'unknown');
    END IF;
    PERFORM 1 FROM public.team_role_assignments a WHERE a.subject = v_member AND a.team_id = v_scope AND NOT a.deletion_mark FOR SHARE;
    PERFORM 1 FROM public.team_roles c WHERE c.team_id = v_scope AND c.id IN (SELECT a.custom_role FROM public.team_role_assignments a WHERE a.subject = v_member AND a.team_id = v_scope AND NOT a.deletion_mark) FOR SHARE;
    IF (SELECT coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'version', a.version) || CASE WHEN a.custom_role IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('customRole', jsonb_build_object('id', c.id, 'version', c.version, 'deltas', (SELECT encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(d) ORDER BY d.id), '[]'::jsonb)::text, 'UTF8')), 'hex') FROM public.team_roles_delta d WHERE d.parent_id = a.custom_role AND d.team_id = a.team_id))) END ORDER BY a.id), '[]'::jsonb)
FROM public.team_role_assignments a
LEFT JOIN public.team_roles c ON c.id = a.custom_role AND c.team_id = a.team_id
WHERE a.subject = v_member AND a.team_id = v_scope AND NOT a.deletion_mark) IS DISTINCT FROM v_assignments THEN
      DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid;
      INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'changed', v_kind, v_scope, v_member, v_actor);
      RETURN jsonb_build_object('outcome', 'failed', 'reason', 'changed');
    END IF;
    IF EXISTS (SELECT 1 FROM public.team_member m WHERE m.team_id = v_scope AND m.user_id = v_actor) THEN
      INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'already-member', v_kind, v_scope, v_member, v_actor);
      RETURN jsonb_build_object('outcome', 'failed', 'reason', 'already-member');
    END IF;
    IF NOT EXISTS (
  SELECT 1
  FROM simetra.rights_detail_of(v_issuer) g
  WHERE g.action = 'administerRights'
    AND g.object = 'team_role_assignments'
    AND g.level = 'scope' AND g.level_id = '00000000-0000-4000-8000-000000006008'::uuid AND g.scope = v_scope
) THEN DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid; INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'issuer', v_kind, v_scope, v_member, v_actor); RETURN jsonb_build_object('outcome', 'failed', 'reason', 'issuer'); END IF;
    IF NOT EXISTS (SELECT 1 FROM public.team_member r WHERE r.id = v_member AND (EXISTS (SELECT 1 FROM simetra.rights_scope_set_of(v_issuer, '00000000-0000-4000-8000-000000006008'::uuid) AS v(value) WHERE v.value = r.team_id)) AND ((EXISTS (SELECT 1 FROM simetra.rights_detail_of(v_issuer) g WHERE g.level = 'scope' AND g.scope = r.team_id AND g.object = 'team_member' AND g.action = 'update' AND g.extent = 'any' AND g.dimension_id IS NOT DISTINCT FROM NULL) AND TRUE))) THEN DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid; INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'issuer', v_kind, v_scope, v_member, v_actor); RETURN jsonb_build_object('outcome', 'failed', 'reason', 'issuer'); END IF;
    IF EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, (a.doc ->> 'team_id')::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.team_role_assignments l WHERE l.id = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM jsonb_array_elements(v_assignments) e))) a
LEFT JOIN LATERAL (SELECT to_jsonb(l) AS doc FROM public.team_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND (r.doc ->> 'team_id')::uuid = v_scope
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.team_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND (d.doc ->> 'team_id')::uuid = v_scope) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM jsonb_array_elements(v_assignments) e)) AND (a.doc ->> 'team_id')::uuid = v_scope
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) EXCEPT (SELECT NULL::text, NULL::text, NULL::text, NULL::uuid, NULL::text, NULL::uuid, NULL::uuid, NULL::uuid WHERE false)) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM (SELECT d.level, d.level_id, d.scope, d.container, d.object, d.action, d.extent, d.dimension_id, false AS full_access FROM simetra.rights_detail_of(v_issuer) d
UNION ALL SELECT 'global'::text, NULL::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006001'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006008'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_issuer) s WHERE s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM (SELECT d.level, d.level_id, d.scope, d.container, d.object, d.action, d.extent, d.dimension_id, false AS full_access FROM simetra.rights_detail_of(v_issuer) d
UNION ALL SELECT 'global'::text, NULL::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006001'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006008'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_issuer) s WHERE s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM (SELECT d.level, d.level_id, d.scope, d.container, d.object, d.action, d.extent, d.dimension_id, false AS full_access FROM simetra.rights_detail_of(v_issuer) d
UNION ALL SELECT 'global'::text, NULL::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006001'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006008'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_issuer) s WHERE ((s.level = 'scope' AND s.level_id = '00000000-0000-4000-8000-000000006008'::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid; INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'issuer', v_kind, v_scope, v_member, v_actor); RETURN jsonb_build_object('outcome', 'failed', 'reason', 'issuer'); END IF;
    v_context := current_setting('simetra.command', true);
    BEGIN
      PERFORM set_config('simetra.command', jsonb_build_object('action', 'acceptInvitation', 'object', 'team_member', 'root', v_member)::text, true);
      UPDATE public.team_member m SET user_id = v_actor WHERE m.id = v_member;
      IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = 'rights' AND h.actor = v_actor) OR NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = 'scopes' AND h.actor = v_actor) THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
      END IF;
      IF (SELECT coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'version', a.version) || CASE WHEN a.custom_role IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('customRole', jsonb_build_object('id', c.id, 'version', c.version, 'deltas', (SELECT encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(d) ORDER BY d.id), '[]'::jsonb)::text, 'UTF8')), 'hex') FROM public.team_roles_delta d WHERE d.parent_id = a.custom_role AND d.team_id = a.team_id))) END ORDER BY a.id), '[]'::jsonb)
FROM public.team_role_assignments a
LEFT JOIN public.team_roles c ON c.id = a.custom_role AND c.team_id = a.team_id
WHERE a.subject = v_member AND a.team_id = v_scope AND NOT a.deletion_mark) IS DISTINCT FROM v_assignments THEN
        RAISE EXCEPTION USING ERRCODE = 'SIACH';
      END IF;
      IF v_issuer IS DISTINCT FROM v_actor THEN
        IF NOT EXISTS (
  SELECT 1
  FROM simetra.rights_detail_of(v_issuer) g
  WHERE g.action = 'administerRights'
    AND g.object = 'team_role_assignments'
    AND g.level = 'scope' AND g.level_id = '00000000-0000-4000-8000-000000006008'::uuid AND g.scope = v_scope
) THEN RAISE EXCEPTION USING ERRCODE = 'SIAIS'; END IF;
        IF NOT EXISTS (SELECT 1 FROM public.team_member r WHERE r.id = v_member AND (EXISTS (SELECT 1 FROM simetra.rights_scope_set_of(v_issuer, '00000000-0000-4000-8000-000000006008'::uuid) AS v(value) WHERE v.value = r.team_id)) AND ((EXISTS (SELECT 1 FROM simetra.rights_detail_of(v_issuer) g WHERE g.level = 'scope' AND g.scope = r.team_id AND g.object = 'team_member' AND g.action = 'update' AND g.extent = 'any' AND g.dimension_id IS NOT DISTINCT FROM NULL) AND TRUE))) THEN RAISE EXCEPTION USING ERRCODE = 'SIAIS'; END IF;
        IF EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, (a.doc ->> 'team_id')::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.team_role_assignments l WHERE l.id = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM jsonb_array_elements(v_assignments) e))) a
LEFT JOIN LATERAL (SELECT to_jsonb(l) AS doc FROM public.team_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND (r.doc ->> 'team_id')::uuid = v_scope
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.team_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND (d.doc ->> 'team_id')::uuid = v_scope) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM jsonb_array_elements(v_assignments) e)) AND (a.doc ->> 'team_id')::uuid = v_scope
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) EXCEPT (SELECT NULL::text, NULL::text, NULL::text, NULL::uuid, NULL::text, NULL::uuid, NULL::uuid, NULL::uuid WHERE false)) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM (SELECT d.level, d.level_id, d.scope, d.container, d.object, d.action, d.extent, d.dimension_id, false AS full_access FROM simetra.rights_detail_of(v_issuer) d
UNION ALL SELECT 'global'::text, NULL::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006001'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006008'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_issuer) s WHERE s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM (SELECT d.level, d.level_id, d.scope, d.container, d.object, d.action, d.extent, d.dimension_id, false AS full_access FROM simetra.rights_detail_of(v_issuer) d
UNION ALL SELECT 'global'::text, NULL::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006001'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006008'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_issuer) s WHERE s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM (SELECT d.level, d.level_id, d.scope, d.container, d.object, d.action, d.extent, d.dimension_id, false AS full_access FROM simetra.rights_detail_of(v_issuer) d
UNION ALL SELECT 'global'::text, NULL::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006001'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006008'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_issuer) s WHERE ((s.level = 'scope' AND s.level_id = '00000000-0000-4000-8000-000000006008'::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = 'SIAIS'; END IF;
      END IF;
    EXCEPTION WHEN SQLSTATE 'SIACH' THEN
      DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid;
      INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'changed', v_kind, v_scope, v_member, v_actor);
      RETURN jsonb_build_object('outcome', 'failed', 'reason', 'changed');
    WHEN SQLSTATE 'SIAIS' THEN
      DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid;
      INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'issuer', v_kind, v_scope, v_member, v_actor);
      RETURN jsonb_build_object('outcome', 'failed', 'reason', 'issuer');
    END;
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id, provenance, assignment)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id, 'invitation', t.assignment FROM (WITH assignments AS (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id, a.id AS assignment
  FROM public.team_role_assignments a
  LEFT JOIN public.team_roles c
    ON c.team_id = a.team_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.id = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM jsonb_array_elements(v_assignments) e))
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id, x.assignment
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.provenance = 'invitation' AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.team_id AS scope_key
FROM public.team_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.provenance = 'invitation' AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), h.level, h.level_id, h.scope FROM (SELECT DISTINCT 'scope'::text AS level, '00000000-0000-4000-8000-000000006008'::uuid AS level_id, t.scope
FROM (
  WITH assignments AS (
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id, a.id AS assignment
    FROM public.team_role_assignments a
    LEFT JOIN public.team_roles c
      ON c.team_id = a.team_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
      AND a.id = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM jsonb_array_elements(v_assignments) e))
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id, x.assignment
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
) t
JOIN simetra.rights_full_access_roles() f
  ON f.role_id = t.archetype
 AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid
WHERE t.custom_role IS NULL) h;
    INSERT INTO simetra.rights_tx_scopes (xid, scope_kind_id, scope, member, catalog) VALUES (txid_current(), '00000000-0000-4000-8000-000000006008'::uuid, v_scope, v_member, true);
    DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid;
    INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('accepted', NULL, v_kind, v_scope, v_member, v_actor);
    PERFORM set_config('simetra.command', v_context, true);
    RETURN jsonb_build_object('outcome', 'accepted', 'scopeKind', v_kind, 'scope', v_scope, 'member', v_member);
  END IF;
  RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
END
$simetra$;

;;

function:simetra.invitation_accept(bytea)
CREATE OR REPLACE FUNCTION simetra.invitation_accept(p_hash bytea)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = ''
SET row_security = off
AS $simetra$
DECLARE
  v_actor uuid;
  v_member uuid;
  v_kind uuid;
  v_scope uuid;
  v_assignments jsonb;
  v_expires timestamp with time zone;
  v_issuer uuid;
  v_context text;
BEGIN
  v_actor := (SELECT simetra.current_user_id());
  IF v_actor IS NULL OR coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ? 'act', false) THEN
    INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'actor', NULL, NULL, NULL, v_actor);
    RETURN jsonb_build_object('outcome', 'failed', 'reason', 'actor');
  END IF;
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current()) OR EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = txid_current()) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
  END IF;
  PERFORM pg_advisory_xact_lock(1397312841, hashtext(v_actor::text));
  IF (SELECT count(*) FROM simetra.invitation_journal j WHERE j.actor = v_actor AND j.event = 'failed' AND j.at > now() - interval '1 hour') >= 10 THEN
    RETURN jsonb_build_object('outcome', 'rate-limited', 'reason', 'rate-limited');
  END IF;
  SELECT i.member, i.scope_kind_id, i.scope, i.assignments, i.expires_at, i.issued_by INTO v_member, v_kind, v_scope, v_assignments, v_expires, v_issuer FROM simetra.invitations i WHERE i.secret_hash = p_hash;
  IF NOT FOUND THEN
    INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'unknown', NULL, NULL, NULL, v_actor);
    RETURN jsonb_build_object('outcome', 'failed', 'reason', 'unknown');
  END IF;
  IF v_expires <= now() THEN
    INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'expired', v_kind, v_scope, v_member, v_actor);
    RETURN jsonb_build_object('outcome', 'failed', 'reason', 'expired');
  END IF;
  IF v_kind = '00000000-0000-4000-8000-000000006001'::uuid THEN
    PERFORM 1 FROM public.org_member m WHERE m.id = v_member AND m.org_id = v_scope AND m.user_id IS NULL AND NOT m.deletion_mark FOR UPDATE;
    IF NOT FOUND THEN
      DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid;
      INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'member-gone', v_kind, v_scope, v_member, v_actor);
      RETURN jsonb_build_object('outcome', 'failed', 'reason', 'member-gone');
    END IF;
    PERFORM 1 FROM simetra.invitations i WHERE i.secret_hash = p_hash FOR UPDATE;
    IF NOT FOUND THEN
      INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'unknown', NULL, NULL, NULL, v_actor);
      RETURN jsonb_build_object('outcome', 'failed', 'reason', 'unknown');
    END IF;
    PERFORM 1 FROM public.org_role_assignments a WHERE a.subject = v_member AND a.org_id = v_scope AND NOT a.deletion_mark FOR SHARE;
    PERFORM 1 FROM public.org_roles c WHERE c.org_id = v_scope AND c.id IN (SELECT a.custom_role FROM public.org_role_assignments a WHERE a.subject = v_member AND a.org_id = v_scope AND NOT a.deletion_mark) FOR SHARE;
    IF (SELECT coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'version', a.version) || CASE WHEN a.custom_role IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('customRole', jsonb_build_object('id', c.id, 'version', c.version, 'deltas', (SELECT encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(d) ORDER BY d.id), '[]'::jsonb)::text, 'UTF8')), 'hex') FROM public.org_roles_delta d WHERE d.parent_id = a.custom_role AND d.org_id = a.org_id))) END ORDER BY a.id), '[]'::jsonb)
FROM public.org_role_assignments a
LEFT JOIN public.org_roles c ON c.id = a.custom_role AND c.org_id = a.org_id
WHERE a.subject = v_member AND a.org_id = v_scope AND NOT a.deletion_mark) IS DISTINCT FROM v_assignments THEN
      DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid;
      INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'changed', v_kind, v_scope, v_member, v_actor);
      RETURN jsonb_build_object('outcome', 'failed', 'reason', 'changed');
    END IF;
    IF EXISTS (SELECT 1 FROM public.org_member m WHERE m.org_id = v_scope AND m.user_id = v_actor) THEN
      INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'already-member', v_kind, v_scope, v_member, v_actor);
      RETURN jsonb_build_object('outcome', 'failed', 'reason', 'already-member');
    END IF;
    IF NOT EXISTS (
  SELECT 1
  FROM simetra.rights_detail_of(v_issuer) g
  WHERE g.action = 'administerRights'
    AND g.object = 'org_role_assignments'
    AND g.level = 'scope' AND g.level_id = '00000000-0000-4000-8000-000000006001'::uuid AND g.scope = v_scope
) THEN DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid; INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'issuer', v_kind, v_scope, v_member, v_actor); RETURN jsonb_build_object('outcome', 'failed', 'reason', 'issuer'); END IF;
    IF NOT EXISTS (SELECT 1 FROM public.org_member r WHERE r.id = v_member AND (EXISTS (SELECT 1 FROM simetra.rights_scope_set_of(v_issuer, '00000000-0000-4000-8000-000000006001'::uuid) AS v(value) WHERE v.value = r.org_id)) AND ((EXISTS (SELECT 1 FROM simetra.rights_detail_of(v_issuer) g WHERE g.level = 'scope' AND g.scope = r.org_id AND g.object = 'org_member' AND g.action = 'update' AND g.extent = 'any' AND g.dimension_id IS NOT DISTINCT FROM NULL) AND TRUE))) THEN DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid; INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'issuer', v_kind, v_scope, v_member, v_actor); RETURN jsonb_build_object('outcome', 'failed', 'reason', 'issuer'); END IF;
    IF EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, (a.doc ->> 'org_id')::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.org_role_assignments l WHERE l.id = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM jsonb_array_elements(v_assignments) e))) a
LEFT JOIN LATERAL (SELECT to_jsonb(l) AS doc FROM public.org_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND (r.doc ->> 'org_id')::uuid = v_scope
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.org_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND (d.doc ->> 'org_id')::uuid = v_scope) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM jsonb_array_elements(v_assignments) e)) AND (a.doc ->> 'org_id')::uuid = v_scope
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) EXCEPT (SELECT NULL::text, NULL::text, NULL::text, NULL::uuid, NULL::text, NULL::uuid, NULL::uuid, NULL::uuid WHERE false)) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM (SELECT d.level, d.level_id, d.scope, d.container, d.object, d.action, d.extent, d.dimension_id, false AS full_access FROM simetra.rights_detail_of(v_issuer) d
UNION ALL SELECT 'global'::text, NULL::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006001'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_issuer) s WHERE s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM (SELECT d.level, d.level_id, d.scope, d.container, d.object, d.action, d.extent, d.dimension_id, false AS full_access FROM simetra.rights_detail_of(v_issuer) d
UNION ALL SELECT 'global'::text, NULL::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006001'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_issuer) s WHERE s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM (SELECT d.level, d.level_id, d.scope, d.container, d.object, d.action, d.extent, d.dimension_id, false AS full_access FROM simetra.rights_detail_of(v_issuer) d
UNION ALL SELECT 'global'::text, NULL::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006001'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_issuer) s WHERE ((s.level = 'scope' AND s.level_id = '00000000-0000-4000-8000-000000006001'::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid; INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'issuer', v_kind, v_scope, v_member, v_actor); RETURN jsonb_build_object('outcome', 'failed', 'reason', 'issuer'); END IF;
    v_context := current_setting('simetra.command', true);
    BEGIN
      PERFORM set_config('simetra.command', jsonb_build_object('action', 'acceptInvitation', 'object', 'org_member', 'root', v_member)::text, true);
      UPDATE public.org_member m SET user_id = v_actor WHERE m.id = v_member;
      IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = 'rights' AND h.actor = v_actor) OR NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.fact = 'scopes' AND h.actor = v_actor) THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
      END IF;
      IF (SELECT coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'version', a.version) || CASE WHEN a.custom_role IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('customRole', jsonb_build_object('id', c.id, 'version', c.version, 'deltas', (SELECT encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(d) ORDER BY d.id), '[]'::jsonb)::text, 'UTF8')), 'hex') FROM public.org_roles_delta d WHERE d.parent_id = a.custom_role AND d.org_id = a.org_id))) END ORDER BY a.id), '[]'::jsonb)
FROM public.org_role_assignments a
LEFT JOIN public.org_roles c ON c.id = a.custom_role AND c.org_id = a.org_id
WHERE a.subject = v_member AND a.org_id = v_scope AND NOT a.deletion_mark) IS DISTINCT FROM v_assignments THEN
        RAISE EXCEPTION USING ERRCODE = 'SIACH';
      END IF;
      IF v_issuer IS DISTINCT FROM v_actor THEN
        IF NOT EXISTS (
  SELECT 1
  FROM simetra.rights_detail_of(v_issuer) g
  WHERE g.action = 'administerRights'
    AND g.object = 'org_role_assignments'
    AND g.level = 'scope' AND g.level_id = '00000000-0000-4000-8000-000000006001'::uuid AND g.scope = v_scope
) THEN RAISE EXCEPTION USING ERRCODE = 'SIAIS'; END IF;
        IF NOT EXISTS (SELECT 1 FROM public.org_member r WHERE r.id = v_member AND (EXISTS (SELECT 1 FROM simetra.rights_scope_set_of(v_issuer, '00000000-0000-4000-8000-000000006001'::uuid) AS v(value) WHERE v.value = r.org_id)) AND ((EXISTS (SELECT 1 FROM simetra.rights_detail_of(v_issuer) g WHERE g.level = 'scope' AND g.scope = r.org_id AND g.object = 'org_member' AND g.action = 'update' AND g.extent = 'any' AND g.dimension_id IS NOT DISTINCT FROM NULL) AND TRUE))) THEN RAISE EXCEPTION USING ERRCODE = 'SIAIS'; END IF;
        IF EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, (a.doc ->> 'org_id')::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.org_role_assignments l WHERE l.id = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM jsonb_array_elements(v_assignments) e))) a
LEFT JOIN LATERAL (SELECT to_jsonb(l) AS doc FROM public.org_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND (r.doc ->> 'org_id')::uuid = v_scope
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.org_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND (d.doc ->> 'org_id')::uuid = v_scope) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM jsonb_array_elements(v_assignments) e)) AND (a.doc ->> 'org_id')::uuid = v_scope
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) EXCEPT (SELECT NULL::text, NULL::text, NULL::text, NULL::uuid, NULL::text, NULL::uuid, NULL::uuid, NULL::uuid WHERE false)) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM (SELECT d.level, d.level_id, d.scope, d.container, d.object, d.action, d.extent, d.dimension_id, false AS full_access FROM simetra.rights_detail_of(v_issuer) d
UNION ALL SELECT 'global'::text, NULL::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006001'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_issuer) s WHERE s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM (SELECT d.level, d.level_id, d.scope, d.container, d.object, d.action, d.extent, d.dimension_id, false AS full_access FROM simetra.rights_detail_of(v_issuer) d
UNION ALL SELECT 'global'::text, NULL::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006001'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_issuer) s WHERE s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM (SELECT d.level, d.level_id, d.scope, d.container, d.object, d.action, d.extent, d.dimension_id, false AS full_access FROM simetra.rights_detail_of(v_issuer) d
UNION ALL SELECT 'global'::text, NULL::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_issuer
UNION ALL SELECT 'scope'::text, '00000000-0000-4000-8000-000000006001'::uuid, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_issuer) s WHERE ((s.level = 'scope' AND s.level_id = '00000000-0000-4000-8000-000000006001'::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = 'SIAIS'; END IF;
      END IF;
    EXCEPTION WHEN SQLSTATE 'SIACH' THEN
      DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid;
      INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'changed', v_kind, v_scope, v_member, v_actor);
      RETURN jsonb_build_object('outcome', 'failed', 'reason', 'changed');
    WHEN SQLSTATE 'SIAIS' THEN
      DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid;
      INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('failed', 'issuer', v_kind, v_scope, v_member, v_actor);
      RETURN jsonb_build_object('outcome', 'failed', 'reason', 'issuer');
    END;
    INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id, provenance, assignment)
    SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id, 'invitation', t.assignment FROM (WITH assignments AS (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id, a.id AS assignment
  FROM public.org_role_assignments a
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.id = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM jsonb_array_elements(v_assignments) e))
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id, x.assignment
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
    INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
    SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.provenance = 'invitation' AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
    INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
    SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
    WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.provenance = 'invitation' AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
    INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
    SELECT txid_current(), h.level, h.level_id, h.scope FROM (SELECT DISTINCT 'scope'::text AS level, '00000000-0000-4000-8000-000000006001'::uuid AS level_id, t.scope
FROM (
  WITH assignments AS (
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id, a.id AS assignment
    FROM public.org_role_assignments a
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
      AND a.id = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM jsonb_array_elements(v_assignments) e))
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id, x.assignment
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
) t
JOIN simetra.rights_full_access_roles() f
  ON f.role_id = t.archetype
 AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid
WHERE t.custom_role IS NULL) h;
    INSERT INTO simetra.rights_tx_scopes (xid, scope_kind_id, scope, member, catalog) VALUES (txid_current(), '00000000-0000-4000-8000-000000006001'::uuid, v_scope, v_member, true);
    DELETE FROM simetra.invitations i WHERE i.member = v_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid;
    INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor) VALUES ('accepted', NULL, v_kind, v_scope, v_member, v_actor);
    PERFORM set_config('simetra.command', v_context, true);
    RETURN jsonb_build_object('outcome', 'accepted', 'scopeKind', v_kind, 'scope', v_scope, 'member', v_member);
  END IF;
  RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
END
$simetra$;

;;

function:simetra.invitation_put(uuid,bytea)
CREATE OR REPLACE FUNCTION simetra.invitation_put(p_member uuid, p_hash bytea)
RETURNS timestamp with time zone
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = ''
AS $simetra$
DECLARE
  v_action text;
  v_object text;
  v_root uuid;
  v_actor uuid;
  v_scope uuid;
  v_count bigint;
  v_expires timestamp with time zone;
BEGIN
  IF coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ? 'act', false) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'no-right';
  END IF;
  SELECT c.action, c.object, c.root INTO v_action, v_object, v_root FROM simetra.command_current() c;
  v_actor := (SELECT simetra.current_user_id());
  IF v_actor IS NULL OR v_action IS DISTINCT FROM 'update' OR v_root IS DISTINCT FROM p_member THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
  END IF;
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.actor IS DISTINCT FROM v_actor) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
  END IF;
  IF v_object = 'org_member' THEN
    SELECT m.org_id INTO v_scope FROM public.org_member m WHERE m.id = p_member AND m.user_id IS NULL AND NOT m.deletion_mark;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
    END IF;
    IF NOT EXISTS (
  SELECT 1
  FROM simetra.rights_mine('administerRights', 'org_role_assignments') g
  WHERE g.action = 'administerRights'
    AND g.object = 'org_role_assignments'
    AND g.level = 'scope' AND g.level_id = '00000000-0000-4000-8000-000000006001'::uuid AND g.scope = v_scope
) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
    END IF;
    IF EXISTS (SELECT 1 FROM simetra.invitations i WHERE i.member = p_member AND i.scope_kind_id <> '00000000-0000-4000-8000-000000006001'::uuid) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
      INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
      SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.team_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid
   AND s.scope = a.team_id
   AND s.member = a.subject
  LEFT JOIN public.team_roles c
    ON c.team_id = a.team_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
      INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
      SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
      WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
      INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
      SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.team_id AS scope_key
FROM public.team_roles_delta d) d
      WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
      INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
      SELECT txid_current(), 'global', NULL::uuid, h.scope
      FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
      INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
      SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
      FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
      INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
      SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006008'::uuid, h.scope
      FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_actor;
      INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
    END IF;
    DELETE FROM simetra.invitations i WHERE i.member = p_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    v_expires := now() + interval '72 hours';
    INSERT INTO simetra.invitations (member, scope_kind_id, scope, secret_hash, assignments, issued_by, expires_at)
    VALUES (p_member, '00000000-0000-4000-8000-000000006001'::uuid, v_scope, p_hash, (SELECT coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'version', a.version) || CASE WHEN a.custom_role IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('customRole', jsonb_build_object('id', c.id, 'version', c.version, 'deltas', (SELECT encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(d) ORDER BY d.id), '[]'::jsonb)::text, 'UTF8')), 'hex') FROM public.org_roles_delta d WHERE d.parent_id = a.custom_role AND d.org_id = a.org_id))) END ORDER BY a.id), '[]'::jsonb)
FROM public.org_role_assignments a
LEFT JOIN public.org_roles c ON c.id = a.custom_role AND c.org_id = a.org_id
WHERE a.subject = p_member AND a.org_id = v_scope AND NOT a.deletion_mark), v_actor, v_expires);
    INSERT INTO simetra.invitation_journal (event, scope_kind_id, scope, member, actor)
    VALUES (CASE WHEN v_count = 0 THEN 'issued' ELSE 'reissued' END, '00000000-0000-4000-8000-000000006001'::uuid, v_scope, p_member, v_actor);
    INSERT INTO simetra.rights_tx_pending (xid, kind, key, scope_kind_id, scope, maintenance)
    VALUES (txid_current(), 'invitation', p_member, '00000000-0000-4000-8000-000000006001'::uuid, v_scope, false)
    ON CONFLICT (xid, kind, scope_kind_id, key) DO NOTHING;
    RETURN v_expires;
  END IF;
  IF v_object = 'team_member' THEN
    SELECT m.team_id INTO v_scope FROM public.team_member m WHERE m.id = p_member AND m.user_id IS NULL AND NOT m.deletion_mark;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
    END IF;
    IF NOT EXISTS (
  SELECT 1
  FROM simetra.rights_mine('administerRights', 'team_role_assignments') g
  WHERE g.action = 'administerRights'
    AND g.object = 'team_role_assignments'
    AND g.level = 'scope' AND g.level_id = '00000000-0000-4000-8000-000000006008'::uuid AND g.scope = v_scope
) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
    END IF;
    IF EXISTS (SELECT 1 FROM simetra.invitations i WHERE i.member = p_member AND i.scope_kind_id <> '00000000-0000-4000-8000-000000006008'::uuid) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
      INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
      SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.team_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid
   AND s.scope = a.team_id
   AND s.member = a.subject
  LEFT JOIN public.team_roles c
    ON c.team_id = a.team_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
      INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
      SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
      WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
      INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
      SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.team_id AS scope_key
FROM public.team_roles_delta d) d
      WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
      INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
      SELECT txid_current(), 'global', NULL::uuid, h.scope
      FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
      INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
      SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
      FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
      INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
      SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006008'::uuid, h.scope
      FROM (SELECT h.scope, h.actor FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.actor = v_actor;
      INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
    END IF;
    DELETE FROM simetra.invitations i WHERE i.member = p_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    v_expires := now() + interval '72 hours';
    INSERT INTO simetra.invitations (member, scope_kind_id, scope, secret_hash, assignments, issued_by, expires_at)
    VALUES (p_member, '00000000-0000-4000-8000-000000006008'::uuid, v_scope, p_hash, (SELECT coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'version', a.version) || CASE WHEN a.custom_role IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('customRole', jsonb_build_object('id', c.id, 'version', c.version, 'deltas', (SELECT encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(d) ORDER BY d.id), '[]'::jsonb)::text, 'UTF8')), 'hex') FROM public.team_roles_delta d WHERE d.parent_id = a.custom_role AND d.team_id = a.team_id))) END ORDER BY a.id), '[]'::jsonb)
FROM public.team_role_assignments a
LEFT JOIN public.team_roles c ON c.id = a.custom_role AND c.team_id = a.team_id
WHERE a.subject = p_member AND a.team_id = v_scope AND NOT a.deletion_mark), v_actor, v_expires);
    INSERT INTO simetra.invitation_journal (event, scope_kind_id, scope, member, actor)
    VALUES (CASE WHEN v_count = 0 THEN 'issued' ELSE 'reissued' END, '00000000-0000-4000-8000-000000006008'::uuid, v_scope, p_member, v_actor);
    INSERT INTO simetra.rights_tx_pending (xid, kind, key, scope_kind_id, scope, maintenance)
    VALUES (txid_current(), 'invitation', p_member, '00000000-0000-4000-8000-000000006008'::uuid, v_scope, false)
    ON CONFLICT (xid, kind, scope_kind_id, key) DO NOTHING;
    RETURN v_expires;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
END
$simetra$;

;;

function:simetra.invitation_put(uuid,bytea)
CREATE OR REPLACE FUNCTION simetra.invitation_put(p_member uuid, p_hash bytea)
RETURNS timestamp with time zone
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = ''
AS $simetra$
DECLARE
  v_action text;
  v_object text;
  v_root uuid;
  v_actor uuid;
  v_scope uuid;
  v_count bigint;
  v_expires timestamp with time zone;
BEGIN
  IF coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ? 'act', false) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'no-right';
  END IF;
  SELECT c.action, c.object, c.root INTO v_action, v_object, v_root FROM simetra.command_current() c;
  v_actor := (SELECT simetra.current_user_id());
  IF v_actor IS NULL OR v_action IS DISTINCT FROM 'update' OR v_root IS DISTINCT FROM p_member THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
  END IF;
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.actor IS DISTINCT FROM v_actor) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
  END IF;
  IF v_object = 'org_member' THEN
    SELECT m.org_id INTO v_scope FROM public.org_member m WHERE m.id = p_member AND m.user_id IS NULL AND NOT m.deletion_mark;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
    END IF;
    IF NOT EXISTS (
  SELECT 1
  FROM simetra.rights_mine('administerRights', 'org_role_assignments') g
  WHERE g.action = 'administerRights'
    AND g.object = 'org_role_assignments'
    AND g.level = 'scope' AND g.level_id = '00000000-0000-4000-8000-000000006001'::uuid AND g.scope = v_scope
) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
    END IF;
    IF EXISTS (SELECT 1 FROM simetra.invitations i WHERE i.member = p_member AND i.scope_kind_id <> '00000000-0000-4000-8000-000000006001'::uuid) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
      INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
      SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
      INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
      SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
      WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
      INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
      SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
      WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
      INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
      SELECT txid_current(), 'global', NULL::uuid, h.scope
      FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
      INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
      SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
      FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
      INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
    END IF;
    DELETE FROM simetra.invitations i WHERE i.member = p_member AND i.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    v_expires := now() + interval '72 hours';
    INSERT INTO simetra.invitations (member, scope_kind_id, scope, secret_hash, assignments, issued_by, expires_at)
    VALUES (p_member, '00000000-0000-4000-8000-000000006001'::uuid, v_scope, p_hash, (SELECT coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'version', a.version) || CASE WHEN a.custom_role IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('customRole', jsonb_build_object('id', c.id, 'version', c.version, 'deltas', (SELECT encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(d) ORDER BY d.id), '[]'::jsonb)::text, 'UTF8')), 'hex') FROM public.org_roles_delta d WHERE d.parent_id = a.custom_role AND d.org_id = a.org_id))) END ORDER BY a.id), '[]'::jsonb)
FROM public.org_role_assignments a
LEFT JOIN public.org_roles c ON c.id = a.custom_role AND c.org_id = a.org_id
WHERE a.subject = p_member AND a.org_id = v_scope AND NOT a.deletion_mark), v_actor, v_expires);
    INSERT INTO simetra.invitation_journal (event, scope_kind_id, scope, member, actor)
    VALUES (CASE WHEN v_count = 0 THEN 'issued' ELSE 'reissued' END, '00000000-0000-4000-8000-000000006001'::uuid, v_scope, p_member, v_actor);
    INSERT INTO simetra.rights_tx_pending (xid, kind, key, scope_kind_id, scope, maintenance)
    VALUES (txid_current(), 'invitation', p_member, '00000000-0000-4000-8000-000000006001'::uuid, v_scope, false)
    ON CONFLICT (xid, kind, scope_kind_id, key) DO NOTHING;
    RETURN v_expires;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
END
$simetra$;

;;

function:simetra.principal_provision(uuid,uuid,text,text)
CREATE OR REPLACE FUNCTION simetra.principal_provision(p_member uuid, p_user uuid, p_kind text, p_description text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = ''
AS $simetra$
DECLARE
  v_action text;
  v_object text;
  v_root uuid;
  v_actor uuid;
  v_old record;
BEGIN
  IF coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ? 'act', false) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
  END IF;
  SELECT c.action, c.object, c.root INTO v_action, v_object, v_root FROM simetra.command_current() c;
  v_actor := (SELECT simetra.current_user_id());
  IF v_actor IS NULL OR v_action IS DISTINCT FROM 'provisionPrincipal' OR p_user IS NULL OR p_kind IS NULL OR p_kind NOT IN ('machine', 'system') THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
  END IF;
  IF EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current() AND h.actor IS DISTINCT FROM v_actor) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
  END IF;
  IF p_member IS NULL THEN
    IF v_object IS DISTINCT FROM 'users' OR v_root IS DISTINCT FROM p_user THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
    END IF;
    IF NOT EXISTS (
  SELECT 1
  FROM simetra.rights_mine('administerRights', 'global_role_assignments') g
  WHERE g.action = 'administerRights'
    AND g.object = 'global_role_assignments'
    AND g.level = 'global'
) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
      INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
      SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
      INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
      SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
      WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
      INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
      SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
      WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
      INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
      SELECT txid_current(), 'global', NULL::uuid, h.scope
      FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
      INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
      SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
      FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
      INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
    END IF;
    BEGIN
      INSERT INTO public.users (id, description, user_kind) VALUES (p_user, p_description, p_kind);
    EXCEPTION WHEN unique_violation THEN
      PERFORM 1 FROM public.users u WHERE u.id = p_user;
      IF FOUND THEN RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'command.conflict', DETAIL = 'exists'; END IF;
      RAISE;
    END;
    INSERT INTO simetra.service_users (user_id, kind) VALUES (p_user, p_kind);
    RETURN;
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
  END IF;
  IF v_root IS DISTINCT FROM p_member THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
  END IF;
  IF v_object = 'org_member' THEN
    SELECT * INTO v_old FROM public.org_member m WHERE m.id = p_member FOR NO KEY UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
    END IF;
    IF ((v_old.org_id = ANY (ARRAY(SELECT simetra.rights_any('update', 'org_member'))))) IS NOT TRUE THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
    END IF;
    IF NOT EXISTS (
  SELECT 1
  FROM simetra.rights_mine('administerRights', 'org_role_assignments') g
  WHERE g.action = 'administerRights'
    AND g.object = 'org_role_assignments'
    AND g.level = 'scope' AND g.level_id = '00000000-0000-4000-8000-000000006001'::uuid AND g.scope = v_old.org_id
) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
    END IF;
    IF v_old.user_id IS NOT NULL OR v_old.deletion_mark THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'principal.not-pending';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights') THEN
      INSERT INTO simetra.rights_tx_typed (xid, storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id)
      SELECT txid_current(), t.storage, t.storage_id, t.scope_kind_id, t.scope, t.container, t.custom_role, t.archetype, t.level, t.level_id FROM (WITH my_scopes AS (
  SELECT s.scope_kind_id, s.scope, s.member
  FROM simetra.rights_my_scopes_live() s
),
assignments AS (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.global_role_assignments a
  LEFT JOIN public.global_roles c
    ON c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
    AND a.subject = (SELECT simetra.current_user_id())
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
         CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
         '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
  FROM public.org_role_assignments a
  JOIN my_scopes s
    ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
   AND s.scope = a.org_id
   AND s.member = a.subject
  LEFT JOIN public.org_roles c
    ON c.org_id = a.org_id
   AND c.id = a.custom_role
   AND NOT c.deletion_mark
  WHERE NOT a.deletion_mark
    AND (a.custom_role IS NULL) = (c.id IS NULL)
)
SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
FROM assignments x
JOIN simetra.rights_roles() r
  ON r.role_id = x.archetype
 AND r.storage = x.storage
 AND r.storage_id IS NOT DISTINCT FROM x.storage_id) t;
      INSERT INTO simetra.rights_tx_containers (xid, level_id, container, scope_kind_id, scope)
      SELECT txid_current(), k.level_id, k.container, k.scope_kind_id, k.scope FROM (SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
FROM public.project k) k
      WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);
      INSERT INTO simetra.rights_tx_deltas (xid, storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id)
      SELECT txid_current(), d.storage, d.storage_id, d.custom_role, d.scope_key, d.effect, d.object, d.action, d.extent, d.dimension_id FROM (SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
FROM public.global_roles_delta d
UNION ALL
SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
       d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
       d.org_id AS scope_key
FROM public.org_roles_delta d) d
      WHERE EXISTS (SELECT 1 FROM simetra.rights_tx_typed t WHERE t.xid = txid_current() AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);
      INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
      SELECT txid_current(), 'global', NULL::uuid, h.scope
      FROM (SELECT h.scope, h.actor FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = v_actor;
      INSERT INTO simetra.rights_tx_holders (xid, level, level_id, scope)
      SELECT txid_current(), 'scope', '00000000-0000-4000-8000-000000006001'::uuid, h.scope
      FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.actor = v_actor;
      INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'rights', v_actor);
    END IF;
    INSERT INTO simetra.rights_tx_pending (xid, kind, key, scope_kind_id, scope, maintenance)
    VALUES (txid_current(), 'principal-provision', p_member, '00000000-0000-4000-8000-000000006001'::uuid, v_old.org_id, false)
    ON CONFLICT (xid, kind, scope_kind_id, key) DO NOTHING;
    BEGIN
      INSERT INTO public.users (id, description, user_kind) VALUES (p_user, p_description, p_kind);
    EXCEPTION WHEN unique_violation THEN
      PERFORM 1 FROM public.users u WHERE u.id = p_user;
      IF FOUND THEN RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'command.conflict', DETAIL = 'exists'; END IF;
      RAISE;
    END;
    INSERT INTO simetra.service_users (user_id, kind, scope_kind_id, scope, member) VALUES (p_user, p_kind, '00000000-0000-4000-8000-000000006001'::uuid, v_old.org_id, p_member);
    UPDATE public.org_member m SET user_id = p_user WHERE m.id = p_member;
    RETURN;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context';
END
$simetra$;

;;

function:simetra.rights_container_held(text)
CREATE OR REPLACE FUNCTION simetra.rights_container_held(p_object text) RETURNS TABLE (container uuid, scope uuid) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $simetra$
#variable_conflict use_column
BEGIN
  IF (CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights' AND h.actor IS NOT DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  SELECT i.storage, i.storage_id, i.scope_kind_id, i.scope, i.container, i.custom_role, i.archetype, i.level, i.level_id FROM simetra.rights_tx_typed i WHERE i.xid = txid_current_if_assigned()
),
containers AS (
  SELECT i.level_id, i.container, i.scope_kind_id, i.scope FROM simetra.rights_tx_containers i WHERE i.xid = txid_current_if_assigned()
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
)
SELECT DISTINCT h.container, h.scope
FROM held h
JOIN (
  SELECT object, level_id
  FROM (VALUES
    ('project'::text, '00000000-0000-4000-8000-000000006020'::uuid)
  ) AS v(object, level_id)
) o ON o.level_id = h.level_id
WHERE h.level = 'container'
  AND o.object = rights_container_held.p_object;
  ELSIF (NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights') END AND NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.actor IS DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_my_scopes_live() s
  ),
  assignments AS (
    SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_role_assignments a
    LEFT JOIN public.global_roles c
      ON c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
      AND a.subject = (SELECT simetra.current_user_id())
    UNION ALL
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
    UNION ALL
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.team_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid
     AND s.scope = a.team_id
     AND s.member = a.subject
    LEFT JOIN public.team_roles c
      ON c.team_id = a.team_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
)
SELECT DISTINCT h.container, h.scope
FROM held h
JOIN (
  SELECT object, level_id
  FROM (VALUES
    ('project'::text, '00000000-0000-4000-8000-000000006020'::uuid)
  ) AS v(object, level_id)
) o ON o.level_id = h.level_id
WHERE h.level = 'container'
  AND o.object = rights_container_held.p_object;
  END IF;
END;
$simetra$;

;;

function:simetra.rights_container_held(text)
CREATE OR REPLACE FUNCTION simetra.rights_container_held(p_object text) RETURNS TABLE (container uuid, scope uuid) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $simetra$
#variable_conflict use_column
BEGIN
  IF (CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights' AND h.actor IS NOT DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  SELECT i.storage, i.storage_id, i.scope_kind_id, i.scope, i.container, i.custom_role, i.archetype, i.level, i.level_id FROM simetra.rights_tx_typed i WHERE i.xid = txid_current_if_assigned()
),
containers AS (
  SELECT i.level_id, i.container, i.scope_kind_id, i.scope FROM simetra.rights_tx_containers i WHERE i.xid = txid_current_if_assigned()
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
)
SELECT DISTINCT h.container, h.scope
FROM held h
JOIN (
  SELECT object, level_id
  FROM (VALUES
    ('project'::text, '00000000-0000-4000-8000-000000006020'::uuid)
  ) AS v(object, level_id)
) o ON o.level_id = h.level_id
WHERE h.level = 'container'
  AND o.object = rights_container_held.p_object;
  ELSIF (NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights') END AND NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.actor IS DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_my_scopes_live() s
  ),
  assignments AS (
    SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_role_assignments a
    LEFT JOIN public.global_roles c
      ON c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
      AND a.subject = (SELECT simetra.current_user_id())
    UNION ALL
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
)
SELECT DISTINCT h.container, h.scope
FROM held h
JOIN (
  SELECT object, level_id
  FROM (VALUES
    ('project'::text, '00000000-0000-4000-8000-000000006020'::uuid)
  ) AS v(object, level_id)
) o ON o.level_id = h.level_id
WHERE h.level = 'container'
  AND o.object = rights_container_held.p_object;
  END IF;
END;
$simetra$;

;;

function:simetra.rights_container_held(text)
CREATE OR REPLACE FUNCTION simetra.rights_container_held(p_object text) RETURNS TABLE (container uuid, scope uuid) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $simetra$
#variable_conflict use_column
BEGIN
  IF (CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights' AND h.actor IS NOT DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  SELECT i.storage, i.storage_id, i.scope_kind_id, i.scope, i.container, i.custom_role, i.archetype, i.level, i.level_id FROM simetra.rights_tx_typed i WHERE i.xid = txid_current_if_assigned()
),
containers AS (
  SELECT i.level_id, i.container, i.scope_kind_id, i.scope FROM simetra.rights_tx_containers i WHERE i.xid = txid_current_if_assigned()
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
)
SELECT DISTINCT h.container, h.scope
FROM held h
JOIN (
  SELECT object, level_id
  FROM (VALUES
    ('project'::text, '00000000-0000-4000-8000-000000006020'::uuid)
  ) AS v(object, level_id)
) o ON o.level_id = h.level_id
WHERE h.level = 'container'
  AND o.object = rights_container_held.p_object;
  ELSIF (NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights') END AND NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.actor IS DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_my_scopes_live() s
  ),
  assignments AS (
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
    FROM public.role_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
     AND k.key = src.role_key
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.member = src.member_id
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
     AND k.key = src.role_key
    WHERE src.member_id = (SELECT simetra.current_user_id())
      AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = src.member_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = src.member_id AND f.scope_kind_id IS NULL))
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
  UNION ALL
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.level = x.source_level
   AND r.level_id IS NOT DISTINCT FROM x.source_level_id
  WHERE x.storage = 'source'
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
)
SELECT DISTINCT h.container, h.scope
FROM held h
JOIN (
  SELECT object, level_id
  FROM (VALUES
    ('project'::text, '00000000-0000-4000-8000-000000006020'::uuid)
  ) AS v(object, level_id)
) o ON o.level_id = h.level_id
WHERE h.level = 'container'
  AND o.object = rights_container_held.p_object;
  END IF;
END;
$simetra$;

;;

function:simetra.rights_container_held(text)
CREATE OR REPLACE FUNCTION simetra.rights_container_held(p_object text) RETURNS TABLE (container uuid, scope uuid) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $simetra$
#variable_conflict use_column
BEGIN
  IF (CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights' AND h.actor IS NOT DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  SELECT i.storage, i.storage_id, i.scope_kind_id, i.scope, i.container, i.custom_role, i.archetype, i.level, i.level_id FROM simetra.rights_tx_typed i WHERE i.xid = txid_current_if_assigned()
),
containers AS (
  SELECT i.level_id, i.container, i.scope_kind_id, i.scope FROM simetra.rights_tx_containers i WHERE i.xid = txid_current_if_assigned()
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
)
SELECT DISTINCT h.container, h.scope
FROM held h
JOIN (
  SELECT object, level_id
  FROM (VALUES
    ('project'::text, '00000000-0000-4000-8000-000000006020'::uuid)
  ) AS v(object, level_id)
) o ON o.level_id = h.level_id
WHERE h.level = 'container'
  AND o.object = rights_container_held.p_object;
  ELSIF (NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights') END AND NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.actor IS DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_my_scopes_live() s
  ),
  assignments AS (
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
    FROM public.role_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
     AND k.key = src.role_key
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.member = src.member_id
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
     AND k.key = src.role_key
    WHERE src.member_id = (SELECT simetra.current_user_id())
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
  UNION ALL
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.level = x.source_level
   AND r.level_id IS NOT DISTINCT FROM x.source_level_id
  WHERE x.storage = 'source'
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
)
SELECT DISTINCT h.container, h.scope
FROM held h
JOIN (
  SELECT object, level_id
  FROM (VALUES
    ('project'::text, '00000000-0000-4000-8000-000000006020'::uuid)
  ) AS v(object, level_id)
) o ON o.level_id = h.level_id
WHERE h.level = 'container'
  AND o.object = rights_container_held.p_object;
  END IF;
END;
$simetra$;

;;

function:simetra.rights_container_held_of(uuid,text)
CREATE OR REPLACE FUNCTION simetra.rights_container_held_of(p_user uuid, p_object text) RETURNS TABLE (container uuid, scope uuid) LANGUAGE sql STABLE SET search_path = '' AS $simetra$
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_scopes_of(rights_container_held_of.p_user) s
  ),
  assignments AS (
    SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_role_assignments a
    LEFT JOIN public.global_roles c
      ON c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
      AND a.subject = (SELECT u.id FROM public.users u WHERE u.id = rights_container_held_of.p_user AND NOT u.invalid)
    UNION ALL
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
    UNION ALL
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.team_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid
     AND s.scope = a.team_id
     AND s.member = a.subject
    LEFT JOIN public.team_roles c
      ON c.team_id = a.team_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
)
SELECT DISTINCT h.container, h.scope
FROM held h
JOIN (
  SELECT object, level_id
  FROM (VALUES
    ('project'::text, '00000000-0000-4000-8000-000000006020'::uuid)
  ) AS v(object, level_id)
) o ON o.level_id = h.level_id
WHERE h.level = 'container'
  AND o.object = rights_container_held_of.p_object
$simetra$;

;;

function:simetra.rights_container_held_of(uuid,text)
CREATE OR REPLACE FUNCTION simetra.rights_container_held_of(p_user uuid, p_object text) RETURNS TABLE (container uuid, scope uuid) LANGUAGE sql STABLE SET search_path = '' AS $simetra$
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_scopes_of(rights_container_held_of.p_user) s
  ),
  assignments AS (
    SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_role_assignments a
    LEFT JOIN public.global_roles c
      ON c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
      AND a.subject = (SELECT u.id FROM public.users u WHERE u.id = rights_container_held_of.p_user AND NOT u.invalid)
    UNION ALL
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
)
SELECT DISTINCT h.container, h.scope
FROM held h
JOIN (
  SELECT object, level_id
  FROM (VALUES
    ('project'::text, '00000000-0000-4000-8000-000000006020'::uuid)
  ) AS v(object, level_id)
) o ON o.level_id = h.level_id
WHERE h.level = 'container'
  AND o.object = rights_container_held_of.p_object
$simetra$;

;;

function:simetra.rights_container_held_of(uuid,text)
CREATE OR REPLACE FUNCTION simetra.rights_container_held_of(p_user uuid, p_object text) RETURNS TABLE (container uuid, scope uuid) LANGUAGE sql STABLE SET search_path = '' AS $simetra$
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_scopes_of(rights_container_held_of.p_user) s
  ),
  assignments AS (
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
    FROM public.role_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
     AND k.key = src.role_key
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.member = src.member_id
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
     AND k.key = src.role_key
    WHERE src.member_id = (SELECT u.id FROM public.users u WHERE u.id = rights_container_held_of.p_user AND NOT u.invalid)
      AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = src.member_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = src.member_id AND f.scope_kind_id IS NULL))
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
  UNION ALL
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.level = x.source_level
   AND r.level_id IS NOT DISTINCT FROM x.source_level_id
  WHERE x.storage = 'source'
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
)
SELECT DISTINCT h.container, h.scope
FROM held h
JOIN (
  SELECT object, level_id
  FROM (VALUES
    ('project'::text, '00000000-0000-4000-8000-000000006020'::uuid)
  ) AS v(object, level_id)
) o ON o.level_id = h.level_id
WHERE h.level = 'container'
  AND o.object = rights_container_held_of.p_object
$simetra$;

;;

function:simetra.rights_container_held_of(uuid,text)
CREATE OR REPLACE FUNCTION simetra.rights_container_held_of(p_user uuid, p_object text) RETURNS TABLE (container uuid, scope uuid) LANGUAGE sql STABLE SET search_path = '' AS $simetra$
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_scopes_of(rights_container_held_of.p_user) s
  ),
  assignments AS (
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
    FROM public.role_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
     AND k.key = src.role_key
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.member = src.member_id
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
     AND k.key = src.role_key
    WHERE src.member_id = rights_container_held_of.p_user
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
  UNION ALL
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.level = x.source_level
   AND r.level_id IS NOT DISTINCT FROM x.source_level_id
  WHERE x.storage = 'source'
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
)
SELECT DISTINCT h.container, h.scope
FROM held h
JOIN (
  SELECT object, level_id
  FROM (VALUES
    ('project'::text, '00000000-0000-4000-8000-000000006020'::uuid)
  ) AS v(object, level_id)
) o ON o.level_id = h.level_id
WHERE h.level = 'container'
  AND o.object = rights_container_held_of.p_object
$simetra$;

;;

function:simetra.rights_detail_of(uuid)
CREATE OR REPLACE FUNCTION simetra.rights_detail_of(p_user uuid) RETURNS TABLE (level text, level_id uuid, scope uuid, container uuid, object text, action text, extent text, dimension_id uuid, role_id uuid, custom_role uuid, via text) LANGUAGE sql STABLE SET search_path = '' AS $simetra$
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_scopes_of(rights_detail_of.p_user) s
  ),
  assignments AS (
    SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_role_assignments a
    LEFT JOIN public.global_roles c
      ON c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
      AND a.subject = (SELECT u.id FROM public.users u WHERE u.id = rights_detail_of.p_user AND NOT u.invalid)
    UNION ALL
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
    UNION ALL
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.team_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid
     AND s.scope = a.team_id
     AND s.member = a.subject
    LEFT JOIN public.team_roles c
      ON c.team_id = a.team_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
  FROM public.global_roles_delta d
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         d.org_id AS scope_key
  FROM public.org_roles_delta d
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         d.team_id AS scope_key
  FROM public.team_roles_delta d
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id, w.via
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, 'archetype'::text AS via, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, NULL AS via, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id, 'delta'::text AS via
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow'
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.via,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id, k.via
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.via, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, NULL AS via, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.via,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id, k.via
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.via, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, NULL AS via, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id, c.archetype AS role_id, c.custom_role AS custom_role, c.via AS via
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id, r.role_id AS role_id, NULL::uuid AS custom_role, 'archetype'::text AS via
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT u.id FROM public.users u WHERE u.id = rights_detail_of.p_user AND NOT u.invalid) IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = (SELECT u.id FROM public.users u WHERE u.id = rights_detail_of.p_user AND NOT u.invalid) AND su.user_kind IN ('machine', 'system'))
$simetra$;

;;

function:simetra.rights_detail_of(uuid)
CREATE OR REPLACE FUNCTION simetra.rights_detail_of(p_user uuid) RETURNS TABLE (level text, level_id uuid, scope uuid, container uuid, object text, action text, extent text, dimension_id uuid, role_id uuid, custom_role uuid, via text) LANGUAGE sql STABLE SET search_path = '' AS $simetra$
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_scopes_of(rights_detail_of.p_user) s
  ),
  assignments AS (
    SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_role_assignments a
    LEFT JOIN public.global_roles c
      ON c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
      AND a.subject = (SELECT u.id FROM public.users u WHERE u.id = rights_detail_of.p_user AND NOT u.invalid)
    UNION ALL
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
  FROM public.global_roles_delta d
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         d.org_id AS scope_key
  FROM public.org_roles_delta d
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id, w.via
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, 'archetype'::text AS via, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, NULL AS via, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id, 'delta'::text AS via
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow'
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.via,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id, k.via
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.via, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, NULL AS via, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.via,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id, k.via
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.via, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, NULL AS via, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id, c.archetype AS role_id, c.custom_role AS custom_role, c.via AS via
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id, r.role_id AS role_id, NULL::uuid AS custom_role, 'archetype'::text AS via
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT u.id FROM public.users u WHERE u.id = rights_detail_of.p_user AND NOT u.invalid) IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = (SELECT u.id FROM public.users u WHERE u.id = rights_detail_of.p_user AND NOT u.invalid) AND su.user_kind IN ('machine', 'system'))
$simetra$;

;;

function:simetra.rights_detail_of(uuid)
CREATE OR REPLACE FUNCTION simetra.rights_detail_of(p_user uuid) RETURNS TABLE (level text, level_id uuid, scope uuid, container uuid, object text, action text, extent text, dimension_id uuid, role_id uuid, custom_role uuid, via text) LANGUAGE sql STABLE SET search_path = '' AS $simetra$
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_scopes_of(rights_detail_of.p_user) s
  ),
  assignments AS (
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
    FROM public.role_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
     AND k.key = src.role_key
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.member = src.member_id
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
     AND k.key = src.role_key
    WHERE src.member_id = (SELECT u.id FROM public.users u WHERE u.id = rights_detail_of.p_user AND NOT u.invalid)
      AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = src.member_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = src.member_id AND f.scope_kind_id IS NULL))
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
  UNION ALL
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.level = x.source_level
   AND r.level_id IS NOT DISTINCT FROM x.source_level_id
  WHERE x.storage = 'source'
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         d.org_id AS scope_key
  FROM public.org_roles_delta d
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id, w.via
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, 'archetype'::text AS via, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, NULL AS via, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id, 'delta'::text AS via
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow'
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.via,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id, k.via
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.via, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, NULL AS via, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.via,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id, k.via
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.via, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, NULL AS via, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id, c.archetype AS role_id, c.custom_role AS custom_role, c.via AS via
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id, r.role_id AS role_id, NULL::uuid AS custom_role, 'archetype'::text AS via
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT u.id FROM public.users u WHERE u.id = rights_detail_of.p_user AND NOT u.invalid) IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = (SELECT u.id FROM public.users u WHERE u.id = rights_detail_of.p_user AND NOT u.invalid) AND su.user_kind IN ('machine', 'system'))
$simetra$;

;;

function:simetra.rights_detail_of(uuid)
CREATE OR REPLACE FUNCTION simetra.rights_detail_of(p_user uuid) RETURNS TABLE (level text, level_id uuid, scope uuid, container uuid, object text, action text, extent text, dimension_id uuid, role_id uuid, custom_role uuid, via text) LANGUAGE sql STABLE SET search_path = '' AS $simetra$
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_scopes_of(rights_detail_of.p_user) s
  ),
  assignments AS (
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
    FROM public.role_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
     AND k.key = src.role_key
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.member = src.member_id
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
     AND k.key = src.role_key
    WHERE src.member_id = rights_detail_of.p_user
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
  UNION ALL
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.level = x.source_level
   AND r.level_id IS NOT DISTINCT FROM x.source_level_id
  WHERE x.storage = 'source'
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         d.org_id AS scope_key
  FROM public.org_roles_delta d
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id, w.via
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, 'archetype'::text AS via, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, NULL AS via, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id, 'delta'::text AS via
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow'
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.via,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id, k.via
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.via, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, NULL AS via, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.via,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id, k.via
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.via, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, NULL AS via, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id, c.archetype AS role_id, c.custom_role AS custom_role, c.via AS via
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id, r.role_id AS role_id, NULL::uuid AS custom_role, 'archetype'::text AS via
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND rights_detail_of.p_user IS NOT NULL
$simetra$;

;;

function:simetra.rights_mine()
CREATE OR REPLACE FUNCTION simetra.rights_mine() RETURNS TABLE (level text, level_id uuid, scope uuid, container uuid, object text, action text, extent text, dimension_id uuid) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $simetra$
#variable_conflict use_column
BEGIN
  IF (CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights' AND h.actor IS NOT DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  SELECT i.storage, i.storage_id, i.scope_kind_id, i.scope, i.container, i.custom_role, i.archetype, i.level, i.level_id FROM simetra.rights_tx_typed i WHERE i.xid = txid_current_if_assigned()
),
containers AS (
  SELECT i.level_id, i.container, i.scope_kind_id, i.scope FROM simetra.rights_tx_containers i WHERE i.xid = txid_current_if_assigned()
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT i.storage, i.storage_id, i.custom_role, i.scope_key, i.effect, i.object, i.action, i.extent, i.dimension_id FROM simetra.rights_tx_deltas i WHERE i.xid = txid_current_if_assigned()
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow'
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT simetra.current_user_id()) IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = (SELECT simetra.current_user_id()) AND su.user_kind IN ('machine', 'system'));
  ELSIF (NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights') END AND NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.actor IS DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_my_scopes_live() s
  ),
  assignments AS (
    SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_role_assignments a
    LEFT JOIN public.global_roles c
      ON c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
      AND a.subject = (SELECT simetra.current_user_id())
    UNION ALL
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
    UNION ALL
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.team_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid
     AND s.scope = a.team_id
     AND s.member = a.subject
    LEFT JOIN public.team_roles c
      ON c.team_id = a.team_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
  FROM public.global_roles_delta d
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         d.org_id AS scope_key
  FROM public.org_roles_delta d
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         d.team_id AS scope_key
  FROM public.team_roles_delta d
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow'
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT simetra.current_user_id()) IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = (SELECT simetra.current_user_id()) AND su.user_kind IN ('machine', 'system'));
  END IF;
END;
$simetra$;

;;

function:simetra.rights_mine()
CREATE OR REPLACE FUNCTION simetra.rights_mine() RETURNS TABLE (level text, level_id uuid, scope uuid, container uuid, object text, action text, extent text, dimension_id uuid) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $simetra$
#variable_conflict use_column
BEGIN
  IF (CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights' AND h.actor IS NOT DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  SELECT i.storage, i.storage_id, i.scope_kind_id, i.scope, i.container, i.custom_role, i.archetype, i.level, i.level_id FROM simetra.rights_tx_typed i WHERE i.xid = txid_current_if_assigned()
),
containers AS (
  SELECT i.level_id, i.container, i.scope_kind_id, i.scope FROM simetra.rights_tx_containers i WHERE i.xid = txid_current_if_assigned()
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT i.storage, i.storage_id, i.custom_role, i.scope_key, i.effect, i.object, i.action, i.extent, i.dimension_id FROM simetra.rights_tx_deltas i WHERE i.xid = txid_current_if_assigned()
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow'
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT simetra.current_user_id()) IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = (SELECT simetra.current_user_id()) AND su.user_kind IN ('machine', 'system'));
  ELSIF (NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights') END AND NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.actor IS DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_my_scopes_live() s
  ),
  assignments AS (
    SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_role_assignments a
    LEFT JOIN public.global_roles c
      ON c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
      AND a.subject = (SELECT simetra.current_user_id())
    UNION ALL
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
  FROM public.global_roles_delta d
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         d.org_id AS scope_key
  FROM public.org_roles_delta d
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow'
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT simetra.current_user_id()) IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = (SELECT simetra.current_user_id()) AND su.user_kind IN ('machine', 'system'));
  END IF;
END;
$simetra$;

;;

function:simetra.rights_mine()
CREATE OR REPLACE FUNCTION simetra.rights_mine() RETURNS TABLE (level text, level_id uuid, scope uuid, container uuid, object text, action text, extent text, dimension_id uuid) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $simetra$
#variable_conflict use_column
BEGIN
  IF (CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights' AND h.actor IS NOT DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  SELECT i.storage, i.storage_id, i.scope_kind_id, i.scope, i.container, i.custom_role, i.archetype, i.level, i.level_id FROM simetra.rights_tx_typed i WHERE i.xid = txid_current_if_assigned()
),
containers AS (
  SELECT i.level_id, i.container, i.scope_kind_id, i.scope FROM simetra.rights_tx_containers i WHERE i.xid = txid_current_if_assigned()
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT i.storage, i.storage_id, i.custom_role, i.scope_key, i.effect, i.object, i.action, i.extent, i.dimension_id FROM simetra.rights_tx_deltas i WHERE i.xid = txid_current_if_assigned()
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow'
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT simetra.current_user_id()) IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = (SELECT simetra.current_user_id()) AND su.user_kind IN ('machine', 'system'));
  ELSIF (NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights') END AND NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.actor IS DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_my_scopes_live() s
  ),
  assignments AS (
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
    FROM public.role_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
     AND k.key = src.role_key
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.member = src.member_id
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
     AND k.key = src.role_key
    WHERE src.member_id = (SELECT simetra.current_user_id())
      AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = src.member_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = src.member_id AND f.scope_kind_id IS NULL))
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
  UNION ALL
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.level = x.source_level
   AND r.level_id IS NOT DISTINCT FROM x.source_level_id
  WHERE x.storage = 'source'
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         d.org_id AS scope_key
  FROM public.org_roles_delta d
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow'
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT simetra.current_user_id()) IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = (SELECT simetra.current_user_id()) AND su.user_kind IN ('machine', 'system'));
  END IF;
END;
$simetra$;

;;

function:simetra.rights_mine()
CREATE OR REPLACE FUNCTION simetra.rights_mine() RETURNS TABLE (level text, level_id uuid, scope uuid, container uuid, object text, action text, extent text, dimension_id uuid) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $simetra$
#variable_conflict use_column
BEGIN
  IF (CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights' AND h.actor IS NOT DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  SELECT i.storage, i.storage_id, i.scope_kind_id, i.scope, i.container, i.custom_role, i.archetype, i.level, i.level_id FROM simetra.rights_tx_typed i WHERE i.xid = txid_current_if_assigned()
),
containers AS (
  SELECT i.level_id, i.container, i.scope_kind_id, i.scope FROM simetra.rights_tx_containers i WHERE i.xid = txid_current_if_assigned()
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT i.storage, i.storage_id, i.custom_role, i.scope_key, i.effect, i.object, i.action, i.extent, i.dimension_id FROM simetra.rights_tx_deltas i WHERE i.xid = txid_current_if_assigned()
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow'
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT simetra.current_user_id()) IS NOT NULL;
  ELSIF (NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights') END AND NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.actor IS DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_my_scopes_live() s
  ),
  assignments AS (
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
    FROM public.role_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
     AND k.key = src.role_key
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.member = src.member_id
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
     AND k.key = src.role_key
    WHERE src.member_id = (SELECT simetra.current_user_id())
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
  UNION ALL
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.level = x.source_level
   AND r.level_id IS NOT DISTINCT FROM x.source_level_id
  WHERE x.storage = 'source'
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         d.org_id AS scope_key
  FROM public.org_roles_delta d
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow'
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT simetra.current_user_id()) IS NOT NULL;
  END IF;
END;
$simetra$;

;;

function:simetra.rights_mine(text,text)
CREATE OR REPLACE FUNCTION simetra.rights_mine(p_action text, p_object text) RETURNS TABLE (level text, level_id uuid, scope uuid, container uuid, object text, action text, extent text, dimension_id uuid) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $simetra$
#variable_conflict use_column
BEGIN
  IF (CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights' AND h.actor IS NOT DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  SELECT i.storage, i.storage_id, i.scope_kind_id, i.scope, i.container, i.custom_role, i.archetype, i.level, i.level_id FROM simetra.rights_tx_typed i WHERE i.xid = txid_current_if_assigned()
),
containers AS (
  SELECT i.level_id, i.container, i.scope_kind_id, i.scope FROM simetra.rights_tx_containers i WHERE i.xid = txid_current_if_assigned()
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT i.storage, i.storage_id, i.custom_role, i.scope_key, i.effect, i.object, i.action, i.extent, i.dimension_id FROM simetra.rights_tx_deltas i WHERE i.xid = txid_current_if_assigned()
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      WHERE p.object = rights_mine.p_object AND p.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL AND d.object = rights_mine.p_object AND d.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow' AND d.object = rights_mine.p_object AND d.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT simetra.current_user_id()) IS NOT NULL AND p.object = rights_mine.p_object AND p.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
  AND NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = (SELECT simetra.current_user_id()) AND su.user_kind IN ('machine', 'system'));
  ELSIF (NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights') END AND NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.actor IS DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_my_scopes_live() s
  ),
  assignments AS (
    SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_role_assignments a
    LEFT JOIN public.global_roles c
      ON c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
      AND a.subject = (SELECT simetra.current_user_id())
    UNION ALL
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
    UNION ALL
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.team_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid
     AND s.scope = a.team_id
     AND s.member = a.subject
    LEFT JOIN public.team_roles c
      ON c.team_id = a.team_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
  FROM public.global_roles_delta d
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         d.org_id AS scope_key
  FROM public.org_roles_delta d
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         d.team_id AS scope_key
  FROM public.team_roles_delta d
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      WHERE p.object = rights_mine.p_object AND p.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL AND d.object = rights_mine.p_object AND d.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow' AND d.object = rights_mine.p_object AND d.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT simetra.current_user_id()) IS NOT NULL AND p.object = rights_mine.p_object AND p.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
  AND NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = (SELECT simetra.current_user_id()) AND su.user_kind IN ('machine', 'system'));
  END IF;
END;
$simetra$;

;;

function:simetra.rights_mine(text,text)
CREATE OR REPLACE FUNCTION simetra.rights_mine(p_action text, p_object text) RETURNS TABLE (level text, level_id uuid, scope uuid, container uuid, object text, action text, extent text, dimension_id uuid) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $simetra$
#variable_conflict use_column
BEGIN
  IF (CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights' AND h.actor IS NOT DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  SELECT i.storage, i.storage_id, i.scope_kind_id, i.scope, i.container, i.custom_role, i.archetype, i.level, i.level_id FROM simetra.rights_tx_typed i WHERE i.xid = txid_current_if_assigned()
),
containers AS (
  SELECT i.level_id, i.container, i.scope_kind_id, i.scope FROM simetra.rights_tx_containers i WHERE i.xid = txid_current_if_assigned()
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT i.storage, i.storage_id, i.custom_role, i.scope_key, i.effect, i.object, i.action, i.extent, i.dimension_id FROM simetra.rights_tx_deltas i WHERE i.xid = txid_current_if_assigned()
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      WHERE p.object = rights_mine.p_object AND p.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL AND d.object = rights_mine.p_object AND d.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow' AND d.object = rights_mine.p_object AND d.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT simetra.current_user_id()) IS NOT NULL AND p.object = rights_mine.p_object AND p.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
  AND NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = (SELECT simetra.current_user_id()) AND su.user_kind IN ('machine', 'system'));
  ELSIF (NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights') END AND NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.actor IS DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_my_scopes_live() s
  ),
  assignments AS (
    SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_role_assignments a
    LEFT JOIN public.global_roles c
      ON c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
      AND a.subject = (SELECT simetra.current_user_id())
    UNION ALL
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
  FROM public.global_roles_delta d
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         d.org_id AS scope_key
  FROM public.org_roles_delta d
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      WHERE p.object = rights_mine.p_object AND p.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL AND d.object = rights_mine.p_object AND d.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow' AND d.object = rights_mine.p_object AND d.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT simetra.current_user_id()) IS NOT NULL AND p.object = rights_mine.p_object AND p.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
  AND NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = (SELECT simetra.current_user_id()) AND su.user_kind IN ('machine', 'system'));
  END IF;
END;
$simetra$;

;;

function:simetra.rights_mine(text,text)
CREATE OR REPLACE FUNCTION simetra.rights_mine(p_action text, p_object text) RETURNS TABLE (level text, level_id uuid, scope uuid, container uuid, object text, action text, extent text, dimension_id uuid) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $simetra$
#variable_conflict use_column
BEGIN
  IF (CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights' AND h.actor IS NOT DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  SELECT i.storage, i.storage_id, i.scope_kind_id, i.scope, i.container, i.custom_role, i.archetype, i.level, i.level_id FROM simetra.rights_tx_typed i WHERE i.xid = txid_current_if_assigned()
),
containers AS (
  SELECT i.level_id, i.container, i.scope_kind_id, i.scope FROM simetra.rights_tx_containers i WHERE i.xid = txid_current_if_assigned()
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT i.storage, i.storage_id, i.custom_role, i.scope_key, i.effect, i.object, i.action, i.extent, i.dimension_id FROM simetra.rights_tx_deltas i WHERE i.xid = txid_current_if_assigned()
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      WHERE p.object = rights_mine.p_object AND p.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL AND d.object = rights_mine.p_object AND d.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow' AND d.object = rights_mine.p_object AND d.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT simetra.current_user_id()) IS NOT NULL AND p.object = rights_mine.p_object AND p.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
  AND NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = (SELECT simetra.current_user_id()) AND su.user_kind IN ('machine', 'system'));
  ELSIF (NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights') END AND NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.actor IS DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_my_scopes_live() s
  ),
  assignments AS (
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
    FROM public.role_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
     AND k.key = src.role_key
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.member = src.member_id
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
     AND k.key = src.role_key
    WHERE src.member_id = (SELECT simetra.current_user_id())
      AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = src.member_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = src.member_id AND f.scope_kind_id IS NULL))
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
  UNION ALL
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.level = x.source_level
   AND r.level_id IS NOT DISTINCT FROM x.source_level_id
  WHERE x.storage = 'source'
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         d.org_id AS scope_key
  FROM public.org_roles_delta d
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      WHERE p.object = rights_mine.p_object AND p.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL AND d.object = rights_mine.p_object AND d.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow' AND d.object = rights_mine.p_object AND d.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT simetra.current_user_id()) IS NOT NULL AND p.object = rights_mine.p_object AND p.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
  AND NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = (SELECT simetra.current_user_id()) AND su.user_kind IN ('machine', 'system'));
  END IF;
END;
$simetra$;

;;

function:simetra.rights_mine(text,text)
CREATE OR REPLACE FUNCTION simetra.rights_mine(p_action text, p_object text) RETURNS TABLE (level text, level_id uuid, scope uuid, container uuid, object text, action text, extent text, dimension_id uuid) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $simetra$
#variable_conflict use_column
BEGIN
  IF (CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights' AND h.actor IS NOT DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  SELECT i.storage, i.storage_id, i.scope_kind_id, i.scope, i.container, i.custom_role, i.archetype, i.level, i.level_id FROM simetra.rights_tx_typed i WHERE i.xid = txid_current_if_assigned()
),
containers AS (
  SELECT i.level_id, i.container, i.scope_kind_id, i.scope FROM simetra.rights_tx_containers i WHERE i.xid = txid_current_if_assigned()
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT i.storage, i.storage_id, i.custom_role, i.scope_key, i.effect, i.object, i.action, i.extent, i.dimension_id FROM simetra.rights_tx_deltas i WHERE i.xid = txid_current_if_assigned()
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      WHERE p.object = rights_mine.p_object AND p.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL AND d.object = rights_mine.p_object AND d.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow' AND d.object = rights_mine.p_object AND d.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT simetra.current_user_id()) IS NOT NULL AND p.object = rights_mine.p_object AND p.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action));
  ELSIF (NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.fact = 'rights') END AND NOT CASE WHEN txid_current_if_assigned() IS NULL THEN false ELSE EXISTS (SELECT 1 FROM simetra.rights_tx_header h WHERE h.xid = txid_current_if_assigned() AND h.actor IS DISTINCT FROM (SELECT simetra.current_user_id())) END) THEN
    RETURN QUERY
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_my_scopes_live() s
  ),
  assignments AS (
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
    FROM public.role_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
     AND k.key = src.role_key
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.member = src.member_id
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
     AND k.key = src.role_key
    WHERE src.member_id = (SELECT simetra.current_user_id())
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
  UNION ALL
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.level = x.source_level
   AND r.level_id IS NOT DISTINCT FROM x.source_level_id
  WHERE x.storage = 'source'
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         d.org_id AS scope_key
  FROM public.org_roles_delta d
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      WHERE p.object = rights_mine.p_object AND p.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL AND d.object = rights_mine.p_object AND d.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow' AND d.object = rights_mine.p_object AND d.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action))
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT simetra.current_user_id()) IS NOT NULL AND p.object = rights_mine.p_object AND p.action = ANY (ARRAY[rights_mine.p_action] || ARRAY(SELECT q.required FROM simetra.rights_requires() q WHERE q.object = rights_mine.p_object AND q.action = rights_mine.p_action));
  END IF;
END;
$simetra$;

;;

function:simetra.rights_mine_live()
CREATE OR REPLACE FUNCTION simetra.rights_mine_live() RETURNS TABLE (level text, level_id uuid, scope uuid, container uuid, object text, action text, extent text, dimension_id uuid) LANGUAGE sql STABLE SET search_path = '' AS $simetra$
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_my_scopes_live() s
  ),
  assignments AS (
    SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_role_assignments a
    LEFT JOIN public.global_roles c
      ON c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
      AND a.subject = (SELECT simetra.current_user_id())
    UNION ALL
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
    UNION ALL
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, a.team_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006008'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.team_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid
     AND s.scope = a.team_id
     AND s.member = a.subject
    LEFT JOIN public.team_roles c
      ON c.team_id = a.team_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
  FROM public.global_roles_delta d
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         d.org_id AS scope_key
  FROM public.org_roles_delta d
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006008'::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         d.team_id AS scope_key
  FROM public.team_roles_delta d
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow'
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT simetra.current_user_id()) IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = (SELECT simetra.current_user_id()) AND su.user_kind IN ('machine', 'system'))
$simetra$;

;;

function:simetra.rights_mine_live()
CREATE OR REPLACE FUNCTION simetra.rights_mine_live() RETURNS TABLE (level text, level_id uuid, scope uuid, container uuid, object text, action text, extent text, dimension_id uuid) LANGUAGE sql STABLE SET search_path = '' AS $simetra$
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_my_scopes_live() s
  ),
  assignments AS (
    SELECT 'global'::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           NULL::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_role_assignments a
    LEFT JOIN public.global_roles c
      ON c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
      AND a.subject = (SELECT simetra.current_user_id())
    UNION ALL
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT 'global'::text AS storage, NULL::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         '00000000-0000-0000-0000-000000000000'::uuid AS scope_key
  FROM public.global_roles_delta d
  UNION ALL
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         d.org_id AS scope_key
  FROM public.org_roles_delta d
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow'
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT simetra.current_user_id()) IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = (SELECT simetra.current_user_id()) AND su.user_kind IN ('machine', 'system'))
$simetra$;

;;

function:simetra.rights_mine_live()
CREATE OR REPLACE FUNCTION simetra.rights_mine_live() RETURNS TABLE (level text, level_id uuid, scope uuid, container uuid, object text, action text, extent text, dimension_id uuid) LANGUAGE sql STABLE SET search_path = '' AS $simetra$
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_my_scopes_live() s
  ),
  assignments AS (
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
    FROM public.role_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
     AND k.key = src.role_key
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.member = src.member_id
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
     AND k.key = src.role_key
    WHERE src.member_id = (SELECT simetra.current_user_id())
      AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = src.member_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = src.member_id AND f.scope_kind_id IS NULL))
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
  UNION ALL
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.level = x.source_level
   AND r.level_id IS NOT DISTINCT FROM x.source_level_id
  WHERE x.storage = 'source'
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         d.org_id AS scope_key
  FROM public.org_roles_delta d
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow'
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT simetra.current_user_id()) IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = (SELECT simetra.current_user_id()) AND su.user_kind IN ('machine', 'system'))
$simetra$;

;;

function:simetra.rights_mine_live()
CREATE OR REPLACE FUNCTION simetra.rights_mine_live() RETURNS TABLE (level text, level_id uuid, scope uuid, container uuid, object text, action text, extent text, dimension_id uuid) LANGUAGE sql STABLE SET search_path = '' AS $simetra$
WITH typed AS (
  WITH my_scopes AS (
    SELECT s.scope_kind_id, s.scope, s.member
    FROM simetra.rights_my_scopes_live() s
  ),
  assignments AS (
    SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, a.org_id AS scope, a.container AS container, a.custom_role AS custom_role,
           CASE WHEN a.custom_role IS NULL THEN a.archetype ELSE c.archetype END AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id
    FROM public.org_role_assignments a
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.scope = a.org_id
     AND s.member = a.subject
    LEFT JOIN public.org_roles c
      ON c.org_id = a.org_id
     AND c.id = a.custom_role
     AND NOT c.deletion_mark
    WHERE NOT a.deletion_mark
      AND (a.custom_role IS NULL) = (c.id IS NULL)
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006121'::uuid AS storage_id, s.scope AS scope, src.project_id AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, 'container'::text AS source_level, '00000000-0000-4000-8000-000000006020'::uuid AS source_level_id
    FROM public.role_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006121'::uuid
     AND k.key = src.role_key
    JOIN my_scopes s
      ON s.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid
     AND s.member = src.member_id
    UNION ALL
    SELECT 'source'::text AS storage, '00000000-0000-4000-8000-000000006123'::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, k.role_id AS archetype,
           NULL::uuid AS scope_kind_id, 'global'::text AS source_level, NULL::uuid AS source_level_id
    FROM public.global_grant src
    JOIN simetra.rights_source_keys() k
      ON k.source_id = '00000000-0000-4000-8000-000000006123'::uuid
     AND k.key = src.role_key
    WHERE src.member_id = (SELECT simetra.current_user_id())
  )
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.storage = x.storage
   AND r.storage_id IS NOT DISTINCT FROM x.storage_id
  UNION ALL
  SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id
  FROM assignments x
  JOIN simetra.rights_roles() r
    ON r.role_id = x.archetype
   AND r.level = x.source_level
   AND r.level_id IS NOT DISTINCT FROM x.source_level_id
  WHERE x.storage = 'source'
),
containers AS (
  SELECT '00000000-0000-4000-8000-000000006020'::uuid AS level_id, k.id AS container, '00000000-0000-4000-8000-000000006001'::uuid AS scope_kind_id, k.org_id AS scope
  FROM public.project k
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT 'scope'::text AS storage, '00000000-0000-4000-8000-000000006001'::uuid AS storage_id, d.parent_id AS custom_role,
         d.object AS object, d.action AS action, d.extent AS extent, d.dimension AS dimension_id, d.effect AS effect,
         d.org_id AS scope_key
  FROM public.org_roles_delta d
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow'
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT simetra.current_user_id()) IS NOT NULL
$simetra$;

;;

function:simetra.rights_role_grants(text,uuid,uuid,jsonb)
CREATE OR REPLACE FUNCTION simetra.rights_role_grants(p_level text, p_level_id uuid, p_archetype uuid, p_delta jsonb) RETURNS TABLE (object text, action text, extent text, dimension_id uuid) LANGUAGE sql STABLE SET search_path = '' AS $simetra$
WITH typed AS (
  SELECT r.role_id FROM simetra.rights_roles() r
  WHERE r.role_id = rights_role_grants.p_archetype AND r.level = rights_role_grants.p_level AND r.level_id IS NOT DISTINCT FROM rights_role_grants.p_level_id
), deltas AS (
  SELECT d.object, d.action, d.extent, d.dimension AS dimension_id, d.effect
  FROM jsonb_to_recordset(rights_role_grants.p_delta) AS d(object text, action text, extent text, dimension uuid, effect text)
), role_rows AS (
  SELECT NULL::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, rights_role_grants.p_archetype AS archetype, rights_role_grants.p_level AS level, rights_role_grants.p_level_id AS level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT p.object, p.action, p.extent, p.dimension_id FROM typed r JOIN simetra.rights_projection() p ON p.role_id = r.role_id
    EXCEPT
    SELECT d.object, d.action, d.extent, d.dimension_id FROM deltas d WHERE d.effect = 'deny'
  ) k
  UNION ALL
  SELECT NULL::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, rights_role_grants.p_archetype AS archetype, rights_role_grants.p_level AS level, rights_role_grants.p_level_id AS level_id, d.object, d.action, d.extent, d.dimension_id
  FROM typed r CROSS JOIN deltas d JOIN simetra.rights_domain() m
    ON m.level = rights_role_grants.p_level AND m.level_id IS NOT DISTINCT FROM rights_role_grants.p_level_id
   AND m.object = d.object AND m.action = d.action AND m.extent = d.extent AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow'
), closure_1 AS (
WITH ranked AS (
  SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
         dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
  FROM role_rows g
), unmet_extent AS (
  SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
  FROM ranked g
  JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
  EXCEPT
  SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
  FROM ranked s
  JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
), unmet AS (
  SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
    FROM (
      SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
      FROM unmet_extent u
      UNION ALL
      SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
      FROM ranked s
      JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
      WHERE s.extent = 'any'
    ) c
  ) w
  WHERE NOT w.rescued
)
SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
FROM (
  SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
  FROM (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
    FROM ranked g
    UNION ALL
    SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
    FROM unmet u
  ) r
) k
WHERE NOT k.dropped
), closure_2 AS (
WITH ranked AS (
  SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
         dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
  FROM closure_1 g
), unmet_extent AS (
  SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
  FROM ranked g
  JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
  EXCEPT
  SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
  FROM ranked s
  JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
), unmet AS (
  SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
    FROM (
      SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
      FROM unmet_extent u
      UNION ALL
      SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
      FROM ranked s
      JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
      WHERE s.extent = 'any'
    ) c
  ) w
  WHERE NOT w.rescued
)
SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
FROM (
  SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
  FROM (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
    FROM ranked g
    UNION ALL
    SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
    FROM unmet u
  ) r
) k
WHERE NOT k.dropped
)
SELECT DISTINCT object, action, extent, dimension_id FROM closure_2
$simetra$;

;;

function:simetra.rights_tx_check()
CREATE OR REPLACE FUNCTION simetra.rights_tx_check() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_pending simetra.rights_tx_pending%ROWTYPE;
BEGIN
  SELECT * INTO v_pending FROM simetra.rights_tx_pending p
  WHERE p.xid = NEW.xid AND p.kind = NEW.kind AND p.scope_kind_id = NEW.scope_kind_id AND p.key = NEW.key FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF v_pending.kind IN ('actor', 'role', 'assignment') AND NOT v_pending.maintenance THEN
    IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_start WHERE xid = v_pending.xid) THEN
      INSERT INTO simetra.rights_tx_start (xid, level, level_id, scope, container, object, action, extent, dimension_id, full_access)
      SELECT v_pending.xid, r.level, r.level_id, r.scope, r.container, r.object, r.action, r.extent, r.dimension_id, false FROM (WITH typed AS (
  SELECT i.storage, i.storage_id, i.scope_kind_id, i.scope, i.container, i.custom_role, i.archetype, i.level, i.level_id FROM simetra.rights_tx_typed i WHERE i.xid = v_pending.xid
),
containers AS (
  SELECT i.level_id, i.container, i.scope_kind_id, i.scope FROM simetra.rights_tx_containers i WHERE i.xid = v_pending.xid
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT i.storage, i.storage_id, i.custom_role, i.scope_key, i.effect, i.object, i.action, i.extent, i.dimension_id FROM simetra.rights_tx_deltas i WHERE i.xid = v_pending.xid
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow'
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT h.actor FROM simetra.rights_tx_header h WHERE h.xid = v_pending.xid AND h.fact = 'rights') IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = (SELECT h.actor FROM simetra.rights_tx_header h WHERE h.xid = v_pending.xid AND h.fact = 'rights') AND su.user_kind IN ('machine', 'system'))) r;
      INSERT INTO simetra.rights_tx_start (xid, level, level_id, scope, full_access)
      SELECT v_pending.xid, h.level, h.level_id, h.scope, true FROM simetra.rights_tx_holders h WHERE h.xid = v_pending.xid;
      INSERT INTO simetra.rights_tx_start (xid, full_access) VALUES (v_pending.xid, false);
    END IF;
  END IF;
IF v_pending.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid THEN
  IF v_pending.kind = 'role' THEN
    IF EXISTS (SELECT 1 FROM public.org_roles r WHERE r.id = v_pending.key AND r.org_id = v_pending.scope AND r.deletion_mark)
       AND EXISTS (SELECT 1 FROM public.org_role_assignments a WHERE a.custom_role = v_pending.key AND a.org_id = v_pending.scope AND NOT a.deletion_mark)
    THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'role-in-use'; END IF;
    IF EXISTS (SELECT 1 FROM public.org_roles r JOIN public.org_roles_delta l ON l.parent_id = r.id AND l.org_id = v_pending.scope
  WHERE r.id = v_pending.key AND r.org_id = v_pending.scope
    AND (EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.relation = 'public.org_roles_delta' AND j.row_id = l.id AND j.after IS NOT NULL)
      OR EXISTS (SELECT 1 FROM (SELECT DISTINCT ON (j.row_id) j.before FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.relation = 'public.org_roles' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq) f WHERE (f.before ->> 'archetype')::uuid IS DISTINCT FROM r.archetype))
    AND NOT EXISTS (SELECT 1 FROM simetra.rights_roles() m JOIN simetra.rights_domain() d ON d.level = m.level AND d.level_id IS NOT DISTINCT FROM m.level_id
      WHERE m.role_id = r.archetype AND m.storage = 'scope' AND m.storage_id = '00000000-0000-4000-8000-000000006001'::uuid AND d.object = l.object AND d.action = l.action AND d.extent = l.extent AND d.dimension_id IS NOT DISTINCT FROM l.dimension))
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'delta-domain'; END IF;
    IF NOT v_pending.maintenance AND EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, v_pending.scope AS scope, NULL::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.org_roles l WHERE l.id = v_pending.key) r
JOIN simetra.rights_roles() m ON m.role_id = (r.doc ->> 'archetype')::uuid
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.org_roles_delta l WHERE l.parent_id = (r.doc ->> 'id')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (r.doc ->> 'id')::uuid AND (d.doc ->> 'org_id')::uuid = v_pending.scope)) g
WHERE r.doc IS NOT NULL AND (r.doc ->> 'id')::uuid = v_pending.key AND (r.doc ->> 'org_id')::uuid = v_pending.scope
  AND NOT (r.doc ->> 'deletion_mark')::boolean) EXCEPT (SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, v_pending.scope AS scope, NULL::uuid AS container FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_roles l WHERE l.id = v_pending.key
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles' AND j.row_id = l.id)) r
JOIN simetra.rights_roles() m ON m.role_id = (r.doc ->> 'archetype')::uuid
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles_delta' ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_roles_delta l WHERE l.parent_id = (r.doc ->> 'id')::uuid
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles_delta' AND j.row_id = l.id)) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (r.doc ->> 'id')::uuid AND (d.doc ->> 'org_id')::uuid = v_pending.scope)) g
WHERE r.doc IS NOT NULL AND (r.doc ->> 'id')::uuid = v_pending.key AND (r.doc ->> 'org_id')::uuid = v_pending.scope
  AND NOT (r.doc ->> 'deletion_mark')::boolean)) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND ((s.level = 'scope' AND s.level_id = '00000000-0000-4000-8000-000000006001'::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'escalation'; END IF;
  ELSIF v_pending.kind = 'assignment' THEN
    IF NOT v_pending.maintenance AND EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, (a.doc ->> 'org_id')::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.org_role_assignments l WHERE l.id = v_pending.key) a
LEFT JOIN LATERAL (SELECT to_jsonb(l) AS doc FROM public.org_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND (r.doc ->> 'org_id')::uuid = v_pending.scope
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.org_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND (d.doc ->> 'org_id')::uuid = v_pending.scope) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = v_pending.key AND (a.doc ->> 'org_id')::uuid = v_pending.scope
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) EXCEPT (SELECT g.* FROM (SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, (a.doc ->> 'org_id')::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_role_assignments' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_role_assignments l WHERE l.id = v_pending.key
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_role_assignments' AND j.row_id = l.id)) a
LEFT JOIN LATERAL ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles' AND j.row_id = (a.doc ->> 'custom_role')::uuid ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles' AND j.row_id = l.id)) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND (r.doc ->> 'org_id')::uuid = v_pending.scope
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles_delta' ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles_delta' AND j.row_id = l.id)) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND (d.doc ->> 'org_id')::uuid = v_pending.scope) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = v_pending.key AND (a.doc ->> 'org_id')::uuid = v_pending.scope
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) g
WHERE EXISTS (SELECT 1 FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_role_assignments' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_role_assignments l WHERE l.id = v_pending.key
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_role_assignments' AND j.row_id = l.id)) b JOIN (SELECT to_jsonb(l) AS doc FROM public.org_role_assignments l WHERE l.id = v_pending.key) a
  ON (b.doc ->> 'id') = (a.doc ->> 'id') WHERE (a.doc ->> 'id')::uuid = v_pending.key AND (b.doc ->> 'subject') IS NOT DISTINCT FROM (a.doc ->> 'subject') AND (b.doc ->> 'container') IS NOT DISTINCT FROM (a.doc ->> 'container') AND (b.doc ->> 'org_id') IS NOT DISTINCT FROM (a.doc ->> 'org_id')))) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND ((s.level = 'scope' AND s.level_id = '00000000-0000-4000-8000-000000006001'::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'escalation'; END IF;
  ELSIF v_pending.kind = 'holders' THEN
    IF EXISTS (SELECT 1 FROM public.organization root WHERE root.id = v_pending.scope) THEN
    IF NOT EXISTS (SELECT 1 FROM (SELECT h.scope, h.actor FROM (SELECT h.scope, h.actor, h.archetype FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = m.user_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = m.user_id AND f.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid AND f.scope = m.org_id))
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.scope = v_pending.scope) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'last-full-access'; END IF;
    END IF;
  END IF;
END IF;
IF v_pending.kind = 'actor' THEN
  IF NOT v_pending.maintenance AND EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = v_pending.xid AND actor IS DISTINCT FROM simetra.current_user_id()) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT v_pending.maintenance AND EXISTS (
  SELECT 1 FROM ((SELECT object, action, extent, dimension_id, level, level_id, scope, container FROM simetra.rights_mine_live()) EXCEPT (SELECT object, action, extent, dimension_id, level, level_id, scope, container FROM simetra.rights_tx_start WHERE xid = v_pending.xid AND NOT full_access AND level IS NOT NULL)) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND ((s.level = 'scope' AND s.level_id = CASE g.level_id WHEN '00000000-0000-4000-8000-000000006020'::uuid THEN '00000000-0000-4000-8000-000000006001'::uuid ELSE NULL::uuid END AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'escalation'; END IF;
END IF;
  DELETE FROM simetra.rights_tx_pending p WHERE p.xid = v_pending.xid AND p.kind = v_pending.kind AND p.scope_kind_id = v_pending.scope_kind_id AND p.key = v_pending.key;
  RETURN NULL;
END
$simetra$;

;;

function:simetra.rights_tx_check()
CREATE OR REPLACE FUNCTION simetra.rights_tx_check() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_pending simetra.rights_tx_pending%ROWTYPE;
BEGIN
  SELECT * INTO v_pending FROM simetra.rights_tx_pending p
  WHERE p.xid = NEW.xid AND p.kind = NEW.kind AND p.scope_kind_id = NEW.scope_kind_id AND p.key = NEW.key FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF v_pending.kind IN ('actor', 'role', 'assignment') AND NOT v_pending.maintenance THEN
    IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_start WHERE xid = v_pending.xid) THEN
      INSERT INTO simetra.rights_tx_start (xid, level, level_id, scope, container, object, action, extent, dimension_id, full_access)
      SELECT v_pending.xid, r.level, r.level_id, r.scope, r.container, r.object, r.action, r.extent, r.dimension_id, false FROM (WITH typed AS (
  SELECT i.storage, i.storage_id, i.scope_kind_id, i.scope, i.container, i.custom_role, i.archetype, i.level, i.level_id FROM simetra.rights_tx_typed i WHERE i.xid = v_pending.xid
),
containers AS (
  SELECT i.level_id, i.container, i.scope_kind_id, i.scope FROM simetra.rights_tx_containers i WHERE i.xid = v_pending.xid
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT i.storage, i.storage_id, i.custom_role, i.scope_key, i.effect, i.object, i.action, i.extent, i.dimension_id FROM simetra.rights_tx_deltas i WHERE i.xid = v_pending.xid
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow'
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT h.actor FROM simetra.rights_tx_header h WHERE h.xid = v_pending.xid AND h.fact = 'rights') IS NOT NULL) r;
      INSERT INTO simetra.rights_tx_start (xid, level, level_id, scope, full_access)
      SELECT v_pending.xid, h.level, h.level_id, h.scope, true FROM simetra.rights_tx_holders h WHERE h.xid = v_pending.xid;
      INSERT INTO simetra.rights_tx_start (xid, full_access) VALUES (v_pending.xid, false);
    END IF;
  END IF;
IF v_pending.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid THEN
  IF v_pending.kind = 'role' THEN
    IF EXISTS (SELECT 1 FROM public.org_roles r WHERE r.id = v_pending.key AND r.org_id = v_pending.scope AND r.deletion_mark)
       AND EXISTS (SELECT 1 FROM public.org_role_assignments a WHERE a.custom_role = v_pending.key AND a.org_id = v_pending.scope AND NOT a.deletion_mark)
    THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'role-in-use'; END IF;
    IF EXISTS (SELECT 1 FROM public.org_roles r JOIN public.org_roles_delta l ON l.parent_id = r.id AND l.org_id = v_pending.scope
  WHERE r.id = v_pending.key AND r.org_id = v_pending.scope
    AND (EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.relation = 'public.org_roles_delta' AND j.row_id = l.id AND j.after IS NOT NULL)
      OR EXISTS (SELECT 1 FROM (SELECT DISTINCT ON (j.row_id) j.before FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.relation = 'public.org_roles' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq) f WHERE (f.before ->> 'archetype')::uuid IS DISTINCT FROM r.archetype))
    AND NOT EXISTS (SELECT 1 FROM simetra.rights_roles() m JOIN simetra.rights_domain() d ON d.level = m.level AND d.level_id IS NOT DISTINCT FROM m.level_id
      WHERE m.role_id = r.archetype AND m.storage = 'scope' AND m.storage_id = '00000000-0000-4000-8000-000000006001'::uuid AND d.object = l.object AND d.action = l.action AND d.extent = l.extent AND d.dimension_id IS NOT DISTINCT FROM l.dimension))
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'delta-domain'; END IF;
    IF NOT v_pending.maintenance AND EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, v_pending.scope AS scope, NULL::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.org_roles l WHERE l.id = v_pending.key) r
JOIN simetra.rights_roles() m ON m.role_id = (r.doc ->> 'archetype')::uuid
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.org_roles_delta l WHERE l.parent_id = (r.doc ->> 'id')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (r.doc ->> 'id')::uuid AND (d.doc ->> 'org_id')::uuid = v_pending.scope)) g
WHERE r.doc IS NOT NULL AND (r.doc ->> 'id')::uuid = v_pending.key AND (r.doc ->> 'org_id')::uuid = v_pending.scope
  AND NOT (r.doc ->> 'deletion_mark')::boolean) EXCEPT (SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, v_pending.scope AS scope, NULL::uuid AS container FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_roles l WHERE l.id = v_pending.key
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles' AND j.row_id = l.id)) r
JOIN simetra.rights_roles() m ON m.role_id = (r.doc ->> 'archetype')::uuid
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles_delta' ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_roles_delta l WHERE l.parent_id = (r.doc ->> 'id')::uuid
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles_delta' AND j.row_id = l.id)) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (r.doc ->> 'id')::uuid AND (d.doc ->> 'org_id')::uuid = v_pending.scope)) g
WHERE r.doc IS NOT NULL AND (r.doc ->> 'id')::uuid = v_pending.key AND (r.doc ->> 'org_id')::uuid = v_pending.scope
  AND NOT (r.doc ->> 'deletion_mark')::boolean)) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND ((s.level = 'scope' AND s.level_id = '00000000-0000-4000-8000-000000006001'::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'escalation'; END IF;
  ELSIF v_pending.kind = 'assignment' THEN
    IF NOT v_pending.maintenance AND EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, (a.doc ->> 'org_id')::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.org_role_assignments l WHERE l.id = v_pending.key) a
LEFT JOIN LATERAL (SELECT to_jsonb(l) AS doc FROM public.org_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND (r.doc ->> 'org_id')::uuid = v_pending.scope
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.org_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND (d.doc ->> 'org_id')::uuid = v_pending.scope) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = v_pending.key AND (a.doc ->> 'org_id')::uuid = v_pending.scope
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) EXCEPT (SELECT g.* FROM (SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, (a.doc ->> 'org_id')::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_role_assignments' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_role_assignments l WHERE l.id = v_pending.key
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_role_assignments' AND j.row_id = l.id)) a
LEFT JOIN LATERAL ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles' AND j.row_id = (a.doc ->> 'custom_role')::uuid ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles' AND j.row_id = l.id)) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND (r.doc ->> 'org_id')::uuid = v_pending.scope
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles_delta' ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles_delta' AND j.row_id = l.id)) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND (d.doc ->> 'org_id')::uuid = v_pending.scope) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = v_pending.key AND (a.doc ->> 'org_id')::uuid = v_pending.scope
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) g
WHERE EXISTS (SELECT 1 FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_role_assignments' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_role_assignments l WHERE l.id = v_pending.key
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_role_assignments' AND j.row_id = l.id)) b JOIN (SELECT to_jsonb(l) AS doc FROM public.org_role_assignments l WHERE l.id = v_pending.key) a
  ON (b.doc ->> 'id') = (a.doc ->> 'id') WHERE (a.doc ->> 'id')::uuid = v_pending.key AND (b.doc ->> 'subject') IS NOT DISTINCT FROM (a.doc ->> 'subject') AND (b.doc ->> 'container') IS NOT DISTINCT FROM (a.doc ->> 'container') AND (b.doc ->> 'org_id') IS NOT DISTINCT FROM (a.doc ->> 'org_id')))) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND ((s.level = 'scope' AND s.level_id = '00000000-0000-4000-8000-000000006001'::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'escalation'; END IF;
  ELSIF v_pending.kind = 'holders' THEN
    IF EXISTS (SELECT 1 FROM public.organization root WHERE root.id = v_pending.scope) THEN
    IF NOT EXISTS (SELECT 1 FROM (SELECT h.scope, h.actor FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.scope = v_pending.scope) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'last-full-access'; END IF;
    END IF;
  END IF;
END IF;
IF v_pending.kind = 'actor' THEN
  IF NOT v_pending.maintenance AND EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = v_pending.xid AND actor IS DISTINCT FROM simetra.current_user_id()) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT v_pending.maintenance AND EXISTS (
  SELECT 1 FROM ((SELECT object, action, extent, dimension_id, level, level_id, scope, container FROM simetra.rights_mine_live()) EXCEPT (SELECT object, action, extent, dimension_id, level, level_id, scope, container FROM simetra.rights_tx_start WHERE xid = v_pending.xid AND NOT full_access AND level IS NOT NULL)) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND ((s.level = 'scope' AND s.level_id = CASE g.level_id WHEN '00000000-0000-4000-8000-000000006020'::uuid THEN '00000000-0000-4000-8000-000000006001'::uuid ELSE NULL::uuid END AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'escalation'; END IF;
END IF;
  DELETE FROM simetra.rights_tx_pending p WHERE p.xid = v_pending.xid AND p.kind = v_pending.kind AND p.scope_kind_id = v_pending.scope_kind_id AND p.key = v_pending.key;
  RETURN NULL;
END
$simetra$;

;;

function:simetra.rights_tx_check()
CREATE OR REPLACE FUNCTION simetra.rights_tx_check() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_pending simetra.rights_tx_pending%ROWTYPE;
BEGIN
  SELECT * INTO v_pending FROM simetra.rights_tx_pending p
  WHERE p.xid = NEW.xid AND p.kind = NEW.kind AND p.scope_kind_id = NEW.scope_kind_id AND p.key = NEW.key FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF v_pending.kind IN ('actor', 'role', 'assignment', 'invitation') AND NOT v_pending.maintenance THEN
    IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_start WHERE xid = v_pending.xid) THEN
      INSERT INTO simetra.rights_tx_start (xid, level, level_id, scope, container, object, action, extent, dimension_id, full_access)
      SELECT v_pending.xid, r.level, r.level_id, r.scope, r.container, r.object, r.action, r.extent, r.dimension_id, false FROM (WITH typed AS (
  SELECT i.storage, i.storage_id, i.scope_kind_id, i.scope, i.container, i.custom_role, i.archetype, i.level, i.level_id FROM simetra.rights_tx_typed i WHERE i.xid = v_pending.xid
),
containers AS (
  SELECT i.level_id, i.container, i.scope_kind_id, i.scope FROM simetra.rights_tx_containers i WHERE i.xid = v_pending.xid
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT i.storage, i.storage_id, i.custom_role, i.scope_key, i.effect, i.object, i.action, i.extent, i.dimension_id FROM simetra.rights_tx_deltas i WHERE i.xid = v_pending.xid
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow'
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT h.actor FROM simetra.rights_tx_header h WHERE h.xid = v_pending.xid AND h.fact = 'rights') IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = (SELECT h.actor FROM simetra.rights_tx_header h WHERE h.xid = v_pending.xid AND h.fact = 'rights') AND su.user_kind IN ('machine', 'system'))) r;
      INSERT INTO simetra.rights_tx_start (xid, level, level_id, scope, full_access)
      SELECT v_pending.xid, h.level, h.level_id, h.scope, true FROM simetra.rights_tx_holders h WHERE h.xid = v_pending.xid;
      INSERT INTO simetra.rights_tx_start (xid, full_access) VALUES (v_pending.xid, false);
    END IF;
  END IF;
IF v_pending.scope_kind_id = '00000000-0000-0000-0000-000000000000'::uuid THEN
  IF v_pending.kind = 'role' THEN
    IF EXISTS (SELECT 1 FROM public.global_roles r WHERE r.id = v_pending.key AND TRUE AND r.deletion_mark)
       AND EXISTS (SELECT 1 FROM public.global_role_assignments a WHERE a.custom_role = v_pending.key AND TRUE AND NOT a.deletion_mark)
    THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'role-in-use'; END IF;
    IF EXISTS (SELECT 1 FROM public.global_roles r JOIN public.global_roles_delta l ON l.parent_id = r.id
  WHERE r.id = v_pending.key
    AND (EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.relation = 'public.global_roles_delta' AND j.row_id = l.id AND j.after IS NOT NULL)
      OR EXISTS (SELECT 1 FROM (SELECT DISTINCT ON (j.row_id) j.before FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.relation = 'public.global_roles' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq) f WHERE (f.before ->> 'archetype')::uuid IS DISTINCT FROM r.archetype))
    AND NOT EXISTS (SELECT 1 FROM simetra.rights_roles() m JOIN simetra.rights_domain() d ON d.level = m.level AND d.level_id IS NOT DISTINCT FROM m.level_id
      WHERE m.role_id = r.archetype AND m.storage = 'global' AND d.object = l.object AND d.action = l.action AND d.extent = l.extent AND d.dimension_id IS NOT DISTINCT FROM l.dimension))
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'delta-domain'; END IF;
    IF NOT v_pending.maintenance AND EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, NULL::uuid AS scope, NULL::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.global_roles l WHERE l.id = v_pending.key) r
JOIN simetra.rights_roles() m ON m.role_id = (r.doc ->> 'archetype')::uuid
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.global_roles_delta l WHERE l.parent_id = (r.doc ->> 'id')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (r.doc ->> 'id')::uuid AND TRUE)) g
WHERE r.doc IS NOT NULL AND (r.doc ->> 'id')::uuid = v_pending.key AND TRUE
  AND NOT (r.doc ->> 'deletion_mark')::boolean) EXCEPT (SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, NULL::uuid AS scope, NULL::uuid AS container FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_roles' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.global_roles l WHERE l.id = v_pending.key
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_roles' AND j.row_id = l.id)) r
JOIN simetra.rights_roles() m ON m.role_id = (r.doc ->> 'archetype')::uuid
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_roles_delta' ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.global_roles_delta l WHERE l.parent_id = (r.doc ->> 'id')::uuid
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_roles_delta' AND j.row_id = l.id)) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (r.doc ->> 'id')::uuid AND TRUE)) g
WHERE r.doc IS NOT NULL AND (r.doc ->> 'id')::uuid = v_pending.key AND TRUE
  AND NOT (r.doc ->> 'deletion_mark')::boolean)) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND ((s.level = 'scope' AND s.level_id = NULL::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'escalation'; END IF;
  ELSIF v_pending.kind = 'assignment' THEN
    IF NOT v_pending.maintenance AND EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, NULL::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.global_role_assignments l WHERE l.id = v_pending.key) a
LEFT JOIN LATERAL (SELECT to_jsonb(l) AS doc FROM public.global_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND TRUE
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.global_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND TRUE) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = v_pending.key AND TRUE
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) EXCEPT (SELECT g.* FROM (SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, NULL::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_role_assignments' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.global_role_assignments l WHERE l.id = v_pending.key
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_role_assignments' AND j.row_id = l.id)) a
LEFT JOIN LATERAL ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_roles' AND j.row_id = (a.doc ->> 'custom_role')::uuid ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.global_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_roles' AND j.row_id = l.id)) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND TRUE
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_roles_delta' ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.global_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_roles_delta' AND j.row_id = l.id)) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND TRUE) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = v_pending.key AND TRUE
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) g
WHERE EXISTS (SELECT 1 FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_role_assignments' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.global_role_assignments l WHERE l.id = v_pending.key
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_role_assignments' AND j.row_id = l.id)) b JOIN (SELECT to_jsonb(l) AS doc FROM public.global_role_assignments l WHERE l.id = v_pending.key) a
  ON (b.doc ->> 'id') = (a.doc ->> 'id') WHERE (a.doc ->> 'id')::uuid = v_pending.key AND (b.doc ->> 'subject') IS NOT DISTINCT FROM (a.doc ->> 'subject') AND (b.doc ->> 'container') IS NOT DISTINCT FROM (a.doc ->> 'container')))) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND ((s.level = 'scope' AND s.level_id = NULL::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'escalation'; END IF;
  ELSIF v_pending.kind = 'holders' THEN
    IF NOT EXISTS (SELECT 1 FROM (SELECT h.scope, h.actor FROM (SELECT h.scope, h.actor, h.archetype FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.scope = v_pending.scope) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'last-full-access'; END IF;
  ELSIF v_pending.kind = 'max-holders' THEN
    IF EXISTS (SELECT 1 FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype, a.container AS container FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h
  JOIN (VALUES ('00000000-0000-4000-8000-000000009763'::uuid, 1, false)) l(role_id, max_holders, by_container) ON l.role_id = h.archetype
  WHERE h.scope = v_pending.scope AND md5(l.role_id::text || v_pending.scope::text)::uuid = v_pending.key
  GROUP BY l.max_holders
  HAVING count(DISTINCT h.actor) > l.max_holders)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'max-holders'; END IF;
  END IF;
END IF;
IF v_pending.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid THEN
  IF v_pending.kind = 'role' THEN
    IF EXISTS (SELECT 1 FROM public.org_roles r WHERE r.id = v_pending.key AND r.org_id = v_pending.scope AND r.deletion_mark)
       AND EXISTS (SELECT 1 FROM public.org_role_assignments a WHERE a.custom_role = v_pending.key AND a.org_id = v_pending.scope AND NOT a.deletion_mark)
    THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'role-in-use'; END IF;
    IF EXISTS (SELECT 1 FROM public.org_roles r JOIN public.org_roles_delta l ON l.parent_id = r.id AND l.org_id = v_pending.scope
  WHERE r.id = v_pending.key AND r.org_id = v_pending.scope
    AND (EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.relation = 'public.org_roles_delta' AND j.row_id = l.id AND j.after IS NOT NULL)
      OR EXISTS (SELECT 1 FROM (SELECT DISTINCT ON (j.row_id) j.before FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.relation = 'public.org_roles' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq) f WHERE (f.before ->> 'archetype')::uuid IS DISTINCT FROM r.archetype))
    AND NOT EXISTS (SELECT 1 FROM simetra.rights_roles() m JOIN simetra.rights_domain() d ON d.level = m.level AND d.level_id IS NOT DISTINCT FROM m.level_id
      WHERE m.role_id = r.archetype AND m.storage = 'scope' AND m.storage_id = '00000000-0000-4000-8000-000000006001'::uuid AND d.object = l.object AND d.action = l.action AND d.extent = l.extent AND d.dimension_id IS NOT DISTINCT FROM l.dimension))
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'delta-domain'; END IF;
    IF NOT v_pending.maintenance AND EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, v_pending.scope AS scope, NULL::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.org_roles l WHERE l.id = v_pending.key) r
JOIN simetra.rights_roles() m ON m.role_id = (r.doc ->> 'archetype')::uuid
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.org_roles_delta l WHERE l.parent_id = (r.doc ->> 'id')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (r.doc ->> 'id')::uuid AND (d.doc ->> 'org_id')::uuid = v_pending.scope)) g
WHERE r.doc IS NOT NULL AND (r.doc ->> 'id')::uuid = v_pending.key AND (r.doc ->> 'org_id')::uuid = v_pending.scope
  AND NOT (r.doc ->> 'deletion_mark')::boolean) EXCEPT (SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, v_pending.scope AS scope, NULL::uuid AS container FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_roles l WHERE l.id = v_pending.key
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles' AND j.row_id = l.id)) r
JOIN simetra.rights_roles() m ON m.role_id = (r.doc ->> 'archetype')::uuid
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles_delta' ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_roles_delta l WHERE l.parent_id = (r.doc ->> 'id')::uuid
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles_delta' AND j.row_id = l.id)) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (r.doc ->> 'id')::uuid AND (d.doc ->> 'org_id')::uuid = v_pending.scope)) g
WHERE r.doc IS NOT NULL AND (r.doc ->> 'id')::uuid = v_pending.key AND (r.doc ->> 'org_id')::uuid = v_pending.scope
  AND NOT (r.doc ->> 'deletion_mark')::boolean)) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND ((s.level = 'scope' AND s.level_id = '00000000-0000-4000-8000-000000006001'::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'escalation'; END IF;
  ELSIF v_pending.kind = 'assignment' THEN
    IF NOT v_pending.maintenance AND EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, (a.doc ->> 'org_id')::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.org_role_assignments l WHERE l.id = v_pending.key) a
LEFT JOIN LATERAL (SELECT to_jsonb(l) AS doc FROM public.org_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND (r.doc ->> 'org_id')::uuid = v_pending.scope
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.org_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND (d.doc ->> 'org_id')::uuid = v_pending.scope) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = v_pending.key AND (a.doc ->> 'org_id')::uuid = v_pending.scope
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) EXCEPT (SELECT g.* FROM (SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, (a.doc ->> 'org_id')::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_role_assignments' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_role_assignments l WHERE l.id = v_pending.key
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_role_assignments' AND j.row_id = l.id)) a
LEFT JOIN LATERAL ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles' AND j.row_id = (a.doc ->> 'custom_role')::uuid ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles' AND j.row_id = l.id)) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND (r.doc ->> 'org_id')::uuid = v_pending.scope
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles_delta' ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles_delta' AND j.row_id = l.id)) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND (d.doc ->> 'org_id')::uuid = v_pending.scope) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = v_pending.key AND (a.doc ->> 'org_id')::uuid = v_pending.scope
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) g
WHERE EXISTS (SELECT 1 FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_role_assignments' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_role_assignments l WHERE l.id = v_pending.key
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_role_assignments' AND j.row_id = l.id)) b JOIN (SELECT to_jsonb(l) AS doc FROM public.org_role_assignments l WHERE l.id = v_pending.key) a
  ON (b.doc ->> 'id') = (a.doc ->> 'id') WHERE (a.doc ->> 'id')::uuid = v_pending.key AND (b.doc ->> 'subject') IS NOT DISTINCT FROM (a.doc ->> 'subject') AND (b.doc ->> 'container') IS NOT DISTINCT FROM (a.doc ->> 'container') AND (b.doc ->> 'org_id') IS NOT DISTINCT FROM (a.doc ->> 'org_id')))) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND ((s.level = 'scope' AND s.level_id = '00000000-0000-4000-8000-000000006001'::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'escalation'; END IF;
  ELSIF v_pending.kind = 'holders' THEN
    IF EXISTS (SELECT 1 FROM public.organization root WHERE root.id = v_pending.scope) THEN
    IF NOT EXISTS (SELECT 1 FROM (SELECT h.scope, h.actor FROM (SELECT h.scope, h.actor, h.archetype FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.scope = v_pending.scope) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'last-full-access'; END IF;
    END IF;
  ELSIF v_pending.kind = 'max-holders' THEN
    IF EXISTS (SELECT 1 FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype, a.container AS container FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h
  JOIN (VALUES ('00000000-0000-4000-8000-000000009760'::uuid, 1, false), ('00000000-0000-4000-8000-000000009761'::uuid, 2, false), ('00000000-0000-4000-8000-000000009762'::uuid, 1, true)) l(role_id, max_holders, by_container) ON l.role_id = h.archetype
  WHERE h.scope = v_pending.scope AND md5(l.role_id::text || v_pending.scope::text || CASE WHEN l.by_container THEN coalesce(h.container::text, '') ELSE '' END)::uuid = v_pending.key
  GROUP BY l.max_holders
  HAVING count(DISTINCT h.actor) > l.max_holders)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'max-holders'; END IF;
  END IF;
END IF;
IF v_pending.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid THEN
  IF v_pending.kind = 'role' THEN
    IF EXISTS (SELECT 1 FROM public.team_roles r WHERE r.id = v_pending.key AND r.team_id = v_pending.scope AND r.deletion_mark)
       AND EXISTS (SELECT 1 FROM public.team_role_assignments a WHERE a.custom_role = v_pending.key AND a.team_id = v_pending.scope AND NOT a.deletion_mark)
    THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'role-in-use'; END IF;
    IF EXISTS (SELECT 1 FROM public.team_roles r JOIN public.team_roles_delta l ON l.parent_id = r.id AND l.team_id = v_pending.scope
  WHERE r.id = v_pending.key AND r.team_id = v_pending.scope
    AND (EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.relation = 'public.team_roles_delta' AND j.row_id = l.id AND j.after IS NOT NULL)
      OR EXISTS (SELECT 1 FROM (SELECT DISTINCT ON (j.row_id) j.before FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.relation = 'public.team_roles' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq) f WHERE (f.before ->> 'archetype')::uuid IS DISTINCT FROM r.archetype))
    AND NOT EXISTS (SELECT 1 FROM simetra.rights_roles() m JOIN simetra.rights_domain() d ON d.level = m.level AND d.level_id IS NOT DISTINCT FROM m.level_id
      WHERE m.role_id = r.archetype AND m.storage = 'scope' AND m.storage_id = '00000000-0000-4000-8000-000000006008'::uuid AND d.object = l.object AND d.action = l.action AND d.extent = l.extent AND d.dimension_id IS NOT DISTINCT FROM l.dimension))
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'delta-domain'; END IF;
    IF NOT v_pending.maintenance AND EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, v_pending.scope AS scope, NULL::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.team_roles l WHERE l.id = v_pending.key) r
JOIN simetra.rights_roles() m ON m.role_id = (r.doc ->> 'archetype')::uuid
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.team_roles_delta l WHERE l.parent_id = (r.doc ->> 'id')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (r.doc ->> 'id')::uuid AND (d.doc ->> 'team_id')::uuid = v_pending.scope)) g
WHERE r.doc IS NOT NULL AND (r.doc ->> 'id')::uuid = v_pending.key AND (r.doc ->> 'team_id')::uuid = v_pending.scope
  AND NOT (r.doc ->> 'deletion_mark')::boolean) EXCEPT (SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, v_pending.scope AS scope, NULL::uuid AS container FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.team_roles' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.team_roles l WHERE l.id = v_pending.key
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.team_roles' AND j.row_id = l.id)) r
JOIN simetra.rights_roles() m ON m.role_id = (r.doc ->> 'archetype')::uuid
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.team_roles_delta' ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.team_roles_delta l WHERE l.parent_id = (r.doc ->> 'id')::uuid
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.team_roles_delta' AND j.row_id = l.id)) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (r.doc ->> 'id')::uuid AND (d.doc ->> 'team_id')::uuid = v_pending.scope)) g
WHERE r.doc IS NOT NULL AND (r.doc ->> 'id')::uuid = v_pending.key AND (r.doc ->> 'team_id')::uuid = v_pending.scope
  AND NOT (r.doc ->> 'deletion_mark')::boolean)) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND ((s.level = 'scope' AND s.level_id = '00000000-0000-4000-8000-000000006008'::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'escalation'; END IF;
  ELSIF v_pending.kind = 'assignment' THEN
    IF NOT v_pending.maintenance AND EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, (a.doc ->> 'team_id')::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.team_role_assignments l WHERE l.id = v_pending.key) a
LEFT JOIN LATERAL (SELECT to_jsonb(l) AS doc FROM public.team_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND (r.doc ->> 'team_id')::uuid = v_pending.scope
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.team_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND (d.doc ->> 'team_id')::uuid = v_pending.scope) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = v_pending.key AND (a.doc ->> 'team_id')::uuid = v_pending.scope
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) EXCEPT (SELECT g.* FROM (SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, (a.doc ->> 'team_id')::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.team_role_assignments' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.team_role_assignments l WHERE l.id = v_pending.key
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.team_role_assignments' AND j.row_id = l.id)) a
LEFT JOIN LATERAL ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.team_roles' AND j.row_id = (a.doc ->> 'custom_role')::uuid ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.team_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.team_roles' AND j.row_id = l.id)) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND (r.doc ->> 'team_id')::uuid = v_pending.scope
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.team_roles_delta' ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.team_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.team_roles_delta' AND j.row_id = l.id)) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND (d.doc ->> 'team_id')::uuid = v_pending.scope) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = v_pending.key AND (a.doc ->> 'team_id')::uuid = v_pending.scope
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) g
WHERE EXISTS (SELECT 1 FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.team_role_assignments' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.team_role_assignments l WHERE l.id = v_pending.key
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.team_role_assignments' AND j.row_id = l.id)) b JOIN (SELECT to_jsonb(l) AS doc FROM public.team_role_assignments l WHERE l.id = v_pending.key) a
  ON (b.doc ->> 'id') = (a.doc ->> 'id') WHERE (a.doc ->> 'id')::uuid = v_pending.key AND (b.doc ->> 'subject') IS NOT DISTINCT FROM (a.doc ->> 'subject') AND (b.doc ->> 'container') IS NOT DISTINCT FROM (a.doc ->> 'container') AND (b.doc ->> 'team_id') IS NOT DISTINCT FROM (a.doc ->> 'team_id')))) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND ((s.level = 'scope' AND s.level_id = '00000000-0000-4000-8000-000000006008'::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'escalation'; END IF;
  ELSIF v_pending.kind = 'holders' THEN
    IF EXISTS (SELECT 1 FROM public.team root WHERE root.id = v_pending.scope) THEN
    IF NOT EXISTS (SELECT 1 FROM (SELECT h.scope, h.actor FROM (SELECT h.scope, h.actor, h.archetype FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006008'::uuid) h WHERE h.scope = v_pending.scope) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'last-full-access'; END IF;
    END IF;
  END IF;
END IF;
IF v_pending.kind = 'actor' THEN
  IF NOT v_pending.maintenance AND EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = v_pending.xid AND actor IS DISTINCT FROM simetra.current_user_id()) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT v_pending.maintenance AND EXISTS (
  SELECT 1 FROM ((SELECT object, action, extent, dimension_id, level, level_id, scope, container FROM simetra.rights_mine_live()) EXCEPT (SELECT object, action, extent, dimension_id, level, level_id, scope, container FROM simetra.rights_tx_start WHERE xid = v_pending.xid AND NOT full_access AND level IS NOT NULL)) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND ((s.level = 'scope' AND s.level_id = CASE g.level_id WHEN '00000000-0000-4000-8000-000000006020'::uuid THEN '00000000-0000-4000-8000-000000006001'::uuid ELSE NULL::uuid END AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'escalation'; END IF;
END IF;
IF v_pending.kind = 'invitation' AND v_pending.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid THEN
  IF NOT v_pending.maintenance AND EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, (a.doc ->> 'org_id')::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.org_role_assignments l WHERE l.id = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM simetra.invitations i CROSS JOIN LATERAL jsonb_array_elements(i.assignments) e WHERE i.member = v_pending.key AND i.scope_kind_id = v_pending.scope_kind_id))) a
LEFT JOIN LATERAL (SELECT to_jsonb(l) AS doc FROM public.org_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND (r.doc ->> 'org_id')::uuid = v_pending.scope
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.org_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND (d.doc ->> 'org_id')::uuid = v_pending.scope) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM simetra.invitations i CROSS JOIN LATERAL jsonb_array_elements(i.assignments) e WHERE i.member = v_pending.key AND i.scope_kind_id = v_pending.scope_kind_id)) AND (a.doc ->> 'org_id')::uuid = v_pending.scope
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) EXCEPT (SELECT NULL::text, NULL::text, NULL::text, NULL::uuid, NULL::text, NULL::uuid, NULL::uuid, NULL::uuid WHERE false)) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND ((s.level = 'scope' AND s.level_id = '00000000-0000-4000-8000-000000006001'::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'escalation'; END IF;
END IF;
IF v_pending.kind = 'invitation' AND v_pending.scope_kind_id = '00000000-0000-4000-8000-000000006008'::uuid THEN
  IF NOT v_pending.maintenance AND EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, (a.doc ->> 'team_id')::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.team_role_assignments l WHERE l.id = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM simetra.invitations i CROSS JOIN LATERAL jsonb_array_elements(i.assignments) e WHERE i.member = v_pending.key AND i.scope_kind_id = v_pending.scope_kind_id))) a
LEFT JOIN LATERAL (SELECT to_jsonb(l) AS doc FROM public.team_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND (r.doc ->> 'team_id')::uuid = v_pending.scope
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.team_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND (d.doc ->> 'team_id')::uuid = v_pending.scope) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM simetra.invitations i CROSS JOIN LATERAL jsonb_array_elements(i.assignments) e WHERE i.member = v_pending.key AND i.scope_kind_id = v_pending.scope_kind_id)) AND (a.doc ->> 'team_id')::uuid = v_pending.scope
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) EXCEPT (SELECT NULL::text, NULL::text, NULL::text, NULL::uuid, NULL::text, NULL::uuid, NULL::uuid, NULL::uuid WHERE false)) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND ((s.level = 'scope' AND s.level_id = '00000000-0000-4000-8000-000000006008'::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'escalation'; END IF;
END IF;
  DELETE FROM simetra.rights_tx_pending p WHERE p.xid = v_pending.xid AND p.kind = v_pending.kind AND p.scope_kind_id = v_pending.scope_kind_id AND p.key = v_pending.key;
  RETURN NULL;
END
$simetra$;

;;

function:simetra.rights_tx_check()
CREATE OR REPLACE FUNCTION simetra.rights_tx_check() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS $simetra$
DECLARE
  v_pending simetra.rights_tx_pending%ROWTYPE;
BEGIN
  SELECT * INTO v_pending FROM simetra.rights_tx_pending p
  WHERE p.xid = NEW.xid AND p.kind = NEW.kind AND p.scope_kind_id = NEW.scope_kind_id AND p.key = NEW.key FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF v_pending.kind IN ('actor', 'role', 'assignment', 'invitation', 'principal-provision') AND NOT v_pending.maintenance THEN
    IF NOT EXISTS (SELECT 1 FROM simetra.rights_tx_start WHERE xid = v_pending.xid) THEN
      INSERT INTO simetra.rights_tx_start (xid, level, level_id, scope, container, object, action, extent, dimension_id, full_access)
      SELECT v_pending.xid, r.level, r.level_id, r.scope, r.container, r.object, r.action, r.extent, r.dimension_id, false FROM (WITH typed AS (
  SELECT i.storage, i.storage_id, i.scope_kind_id, i.scope, i.container, i.custom_role, i.archetype, i.level, i.level_id FROM simetra.rights_tx_typed i WHERE i.xid = v_pending.xid
),
containers AS (
  SELECT i.level_id, i.container, i.scope_kind_id, i.scope FROM simetra.rights_tx_containers i WHERE i.xid = v_pending.xid
),
held AS (
  SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  WHERE t.level <> 'container'
  UNION ALL
  SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id
  FROM typed t
  JOIN containers k
    ON k.level_id = t.level_id
   AND k.container = t.container
   AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id
   AND k.scope IS NOT DISTINCT FROM t.scope
  WHERE t.level = 'container'
),
deltas AS NOT MATERIALIZED (
  SELECT i.storage, i.storage_id, i.custom_role, i.scope_key, i.effect, i.object, i.action, i.extent, i.dimension_id FROM simetra.rights_tx_deltas i WHERE i.xid = v_pending.xid
),
role_rows AS (
  SELECT w.storage, w.storage_id, w.scope, w.container, w.custom_role, w.archetype, w.level, w.level_id, w.object, w.action, w.extent, w.dimension_id
  FROM (
    SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied
    FROM (
      SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id, false AS deny
      FROM held h
      JOIN simetra.rights_projection() p ON p.role_id = h.archetype
      UNION ALL
      SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id, true
      FROM deltas d
      WHERE d.effect = 'deny' AND d.storage IS NOT NULL AND d.custom_role IS NOT NULL
    ) c
  ) w
  WHERE NOT w.deny AND NOT w.denied
  UNION ALL
  SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id
  FROM held h
  JOIN deltas d
    ON d.storage = h.storage
   AND d.storage_id IS NOT DISTINCT FROM h.storage_id
   AND d.custom_role = h.custom_role
   AND d.scope_key = coalesce(h.scope, '00000000-0000-0000-0000-000000000000'::uuid)
  JOIN simetra.rights_domain() m
    ON m.level = h.level
   AND m.level_id IS NOT DISTINCT FROM h.level_id
   AND m.object = d.object
   AND m.action = d.action
   AND m.extent = d.extent
   AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id
  WHERE d.effect = 'allow'
),
closure_1 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM role_rows g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
),
closure_2 AS (
  WITH ranked AS (
    SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id,
           dense_rank() OVER (ORDER BY g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype) AS assignment
    FROM closure_1 g
  ), unmet_extent AS (
    SELECT g.assignment, g.object, g.action, g.extent, g.dimension_id, q.required
    FROM ranked g
    JOIN simetra.rights_requires() q ON q.object = g.object AND q.action = g.action
    EXCEPT
    SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required
    FROM ranked s
    JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
  ), unmet AS (
    SELECT w.assignment, w.object, w.action, w.extent, w.dimension_id
    FROM (
      SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued
      FROM (
        SELECT u.assignment, u.object, u.action, u.extent, u.dimension_id, u.required, false AS any_row
        FROM unmet_extent u
        UNION ALL
        SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true
        FROM ranked s
        JOIN simetra.rights_requires() q ON q.object = s.object AND q.required = s.action
        WHERE s.extent = 'any'
      ) c
    ) w
    WHERE NOT w.rescued
  )
  SELECT k.storage, k.storage_id, k.scope, k.container, k.custom_role, k.archetype, k.level, k.level_id, k.object, k.action, k.extent, k.dimension_id
  FROM (
    SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, r.object, r.action, r.extent, r.dimension_id) AS dropped
    FROM (
      SELECT g.storage, g.storage_id, g.scope, g.container, g.custom_role, g.archetype, g.level, g.level_id, g.object, g.action, g.extent, g.dimension_id, g.assignment, false AS unmet
      FROM ranked g
      UNION ALL
      SELECT NULL AS storage, NULL AS storage_id, NULL AS scope, NULL AS container, NULL AS custom_role, NULL AS archetype, NULL AS level, NULL AS level_id, u.object, u.action, u.extent, u.dimension_id, u.assignment, true
      FROM unmet u
    ) r
  ) k
  WHERE NOT k.dropped
)
SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id
FROM closure_2 c
UNION
SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id
FROM simetra.rights_roles() r
JOIN simetra.rights_projection() p ON p.role_id = r.role_id
WHERE r.level = 'everyUser'
  AND (SELECT h.actor FROM simetra.rights_tx_header h WHERE h.xid = v_pending.xid AND h.fact = 'rights') IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = (SELECT h.actor FROM simetra.rights_tx_header h WHERE h.xid = v_pending.xid AND h.fact = 'rights') AND su.user_kind IN ('machine', 'system'))) r;
      INSERT INTO simetra.rights_tx_start (xid, level, level_id, scope, full_access)
      SELECT v_pending.xid, h.level, h.level_id, h.scope, true FROM simetra.rights_tx_holders h WHERE h.xid = v_pending.xid;
      INSERT INTO simetra.rights_tx_start (xid, full_access) VALUES (v_pending.xid, false);
    END IF;
  END IF;
IF v_pending.scope_kind_id = '00000000-0000-0000-0000-000000000000'::uuid THEN
  IF v_pending.kind = 'role' THEN
    IF EXISTS (SELECT 1 FROM public.global_roles r WHERE r.id = v_pending.key AND TRUE AND r.deletion_mark)
       AND EXISTS (SELECT 1 FROM public.global_role_assignments a WHERE a.custom_role = v_pending.key AND TRUE AND NOT a.deletion_mark)
    THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'role-in-use'; END IF;
    IF EXISTS (SELECT 1 FROM public.global_roles r JOIN public.global_roles_delta l ON l.parent_id = r.id
  WHERE r.id = v_pending.key
    AND (EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.relation = 'public.global_roles_delta' AND j.row_id = l.id AND j.after IS NOT NULL)
      OR EXISTS (SELECT 1 FROM (SELECT DISTINCT ON (j.row_id) j.before FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.relation = 'public.global_roles' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq) f WHERE (f.before ->> 'archetype')::uuid IS DISTINCT FROM r.archetype))
    AND NOT EXISTS (SELECT 1 FROM simetra.rights_roles() m JOIN simetra.rights_domain() d ON d.level = m.level AND d.level_id IS NOT DISTINCT FROM m.level_id
      WHERE m.role_id = r.archetype AND m.storage = 'global' AND d.object = l.object AND d.action = l.action AND d.extent = l.extent AND d.dimension_id IS NOT DISTINCT FROM l.dimension))
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'delta-domain'; END IF;
    IF NOT v_pending.maintenance AND EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, NULL::uuid AS scope, NULL::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.global_roles l WHERE l.id = v_pending.key) r
JOIN simetra.rights_roles() m ON m.role_id = (r.doc ->> 'archetype')::uuid
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.global_roles_delta l WHERE l.parent_id = (r.doc ->> 'id')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (r.doc ->> 'id')::uuid AND TRUE)) g
WHERE r.doc IS NOT NULL AND (r.doc ->> 'id')::uuid = v_pending.key AND TRUE
  AND NOT (r.doc ->> 'deletion_mark')::boolean) EXCEPT (SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, NULL::uuid AS scope, NULL::uuid AS container FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_roles' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.global_roles l WHERE l.id = v_pending.key
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_roles' AND j.row_id = l.id)) r
JOIN simetra.rights_roles() m ON m.role_id = (r.doc ->> 'archetype')::uuid
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_roles_delta' ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.global_roles_delta l WHERE l.parent_id = (r.doc ->> 'id')::uuid
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_roles_delta' AND j.row_id = l.id)) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (r.doc ->> 'id')::uuid AND TRUE)) g
WHERE r.doc IS NOT NULL AND (r.doc ->> 'id')::uuid = v_pending.key AND TRUE
  AND NOT (r.doc ->> 'deletion_mark')::boolean)) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND ((s.level = 'scope' AND s.level_id = NULL::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'escalation'; END IF;
  ELSIF v_pending.kind = 'assignment' THEN
    IF NOT v_pending.maintenance AND EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, NULL::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.global_role_assignments l WHERE l.id = v_pending.key) a
LEFT JOIN LATERAL (SELECT to_jsonb(l) AS doc FROM public.global_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND TRUE
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.global_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND TRUE) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = v_pending.key AND TRUE
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) EXCEPT (SELECT g.* FROM (SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, NULL::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_role_assignments' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.global_role_assignments l WHERE l.id = v_pending.key
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_role_assignments' AND j.row_id = l.id)) a
LEFT JOIN LATERAL ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_roles' AND j.row_id = (a.doc ->> 'custom_role')::uuid ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.global_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_roles' AND j.row_id = l.id)) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND TRUE
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_roles_delta' ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.global_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_roles_delta' AND j.row_id = l.id)) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND TRUE) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = v_pending.key AND TRUE
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) g
WHERE EXISTS (SELECT 1 FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_role_assignments' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.global_role_assignments l WHERE l.id = v_pending.key
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.global_role_assignments' AND j.row_id = l.id)) b JOIN (SELECT to_jsonb(l) AS doc FROM public.global_role_assignments l WHERE l.id = v_pending.key) a
  ON (b.doc ->> 'id') = (a.doc ->> 'id') WHERE (a.doc ->> 'id')::uuid = v_pending.key AND (b.doc ->> 'subject') IS NOT DISTINCT FROM (a.doc ->> 'subject') AND (b.doc ->> 'container') IS NOT DISTINCT FROM (a.doc ->> 'container')))) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND ((s.level = 'scope' AND s.level_id = NULL::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'escalation'; END IF;
  ELSIF v_pending.kind = 'holders' THEN
    IF NOT EXISTS (SELECT 1 FROM (SELECT h.scope, h.actor FROM (SELECT h.scope, h.actor, h.archetype FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.scope = v_pending.scope) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'last-full-access'; END IF;
  ELSIF v_pending.kind = 'max-holders' THEN
    IF EXISTS (SELECT 1 FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype, a.container AS container FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h
  JOIN (VALUES ('00000000-0000-4000-8000-000000009763'::uuid, 1, false)) l(role_id, max_holders, by_container) ON l.role_id = h.archetype
  WHERE h.scope = v_pending.scope AND md5(l.role_id::text || v_pending.scope::text)::uuid = v_pending.key
  GROUP BY l.max_holders
  HAVING count(DISTINCT h.actor) > l.max_holders)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'max-holders'; END IF;
  END IF;
END IF;
IF v_pending.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid THEN
  IF v_pending.kind = 'role' THEN
    IF EXISTS (SELECT 1 FROM public.org_roles r WHERE r.id = v_pending.key AND r.org_id = v_pending.scope AND r.deletion_mark)
       AND EXISTS (SELECT 1 FROM public.org_role_assignments a WHERE a.custom_role = v_pending.key AND a.org_id = v_pending.scope AND NOT a.deletion_mark)
    THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'role-in-use'; END IF;
    IF EXISTS (SELECT 1 FROM public.org_roles r JOIN public.org_roles_delta l ON l.parent_id = r.id AND l.org_id = v_pending.scope
  WHERE r.id = v_pending.key AND r.org_id = v_pending.scope
    AND (EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.relation = 'public.org_roles_delta' AND j.row_id = l.id AND j.after IS NOT NULL)
      OR EXISTS (SELECT 1 FROM (SELECT DISTINCT ON (j.row_id) j.before FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.relation = 'public.org_roles' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq) f WHERE (f.before ->> 'archetype')::uuid IS DISTINCT FROM r.archetype))
    AND NOT EXISTS (SELECT 1 FROM simetra.rights_roles() m JOIN simetra.rights_domain() d ON d.level = m.level AND d.level_id IS NOT DISTINCT FROM m.level_id
      WHERE m.role_id = r.archetype AND m.storage = 'scope' AND m.storage_id = '00000000-0000-4000-8000-000000006001'::uuid AND d.object = l.object AND d.action = l.action AND d.extent = l.extent AND d.dimension_id IS NOT DISTINCT FROM l.dimension))
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'delta-domain'; END IF;
    IF NOT v_pending.maintenance AND EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, v_pending.scope AS scope, NULL::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.org_roles l WHERE l.id = v_pending.key) r
JOIN simetra.rights_roles() m ON m.role_id = (r.doc ->> 'archetype')::uuid
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.org_roles_delta l WHERE l.parent_id = (r.doc ->> 'id')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (r.doc ->> 'id')::uuid AND (d.doc ->> 'org_id')::uuid = v_pending.scope)) g
WHERE r.doc IS NOT NULL AND (r.doc ->> 'id')::uuid = v_pending.key AND (r.doc ->> 'org_id')::uuid = v_pending.scope
  AND NOT (r.doc ->> 'deletion_mark')::boolean) EXCEPT (SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, v_pending.scope AS scope, NULL::uuid AS container FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_roles l WHERE l.id = v_pending.key
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles' AND j.row_id = l.id)) r
JOIN simetra.rights_roles() m ON m.role_id = (r.doc ->> 'archetype')::uuid
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles_delta' ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_roles_delta l WHERE l.parent_id = (r.doc ->> 'id')::uuid
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles_delta' AND j.row_id = l.id)) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (r.doc ->> 'id')::uuid AND (d.doc ->> 'org_id')::uuid = v_pending.scope)) g
WHERE r.doc IS NOT NULL AND (r.doc ->> 'id')::uuid = v_pending.key AND (r.doc ->> 'org_id')::uuid = v_pending.scope
  AND NOT (r.doc ->> 'deletion_mark')::boolean)) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND ((s.level = 'scope' AND s.level_id = '00000000-0000-4000-8000-000000006001'::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'escalation'; END IF;
  ELSIF v_pending.kind = 'assignment' THEN
    IF NOT v_pending.maintenance AND EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, (a.doc ->> 'org_id')::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.org_role_assignments l WHERE l.id = v_pending.key) a
LEFT JOIN LATERAL (SELECT to_jsonb(l) AS doc FROM public.org_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND (r.doc ->> 'org_id')::uuid = v_pending.scope
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.org_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND (d.doc ->> 'org_id')::uuid = v_pending.scope) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = v_pending.key AND (a.doc ->> 'org_id')::uuid = v_pending.scope
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) EXCEPT (SELECT g.* FROM (SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, (a.doc ->> 'org_id')::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_role_assignments' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_role_assignments l WHERE l.id = v_pending.key
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_role_assignments' AND j.row_id = l.id)) a
LEFT JOIN LATERAL ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles' AND j.row_id = (a.doc ->> 'custom_role')::uuid ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles' AND j.row_id = l.id)) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND (r.doc ->> 'org_id')::uuid = v_pending.scope
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles_delta' ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_roles_delta' AND j.row_id = l.id)) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND (d.doc ->> 'org_id')::uuid = v_pending.scope) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = v_pending.key AND (a.doc ->> 'org_id')::uuid = v_pending.scope
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) g
WHERE EXISTS (SELECT 1 FROM ((SELECT DISTINCT ON (j.row_id) j.before AS doc FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_role_assignments' AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq)
UNION ALL
SELECT to_jsonb(l) FROM public.org_role_assignments l WHERE l.id = v_pending.key
  AND NOT EXISTS (SELECT 1 FROM simetra.rights_journal j WHERE j.xid = v_pending.xid AND j.reason IN ('command', 'root-creator') AND j.relation = 'public.org_role_assignments' AND j.row_id = l.id)) b JOIN (SELECT to_jsonb(l) AS doc FROM public.org_role_assignments l WHERE l.id = v_pending.key) a
  ON (b.doc ->> 'id') = (a.doc ->> 'id') WHERE (a.doc ->> 'id')::uuid = v_pending.key AND (b.doc ->> 'subject') IS NOT DISTINCT FROM (a.doc ->> 'subject') AND (b.doc ->> 'container') IS NOT DISTINCT FROM (a.doc ->> 'container') AND (b.doc ->> 'org_id') IS NOT DISTINCT FROM (a.doc ->> 'org_id')))) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND ((s.level = 'scope' AND s.level_id = '00000000-0000-4000-8000-000000006001'::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'escalation'; END IF;
  ELSIF v_pending.kind = 'holders' THEN
    IF EXISTS (SELECT 1 FROM public.organization root WHERE root.id = v_pending.scope) THEN
    IF NOT EXISTS (SELECT 1 FROM (SELECT h.scope, h.actor FROM (SELECT h.scope, h.actor, h.archetype FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.scope = v_pending.scope) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'last-full-access'; END IF;
    END IF;
  ELSIF v_pending.kind = 'max-holders' THEN
    IF EXISTS (SELECT 1 FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype, a.container AS container FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h
  JOIN (VALUES ('00000000-0000-4000-8000-000000009760'::uuid, 1, false), ('00000000-0000-4000-8000-000000009761'::uuid, 2, false), ('00000000-0000-4000-8000-000000009762'::uuid, 1, true)) l(role_id, max_holders, by_container) ON l.role_id = h.archetype
  WHERE h.scope = v_pending.scope AND md5(l.role_id::text || v_pending.scope::text || CASE WHEN l.by_container THEN coalesce(h.container::text, '') ELSE '' END)::uuid = v_pending.key
  GROUP BY l.max_holders
  HAVING count(DISTINCT h.actor) > l.max_holders)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'max-holders'; END IF;
  END IF;
END IF;
IF v_pending.kind = 'actor' THEN
  IF NOT v_pending.maintenance AND EXISTS (SELECT 1 FROM simetra.rights_tx_header WHERE xid = v_pending.xid AND actor IS DISTINCT FROM simetra.current_user_id()) THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'rights-context'; END IF;
  IF NOT v_pending.maintenance AND EXISTS (
  SELECT 1 FROM ((SELECT object, action, extent, dimension_id, level, level_id, scope, container FROM simetra.rights_mine_live()) EXCEPT (SELECT object, action, extent, dimension_id, level, level_id, scope, container FROM simetra.rights_tx_start WHERE xid = v_pending.xid AND NOT full_access AND level IS NOT NULL)) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND ((s.level = 'scope' AND s.level_id = CASE g.level_id WHEN '00000000-0000-4000-8000-000000006020'::uuid THEN '00000000-0000-4000-8000-000000006001'::uuid ELSE NULL::uuid END AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'escalation'; END IF;
END IF;
IF v_pending.kind = 'invitation' AND v_pending.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid THEN
  IF NOT v_pending.maintenance AND EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, (a.doc ->> 'org_id')::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.org_role_assignments l WHERE l.id = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM simetra.invitations i CROSS JOIN LATERAL jsonb_array_elements(i.assignments) e WHERE i.member = v_pending.key AND i.scope_kind_id = v_pending.scope_kind_id))) a
LEFT JOIN LATERAL (SELECT to_jsonb(l) AS doc FROM public.org_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND (r.doc ->> 'org_id')::uuid = v_pending.scope
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.org_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND (d.doc ->> 'org_id')::uuid = v_pending.scope) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM simetra.invitations i CROSS JOIN LATERAL jsonb_array_elements(i.assignments) e WHERE i.member = v_pending.key AND i.scope_kind_id = v_pending.scope_kind_id)) AND (a.doc ->> 'org_id')::uuid = v_pending.scope
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) EXCEPT (SELECT NULL::text, NULL::text, NULL::text, NULL::uuid, NULL::text, NULL::uuid, NULL::uuid, NULL::uuid WHERE false)) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND ((s.level = 'scope' AND s.level_id = '00000000-0000-4000-8000-000000006001'::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'escalation'; END IF;
END IF;
IF v_pending.kind = 'principal-provision' AND v_pending.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid THEN
  IF NOT v_pending.maintenance AND EXISTS (
  SELECT 1 FROM ((SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, (a.doc ->> 'org_id')::uuid AS scope, (a.doc ->> 'container')::uuid AS container FROM (SELECT to_jsonb(l) AS doc FROM public.org_role_assignments l WHERE l.id = ANY (ARRAY(SELECT a.id FROM public.org_role_assignments a WHERE a.subject = v_pending.key AND a.org_id = v_pending.scope AND NOT a.deletion_mark))) a
LEFT JOIN LATERAL (SELECT to_jsonb(l) AS doc FROM public.org_roles l WHERE l.id = (a.doc ->> 'custom_role')::uuid) r ON (a.doc ->> 'custom_role')::uuid IS NOT NULL AND (r.doc ->> 'id')::uuid = (a.doc ->> 'custom_role')::uuid AND (r.doc ->> 'org_id')::uuid = v_pending.scope
JOIN simetra.rights_roles() m ON m.role_id = coalesce((r.doc ->> 'archetype')::uuid, (a.doc ->> 'archetype')::uuid)
CROSS JOIN LATERAL simetra.rights_role_grants(m.level, m.level_id, m.role_id, CASE WHEN (a.doc ->> 'custom_role')::uuid IS NULL THEN '[]'::jsonb ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('object', d.doc ->> 'object', 'action', d.doc ->> 'action', 'extent', d.doc ->> 'extent', 'dimension', d.doc ->> 'dimension', 'effect', d.doc ->> 'effect')), '[]'::jsonb)
FROM (SELECT to_jsonb(l) AS doc FROM public.org_roles_delta l WHERE l.parent_id = (a.doc ->> 'custom_role')::uuid) d WHERE d.doc IS NOT NULL AND (d.doc ->> 'parent_id')::uuid = (a.doc ->> 'custom_role')::uuid AND (d.doc ->> 'org_id')::uuid = v_pending.scope) END) g
WHERE a.doc IS NOT NULL AND (a.doc ->> 'id')::uuid = ANY (ARRAY(SELECT a.id FROM public.org_role_assignments a WHERE a.subject = v_pending.key AND a.org_id = v_pending.scope AND NOT a.deletion_mark)) AND (a.doc ->> 'org_id')::uuid = v_pending.scope
  AND NOT (a.doc ->> 'deletion_mark')::boolean
  AND ((a.doc ->> 'custom_role')::uuid IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> 'deletion_mark')::boolean))) EXCEPT (SELECT NULL::text, NULL::text, NULL::text, NULL::uuid, NULL::text, NULL::uuid, NULL::uuid, NULL::uuid WHERE false)) g
  WHERE NOT CASE g.level
    WHEN 'global' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'global' AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'scope' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    WHEN 'container' THEN EXISTS (SELECT 1 FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND ((s.level = 'scope' AND s.level_id = '00000000-0000-4000-8000-000000006001'::uuid AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container)) AND (s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id)))))
    ELSE false END)
THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'escalation'; END IF;
END IF;
  DELETE FROM simetra.rights_tx_pending p WHERE p.xid = v_pending.xid AND p.kind = v_pending.kind AND p.scope_kind_id = v_pending.scope_kind_id AND p.key = v_pending.key;
  RETURN NULL;
END
$simetra$;

;;

-- policy rightsSourceInput desired 0
SELECT h.scope, h.actor, h.archetype FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))

;;

-- policy rightsSourceInput desired 1
SELECT h.scope, h.actor, h.archetype FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))

;;

-- policy rightsSourceInput desired 2
SELECT h.scope, h.actor, h.archetype FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))

;;

-- policy rightsSourceInput old 0
SELECT h.scope, h.actor, h.archetype FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))

;;

-- policy rightsSourceInput old 1
SELECT h.scope, h.actor, h.archetype FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))

;;

-- policy rightsSourceInput old 2
SELECT h.scope, h.actor, h.archetype FROM (SELECT a.team_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.team_role_assignments a
JOIN public.team_member m ON m.id = a.subject AND m.team_id = a.team_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))

;;

-- policy maintenance firstGlobalAssignment 8
SELECT 1 AS effective FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h WHERE h.actor = $1 AND h.archetype = $2 LIMIT 1

;;

-- policy maintenance restoreGlobalFullAccess 4
SELECT 1 AS holder FROM (SELECT h.scope, h.actor FROM (SELECT h.scope, h.actor, h.archetype FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h LIMIT 1

;;

-- policy maintenance restoreGlobalFullAccess 8
SELECT 1 AS effective FROM (SELECT h.scope, h.actor FROM (SELECT h.scope, h.actor, h.archetype FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = $1 LIMIT 1

;;

-- policy maintenance tenantFullAccess 5
SELECT 1 AS holder FROM (SELECT h.scope, h.actor FROM (SELECT h.scope, h.actor, h.archetype FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.scope = $1 LIMIT 1

;;

-- policy maintenance tenantFullAccess 13
SELECT 1 AS effective FROM (SELECT h.scope, h.actor FROM (SELECT h.scope, h.actor, h.archetype FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.scope = $1 AND h.actor = $2 LIMIT 1

;;

-- policy-principals rightsSourceInput desired 0
SELECT h.scope, h.actor, h.archetype FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))

;;

-- policy-principals rightsSourceInput desired 1
SELECT h.scope, h.actor, h.archetype FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))

;;

-- policy-principals rightsSourceInput old 0
SELECT h.scope, h.actor, h.archetype FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))

;;

-- policy-principals rightsSourceInput old 1
SELECT h.scope, h.actor, h.archetype FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))

;;

-- policy-principals maintenance firstGlobalAssignment 8
SELECT 1 AS effective FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h WHERE h.actor = $1 AND h.archetype = $2 LIMIT 1

;;

-- policy-principals maintenance restoreGlobalFullAccess 4
SELECT 1 AS holder FROM (SELECT h.scope, h.actor FROM (SELECT h.scope, h.actor, h.archetype FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h LIMIT 1

;;

-- policy-principals maintenance restoreGlobalFullAccess 8
SELECT 1 AS effective FROM (SELECT h.scope, h.actor FROM (SELECT h.scope, h.actor, h.archetype FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS scope, a.subject AS actor, a.archetype AS archetype FROM public.global_role_assignments a
JOIN public.users u ON u.id = a.subject AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND a.subject IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM NULL::uuid) h WHERE h.actor = $1 LIMIT 1

;;

-- policy-principals maintenance tenantFullAccess 5
SELECT 1 AS holder FROM (SELECT h.scope, h.actor FROM (SELECT h.scope, h.actor, h.archetype FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.scope = $1 LIMIT 1

;;

-- policy-principals maintenance tenantFullAccess 13
SELECT 1 AS effective FROM (SELECT h.scope, h.actor FROM (SELECT h.scope, h.actor, h.archetype FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.scope = $1 AND h.actor = $2 LIMIT 1

;;

-- adopted rightsSourceInput desired 0
SELECT h.scope, h.actor, h.archetype FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = m.user_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = m.user_id AND f.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid AND f.scope = m.org_id))
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))

;;

-- adopted rightsSourceInput old 0
SELECT h.scope, h.actor, h.archetype FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = m.user_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = m.user_id AND f.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid AND f.scope = m.org_id))
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))

;;

-- adopted maintenance tenantFullAccess 5
SELECT 1 AS holder FROM (SELECT h.scope, h.actor FROM (SELECT h.scope, h.actor, h.archetype FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = m.user_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = m.user_id AND f.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid AND f.scope = m.org_id))
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.scope = $1 LIMIT 1

;;

-- adopted-principals rightsSourceInput desired 0
SELECT h.scope, h.actor, h.archetype FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = m.user_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = m.user_id AND f.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid AND f.scope = m.org_id))
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))

;;

-- adopted-principals rightsSourceInput old 0
SELECT h.scope, h.actor, h.archetype FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = m.user_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = m.user_id AND f.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid AND f.scope = m.org_id))
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))

;;

-- adopted-principals maintenance tenantFullAccess 5
SELECT 1 AS holder FROM (SELECT h.scope, h.actor FROM (SELECT h.scope, h.actor, h.archetype FROM (SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE AND NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = m.user_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = m.user_id AND f.scope_kind_id = '00000000-0000-4000-8000-000000006001'::uuid AND f.scope = m.org_id))
JOIN public.users u ON u.id = m.user_id AND NOT u.invalid
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM '00000000-0000-4000-8000-000000006001'::uuid) h WHERE h.scope = $1 LIMIT 1

;;

-- without-users rightsSourceInput desired 0
SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL

;;

-- without-users rightsSourceInput old 0
SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype FROM public.org_role_assignments a
JOIN public.membership m ON m.id = a.subject AND m.org_id = a.org_id AND m.is_active IS TRUE
WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL
