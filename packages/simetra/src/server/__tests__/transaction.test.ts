import {
  CommandFailure,
  PINNED_SESSION_SETTINGS,
  diagnosticEventSchema,
  runtimeCatalogSchema,
  type CommandError,
  type CommandResult,
  type Operation,
} from "simetra/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createCommandRuntime } from "../runtime"
import { CallJournal, inCall } from "../call-scope"
import {
  inTransaction as transaction,
  readSetupStatement,
} from "../db-transaction"
import {
  NO_CLAIMS,
  runAfterCommit,
  type ClaimsText,
  type RuntimeState,
} from "../transaction"
import {
  batchesOf,
  databaseError,
  recordingSink,
  shape,
  recordsOf,
  shapesOf,
} from "./diagnostics-support"
import { fakeDatabase, failureOf, type Answer } from "./fake-database"
import {
  COMPANY,
  PAGE,
  pageCatalog,
  ID,
  OTHER,
  catalog,
  branch,
  client,
  commandObject,
  organization,
  rightsRole,
} from "./fixtures"
import {
  BRANCH,
  CLIENT,
  EPOCH,
  COMMIT,
  CREATE_ROOT,
  MEMBER_ROW,
  ORGANIZATION,
  ROOT,
  OPEN,
  admitCreate,
  BEGIN,
  CURRENT_USER,
  ROLE,
  commandClaims,
  statementTimeout,
  RIGHTS,
  ROLLBACK,
  SAVE,
  answer,
  call,
  context,
  coreRow,
  create,
  createCall,
  createOrganization,
  fieldSave,
  generatedIds,
  HARNESS_EPOCH,
  pinnedSetting,
  rootResult,
  session,
  setup,
  setupRoots,
  type Override,
} from "./harness"

const VERSION_EPOCH = "e".repeat(64)

