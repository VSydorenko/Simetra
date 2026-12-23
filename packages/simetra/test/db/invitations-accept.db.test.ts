import { randomUUID } from "node:crypto"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import {
  COMMAND_SETTING,
  PLATFORM_ROLES,
  SESSION_CLAIMS_SETTING,
  type CommandContext,
} from "simetra/model"
import { compileWithCodeNames } from "../../src/compiler/__tests__/fixtures/name-scope"
import {
  INVITATIONS,
  MEMBER_EDITOR_ID,
  MEMBER_OWN_EDITOR_ID,
  ORG_ADMIN_ID,
  ORG_CAPPED_ID,
  ORG_KIND_ID,
  PROJECT_READER_ID,
  RIGHTS_ADMIN_ID,
  TASK_EDITOR_ID,
  TASK_VIEWER_ID,
  adminRoles,
  cappedRoles,
  compileRights,
  memberOwnEditor,
  policyDomain,
  rightsAdminReadingMembers,
} from "../../src/compiler/__tests__/fixtures/rights"
import { LIVE, liveInputs } from "../../src/compiler/rights/functions"
import { holderRows } from "../../src/compiler/rights/holders"
import { signUp } from "./auth"
import {
  invitationSecret,
  leaksSecret,
  type InvitationSecret,
} from "./invitation-secret"
import {
  claimsFor,
  commandSteps,
  setLocalSetting,
  superuserClient,
  waitForLock,
  type CommandStep,
  type Refusal,
} from "./connection"
import { taggedModelDatabase } from "./tagged-model-database"
import {
  assignmentRow,
  deploy,
  describeTransaction,
  inMaintenance,
  insert,
  orgDeltaRow,
  profileLayer,
  type Assignment,
  type Seed,
} from "./rights-seed"

/**
 * Прийняття запрошення (спека запрошень §5): `simetra.invitation_accept` —
 * definer із названим винятком із ⊆. Замки, тригер знімка, тригери існування
 * й відкладені перевірки виконує лише Postgres, тож доказ — DB-рівня. Одна
 * транзакція опису, як у `tenant-creation`: «COMMIT» — `SET CONSTRAINTS ALL
 * IMMEDIATE` останнім кроком. Відмови кроків 1–6 знімка не беруть, тож
 * кілька викликів в одній точці збереження — як кілька транзакцій одного
 * користувача. Справжній COMMIT, нова транзакція й дві сесії — у
 * `designer/src/__tests__/invitations-accept-concurrency.db.test.ts`.
 */

const MEMBER = "org_member"
const ASSIGNMENTS = "org_role_assignments"

const context = (
  action: string,
  object: string,
  root: string
): CommandContext => ({ action, object, root })

const RIGHTS_CONTEXT: Refusal = {
  code: "42501",
  message: "command.forbidden",
  detail: "rights-context",
}

const failed = (reason: string) => ({ outcome: "failed", reason })
const RATE_LIMITED = { outcome: "rate-limited", reason: "rate-limited" }

