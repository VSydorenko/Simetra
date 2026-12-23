import { parseArgs, type ParseArgsConfig } from "node:util"
import type { ArgsDef, CommandDef } from "citty"

/** Рядкові прапорці, чиє значення — перелік через кому. */
const LIST_FLAGS: ReadonlySet<string> = new Set([
  "agents",
  "allow",
  "schemas",
  "tables",
])

/** citty приймає прапорець з дефісом і в camelCase. */
const camel = (name: string) =>
  name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())

/**
 * Текст відмови, коли рядковий прапорець названо двічі: розбір бере останнє
 * значення, тож перше зникло б мовчки. Значень текст не повторює — серед них
 * може бути рядок підключення.
 */
export function repeatedFlag(
  rawArgs: readonly string[],
  args: ArgsDef
): string | undefined {
  const options: NonNullable<ParseArgsConfig["options"]> = {}
  const flags = new Map<string, string>()
  for (const [name, def] of Object.entries(args)) {
    if (def.type === "positional") continue
    const type = def.type === "boolean" ? "boolean" : "string"
    for (const spelling of [name, camel(name)]) {
      options[spelling] = { type }
      if (type === "string") flags.set(spelling, name)
    }
  }
  const { tokens } = parseArgs({
    args: [...rawArgs],
    options,
    allowPositionals: true,
    strict: false,
    tokens: true,
  })
  const seen = new Set<string>()
  for (const token of tokens) {
    const name = token.kind === "option" ? flags.get(token.name) : undefined
    if (name === undefined) continue
    if (seen.has(name))
      return `cli.flag-repeated: --${name} is given more than once. A flag with a value is given once: only the last value would apply. ${
        LIST_FLAGS.has(name)
          ? `Join the values with commas: --${name}=<a>,<b>.`
          : `Keep one --${name}.`
      } Nothing changed.`
    seen.add(name)
  }
  return undefined
}

/** Команда, що до власної роботи відмовляє повтореному прапорцю (код 2). */
export function withoutRepeatedFlags(
  command: CommandDef<ArgsDef>
): CommandDef<ArgsDef> {
  return {
    ...command,
    async run(context) {
      const args =
        typeof command.args === "function" ? await command.args() : command.args
      const refusal = repeatedFlag(context.rawArgs, (await args) ?? {})
      if (refusal !== undefined) {
        process.stderr.write(`error: ${refusal}\n`)
        process.exitCode = 2
        return
      }
      return command.run?.(context)
    },
  }
}
