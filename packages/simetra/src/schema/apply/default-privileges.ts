import { ApplyDbError, type ApplyTransaction } from "./port"

/**
 * Глобальні типові привілеї ролі (спека промоції §7.2 «Типові привілеї ролі»,
 * ADR-0199). Postgres додає їх до кожного об'єкта, який створює роль, тож
 * раннер на час кроків повертає їх до вбудованих і відновлює в тій самій
 * транзакції. Роль — завжди `current_user`: під іншою план об'єктів не
 * створює. Тека не приймає `SET ROLE`, `OWNER TO` і `GRANT` ролі ролі, а
 * раннер звіряє роль із планом і посеред транзакції її не міняє.
 */

/**
 * Види `defaclobjtype`, об'єкти яких створює план, — словом оператора. Великі
 * об'єкти (`L`, PG18) — поза переліком: план їх не створює.
 */
const KINDS = {
  f: "FUNCTIONS",
  n: "SCHEMAS",
  r: "TABLES",
  S: "SEQUENCES",
  T: "TYPES",
} as const
type Kind = keyof typeof KINDS

/** Вбудоване право `PUBLIC` (`acldefault`); решта видів його не має. */
const BUILT_IN_PUBLIC: Partial<Record<Kind, string>> = {
  f: "EXECUTE",
  T: "USAGE",
}

const ALTER = "ALTER DEFAULT PRIVILEGES"

/** `tuple concurrently updated`: рядок каталогу змінила інша транзакція. */
const CONCURRENT_UPDATE = "XX000"

/**
 * Право виду або вид без жодного права (`grantee` — `null`): порожній перелік
 * — теж стан, і відновити його треба. `grantee` — готовий SQL, тож роль з
 * іменем «PUBLIC» не сплутати з `PUBLIC`.
 */
export type DefaultPrivilege = {
  kind: Kind
  grantee: string | null
  privilege: string | null
  grantable: boolean | null
  grantor: string | null
}

export type DefaultPrivilegesStage = "lock" | "neutralize" | "restore"

/** Дужка не вдалася; раннер перетворює на `apply.default-privileges`. */
export class DefaultPrivilegesRefused extends Error {
  constructor(readonly stage: DefaultPrivilegesStage) {
    super(`global default privileges: ${stage}`)
    this.name = "DefaultPrivilegesRefused"
  }
}

const READ_SQL = `SELECT d.defaclobjtype::text AS kind,
       CASE WHEN x.grantee = 0 THEN 'PUBLIC'
         ELSE pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(x.grantee)) END AS grantee,
       x.privilege_type AS privilege, x.is_grantable AS grantable,
       pg_catalog.pg_get_userbyid(x.grantor) AS grantor,
       d.xmin = pg_catalog.pg_current_xact_id()::pg_catalog.xid AS locked
  FROM pg_catalog.pg_default_acl d
  LEFT JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) x ON true
 WHERE d.defaclnamespace = 0
   AND d.defaclrole = (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = current_user)
   AND d.defaclobjtype IN (${Object.keys(KINDS)
     .map((k) => `'${k}'`)
     .join(", ")})`

const read = (
  tx: ApplyTransaction
): Promise<(DefaultPrivilege & { locked: boolean })[]> => tx.query(READ_SQL)

/** Стан як множина: порядок рядків нічого не означає. */
const asSet = (rows: readonly DefaultPrivilege[]): string =>
  rows
    .map((r) =>
      JSON.stringify([r.kind, r.grantee, r.privilege, r.grantable, r.grantor])
    )
    .sort()
    .join("\n")

/** Прочитані види: лише їх раннер знімає й відновлює. */
const kindsOf = (rows: readonly DefaultPrivilege[]): Kind[] => [
  ...new Set(rows.map((r) => r.kind)),
]

/** Чужа зміна рядка під час дужки — відмова з порадою повторити. */
async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof ApplyDbError && error.sqlstate === CONCURRENT_UPDATE)
      throw new DefaultPrivilegesRefused("lock")
    throw error
  }
}

/**
 * Замикає, читає й знімає глобальні типові привілеї ролі; повертає прочитане
 * для `restoreDefaultPrivileges`. Замок — оператор, що змісту не міняє
 * (`PUBLIC` не може мати `GRANT OPTION`), але переписує наявний рядок, тож
 * чужа зміна чекає кінця транзакції й падає. Читання — лише після нього:
 * інакше зміна між ними зникла б при відновленні. Кличеться поза SAVEPOINT:
 * під ним `xmin` рядка — підтранзакція, а не ця транзакція.
 */
export const neutralizeDefaultPrivileges = (
  tx: ApplyTransaction
): Promise<DefaultPrivilege[]> =>
  guarded(async () => {
    for (const objects of Object.values(KINDS))
      await tx.query(
        `${ALTER} REVOKE GRANT OPTION FOR ALL ON ${objects} FROM PUBLIC`
      )
    const rows = await read(tx)
    // Рядок, якого замок не переписав, створено вже після замка: він нікого
    // не тримає
    if (rows.some((r) => !r.locked)) throw new DefaultPrivilegesRefused("lock")
    if (rows.length === 0) return rows
    for (const kind of kindsOf(rows)) {
      const grantees = rows.flatMap((r) =>
        r.kind === kind && r.grantee !== null ? [r.grantee] : []
      )
      const from = [...new Set(["PUBLIC", "CURRENT_USER", ...grantees])]
      const on = KINDS[kind]
      const open = BUILT_IN_PUBLIC[kind]
      await tx.query(`${ALTER} REVOKE ALL ON ${on} FROM ${from.join(", ")}`)
      await tx.query(`${ALTER} GRANT ALL ON ${on} TO CURRENT_USER`)
      if (open !== undefined)
        await tx.query(`${ALTER} GRANT ${open} ON ${on} TO PUBLIC`)
    }
    // Вбудований стан Postgres рядком не тримає
    if ((await read(tx)).length > 0)
      throw new DefaultPrivilegesRefused("neutralize")
    return rows
  })

/**
 * Повертає прочитаний стан і звіряє його з каталогом як множину. Без жодного
 * прочитаного рядка звірка теж іде: вид, який інша сесія додала після
 * читання, міг дістатися об'єктам кроків.
 */
export const restoreDefaultPrivileges = (
  tx: ApplyTransaction,
  rows: readonly DefaultPrivilege[]
): Promise<void> =>
  guarded(async () => {
    for (const kind of kindsOf(rows)) {
      const on = KINDS[kind]
      await tx.query(`${ALTER} REVOKE ALL ON ${on} FROM PUBLIC, CURRENT_USER`)
      for (const r of rows)
        if (r.kind === kind && r.grantee !== null)
          await tx.query(
            `${ALTER} GRANT ${r.privilege} ON ${on} TO ${r.grantee}${r.grantable ? " WITH GRANT OPTION" : ""}`
          )
    }
    if (asSet(await read(tx)) !== asSet(rows))
      throw new DefaultPrivilegesRefused("restore")
  })