describe("command transaction", () => {
  it("runs a create as the exact statement sequence", async () => {
    // Епоха — після запису ядра, у тій самій транзакції (`docs/architecture/client-write.md` «Версія рядка»).
    const { db, runtime } = await setup((text) =>
      text === EPOCH.text ? { rows: [{ epoch: VERSION_EPOCH }] } : undefined
    )
    const result = await runtime.run(session, create)
    expect(db.calls).toEqual([
      ...OPEN,
      context("create", "client", ID),
      createCall,
      EPOCH,
      COMMIT,
      { release: false },
    ])
    expect(result).toEqual({
      operations: [
        {
          row: { ref: ID, version: 1, code: "A", company: COMPANY },
          previousVersion: null,
          writtenVersion: 1,
        },
      ],
      changes: [
        {
          object: CLIENT,
          scopeKind: client.scopeKindId,
          scope: COMPANY,
          id: ID,
          version: 1,
          operation: "create",
        },
      ],
      epoch: VERSION_EPOCH,
    })
  })

  it.each<[string, Record<string, unknown>[]]>([
    ["a value that is not 64 hex", [{ epoch: "not-hex" }]],
    ["no row", []],
    // Немає рядка `simetra.version_epoch`: функція відповідає `NULL`.
    ["null: the database has no epoch row", [{ epoch: null }]],
  ])(
    "fails with command.internal and rolls back when the epoch is %s",
    async (_, rows) => {
      const log = recordingSink()
      const { db, runtime } = await setup(
        (text) => (text === EPOCH.text ? { rows } : undefined),
        { diagnostics: log }
      )
      expect(await failureOf(runtime.run(session, create))).toEqual({
        fate: "not_applied",
        code: "command.internal",
      })
      expect(db.calls).not.toContainEqual(COMMIT)
      expect(shapesOf(log)).toContainEqual(
        expect.objectContaining({ name: "runtime.database-error" })
      )
    }
  )

  it.each<[string, Override]>([
    [
      "a database error on the epoch read",
      (text) =>
        text === EPOCH.text
          ? { error: { code: "XX000", message: "epoch failed" } }
          : undefined,
    ],
    [
      "an epoch that is not 64 hex",
      (text) =>
        text === EPOCH.text ? { rows: [{ epoch: "not-hex" }] } : undefined,
    ],
    [
      "no epoch row in the database",
      (text) => (text === EPOCH.text ? { rows: [{ epoch: null }] } : undefined),
    ],
  ])(
    "rolls back the written phase when the epoch step fails: %s",
    async (_, answer) => {
      // Епоху читають після записів: її відмова мусить відкотити записане,
      // а не зафіксувати запис і віддати клієнтові `command.internal`.
      const { db, runtime } = await setup(answer)
      expect(await failureOf(runtime.run(session, create))).toEqual({
        fate: "not_applied",
        code: "command.internal",
      })
      expect(db.calls).toEqual([
        ...OPEN,
        context("create", "client", ID),
        createCall,
        EPOCH,
        ROLLBACK,
        { release: false },
      ])
    }
  )

  it("runs a batch of two phases with one row per operation", async () => {
    const { db, runtime } = await setup((text) =>
      text.includes("mark_deletion")
        ? { rows: [{ r: coreRow(OTHER, 4) }] }
        : text.endsWith("AS r")
          ? { rows: [{ r: coreRow(ID, 3) }] }
          : undefined
    )
    const result = await runtime.run(session, [
      {
        action: "update",
        object: CLIENT,
        id: ID,
        expectedVersion: 2,
        values: { code: "A" },
      },
      {
        action: "markDeletion",
        object: CLIENT,
        id: OTHER,
        expectedVersion: 3,
        mark: true,
      },
    ])
    expect(db.calls).toEqual([
      ...OPEN,
      context("update", "client", ID),
      call("client_save", SAVE, [
        JSON.stringify({ id: ID, code: "A" }),
        "2",
        null,
      ]),
      context("markDeletion", "client", OTHER),
      call("client_mark_deletion", "$1::uuid, $2::bigint, $3::boolean", [
        OTHER,
        "3",
        "true",
      ]),
      EPOCH,
      COMMIT,
      { release: false },
    ])
    expect(result.operations.map(({ row: r }) => [r!.ref, r!.version])).toEqual(
      [
        [ID, 3],
        [OTHER, 4],
      ]
    )
    expect(result.changes.map((c) => [c.id, c.operation])).toEqual([
      [ID, "update"],
      [OTHER, "markDeletion"],
    ])
  })

  // ADR-0096: база змінених полів — третім аргументом ядра, фізичними
  // колонками й тим самим кодуванням, що й `p_item`, без ключа таблиці.
  it("passes expectedValues of an update as p_expected_values", async () => {
    const { db, runtime } = await setup((text) =>
      text.endsWith("AS r")
        ? { rows: [{ r: fieldSave(coreRow(ID, 3), 2) }] }
        : undefined
    )
    await runtime.run(session, {
      action: "update",
      object: CLIENT,
      id: ID,
      expectedVersion: 2,
      values: { code: "B", extra: { n: 2 } },
      expectedValues: { code: "A", extra: { n: 1 } },
    })
    expect(db.calls).toEqual([
      ...OPEN,
      context("update", "client", ID),
      call("client_save", SAVE, [
        JSON.stringify({ id: ID, code: "B", extra: { n: 2 } }),
        "2",
        JSON.stringify({ code: "A", extra: { n: 1 } }),
      ]),
      EPOCH,
      COMMIT,
      { release: false },
    ])
  })

  // Епоха викликача (`docs/architecture/server-command.md` «Кроки команди»,
  // крок 7): судить наявність `expectedVersion`, а не дія.
  describe("versionEpoch of the caller", () => {
    const FOREIGN = "c".repeat(64)
    const versioned: Operation = {
      action: "delete",
      object: CLIENT,
      id: OTHER,
      expectedVersion: 2,
    }
    // Дія, що версію нести може, але бере її з ланцюга пакета після `create`.
    const chained: Operation = {
      action: "update",
      object: CLIENT,
      id: ID,
      expectedVersion: undefined,
      values: { code: "B" },
    }
    const refusal = {
      code: "command.conflict",
      reason: "version",
      object: CLIENT,
      fate: "not_applied",
    }

    it.each<[string, Operation | Operation[]]>([
      ["an operation", versioned],
      ["a batch where only the second has it", [create, versioned]],
      // Звірка за полями номера не порівнює, та епоху судять однаково.
      [
        "an update checked by its fields",
        {
          action: "update",
          object: CLIENT,
          id: ID,
          expectedVersion: 2,
          values: { code: "B" },
          expectedValues: { code: "A" },
        },
      ],
    ])(
      "a foreign epoch with expectedVersion rolls back after the phases: %s",
      async (_, input) => {
        const { db, runtime } = await setup()
        expect(
          await failureOf(
            runtime.run(session, input, { versionEpoch: FOREIGN })
          )
        ).toEqual(refusal)
        expect(db.calls.slice(-3)).toEqual([
          EPOCH,
          ROLLBACK,
          { release: false },
        ])
      }
    )

    it.each<[string, Operation | Operation[], string | undefined]>([
      ["the epoch of the database", versioned, HARNESS_EPOCH],
      ["no epoch", versioned, undefined],
      ["a foreign epoch without expectedVersion", create, FOREIGN],
      [
        "a foreign epoch with an update that has no expectedVersion of its own",
        [create, chained],
        FOREIGN,
      ],
    ])("commits: %s", async (_, input, versionEpoch) => {
      const { db, runtime } = await setup()
      await runtime.run(session, input, { versionEpoch })
      expect(db.calls).toContainEqual(COMMIT)
    })
  })

  // «Після» — версія з відповіді ядра власної фази. Версії відповідей різні,
  // тож зсув позицій чи версія «до» на її місці видні.
  describe("writtenVersion of the result", () => {
    const operation = (action: string, id: string, rest: object = {}) =>
      ({
        action,
        object: CLIENT,
        id,
        expectedVersion: 2,
        ...rest,
      }) as Operation
    const written: Record<string, number> = { [ID]: 61, [OTHER]: 72 }
    const cores: Override = (text, params) => {
      if (!text.endsWith("AS r")) return undefined
      const id = text.includes('"client_save"')
        ? (JSON.parse(params[0]!) as { id: string }).id
        : params[0]!
      const row = coreRow(id, written[id]!)
      const byFields = text.includes('"client_save"') && params[2] !== null
      return { rows: [{ r: byFields ? fieldSave(row, 41) : row }] }
    }

    it("each position has the version its own phase left", async () => {
      const { runtime } = await setup(cores)
      const result = await runtime.run(session, [
        operation("update", OTHER, {
          values: { code: "B" },
          expectedValues: { code: "A" },
        }),
        operation("markDeletion", ID, { mark: true }),
      ])
      expect(result.operations.map((o) => o.writtenVersion)).toEqual([72, 61])
      expect(result.operations.map((o) => o.previousVersion)).toEqual([41, 2])
    })

    // Рядок і обидві версії елемента — однієї операції: літерали різні в
    // кожній позиції, тож зсув чи обмін сусідніх видно.
    it("an element joins the row and both versions of its own operation", async () => {
      const { runtime } = await setup(cores)
      const result = await runtime.run(session, [
        create,
        operation("update", OTHER, {
          values: { code: "B" },
          expectedValues: { code: "A" },
        }),
        operation("delete", OTHER, { expectedVersion: 72 }),
      ])
      expect(
        result.operations.map(({ row, ...versions }) => ({
          ref: row!.ref,
          ...versions,
        }))
      ).toEqual([
        { ref: ID, previousVersion: null, writtenVersion: 61 },
        { ref: OTHER, previousVersion: 41, writtenVersion: 72 },
        { ref: OTHER, previousVersion: 72, writtenVersion: null },
      ])
    })

    it("a create has it, a delete has none", async () => {
      const { runtime } = await setup(cores)
      const result = await runtime.run(session, [
        create,
        operation("delete", OTHER),
      ])
      expect(result.operations.map((o) => o.writtenVersion)).toEqual([61, null])
      // Набір змін версію видаленого рядка несе далі.
      expect(result.changes.map((c) => c.version)).toEqual([61, 72])
    })
  })

  // «До» — версія рядка під замком першої фази (`docs/architecture/posting.md`
  // «Версія «до»»): за полями її знає лише ядро, на решті шляхів — T3.
  describe("previousVersion of the result", () => {
    const update = (id: string, extra: object = {}): Operation => ({
      action: "update",
      object: CLIENT,
      id,
      expectedVersion: 2,
      values: { code: "B" },
      ...extra,
    })
    const byFields = (id: string) =>
      update(id, { expectedValues: { code: "A" } })
    /** `save` відповідає рядком свого ключа; версія «до» — за ключем. */
    const saveOf =
      (previous: Record<string, number>): Override =>
      (text, params) => {
        if (!text.includes('"client_save"')) return undefined
        const { id } = JSON.parse(params[0]!) as { id: string }
        const saved = coreRow(id, 90)
        return {
          rows: [
            { r: params[2] === null ? saved : fieldSave(saved, previous[id]!) },
          ],
        }
      }

    it("a batch of two updates by fields: each position has the version of its own row", async () => {
      const { runtime } = await setup(saveOf({ [ID]: 41, [OTHER]: 52 }))
      const result = await runtime.run(session, [byFields(ID), byFields(OTHER)])
      expect(result.operations.map((o) => o.previousVersion)).toEqual([41, 52])
      // Обгортка далі фази не йде.
      expect(result.operations.map(({ row }) => row)).toEqual([
        { ref: ID, version: 90, code: "A", company: COMPANY },
        { ref: OTHER, version: 90, code: "A", company: COMPANY },
      ])
      expect(result.changes.map((c) => [c.id, c.version, c.scope])).toEqual([
        [ID, 90, COMPANY],
        [OTHER, 90, COMPANY],
      ])
    })

    it("an update by version gives the version it sent", async () => {
      const { runtime } = await setup(saveOf({}))
      const result = await runtime.run(session, update(ID))
      expect(result.operations.map((o) => o.previousVersion)).toEqual([2])
    })

    it("an inheriting update gives the version the earlier operation left", async () => {
      const { runtime } = await setup(saveOf({}))
      const result = await runtime.run(session, [
        update(ID),
        { ...update(ID), expectedVersion: undefined } as Operation,
      ])
      expect(result.operations.map((o) => o.previousVersion)).toEqual([2, 90])
    })

    it("a create after another operation of the same key is still null", async () => {
      const { runtime } = await setup(saveOf({}))
      const result = await runtime.run(session, [update(ID), create])
      expect(result.operations.map((o) => o.previousVersion)).toEqual([2, null])
    })

    // Старий `save` у базі (голий рядок) чи обгортка без версії: запасне
    // значення сховало б чужу зміну, тож лише відкат.
    it.each<[string, string]>([
      ["a bare row", coreRow(ID, 3)],
      ["a wrapper without the version", `{"row":${coreRow(ID, 3)}}`],
      [
        "a wrapper with a null version",
        `{"row":${coreRow(ID, 3)},"previousVersion":null}`,
      ],
      [
        "a wrapper with a version that is not an integer",
        `{"row":${coreRow(ID, 3)},"previousVersion":"x"}`,
      ],
      [
        "a wrapper with a version past the safe range",
        `{"row":${coreRow(ID, 3)},"previousVersion":"9007199254740993"}`,
      ],
      ["a wrapper without the row", `{"previousVersion":"2"}`],
    ])("rolls back an update by fields answered with %s", async (_, r) => {
      const { db, runtime, log } = await setup((text) =>
        text.includes('"client_save"') ? { rows: [{ r }] } : undefined
      )
      expect(await failureOf(runtime.run(session, byFields(ID)))).toEqual({
        fate: "not_applied",
        code: "command.internal",
      })
      expect(db.calls).toContainEqual(ROLLBACK)
      expect(db.calls).not.toContainEqual(COMMIT)
      // Текст — частина контракту: він каже операторові, що робити.
      const causes = recordsOf(log).map(({ cause }) => cause?.message ?? "")
      expect(causes).toContainEqual(
        expect.stringMatching(
          /^runtime\.save-shape-mismatch: .*Catalog\.Client.*Apply the metadata.*restart the hosts/
        )
      )
      expect(causes.join()).not.toContain(COMPANY)
    })

    // Типовий приймач тексту причини не пише, тож без коду оператор не
    // відрізнив би базу від іншої збірки від решти аномалій.
    it.each<[string, Operation, string, { code?: string }]>([
      [
        "a save function of another build",
        byFields(ID),
        coreRow(ID, 3),
        { code: "runtime.save-shape-mismatch" },
      ],
      ["any other anomaly", update(ID), fieldSave(coreRow(ID, 3), 2), {}],
    ])(
      "the default journal names the code only for its cause: %s",
      async (_, operation, r, code) => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {})
        try {
          const { runtime } = await setup(
            (text) =>
              text.includes('"client_save"') ? { rows: [{ r }] } : undefined,
            { diagnostics: undefined }
          )
          expect(await failureOf(runtime.run(session, operation))).toEqual({
            fate: "not_applied",
            code: "command.internal",
          })
          const lines = error.mock.calls.map(([line]) => String(line))
          const events = lines.map((line) =>
            diagnosticEventSchema.parse(JSON.parse(line))
          )
          expect(events.map(({ name }) => name)).toEqual([
            "runtime.database-error",
            "runtime.call",
          ])
          const { code: found, database } = events[0]!
          expect({ code: found, database }).toEqual({ ...code, database: {} })
          // Межа виклику причини не називає: її код — той, що пішов назовні.
          expect(events[1]!.code).toBe("command.internal")
          for (const hidden of [
            COMPANY,
            "Catalog.Client",
            "Apply the metadata",
          ])
            expect(lines.join()).not.toContain(hidden)
        } finally {
          error.mockRestore()
        }
      }
    )

    it("rolls back an update by version answered with the wrapper", async () => {
      const { db, runtime } = await setup((text) =>
        text.includes('"client_save"')
          ? { rows: [{ r: fieldSave(coreRow(ID, 3), 2) }] }
          : undefined
      )
      expect(await failureOf(runtime.run(session, update(ID)))).toEqual({
        fate: "not_applied",
        code: "command.internal",
      })
      expect(db.calls).not.toContainEqual(COMMIT)
    })
  })

  it("calls delete with the id and the version", async () => {
    const { db, runtime } = await setup()
    const result = await runtime.run(session, {
      action: "delete",
      object: CLIENT,
      id: ID,
      expectedVersion: 5,
    })
    expect(db.calls).toEqual([
      ...OPEN,
      context("delete", "client", ID),
      call("client_delete", "$1::uuid, $2::bigint", [ID, "5"]),
      EPOCH,
      COMMIT,
      { release: false },
    ])
    // Ядро відповіло рядком версії 1: «до» — звірена версія з дроту.
    expect(result.operations.map((o) => o.previousVersion)).toEqual([5])
  })

  // Р-D1-11: перехід публікації — окрема функція ядра з дією-іменем, а
  // `Change.operation` несе саме `publish`/`unpublish` (точка переходу для D4).
  it.each(["publish", "unpublish"] as const)(
    "calls %s with the id and the version and reports it in the change",
    async (action) => {
      const { db, runtime } = await setup(
        (text) =>
          text.endsWith("AS r") ? { rows: [{ r: coreRow(ID, 6) }] } : undefined,
        { catalog: pageCatalog }
      )
      const result = await runtime.run(session, {
        action,
        object: PAGE,
        id: ID,
        expectedVersion: 5,
      })
      // Рядок відповіді — вже версія 6: «до» — звірена версія з дроту.
      expect(result.operations.map((o) => o.previousVersion)).toEqual([5])
      expect(result.operations.map((o) => o.writtenVersion)).toEqual([6])
      expect(db.calls).toEqual([
        ...OPEN,
        context(action, "page", ID),
        call(`page_${action}`, "$1::uuid, $2::bigint", [ID, "5"]),
        EPOCH,
        COMMIT,
        { release: false },
      ])
      expect(result.changes.map((c) => [c.id, c.operation])).toEqual([
        [ID, action],
      ])
    }
  )

  it("refuses publish on an object without the conditional public read", async () => {
    const { runtime } = await setup()
    expect(
      await failureOf(
        runtime.run(session, {
          action: "publish",
          object: CLIENT,
          id: ID,
          expectedVersion: 5,
        })
      )
    ).toMatchObject({ code: "command.invalid" })
  })

  it("sets administerRights and a NULL version on a rights catalog create", async () => {
    const { db, runtime } = await setup()
    const result = await runtime.run(session, {
      action: "create",
      object: RIGHTS,
      id: ID,
      values: { code: "R" },
    })
    expect(db.calls).toEqual([
      ...OPEN,
      context("administerRights", "rights_role", ID),
      call("rights_role_save", SAVE, [
        JSON.stringify({ id: ID, code: "R" }),
        null,
        null,
      ]),
      EPOCH,
      COMMIT,
      { release: false },
    ])
    // Нескоуплений об'єкт — без скоупу в наборі змін.
    expect(result.changes).toEqual([
      { object: RIGHTS, id: ID, version: 1, operation: "create" },
    ])
    expect(rightsRole.scopeColumn).toBeUndefined()
  })

  it.each<[string, unknown, string | undefined]>([
    [
      "create with expectedVersion",
      { ...create, expectedVersion: 1 },
      undefined,
    ],
    [
      "delete without expectedVersion",
      { action: "delete", object: CLIENT, id: ID },
      "expectedVersion",
    ],
    [
      // Правило версії в пакеті (`docs/architecture/posting.md` «Операції й
      // пакет»): операція без версії й без попередньої операції над ключем —
      // `command.invalid` без шляху.
      "update without expectedVersion",
      { ...create, action: "update" },
      undefined,
    ],
    [
      "markDeletion without mark",
      { action: "markDeletion", object: CLIENT, id: ID, expectedVersion: 1 },
      "mark",
    ],
    [
      "delete without id",
      { action: "delete", object: CLIENT, expectedVersion: 1 },
      // Ключ запису в шляху — `keyName` (`docs/architecture/data-read.md`
      // «Дві форми»), не структурне `id`.
      "ref",
    ],
    [
      "an action outside the operations",
      { ...create, action: "administerRights" },
      "action",
    ],
    ["an unknown key", { ...create, extra: 1 }, undefined],
    ["an id that is not a UUID", { ...create, id: "x" }, "ref"],
    ["an object as a string", { ...create, object: "Client" }, "object"],
    ["an empty batch", [], undefined],
    [
      "an unknown object",
      { ...create, object: { kind: "Catalog", name: "Nope" } },
      "object",
    ],
    [
      "an operation the catalog lacks",
      { action: "delete", object: RIGHTS, id: ID, expectedVersion: 1 },
      "action",
    ],
    [
      "an invalid value",
      { ...create, values: { code: "far too long code" } },
      "code",
    ],
    [
      "a key outside the grant",
      {
        action: "update",
        object: CLIENT,
        id: ID,
        expectedVersion: 1,
        values: { company: COMPANY },
      },
      "company",
    ],
  ])("rejects %s before the port", async (_, input, path) => {
    const { db, runtime } = await setup()
    const error = await failureOf(runtime.run(session, input as Operation))
    expect(error.code).toBe("command.invalid")
    if (path !== undefined) expect(error.path).toBe(path)
    expect(db.calls).toEqual([])
  })

  it("rejects without a user before any phase", async () => {
    const { db, runtime } = await setup((text) =>
      text.includes("current_user_id")
        ? { rows: [{ user_id: null }] }
        : undefined
    )
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.unauthenticated",
    })
    expect(db.calls).toEqual([...OPEN, ROLLBACK, { release: false }])
  })

  it.each(["40001", "40P01"])(
    "retries %s from step 1 on a copy of the input",
    async (code) => {
      let calls = 0
      const input = {
        ...create,
        values: { ...create.values, extra: { n: 1 } },
      }
      const { db, runtime } = await setup((text) => {
        if (!text.endsWith("AS r") || calls++ > 0) return undefined
        // Викликач змінює вхід між спробами: повтор цього не бачить.
        input.values.extra.n = 2
        return { error: { code, message: "retry" } }
      })
      await runtime.run(session, input)
      const item = JSON.stringify({
        id: ID,
        code: "A",
        company_id: COMPANY,
        extra: { n: 1 },
      })
      const phase = [
        context("create", "client", ID),
        call("client_save", SAVE, [item, null, null]),
      ]
      expect(db.calls).toEqual([
        ...OPEN,
        ...phase,
        ROLLBACK,
        { release: false },
        ...OPEN,
        ...phase,
        EPOCH,
        COMMIT,
        { release: false },
      ])
    }
  )

  it("gives command.retry-exhausted after the last failed attempt", async () => {
    const { db, runtime } = await setup((text) =>
      text.endsWith("AS r")
        ? { error: { code: "40001", message: "retry" } }
        : undefined
    )
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.retry-exhausted",
    })
    const attempt = [
      ...OPEN,
      context("create", "client", ID),
      createCall,
      ROLLBACK,
      { release: false },
    ]
    expect(db.calls).toEqual([...attempt, ...attempt, ...attempt])
  })

  // Тег `≠ COMMIT` доводить, що якийсь оператор упав, а стан з'єднання
  // невідомий: знищення, не повернення в пул.
  it("fails when COMMIT answers ROLLBACK and destroys the connection", async () => {
    let commits = 0
    // Перший `COMMIT` — транзакція створення рантайму.
    const { db, runtime, log } = await setup((text) =>
      text === "COMMIT" && commits++ > 0 ? { command: "ROLLBACK" } : undefined
    )
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.internal",
    })
    expect(db.calls).toEqual([
      ...OPEN,
      context("create", "client", ID),
      createCall,
      EPOCH,
      COMMIT,
      { release: true },
    ])
    expect(shapesOf(log)).toContainEqual(
      expect.objectContaining({ name: "runtime.database-error" })
    )
  })

  // Приймач отримує пакет після долі з'єднання й поза кадром команди, тож
  // `run` з нього — звичайна нова команда, а не `command.nested`.
  it("a sink that calls run after a COMMIT failure starts a regular new command", async () => {
    let commits = 0
    // Перший `COMMIT` — транзакція створення рантайму.
    const { db, runtime, log } = await setup((text) =>
      text === "COMMIT" && commits++ === 1
        ? {
            error: Object.assign(new Error("read ECONNRESET"), {
              code: "ECONNRESET",
            }),
          }
        : undefined
    )
    const nested: Promise<unknown>[] = []
    log.mockImplementation(() => {
      if (nested.length === 0) {
        nested.push(
          runtime.run(session, create).catch((error: unknown) => error)
        )
      }
    })
    expect(await failureOf(runtime.run(session, create))).toEqual({
      code: "command.unavailable",
      fate: "unknown",
    })
    const [again] = (await Promise.all(nested)) as CommandResult[]
    expect(again!.operations.map(({ row }) => row)).toEqual([
      { ref: ID, version: 1, code: "A", company: COMPANY },
    ])
    expect(
      db.calls.filter((c) => "text" in c && c.text === "COMMIT")
    ).toHaveLength(2)
  })

  // Запобіжники бази судять кінцевий стан, тож їхня відмова приходить
  // відповіддю на `COMMIT`; T3 лише мапить її (П4 §6.12).
  it("maps a guard refusal answered at COMMIT", async () => {
    let commits = 0
    // Перший `COMMIT` — транзакція створення рантайму.
    const { db, runtime } = await setup((text) =>
      text === "COMMIT" && commits++ > 0
        ? {
            error: {
              code: "42501",
              message: "command.forbidden",
              detail: "escalation",
            },
          }
        : undefined
    )
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.forbidden",
      reason: "escalation",
    })
    expect(db.calls).toEqual([
      ...OPEN,
      context("create", "client", ID),
      createCall,
      EPOCH,
      COMMIT,
      ROLLBACK,
      { release: false },
    ])
    expect(db.calls.filter((c) => "release" in c)).toHaveLength(1)
  })

  // Відмова `connect()` — з'єднання немає (спека П4 §6.10): `command.unavailable`, а
  // оригінал іде в журнал, інакше вада під нею зникла б.
  it("maps connect failure and logs the original error", async () => {
    const raw = new Error("ECONNREFUSED")
    const { db, runtime, log } = await setup(undefined, {}, raw)
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.unavailable",
    })
    expect(db.calls).toEqual([{ connect: true }])
    expect(batchesOf(log)).toEqual([[databaseError(raw)]])
  })

  // Спека П4 §6.10: до `COMMIT` помилка без SQLSTATE, яку порт не назвав утратою
  // з'єднання, — вада драйвера чи T3: `command.internal` з журналом; з'єднання
  // однаково знищується — довіри до нього немає.
  it("maps a statement error without SQLSTATE to command.internal, destroys the connection and logs it", async () => {
    const raw = new TypeError("driver bug")
    const { db, runtime, log } = await setup((text) =>
      text.endsWith("AS r") ? { error: raw } : undefined
    )
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.internal",
    })
    expect(db.calls).toEqual([
      ...OPEN,
      context("create", "client", ID),
      createCall,
      { release: true },
    ])
    expect(batchesOf(log)).toEqual([[databaseError(raw)]])
  })

  it("maps a Node network error before COMMIT to command.unavailable and destroys the connection", async () => {
    const raw = Object.assign(new Error("read ECONNRESET"), {
      code: "ECONNRESET",
    })
    const { db, runtime, log } = await setup((text) =>
      text.endsWith("AS r") ? { error: raw } : undefined
    )
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.unavailable",
    })
    expect(db.calls.at(-1)).toEqual({ release: true })
    expect(batchesOf(log)).toEqual([[databaseError(raw)]])
  })

  // Доля транзакції вже вирішена: виняток звільнення — лише журнал.
  it("keeps the result when release after a successful COMMIT throws and logs it", async () => {
    const { db, runtime, log } = await setup()
    const thrown = new Error(
      "Release called on client which has already been released"
    )
    const connect = db.database.connect.bind(db.database)
    db.database.connect = async () => {
      const client = await connect()
      return {
        query: client.query.bind(client),
        release(destroy) {
          client.release(destroy)
          if (destroy !== true) throw thrown
        },
      }
    }
    const result = await runtime.run(session, create)
    expect(result.operations.map(({ row }) => row)).toEqual([
      { ref: ID, version: 1, code: "A", company: COMPANY },
    ])
    expect(db.calls.at(-1)).toEqual({ release: false })
    expect(batchesOf(log)).toEqual([
      [shape("runtime.release-error", { attempt: 1, error: thrown })],
    ])
  })

  // `referenced` на `COMMIT` (спека П4 §6.10): відкладений FK після видалення не називає чужого
  // об'єкта й реквізиту.
  it("maps a deferred 23503 on COMMIT after a delete to command.invalid referenced", async () => {
    let commits = 0
    const { runtime } = await setup((text) =>
      text === COMMIT.text && commits++ > 0
        ? {
            error: {
              code: "23503",
              message: "fk",
              table: "client",
              constraint: "client_company_fkey",
            },
          }
        : undefined
    )
    expect(
      await failureOf(
        runtime.run(session, {
          action: "delete",
          object: CLIENT,
          id: ID,
          expectedVersion: 5,
        })
      )
    ).toEqual({
      fate: "not_applied",
      code: "command.invalid",
      reason: "referenced",
      object: CLIENT,
    })
  })

  it("destroys a lost connection", async () => {
    const { db, runtime } = await setup((text) =>
      text.endsWith("AS r")
        ? { error: { code: "57P01", message: "terminating" } }
        : undefined
    )
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.unavailable",
    })
    expect(db.calls).toEqual([
      ...OPEN,
      context("create", "client", ID),
      createCall,
      { release: true },
    ])
  })

  it("sends only ROLLBACK after the first database error", async () => {
    let contexts = 0
    const raw = { code: "XX000", message: "secret row data" }
    const { db, runtime, log } = await setup((text) =>
      text.includes("simetra.command") && contexts++ === 0
        ? { error: raw }
        : undefined
    )
    const error = await failureOf(
      runtime.run(session, [create, { ...create, id: OTHER }])
    )
    expect(error).toEqual({ fate: "not_applied", code: "command.internal" })
    // Пара неподільна: виклик ядра після відмови контексту не йде в порт.
    expect(db.calls).toEqual([
      ...OPEN,
      context("create", "client", ID),
      ROLLBACK,
      { release: false },
    ])
    expect(shapesOf(log)).toContainEqual(databaseError(raw))
  })

  it.each([
    ["an undecodable row", { r: "not json" }],
    ["a row without r", {}],
    // Скоуп звичайного ядра обов'язковий; виняток — лише рядок членства ядра кореня.
    ["a row without its scope", { r: JSON.stringify({ id: ID, version: 1 }) }],
  ])("decodes the row before COMMIT and logs %s", async (_, row) => {
    const { db, runtime, log } = await setup((text) =>
      text.endsWith("AS r") ? { rows: [row] } : undefined
    )
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.internal",
    })
    expect(db.calls).toEqual([
      ...OPEN,
      context("create", "client", ID),
      createCall,
      ROLLBACK,
      { release: false },
    ])
    expect(batchesOf(log)).toEqual([
      [
        {
          name: "runtime.database-error",
          attempt: 1,
          database: {},
          cause: expect.objectContaining({ kind: "exception" }),
        },
      ],
    ])
  })

  it("logs an unexpected exception as command.internal", async () => {
    const boom = new Error("boom")
    const { db, runtime, log } = await setup((text) =>
      text.includes("current_user_id")
        ? {
            rows: [
              new Proxy(
                {},
                {
                  get() {
                    throw boom
                  },
                }
              ),
            ],
          }
        : undefined
    )
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.internal",
    })
    expect(db.calls).toEqual([...OPEN, ROLLBACK, { release: false }])
    expect(batchesOf(log)).toEqual([[databaseError(boom)]])
  })

  it("puts the row id as the scope of a scope root", async () => {
    // У кореня скоупу колонка скоупу — ключ, тож рядок ядра не має окремої.
    const root = commandObject({
      name: "Company",
      table: "company",
      scopeColumn: "id",
    })
    const rootCatalog = { ...catalog, objects: [root] }
    const runtime = await createCommandRuntime({
      database: fakeDatabase({
        query: (text) =>
          text.endsWith("AS r")
            ? {
                rows: [
                  { r: JSON.stringify({ id: ID, version: 1, code: "A" }) },
                ],
              }
            : answer(text, rootCatalog),
      }).database,
      catalog: rootCatalog,
    })
    const result = await runtime.run(session, {
      action: "update",
      object: { kind: "Catalog", name: "Company" },
      id: ID,
      expectedVersion: 1,
      values: { code: "A" },
    })
    expect(result.changes).toEqual([
      {
        object: { kind: "Catalog", name: "Company" },
        scopeKind: root.scopeKindId,
        scope: ID,
        id: ID,
        version: 1,
        operation: "update",
      },
    ])
  })

  it("retries a 40001 on COMMIT", async () => {
    let commits = 0
    const { db, runtime } = await setup((text) =>
      text === "COMMIT" && commits++ === 1
        ? { error: { code: "40001", message: "retry" } }
        : undefined
    )
    await runtime.run(session, create)
    const phase = [context("create", "client", ID), createCall, EPOCH, COMMIT]
    expect(db.calls).toEqual([
      ...OPEN,
      ...phase,
      ROLLBACK,
      { release: false },
      ...OPEN,
      ...phase,
      { release: false },
    ])
  })

  it("drops the rows and changes of a failed attempt", async () => {
    let calls = 0
    const { runtime } = await setup((text) => {
      if (!text.endsWith("AS r")) return undefined
      calls++
      // Спроба 1: фаза 1 — версія 7, фаза 2 — 40001; спроба 2 — версії 2 і 3.
      if (calls === 1) return { rows: [{ r: coreRow(ID, 7) }] }
      if (calls === 2) return { error: { code: "40001", message: "retry" } }
      return { rows: [{ r: coreRow(calls === 3 ? ID : OTHER, calls - 1) }] }
    })
    const result = await runtime.run(session, [
      create,
      { ...create, id: OTHER },
    ])
    expect(result.operations.map(({ row: r }) => [r!.ref, r!.version])).toEqual(
      [
        [ID, 2],
        [OTHER, 3],
      ]
    )
    expect(result.changes.map((c) => [c.id, c.version])).toEqual([
      [ID, 2],
      [OTHER, 3],
    ])
    // Зайва позиція відкоченої спроби дала б відмову схеми вже після `COMMIT`.
    expect(result.operations.map((o) => o.previousVersion)).toEqual([
      null,
      null,
    ])
    expect(result.operations.map((o) => o.writtenVersion)).toEqual([2, 3])
  })

  it("destroys the connection when ROLLBACK fails", async () => {
    const { db, runtime } = await setup((text) =>
      text.endsWith("AS r")
        ? { error: { code: "23505", message: "dup" } }
        : text === "ROLLBACK"
          ? { error: { code: "XX000", message: "broken" } }
          : undefined
    )
    await failureOf(runtime.run(session, create))
    expect(db.calls).toEqual([
      ...OPEN,
      context("create", "client", ID),
      createCall,
      ROLLBACK,
      { release: true },
    ])
  })

  // У пакеті — об'єкт операції, що відмовила (`docs/architecture/data-read.md` «Дві форми»); помилка
  // бази — об'єкт знайденої таблиці, і на `COMMIT`, де фази немає.
  const rights = {
    action: "create",
    object: RIGHTS,
    id: OTHER,
    values: { code: "R" },
  } satisfies Operation
  const NOPE = { kind: "Catalog" as const, name: "Nope" }
  it.each<[string, unknown, Override, CommandError]>([
    [
      "a value of the second operation",
      [create, { ...rights, values: { code: 1 } }],
      () => undefined,
      {
        code: "command.invalid",
        path: "code",
        pathKind: "attribute",
        object: RIGHTS,
      },
    ],
    [
      "a schema refusal of the second operation's key",
      [create, { ...rights, id: "x" }],
      () => undefined,
      {
        code: "command.invalid",
        path: "ref",
        pathKind: "structural",
        object: RIGHTS,
      },
    ],
    [
      // Об'єкта немає в каталозі: шлях лишається структурним (`id`, не
      // `keyName`), без `object`, тож операцію називає індекс пакета.
      "a schema refusal of an operation of an unknown object",
      [create, { ...rights, object: NOPE, id: "x" }],
      () => undefined,
      { code: "command.invalid", path: "1.id", pathKind: "structural" },
    ],
    [
      "a database error in the second phase",
      [create, rights],
      (text) =>
        text.includes("rights_role_save")
          ? { error: { code: "23502", table: "rights_role", column: "code" } }
          : undefined,
      {
        code: "command.constraint",
        kind: "notNull",
        attributes: ["code"],
        path: "code",
        pathKind: "attribute",
        object: RIGHTS,
      },
    ],
    [
      "a deferred constraint at COMMIT",
      [create, rights],
      (text) =>
        text === "COMMIT"
          ? { error: { code: "23502", table: "client", column: "code" } }
          : undefined,
      {
        code: "command.constraint",
        kind: "notNull",
        attributes: ["code"],
        path: "code",
        pathKind: "attribute",
        object: CLIENT,
      },
    ],
  ])("names the object of %s", async (_, input, override, expected) => {
    // Створення рантайму теж шле `COMMIT`: відповідь кейсу — лише на виклик.
    let live = false
    const { runtime } = await setup((text, params) =>
      live ? override(text, params) : undefined
    )
    live = true
    expect(await failureOf(runtime.run(session, input as Operation[]))).toEqual(
      { ...expected, fate: "not_applied" }
    )
  })
})

