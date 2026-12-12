import type { ObjectType } from "libpg-query"

/**
 * Закрита таблиця `objtype` для `GRANT`/`REVOKE` і `COMMENT` у `.sql` (спека
 * П2 §8.3). Ознаки окремі: грант дозволений лише на об'єкти бази, яких
 * зворотна генерація оператора торкається, а коментар — на будь-який об'єкт
 * бази, але не на об'єкт кластера (роль, база, табличний простір, підписка,
 * великий об'єкт: каталог тримає їх поза базою застосунку). Форма
 * `ON TABLE` покриває й в'юху, матеріалізовану в'юху, сторонню таблицю.
 * `satisfies Record<ObjectType, …>` — нове значення розбирача не компілюється,
 * поки його не віднесено сюди.
 */
export const OBJTYPE_RULES = {
  OBJECT_ACCESS_METHOD: { grant: false, comment: true },
  OBJECT_AGGREGATE: { grant: false, comment: true },
  OBJECT_AMOP: { grant: false, comment: true },
  OBJECT_AMPROC: { grant: false, comment: true },
  OBJECT_ATTRIBUTE: { grant: false, comment: true },
  OBJECT_CAST: { grant: false, comment: true },
  OBJECT_COLUMN: { grant: false, comment: true },
  OBJECT_COLLATION: { grant: false, comment: true },
  OBJECT_CONVERSION: { grant: false, comment: true },
  OBJECT_DATABASE: { grant: false, comment: false },
  OBJECT_DEFAULT: { grant: false, comment: true },
  OBJECT_DEFACL: { grant: false, comment: true },
  OBJECT_DOMAIN: { grant: true, comment: true },
  OBJECT_DOMCONSTRAINT: { grant: false, comment: true },
  OBJECT_EVENT_TRIGGER: { grant: false, comment: true },
  OBJECT_EXTENSION: { grant: false, comment: true },
  OBJECT_FDW: { grant: true, comment: true },
  OBJECT_FOREIGN_SERVER: { grant: true, comment: true },
  OBJECT_FOREIGN_TABLE: { grant: false, comment: true },
  OBJECT_FUNCTION: { grant: true, comment: true },
  OBJECT_INDEX: { grant: false, comment: true },
  OBJECT_LANGUAGE: { grant: true, comment: true },
  OBJECT_LARGEOBJECT: { grant: false, comment: false },
  OBJECT_MATVIEW: { grant: false, comment: true },
  OBJECT_OPCLASS: { grant: false, comment: true },
  OBJECT_OPERATOR: { grant: false, comment: true },
  OBJECT_OPFAMILY: { grant: false, comment: true },
  OBJECT_PARAMETER_ACL: { grant: false, comment: false },
  OBJECT_POLICY: { grant: false, comment: true },
  OBJECT_PROCEDURE: { grant: true, comment: true },
  OBJECT_PUBLICATION: { grant: false, comment: true },
  OBJECT_PUBLICATION_NAMESPACE: { grant: false, comment: true },
  OBJECT_PUBLICATION_REL: { grant: false, comment: true },
  OBJECT_ROLE: { grant: false, comment: false },
  OBJECT_ROUTINE: { grant: true, comment: true },
  OBJECT_RULE: { grant: false, comment: true },
  OBJECT_SCHEMA: { grant: true, comment: true },
  OBJECT_SEQUENCE: { grant: true, comment: true },
  OBJECT_SUBSCRIPTION: { grant: false, comment: false },
  OBJECT_STATISTIC_EXT: { grant: false, comment: true },
  OBJECT_TABCONSTRAINT: { grant: false, comment: true },
  OBJECT_TABLE: { grant: true, comment: true },
  OBJECT_TABLESPACE: { grant: false, comment: false },
  OBJECT_TRANSFORM: { grant: false, comment: true },
  OBJECT_TRIGGER: { grant: false, comment: true },
  OBJECT_TSCONFIGURATION: { grant: false, comment: true },
  OBJECT_TSDICTIONARY: { grant: false, comment: true },
  OBJECT_TSPARSER: { grant: false, comment: true },
  OBJECT_TSTEMPLATE: { grant: false, comment: true },
  OBJECT_TYPE: { grant: true, comment: true },
  OBJECT_USER_MAPPING: { grant: false, comment: true },
  OBJECT_VIEW: { grant: false, comment: true },
} as const satisfies Record<
  ObjectType,
  { readonly grant: boolean; readonly comment: boolean }
>

/**
 * Дозволена чи ні ціль `GRANT`/`REVOKE` (`grant`) чи `COMMENT` (`comment`).
 * Fail-closed: `objtype`, якого немає в таблиці, чи його відсутність —
 * `"unknown"`, а не пропуск.
 */
export function objtypeVerdict(
  objtype: string | undefined,
  use: "grant" | "comment"
): "allowed" | "denied" | "unknown" {
  if (objtype === undefined || !Object.hasOwn(OBJTYPE_RULES, objtype)) {
    return "unknown"
  }
  const rule = OBJTYPE_RULES[objtype as ObjectType]
  return rule[use] ? "allowed" : "denied"
}
