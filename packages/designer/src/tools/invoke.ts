import { dirname, resolve, sep } from "node:path"
import type { FileChange } from "simetra/compiler"
import type { z } from "zod"
import { DataGuardRefusal } from "../io/data-guard-refusal"
import { writeChanges } from "../io/metadata-dir"
import { UsageError } from "../io/usage-error"
import { queueFor } from "./queue"
import {
  DEFAULT_DATABASE_URL_ENV,
  dataWriteHint,
  databaseWriteHint,
  noDataHint,
  noDatabaseHint,
  readOnlyHint,
  rightsWriteHint,
} from "./hints"
import {
  PLANS_DIR,
  type DataAccess,
  type DatabaseAccess,
  type FilesAccess,
  type InvokeOptions,
  type RefusalReason,
  type Tool,
  type ToolResult,
} from "./types"

/**
 * Вичерпні switch по всіх осях: нове значення осі не компілюється, доки не
 * вирішено його дозвіл. `--read-only` вимикає будь-який запис; запис у базу
 * й запис даних ще й потребують рішення людини при запуску
 * (`allowDatabaseWrite`, `allowDataWrite`), а власне тертя (підтвердження з
 * показаним планом) — ознака `destructive`.
 */
export function permits(
  tool: Tool,
  o: {
    readOnly: boolean
    allowDatabaseWrite: boolean
    allowDataWrite?: boolean
  }
): boolean {
  const files: FilesAccess = tool.files
  const database: DatabaseAccess = tool.database
  const data: DataAccess = tool.data
  let filesOk: boolean
  switch (files) {
    case "read":
      filesOk = true
      break
    // Артефакт у `plans/` — теж запис на диск: `--read-only` вимикає будь-який
    case "artifact":
    case "write":
      filesOk = !o.readOnly
      break
  }
  let databaseOk: boolean
  switch (database) {
    case "none":
    case "read":
      // Читання бази без дозволу: захисти — read-only сесія цілі й рядок
      // підключення лише із середовища запуску.
      databaseOk = true
      break
    case "write":
      databaseOk = !o.readOnly && o.allowDatabaseWrite
      break
  }
  let dataOk: boolean
  switch (data) {
    case "none":
    case "read":
      // Читання даних без дозволу: права — права користувача `--as`, а
      // запобіжники бази розробника діють на кожен виклик
      // (`docs/architecture/designer.md` «Правила безпеки»).
      dataOk = true
      break
    case "write":
      dataOk = !o.readOnly && o.allowDataWrite === true
      break
  }
  return filesOk && databaseOk && dataOk
}

/**
 * Артефакт пишеться лише в `plans/` кореня проєкту (спека designer §3.2);
 * будь-який інший шлях — помилка інструмента, і перевіряється вона до
 * першого запису.
 */
function checkArtifacts(root: string, artifacts: readonly FileChange[]): void {
  const plans = resolve(root, PLANS_DIR) + sep
  for (const a of artifacts) {
    // Артефакти лише додають файли: видалення через них зняло б плани з диска
    if (a.content === null)
      throw new UsageError(`An artifact must never delete a file: ${a.path}`)
    if (!resolve(root, a.path).startsWith(plans))
      throw new UsageError(
        `An artifact must be written under ${PLANS_DIR}/ next to the metadata directory: ${a.path}`
      )
  }
}

function refused<D>(
  reason: RefusalReason,
  message: string,
  detail?: string
): ToolResult<D> {
  return {
    ok: false,
    written: false,
    changes: [],
    diagnostics: [],
    refusal: { reason, message, ...(detail === undefined ? {} : { detail }) },
  }
}

/**
 * Єдине місце рішень про розбір входу, дозволи, підтвердження й запис:
 * адаптери (CLI, MCP) лише переказують результат. Порядок має значення —
 * відмова на кожному кроці гарантує, що далі диск не чіпають.
 */