describe("scope root creation", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const rootCall = (item: unknown, member: string | null, id: string | null) =>
    call("organization_create_root", CREATE_ROOT, [
      JSON.stringify(item),
      member,
      id,
    ])

  it("creates a tenant root as the exact statement sequence", async () => {
    generatedIds(ROOT, MEMBER_ROW)
    const { db, runtime } = await setupRoots()
    const result = await runtime.run(session, createOrganization)
    expect(db.calls).toEqual([
      ...OPEN,
      context("create", "organization", ROOT),
      rootCall(
        { id: ROOT, code: "A" },
        JSON.stringify({ title: "T" }),
        MEMBER_ROW
      ),
      EPOCH,
      COMMIT,
      { release: false },
    ])
    expect(result).toEqual({
      operations: [
        {
          row: { ref: ROOT, version: 1, code: "A" },
          previousVersion: null,
          writtenVersion: 1,
        },
      ],
      changes: [
        {
          object: ORGANIZATION,
          scopeKind: organization.scopeKindId,
          scope: ROOT,
          id: ROOT,
          version: 1,
          operation: "create",
        },
      ],
      epoch: HARNESS_EPOCH,
    })
  })

  it("passes an empty creatorMember when the input has none", async () => {
    generatedIds(ROOT, MEMBER_ROW)
    const { db, runtime } = await setupRoots()
    await runtime.run(session, { action: "create", object: ORGANIZATION })
    expect(db.calls).toContainEqual(rootCall({ id: ROOT }, "{}", MEMBER_ROW))
  })

  it("operator model: NULL member arguments, an invisible root row as id and version", async () => {
    const ids = generatedIds(ROOT)
    const { db, runtime } = await setupRoots((text) =>
      text.includes("_create_root")
        ? { rows: [{ r: rootResult({ id: ROOT, version: "1" }, null) }] }
        : undefined
    )
    const result = await runtime.run(session, {
      action: "create",
      object: BRANCH,
      values: { code: "B" },
    })
    expect(db.calls).toContainEqual(
      call("branch_create_root", CREATE_ROOT, [
        JSON.stringify({ id: ROOT, code: "B" }),
        null,
        null,
      ])
    )
    expect(ids).toHaveBeenCalledTimes(1)
    expect(result.operations.map(({ row }) => row)).toEqual([
      { ref: ROOT, version: 1 },
    ])
    expect(result.changes).toEqual([
      {
        object: BRANCH,
        scopeKind: branch.scopeKindId,
        scope: ROOT,
        id: ROOT,
        version: 1,
        operation: "create",
      },
    ])
  })

  it.each<[string, unknown, string]>([
    ["an id in a root create", { ...createOrganization, id: ID }, "ref"],
    ["a create without an id", { ...create, id: undefined }, "ref"],
    [
      "tabularSections in a root create",
      { ...createOrganization, tabularSections: { lines: [] } },
      "tabularSections",
    ],
    [
      "creatorMember on a root without a creator",
      { action: "create", object: BRANCH, creatorMember: {} },
      "creatorMember",
    ],
    [
      "creatorMember outside a root",
      { ...create, creatorMember: {} },
      "creatorMember",
    ],
    [
      "creatorMember that is not an object",
      { ...createOrganization, creatorMember: [] },
      "creatorMember",
    ],
    [
      "the member key in creatorMember",
      { ...createOrganization, creatorMember: { ref: OTHER } },
      "creatorMember.ref",
    ],
    [
      "the member scope in creatorMember",
      { ...createOrganization, creatorMember: { org: OTHER } },
      "creatorMember.org",
    ],
    [
      "the member user in creatorMember",
      { ...createOrganization, creatorMember: { user: OTHER } },
      "creatorMember.user",
    ],
    [
      "an unknown key in creatorMember",
      { ...createOrganization, creatorMember: { nope: 1 } },
      "creatorMember.nope",
    ],
    [
      "an invalid creatorMember value",
      { ...createOrganization, creatorMember: { title: 1 } },
      "creatorMember.title",
    ],
  ])("rejects %s before the port", async (_, input, path) => {
    const { db, runtime } = await setupRoots()
    // `creatorMember.*` теж мапиться через об'єкт операції, не членства.
    expect(await failureOf(runtime.run(session, input as Operation))).toEqual({
      fate: "not_applied",
      code: "command.invalid",
      path,
      // Контейнери — структурні, `creatorMember.<ім'я>` — запис членства.
      pathKind: ["tabularSections", "creatorMember"].includes(path)
        ? "structural"
        : path.startsWith("creatorMember.")
          ? "creatorMember"
          : "attribute",
      object: (input as Operation).object,
    })
    expect(db.calls).toEqual([])
  })

  // Id генерує `run`, не спроба; повтор бере ті самі.
  it.each(["40001", "40P01"])(
    "a %s retry reuses the root and member ids",
    async (code) => {
      const ids = generatedIds(ROOT, MEMBER_ROW, OTHER, ID)
      let calls = 0
      const { db, runtime } = await setupRoots((text) =>
        text.includes("_create_root") && calls++ === 0
          ? { error: { code, message: "retry" } }
          : undefined
      )
      await runtime.run(session, createOrganization)
      const phase = [
        context("create", "organization", ROOT),
        rootCall(
          { id: ROOT, code: "A" },
          JSON.stringify({ title: "T" }),
          MEMBER_ROW
        ),
      ]
      expect(db.calls).toEqual([
        ...OPEN,
        ...phase,
        ROLLBACK,
        { release: false },
        ...OPEN,
        ...phase,
        EPOCH,
        COMMIT,
        { release: false },
      ])
      expect(ids).toHaveBeenCalledTimes(2)
    }
  )

  it.each<[string, string]>([
    ["a root core answer that is not an object", JSON.stringify([1])],
    ["a member row on a kind without a creator", rootResult()],
  ])("%s is command.internal", async (_, r) => {
    generatedIds(ROOT)
    const { runtime, log } = await setupRoots((text) =>
      text.includes("_create_root") ? { rows: [{ r }] } : undefined
    )
    expect(
      await failureOf(
        runtime.run(session, { action: "create", object: BRANCH })
      )
    ).toEqual({ fate: "not_applied", code: "command.internal" })
    expect(shapesOf(log)).not.toEqual([])
  })
})

