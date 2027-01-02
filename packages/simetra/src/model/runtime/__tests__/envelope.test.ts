import { describe, expect, expectTypeOf, it } from "vitest"
import type { z } from "zod"
import { standardElementId } from "../../schemas/element-id"
import {
  FILL_CHANGED_MAX,
  dataRequestSchema,
  dataResponseSchema,
  versionValueSchema,
  wireChangeSchema,
  wireFillResultSchema,
  wireCommandErrorSchema,
  wireWriteErrorSchema,
  runResponseSchema,
  wireOperationSchema,
  wireRunResultSchema,
  wireRunResultFor,
  wireReadPartSchema,
  wireReadPartsResultSchema,
  wireReadQuerySchema,
  wireReadResultSchema,
  type DataRequest,
  type WireReadPart,
  type WireReadParts,
  type WireReadQuery,
  type WireRegisterReadQuery,
  type WireServerReadQuery,
  type WireReadResult,
  type WireChange,
  type WireOperation,
  type WireCommandError,
  type WireWriteError,
} from "../envelope"
import type { CommandError } from "../errors"
import { OBJECT_OPERATIONS, type ObjectOperation } from "../operation"
import { rightsValueSchema } from "../rights-snapshot"
import { READ_BATCH_MAX, TABULAR_LINES_MAX, type KnownVersions } from "../read"
import type { Change, RunOperationResult } from "../result"
import { OBJECT_ID, RECORDS_ID, SECTION_ID } from "./entries"

const ID = "11111111-1111-4111-8111-111111111111"
const REF = { kind: "Catalog", name: "Task" }
const EPOCH = "0123456789abcdef".repeat(4)
const KNOWN = { epoch: EPOCH, keys: [ID], versions: ["3"] }

// Р-813а-4 буквально: чи має дія версію рядка до операції. Не похідна від
// переліку T0 — інакше зміна переліку змінила б і очікуване.
const HAS_PREVIOUS: Record<ObjectOperation, boolean> = {
  create: false,
  update: true,
  markDeletion: true,
  delete: true,
  publish: true,
  unpublish: true,
  issueInvitation: false,
  post: true,
  unpost: true,
  provisionPrincipal: false,
  issuePrincipalKey: false,
  revokePrincipalKey: false,
  write: false,
}
// Р-813а-14 буквально: чи лишає дія рядок з версією.
const HAS_WRITTEN: Record<ObjectOperation, boolean> = {
  create: true,
  update: true,
  markDeletion: true,
  delete: false,
  publish: true,
  unpublish: true,
  issueInvitation: false,
  post: true,
  unpost: true,
  provisionPrincipal: false,
  issuePrincipalKey: false,
  revokePrincipalKey: false,
  write: false,
}
const versionOf = (has: Record<ObjectOperation, boolean>, action: string) =>
  has[action as ObjectOperation] === false ? null : 1
/**
 * Результат зі справними версіями: рядок за позицією, а без `rows` — форма
 * понад бюджет.
 */
const runResult = (
  operations: readonly { action: string }[],
  rows?: readonly unknown[]
) => ({
  operations: operations.map(({ action }, i) => ({
    ...(rows === undefined ? {} : { row: rows[i] }),
    previousVersion: versionOf(HAS_PREVIOUS, action),
    writtenVersion: versionOf(HAS_WRITTEN, action),
  })),
  ...(rows === undefined ? { rowsOmitted: true } : {}),
  changes: [],
  epoch: EPOCH,
})

