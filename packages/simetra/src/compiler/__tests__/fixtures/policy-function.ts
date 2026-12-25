import { pinnedSettingsClause } from "../../sql/head-settings"
import { formatSqlFunctionsFile, type GrantPurpose } from "simetra/model"
import { catalog, customTable, metaFiles, project, uuid } from "../helpers"

/**
 * Прийняті таблиці під дослівними політиками боргу (спека декларацій функцій
 * §5.8): T — `public.docs` під RLS, `public.members` — членства без RLS.
 * Функція політики `sets.f` віддає ключі документів команд актора. Вона
 * лежить у закритій схемі: крім функцій політик, у `sets` нічого немає.
 */
export const POLICY_SQL = "sql/public/policies.sql"
export const POLICY_FUNCTIONS_FILE = "sql/public/policies.functions.json"
export const SQL_DEBT = "sql-debt.json"

const column = (n: number, physicalName: string) => ({
  id: uuid(n),
  name: physicalName.replace(/_(.)/g, (_, c: string) => c.toUpperCase()),
  physicalName,
  type: "UUID",
  notNull: true,
})

/** Оболонка функції політики: закрита, з налаштуваннями сесії голови. */
export const POLICY_SHELL = `STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()}`

/** Функція політики `sets.<name>`; `where` — додаткові кон'юнкти тіла. */
export const POLICY_FUNCTION = ({
  name = "f",
  shell = POLICY_SHELL,
  where = [] as readonly string[],
} = {}) =>
  `CREATE FUNCTION sets.${name}() RETURNS SETOF uuid LANGUAGE sql ${shell} AS $$ SELECT d.id FROM public.docs d JOIN public.members m ON m.team_id = d.team_id WHERE ${["m.user_id = (SELECT simetra.current_user_id())", ...where].join(" AND ")} $$;\n`

export const READ_POLICY = (
  to = "simetra_user",
  { name = "docs_read", cmd = "SELECT", fn = "f" } = {}
) =>
  `CREATE POLICY ${name} ON public.docs FOR ${cmd} TO ${to} USING (id IN (SELECT sets.${fn}()));\n`

export const DOCS_GRANT = (to = "simetra_user") =>
  `GRANT SELECT ON TABLE public.docs TO ${to};\n`

/** Ідентичності боргу фікстури: політика й грант таблиці. */
export const POLICY_DEBT = (
  policies = ["docs_read"],
  grants = ["simetra_user"]
) =>
  [
    ...policies.map((p) => `policy:public.docs.${p}`),
    ...grants.map((g) => `grant:grant:table:public.docs:${g}:select`),
  ].sort()

/** Тека проєкту з «Користувачами» (вони дають `simetra.current_user_id()`), двома прийнятими таблицями й `sql`. */
export function policyFiles(sql: string, debt?: readonly string[]) {
  return metaFiles({
    "project.meta.json": project(),
    "custom-tables/Docs/Docs.meta.json": customTable("Docs", {
      id: uuid(7000),
      physicalName: "docs",
      rowLevelSecurity: "enabled",
      columns: [column(7001, "id"), column(7002, "team_id")],
      primaryKey: { name: "docs_pkey", columns: ["id"] },
    }),
    "custom-tables/Members/Members.meta.json": customTable("Members", {
      id: uuid(7010),
      physicalName: "members",
      columns: [
        column(7011, "id"),
        column(7012, "team_id"),
        column(7013, "user_id"),
      ],
      primaryKey: { name: "members_pkey", columns: ["id"] },
    }),
    "catalogs/Users/Users.meta.json": catalog("Users", {
      id: uuid(7020),
      physicalName: "users",
      role: "users",
      scope: "none",
    }),
    [POLICY_SQL]: sql,
    ...(debt === undefined ? {} : { [SQL_DEBT]: { units: debt } }),
  })
}

/**
 * Функції політик `sets.<ім'я>`, які кличе `simetra_user`, з деклараціями,
 * чиї викликачі — `callers`: форма розширює декларацію, що ролі не називає.
 */
export function declaredPolicyFiles(
  callers: Readonly<Record<string, GrantPurpose[]>>
) {
  const names = Object.keys(callers).sort()
  const files = policyFiles(
    names
      .map(
        (name) =>
          POLICY_FUNCTION({ name }) +
          READ_POLICY("simetra_user", { name: `docs_${name}`, fn: name })
      )
      .join("") + DOCS_GRANT(),
    POLICY_DEBT(names.map((name) => `docs_${name}`))
  )
  files.set(
    POLICY_FUNCTIONS_FILE,
    formatSqlFunctionsFile({
      functions: names.map((name, i) => ({
        id: uuid(7100 + i),
        function: { schema: "sets", name },
        callers: callers[name]!,
      })),
    })
  )
  return files
}
