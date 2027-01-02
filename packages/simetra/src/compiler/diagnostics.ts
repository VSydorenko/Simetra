import type { SchemaRule } from "simetra/model"
import { renderMessage } from "./messages"

export type Severity = "error" | "warning"

/** Коди правил самого компілятора; коди перевірок схем T0 — `SCHEMA_RULES`. */
export const COMPILER_RULES = [
  "project.missing",
  "project.timezone-unknown",
  "project.database-removed",
  "file.unknown-path",
  "file.orphan",
  "file.invalid-json",
  "file.schema",
  "file.unknown-key",
  "file.kind-mismatch",
  "file.name-mismatch",
  "file.movements-block",
  "file.movements-marker-indented",
  "sql.parse",
  "sql.statement-not-allowed",
  "sql.unit-duplicate",
  "sql.namespace-conflict",
  "sql.generated-grant",
  "sql.grant-target-unqualified",
  "sql.kind-table-verbatim",
  "sql.function-body-statement",
  "sql.function-body-session-setting",
  "sql.function-body-temp-type",
  "sql.function-body-session-builtin",
  "sql.platform-function-call",
  "sql.expression-call-not-allowed",
  "sql.provider-function-foreign",
  "sql.scope-set-direct-call",
  "sql.dimension-values-direct-call",
  "sql.dependency-cycle",
  "sql.closed-shell",
  "sql.command-context-write",
  "sql.head-not-allowed",
  "sql.domain-check-not-allowed",
  "sql.function-settings-shell",
  "sql.head-settings",
  "sql.function-overload",
  "sql.row-rule-grammar",
  "sql.row-rule-foreign-table",
  "sql.row-rule-outside-module",
  "sql.row-rule-name-taken",
  "sql.bare-current-user",
  "sql.debt-grows",
  "sql.debt-stale",
  "sql.debt-session-write",
  "sql.debt-extension-schema",
  "sql.definer-reads-rls",
  "sql.definer-caller-unchecked",
  "sql.policy-helper-correlated",
  "sql.closed-function-call",
  "sql.declaration-target-missing",
  "sql.declaration-overload",
  "sql.declaration-duplicate",
  "sql.declaration-platform-form",
  "sql.declaration-platform-form-widens",
  "sql.declaration-execute-widened",
  "sql.declaration-check-missing",
  "sql.declaration-check-form",
  "sql.declaration-check-not-applied",
  "sql.declaration-anonymous-definer",
  "sql.default-privileges-execute",
  "sql.function-argument-type-reference",
  "rewrite.ambiguous-name",
  "rewrite.unqualified-table",
  "rewrite.unsupported",
  "rewrite.trigger-binding",
  "rewrite.label-literal",
  "rewrite.dynamic-sql",
  "rewrite.unresolved-type",
  "rewrite.body-quoting",
  "rewrite.verification-failed",
  "rewrite.contract-change",
  "rewrite.dynamic-sql-unscoped",
  "identity.id-missing",
  "identity.id-duplicate",
  "identity.physical-name-missing",
  "identity.kind-label-missing",
  "identity.kind-label-retained",
  "identity.kind-label-duplicate",
  "identity.assigned-once-changed",
  "identity.name-duplicate",
  "identity.name-case",
  "identity.name-reserved",
  "reference.unresolved",
  "reference.ambiguous",
  "report.name-unknown",
  "report.field-unknown",
  "report.source-kind",
  "report.source-scope",
  "report.field-type",
  "report.measure-value",
  "report.name-reserved",
  "report.recorder-unavailable",
  "report.recorder-balance",
  "report.blocks-balance",
  "report.filter-mixed",
  "report.columns-measure",
  "report.formula-syntax",
  "report.formula-operation",
  "report.formula-cycle",
  "report.replaces",
  "report.content-changed",
  "report.computed-fields",
  "report.module-missing",
  "report.module-unused",
  "form.element-duplicate",
  "form.standard-section-column",
  "form.required-missing",
  "form.read-only-unfilled",
  "form.related-list-target",
  "form.related-list-register-unread",
  "form.report-field-target",
  "form.slot-duplicate",
  "form.contribution-slot-unknown",
  "form.pinned-conditional",
  "form.component-param-unknown",
  "form.component-param-missing",
  "form.component-param-invalid",
  "form.module-unused",
  "form.change-autosave",
  "interface.target-kind",
  "interface.command-action-unknown",
  "interface.command-requires-unknown",
  "interface.standard-command-unknown",
  "interface.standard-command-duplicate",
  "interface.subsystem-command-unknown",
  "interface.subsystem-register-unread",
  "interface.subsystem-cycle",
  "interface.code-name-undeclared",
  "interface.condition-operator",
  "interface.condition-lazy",
  "interface.condition-value",
  "interface.sort-field",
  "interface.group-field",
  "interface.query-key-attribute",
  "interface.not-shown-yet",
  "customTable.column-unknown",
  "customTable.index-derived-column",
  "customTable.rls-off-reachable",
  "customTable.reference-unreadable",
  "customTable.sql-form",
  "posting.field-unknown",
  "posting.register-field-unknown",
  "posting.tabular-section-unknown",
  "scope.declaration-missing",
  "scope.unknown-kind",
  "scope.attribute-name-collision",
  "scope.root-duplicate",
  "scope.root-key",
  "scope.root-hierarchy",
  "scope.root-declaration",
  "scope.root-self-reference",
  "scope.root-cascade-not-kind",
  "scope.global-to-scoped",
  "scope.cross-kind",
  "scope.recorder-mismatch",
  "scope.custom-table-column",
  "scope.cross-scope-redundant",
  "scope.custom-table-cross-tenant",
  "scope.set-function-missing",
  "scope.set-function-signature",
  "scope.membership-missing",
  "subscription.source-not-table",
  "subscription.provider-table-unknown",
  "subscription.when-changed-unknown",
  "subscription.when-changed-duplicate",
  "subscription.source-duplicate",
  "subscription.source-movements",
  "subscription.name-duplicate",
  "subscription.when-changed-on-delete",
  "subscription.handler-missing",
  "subscription.handler-signature",
  "subscription.handler-not-closed",
  "subscription.handler-assigns-mechanics",
  "subscription.handler-assigns-carrier",
  "subscription.handler-assigns-record-key",
  "subscription.handler-assigns-scope",
  "subscription.handler-reads-carrier",
  "subscription.trigger-name-taken",
  "subscription.when-changed-mechanics",
  "users.scope-not-none",
  "users.description-required",
  "users.provision-unsafe",
  "users.catalog-missing",
  "languages.scope-not-none",
  "languages.code-form",
  "languages.description-required",
  "languages.public-read",
  "languages.predefined-items",
  "languages.seed-unsafe",
  "languages.primary-missing",
  "languages.primary-without-catalog",
  "numerator.target-kind",
  "numerator.catalog-periodicity",
  "numerator.role-shared",
  "numerator.scope-kind",
  "membership.not-scoped",
  "membership.user-not-users-ref",
  "membership.duplicate",
  "rights.action-unknown",
  "rights.custom-action-reserved",
  "rights.custom-action-effects",
  "rights.requires-cycle",
  "rights.attribute-unknown",
  "rights.carrier-not-ref",
  "rights.carrier-cross-tenant",
  "rights.carrier-column-taken",
  "rights.check-not-row",
  "rights.carrier-path-adopted",
  "rights.carrier-lazy",
  "rights.register-access-dimension",
  "rights.dimension-name-reserved",
  "rights.ownership-target",
  "rights.container-target",
  "rights.container-self",
  "rights.container-binding-cycle",
  "rights.dimension-unknown",
  "rights.dimension-target",
  "rights.dimension-relation",
  "rights.access-target",
  "rights.access-duplicate",
  "rights.dimension-function-missing",
  "rights.dimension-function-signature",
  "rights.dimension-function-reads-rights",
  "rights.source-table",
  "rights.source-forced-rls",
  "rights.source-member-key",
  "rights.source-member-unique",
  "rights.source-column-type",
  "rights.source-where",
  "rights.source-role-key",
  "rights.source-scope-column",
  "rights.membership-source-duplicate",
  "rights.source-container-column",
  "rights.scope-kind-unknown",
  "rights.users-missing",
  "rights.public-read-forbidden",
  "rights.public-read-published-kind",
  "rights.public-read-published-immutable",
  "rights.public-read-published-rights",
  "rights.public-read-published-read",
  "rights.include-target",
  "rights.include-cycle",
  "rights.scope-without-membership",
  "rights.full-access-level",
  "rights.full-access-deny",
  "rights.root-creator-level",
  "rights.root-creator-duplicate",
  "rights.root-creator-membership",
  "rights.root-creator-set-function",
  "rights.root-creator-assignments",
  "rights.root-creator-assignment-required",
  "rights.root-creator-subscription",
  "rights.platform-action",
  "rights.invitations-unused",
  "rights.invitation-set-function",
  "rights.invitation-issuer-dimension",
  "rights.invitation-subscription",
  "principals.users-required",
  "principals.rights-required",
  "rights.root-create-author",
  "rights.root-creator-no-admin",
  "rights.root-creator-unreachable",
  "rights.source-unknown",
  "rights.source-key-level",
  "rights.source-key-duplicate",
  "rights.grant-level",
  "rights.extent-unsupported",
  "rights.role-grant-missing",
  "rights.requires-missing",
  "rights.custom-table-no-contract",
  "rights.object-without-rights",
  "rights.custom-action-multi-object",
  "rights.system-catalog-missing",
  "rights.system-catalog-duplicate",
  "rights.system-catalog-scope",
  "rights.system-catalog-description",
  "rights.system-catalog-parallel",
  "rights.system-catalog-custom-action",
  "rights.adopted-source-writes",
  "rights.scope-kind-unread",
  "project.self-sign-up",
  "project.self-sign-up-role",
  "project.self-sign-up-stale",
  "rights.snapshot-source-unknown",
  "rights.signal-source-unknown",
  "reference.not-referenceable",
  "reference.custom-table-key",
  "reference.custom-table-deferrable-key",
  "reference.default-to-table",
  "reference.default-unknown-value",
  "reference.polymorphic-target-kind",
  "attribute.unique-within-place",
  "choice.target-mismatch",
  "choice.attribute-lazy",
  "attribute.row-over-budget",
  "attribute.lazy-over-budget",
  "index.attribute-unknown",
  "index.attribute-duplicate",
  "index.attribute-rich-text",
  "search.field-unknown",
  "search.field-duplicate",
  "search.field-tabular",
  "search.field-ref",
  "search.field-generated",
  "search.field-rich-text",
  "saveMode.reopen-autosave",
  "based-on.source-kind",
  "based-on.duplicate",
  "based-on.filling-missing",
  "events.module-missing",
  "module.object-without-hooks",
  "events.duplicate",
  "events.when-changed",
  "events.when-changed-autosave",
  "catalog.owner-kind",
  "catalog.owner-cycle",
  "catalog.subordinate-unmarkable",
  "catalog.role-duplicate",
  "catalog.role-file-key",
  "catalog.role-reference",
  "register.dimension-json",
  "register.no-resources",
  "register.no-fields",
  "register.field-unique",
  "register.measure-name-clash",
  "posting.register-kind",
  "posting.register-independent",
  "posting.register-undeclared",
  "posting.source-missing",
  "posting.source-ambiguous",
  "posting.query-not-select",
  "posting.query-order-missing",
  "posting.movements-reads-register",
  "register.recorder-types-empty",
  "register.recorder-periodicity",
  "posting.fields-incomplete",
  "posting.row-in-document-source",
  "posting.aggregate-in-section-source",
  "posting.movement-type",
  "posting.period-not-allowed",
  "posting.type-mismatch",
  "physical.table-duplicate",
  "physical.relation-duplicate",
  "physical.column-duplicate",
  "physical.function-duplicate",
  "physical.reserved-word",
  "physical.reserved-prefix",
  "physical.name-too-long",
  "physical.constraint-name-required",
  "customTable.foreign-key-arity",
  "customTable.foreign-key-deferrable-target",
  "customTable.fk-action-on-kind-table",
  "customTable.fk-target-not-key",
  "customTable.generated-conflict",
  "customTable.key-column-nullable",
  "presentation.unknown-standard-attribute",
  "operation.physical-name-too-long",
  "operation.input-invalid",
  "operation.target-not-found",
  "operation.object-exists",
  "operation.collection-unknown",
  "operation.delete-referenced",
  "promote.column-unplaced",
  "promote.mapping-unknown",
  "promote.unit-unsupported",
  "promote.reference-not-promoted",
  "promote.retired-referenced",
  "promote.unclassified",
  "promote.write-path",
  "promote.debt-writes-table",
  "promote.cascade-to-restrict",
  "promote.provider-user-reference",
  "promote.enum-labels",
  "promote.type-unsupported",
  "promote.default-unplaced",
  "promote.fill-missing",
  "promote.expression-invalid",
  "promote.owner-value-derived",
  "promote.debt-text-reference",
  "promote.text-conflict",
  "promote.property-not-equivalent",
  "engine.diagnostic",
  "engine.unmodeled-drift",
  "engine.shadow-load-failed",
  "engine.shadow-drop-failed",
  "engine.desired-rejected",
  "engine.clone-failed",
  "engine.environment-failed",
  "engine.preamble-unknown",
  "engine.unrepresentable",
  "engine.unmodeled-class",
  "engine.census-mismatch",
  "engine.unmodeled-property",
  "engine.out-of-scope",
  "engine.owner-not-member",
  "apply.state-format",
  "apply.ledger-without-marker",
  "apply.cascade",
  "apply.non-transactional",
  "apply.commit-boundary",
  "apply.permission-required",
  "apply.permission-unknown",
  "apply.first-apply",
  "apply.drift",
  "apply.drift-partial",
  "apply.drift-unverifiable",
  "apply.versions-changed",
  "apply.primary-language-changed",
  "apply.plan-versions",
  "apply.plan-format",
  "apply.plan-hash",
  "apply.plan-stale",
  "apply.busy",
  "apply.api-role",
  "apply.server-unsupported",
  "apply.role-mismatch",
  "apply.chain",
  "apply.target-changed",
  "apply.verify-failed",
  "apply.step-failed",
  "apply.lock-timeout",
  "apply.lock-privilege",
  "apply.lock-footprint-exceeded",
  "apply.connection-lost",
  "apply.type-narrowing",
  "apply.type-guard-failed",
  "apply.promotion-rows",
  "apply.promotion-check-failed",
  "apply.preservation-failed",
  "apply.preservation-measure-failed",
  "apply.function-check-failed",
  "apply.function-check-blind",
  "apply.deferred-constraint-failed",
  "apply.default-privileges",
  "apply.function-reissue-failed",
  "apply.function-reissue-skipped",
  "apply.constraint-invalid",
  "apply.rehearsal-proof-failed",
  "apply.rehearsal-required",
  "apply.rehearsal-stale",
  "apply.rehearsal-copy-empty",
  "apply.rehearsal-fewer-rows",
  "apply.rehearsal-timeout-unbounded",
  "apply.copy-docker-unavailable",
  "apply.copy-docker-remote",
  "apply.copy-image-unavailable",
  "apply.copy-server-failed",
  "apply.copy-address-invalid",
  "apply.copy-address-parameter",
  "apply.copy-target-unreachable",
  "apply.copy-pooler",
  "apply.copy-target-unsupported",
  "apply.copy-foreign-options",
  "apply.copy-snapshot-failed",
  "apply.copy-key-omitted",
  "apply.copy-view-not-refreshed",
  "apply.copy-is-target",
  "apply.copy-server-differs",
  "apply.copy-database-differs",
  "apply.copy-extension-missing",
  "apply.copy-extension-differs",
  "apply.copy-schema-usage",
  "apply.copy-role",
  "apply.copy-role-attributes",
  "apply.copy-stale",
  "apply.copy-owners",
  "apply.copy-lock-limits",
  "apply.temp-name-taken",
  "apply.plpgsql-check-unavailable",
  "apply.extension-unavailable",
  "apply.replication-role",
  "apply.data-step-failed",
  "apply.data-step-narrowing",
  "apply.data-write-mismatch",
  "apply.not-null-violation",
  "apply.folder-violation",
  "apply.register-period-untruncated",
  "apply.register-key-duplicates",
  "apply.backfill-rows-changed",
  "apply.backfill-triggers-changed",
  "plan.unparsable-step",
  "plan.clone-mismatch",
  "plan.proof-not-empty",
  "plan.fingerprint-disagrees",
  "plan.schema-only-proof",
  "plan.owner-mismatch",
  "plan.database-locale",
  "plan.platform-role-missing",
  "plan.platform-role-shape",
  "plan.role-missing",
  "plan.policy-function-reachable",
  "plan.owner-not-bypassrls",
  "plan.owner-provider-login",
  "plan.foreign-function-executable",
  "plan.identity-table-missing",
  "plan.identity-trigger-locked",
  "plan.storage-added",
  "plan.storage-removed",
  "plan.type-guard-unsupported",
  "plan.type-change-dependent",
  "plan.promotion-record-missing",
  "plan.promotion-record-invalid",
  "plan.promotion-base",
  "plan.promotion-drift",
  "plan.promotion-record-mismatch",
  "plan.promotion-record-stale",
  "plan.promotion-needs-marker",
  "plan.promotion-multiple",
  "plan.promotion-unsupported",
  "plan.promotion-applied",
  "plan.promotion-not-applicable",
  "plan.rename-not-realized",
  "plan.removal-unclassified",
  "plan.platform-replacement-missing",
  "plan.property-not-reproduced",
  "plan.update-of-narrowed",
  "plan.foreign-exclusive-lock",
  "plan.plpgsql-check-unavailable",
  "plan.temp-name-taken",
  "plan.data-step-volatile",
  "plan.data-step-function-changed",
  "plan.temp-privilege",
  "plan.replication-role",
  "plan.preservation-type",
  "plan.provider-trigger-taken",
  "plan.provider-trigger-undeclared",
  "plan.trigger-function-unseedable",
  "plan.row-version-first",
  "plan.not-null-violation",
  "plan.folder-values",
  "plan.folder-item-empty",
  "plan.folder-item-parent",
  "plan.folder-lines",
  "plan.register-period-untruncated",
  "plan.register-key-duplicates",
  "plan.register-count-failed",
  "plan.backfill-order",
  "plan.backfill-unique",
  "plan.backfill-check",
  "plan.backfill-carrier-source",
  "plan.backfill-rights-guard",
  "plan.backfill-count-failed",
  "plan.rights-source-access",
  "plan.rights-source-unknown-keys",
  "plan.rights-orphans",
  "plan.rights-catalog-entry",
  "plan.kind-label-reused",
  "plan.deferred-exposed",
  "plan.deferred-read",
  "database.failed",
  "data.scope-unspecified",
  "roles.create-role-denied",
  "roles.admin-option-missing",
  "roles.membership-grant-denied",
  "roles.superuser-required",
  "roles.unsafe-schema",
  "roles.unsafe-template",
  "roles.database-owner",
  "roles.database-locale",
  "roles.sort-language-unavailable",
  "roles.shared-cluster",
  "roles.extension-unavailable",
  "roles.dev-password-missing",
  "roles.dev-passwords-remote",
  "maintenance.model-mismatch",
  "maintenance.unknown-role",
  "maintenance.role-level",
  "maintenance.role-ambiguous",
  "maintenance.unknown-scope-kind",
  "maintenance.no-catalog",
  "maintenance.scope-missing",
  "maintenance.unknown-user",
  "maintenance.busy",
  "maintenance.not-first",
  "maintenance.holder-exists",
  "maintenance.not-effective",
  "maintenance.invalid-member",
  "maintenance.member-required",
  "maintenance.refused",
  "maintenance.outcome-unknown",
  "maintenance.not-development",
  "maintenance.member-exists",
  "maintenance.service-user",
  "introspect.unrepresentable",
  "introspect.identity-conflict",
  "introspect.project-mismatch",
  "introspect.path-collision",
  "introspect.definer-check-unknown",
  "introspect.execute-narrowed",
  "introspect.definer-platform-form-candidate",
  "introspect.definer-foreign-grant",
  "introspect.definer-callers-drift",
  "introspect.definer-acl-changed",
  "introspect.simetra-managed",
] as const