describe("rights self-assignment", () => {
  const MEMBER = "66666666-6666-4666-8666-666666666666"
  const ROLE_ID = "77777777-7777-4777-8777-777777777777"
  const ASSIGNMENT = { kind: "Catalog" as const, name: "RightsAssignment" }
  const assignment = commandObject({
    name: "RightsAssignment",
    table: "rights_assignment",
    scopeKindId: undefined,
    scopeColumn: undefined,
    attributes: [
      {
        name: "subject",
        column: "subject_id",
        pgType: "uuid",
        castType: "uuid",
        type: "Ref",
        required: true,
        insert: true,
        update: false,
      },
      {
        name: "role",
        column: "role_id",
        pgType: "uuid",
        castType: "uuid",
        type: "Ref",
        required: true,
        insert: true,
        update: false,
      },
    ],
    operations: {
      create: {
        function: { schema: "public", name: "rights_assignment_save" },
        context: "administerRights",
      },
    },
  })

  // Самопризначення судить база (кінцевий стан ⊆); перевірка в T3 зробила б
  // його відмову залежною від зліпка прав, який T3 не бачить (П4 §6.12).
  it("does not refuse a self-assignment on its own", async () => {
    const { db, runtime } = await setup(
      (text) =>
        text.includes("rights_assignment_save")
          ? {
              rows: [
                {
                  r: JSON.stringify({
                    id: ID,
                    version: 1,
                    subject_id: MEMBER,
                    role_id: ROLE_ID,
                  }),
                },
              ],
            }
          : undefined,
      {
        catalog: runtimeCatalogSchema.parse({
          ...catalog,
          objects: [...catalog.objects, assignment],
        }),
      }
    )
    const result = await runtime.run(session, {
      action: "create",
      object: ASSIGNMENT,
      id: ID,
      // `subject` — учасник самого користувача сесії.
      values: { subject: MEMBER, role: ROLE_ID },
    })
    expect(result.operations.map(({ row: r }) => r!.ref)).toEqual([ID])
    expect(db.calls).toEqual([
      ...OPEN,
      context("administerRights", "rights_assignment", ID),
      call("rights_assignment_save", SAVE, [
        JSON.stringify({ id: ID, subject_id: MEMBER, role_id: ROLE_ID }),
        null,
        null,
      ]),
      EPOCH,
      COMMIT,
      { release: false },
    ])
  })
})

