import { mkdirSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import fc from "fast-check"
import { expect } from "vitest"

/*
 * Єдиний перемикач властивостей fast-check: звідки сид і скільки прогонів.
 * Без `CORE_MODEL_SEED` кожна властивість іде на своєму закріпленому сиді, тож
 * блокуючий CI дає однакову відповідь на той самий код. Пошук нових сидів —
 * окремий workflow `.github/workflows/model-search.yml`. `fc.assert` і
 * `fc.check` повз цей модуль ловить `property-run-guard.test.ts`.
 *
 * Модуль живе тут, а не в `src/data/store/__tests__`: його беруть тести різних
 * ярусів.
 */

const REPO = fileURLToPath(new URL("../../..", import.meta.url))

/** What `CORE_MODEL_SEED` asks for; a seed replays the run of an issue. */
export type SeedMode = "pinned" | "random" | { readonly seed: number }

/** Reads `CORE_MODEL_SEED`: a typo must not run the pinned seeds as a search. */
export function seedModeFromEnv(raw: string | undefined): SeedMode {
  const value = raw?.trim() ?? ""
  if (value === "") return "pinned"
  if (value === "random") return "random"
  const seed = Number(value)
  if (/^-?\d+$/.test(value) && seed !== 0 && seed === (seed | 0))
    return { seed }
  throw new Error(
    `property-run.bad-seed: CORE_MODEL_SEED is ${JSON.stringify(raw)}. ` +
      "Rule: the variable picks the seeds of every property run. " +
      "Fix: unset it for the pinned seeds, set `random` to search on new ones, " +
      "or set the seed of an issue (a non-zero 32-bit integer) to replay it."
  )
}

/**
 * Reads a count (runs, seconds): unset is `fallback`; anything but a positive integer
 * throws, because zero runs would look like a green gate.
 */
export function runsFromEnv(
  name: string,
  raw: string | undefined,
  fallback: number
): number {
  if (raw === undefined || raw.trim() === "") return fallback
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n <= 0)
    throw new Error(
      `property-run.bad-runs: ${name} must be a positive integer, got ${JSON.stringify(raw)}. ` +
        "Rule: the variable counts whole runs or seconds. " +
        `Fix: unset ${name} for the default (${fallback}) or set a whole number above zero.`
    )
  return n
}

const MODE = seedModeFromEnv(process.env.CORE_MODEL_SEED)

/**
 * The time limit of the whole file in the search (`scripts/model-search/search.sh`),
 * seconds; zero — no limit.
 */
const FILE_LIMIT_S =
  MODE === "pinned" || !process.env.CORE_MODEL_LIMIT_SECONDS
    ? 0
    : runsFromEnv(
        "CORE_MODEL_LIMIT_SECONDS",
        process.env.CORE_MODEL_LIMIT_SECONDS,
        1
      )
/** Properties of the file as its `budgetFor` names them, and the ones drawn. */
const inFile = { properties: 1, drawn: 0 }
/**
 * The share of one property, ms: the properties run one after another and stop
 * themselves before `search.sh` kills the file, so fast-check still gives the
 * counterexample it has not finished shrinking. The rest is for the start of the
 * file and its other tests.
 */
const shareMs = () =>
  Math.floor((FILE_LIMIT_S * 1000 * 0.8) / inFile.properties)

/**
 * The run looks for new counterexamples. Coverage counters are judged only on
 * the pinned seeds: another seed may miss a state without any defect.
 */
export const searching = MODE !== "pinned"

/** Parameters of `fc.assert`/`fc.check`; the guard recognises them by this type. */
export interface PropertyRun {
  readonly seed: number
  readonly numRuns: number
  readonly reporter?: <Ts>(out: fc.RunDetails<Ts>) => void
  readonly interruptAfterTimeLimit?: number
  readonly markInterruptAsFailure?: boolean
}

/** One counterexample, as `scripts/model-search/report.mts` reads it. */
export interface Finding {
  readonly property: string
  readonly file: string
  readonly test: string
  readonly seed: number
  readonly path: string
  readonly runs: number
  readonly error: string
  readonly counterexample: string
}

const messageOf = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error)
  // Vitest скорочує масив у тексті до `[ …(2) ]`: порушення лишаються лише в
  // `actual`, а без них різні знахідки мали б однакове повідомлення.
  const { actual } = error as { actual?: unknown }
  return actual === undefined
    ? error.message
    : `${error.message}\nactual: ${typeof actual === "string" ? actual : fc.stringify(actual)}`
}