export type CompilerRule = (typeof COMPILER_RULES)[number]

export type RuleCode = SchemaRule | CompilerRule

export type DiagnosticParams = Record<string, string | number>

/** Причина, з якої вираз `fill` не стає кроком даних (спека промоції §4). */
export type FillProblem =
  | "noKey"
  | "syntax"
  | "subquery"
  | "aggregate"
  | "foreignTable"
  | "multipleTargets"
  | "multipleStatements"
  | "setReturning"
  | "volatile"
  | "unknownFunction"
  | "unqualifiedFunction"
  | "castToTime"
  | "specialTimeLiteral"
  | "nondeterministicWindow"
  | "unknownColumn"

/** Позиція LSP: 0-базні рядок і колонка в кодових одиницях UTF-16. */
export interface Position {
  line: number
  character: number
}

export interface Range {
  start: Position
  end: Position
}

/**
 * Підмножина форми діагностики LSP (спека П2 §8.4): редактор, агент і CI
 * вказують на одне місце файлу за JSON Pointer, а текст береться з каталогу
 * за кодом правила, щоб споживачі розпізнавали порушення за кодом.
 */
export interface Diagnostic {
  code: RuleCode
  severity: Severity
  /** Шлях відносно кореня `metadata/`, розділювач `/`. */
  file: string
  /** JSON Pointer (RFC 6901); `""` — весь файл. */
  pointer: string
  message: string
  hint?: string
  params?: DiagnosticParams
  /** Заповнює `locate` для файлів, що є в мапі; відображення pointer → рядок і колонка. */
  range?: Range
}