describe("pinned session settings", () => {
  // Перелік — з T0, не копія: новий елемент `PINNED_SESSION_SETTINGS` без
  // оператора claims тут червоніє (спека П4 §6.5 крок 2).
  const pinned = PINNED_SESSION_SETTINGS.map(pinnedSetting)

  it("the command claims statement sets every pinned setting locally", async () => {
    const { db, runtime } = await setup()
    await runtime.run(session, create)
    const claims = db.calls.find(
      (c): c is Extract<typeof c, { text: string }> =>
        "text" in c && c.text.includes("request.jwt.claims")
    )
    for (const setting of pinned) expect(claims?.text).toContain(setting)
  })

  // Приймач claims бере лише текст серіалізатора — сирий текст
  // чи обгортка повз `claimsText` не проходять typecheck.
  it("accepts claims only from the serializer", () => {
    const bypass = (session: unknown) => {
      // @ts-expect-error — сирий текст claims не є ClaimsText
      readSetupStatement(JSON.stringify(session), 1, 2, "simetra_command")
      readSetupStatement(
        // @ts-expect-error — обгортка повз серіалізатор
        ((s: unknown) => JSON.stringify(s) as string)(session),
        1,
        2,
        "simetra_command"
      )
    }
    expect(bypass).toBeTypeOf("function")
  })

  it("the read setup statement sets every pinned setting locally", () => {
    const { text } = readSetupStatement(
      "{}" as ClaimsText,
      1,
      2,
      "simetra_command"
    )
    for (const setting of pinned) expect(text).toContain(setting)
  })
})