/** The finding of a failed run; an interrupted run without a counterexample has none. */
export function findingOf<Ts>(
  property: string,
  out: fc.RunDetails<Ts>
): Finding | undefined {
  if (!out.failed || out.counterexamplePath === null) return undefined
  const { currentTestName = "", testPath = "" } = expect.getState()
  return {
    property,
    file: relative(REPO, testPath),
    test: currentTestName,
    seed: out.seed,
    path: out.counterexamplePath,
    runs: out.numRuns,
    error: messageOf(out.errorInstance),
    counterexample: fc.stringify(out.counterexample),
  }
}

const reporterOf =
  (property: string) =>
  <Ts>(out: fc.RunDetails<Ts>) => {
    if (!out.failed) return
    const finding = findingOf(property, out)
    const dir = process.env.CORE_MODEL_FINDINGS
    if (dir !== undefined && dir !== "") {
      mkdirSync(dir, { recursive: true })
      const name = `${property.replaceAll(/[^\w-]+/g, "-")}-${out.seed}`
      if (finding !== undefined)
        writeFileSync(
          join(dir, `${name}.json`),
          JSON.stringify(finding, null, 2)
        )
      else if (out.interrupted)
        // Обрив — не знахідка: його називає підсумок, а issue не створює ніхто.
        writeFileSync(join(dir, `${name}.interrupted`), property)
    }
    // Власний `reporter` забирає в fast-check і сам кидок.
    throw new Error(fc.defaultReportMessage(out), { cause: out.errorInstance })
  }

const drawSeed = () =>
  (crypto.getRandomValues(new Uint32Array(1))[0]! >>> 1) + 1

/**
 * The seed and the number of runs of one property. `pinned` works without
 * `CORE_MODEL_SEED`; `CORE_MODEL_RUNS` replaces the number of runs in every
 * mode. `property` names it in the log and in the issue of a finding.
 */
export function propertyRun(
  property: string,
  pinned: { readonly seed: number; readonly runs: number }
): PropertyRun {
  const seed =
    MODE === "pinned" ? pinned.seed : MODE === "random" ? drawSeed() : MODE.seed
  const numRuns = runsFromEnv(
    "CORE_MODEL_RUNS",
    process.env.CORE_MODEL_RUNS,
    pinned.runs
  )
  // Той самий сид на тому самому коміті видно з журналу CI, а перерваний
  // прогін пошуку лишає сид, з якого його повторити.
  process.stdout.write(`property ${property}: seed ${seed}, runs ${numRuns}\n`)
  if (!searching) return { seed, numRuns }
  const run = { seed, numRuns, reporter: reporterOf(property) }
  if (FILE_LIMIT_S === 0) return run
  if (++inFile.drawn > inFile.properties)
    throw new Error(
      `property-run.too-many-properties: "${property}" is property ${inFile.drawn} of a file that names ${inFile.properties}. ` +
        "Rule: the properties of a file share the time limit of the search, so their number is known. " +
        "Fix: pass the number of properties of the file as the third argument of budgetFor."
    )
  return {
    ...run,
    interruptAfterTimeLimit: Math.floor(shareMs() * 0.9),
    markInterruptAsFailure: true,
  }
}

/**
 * A run whose expectation belongs to this very seed (a self-check that must
 * find its defect, a time budget): the search never moves it.
 */
export const fixedRun = (seed: number, numRuns: number): PropertyRun => ({
  seed,
  numRuns,
})

/**
 * The seed of the randomness inside a run (`Math.random`, generated ids): in
 * the search it comes from the seed of the property, so its counterexample
 * replays by that seed alone.
 */
export const innerSeed = <T>(run: PropertyRun, pinned: T): T | number =>
  searching ? run.seed : pinned

/**
 * The time budget of a property: grows with the runs asked for. A search with a
 * time limit gives every property an equal share of it; `properties` is how many
 * of them the file has.
 */
export const budgetFor = (
  pinnedMs: number,
  pinnedRuns: number,
  properties = 1
): number => {
  inFile.properties = properties
  if (FILE_LIMIT_S > 0) return shareMs()
  const runs = runsFromEnv(
    "CORE_MODEL_RUNS",
    process.env.CORE_MODEL_RUNS,
    pinnedRuns
  )
  return Math.ceil(pinnedMs * Math.max(1, runs / pinnedRuns))
}
