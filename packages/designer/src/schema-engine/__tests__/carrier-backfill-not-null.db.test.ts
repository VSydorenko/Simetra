import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import {
  buildRuntimeCatalog,
  canonicalSnapshot,
  type CompiledModel,
} from "simetra/compiler"
import { buildPlan, executePlan, type PlanArtifact } from "simetra/schema"
import {
  COMMENT_FILE,
  COMMENT_TABLE,
  containerChain,
  policyDomain,
  profileLayer,
  refAttribute,
  REPLY_NOTE_FILE,
  REPLY_NOTE_TABLE,
  REPLY_TABLE,
  uuid,
} from "../../../../simetra/test/support"
import { query } from "../../__tests__/support/db"
import {
  applyArtifact,
  carrierTables,
  compiledFiles,
  dbs,
  engine,
  establish,
  inModelTarget,
  one,
  planned,
  ref,
  writer,
} from "./build-plan.support"

/** Реквізит коментаря, який цільова модель робить обов'язковим. */
const note = (over: Record<string, unknown> = {}) => ({
  id: uuid(6905),
  name: "note",
  physicalName: "note",
  type: "String",
  length: 50,
  ...over,
})
const REQUIRED = { required: true, defaultValue: "n/a" }
const task = refAttribute(6051, "task", "task_id", ref("Document", "Task"))

/** Тригер призначення номера таблиці — за функцією, а не за назвою. */
const assignTrigger = (url: string, table: string) =>
  one<{ name: string; enabled: string }>(
    url,
    `select t.tgname as name, t.tgenabled as enabled from pg_trigger t
      where t.tgrelid = $1::regclass
        and t.tgfoid = 'simetra.number_assign()'::regprocedure`,
    [`public.${table}`]
  )

/**
 * Рядок без номера на таблиці з увімкненою нумерацією — такий лишає
 * перенесення даних: вставка повз тригер призначення. Стан звірено тут, інакше
 * порожній номер після плану нічого б не доводив.
 */
async function insertUnnumbered(
  url: string,
  table: string,
  id: string,
  insert: string
): Promise<void> {
  const { name } = await assignTrigger(url, table)
  await query(
    url,
    `alter table public.${table} disable trigger ${name};
     ${insert};
     alter table public.${table} enable trigger ${name};`
  )
  expect(await assignTrigger(url, table)).toEqual({ name, enabled: "O" })
  expect(await codeOf(url, table, id)).toBeNull()
}

const codeOf = async (url: string, table: string, id: string) =>
  (
    await one<{ code: string | null }>(
      url,
      `select code from public.${table} where id = $1`,
      [id]
    )
  ).code

/**
 * План моделі `after` без кроків нумерації: її контракт не змінився, тож номер
 * міг би дати лише сам технічний `UPDATE`.
 */
async function planKeepingNumbering(
  url: string,
  after: CompiledModel
): Promise<PlanArtifact> {
  const artifact = planned(
    await buildPlan(engine, dbs, after, { target: { url } }, [])
  )
  expect(artifact.steps.filter((s) => s.origin === "numbering")).toEqual([])
  return artifact
}

/**
 * Після плану призначення знову ввімкнене в тому самому режимі, а новий рядок
 * дістає перший номер: технічний `UPDATE` лічильника не рушив.
 */
async function expectNumberingBack(
  url: string,
  table: string,
  insert: (id: string) => string
): Promise<void> {
  expect((await assignTrigger(url, table)).enabled).toBe("O")
  const id = randomUUID()
  await query(url, insert(id))
  expect(await codeOf(url, table, id)).toBe("000000001")
}

/**
 * Носій прав, тригер якого створює пізніший крок того самого плану, має
 * правильну копію після заповнення — на живих рядках. Тест живе в окремому файлі, а не поруч із кроками
 * копій носіїв: у спільному `describe.concurrent` три важкі тести ділять
 * один потік Node, і він з'їдав CPU тесту промоції (26 с наодинці → 39 с).
 */
