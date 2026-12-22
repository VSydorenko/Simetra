// Єдиний модуль шаблону, що запускає процеси (`template.child-process` у
// `eslint.config.js`): один вигляд збою для кожного скрипта — команда, причина
// й хвости виводу. `spawn`, а не `spawnSync`: той із типовим `maxBuffer` обривав
// довгий вивід.
import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { simetraBin } from "./simetra-bin.mjs"

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

// Хвости stdout і stderr у повідомленні: достатньо для причини, не заливають
// термінал. CLI designer пише діагностику `ok:false` у stdout, тож лише stderr
// губив би причину.
const OUTPUT_TAIL = 2000

/**
 * Запускає процес від кореня застосунку. `label` називає команду в
 * повідомленні; повних аргументів там немає, бо серед них може бути секрет.
 *
 * `output`:
 * - `"capture"` — повертає весь stdout; збій — виняток із причиною й хвостами;
 * - `"inherit"` — вивід іде прямо в цей процес, повертається код виходу: для
 *   команд, чий вивід потрібен людині чи cron і при успіху, і при відмові.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{ label: string, output?: "capture" | "inherit", input?: string, env?: NodeJS.ProcessEnv }} options
 * @returns {Promise<any>} stdout (`capture`) або код виходу (`inherit`)
 */
export function runProcess(
  command,
  args,
  { label, output = "capture", input, env = process.env }
) {
  const failure = (cause) =>
    new Error(
      `${label} failed: ${cause}. ` +
        "Rule: every process the template scripts start must exit 0. " +
        "Fix: read the cause above, correct it and rerun the script. " +
        "(template.process-failed)"
    )
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      env,
      stdio: [
        input === undefined ? "ignore" : "pipe",
        ...(output === "inherit" ? ["inherit", "inherit"] : ["pipe", "pipe"]),
      ],
    })
    const out = []
    const err = []
    child.stdout?.on("data", (chunk) => out.push(chunk))
    child.stderr?.on("data", (chunk) => err.push(chunk))
    // Процес міг завершитися, не дочитавши вхід: причину дає його код виходу
    child.stdin?.on("error", () => {})
    child.stdin?.end(input)
    child.on("error", (error) => {
      reject(failure(`cannot start the process (${error.message})`))
    })
    child.on("close", (code, signal) => {
      if (output === "inherit") {
        resolvePromise(code ?? 1)
        return
      }
      if (code === 0) {
        resolvePromise(Buffer.concat(out).toString("utf8"))
        return
      }
      const tail = (chunks) =>
        Buffer.concat(chunks).toString("utf8").slice(-OUTPUT_TAIL)
      const how = signal === null ? `exit code ${code}` : `signal ${signal}`
      reject(
        failure(
          `${how}\nstdout tail:\n${tail(out)}\nstderr tail:\n${tail(err)}`
        )
      )
    })
  })
}

/**
 * Запускає виконуваний файл Node як команду `simetra`. DSN іде в змінній
 * `SIMETRA_DATABASE_URL` (argv видно в `ps`); без `databaseUrl` оточення не
 * змінюється. `output` і `env` — як у `runProcess`.
 *
 * @param {string} entry
 * @param {string[]} args
 * @param {string} [databaseUrl]
 * @param {{ output?: "capture" | "inherit", env?: NodeJS.ProcessEnv }} [options]
 */
export function runNodeEntry(
  entry,
  args,
  databaseUrl,
  { output, env = process.env } = {}
) {
  return runProcess(process.execPath, [entry, ...args], {
    label: `simetra ${args[0]}`,
    output,
    env:
      databaseUrl === undefined
        ? env
        : { ...env, SIMETRA_DATABASE_URL: databaseUrl },
  })
}

/**
 * Запускає `simetra <args>`; параметри — як у `runNodeEntry`.
 *
 * @param {string[]} args
 * @param {string} [databaseUrl]
 * @param {{ output?: "capture" | "inherit", env?: NodeJS.ProcessEnv }} [options]
 */
export function runSimetra(args, databaseUrl, options) {
  return runNodeEntry(simetraBin(), args, databaseUrl, options)
}