/**
 * Правила-попередження: прогін лишається успішним. Зарезервоване слово в
 * `physicalName` не ламає SQL, бо рендер квотує імена, а прийняте ім'я
 * лишається як є (спека П2 §3). Зайвий `crossScope` теж не ламає FK — він
 * лише вводить в оману читача. Маркер з відступом не відкриває блок, тож
 * запит мовчки не потрапив би в рухи — але файл від цього не ламається.
 * Запит рухів без ORDER BY дає рухи в недетермінованому порядку, але лишається
 * чинним. Ім'я, яке `fix` не призначив через ліміт довжини, — пояснення до
 * помилки `identity.physical-name-missing`, а не друга помилка. Мітка
 * прийнятої таблиці, що втратила uuid-ключ, — зарезервоване значення: вона
 * могла лягти в збережені поліморфні пари й права, тож лишається, а ціллю
 * поліморфних посилань таблицю не робить. Зміна контракту функції після
 * промоції (`*`, ціле значення рядка, сигнатура) переписана коректно, але
 * змінює форму результату для викликачів — це рішення скіла конверсії, а не
 * помилка переписування. Динамічний SQL поза кандидатами промоції статично
 * не видно: попередження називає межу, а не порушення. Платформа лише читає
 * прийняте джерело членства чи призначень (`rights.adopted-source-writes`):
 * шляхи запису в нього — справа застосунку, тож це попередження про межу
 * відповідальності, а не відмова (`docs/architecture/rights-administration.md`
 * «Прийняті джерела: що запобіжник не бачить»). Зміна ролі чи claims в
 * одиниці боргу (`debtPredicate`: модуль прийнятого об'єкта `CustomTable`,
 * `PgEnum` чи спільний `sql/`-файл) може лишатися, доки одиниця — борг:
 * голова кличе лише функції-запити, у яких такого запису немає
 * (`sql.head-not-allowed`), а новий неперелічений борг — `sql.debt-grows`
 * (`docs/architecture/application-sql.md` «`search_path` і динамічний текст»);
 * у закритій оболонці, закритому модулі, обробнику й функції множини такий
 * запис — помилка `sql.command-context-write`. Власника
 * `SECURITY DEFINER`-функції чи подання статично не видно, а подання може
 * само фільтрувати рядки функціями прав, тож читання таблиці під RLS повз
 * права викликача — попередження (платформна спека §6.7). Творець кореня без
 * `fullAccess` і без адміністрування прав рівня (`rights.root-creator-no-admin`)
 * може бути задумом застосунку — ролі в тенанті тоді призначає оператор, — тож
 * це попередження, а не відмова (`docs/architecture/rights-administration.md`
 * «Модель виду: творець чи оператор»). Так само творець кореня, чий корінь не
 * створює команда (`rights.root-creator-unreachable`: корінь — «Користувачі»),
 * — валідна модель без створення тенанта. Сума лінивих полів понад бюджет
 * картки (`attribute.lazy-over-budget`) — межа, а не порушення: реальні
 * значення зазвичай далекі від `maxBytes`, а картку понад бюджет сервер
 * відхиляє явною відмовою, не обрізаючи (`docs/architecture/data-read.md`
 * «Конверт і обробник»). Роль з `update` довідника членства лише через
 * вимір-функцію (`rights.invitation-issuer-dimension`) — теж валідна модель:
 * видавати запрошення може інша роль, а відмову `issuer` дає прийняття (спека
 * запрошень §8).
 */