describe.concurrent("carrier copy steps ordering on live rows", () => {
  it("a NOT NULL fill runs before the carrier trigger a later step creates", async () => {
    // Платформна спека §6.6, спека промоції §7.2: коментар отримує
    // власність — носій, чий тригер створює пізніший крок плану, — і
    // обов'язковий `note` з default. Перевірка тригерів не вимагає
    // тригера, якого ще немає, а копію пише крок копій після блоку двигуна.
    // Двигун знімає тригер механіки до заповнення й створює пізніше, тож
    // версію рядка підвищує блок `versions`: таблиця заповнення для нього
    // переписана
    const before = await compiledFiles(
      policyDomain(
        {
          [COMMENT_FILE]: { ownership: undefined, attributes: [task, note()] },
        },
        profileLayer()
      )
    )
    const after = await compiledFiles(
      policyDomain(
        {
          [COMMENT_FILE]: {
            attributes: [task, note(REQUIRED)],
          },
        },
        profileLayer()
      )
    )
    const id = {
      org: randomUUID(),
      u1: randomUUID(),
      task: randomUUID(),
      comment: randomUUID(),
    }
    await inModelTarget(after, async (url) => {
      await establish(url, before)
      await query(
        url,
        `insert into public.organization (id) values ('${id.org}');
         insert into public.org_member (id, org_id) values ('${id.u1}', '${id.org}');
         insert into public.task (id, org_id, date, assignee_id)
           values ('${id.task}', '${id.org}', now(), '${id.u1}');
         insert into public.${COMMENT_TABLE} (id, org_id, task_id)
           values ('${id.comment}', '${id.org}', '${id.task}');`
      )
      const version = async () =>
        BigInt(
          (
            await one<{ version: string }>(
              url,
              `select version::text from public.${COMMENT_TABLE} where id = $1`,
              [id.comment]
            )
          ).version
        )
      const was = await version()
      const artifact = planned(
        await buildPlan(engine, dbs, after, { target: { url } }, [])
      )
      const fills = artifact.steps.filter((s) => s.origin === "backfill")
      expect(fills.map((s) => s.backfill)).toEqual([
        expect.objectContaining({
          table: { schema: "public", name: COMMENT_TABLE },
          column: "note",
          rowsAtPlan: 1,
          permission: false,
        }),
      ])
      // Тригер носіїв коментаря створює крок після заповнення: інакше випадок
      // не той, який доводить тест
      const created = artifact.steps.findIndex((s) =>
        s.produced.some(
          (r) =>
            r.kind === "trigger" &&
            r.table === COMMENT_TABLE &&
            r.name === `${COMMENT_TABLE}_simetra_carriers`
        )
      )
      expect(created).toBeGreaterThan(artifact.steps.indexOf(fills[0]!))
      expect(carrierTables(artifact)).toContain(COMMENT_TABLE)
      const outcome = await executePlan(writer, { url }, artifact, {
        mode: "apply",
        planHash: artifact.planHash,
        allow: artifact.requiredPermissions,
        snapshot: canonicalSnapshot(after),
        runtimeCatalog: buildRuntimeCatalog(after),
      })
      expect(outcome.diagnostics).toEqual([])
      expect(outcome).toMatchObject({
        status: "committed",
        backfills: [{ step: fills[0]!.id, rows: 1 }],
      })
      expect(
        await one(
          url,
          `select note, task_id_assignee_id as copy from public.${COMMENT_TABLE} where id = $1`,
          [id.comment]
        )
      ).toEqual({ note: "n/a", copy: id.u1 })
      expect(await version()).toBeGreaterThan(was)
    })
  })

  // Спека промоції §7.2: технічний `UPDATE` застосування номера не дає. DB-рівень,
  // бо номер ставить живий `BEFORE`-тригер на `UPDATE` кроку.
  it("a new carrier copy leaves a row without a number unnumbered", async () => {
    const before = await compiledFiles(
      policyDomain({ [COMMENT_FILE]: { ownership: undefined } }, profileLayer())
    )
    const after = await compiledFiles(policyDomain(profileLayer()))
    const id = {
      org: randomUUID(),
      u1: randomUUID(),
      task: randomUUID(),
      comment: randomUUID(),
    }
    const insert = (comment: string) =>
      `insert into public.${COMMENT_TABLE} (id, org_id, task_id)
         values ('${comment}', '${id.org}', '${id.task}')`
    await inModelTarget(after, async (url) => {
      await establish(url, before)
      await query(
        url,
        `insert into public.organization (id) values ('${id.org}');
         insert into public.org_member (id, org_id) values ('${id.u1}', '${id.org}');
         insert into public.task (id, org_id, date, assignee_id)
           values ('${id.task}', '${id.org}', now(), '${id.u1}');`
      )
      await insertUnnumbered(url, COMMENT_TABLE, id.comment, insert(id.comment))
      const artifact = await planKeepingNumbering(url, after)
      expect(carrierTables(artifact)).toContain(COMMENT_TABLE)
      await applyArtifact(url, artifact, after)
      expect(
        await one(
          url,
          `select code, task_id_assignee_id as copy from public.${COMMENT_TABLE} where id = $1`,
          [id.comment]
        )
      ).toEqual({ code: null, copy: id.u1 })
      await expectNumberingBack(url, COMMENT_TABLE, insert)
    })
  })

  it("a NOT NULL fill leaves a row without a number unnumbered", async () => {
    const model = (attribute: unknown) =>
      compiledFiles(
        policyDomain(
          { [COMMENT_FILE]: { attributes: [task, attribute] } },
          profileLayer()
        )
      )
    const before = await model(note())
    const after = await model(note(REQUIRED))
    const id = { org: randomUUID(), comment: randomUUID() }
    const insert = (comment: string) =>
      `insert into public.${COMMENT_TABLE} (id, org_id) values ('${comment}', '${id.org}')`
    await inModelTarget(after, async (url) => {
      await establish(url, before)
      await query(
        url,
        `insert into public.organization (id) values ('${id.org}')`
      )
      await insertUnnumbered(url, COMMENT_TABLE, id.comment, insert(id.comment))
      const artifact = await planKeepingNumbering(url, after)
      // Копій план не пише: номер міг би дати лише крок заповнення
      expect(carrierTables(artifact)).toEqual([])
      expect(
        artifact.steps
          .filter((s) => s.origin === "backfill")
          .map((s) => s.backfill!.rowsAtPlan)
      ).toEqual([1])
      await applyArtifact(url, artifact, after)
      expect(
        await one(
          url,
          `select code, note from public.${COMMENT_TABLE} where id = $1`,
          [id.comment]
        )
      ).toEqual({ code: null, note: "n/a" })
      await expectNumberingBack(url, COMMENT_TABLE, insert)
    })
  })

  // Копія коментаря міняє джерело під тим самим ім'ям, тож крок має лише
  // коментар; копія відповіді для плану жива, і нове значення їй пише тригер
  // поширення
  it("a table reached only by the propagation trigger keeps its rows unnumbered", async () => {
    const model = (target: { kind: string; name: string }) =>
      compiledFiles(
        policyDomain(
          containerChain(),
          {
            [REPLY_NOTE_FILE]: { numbering: { autonumber: false } },
            "catalogs/Epic/Epic.meta.json": {
              id: uuid(7630),
              kind: "Catalog",
              name: "Epic",
              physicalName: "epic",
              kindLabel: "epic",
              scope: "org",
              containerBinding: "project",
              attributes: [
                refAttribute(
                  7631,
                  "project",
                  "project_id",
                  ref("Catalog", "Project")
                ),
              ],
            },
            [COMMENT_FILE]: {
              ownership: undefined,
              attributes: [refAttribute(6051, "task", "task_id", target)],
            },
          },
          profileLayer()
        )
      )
    const before = await model(ref("Document", "Task"))
    const after = await model(ref("Catalog", "Epic"))
    const id = {
      org: randomUUID(),
      was: randomUUID(),
      now: randomUUID(),
      // Рядок з тим самим id є в обох цілях: інакше новий FK не став би
      source: randomUUID(),
      comment: randomUUID(),
      reply: randomUUID(),
    }
    const insert = (reply: string) =>
      `insert into public.${REPLY_TABLE} (id, org_id, comment_id)
         values ('${reply}', '${id.org}', '${id.comment}')`
    const copyOf = async (url: string) =>
      (
        await one<{ copy: string }>(
          url,
          `select comment_id_project_id as copy from public.${REPLY_TABLE} where id = $1`,
          [id.reply]
        )
      ).copy
    await inModelTarget(after, async (url) => {
      await establish(url, before)
      await query(
        url,
        `insert into public.organization (id) values ('${id.org}');
         insert into public.project (id, org_id)
           values ('${id.was}', '${id.org}'), ('${id.now}', '${id.org}');
         insert into public.task (id, org_id, date, project_id)
           values ('${id.source}', '${id.org}', now(), '${id.was}');
         insert into public.epic (id, org_id, project_id)
           values ('${id.source}', '${id.org}', '${id.now}');
         insert into public.${COMMENT_TABLE} (id, org_id, task_id)
           values ('${id.comment}', '${id.org}', '${id.source}');`
      )
      await insertUnnumbered(url, REPLY_TABLE, id.reply, insert(id.reply))
      expect(await copyOf(url)).toBe(id.was)
      const artifact = await planKeepingNumbering(url, after)
      expect(carrierTables(artifact)).toEqual([COMMENT_TABLE])
      // Поширення доходить і до ненумерованої `note`, але замка наперед там
      // не треба: писачі в неї не чекають до кінця застосування
      const locked = artifact.locks.map((l) => l.name)
      expect(locked).toContain(REPLY_TABLE)
      expect(locked).not.toContain(REPLY_NOTE_TABLE)
      await applyArtifact(url, artifact, after)
      expect(await copyOf(url)).toBe(id.now)
      expect(await codeOf(url, REPLY_TABLE, id.reply)).toBeNull()
      await expectNumberingBack(url, REPLY_TABLE, insert)
    })
  })
})
