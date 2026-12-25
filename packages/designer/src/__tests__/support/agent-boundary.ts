/** Умова межі агента у формі, яку друкує каталог. */
const CONDITION =
  "( SELECT (NOT COALESCE(((NULLIF(current_setting('request.jwt.claims'::text, true), ''::text))::jsonb ? 'act'::text), false)))"
const ROLES = ["simetra_anon", "simetra_command", "simetra_user"]

/**
 * Межа агента (`docs/architecture/rights.md` «Act-as і закріплення»), якої чужа
 * база не мала: дія плану, ідентичність і форма політики в каталозі. Літерал, а
 * не вивід генератора: спільний із ним рядок не помітив би його помилки.
 */
export const agentBoundary = (schema: string, table: string) => ({
  action: `CREATE POLICY "${table}_act_closed" ON "${schema}"."${table}" AS RESTRICTIVE FOR ALL TO ${ROLES.map((r) => `"${r}"`).join(", ")} USING (${CONDITION}) WITH CHECK (${CONDITION})`,
  identity: `policy:${schema}.${table}.${table}_act_closed`,
  policy: {
    table: `${schema}.${table}`,
    name: `${table}_act_closed`,
    command: "*",
    permissive: false,
    roles: ROLES,
    using: CONDITION,
    check: CONDITION,
  },
})