describe("command time budget", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout"] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** Час «минає» в момент відповіді бази на оператор, що містить `marker`. */
  const elapse =
    (marker: string, ms: number): Override =>
    (text) => {
      if (text.includes(marker)) vi.advanceTimersByTime(ms)
      return undefined
    }
  const opened = (claims = commandClaims()) => [
    { connect: true },
    BEGIN,
    claims,
    ROLE,
    CURRENT_USER,
  ]

  it("sets the limits in the claims statement from the options", async () => {
    const { db, runtime } = await setup(undefined, {
      commandBudgetMs: 1000,
      lockTimeoutMs: 250,
    })
    await runtime.run(session, create)
    expect(db.calls).toEqual([
      ...opened(commandClaims("1000", "250", "2000")),
      context("create", "client", ID),
      createCall,
      EPOCH,
      COMMIT,
      { release: false },
    ])
  })

  it("lowers statement_timeout before a statement once the rest is under the value in force", async () => {
    const { db, runtime } = await setup(elapse("current_user_id", 47_654.8))
    await runtime.run(session, create)
    // До `COMMIT` залишок не менший за чинні 12 346 мс — другої прелюдії немає.
    expect(db.calls).toEqual([
      ...OPEN,
      statementTimeout("12346"),
      context("create", "client", ID),
      createCall,
      EPOCH,
      COMMIT,
      { release: false },
    ])
  })

  it("never sets 0: a rest of 1.2 ms rounds up to 2", async () => {
    const { db, runtime } = await setup(elapse("current_user_id", 59_998.8))
    await runtime.run(session, create)
    expect(db.calls[OPEN.length]).toEqual(statementTimeout("2"))
  })

  it.each([
    ["0.4 ms", 59_999.6],
    ["a negative rest", 60_010],
  ])(
    "fails with command.timeout without the statement at %s",
    async (_, ms) => {
      const { db, runtime } = await setup(elapse("current_user_id", ms))
      expect(await failureOf(runtime.run(session, create))).toEqual({
        fate: "not_applied",
        code: "command.timeout",
      })
      expect(db.calls).toEqual([...OPEN, ROLLBACK, { release: false }])
    }
  )

  it("takes the claims statement_timeout of a retry from the rest of the budget", async () => {
    let calls = 0
    const { db, runtime } = await setup((text) => {
      if (!text.endsWith("AS r") || calls++ > 0) return undefined
      vi.advanceTimersByTime(45_000)
      return { error: { code: "40001", message: "retry" } }
    })
    await runtime.run(session, create)
    const phase = [context("create", "client", ID), createCall]
    expect(db.calls).toEqual([
      ...OPEN,
      ...phase,
      ROLLBACK,
      { release: false },
      ...opened(commandClaims("15000")),
      ...phase,
      EPOCH,
      COMMIT,
      { release: false },
    ])
  })

  it("checks the budget after JS time of a hook: the phase sends nothing", async () => {
    const { db, runtime } = await setup(undefined, {
      objectModules: {
        "Catalog.Client": {
          beforeWrite: ({ draft }) => {
            vi.advanceTimersByTime(60_000)
            return draft
          },
        },
      },
    })
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.timeout",
    })
    expect(db.calls).toEqual([
      ...OPEN,
      admitCreate("client"),
      ROLLBACK,
      { release: false },
    ])
  })

  it("checks the budget before ctx.read in a hook", async () => {
    const { db, runtime } = await setup(undefined, {
      objectModules: {
        "Catalog.Client": {
          async beforeWrite({ ctx, draft }) {
            vi.advanceTimersByTime(60_000)
            await ctx.read({ object: RIGHTS, id: OTHER })
            return draft
          },
        },
      },
    })
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.timeout",
    })
    expect(db.calls).toEqual([
      ...OPEN,
      admitCreate("client"),
      ROLLBACK,
      { release: false },
    ])
  })
})