const WARNING_RULES: ReadonlySet<RuleCode> = new Set<RuleCode>([
  "apply.copy-key-omitted",
  "apply.copy-view-not-refreshed",
  "interface.not-shown-yet",
  "sql.head-settings",
  "physical.reserved-word",
  "scope.cross-scope-redundant",
  "scope.custom-table-cross-tenant",
  "customTable.reference-unreadable",
  "file.movements-marker-indented",
  "posting.query-order-missing",
  "operation.physical-name-too-long",
  "identity.kind-label-retained",
  "rewrite.contract-change",
  "rewrite.dynamic-sql-unscoped",
  "rights.adopted-source-writes",
  "rights.scope-kind-unread",
  "project.self-sign-up",
  "rights.invitations-unused",
  "rights.invitation-issuer-dimension",
  "project.self-sign-up-stale",
  "rights.root-creator-no-admin",
  "rights.root-creator-unreachable",
  "sql.debt-session-write",
  "sql.definer-reads-rls",
  "sql.declaration-platform-form-widens",
  "sql.declaration-execute-widened",
  "promote.cascade-to-restrict",
  "attribute.lazy-over-budget",
  "engine.shadow-drop-failed",
  "introspect.definer-check-unknown",
  "introspect.execute-narrowed",
  "introspect.definer-platform-form-candidate",
])

