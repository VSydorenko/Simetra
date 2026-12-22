---
name: tech-journal
description: "Use when code reports a failure, refusal or diagnostic (an error path, a catch, a new refusal code, anything you would `console.*`), adds a platform event, touches a transaction body, or investigates a failure by `requestId`."
---

# Technical journal — Simetra

The platform reports what happened as typed **events**, not log lines. The
contract is the spec
[technical journal](../../../docs/superpowers/specs/2026-12-18-tech-journal-design.md)
with its parts «Сервер» and «Хост», and the decisions
[ADR-0172](../../../docs/adr/0172-tech-journal-event-port-after-call.md) and
[ADR-0173](../../../docs/adr/0173-journal-safe-fields-by-default.md). The
event schema is a T0 module (part «Сервер» §5.1 of the spec names it). A block of milestone М2j that has not landed yet follows its spec
section; the code is the truth once it lands. Why the journal is shaped this
way: [research](../../../docs/research/reviews/transaction-model-and-journal-review-2026-12.md).

## 1. Rules

1. **No `console.*` and no raw log callback** in platform code, the designer
   or the template. Emit a `DiagnosticRecord` (`{ event, cause? }`) to the
   `DiagnosticSink` of your tier. The template's listed exceptions are the only
   ones. Host events take their trace fields from `contextFieldsOf`.
2. **Never call host code inside a transaction.** Inside a call of the
   runtime, an event goes into the call's buffer; the sink receives the batch
   after the call ends, outside the transaction and the command frame. A sink
   failure never changes the result of the call.
3. **The event carries no values.** Field classes (table next to the schema):
   - *secret* — tokens, cookies, `Authorization`, principal keys and their
     hashes, invitation secrets, connection strings, whole claims: nowhere;
   - *value* — database error text, `DETAIL`, `HINT`, exception text and
     stack, operation input, row values, emails and names: only in the
     operator cause, built with `causeOf(value)`; it stays in the process and
     default sinks do not serialize it;
   - *identifier* — UUIDs, codes, SQLSTATE, schema/table/column/constraint
     names, `requestId`, `callId`, counters, durations: anywhere.
   A person appears only as a UUID.
4. **Names are a closed list.** A new platform event = a row in the name table
   (required and allowed field groups) + its severity at the producer + a row
   in the field-class table + a schema test. The T0 name table holds no
   severity: the spec's event tables name it. `app.*` belongs to the application
   (`ctx.diagnose`), `host.*` to the host; their `attributes` are producer
   fields — the producer guarantees they hold identifiers only.
5. **Every consumer response carries `requestId`** — success and refusal
   alike, so its presence reveals nothing (P4 §6.10). The message itself
   follows "Messages for agents" in `AGENTS.md`.
6. **One completion event per call** (`runtime.call`, `data.request`,
   `agent.call`), refusals included; details (`runtime.database-error`,
   `runtime.hook-error`, …) link to it by `callId`. `runtime.call` is built in
   the call boundary and never changes the call's result; a new runtime method
   needs a row in `RUNTIME_METHODS`. A host sets the request context with
   `runtime.withRequest(context)`; the event's `actor` comes from the claims
   the database received, never from the caller's object.
7. **Write fate decides a retry**, not the transaction state: every error of
   a `write` method carries `fate` (`applied`, `not_applied`, `unknown`), and
   a place without proof that the effect is absent sets an explicit
   `unknown`. `retry` only for `not_applied` plus a retryable code from the T0
   table; `applied` and `unknown` give the agent `verify`, and a caller never
   deletes or repeats bytes unless the fate is `not_applied`. `fate` and the
   event's `transaction` are separate enumerations; the shell end alone
   writes the transaction state into the call journal; see
   [server-transaction](../../../docs/architecture/server-transaction.md).
   Application code reports through `ctx.diagnose({ name, severity,
   attributes? })` (`app.*` names, identifiers only); a dropped event shows in
   `counts.dropped` of `runtime.call`.
8. **No MCP `notifications/message`** (deprecated, SEP-2577): an agent gets
   diagnostics in the tool result; a stdio server writes to stderr.
9. **Domain journals in the database** (rights, invitations, outbox, ledger)
   stay separate sources of truth; link them by identifiers, do not copy them
   into the technical journal. "Who changed what" belongs to object version
   history, not to this journal.
10. **One delivery exit.** No producer outside `call-scope.ts` calls a
    `DiagnosticSink` directly: deliver through `emitDiagnostic(sink, record)`
    from `simetra/server` (MCP `agent.call`, the template's `host()`). A sink
    failure is absorbed there and nowhere else.

## 2. Investigating a failure

1. Take `requestId` from the response (or the browser event).
2. Find the events with that `requestId`: the completion event gives
   `callId`, `outcome`, `transaction`, `code`, the actor.
3. Filter by `callId` for the details; `attempt` separates retries.
4. Need the database `DETAIL` or the exception text? The operator enables the
   full mode of the template sink (`SIMETRA_JOURNAL_FULL`); the designer
   shows the hook exception text by default and the database `DETAIL` only
   with `--full-database-errors`.

## 3. Review checklist

- A new `catch`, refusal or error path emits an event (or returns a code that
  the completion event carries) — never silence, never `console.*`.
- No event field holds a value; values go through `causeOf` only.
- No producer outside `call-scope.ts` calls a `DiagnosticSink` directly
  (`emitDiagnostic` only).
- `git grep "schema: 1,"` outside `call-scope.ts` (tests aside) is empty; `actor` is built
  only by `diagnosticActorOf`.
- Nothing calls the sink, a host callback or the logger inside a transaction
  body.
- A new response type carries `requestId`.
- The template's `host()` drops, without a trace, an event that fails
  `diagnosticEventSchema`: the test of each site asserts that the line exists,
  with values from the real source, not literals.
- A test that a value is absent from the journal first asserts that the record
  itself was written. A template site is tested through the process journal
  (`test/journal-capture.ts`), not a separate `createJournal`.