describe("wire schemas", () => {
  it("one run element: the row of its form or null, both versions required", () => {
    expectTypeOf<RunOperationResult<string>>().toEqualTypeOf<{
      row: string | null
      previousVersion: number | null
      writtenVersion: number | null
    }>()
  })

  // Помилка й зміна — інтерфейси, не схеми: поле, додане до логічної форми
  // без форми передачі, має зламати перевірку типів.
  it("carry the same fields as the logical error and change", () => {
    // Місце несумісності моделі `section` і `id` лишається в процесі
    // (П4 §6.3): дріт їх не несе.
    expectTypeOf<keyof WireWriteError>().toEqualTypeOf<
      Exclude<keyof CommandError, "section" | "id">
    >()
    // Читання долі запису не знає, а хуків і перевірок запису не має.
    expectTypeOf<keyof WireCommandError>().toEqualTypeOf<
      Exclude<
        keyof CommandError,
        | "section"
        | "id"
        | "fate"
        | "message"
        | "operationIndex"
        | "problems"
        | "problemsTruncated"
      >
    >()
    expectTypeOf<keyof WireChange>().toEqualTypeOf<keyof Change>()
  })

  it.each([
    ["a create by object id", true, { action: "create", object: OBJECT_ID }],
    [
      "a create with physical values, member and sections by id",
      true,
      {
        action: "create",
        object: OBJECT_ID,
        values: { title_col: "a" },
        creatorMember: { user_id: ID },
        tabularSections: {
          [SECTION_ID]: [{ id: ID }],
          [standardElementId(OBJECT_ID, { logicalName: "roles" })]: [],
        },
      },
    ],
    [
      "an update",
      true,
      { action: "update", object: OBJECT_ID, id: ID, expectedVersion: 2 },
    ],
    [
      "a markDeletion",
      true,
      {
        action: "markDeletion",
        object: OBJECT_ID,
        id: ID,
        expectedVersion: 1,
        mark: true,
      },
    ],
    [
      "a delete",
      true,
      { action: "delete", object: OBJECT_ID, id: ID, expectedVersion: 1 },
    ],
    [
      "a publish",
      true,
      { action: "publish", object: OBJECT_ID, id: ID, expectedVersion: 1 },
    ],
    [
      "an unpublish",
      true,
      { action: "unpublish", object: OBJECT_ID, id: ID, expectedVersion: 1 },
    ],
    [
      "a post without a version",
      true,
      { action: "post", object: OBJECT_ID, id: ID },
    ],
    [
      "an unpost with a version",
      true,
      { action: "unpost", object: OBJECT_ID, id: ID, expectedVersion: 1 },
    ],
    [
      "a post by object reference",
      false,
      { action: "post", object: REF, id: ID },
    ],
    [
      "a post with values",
      false,
      { action: "post", object: OBJECT_ID, id: ID, values: {} },
    ],
    [
      "an update without a version",
      true,
      { action: "update", object: OBJECT_ID, id: ID },
    ],
    [
      "a delete without a version",
      false,
      { action: "delete", object: OBJECT_ID, id: ID },
    ],
    [
      "an issueInvitation",
      true,
      { action: "issueInvitation", object: OBJECT_ID, id: ID },
    ],
    [
      "an issueInvitation with a version",
      false,
      {
        action: "issueInvitation",
        object: OBJECT_ID,
        id: ID,
        expectedVersion: 1,
      },
    ],
    [
      "an issueInvitation by object reference",
      false,
      { action: "issueInvitation", object: REF, id: ID },
    ],
    [
      "a provisionPrincipal",
      true,
      {
        action: "provisionPrincipal",
        object: OBJECT_ID,
        id: ID,
        user: ID,
        kind: "machine",
        description: "crm",
      },
    ],
    [
      "a provisionPrincipal of a human kind",
      false,
      {
        action: "provisionPrincipal",
        object: OBJECT_ID,
        id: ID,
        kind: "human",
        description: "crm",
      },
    ],
    [
      "a provisionPrincipal by object reference",
      false,
      {
        action: "provisionPrincipal",
        object: REF,
        id: ID,
        kind: "machine",
        description: "crm",
      },
    ],
    [
      "an issuePrincipalKey",
      true,
      { action: "issuePrincipalKey", object: OBJECT_ID, id: ID },
    ],
    [
      "a revokePrincipalKey of one key",
      true,
      { action: "revokePrincipalKey", object: OBJECT_ID, id: ID, key: ID },
    ],
    [
      "a revokePrincipalKey by object reference",
      false,
      { action: "revokePrincipalKey", object: REF, id: ID },
    ],
    [
      "a publish without a version",
      false,
      { action: "publish", object: OBJECT_ID, id: ID },
    ],
    [
      "a publish with a mark",
      false,
      {
        action: "publish",
        object: OBJECT_ID,
        id: ID,
        expectedVersion: 1,
        mark: true,
      },
    ],
    ["an object that is a reference", false, { action: "create", object: REF }],
    ["an object that is not a UUID", false, { action: "create", object: "x" }],
    [
      "a section key that is not an element id",
      false,
      { action: "create", object: OBJECT_ID, tabularSections: { lines: [] } },
    ],
    [
      "a version that is not an integer",
      false,
      { action: "delete", object: OBJECT_ID, id: ID, expectedVersion: "1" },
    ],
    [
      "an update with expectedValues",
      true,
      {
        action: "update",
        object: OBJECT_ID,
        id: ID,
        expectedVersion: 2,
        values: { title_col: "b" },
        expectedValues: { title_col: "a" },
      },
    ],
    // Форма передачі шле повні масиви ТЧ (`fullTabularArrays`): `deleteIds`
    // у ній немає, тож поле — відмова суворої схеми.
    [
      "an update with deleteIds",
      false,
      {
        action: "update",
        object: OBJECT_ID,
        id: ID,
        expectedVersion: 2,
        tabularSections: { [SECTION_ID]: [] },
        deleteIds: { [SECTION_ID]: [ID] },
      },
    ],
  ])("wireOperationSchema: %s", (_, ok, value) => {
    expect(wireOperationSchema.safeParse(value).success).toBe(ok)
  })

  it.each([
    ["a bare code", true, { code: "command.invalid" }],
    [
      "a constraint with physical fields",
      true,
      {
        code: "command.constraint",
        object: OBJECT_ID,
        operation: "update",
        kind: "unique",
        path: `${SECTION_ID}.qty`,
        pathKind: "attribute",
        attributes: ["title_col", `${SECTION_ID}.qty`],
      },
    ],
    [
      "a path without its kind",
      false,
      { code: "command.invalid", path: "title_col" },
    ],
    [
      "a kind without its path",
      false,
      { code: "command.invalid", pathKind: "attribute" },
    ],
    [
      "an unknown kind",
      false,
      { code: "command.invalid", path: "title_col", pathKind: "section" },
    ],
    [
      "a structural path",
      true,
      { code: "command.invalid", path: "action", pathKind: "structural" },
    ],
    [
      "a model mismatch",
      true,
      {
        code: "command.model-mismatch",
        hashes: { catalog: "a", applied: null },
      },
    ],
    ["an object reference", false, { code: "command.invalid", object: REF }],
    ["an unknown code", false, { code: "command.nope" }],
    ["invitation.invalid", true, { code: "invitation.invalid" }],
    ["invitation.already-member", true, { code: "invitation.already-member" }],
    ["invitation.rate-limited", true, { code: "invitation.rate-limited" }],
    [
      "invitation.not-pending on the member object",
      true,
      {
        code: "invitation.not-pending",
        object: OBJECT_ID,
        operation: "issueInvitation",
      },
    ],
  ])("wireCommandErrorSchema: %s", (_, ok, value) => {
    expect(wireCommandErrorSchema.safeParse(value).success).toBe(ok)
  })

  // Помилка запису без `fate` не проходить; читання поля не знає (журнал «Сервер» §5.3).
  it.each([
    ["a write error without fate", false, { code: "command.unavailable" }],
    [
      "a write error with fate",
      true,
      { code: "command.unavailable", fate: "unknown" },
    ],
    [
      "a write error with a foreign fate",
      false,
      { code: "command.unavailable", fate: "maybe" },
    ],
    [
      "a write error with the position of its operation",
      true,
      { code: "command.conflict", fate: "not_applied", operationIndex: 0 },
    ],
    [
      "a negative position",
      false,
      { code: "command.conflict", fate: "not_applied", operationIndex: -1 },
    ],
    [
      "a foreign key next to fate",
      false,
      { code: "command.unavailable", fate: "unknown", verified: true },
    ],
    [
      "a path without its kind",
      false,
      { code: "command.invalid", fate: "not_applied", path: "x" },
    ],
  ])("wireWriteErrorSchema: %s", (_, ok, value) => {
    expect(wireWriteErrorSchema.safeParse(value).success).toBe(ok)
  })

  it.each([
    { fate: "unknown" },
    { operationIndex: 0 },
    { problems: [{ code: "app.price" }] },
    { problemsTruncated: true },
  ])("refuses %j in the error of a read", (field) => {
    expect(
      wireCommandErrorSchema.safeParse({
        code: "command.unavailable",
        ...field,
      }).success
    ).toBe(false)
  })

  const problem = { code: "fill.required" }
  it.each<[string, boolean, object]>([
    [
      "a code, a path and a text",
      true,
      { problems: [{ ...problem, path: "title_col", message: { uk: "а" } }] },
    ],
    ["100 problems", true, { problems: Array(100).fill(problem) }],
    ["101 problems", false, { problems: Array(101).fill(problem) }],
    ["a cut list", true, { problems: [problem], problemsTruncated: true }],
    [
      "a cut list told by false",
      false,
      { problems: [problem], problemsTruncated: false },
    ],
    ["a code of 64 characters", true, { problems: [{ code: "a".repeat(64) }] }],
    [
      "a code of 65 characters",
      false,
      { problems: [{ code: "a".repeat(65) }] },
    ],
    ["an empty code", false, { problems: [{ code: "" }] }],
    ["a code with a capital", false, { problems: [{ code: "app.Price" }] }],
    ["a code with a space", false, { problems: [{ code: "app price" }] }],
    ["a code with a line break", false, { problems: [{ code: "app\n" }] }],
    ["a foreign key", false, { problems: [{ ...problem, value: 1 }] }],
    [
      "a blank text",
      false,
      { problems: [{ ...problem, message: { uk: " " } }] },
    ],
  ])("problems of a write: %s", (_, ok, fields) => {
    expect(
      wireWriteErrorSchema.safeParse({
        code: "command.rejected",
        fate: "not_applied",
        ...fields,
      }).success
    ).toBe(ok)
  })

  // Правило `expected` судить дріт: без нього екран стер би чужу правку мовчки.
  describe("write", () => {
    const write = {
      action: "write",
      object: RECORDS_ID,
      mode: "merge",
      filter: { org_id: ID },
      records: [{ rate_value: "1" }],
      expected: [],
    }
    const issues = (value: object) =>
      (wireOperationSchema.safeParse(value).error?.issues ?? []).map(
        ({ path, ...issue }) => ({
          path,
          reason: (issue as { params?: { reason?: string } }).params?.reason,
        })
      )
    const { expected, ...unread } = write

    it.each<[string, object, { path: string[]; reason?: string }[]]>([
      ["merge that read nothing", write, []],
      ["replace", { ...write, mode: "replace", records: [] }, []],
      ["keepExisting", { ...unread, mode: "keepExisting" }, []],
      [
        "merge without expected",
        unread,
        [{ path: ["expected"], reason: "expected-required" }],
      ],
      [
        "replace without expected",
        { ...unread, mode: "replace" },
        [{ path: ["expected"], reason: "expected-required" }],
      ],
      [
        "keepExisting with expected",
        { ...write, mode: "keepExisting" },
        [{ path: ["expected"], reason: "expected-not-allowed" }],
      ],
    ])("%s", (_, value, found) => {
      expect(expected).toEqual([])
      expect(issues(value)).toEqual(found)
    })

    it("names the register by UUID", () => {
      expect(
        issues({
          ...write,
          object: { kind: "InformationRegister", name: "Rates" },
        }).map((i) => i.path)
      ).toEqual([["object"]])
    })

    it("the envelope refuses a batch with an unread replace", () => {
      const request = (operation: object) => ({
        subject: "s",
        request: { type: "run", batch: [write, operation] },
      })
      expect(dataRequestSchema.safeParse(request(write)).success).toBe(true)
      expect(
        dataRequestSchema.safeParse(request({ ...unread, mode: "replace" }))
          .success
      ).toBe(false)
    })
  })

  it.each([
    ["without fate", false, { code: "command.busy" }],
    ["with fate", true, { code: "command.busy", fate: "not_applied" }],
  ])("runResponseSchema: a failed response %s", (_, ok, error) => {
    expect(
      runResponseSchema.safeParse({ ok: false, error, serverHash: "h" }).success
    ).toBe(ok)
  })

  it("runResponseSchema takes a successful response as is", () => {
    expect(
      runResponseSchema.safeParse({ ok: true, value: 1, serverHash: "h" })
        .success
    ).toBe(true)
  })

  it.each([
    [
      "a change by object id",
      true,
      { object: OBJECT_ID, id: ID, version: 1, operation: "create" },
    ],
    [
      "a scoped change",
      true,
      {
        object: OBJECT_ID,
        scopeKind: "k",
        scope: ID,
        id: ID,
        version: 2,
        operation: "update",
      },
    ],
    [
      "an object reference",
      false,
      { object: REF, id: ID, version: 1, operation: "create" },
    ],
  ])("wireChangeSchema: %s", (_, ok, value) => {
    expect(wireChangeSchema.safeParse(value).success).toBe(ok)
  })

  describe("wireRunResultFor: the issueInvitation row", () => {
    const SECRET = "A".repeat(43)
    const issued = { secret: SECRET, expiresAt: "2026-12-07T10:00:00+00:00" }
    const catalogRow = { id: ID, version_col: "1" }
    const ops = [{ action: "update" }, { action: "issueInvitation" }]
    const result = (rows?: unknown[]) => runResult(ops, rows)
    const ok = (rows?: unknown[]) =>
      wireRunResultFor(ops).safeParse(result(rows)).success

    it("takes the issue row at the position of its operation", () => {
      const value = result([catalogRow, issued])
      expect(wireRunResultFor(ops).parse(value)).toEqual(value)
    })

    it.each<[string, unknown]>([
      ["a catalog row", catalogRow],
      ["a short secret", { ...issued, secret: "abc" }],
      [
        "a secret outside base64url",
        { ...issued, secret: `+${"A".repeat(42)}` },
      ],
      ["an extra field", { ...issued, version: "1" }],
      ["no end", { secret: SECRET }],
    ])("refuses %s at an issueInvitation position", (_, row) => {
      expect(ok([catalogRow, row])).toBe(false)
    })

    it("refuses omitted rows for an issueInvitation", () => {
      expect(ok(undefined)).toBe(false)
    })

    it("refuses an issue-shaped row at another operation", () => {
      expect(ok([issued, issued])).toBe(false)
    })

    it("does not put the refused secret into an issue", () => {
      const bad = { ...issued, secret: "SECRET-SHOULD-NOT-LEAK" }
      const parsed = wireRunResultFor(ops).safeParse(result([catalogRow, bad]))
      expect(JSON.stringify(parsed.error?.issues)).not.toContain("LEAK")
    })

    it("leaves a result without an issueInvitation as the plain schema", () => {
      const update = [{ action: "update" }]
      const plain = runResult(update, [catalogRow])
      expect(wireRunResultFor(update).safeParse(plain).success).toBe(true)
      expect(wireRunResultSchema.safeParse(plain).success).toBe(true)
    })
  })

  // Рядки видачі — закрита множина за дією (спека ключів §5.3); рядок видачі на
  // чужій позиції — відмова.
  describe("wireRunResultFor: the issuePrincipalKey row", () => {
    const KEY = `smk_${"A".repeat(43)}`
    const issued = {
      keyId: ID,
      key: KEY,
      kind: "permanent",
      expiresAt: "2026-12-07T10:00:00+00:00",
    }
    const invitation = {
      secret: "A".repeat(43),
      expiresAt: "2026-12-07T10:00:00+00:00",
    }
    const catalogRow = { id: ID, version_col: "1" }
    const ok = (operations: { action: string }[], rows?: unknown[]) =>
      wireRunResultFor(operations).safeParse(runResult(operations, rows))
        .success

    it("takes the key row at the position of its operation", () => {
      const ops = [{ action: "update" }, { action: "issuePrincipalKey" }]
      const value = runResult(ops, [catalogRow, issued])
      expect(wireRunResultFor(ops).parse(value)).toEqual(value)
    })

    it.each<[string, unknown]>([
      ["a catalog row", catalogRow],
      ["an invitation row", invitation],
      ["a key without its prefix", { ...issued, key: "A".repeat(43) }],
      ["an extra field", { ...issued, version: "1" }],
    ])("refuses %s at an issuePrincipalKey position", (_, row) => {
      expect(ok([{ action: "issuePrincipalKey" }], [row])).toBe(false)
    })

    it("refuses omitted rows for an issuePrincipalKey", () => {
      expect(ok([{ action: "issuePrincipalKey" }])).toBe(false)
    })

    it.each(["update", "issueInvitation", "revokePrincipalKey"])(
      "refuses a key row at an %s position",
      (action) => {
        expect(ok([{ action }], [issued])).toBe(false)
      }
    )

    it("does not put the refused key into an issue", () => {
      const bad = { ...issued, key: "smk_KEY-SHOULD-NOT-LEAK" }
      const ops = [{ action: "issuePrincipalKey" }]
      const parsed = wireRunResultFor(ops).safeParse(runResult(ops, [bad]))
      expect(JSON.stringify(parsed.error?.issues)).not.toContain("LEAK")
    })
  })

  // `null` — «рядка, видимого клієнту, немає» (`docs/architecture/data-read.md` «Конверт і обробник»), лише на
  // позиції операції з таблиці «дія → умова»: провізії глобального рівня
  // (без `user`) і відкликання ключа (завжди); деінде — дефект сервера.
  describe("wireRunResultFor: the null position", () => {
    const catalogRow = { id: ID, version_col: "1" }
    const global = { action: "provisionPrincipal" }
    const member = { action: "provisionPrincipal", user: ID }
    const ok = (
      operations: { action: string; user?: string }[],
      rows?: unknown[]
    ) =>
      wireRunResultFor(operations).safeParse(runResult(operations, rows))
        .success

    it("takes null at the position of a global provision", () => {
      expect(ok([{ action: "create" }, global], [catalogRow, null])).toBe(true)
    })

    // Відкликання `user` не має, а рядка не має завжди: спільна умова
    // `user === undefined` відмовила б тут.
    it.each<[string, { action: string; user?: string }]>([
      ["without a user", { action: "revokePrincipalKey" }],
      ["with a user", { action: "revokePrincipalKey", user: ID }],
    ])("takes null at the position of a revokePrincipalKey %s", (_, op) => {
      expect(ok([{ action: "create" }, op], [catalogRow, null])).toBe(true)
    })

    it("refuses a row at the position of a revokePrincipalKey", () => {
      expect(ok([{ action: "revokePrincipalKey" }], [catalogRow])).toBe(false)
    })

    it.each<[string, { action: string; user?: string }]>([
      ["create", { action: "create" }],
      ["update", { action: "update" }],
      ["issueInvitation", { action: "issueInvitation" }],
      ["issuePrincipalKey", { action: "issuePrincipalKey" }],
      ["a provision on the membership catalog", member],
      // Дія з дроту — рядок: ім'я з прототипу запису не робить її безрядковою.
      // `__defineGetter__` кидає на виклику з операцією, тож пошук у
      // прототипі зламав би суд, а не лише дав хибну відповідь.
      ["constructor", { action: "constructor" }],
      ["__defineGetter__", { action: "__defineGetter__" }],
    ])("refuses null at a %s position", (_, op) => {
      expect(ok([op], [null])).toBe(false)
    })

    it("refuses a row at the position of a global provision", () => {
      expect(ok([global], [catalogRow])).toBe(false)
    })

    it("takes a row at the position of a membership provision", () => {
      expect(ok([member], [catalogRow])).toBe(true)
    })

    it("takes omitted rows: over the budget no element has a row to judge", () => {
      expect(ok([global])).toBe(true)
    })

    it("the plain schema takes null only as a value, not by position", () => {
      expect(
        wireRunResultSchema.safeParse({
          operations: [
            { row: null, previousVersion: null, writtenVersion: null },
          ],
          changes: [],
          epoch: EPOCH,
        }).success
      ).toBe(true)
    })
  })

  // Дві відсутності рядка не зливаються: `null` — операція рядка не має,
  // `rowsOmitted` — понад бюджет, і тоді поля `row` немає в жодному елементі.
  describe("wireRunResultFor: omitted rows", () => {
    const row = { id: ID, version_col: "1" }
    const versions = { previousVersion: 1, writtenVersion: 2 }
    const ops = [{ action: "update" }, { action: "update" }]
    const ok = (value: object) =>
      wireRunResultFor(ops).safeParse({ changes: [], epoch: EPOCH, ...value })
        .success

    it.each<[string, boolean, object]>([
      [
        "every row",
        true,
        {
          operations: [
            { row, ...versions },
            { row, ...versions },
          ],
        },
      ],
      [
        "no row with the flag",
        true,
        { operations: [versions, versions], rowsOmitted: true },
      ],
      ["no row without the flag", false, { operations: [versions, versions] }],
      [
        "one element without a row",
        false,
        { operations: [{ row, ...versions }, versions] },
      ],
      [
        "the flag next to every row",
        false,
        {
          operations: [
            { row, ...versions },
            { row, ...versions },
          ],
          rowsOmitted: true,
        },
      ],
      [
        "the flag next to one row",
        false,
        { operations: [{ row, ...versions }, versions], rowsOmitted: true },
      ],
      [
        "the flag next to a null row",
        false,
        {
          operations: [{ row: null, ...versions }, versions],
          rowsOmitted: true,
        },
      ],
      [
        "a false flag",
        false,
        { operations: [versions, versions], rowsOmitted: false },
      ],
    ])("%s: %s", (_, accepted, value) => {
      expect(ok(value)).toBe(accepted)
    })
  })

  // Елементи справні в усьому, крім їхнього числа: відмовляє лише довжина.
  // Відмова — результат розбору, а не виняток.
  describe("wireRunResultFor: the number of elements", () => {
    const row = { id: ID, version_col: "1" }
    const full = { row, previousVersion: 1, writtenVersion: 2 }
    const cut = { previousVersion: 1, writtenVersion: 2 }
    const ops = [{ action: "update" }, { action: "update" }]
    const base = { changes: [], epoch: EPOCH }

    it.each([1, 2, 3, 0])("%i elements for two operations", (n) => {
      const accepted = n === 2
      expect(
        wireRunResultFor(ops).safeParse({
          ...base,
          operations: Array.from({ length: n }, () => full),
        }).success
      ).toBe(accepted)
      expect(
        wireRunResultFor(ops).safeParse({
          ...base,
          operations: Array.from({ length: n }, () => cut),
          rowsOmitted: true,
        }).success
      ).toBe(accepted)
    })
  })

  // `without` — дія, в елементі якої поле мусить бути `null`: переліки двох
  // полів різні (`create` — лише «до», `delete` — лише «після»).
  describe.each([
    { field: "previousVersion", has: HAS_PREVIOUS, without: "create" },
    { field: "writtenVersion", has: HAS_WRITTEN, without: "delete" },
  ])(
    "wireRunResultFor: the $field of an element",
    ({ field, has, without }) => {
      // Рядки дій видачі: інакше відмова мала б другу причину.
      const issued: Record<string, unknown> = {
        issueInvitation: {
          secret: "A".repeat(43),
          expiresAt: "2026-12-07T10:00:00+00:00",
        },
        issuePrincipalKey: {
          keyId: ID,
          key: `smk_${"A".repeat(43)}`,
          kind: "entry",
          expiresAt: "2026-12-07T10:00:00+00:00",
        },
      }
      const rowOf = (action: string) =>
        action === "revokePrincipalKey" ||
        action === "provisionPrincipal" ||
        action === "write"
          ? null
          : (issued[action] ?? { id: ID, version_col: "1" })
      /** `undefined` у `versions` — елемент без поля. */
      const ok = (actions: string[], versions: unknown[]) => {
        const operations = actions.map((action) => ({ action }))
        const value = runResult(operations, actions.map(rowOf))
        return wireRunResultFor(operations).safeParse({
          ...value,
          operations: value.operations.map((item, i) => {
            const changed: Record<string, unknown> = {
              ...item,
              [field]: versions[i],
            }
            if (versions[i] === undefined) delete changed[field]
            return changed
          }),
        }).success
      }

      it.each(OBJECT_OPERATIONS)(
        "%s: a version or null, never both",
        (action) => {
          expect([ok([action], [5]), ok([action], [null])]).toEqual(
            has[action] ? [true, false] : [false, true]
          )
        }
      )

      it("judges each element by its own operation", () => {
        expect(ok(["update", without], [5, null])).toBe(true)
        expect(ok(["update", without], [null, 5])).toBe(false)
      })

      it.each<[string, unknown[]]>([
        ["a missing field where the action has none", [5, undefined]],
        ["a missing field where the action has a version", [undefined, null]],
        ["a version as text", ["5", null]],
        ["a fractional version", [5.5, null]],
      ])("refuses %s", (_, versions) => {
        expect(ok(["update", without], versions)).toBe(false)
      })
    }
  )

  const where = { attribute: "title_col", op: "eq", value: "a" }

  it.each([
    [
      "a card with section ids",
      true,
      {
        object: OBJECT_ID,
        id: ID,
        tabularSections: [SECTION_ID],
        include: ["org_id"],
      },
    ],
    [
      "a card with every section",
      true,
      { object: OBJECT_ID, id: ID, tabularSections: true },
    ],
    [
      "a list",
      true,
      {
        object: OBJECT_ID,
        where,
        orderBy: [{ attribute: "title_col", direction: "asc" }],
        limit: 10,
      },
    ],
    ["a count", true, { object: OBJECT_ID, where, count: true }],
    [
      "the lines of one owner",
      true,
      { object: OBJECT_ID, tabularSection: SECTION_ID, owner: ID },
    ],
    [
      "a standard section page",
      true,
      {
        object: OBJECT_ID,
        tabularSection: standardElementId(OBJECT_ID, { logicalName: "roles" }),
        limit: 1,
      },
    ],
    [
      "a section count",
      true,
      { object: OBJECT_ID, tabularSection: SECTION_ID, count: true },
    ],
    ["an object that is a reference", false, { object: REF, limit: 1 }],
    [
      "a section by name",
      false,
      { object: OBJECT_ID, tabularSection: "lines", owner: ID },
    ],
    [
      "a card section by name",
      false,
      { object: OBJECT_ID, id: ID, tabularSections: ["lines"] },
    ],
    ["a list without a limit", false, { object: OBJECT_ID, where }],
    [
      "groups",
      true,
      { object: OBJECT_ID, where, groupBy: [{ attribute: "a" }], sum: ["b"] },
    ],
    ["groups of a reference", false, { object: REF, groupBy: [] }],
  ])("wireReadQuerySchema: %s", (_, ok, value) => {
    expect(wireReadQuerySchema.safeParse(value).success).toBe(ok)
  })

  it("keeps the path of a refusal inside a wire query form", () => {
    const parsed = wireReadQuerySchema.safeParse({
      object: OBJECT_ID,
      tabularSection: SECTION_ID,
      limit: 0,
    })
    expect(parsed.error?.issues[0]?.path).toEqual(["limit"])
  })

  it.each<[string, Record<string, unknown>]>([
    ["a list", { object: OBJECT_ID, limit: 10 }],
    ["a card", { object: OBJECT_ID, id: ID }],
  ])("wireReadQuerySchema: known on %s", (_, query) => {
    const parsed = wireReadQuerySchema.safeParse({ ...query, known: KNOWN })
    expect(parsed.data).toEqual({ ...query, known: KNOWN })
  })

  it("refuses a malformed known on a list at its path", () => {
    const parsed = wireReadQuerySchema.safeParse({
      object: OBJECT_ID,
      limit: 10,
      known: { ...KNOWN, versions: ["0"] },
    })
    expect(parsed.error?.issues[0]?.path).toEqual(["known", "versions", 0])
  })

  it.each<[string, Record<string, unknown>]>([
    ["a card with include", { object: OBJECT_ID, id: ID, include: ["org_id"] }],
    [
      "a list with include",
      { object: OBJECT_ID, limit: 1, include: ["org_id"] },
    ],
  ])("wireReadQuerySchema: known on %s passes", (_, query) => {
    const parsed = wireReadQuerySchema.safeParse({ ...query, known: KNOWN })
    expect(parsed.data).toEqual({ ...query, known: KNOWN })
  })

  // Причина — щоб клієнт відрізнив форму від хибного поля.
  it.each<[string, Record<string, unknown>]>([
    ["a count", { object: OBJECT_ID, count: true }],
    [
      "a section page",
      { object: OBJECT_ID, tabularSection: SECTION_ID, limit: 1 },
    ],
    [
      "a section count",
      { object: OBJECT_ID, tabularSection: SECTION_ID, count: true },
    ],
    [
      "the lines of one owner",
      { object: OBJECT_ID, tabularSection: SECTION_ID, owner: ID },
    ],
    [
      "a card with sections",
      { object: OBJECT_ID, id: ID, tabularSections: true },
    ],
    [
      "a card with named sections",
      { object: OBJECT_ID, id: ID, tabularSections: [SECTION_ID] },
    ],
    ["groups", { object: OBJECT_ID, groupBy: [] }],
    ["values by keys", { object: OBJECT_ID, keys: [ID], values: ["a/b"] }],
  ])("wireReadQuerySchema: known on %s is known-form", (_, query) => {
    const parsed = wireReadQuerySchema.safeParse({ ...query, known: KNOWN })
    const [issue] = parsed.error?.issues ?? []
    expect(issue?.path).toEqual(["known"])
    expect((issue as { params?: unknown } | undefined)?.params).toEqual({
      reason: "known-form",
    })
  })

  it.each<[string, boolean, unknown]>([
    [
      "a query",
      true,
      { type: "query", query: { object: OBJECT_ID, limit: 1, known: KNOWN } },
    ],
    [
      "a count query",
      true,
      { type: "query", query: { object: OBJECT_ID, count: true } },
    ],
    ["a version", true, { type: "version" }],
    ["a version with a query", false, { type: "version", query: {} }],
    ["a query without one", false, { type: "query" }],
    ["a rights part", true, { type: "rights" }],
    ["a rights part with known", true, { type: "rights", known: EPOCH }],
    ["a rights part with a short known", false, { type: "rights", known: "a" }],
    ["a rights part with a query", false, { type: "rights", query: {} }],
    [
      "a logical query",
      false,
      { type: "query", query: { object: REF, limit: 1 } },
    ],
  ])("wireReadPartSchema: %s", (_, ok, value) => {
    expect(wireReadPartSchema.safeParse(value).success).toBe(ok)
  })

  it("keeps the known-form reason inside a part", () => {
    const parsed = wireReadPartSchema.safeParse({
      type: "query",
      query: { object: OBJECT_ID, count: true, known: KNOWN },
    })
    const [issue] = parsed.error?.issues ?? []
    expect(issue?.path).toEqual(["query", "known"])
    expect((issue as { params?: unknown } | undefined)?.params).toEqual({
      reason: "known-form",
    })
  })

  describe("register wire forms", () => {
    const REG = "22222222-2222-4222-8222-222222222222"
    const page = (source: unknown, extra: object = {}) => ({
      register: REG,
      source,
      limit: 10,
      ...extra,
    })
    const failure = (query: unknown) => {
      const parsed = wireReadQuerySchema.safeParse(query)
      expect(parsed.success).toBe(false)
      return parsed.error?.issues[0]
    }

    it.each<[string, unknown]>([
      ["movements page", page("movements")],
      ["movements count", { register: REG, source: "movements", count: true }],
      [
        "groups of a source with a recorder by UUID",
        {
          register: REG,
          source: {
            virtualTable: "balance",
            at: "2026-03-01T10:00:00Z",
            recorder: { object: OBJECT_ID, id: ID },
          },
          groupBy: [{ attribute: "item_id" }],
          sum: ["qty"],
        },
      ],
      [
        "balance with a recorder by UUID",
        page({
          virtualTable: "balance",
          at: "2026-03-01T10:00:00Z",
          recorder: { object: OBJECT_ID, id: ID },
          inclusive: false,
        }),
      ],
      [
        "turnovers range",
        page({
          virtualTable: "turnovers",
          from: null,
          to: "2026-02-01T00:00Z",
        }),
      ],
    ])("accepts %s", (_, query) => {
      expect(wireReadQuerySchema.safeParse(query).success).toBe(true)
    })

    it("takes a page of up to 2 000 rows, an object still 200", () => {
      const limited = (limit: number) => page("movements", { limit })
      expect(wireReadQuerySchema.safeParse(limited(2_000)).success).toBe(true)
      expect(failure(limited(2_001))?.path).toEqual(["limit"])
      expect(failure({ object: OBJECT_ID, limit: 201 })?.path).toEqual([
        "limit",
      ])
    })

    it("takes the register and the recorder object by UUID, not by name", () => {
      expect(
        wireReadQuerySchema.safeParse(page("movements", { register: REF }))
          .success
      ).toBe(false)
      expect(
        failure(
          page({
            virtualTable: "balance",
            at: "2026-03-01T10:00:00Z",
            recorder: { object: REF, id: ID },
          })
        )?.path
      ).toEqual(["source", "recorder", "object"])
    })

    it("refuses a bad source at its path", () => {
      expect(failure(page({ virtualTable: "slice" }))?.path).toEqual([
        "source",
        "virtualTable",
      ])
      expect(
        failure(page({ virtualTable: "balance", at: "2026-03-01" }))?.path
      ).toEqual(["source", "at"])
      expect(
        failure(page({ virtualTable: "turnovers", to: null }))?.path
      ).toEqual(["source", "from"])
    })

    it.each<[string, object]>([
      ["id", { id: ID }],
      ["include", { include: ["org_id"] }],
    ])("refuses %s in a register form", (name, extra) => {
      const issue = failure(page("movements", extra))
      expect(issue?.path).toEqual([])
      expect(issue?.message).toContain(`"${name}"`)
    })

    it.each<[string, Record<string, unknown>]>([
      ["a page", page("movements")],
      ["a count", { register: REG, source: "movements", count: true }],
      ["groups", { register: REG, source: "movements", groupBy: [] }],
    ])("refuses known on %s with known-form", (_, query) => {
      const parsed = wireReadQuerySchema.safeParse({ ...query, known: KNOWN })
      const [issue] = parsed.error?.issues ?? []
      expect(issue?.path).toEqual(["known"])
      expect((issue as { params?: unknown } | undefined)?.params).toEqual({
        reason: "known-form",
      })
    })

    it("types the wire forms from one schema", () => {
      expectTypeOf<
        WireReadQuery | WireRegisterReadQuery
      >().toEqualTypeOf<WireServerReadQuery>()
      expectTypeOf<Extract<WireReadQuery, { register: unknown }>>().toBeNever()
      expectTypeOf<WireRegisterReadQuery>().not.toBeNever()
    })
  })

  it("types a query part as a wire query with known", () => {
    expectTypeOf<
      Extract<WireReadPart, { type: "query" }>["query"]
    >().toEqualTypeOf<WireServerReadQuery>()
    expectTypeOf<
      Extract<WireReadQuery, { limit: number; tabularSection?: never }>
    >().toHaveProperty("known")
    expectTypeOf<
      Extract<WireReadQuery, { limit: number; tabularSection?: never }>["known"]
    >().toEqualTypeOf<KnownVersions | undefined>()
  })

  const HASH = "a".repeat(64)
  it.each<[string, boolean, unknown]>([
    [
      "rows with markers, a count, a version value and an error",
      true,
      {
        epoch: EPOCH,
        items: [
          { ok: true, value: { rows: [{ id: ID }, 0, { $known: 1 }] } },
          { ok: true, value: { count: 2 } },
          {
            ok: true,
            value: { snapshotHash: "h", objects: { [OBJECT_ID]: HASH } },
          },
          {
            ok: false,
            error: { code: "command.unavailable", reason: "batch-aborted" },
          },
        ],
      },
    ],
    [
      "a version-only response without an epoch",
      true,
      {
        epoch: null,
        items: [{ ok: true, value: { snapshotHash: "h", objects: {} } }],
      },
    ],
    [
      `${READ_BATCH_MAX} items`,
      true,
      {
        epoch: null,
        items: Array.from({ length: READ_BATCH_MAX }, () => ({
          ok: true,
          value: { count: 0 },
        })),
      },
    ],
    [
      `${READ_BATCH_MAX + 1} items`,
      false,
      {
        epoch: null,
        items: Array.from({ length: READ_BATCH_MAX + 1 }, () => ({
          ok: true,
          value: { count: 0 },
        })),
      },
    ],
    [
      "a rights value with a snapshot",
      true,
      {
        epoch: EPOCH,
        items: [
          {
            ok: true,
            value: {
              rightsVersion: HASH,
              snapshot: {
                userId: null,
                scopeSets: [],
                rights: [],
                members: [],
                heldContainers: [],
                dimensionValues: [],
              },
            },
          },
        ],
      },
    ],
    [
      "a rights value without a snapshot",
      true,
      { epoch: EPOCH, items: [{ ok: true, value: { rightsVersion: HASH } }] },
    ],
    [
      "a rights value without rightsVersion",
      false,
      { epoch: EPOCH, items: [{ ok: true, value: { snapshot: {} } }] },
    ],
    ["no items", false, { epoch: null, items: [] }],
    ["no epoch key", false, { items: [{ ok: true, value: { count: 0 } }] }],
    [
      "a short epoch",
      false,
      { epoch: "ab", items: [{ ok: true, value: { count: 0 } }] },
    ],
    [
      "an ok item with an error",
      false,
      {
        epoch: null,
        items: [
          { ok: true, value: { count: 0 }, error: { code: "command.invalid" } },
        ],
      },
    ],
    [
      "a value of another form",
      false,
      { epoch: null, items: [{ ok: true, value: { rows: [], count: 1 } }] },
    ],
  ])("wireReadPartsResultSchema: %s", (_, ok, value) => {
    expect(wireReadPartsResultSchema.safeParse(value).success).toBe(ok)
  })

  it("types a part value as a read, version or rights value", () => {
    type Value = Extract<WireReadParts["items"][number], { ok: true }>["value"]
    expectTypeOf<Value>().toEqualTypeOf<
      | WireReadResult
      | z.infer<typeof versionValueSchema>
      | z.infer<typeof rightsValueSchema>
    >()
    expectTypeOf<WireReadParts["epoch"]>().toEqualTypeOf<string | null>()
  })

  it.each([
    [
      "rows with included by object id",
      true,
      { rows: [{ id: ID }], included: { [OBJECT_ID]: [] } },
    ],
    ["owner lines with a version text", true, { rows: [], ownerVersion: "3" }],
    ["a capped count", true, { count: 10, capped: true }],
    [
      "included by reference",
      false,
      { rows: [], included: { "Catalog.Task": [] } },
    ],
    ["a version that is a number", false, { rows: [], ownerVersion: 3 }],
    ["a negative count", false, { count: -1 }],
    ["an unchanged-row marker", true, { rows: [{ id: ID }, 0, 7] }],
    [
      "a partial marker with copy columns",
      true,
      { rows: [{ $known: 2, title_col: "a" }] },
    ],
    ["a negative marker", false, { rows: [-1] }],
    ["a fractional marker", false, { rows: [1.5] }],
    ["a marker as text", false, { rows: ["1"] }],
    // Форма передачі не знає колонки ключа: об'єкт з `$known` може бути й
    // повним рядком з фізичною колонкою `$known`. Хибний маркер відхиляє
    // декодер (`readResultFromWire`), який ключ знає.
    [
      "an object with a negative $known as a row",
      true,
      { rows: [{ $known: -1 }] },
    ],
    [
      "a marker among included rows",
      false,
      { rows: [], included: { [OBJECT_ID]: [0] } },
    ],
    [
      "groups with sums as text or null",
      true,
      { groups: [{ key: { a: null }, count: 0, sum: { b: "1", c: null } }] },
    ],
    ["groups without sum", true, { groups: [{ key: {}, count: 1 }] }],
    [
      "a group with a numeric sum",
      false,
      { groups: [{ key: {}, count: 1, sum: { b: 1 } }] },
    ],
    [
      "a group with a negative count",
      false,
      { groups: [{ key: {}, count: -1 }] },
    ],
    [
      "a group with an unknown field",
      false,
      { groups: [{ key: {}, count: 1, more: true }] },
    ],
    ["groups with more", false, { groups: [], more: true }],
  ])("wireReadResultSchema: %s", (_, ok, value) => {
    expect(wireReadResultSchema.safeParse(value).success).toBe(ok)
  })
})