/**
 * Клас ремонту (спека декларацій функцій §5.1): помилки, з якими тека щойно
 * після зворотної генерації законна, бо їх лагодить наступна мутація
 * (`create`, `add`, `declare-function`). Режим `repair` компілятора повертає з
 * ними модель, а мутація приймає таку теку, доки не додає помилки класу.
 * Кожен код класу несе `params.schema` і `params.name` — ключ помилки.
 *
 * Модель режиму `repair` рендериться в DDL (`folderReference`), тож код, що
 * означає «текст не придатний для DDL», у класі не стоїть.
 */
export const REPAIR_CLASS: ReadonlySet<RuleCode> = new Set<RuleCode>([
  "sql.definer-caller-unchecked",
  "sql.policy-helper-correlated",
  "sql.closed-function-call",
  "sql.scope-set-direct-call",
  "sql.dimension-values-direct-call",
  "sql.declaration-check-missing",
  "sql.declaration-check-not-applied",
  "sql.declaration-platform-form",
  "sql.default-privileges-execute",
  "sql.function-body-session-builtin",
  "customTable.index-derived-column",
  "customTable.rls-off-reachable",
])

/**
 * Ключ помилки класу ремонту (спека декларацій §5.1): кортеж, а не зклеєний `код|схема.ім'я` —
 * ідентифікатори в лапках можуть містити крапку, і `"a.b".c` та `a."b.c"` —
 * різні функції. JSON-pointer у ключ не входить: мутація зсуває записи.
 */
