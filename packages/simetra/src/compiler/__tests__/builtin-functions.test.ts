import { describe, expect, it } from "vitest"
import {
  BUILTIN_EXCLUSIONS,
  HEAD_EXCLUSIONS,
  excludedBuiltin,
} from "../sql/builtin-exclusions"
import { BUILTIN_FUNCTIONS, REGCLASS_BUILTINS } from "../sql/builtin-functions"
import { HEAD_BUILTINS } from "../sql/heads"

const REGCLASS = new Set(REGCLASS_BUILTINS)

// Перелік генерують над живим каталогом, а виключення правлять руками: тест
// ловить зміну виключень без регенерації переліку
// (`docs/architecture/application-sql.md` «Голови»).
describe("builtin function allowlist", () => {
  it.each(BUILTIN_EXCLUSIONS.map((e) => [e.reason, e] as const))(
    "lists no name of the %s class",
    (_reason, exclusion) => {
      expect(
        BUILTIN_FUNCTIONS.filter(
          (name) =>
            exclusion.names.includes(name) ||
            exclusion.prefixes.some((prefix) => name.startsWith(prefix)) ||
            (exclusion.derived === "regclassParameter" && REGCLASS.has(name))
        )
      ).toEqual([])
    }
  )

  it("lists no name that excludedBuiltin refuses", () => {
    expect(
      BUILTIN_FUNCTIONS.filter((name) => excludedBuiltin(name, REGCLASS))
    ).toEqual([])
  })

  it("keeps ordinary builtins and drops excluded ones", () => {
    expect(BUILTIN_FUNCTIONS).toEqual(
      expect.arrayContaining(["count", "lower", "now"])
    )
    // `dblink` — функція розширення, а не initdb: у перелік вона не входить.
    for (const name of [
      "set_config",
      "query_to_xml",
      "pg_sleep",
      "lo_import",
      "dblink",
      // Аргумент `regclass` називає відношення текстом.
      "pg_relation_size",
      // Зерно `random()` переживає транзакцію.
      "setseed",
    ]) {
      expect(BUILTIN_FUNCTIONS, name).not.toContain(name)
    }
  })
})

// Перелік голови — загальний без класів `HEAD_EXCLUSIONS`
// (`docs/architecture/application-sql.md` «Голови»): стану сесії, замків і
// об'єктів, названих текстом, голова не читає.
describe("head builtin allowlist", () => {
  // Опечатка у класі нічого не виключила б.
  it("every name and prefix of a class excludes a builtin", () => {
    for (const { names, prefixes } of HEAD_EXCLUSIONS) {
      expect(names.filter((n) => !BUILTIN_FUNCTIONS.includes(n))).toEqual([])
      expect(
        prefixes.filter((p) => !BUILTIN_FUNCTIONS.some((n) => n.startsWith(p)))
      ).toEqual([])
    }
  })

  it("keeps pure builtins and drops session, connection and text-named relation state", () => {
    expect([...HEAD_BUILTINS]).toEqual(
      expect.arrayContaining([
        "count",
        "lower",
        "now",
        "jsonb_build_object",
        "current_setting",
        "timezone",
        "to_char",
        "to_date",
        "to_number",
        "to_timestamp",
        "make_timestamptz",
        "age",
        "to_tsvector",
      ])
    )
    for (const name of [
      "pg_show_all_settings",
      "current_query",
      "inet_client_addr",
      "pg_try_advisory_xact_lock",
      "pg_advisory_xact_lock",
      "pg_cursor",
      "pg_prepared_statement",
      "pg_listening_channels",
      "pg_my_temp_schema",
      "current_user",
      "session_user",
      "to_regclass",
      "regclass",
      "has_table_privilege",
      "pg_get_viewdef",
      "pg_get_serial_sequence",
      "timeofday",
      "random",
      "setseed",
      "version",
      "pg_has_role",
      "pg_current_xact_id",
      "txid_current",
      "pg_try_advisory_xact_lock_shared",
      "currtid2",
      "regclassin",
      "domain_in",
      "record_in",
      "fmgr_c_validator",
      "plpgsql_inline_handler",
      "set_config",
      "nextval",
    ]) {
      expect(HEAD_BUILTINS.has(name), name).toBe(false)
    }
  })
})