describe("invitations: acceptance", () => {
  const tx = describeTransaction()
  const ids: Seed = {}
  let model: CompiledModel | undefined
  const key = (name: string) => {
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }
  const steps = (
    claims: Record<string, unknown>,
    list: readonly CommandStep[]
  ) => commandSteps(tx.client(), claims, list, { immediate: true })
  const as = (user: string) => claimsFor("user", key(user))
  const accept = (s: InvitationSecret): CommandStep => ({
    sql: "SELECT simetra.invitation_accept($1) AS r",
    params: [s.hash],
  })
  const check = (sql: string, params: unknown[] = []): CommandStep => ({
    check: (c) => c.query(sql, params).then((r) => r.rows),
  })
  const answers = (completed: unknown[]) =>
    completed.map((c) => (c as { rows: { r: unknown }[] }).rows[0]!.r)
  const journalOf = (actor: string | null): CommandStep =>
    check(
      `SELECT event, reason, scope_kind_id, scope, member, actor FROM simetra.invitation_journal WHERE actor IS NOT DISTINCT FROM $1 ORDER BY seq`,
      [actor]
    )
  const invitation = (member: string): CommandStep =>
    check(
      `SELECT count(*)::int AS n FROM simetra.invitations WHERE member = $1`,
      [key(member)]
    )
  const journalRow = (
    event: string,
    reason: string | null,
    member: string | null,
    actor: string | null
  ) => ({
    event,
    reason,
    scope_kind_id: member === null ? null : key("org"),
    scope: member === null ? null : key("A"),
    member: member === null ? null : key(member),
    actor,
  })
  /** Сценарій у точці збереження: запис і журнал не переживають кейсу. */
  const isolated = async (name: string, fn: () => Promise<void>) => {
    const client = tx.client()
    await client.query(`SAVEPOINT ${name}`)
    try {
      await fn()
    } finally {
      await client.query(`ROLLBACK TO SAVEPOINT ${name}`)
    }
  }
  /**
   * Запрошення справжньою видачею власника скоупу (її ⊆ — на «COMMIT»), а
   * запис — як закомічений попередньою транзакцією: видача взяла знімок
   * видавця, і в тій самій транзакції прийняття відмовило б `rights-context`.
   */
  const plant = async (
    member: string,
    issuer = "root"
  ): Promise<InvitationSecret> => {
    const s = invitationSecret()
    const issued = await steps(as(issuer), [
      {
        context: context("update", MEMBER, key(member)),
        sql: `SELECT public.${MEMBER}_invitation_issue($1, $2) AS r`,
        params: [key(member), s.hash],
      },
      check(
        `SELECT to_jsonb(i) AS row FROM simetra.invitations i WHERE i.member = $1`,
        [key(member)]
      ),
    ])
    expect(issued.refusal).toBeUndefined()
    const [record] = issued.completed[1] as { row: unknown }[]
    await tx
      .client()
      .query(
        `INSERT INTO simetra.invitations SELECT * FROM jsonb_populate_record(NULL::simetra.invitations, $1::jsonb)`,
        [JSON.stringify(record!.row)]
      )
    return s
  }

  /**
   * Призначення видавця після видачі — режимом обслуговування: команда взяла
   * б знімок, і прийняття в тій самій транзакції відмовило б `rights-context`.
   * `null` — членство видавця видалено разом із призначеннями; `"invalid"` —
   * користувача видавця позначено недійсним, членство й призначення лишаються.
   */
  const demote = async (
    issuer: string,
    assignments: readonly Assignment[] | null | "invalid"
  ) => {
    const client = tx.client()
    const member = key(`${issuer}@A`)
    await inMaintenance(client, async () => {
      if (assignments === "invalid") {
        await client.query(
          "UPDATE public.users SET invalid = true WHERE id = $1",
          [key(issuer)]
        )
        return
      }
      await client.query(
        `DELETE FROM public.${ASSIGNMENTS} WHERE subject = $1`,
        [member]
      )
      if (assignments === null)
        await client.query(`DELETE FROM public.${MEMBER} WHERE id = $1`, [
          member,
        ])
      for (const a of assignments ?? [])
        await insert(client, ASSIGNMENTS, {
          org_id: key("A"),
          ...assignmentRow(member, a),
        })
    })
    await client.query("SET CONSTRAINTS ALL IMMEDIATE")
    await client.query("SET CONSTRAINTS ALL DEFERRED")
  }
  const accepted = (member: string) => ({
    outcome: "accepted",
    scopeKind: key("org"),
    scope: key("A"),
    member: key(member),
  })

  beforeAll(async () => {
    const result = await compileWithCodeNames(
      policyDomain(
        INVITATIONS,
        adminRoles(),
        cappedRoles(),
        rightsAdminReadingMembers(),
        memberOwnEditor(),
        profileLayer()
      )
    )
    expect(result.diagnostics).toEqual([])
    model = result.model!
    const client = await tx.open()
    await deploy(client, model)
    ids.org = ORG_KIND_ID
    for (const user of [
      "root",
      "invitee",
      "member",
      "prober",
      "admin",
      "agent",
      "holder",
      "issuer",
    ])
      ids[user] = await signUp(client)
    for (const org of ["A", "B"]) {
      ids[org] = randomUUID()
      await insert(client, "organization", { id: ids[org] })
    }
    ids.project = randomUUID()
    await insert(client, "project", { id: ids.project, org_id: ids.A })
    ids.custom = randomUUID()
    await insert(client, "org_roles", {
      id: key("custom"),
      org_id: ids.A,
      archetype: TASK_VIEWER_ID,
    })
    ids.delta = randomUUID()
    await insert(client, "org_roles_delta", {
      ...orgDeltaRow(ids.A, key("custom"), 1, ["deny", "task", "read", "own"]),
      id: key("delta"),
    })
    // Видавець — власник скоупу A; `member` — уже учасник A; `admin` —
    // власник іншого скоупу B (запис до прийняття бере знімок); `issuer` —
    // другий власник A, якого суд видавця знижує після видачі.
    for (const [name, scope, user, assignment] of [
      ["root@A", "A", key("root"), { archetype: ORG_ADMIN_ID }],
      ["issuer@A", "A", key("issuer"), { archetype: ORG_ADMIN_ID }],
      ["empty-pending@A", "A", null, null],
      ["editor-pending@A", "A", null, { archetype: TASK_EDITOR_ID }],
      ["member@A", "A", key("member"), { archetype: TASK_VIEWER_ID }],
      ["admin@B", "B", key("admin"), { archetype: ORG_ADMIN_ID }],
      ["viewer-pending@A", "A", null, { archetype: TASK_VIEWER_ID }],
      ["custom-pending@A", "A", null, { customRole: key("custom") }],
      [
        "container-pending@A",
        "A",
        null,
        { archetype: PROJECT_READER_ID, container: key("project") },
      ],
      ["owner-pending@A", "A", null, { archetype: ORG_ADMIN_ID }],
      ["gone-pending@A", "A", null, { archetype: TASK_VIEWER_ID }],
      ["capped-pending@A", "A", null, { archetype: ORG_CAPPED_ID }],
    ] as const) {
      ids[name] = randomUUID()
      await insert(client, MEMBER, {
        id: ids[name],
        org_id: ids[scope],
        user_id: user,
      })
      if (assignment === null) continue
      const row = assignmentRow(key(name), assignment)
      ids[`assignment:${name}`] = row.id
      await insert(client, ASSIGNMENTS, { org_id: ids[scope], ...row })
    }
    // Відкладені перевірки засіву — зараз: кейси починають з порожньої черги.
    await client.query("SET CONSTRAINTS ALL IMMEDIATE")
    await client.query("SET CONSTRAINTS ALL DEFERRED")
  }, 120_000)
  afterAll(() => tx.close())

  // Спека запрошень §5, крок 9: прийняття переносить у права початку рівно набір видачі. Оракул —
  // живі входи факту `rights` прийнятого після прийняття: дописаний рядок
  // кожної таблиці входів дорівнює живому (призначення інших учасників
  // скоупу, як-от власника, туди не потрапляють). Чотири форми набору:
  // роль рівня скоупу, кастомна з дельтою, контейнерна, з `fullAccess`.
  it.each([
    ["viewer-pending@A", { typed: 1, containers: 0, deltas: 0, holders: 0 }],
    ["custom-pending@A", { typed: 1, containers: 0, deltas: 1, holders: 0 }],
    ["container-pending@A", { typed: 1, containers: 1, deltas: 0, holders: 0 }],
    ["owner-pending@A", { typed: 1, containers: 0, deltas: 0, holders: 1 }],
  ] as const)(
    "accepts %s and appends exactly its issue set to the start rights",
    async (member, sizes) => {
      await isolated("accepted", async () => {
        const s = await plant(member)
        const m = model!
        const style = m.project.naming.attributeCase
        const live = liveInputs(m.contracts, m.physical, style, LIVE)
        const catalog = m.contracts.rightsCatalogs.find(
          (c) =>
            c.level.level === "scope" && c.level.scopeKindId === ORG_KIND_ID
        )!
        const holders = holderRows(
          "all",
          { fullAccess: true },
          catalog,
          m.contracts,
          m.physical,
          style
        )
        const TYPED = `storage, storage_id, scope_kind_id, scope, container, custom_role, archetype, level, level_id`
        const CONTAINERS = `level_id, container, scope_kind_id, scope`
        const DELTAS = `storage, storage_id, custom_role, scope_key, effect, object, action, extent, dimension_id`
        const pair = (appended: string, now: string): CommandStep =>
          check(
            `SELECT (SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)::text), '[]') FROM (${appended}) x) AS appended,
                    (SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)::text), '[]') FROM (${now}) x) AS live`
          )
        const held = (condition: string) =>
          `EXISTS (SELECT 1 FROM (${live.typed}) t WHERE ${condition})`
        const result = await steps(as("invitee"), [
          accept(s),
          pair(
            `SELECT ${TYPED}, assignment FROM simetra.rights_tx_typed WHERE xid = txid_current() AND provenance = 'invitation'`,
            `SELECT ${TYPED.replace(/(\w+)/g, "t.$1")}, a.id AS assignment FROM (${live.typed}) t JOIN public.${ASSIGNMENTS} a ON a.subject = '${key(member)}'`
          ),
          pair(
            `SELECT ${CONTAINERS} FROM simetra.rights_tx_containers WHERE xid = txid_current()`,
            `SELECT ${CONTAINERS} FROM (${live.containers}) k WHERE ${held("t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container")}`
          ),
          pair(
            `SELECT ${DELTAS} FROM simetra.rights_tx_deltas WHERE xid = txid_current()`,
            `SELECT ${DELTAS} FROM (${live.deltas}) d WHERE ${held("t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role")}`
          ),
          pair(
            `SELECT level, level_id, scope FROM simetra.rights_tx_holders WHERE xid = txid_current()`,
            `SELECT 'scope' AS level, '${ORG_KIND_ID}'::uuid AS level_id, h.scope FROM (${holders}) h WHERE h.actor = (SELECT simetra.current_user_id())`
          ),
          pair(
            `SELECT scope_kind_id, scope, member, catalog FROM simetra.rights_tx_scopes WHERE xid = txid_current()`,
            `SELECT scope_kind_id, scope, member, catalog FROM simetra.rights_my_scopes_live()`
          ),
          check(`SELECT user_id FROM public.${MEMBER} WHERE id = $1`, [
            key(member),
          ]),
          invitation(member),
          journalOf(key("invitee")),
        ])
        expect(result.refusal).toBeUndefined()
        const [
          answer,
          typed,
          containers,
          deltas,
          holderPairs,
          scopes,
          ...rest
        ] = result.completed as [
          { rows: { r: unknown }[] },
          ...{ appended: unknown[]; live: unknown[] }[][],
        ]
        expect(answer.rows[0]!.r).toEqual({
          outcome: "accepted",
          scopeKind: key("org"),
          scope: key("A"),
          member: key(member),
        })
        for (const [pairRows, length] of [
          [typed, sizes.typed],
          [containers, sizes.containers],
          [deltas, sizes.deltas],
          [holderPairs, sizes.holders],
          [scopes, 1],
        ] as const) {
          expect(pairRows![0]!.appended).toHaveLength(length)
          expect(pairRows![0]!.appended).toEqual(pairRows![0]!.live)
        }
        expect(typed![0]!.appended).toEqual([
          expect.objectContaining({
            assignment: key(`assignment:${member}`),
          }),
        ])
        expect(rest).toEqual([
          [{ user_id: key("invitee") }],
          [{ n: 0 }],
          [journalRow("accepted", null, member, key("invitee"))],
        ])
        expect(leaksSecret(JSON.stringify(result), [s])).toBe(false)
      })
    }
  )

  // Межа `maxHolders` ролі (`docs/architecture/rights-administration.md`
  // «Носії»; спека запрошень §5): прийняття дописує носія, тож його COMMIT
  // судить межу так само, як команда. Рівно на межі — приймається; понад —
  // відмова `command.forbidden` / `max-holders` на COMMIT, без даних рядка й
  // без дописаних прав.
  it("accepts the last free seat of a capped role and refuses one over the limit on COMMIT", async () => {
    await isolated("max_holders_at_limit", async () => {
      const s = await plant("capped-pending@A")
      const result = await steps(as("invitee"), [accept(s)])
      expect(result.refusal).toBeUndefined()
      expect(answers(result.completed)).toEqual([
        {
          outcome: "accepted",
          scopeKind: key("org"),
          scope: key("A"),
          member: key("capped-pending@A"),
        },
      ])
    })
    await isolated("max_holders_over", async () => {
      const client = tx.client()
      const s = await plant("capped-pending@A")
      // Місце вже зайняте іншим носієм тієї ж ролі на тому самому скоупі
      const seat = randomUUID()
      await inMaintenance(client, async () => {
        await client.query(
          `INSERT INTO public.${MEMBER} (id, org_id, user_id) VALUES ($1, $2, $3)`,
          [seat, key("A"), key("holder")]
        )
        await client.query(
          `INSERT INTO public.${ASSIGNMENTS} (id, org_id, subject, archetype) VALUES (gen_random_uuid(), $1, $2, $3)`,
          [key("A"), seat, ORG_CAPPED_ID]
        )
      })
      await client.query("SET CONSTRAINTS ALL IMMEDIATE")
      await client.query("SET CONSTRAINTS ALL DEFERRED")
      const result = await steps(as("invitee"), [accept(s)])
      expect(result.refusal).toEqual({
        code: "42501",
        message: "command.forbidden",
        detail: "max-holders",
      })
      expect(leaksSecret(JSON.stringify(result), [s])).toBe(false)
    })
  })

  // Ключ межі — пара (роль, скоуп)
  // (`docs/architecture/rights-administration.md` «Носії»): роль понад межу
  // (межу знижено в метаданих чи відоме обмеження `invalid` `true → false`)
  // блокує лише прийняття її носія, а не учасника без обмеженої ролі.
  it("a role over its limit refuses only the acceptance of its own holder", async () => {
    /** Два дієві носії `OrgCapped` (межа 1) у A — понад межу. */
    const overLimit = async () => {
      const client = tx.client()
      const late = await signUp(client)
      // Перевірка — після кожного оператора: на відкладеному COMMIT
      // `late` уже дієвий, і засів сам упав би на межі.
      await client.query("SET CONSTRAINTS ALL IMMEDIATE")
      await inMaintenance(client, async () => {
        await client.query(
          "UPDATE public.users SET invalid = true WHERE id = $1",
          [late]
        )
        for (const user of [key("holder"), late]) {
          const seat = randomUUID()
          await client.query(
            `INSERT INTO public.${MEMBER} (id, org_id, user_id) VALUES ($1, $2, $3)`,
            [seat, key("A"), user]
          )
          await client.query(
            `INSERT INTO public.${ASSIGNMENTS} (id, org_id, subject, archetype) VALUES (gen_random_uuid(), $1, $2, $3)`,
            [key("A"), seat, ORG_CAPPED_ID]
          )
        }
        await client.query(
          "UPDATE public.users SET invalid = false WHERE id = $1",
          [late]
        )
      })
      await client.query("SET CONSTRAINTS ALL DEFERRED")
    }
    await isolated("max_holders_other_role", async () => {
      const s = await plant("viewer-pending@A")
      await overLimit()
      const result = await steps(as("invitee"), [accept(s)])
      expect(result.refusal).toBeUndefined()
      expect(answers(result.completed)).toMatchObject([{ outcome: "accepted" }])
    })
    // Контроль: носій тієї самої ролі понад межу — відмова.
    await isolated("max_holders_same_role", async () => {
      const s = await plant("capped-pending@A")
      await overLimit()
      const result = await steps(as("invitee"), [accept(s)])
      expect(result.refusal).toEqual({
        code: "42501",
        message: "command.forbidden",
        detail: "max-holders",
      })
    })
  })

  // Спека запрошень §10, «Оракул»: невідомий, сплилий, змінений секрет і зниклий учасник — одна
  // відповідь `failed` (T3 мапить у один код), точна причина — лише в
  // журналі. Кожен секрет, крім невідомого, інакше дійсний: прибрана
  // перевірка дала б `accepted`, а не іншу відмову. Змінений набір і
  // зниклий учасник прибирають запис; сплилий — ні.
  it("refuses an unknown, expired, changed or gone invitation with one outcome", async () => {
    await isolated("refusals", async () => {
      const client = tx.client()
      const unknown = invitationSecret()
      const expired = await plant("viewer-pending@A")
      const gone = await plant("gone-pending@A")
      const added = await plant("container-pending@A")
      const modified = await plant("owner-pending@A")
      const delta = await plant("custom-pending@A")
      await client.query(
        `UPDATE simetra.invitations SET expires_at = now() - interval '1 second' WHERE member = $1`,
        [key("viewer-pending@A")]
      )
      await inMaintenance(client, async () => {
        await client.query(
          `UPDATE public.${MEMBER} SET deletion_mark = true WHERE id = $1`,
          [key("gone-pending@A")]
        )
        await client.query(
          `INSERT INTO public.${ASSIGNMENTS} (id, org_id, subject, archetype) VALUES (gen_random_uuid(), $1, $2, $3)`,
          [key("A"), key("container-pending@A"), TASK_VIEWER_ID]
        )
        await client.query(
          `UPDATE public.${ASSIGNMENTS} SET archetype = $2 WHERE id = $1`,
          [key("assignment:owner-pending@A"), TASK_VIEWER_ID]
        )
        // Дельта поза командою: версія ролі та сама, відбиток — ні (спека запрошень §5, крок 5).
        await client.query(
          `UPDATE public.org_roles_delta SET extent = 'any' WHERE id = $1`,
          [key("delta")]
        )
      })
      await client.query("SET CONSTRAINTS ALL IMMEDIATE")
      await client.query("SET CONSTRAINTS ALL DEFERRED")
      const secrets = [unknown, expired, gone, added, modified, delta]
      const result = await steps(as("invitee"), [
        ...secrets.map(accept),
        journalOf(key("invitee")),
        ...[
          "viewer-pending@A",
          "gone-pending@A",
          "container-pending@A",
          "owner-pending@A",
          "custom-pending@A",
        ].map(invitation),
      ])
      expect(result.refusal).toBeUndefined()
      expect(answers(result.completed.slice(0, 6))).toEqual([
        failed("unknown"),
        failed("expired"),
        failed("member-gone"),
        failed("changed"),
        failed("changed"),
        failed("changed"),
      ])
      const invitee = key("invitee")
      expect(result.completed.slice(6)).toEqual([
        [
          journalRow("failed", "unknown", null, invitee),
          journalRow("failed", "expired", "viewer-pending@A", invitee),
          journalRow("failed", "member-gone", "gone-pending@A", invitee),
          journalRow("failed", "changed", "container-pending@A", invitee),
          journalRow("failed", "changed", "owner-pending@A", invitee),
          journalRow("failed", "changed", "custom-pending@A", invitee),
        ],
        [{ n: 1 }],
        [{ n: 0 }],
        [{ n: 0 }],
        [{ n: 0 }],
        [{ n: 0 }],
      ])
      expect(leaksSecret(JSON.stringify(result), secrets)).toBe(false)
    })
  })

  // Актор уже учасник скоупу — свій код; секрет дійсний, тож запис лишається.
  it("refuses a member of the scope with already-member and keeps the invitation", async () => {
    await isolated("already_member", async () => {
      const s = await plant("viewer-pending@A")
      const result = await steps(as("member"), [
        accept(s),
        invitation("viewer-pending@A"),
        journalOf(key("member")),
      ])
      expect(result).toEqual({
        completed: [
          { rows: [{ r: failed("already-member") }], rowCount: 1 },
          [{ n: 1 }],
          [
            journalRow(
              "failed",
              "already-member",
              "viewer-pending@A",
              key("member")
            ),
          ],
        ],
      })
    })
  })

  // Спека запрошень §6: понад 10 невдалих спроб за годину — `rate-limited` без пошуку секрету
  // (дійсний секрет не приймається, запис і учасник ті самі) і без рядка
  // журналу (повтор понад ліміт журнал не ростить). `already-member` — теж
  // невдала спроба і входить у ліміт.
  it("limits failed attempts per hour without a lookup or a journal row", async () => {
    await isolated("attempt_limit", async () => {
      const s = await plant("viewer-pending@A")
      const count = (actor: string) =>
        check(
          `SELECT count(*)::int AS n FROM simetra.invitation_journal WHERE actor = $1 AND event = 'failed'`,
          [key(actor)]
        )
      const unknowns = (n: number) =>
        Array.from({ length: n }, () => accept(invitationSecret()))
      const prober = await steps(as("prober"), [
        ...unknowns(10),
        accept(s),
        accept(s),
        count("prober"),
        invitation("viewer-pending@A"),
        check(`SELECT user_id FROM public.${MEMBER} WHERE id = $1`, [
          key("viewer-pending@A"),
        ]),
      ])
      expect(prober.refusal).toBeUndefined()
      expect(answers(prober.completed.slice(0, 12))).toEqual([
        ...Array.from({ length: 10 }, () => failed("unknown")),
        RATE_LIMITED,
        RATE_LIMITED,
      ])
      expect(prober.completed.slice(12)).toEqual([
        [{ n: 10 }],
        [{ n: 1 }],
        [{ user_id: null }],
      ])
      const member = await steps(as("member"), [
        ...unknowns(9),
        accept(s),
        accept(s),
        count("member"),
      ])
      expect(member.refusal).toBeUndefined()
      expect(answers(member.completed.slice(0, 11))).toEqual([
        ...Array.from({ length: 9 }, () => failed("unknown")),
        failed("already-member"),
        RATE_LIMITED,
      ])
      expect(member.completed[11]).toEqual([{ n: 10 }])
      expect(leaksSecret(JSON.stringify([prober, member]), [s])).toBe(false)
    })
  })

  // Ліміт — до пошуку секрету: понад ліміт невідомий і сплилий секрет дають
  // `rate-limited`, а не свою відмову, і журнал не ростять. Дійсний секрет
  // попереднього кейсу цього не доводить — пошук, перенесений за ліміт,
  // його теж знаходить.
  it("limits before the secret lookup: an unknown or expired secret is rate-limited", async () => {
    await isolated("limit_before_lookup", async () => {
      const unknown = invitationSecret()
      const expired = await plant("viewer-pending@A")
      const client = tx.client()
      await client.query(
        `UPDATE simetra.invitations SET expires_at = now() - interval '1 second' WHERE member = $1`,
        [key("viewer-pending@A")]
      )
      await client.query(
        `INSERT INTO simetra.invitation_journal (event, reason, actor)
         SELECT 'failed', 'unknown', $1 FROM generate_series(1, 10)`,
        [key("prober")]
      )
      const result = await steps(as("prober"), [
        accept(unknown),
        accept(expired),
        check(
          `SELECT count(*)::int AS n FROM simetra.invitation_journal WHERE actor = $1 AND event = 'failed'`,
          [key("prober")]
        ),
      ])
      expect(result.refusal).toBeUndefined()
      expect(answers(result.completed.slice(0, 2))).toEqual([
        RATE_LIMITED,
        RATE_LIMITED,
      ])
      expect(result.completed[2]).toEqual([{ n: 10 }])
      expect(leaksSecret(JSON.stringify(result), [unknown, expired])).toBe(
        false
      )
    })
  })

  // Вікно ліміту — ковзна година й лише невдалі спроби: 10 невдалих спроб
  // старших за годину чи 10 рядків видачі дійсний секрет не зупиняють, а 10
  // невдалих спроб 59 хвилин тому — зупиняють.
  it("counts only failed attempts of the last hour towards the limit", async () => {
    await isolated("attempt_window", async () => {
      const s = await plant("viewer-pending@A")
      const client = tx.client()
      const attempts = (actor: string, event: string, age: string) =>
        client.query(
          `INSERT INTO simetra.invitation_journal (event, reason, actor, at)
           SELECT $2, CASE $2 WHEN 'failed' THEN 'unknown' END, $1, now() - $3::interval
             FROM generate_series(1, 10)`,
          [key(actor), event, age]
        )
      await attempts("invitee", "failed", "61 minutes")
      await attempts("prober", "failed", "59 minutes")
      await attempts("agent", "issued", "0 minutes")
      const accepted = {
        outcome: "accepted",
        scopeKind: key("org"),
        scope: key("A"),
        member: key("viewer-pending@A"),
      }
      const old = await steps(as("invitee"), [accept(s)])
      const recent = await steps(as("prober"), [accept(s)])
      const issued = await steps(as("agent"), [accept(s)])
      expect([old.refusal, recent.refusal, issued.refusal]).toEqual([
        undefined,
        undefined,
        undefined,
      ])
      expect(answers([old, recent, issued].map((r) => r.completed[0]))).toEqual(
        [accepted, RATE_LIMITED, accepted]
      )
      expect(leaksSecret(JSON.stringify([old, recent, issued]), [s])).toBe(
        false
      )
    })
  })

  // Суд видавця (спека запрошень §5): прийняття покриває видавець запису на
  // мить прийняття — `administerRights` у скоупі, `update` на рядку учасника
  // й набір видачі ⊆ його живих прав. Видавець видає власником A, далі його
  // знижують; кожне пониження лишає все, крім однієї частини суду, тож
  // відмовляє саме вона (контроль — кейс «covers» нижче). Відмова —
  // значенням, як `changed`: рядок `failed`/`issuer`, запис видалено,
  // учасника не заповнено.
  it.each([
    // Без `administerRights`, набір порожній: ⊆ і `update` проходять.
    [
      "a role without administerRights",
      "empty-pending@A",
      [{ archetype: MEMBER_EDITOR_ID }],
    ],
    // `administerRights` і `update`, але `update` задач набору видавець не має.
    [
      "a role with administerRights narrower than the issue set",
      "editor-pending@A",
      [{ archetype: RIGHTS_ADMIN_ID }, { archetype: MEMBER_EDITOR_ID }],
    ],
    // ⊆ і `administerRights`; на членстві — `read@any`, але не `update`.
    [
      "a role with administerRights but without update on the membership",
      "viewer-pending@A",
      [{ archetype: RIGHTS_ADMIN_ID }],
    ],
    // `update` лише власного рядка членства; рядок учасника — не його.
    [
      "update of its own membership rows only",
      "viewer-pending@A",
      [{ archetype: RIGHTS_ADMIN_ID }, { archetype: MEMBER_OWN_EDITOR_ID }],
    ],
    ["a deleted membership", "viewer-pending@A", null],
    // Членство й призначення власника лишаються; недійсний користувач дає
    // порожні живі права видавця.
    ["an invalid user", "viewer-pending@A", "invalid"],
    [
      "a deleted membership, inviting a member without assignments",
      "empty-pending@A",
      null,
    ],
  ] as const)(
    "refuses with issuer an issuer demoted to %s",
    async (_, member, assignments) => {
      await isolated("issuer_refused", async () => {
        const s = await plant(member, "issuer")
        await demote("issuer", assignments)
        const result = await steps(as("invitee"), [
          accept(s),
          check(`SELECT user_id FROM public.${MEMBER} WHERE id = $1`, [
            key(member),
          ]),
          invitation(member),
          journalOf(key("invitee")),
        ])
        expect(result).toEqual({
          completed: [
            { rows: [{ r: failed("issuer") }], rowCount: 1 },
            [{ user_id: null }],
            [{ n: 0 }],
            [journalRow("failed", "issuer", member, key("invitee"))],
          ],
        })
        expect(leaksSecret(JSON.stringify(result), [s])).toBe(false)
      })
    }
  )

  // Покриття — права видавця, а не актора й не кешу прав початку: запрошений
  // до заповнення прав у скоупі не має, а видавець без змін чи з правами,
  // ширшими за набір (без `fullAccess`), прийняття покриває — і для учасника
  // без призначень.
  it.each([
    ["unchanged", "viewer-pending@A", undefined],
    [
      "with rights wider than the issue set",
      "viewer-pending@A",
      [{ archetype: RIGHTS_ADMIN_ID }, { archetype: MEMBER_EDITOR_ID }],
    ],
    [
      "with administerRights, inviting a member without assignments",
      "empty-pending@A",
      [{ archetype: RIGHTS_ADMIN_ID }, { archetype: MEMBER_EDITOR_ID }],
    ],
  ] as const)(
    "accepts while the issuer covers it: %s",
    async (_, member, assignments) => {
      await isolated("issuer_covers", async () => {
        const s = await plant(member, "issuer")
        if (assignments !== undefined) await demote("issuer", assignments)
        const result = await steps(as("invitee"), [accept(s)])
        expect(result.refusal).toBeUndefined()
        expect(answers(result.completed)).toEqual([accepted(member)])
      })
    }
  )

  // Спека запрошень §5, перша точка суду: видалений видавець приймає власне
  // запрошення з набором, що сам несе `administerRights` і `fullAccess`. Суд після заповнення бачив би
  // видавця вже учасником з цим набором і пропустив би.
  it("refuses a deleted issuer accepting their own invitation", async () => {
    await isolated("issuer_self", async () => {
      const s = await plant("owner-pending@A", "issuer")
      await demote("issuer", null)
      const result = await steps(as("issuer"), [
        accept(s),
        check(`SELECT user_id FROM public.${MEMBER} WHERE id = $1`, [
          key("owner-pending@A"),
        ]),
        invitation("owner-pending@A"),
        journalOf(key("issuer")),
      ])
      expect(result).toEqual({
        completed: [
          { rows: [{ r: failed("issuer") }], rowCount: 1 },
          [{ user_id: null }],
          [{ n: 0 }],
          [journalRow("failed", "issuer", "owner-pending@A", key("issuer"))],
        ],
      })
    })
  })

  // Спека запрошень §5, крок 1: анонімна сесія й сесія з `act` — `failed`/`actor` до пошуку секрету
  // (секрет дійсний, запис лишається); транзакція, що вже взяла знімок
  // актора, — `rights-context`: дописані входи змішалися б із правами
  // попереднього запису. Учасник, якого `admin` пише першим, — у скоупі B,
  // тож без перевірки знімка прийняття в A пройшло б.
  it("refuses an anonymous session, an agent session and a transaction with a snapshot", async () => {
    await isolated("actor", async () => {
      const s = await plant("viewer-pending@A")
      const anonymous = await steps(claimsFor("user", null), [
        accept(s),
        journalOf(null),
      ])
      expect(anonymous).toEqual({
        completed: [
          { rows: [{ r: failed("actor") }], rowCount: 1 },
          [journalRow("failed", "actor", null, null)],
        ],
      })
      const agent = await steps(
        { ...as("agent"), act: { sub: randomUUID() } },
        [accept(s), invitation("viewer-pending@A"), journalOf(key("agent"))]
      )
      expect(agent).toEqual({
        completed: [
          { rows: [{ r: failed("actor") }], rowCount: 1 },
          [{ n: 1 }],
          [journalRow("failed", "actor", null, key("agent"))],
        ],
      })
      const id = randomUUID()
      const snapshot = await steps(as("admin"), [
        {
          context: context("create", MEMBER, id),
          sql: `SELECT public.${MEMBER}_save($1::jsonb, NULL, NULL) AS r`,
          params: [JSON.stringify({ id, org_id: key("B") })],
        },
        check(
          "SELECT fact FROM simetra.rights_tx_header WHERE xid = txid_current() ORDER BY fact"
        ),
        accept(s),
      ])
      expect(snapshot.refusal).toEqual(RIGHTS_CONTEXT)
      expect(snapshot.completed[1]).toEqual(
        expect.arrayContaining([{ fact: "rights" }, { fact: "scopes" }])
      )
      expect(
        leaksSecret(JSON.stringify([anonymous, agent, snapshot]), [s])
      ).toBe(false)
    })
  })
})