export interface RepairKey {
  code: RuleCode
  schema: string
  name: string
}

/** Помилка, яку режим `repair` пропускає повз гейт стадій. */
export function isRepairError(d: Diagnostic): boolean {
  return d.severity === "error" && REPAIR_CLASS.has(d.code)
}

const repairKey = (d: Diagnostic): RepairKey => ({
  code: d.code,
  schema: String(d.params?.schema ?? ""),
  name: String(d.params?.name ?? ""),
})

/** Ключі помилок класу ремонту серед діагностик. */
export function repairKeys(diagnostics: readonly Diagnostic[]): RepairKey[] {
  return diagnostics.filter(isRepairError).map(repairKey)
}

/**
 * Помилки класу ремонту результату, ключа яких не було на вході: мутація, що
 * їх додає, відмовляє (§5.1). Порівняння — множин ключів поелементно, а не
 * кількостей: прибрана одна помилка не покриває доданої іншої.
 */
export function newRepairErrors(
  accepted: readonly RepairKey[],
  diagnostics: readonly Diagnostic[]
): Diagnostic[] {
  return diagnostics.filter((d) => {
    if (!isRepairError(d)) return false
    const key = repairKey(d)
    return !accepted.some(
      (a) =>
        a.code === key.code && a.schema === key.schema && a.name === key.name
    )
  })
}