describe("COMMIT boundary", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout"] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const phase = [context("create", "client", ID), createCall]
  /** Відповідь на `COMMIT` команди; перший `COMMIT` — створення рантайму. */
  const atCommit = (error: unknown): Override => {
    let commits = 0
    return (text) =>
      text === "COMMIT" && commits++ > 0 ? { error } : undefined
  }

  // Запобіжник простою чи транзакції до `COMMIT` — відкат відомий, а сесію
  // сервер уже закрив: `ROLLBACK` слати нікуди.
  it.each(["25P03", "25P04"])(
    "maps %s on a phase statement to command.timeout and destroys the connection",
    async (code) => {
      const { db, runtime } = await setup((text) =>
        text.endsWith("AS r") ? { error: { code, message: "x" } } : undefined
      )
      expect(await failureOf(runtime.run(session, create))).toEqual({
        fate: "not_applied",
        code: "command.timeout",
      })
      expect(db.calls).toEqual([...OPEN, ...phase, { release: true }])
    }
  )

  // Після надсилання `COMMIT` результат невідомий: фіксацію могло бути
  // виконано до обриву.
  it.each<[string, unknown]>([
    ["25P03", { code: "25P03", message: "x" }],
    ["25P04", { code: "25P04", message: "x" }],
    ["an error without SQLSTATE", new Error("ECONNRESET")],
    // Спека П4 §6.10: на `COMMIT` вид помилки без SQLSTATE не важить — результат невідомий.
    ["a driver TypeError", new TypeError("driver bug")],
  ])("maps %s answered at COMMIT to command.unavailable", async (_, error) => {
    const { db, runtime } = await setup(atCommit(error))
    expect(await failureOf(runtime.run(session, create))).toEqual({
      code: "command.unavailable",
      fate: "unknown",
    })
    expect(db.calls).toEqual([
      ...OPEN,
      ...phase,
      EPOCH,
      COMMIT,
      { release: true },
    ])
  })

  it("maps 25P03 on the statement_timeout prelude of COMMIT to command.timeout", async () => {
    const { db, runtime } = await setup((text) => {
      if (text.endsWith("AS r")) vi.advanceTimersByTime(50_000)
      return text ===
        "SELECT pg_catalog.set_config('statement_timeout', $1, true)"
        ? { error: { code: "25P03", message: "x" } }
        : undefined
    })
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.timeout",
    })
    expect(db.calls).toEqual([
      ...OPEN,
      ...phase,
      statementTimeout("10000"),
      { release: true },
    ])
  })
})

