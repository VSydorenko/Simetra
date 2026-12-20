import {
  isUnknown,
  type Tri,
  type Unknown,
  type UnknownCause,
} from "./journal-facts"
import {
  excused,
  type ActionCell,
  type JournalException,
  type JudgeName,
  type Proof,
  type Verdict,
} from "./journal-invariants"

/*
 * Один конвеєр суду оракула журналу (Б0 #864, спека #810) для обох раннерів: судження
 * судді стає одним членом закритого union, і лише цей модуль вирішує, яким.
 * Адаптер раннера дає конвеєру сховища лічильників і звіт порушень; власного
 * рішення «що зараховує лічильник» він не має. Порядок — «не доказ» →
 * «невідомо» → вибачення ЗП → вимогливе → порушення.
 */

/** What the pipeline makes of one judgement: a closed union. */
export type Judgement =
  /** A judgement that proves nothing (`overwrite` before #813) and did not fail unexcused. */
  | { readonly kind: "no-proof" }
  /** A fact it rests on is unknown (§5.11): counted by (judge, cause), never judged, never excused. */
  | { readonly kind: "unknown"; readonly cause: UnknownCause }
  /** A failure a label of `JOURNAL_EXCEPTIONS` excuses (§5.13). */
  | { readonly kind: "excused"; readonly label: JournalException }
  /** Passed without an exception; `cell` — of the action table (§5.12). */
  | { readonly kind: "demanding"; readonly cell: ActionCell | undefined }
  /** Failed unexcused: the oracle's verdict. */
  | { readonly kind: "violation" }

const NO_PROOF: Judgement = { kind: "no-proof" }

/**
 * The one classification of a judgement. `path` runs only on a failure, so
 * a path over facts a passing judgement does not need is never read.
 */
export function classify(
  proof: Proof,
  pass: Tri,
  path?: () => JournalException | Unknown | undefined
): Judgement {
  const judgement = classifyPass(proof, pass, path)
  // «Не доказ» лише валить прогін: жоден лічильник його не бере.
  return proof === "no proof" && judgement.kind !== "violation"
    ? NO_PROOF
    : judgement
}

function classifyPass(
  proof: Proof,
  pass: Tri,
  path?: () => JournalException | Unknown | undefined
): Judgement {
  if (pass === true)
    return {
      kind: "demanding",
      cell: typeof proof === "object" ? proof.cell : undefined,
    }
  const label = pass === false ? path?.() : pass
  // «Невідомо» суддя не судить і не вибачає: лише рахує (§5.11).
  if (isUnknown(label)) return { kind: "unknown", cause: label.unknown }
  if (excused(label)) return { kind: "excused", label }
  return { kind: "violation" }
}

interface Judged {
  readonly judge: JudgeName
  readonly subjects: readonly object[]
}

/** What a counter takes: only a demanding or an unknown judgement. */
export type Counted = Judged &
  Extract<Judgement, { readonly kind: "demanding" | "unknown" }>
/** An exception that excused a judgement: its own counter, never a demanding one. */
export type Fired = Judged & Extract<Judgement, { readonly kind: "excused" }>

/** What a runner's adapter gives the pipeline. */
export interface VerdictSink {
  /** The counters of demanding and unknown judgements. */
  readonly count: (judgement: Counted) => void
  /** The counters of the exceptions fired (§5.13). */
  readonly fired: (judgement: Fired) => void
  /** An unexcused failure: `judge: why`. */
  readonly violation: (message: string) => void
}

/** The judges' `Verdict` over a runner's sink: the one pipeline. */
export const verdictOf =
  (sink: VerdictSink): Verdict =>
  (judge, subjects, proof, pass, why, path) => {
    const judgement = classify(proof, pass, path)
    switch (judgement.kind) {
      case "no-proof":
        return
      case "violation":
        sink.violation(`${judge}: ${why()}`)
        return
      case "excused":
        sink.fired({ judge, subjects, ...judgement })
        return
      default:
        sink.count({ judge, subjects, ...judgement })
    }
  }

/** The same verdict with one more subject on every judgement (a step that also owns it). */
export const withSubject =
  (verdict: Verdict, subject: object): Verdict =>
  (judge, subjects, ...rest) =>
    verdict(judge, [...subjects, subject], ...rest)

/** A demanding judgement another judge made (Ж3 of the header property), credited to the steps. */
export const credited = (
  judge: JudgeName,
  subjects: readonly object[]
): Counted => ({ judge, subjects, kind: "demanding", cell: undefined })