describe("the fill envelope", () => {
  const LINE = "00000000-0000-4000-8000-0000000000f1"
  const fill = (more: Record<string, unknown> = {}) => ({
    subject: "s",
    request: {
      ...{ type: "fill", object: OBJECT_ID, target: { new: true } },
      ...{ cause: { type: "new" }, values: { title: null } },
      ...more,
    },
  })
  const change = (...changed: unknown[]) =>
    fill({ target: { id: ID }, cause: { type: "change", changed } })
  const cell = { section: LINE, rowId: ID, attribute: "price" }

  it.each<[string, boolean, unknown]>([
    ["a new record; an erased value is null", true, fill()],
    [
      "a new record in a scope, from a source",
      true,
      fill({
        target: { new: true, scope: ID },
        source: { object: OBJECT_ID, id: ID },
      }),
    ],
    [
      "a change of the header and of a line",
      true,
      change(cell, { attribute: "date" }),
    ],
    [
      "a change with what stood there",
      true,
      change({ ...cell, previous: { price: null } }),
    ],
    [
      "what stood there not by columns",
      false,
      change({ ...cell, previous: "5.00" }),
    ],
    ["a change of nothing", false, change()],
    [
      "a cell without its line",
      false,
      change({ section: LINE, attribute: "price" }),
    ],
    [
      "a line without its section",
      false,
      change({ rowId: ID, attribute: "price" }),
    ],
    [
      "a target both new and stored",
      false,
      fill({ target: { new: true, id: ID } }),
    ],
    ["a target that is neither", false, fill({ target: {} })],
    ["a cause of another kind", false, fill({ cause: { type: "copy" } })],
    // Запит нічого не звіряє з базою: версія в ньому обіцяла б зайве.
    ["a version", false, fill({ expectedVersion: 1 })],
  ])("%s: %s", (_case, taken, request) => {
    expect(dataRequestSchema.safeParse(request).success).toBe(taken)
  })

  it.each([
    [FILL_CHANGED_MAX, true],
    [FILL_CHANGED_MAX + 1, false],
  ])("%i changed places: %s", (count, taken) => {
    const request = change(...Array.from({ length: count }, () => cell))
    expect(dataRequestSchema.safeParse(request).success).toBe(taken)
  })

  it("the lines keep the limit of a run", () => {
    const lines = Array.from({ length: TABULAR_LINES_MAX + 1 }, () => ({}))
    expect(
      dataRequestSchema.safeParse(fill({ tabularSections: { [LINE]: lines } }))
        .success
    ).toBe(false)
  })

  it("the answer: changes, or nothing at all", () => {
    const parse = (value: unknown) =>
      wireFillResultSchema.safeParse(value).success
    expect(parse({})).toBe(true)
    expect(
      parse({
        values: { amount: "5.00", title: null },
        tabularSections: { [LINE]: [{ id: ID }] },
      })
    ).toBe(true)
    expect(parse({ rows: [] })).toBe(false)
  })
})