describe("retry pause", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout"] })
    // Джитер — половина межі: пауза n-ї спроби = 1,5 · 20 мс · 2^(n−1).
    vi.spyOn(Math, "random").mockReturnValue(0.5)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  /** Перші `failures` викликів ядра відповідають `code`; решта — успіх. */
  const failing = (code: string, failures: number, ms = 0): Override => {
    let calls = 0
    return (text) => {
      if (!text.endsWith("AS r") || calls++ >= failures) return undefined
      vi.advanceTimersByTime(ms)
      return { error: { code, message: "retry" } }
    }
  }
  const connects = (calls: readonly object[]) =>
    calls.filter((c) => "connect" in c).length

  it("pauses base·2^(n−1) plus jitter before each 40P01 retry", async () => {
    const { db, runtime } = await setup(failing("40P01", 2))
    const run = runtime.run(session, create)
    await vi.advanceTimersByTimeAsync(29)
    expect(connects(db.calls)).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(connects(db.calls)).toBe(2)
    await vi.advanceTimersByTimeAsync(59)
    expect(connects(db.calls)).toBe(2)
    await vi.advanceTimersByTimeAsync(1)
    await run
    expect(connects(db.calls)).toBe(3)
  })

  it("retries a 40001 without a pause", async () => {
    const { db, runtime } = await setup(failing("40001", 1))
    const run = runtime.run(session, create)
    await vi.advanceTimersByTimeAsync(0)
    expect(connects(db.calls)).toBe(2)
    await run
  })

  // Повтор після паузи впав би на бюджеті — це тайм-аут, а не вичерпаний повтор.
  it("fails with command.timeout when the pause crosses the deadline", async () => {
    const { db, runtime } = await setup(failing("40P01", 1, 990), {
      commandBudgetMs: 1000,
    })
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.timeout",
    })
    expect(connects(db.calls)).toBe(1)
  })
})

describe("statement queue", () => {
  const WRITE = { claims: NO_CLAIMS, role: "command" as const }
  // Транзакція — у власному виклику рантайму.
  const inTransaction: typeof transaction = (...args: unknown[]) =>
    inCall(
      () => undefined,
      () => (transaction as (...a: unknown[]) => Promise<unknown>)(...args)
    ) as never
  const stateOf = (db: ReturnType<typeof fakeDatabase>) =>
    ({
      database: db.database,
      catalog,
      budgetMs: 60_000,
      lockTimeoutMs: 5_000,
      maxAttempts: 1,
    }) as unknown as RuntimeState

  it("closes at the first failure: later units never reach the port", async () => {
    const db = fakeDatabase({
      query: (text): Answer =>
        text === "first" ? { error: { code: "XX000", message: "x" } } : {},
    })
    const outcome = await inTransaction(
      stateOf(db),
      "write",
      WRITE,
      async (tx) => {
        const first = tx.enqueue([{ text: "first", params: [] }])
        const second = tx.enqueue([{ text: "second", params: [] }])
        expect((await failureOf(first)).code).toBe("command.internal")
        expect((await failureOf(second)).code).toBe("command.internal")
      }
    )
    expect(outcome).toEqual({
      terminal: expect.objectContaining({
        failure: new CommandFailure({ code: "command.internal" }),
      }),
      exit: "end",
    })
    const texts = db.calls.flatMap((c) => ("text" in c ? [c.text] : []))
    expect(texts).toContain("first")
    expect(texts).not.toContain("second")
    expect(texts).not.toContain("COMMIT")
    expect(texts.at(-1)).toBe("ROLLBACK")
  })

  it("runs units one after another", async () => {
    const mine = new Set(["a", "b", "c"])
    const db = fakeDatabase({
      query: (text) => (mine.has(text) ? undefined : {}),
    })
    const done = inTransaction(stateOf(db), "write", WRITE, (tx) =>
      Promise.all([
        tx.enqueue([
          { text: "a", params: [] },
          { text: "b", params: [] },
        ]),
        tx.enqueue([{ text: "c", params: [] }]),
      ])
    )
    for (const expected of ["a", "b", "c"]) {
      const query = await db.next()
      expect(db.pending.map((q) => q.text)).toEqual([expected])
      query.answer()
    }
    await done
  })
})

describe("runAfterCommit", () => {
  it("runs every action even after a failing one and logs each failure", async () => {
    const order: string[] = []
    const log = recordingSink()
    const journal = new CallJournal("00000000-0000-4000-8000-000000000009", log)
    const boom = new Error("boom")
    await runAfterCommit(
      [
        () => {
          order.push("a")
          throw boom
        },
        async () => {
          order.push("b")
          await Promise.reject(boom)
        },
        () => order.push("c"),
      ],
      journal
    )
    journal.deliver()
    expect(order).toEqual(["a", "b", "c"])
    expect(batchesOf(log)).toEqual([
      [
        shape("runtime.after-commit-error", { error: boom }),
        shape("runtime.after-commit-error", { error: boom }),
      ],
    ])
  })
})