// Інваріант паралельних транзакцій межі `maxHolders` для прийняття
// (`docs/architecture/rights-administration.md` «Носії»): тригер членства бере
// рядок версії прав скоупу, тож прийняття чекає на команду, що тримає останнє
// місце, а не бачить його порожнім. Послідовні COMMIT замка не доводять —
// відкладена перевірка прийняття бачить закомічений рядок команди й без нього,
// тому тест утверджує очікування на замок. Дві сесії потребують закоміченої
// моделі — тегована база.
describe("invitations: acceptance against a command under the maxHolders limit", () => {
  const db = taggedModelDatabase("accept_max_holders")
  const ids: Seed = {}
  let first: pg.Client
  let second: pg.Client
  let observer: pg.Client
  let secret: InvitationSecret
  let issued: InvitationSecret

  const begin = async (
    client: pg.Client,
    user: string,
    command?: CommandContext
  ) => {
    await client.query("BEGIN")
    await setLocalSetting(
      client,
      SESSION_CLAIMS_SETTING,
      JSON.stringify(claimsFor("user", ids[user]!))
    )
    if (command !== undefined)
      await setLocalSetting(client, COMMAND_SETTING, JSON.stringify(command))
    await client.query(`SET LOCAL ROLE ${PLATFORM_ROLES.command}`)
  }

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(INVITATIONS, adminRoles(), cappedRoles(), profileLayer())
    )
    expect(result.diagnostics).toEqual([])
    await db.create()
    const client = await db.connect()
    try {
      await client.query("BEGIN")
      await deploy(client, result.model!)
      ids.org = ORG_KIND_ID
      ids.A = randomUUID()
      await insert(client, "organization", { id: ids.A })
      for (const user of ["root", "one", "invitee", "issuer"])
        ids[user] = await signUp(client)
      for (const [member, user, archetype] of [
        ["root@A", "root", ORG_ADMIN_ID],
        ["one@A", "one", undefined],
        ["pending@A", null, ORG_CAPPED_ID],
        ["issuer@A", "issuer", ORG_ADMIN_ID],
        ["owner-pending@A", null, ORG_ADMIN_ID],
      ] as const) {
        ids[member] = randomUUID()
        await insert(client, MEMBER, {
          id: ids[member],
          org_id: ids.A,
          user_id: user === null ? null : ids[user],
        })
        if (archetype !== undefined) {
          const row = assignmentRow(ids[member], { archetype })
          ids[`assignment:${member}`] = row.id
          await insert(client, ASSIGNMENTS, { org_id: ids.A, ...row })
        }
      }
      await client.query("COMMIT")
    } finally {
      await client.end()
    }
    first = await db.connect()
    second = await db.connect()
    observer = await superuserClient(db.database)
    // Видача власником скоупу — закомічена транзакція
    secret = invitationSecret()
    await begin(first, "root", {
      action: "update",
      object: MEMBER,
      root: ids["pending@A"]!,
    })
    await first.query(`SELECT public.${MEMBER}_invitation_issue($1, $2)`, [
      ids["pending@A"],
      secret.hash,
    ])
    await first.query("COMMIT")
    // Видача другим власником — суд видавця нижче його знижує
    issued = invitationSecret()
    await begin(first, "issuer", {
      action: "update",
      object: MEMBER,
      root: ids["owner-pending@A"]!,
    })
    await first.query(`SELECT public.${MEMBER}_invitation_issue($1, $2)`, [
      ids["owner-pending@A"],
      issued.hash,
    ])
    await first.query("COMMIT")
  }, 120_000)

  afterAll(async () => {
    for (const c of [first, second]) {
      await c?.query("ROLLBACK").catch(() => undefined)
      await c?.end()
    }
    await observer?.end()
    await db.drop()
  }, 60_000)

  it("an acceptance waits for a command holding the last free seat and is refused on COMMIT", async () => {
    const pid = (
      await second.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
    ).rows[0]!.pid
    // T1: команда призначає `OrgCapped` вже наявному учаснику — останнє місце
    const id = randomUUID()
    await begin(first, "root", {
      action: "administerRights",
      object: ASSIGNMENTS,
      root: id,
    })
    await first.query(
      `INSERT INTO public.${ASSIGNMENTS} (id, org_id, subject, archetype) VALUES ($1, $2, $3, $4)`,
      [id, ids.A, ids["one@A"], ORG_CAPPED_ID]
    )
    // T2: прийняття без `await` — мусить стати на замок T1
    const pending = (async () => {
      await begin(second, "invitee")
      return second.query("SELECT simetra.invitation_accept($1) AS r", [
        secret.hash,
      ])
    })()
    let outcome: unknown
    try {
      await waitForLock(observer, pid)
      await first.query("COMMIT")
      const accepted = await pending
      expect(accepted.rows[0]!.r).toMatchObject({ outcome: "accepted" })
      await second.query("COMMIT")
      outcome = "committed"
    } catch (error) {
      if (!(error instanceof pg.DatabaseError)) throw error
      outcome = {
        code: error.code,
        message: error.message,
        detail: error.detail,
      }
    } finally {
      // Шлях збою: друга сесія не висить на замку першої після тесту
      await first.query("ROLLBACK").catch(() => undefined)
      await pending.catch(() => undefined)
      await second.query("ROLLBACK").catch(() => undefined)
    }
    expect(outcome).toEqual({
      code: "42501",
      message: "command.forbidden",
      detail: "max-holders",
    })
    // T1 закомічено: відмова — від COMMIT прийняття, а не від COMMIT команди.
    expect(
      (
        await observer.query(
          `SELECT subject FROM public.${ASSIGNMENTS} WHERE id = $1`,
          [id]
        )
      ).rows
    ).toEqual([{ subject: ids["one@A"] }])
    expect(
      (
        await observer.query(
          `SELECT user_id FROM public.${MEMBER} WHERE id = $1`,
          [ids["pending@A"]]
        )
      ).rows
    ).toEqual([{ user_id: null }])
  }, 30_000)

  // Спека запрошень §5, друга точка суду: пониження видавця відкритою транзакцією. Перша точка суду ще
  // бачить видавця власником, заповнення кроку 8 чекає на рядок версії прав
  // скоупу, який тримає пониження; після його COMMIT друга точка бачить
  // пониження — `issuer`, заповнення відкочено, запис видалено. Набір видачі
  // сам несе `administerRights` і `fullAccess`: суд прав актора після
  // заповнення пропустив би. Дві сесії — лише з закоміченою моделлю.
  it("an acceptance waits for an open demotion of its issuer and is refused with issuer", async () => {
    const pid = (
      await second.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
    ).rows[0]!.pid
    const assignment = ids["assignment:issuer@A"]!
    // T1: власник знижує видавця до перегляду задач — без COMMIT
    await begin(first, "root", {
      action: "administerRights",
      object: ASSIGNMENTS,
      root: assignment,
    })
    await first.query(
      `UPDATE public.${ASSIGNMENTS} SET archetype = $2 WHERE id = $1`,
      [assignment, TASK_VIEWER_ID]
    )
    // T2: прийняття без `await` — мусить стати на замок T1
    const pending = (async () => {
      await begin(second, "invitee")
      return second.query("SELECT simetra.invitation_accept($1) AS r", [
        issued.hash,
      ])
    })()
    let answer: unknown
    try {
      await waitForLock(observer, pid)
      await first.query("COMMIT")
      answer = (await pending).rows[0]!.r
      await second.query("COMMIT")
    } finally {
      // Шлях збою: друга сесія не висить на замку першої після тесту
      await first.query("ROLLBACK").catch(() => undefined)
      await pending.catch(() => undefined)
      await second.query("ROLLBACK").catch(() => undefined)
    }
    expect(answer).toEqual({ outcome: "failed", reason: "issuer" })
    const state = await observer.query(
      `SELECT (SELECT user_id FROM public.${MEMBER} WHERE id = $1) AS user_id,
              (SELECT count(*)::int FROM simetra.invitations WHERE member = $1) AS invitations,
              (SELECT array_agg(event || '/' || coalesce(reason, '') ORDER BY seq) FROM simetra.invitation_journal WHERE member = $1) AS journal`,
      [ids["owner-pending@A"]]
    )
    expect(state.rows).toEqual([
      { user_id: null, invitations: 0, journal: ["issued/", "failed/issuer"] },
    ])
  }, 30_000)
})