export async function invoke<D>(
  tool: Tool<z.ZodType, D>,
  input: unknown,
  o: InvokeOptions
): Promise<ToolResult<D>> {
  // Перша перевірка: відмова каналу не залежить від входу, а розбір входу
  // інструмента, якого на каналі немає, не повинен нічого про нього розкривати
  if (tool.cliOnly && o.channel !== "cli")
    return refused(
      "cli-only",
      `${tool.name} is available only from the command line. Nothing changed.`
    )
  const parsed = tool.input.safeParse(input)
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((i) =>
        i.path.length === 0 ? i.message : `${i.path.join(".")}: ${i.message}`
      )
      .join("; ")
    return refused("invalid-input", message)
  }
  // Перегляд є лише в інструмента, що змінює теку метаданих. Канали `dryRun`
  // іншим не дають, але `invoke` на них не покладається: проігнорований
  // прапорець разом із `confirm` застосував би план, хоча просили подивитися
  if (o.dryRun && tool.files !== "write")
    return refused(
      "dry-run-unsupported",
      tool.name === "apply"
        ? "apply has no dry run: it writes the database, not files. To run the plan and roll it back, rehearse it. Nothing changed."
        : `${tool.name} has no dry run: only tools that change the metadata directory preview their changes. Nothing changed.`
    )
  if (!permits(tool, o)) {
    // Коли заважає лише один прапорець запису, підказка називає саме його:
    // `--read-only` вимикає будь-який запис завжди, і тоді радити прапорець
    // марно. Інструмента з обома осями запису немає, тож прапорець один
    if (permits(tool, { ...o, allowDatabaseWrite: true }))
      return refused(
        "database-write-disabled",
        databaseWriteHint(o.launchArgs, { tools: tool.name })
      )
    if (permits(tool, { ...o, allowDataWrite: true }))
      return refused(
        "data-write-disabled",
        dataWriteHint(o.launchArgs, { tools: tool.name })
      )
    return refused("read-only", readOnlyHint(o.launchArgs))
  }
  if (tool.database !== "none" && o.database === undefined)
    return refused(
      "no-database",
      noDatabaseHint(o.databaseEnv ?? DEFAULT_DATABASE_URL_ENV, o.channel)
    )
  if (tool.data !== "none" && o.data === undefined)
    return refused("no-data", noDataHint(o.dataEnv, o.channel))
  // Dry-run нічого не пише, тож підтвердження там нічого не захищає, а агентові
  // перегляд потрібен саме до `confirm`. Сюди `dryRun` доходить лише в
  // інструмента запису файлів (відмова вище)
  if (tool.destructive && !o.dryRun && !o.confirmed) {
    return refused(
      "unconfirmed",
      `${tool.name} is destructive and needs confirmation. Nothing changed.`
    )
  }
  // Корінь — від абсолютного шляху: для `dir = "."` наївний `dirname` дав
  // би саму теку метаданих, і `plans/` опинився б у ній
  const root = dirname(resolve(o.dir))
  return queueFor(o.dir)(async () => {
    // Клієнт уже не чекає, а черга виконала б і справжній `apply`. Розпочатого
    // виклику перевірка не чіпає
    if (o.signal?.aborted === true)
      return refused<D>(
        "cancelled",
        `${tool.name} was cancelled while it waited for an earlier call on the same directory. A cancelled call that has not started never runs. Nothing changed. Call ${tool.name} again if you still need it.`
      )
    try {
      // Інструмент без осі бази ресурсу не бачить, тож і не відкриє пулу;
      // так само з даними. Прапорець прав — лише тому, хто пише дані.
      const outcome = await tool.run(
        {
          dir: o.dir,
          root,
          ...(tool.database === "none" ? {} : { database: o.database }),
          ...(tool.database === "none" || o.env === undefined
            ? {}
            : { env: o.env }),
          ...(tool.data === "none"
            ? {}
            : {
                data: o.data,
                fullDatabaseErrors: o.fullDatabaseErrors === true,
              }),
          ...(tool.data === "write"
            ? { allowRightsWrite: o.allowRightsWrite === true }
            : {}),
          ...(o.baseline === undefined ? {} : { baseline: o.baseline }),
          ...(o.signal === undefined ? {} : { signal: o.signal }),
        },
        parsed.data
      )
      // Відмову прав вирішує `run` (їй потрібна модель), а текст — тут: лише
      // `invoke` знає argv запуску й канал. Інструмент даних нічого не пише
      if (outcome.refusalReason === "rights-write-disabled")
        return refused<D>(
          "rights-write-disabled",
          rightsWriteHint(o.launchArgs, o.channel)
        )
      const artifacts = outcome.artifacts ?? []
      checkArtifacts(root, artifacts)
      // Вичерпно по осі файлів: зміни теки — лише `write` поза переглядом;
      // артефакти — `write` поза переглядом і `artifact` завжди (перегляду
      // в нього немає)
      let write = false
      let writeArtifacts = false
      let wouldWrite = false
      const files: FilesAccess = tool.files
      switch (files) {
        case "read":
          break
        case "artifact":
          // Зміни теки в інструмента осі `artifact` виключає тип `RunOutcome`
          writeArtifacts = outcome.ok && artifacts.length > 0
          break
        case "write": {
          // Режим `repair` (спека декларацій функцій §5.1): прийнятий
          // результат з помилками лише класу ремонту пишеться при `ok: false`.
          const accepted = outcome.ok || outcome.written === true
          write = accepted && !o.dryRun && outcome.changes.length > 0
          writeArtifacts = accepted && !o.dryRun && artifacts.length > 0
          // Без цього сигналу перегляд прийнятого результату з `ok: false`
          // не відрізнити від відхиленого: обидва `written: false`
          wouldWrite =
            accepted &&
            o.dryRun &&
            (outcome.changes.length > 0 || artifacts.length > 0)
          break
        }
      }
      // Артефакти — до змін теки: записаний запис промоції без змін теки
      // інертний (план відмовить, повторний `promote` перезапише його), а
      // зміни теки без запису не відновити — `promote` вдруге не запуститься,
      // бо об'єкт уже вид (спека промоції §7.1).
      if (writeArtifacts) await writeChanges(root, artifacts)
      if (write) await writeChanges(o.dir, outcome.changes)
      return {
        ok: outcome.ok,
        written: write || writeArtifacts,
        ...(wouldWrite ? { wouldWrite: true as const } : {}),
        changes: outcome.changes.map((c) => ({
          path: c.path,
          deleted: c.content === null,
        })),
        diagnostics: outcome.diagnostics,
        ...(outcome.data === undefined ? {} : { data: outcome.data }),
        ...(outcome.artifacts === undefined
          ? {}
          : { artifacts: outcome.artifacts.map((a) => a.path) }),
        ...(outcome.refusal === undefined
          ? {}
          : { refusal: { reason: "refused", message: outcome.refusal } }),
      } satisfies ToolResult<D>
    } catch (error) {
      // Відмова запобіжника — зі стабільною причиною: агент читає `detail`,
      // а не текст. Перевіряється до `UsageError`, підкласом якого вона є
      if (error instanceof DataGuardRefusal)
        return refused("data-guard", error.message, error.detail)
      // Лише помилки використання; решта — баги й летять далі.
      if (error instanceof UsageError) return refused("refused", error.message)
      throw error
    }
  })
}
