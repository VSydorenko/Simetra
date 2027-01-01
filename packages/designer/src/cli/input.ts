import { METADATA_KINDS } from "simetra/model"
import { DEFAULT_DIR, trimSlash } from "../io/default-dir"
import { UsageError } from "../io/usage-error"
import type { Tool } from "../tools/catalog"

/** Аргументи командного рядка після citty: `_` — усі позиційні. */
export interface CliArgs {
  _: string[]
  input?: string
  out?: string
  format?: string
  "dry-run"?: boolean
  yes?: boolean
  all?: boolean
  staged?: boolean
  base?: string
  schemas?: string
  tables?: string
  "project-name"?: string
  "attribute-case"?: string
  "database-url-env"?: string
  "plan-hash"?: string
  allow?: string
  rehearse?: boolean
  "copy-url-env"?: string
  "dev-passwords"?: boolean
  "lock-timeout-ms"?: string
  "statement-timeout-ms"?: string
  "data-url-env"?: string
  as?: string
  agent?: string
  "allow-rights-write"?: boolean
  "full-database-errors"?: boolean
}

/**
 * Читальні інструменти й `fix` мають зручні позиційні форми — це лише вигляд
 * над тим самим входом каталогу. Усі інші беруть вхід каталогу як JSON.
 */
const ERGONOMIC = new Set<string>([
  "compile",
  "explain",
  "fix",
  "introspect",
  "diff",
  "plan",
  "apply",
  "roles",
])

/** `a,b` → `["a", "b"]`; порожні елементи — помилка написання, не фільтр. */
function list(flag: string, value: string): string[] {
  const items = value.split(",").map((s) => s.trim())
  if (items.some((s) => s === "")) {
    throw new UsageError(
      `--${flag} expects a comma-separated list, got "${value}".`
    )
  }
  return items
}

/**
 * `--allow` ділить за комою й лапок не читає (відоме обмеження): ім'я з комою
 * розпалося б на шматки. Розрізане ім'я видно з непарної кількості `"` —
 * лапка всередині імені подвоєна, тож ціле має парну.
 */
function allowItems(value: string): string[] {
  const items = list("allow", value)
  const cut = items.find((item) => item.split('"').length % 2 === 0)
  if (cut !== undefined)
    throw new UsageError(
      `--allow cannot take a name with a comma: ${cut} is only a part of a quoted name. Rule: --allow splits its value on commas and does not read quotes. Fix: pass allow as a list through MCP, one element per plan item (the apply tool of \`simetra mcp\`). Nothing changed.`
    )
  return items
}

export function takesJsonInput(tool: Tool): boolean {
  return !ERGONOMIC.has(tool.name)
}

/**
 * Переводить argv у вхід каталогу й список тек. Тут лише форма введення:
 * перевірку входу робить схема каталогу в `invoke`.
 */
export async function cliInput(
  tool: Tool,
  args: Pick<
    CliArgs,
    | "_"
    | "input"
    | "schemas"
    | "tables"
    | "project-name"
    | "attribute-case"
    | "plan-hash"
    | "allow"
    | "rehearse"
    | "copy-url-env"
    | "dev-passwords"
    | "lock-timeout-ms"
    | "statement-timeout-ms"
  >,
  stdin: () => Promise<string>
): Promise<{ input: unknown; dirs: string[] }> {
  const positional = args._
  if (tool.name === "compile") {
    const dirs = positional.length > 0 ? positional : [DEFAULT_DIR]
    return { input: {}, dirs: dirs.map(trimSlash) }
  }
  if (tool.name === "explain") {
    const target = positional[0] ?? ""
    const dot = target.indexOf(".")
    if (dot <= 0 || dot === target.length - 1) {
      throw new UsageError(
        `Invalid target "${target}". Expected <Kind>.<Name>, e.g. Document.ServiceAccrual (kinds: ${METADATA_KINDS.join(", ")}), or <schema>.<function>, e.g. public.post_order.`
      )
    }
    const head = target.slice(0, dot)
    const tail = target.slice(dot + 1)
    // Схема з назвою виду чи з крапкою цією формою недосяжна: лише JSON-вхід.
    // Форма вирішує: перший сегмент — вид метаданих (PascalCase), інакше це
    // схема функції (назви схем — snake_case, з видами не перетинаються).
    const isKind = (METADATA_KINDS as readonly string[]).includes(head)
    return {
      input: isKind
        ? { kind: head, name: tail }
        : { function: { schema: head, name: tail } },
      dirs: [trimSlash(positional[1] ?? DEFAULT_DIR)],
    }
  }
  if (tool.name === "fix") {
    return { input: {}, dirs: [trimSlash(positional[0] ?? DEFAULT_DIR)] }
  }
  if (tool.name === "introspect") {
    const name = args["project-name"]
    const attributeCase = args["attribute-case"]
    const project = {
      ...(name === undefined ? {} : { name }),
      ...(attributeCase === undefined ? {} : { attributeCase }),
    }
    return {
      input: {
        ...(args.schemas === undefined
          ? {}
          : { schemas: list("schemas", args.schemas) }),
        ...(Object.keys(project).length === 0 ? {} : { project }),
      },
      dirs: [trimSlash(positional[0] ?? DEFAULT_DIR)],
    }
  }
  if (tool.name === "diff") {
    return {
      input:
        args.tables === undefined
          ? {}
          : { tables: list("tables", args.tables) },
      dirs: [trimSlash(positional[0] ?? DEFAULT_DIR)],
    }
  }
  if (tool.name === "plan") {
    return { input: {}, dirs: [trimSlash(positional[0] ?? DEFAULT_DIR)] }
  }
  if (tool.name === "roles") {
    return {
      input: args["dev-passwords"] === true ? { devPasswords: true } : {},
      dirs: [trimSlash(positional[0] ?? DEFAULT_DIR)],
    }
  }
  if (tool.name === "apply") {
    const plan = positional[0]
    if (plan === undefined)
      throw new UsageError(
        "apply needs the plan file: simetra apply <plans/….plan.json> [dir] --plan-hash <hex> --yes."
      )
    const lockTimeout = args["lock-timeout-ms"]
    const statementTimeout = args["statement-timeout-ms"]
    // Перевірку значень (hex, id кроків, додатні цілі) робить схема каталогу
    return {
      input: {
        plan,
        ...(args["plan-hash"] === undefined
          ? {}
          : { planHash: args["plan-hash"] }),
        ...(args.allow === undefined ? {} : { allow: allowItems(args.allow) }),
        ...(args.rehearse === true ? { rehearse: true } : {}),
        ...(args["copy-url-env"] === undefined
          ? {}
          : { copyUrlEnv: args["copy-url-env"] }),
        ...(lockTimeout === undefined
          ? {}
          : { lockTimeoutMs: Number(lockTimeout) }),
        ...(statementTimeout === undefined
          ? {}
          : { statementTimeoutMs: Number(statementTimeout) }),
      },
      dirs: [trimSlash(positional[1] ?? DEFAULT_DIR)],
    }
  }
  const fromFlag = args.input !== undefined
  const raw = fromFlag ? args.input : positional[0]
  if (raw === undefined) {
    throw new UsageError(
      `${tool.name} needs its input as JSON: <json|-> [dir] or --input <json> [dir].`
    )
  }
  const text = raw === "-" ? await stdin() : raw
  let input: unknown
  try {
    input = JSON.parse(text)
  } catch (error) {
    throw new UsageError(
      `Input is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  const rest = fromFlag ? positional : positional.slice(1)
  return { input, dirs: [trimSlash(rest[0] ?? DEFAULT_DIR)] }
}