describe("data envelope", () => {
  const HASH = "a".repeat(64)
  const op = { action: "create", object: OBJECT_ID }
  const part = { type: "query", query: { object: OBJECT_ID, id: ID } }
  const read = { type: "read", items: [part] }
  const parts = (n: number) => ({
    subject: "s",
    request: { type: "read", items: Array.from({ length: n }, () => part) },
  })
  it.each([
    ["a read of one part", true, parts(1)],
    [`a read of ${READ_BATCH_MAX} parts`, true, parts(READ_BATCH_MAX)],
    ["a read of no parts", false, parts(0)],
    [`a read of ${READ_BATCH_MAX + 1} parts`, false, parts(READ_BATCH_MAX + 1)],
    // Частину перевіряє власна схема (обробник): конверт бере будь-яку, тож
    // хибна частина відмовляє лише собі.
    [
      "a read with an unknown part type",
      true,
      { subject: "s", request: { type: "read", items: [{ type: "x" }] } },
    ],
    // Без шимів: стара форма й окремий `version` — відмова (`stale-client`
    // ставить обробник).
    [
      "a read of one query",
      false,
      { subject: "s", request: { type: "read", query: part.query } },
    ],
    [
      "a version request",
      false,
      { subject: "s", request: { type: "version" } },
    ],
    [
      "a run of one operation",
      true,
      { subject: "s", request: { type: "run", operation: op } },
    ],
    [
      "a run of a batch",
      true,
      { subject: "s", request: { type: "run", batch: [op] } },
    ],
    [
      "kernels on a run",
      true,
      {
        subject: "s",
        request: { type: "run", operation: op, kernels: { [OBJECT_ID]: HASH } },
      },
    ],
    [
      "kernels on a batch run",
      true,
      {
        subject: "s",
        request: { type: "run", batch: [op], kernels: { [OBJECT_ID]: HASH } },
      },
    ],
    [
      "operation and batch together",
      false,
      { subject: "s", request: { type: "run", operation: op, batch: [op] } },
    ],
    ["a run with neither", false, { subject: "s", request: { type: "run" } }],
    [
      "an empty batch",
      false,
      { subject: "s", request: { type: "run", batch: [] } },
    ],
    ["a rights request", false, { subject: "s", request: { type: "rights" } }],
    [
      "a bad kernel hash",
      false,
      {
        subject: "s",
        request: { type: "run", operation: op, kernels: { [OBJECT_ID]: "x" } },
      },
    ],
    ["a missing subject", false, { request: read }],
    [
      "an update carrying deleteIds",
      false,
      {
        subject: "s",
        request: {
          type: "run",
          operation: {
            action: "update",
            object: OBJECT_ID,
            id: ID,
            expectedVersion: 1,
            deleteIds: {},
          },
        },
      },
    ],
  ])("request: %s -> %s", (_name, ok, value) => {
    expect(dataRequestSchema.safeParse(value).success).toBe(ok)
  })

  it.each([
    ["ok", true, { ok: true, value: { rows: [] }, serverHash: HASH }],
    [
      "an error",
      true,
      { ok: false, error: { code: "command.invalid" }, serverHash: HASH },
    ],
    [
      "ok without value (the key is required)",
      false,
      { ok: true, serverHash: HASH },
    ],
    ["ok without serverHash", false, { ok: true, value: 1 }],
    [
      "ok with a requestId",
      true,
      { ok: true, value: 1, serverHash: HASH, requestId: "req-1" },
    ],
    [
      "an error with a requestId",
      true,
      {
        ok: false,
        error: { code: "command.invalid" },
        serverHash: HASH,
        requestId: "req-1",
      },
    ],
    [
      "ok with a requestId outside the field pattern",
      false,
      { ok: true, value: 1, serverHash: HASH, requestId: "a b" },
    ],
    [
      "an error with a requestId of 65 characters",
      false,
      {
        ok: false,
        error: { code: "command.invalid" },
        serverHash: HASH,
        requestId: "x".repeat(65),
      },
    ],
    ["an error without error", false, { ok: false, serverHash: HASH }],
  ])("response: %s -> %s", (_name, ok, value) => {
    expect(dataResponseSchema.safeParse(value).success).toBe(ok)
  })

  it("counts a rights part in the batch limit", () => {
    const rights = { type: "rights" }
    const request = (n: number) => ({
      subject: "s",
      request: {
        type: "read",
        items: [rights, ...Array.from({ length: n - 1 }, () => part)],
      },
    })
    expect(dataRequestSchema.safeParse(request(READ_BATCH_MAX)).success).toBe(
      true
    )
    expect(
      dataRequestSchema.safeParse(request(READ_BATCH_MAX + 1)).success
    ).toBe(false)
  })

  it("refuses a second rights part with its path", () => {
    const rights = { type: "rights" }
    const parsed = dataRequestSchema.safeParse({
      subject: "s",
      request: { type: "read", items: [rights, part, rights] },
    })
    const [issue] = parsed.error?.issues ?? []
    expect(issue?.path).toEqual(["request", "items", 2])
    expect(
      dataRequestSchema.safeParse({
        subject: "s",
        request: { type: "read", items: [rights, part] },
      }).success
    ).toBe(true)
  })

  it(`refuses more than ${READ_BATCH_MAX} parts with the batch limit reason`, () => {
    const parsed = dataRequestSchema.safeParse(parts(READ_BATCH_MAX + 1))
    // Запит — union видів: причину несе гілка `read` (на сервері її дістає
    // `decidingIssue`).
    const [union] = parsed.error?.issues ?? []
    expect(union?.code).toBe("invalid_union")
    const [issue] = (union as z.core.$ZodIssueInvalidUnion).errors[0] ?? []
    expect(issue?.path).toEqual(["items"])
    expect((issue as { params?: unknown } | undefined)?.params).toEqual({
      reason: "batch-too-large",
    })
  })

  // Обидві гілки `run` — окремі суворі схеми: поле й межу тримає кожна.
  describe.each([
    ["operation", { operation: op }],
    ["batch", { batch: [op] }],
  ])("versionEpoch of a run with %s", (_, body) => {
    const request = (extra: object) => ({
      subject: "s",
      request: { type: "run", ...body, ...extra },
    })
    it.each<[string, boolean, object]>([
      ["absent", true, {}],
      ["64 hex", true, { versionEpoch: EPOCH }],
      ["63 hex", false, { versionEpoch: EPOCH.slice(1) }],
      ["65 hex", false, { versionEpoch: `${EPOCH}0` }],
      ["upper case", false, { versionEpoch: EPOCH.toUpperCase() }],
      ["not hex", false, { versionEpoch: "g".repeat(64) }],
      ["empty", false, { versionEpoch: "" }],
      ["null", false, { versionEpoch: null }],
      ["a number", false, { versionEpoch: 1 }],
    ])("%s: %s", (_name, accepted, extra) => {
      const parsed = dataRequestSchema.safeParse(request(extra))
      expect(parsed.success).toBe(accepted)
      // Схема не губить поля: інакше сервер не мав би чого звіряти.
      if (parsed.success) expect(parsed.data.request).toMatchObject(extra)
    })
  })

  it("types a run as exactly one of operation and batch", () => {
    type Run = Extract<DataRequest["request"], { type: "run" }>
    // @ts-expect-error both forms together
    const both: Run = { type: "run", operation: op as WireOperation, batch: [] }
    // @ts-expect-error neither form
    const neither: Run = { type: "run" }
    expect([both, neither]).toHaveLength(2)
  })

  it("accepts more on a read page and a version value", () => {
    expect(
      wireReadResultSchema.safeParse({ rows: [], more: true }).success
    ).toBe(true)
    expect(
      wireReadResultSchema.safeParse({ rows: [], more: false }).success
    ).toBe(false)
    expect(
      versionValueSchema.safeParse({
        snapshotHash: "h",
        objects: { [OBJECT_ID]: HASH },
      }).success
    ).toBe(true)
    expect(
      versionValueSchema.safeParse({
        snapshotHash: "h",
        objects: { [OBJECT_ID]: "x" },
      }).success
    ).toBe(false)
  })

  it("version value: registers are optional, keyed by UUID, hash a string", () => {
    const base = { snapshotHash: "h", objects: { [OBJECT_ID]: HASH } }
    expect(
      versionValueSchema.safeParse({
        ...base,
        registers: { [OBJECT_ID]: "h1" },
      }).success
    ).toBe(true)
    expect(
      versionValueSchema.safeParse({ ...base, registers: { Stock: "h1" } })
        .success
    ).toBe(false)
    expect(
      versionValueSchema.safeParse({
        ...base,
        registers: { [OBJECT_ID]: 1 },
      }).success
    ).toBe(false)
  })
})