/** Діагностика з каталогу повідомлень; серйозність — властивість правила. */
export function diagnostic(
  code: RuleCode,
  file: string,
  pointer: string,
  params: DiagnosticParams = {}
): Diagnostic {
  return {
    code,
    severity: WARNING_RULES.has(code) ? "warning" : "error",
    file,
    pointer,
    ...renderMessage({ code, params }),
    ...(Object.keys(params).length > 0 ? { params } : {}),
  }
}

/** RFC 6901: `~` і `/` у сегменті екрануються, щоб pointer лишався однозначним. */
export function toPointer(path: readonly PropertyKey[]): string {
  return path
    .map(
      (segment) =>
        `/${String(segment).replace(/~/g, "~0").replace(/\//g, "~1")}`
    )
    .join("")
}

/** Значення за JSON Pointer; `""` — сам корінь. */
export function valueAt(data: unknown, pointer: string): unknown {
  let current = data
  for (const segment of pointer.split("/").slice(1)) {
    if (typeof current !== "object" || current === null) return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

/** Порівняння за кодовими одиницями, а не за локаллю: порядок не залежить від середовища. */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Стабільний порядок (файл, pointer, код): той самий вхід дає той самий
 * список, хоч би в якому порядку стадії їх знайшли.
 */
export function sortDiagnostics(
  diagnostics: readonly Diagnostic[]
): Diagnostic[] {
  return [...diagnostics].sort(
    (a, b) =>
      compareStrings(a.file, b.file) ||
      compareStrings(a.pointer, b.pointer) ||
      compareStrings(a.code, b.code)
  )
}
