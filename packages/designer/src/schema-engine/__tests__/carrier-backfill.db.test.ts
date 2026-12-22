import { randomUUID } from "node:crypto"
import pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { buildRuntimeCatalog, canonicalSnapshot } from "simetra/compiler"
import { buildPlan, executePlan, rehearsalReport } from "simetra/schema"
import {
  ATTACHMENTS_TABLE,
  CHECKLIST_TABLE,
  COMMENT_FILE,
  COMMENT_TABLE,
  containerChain,
  policyDomain,
  profileLayer,
  promotableTaskNote,
  refAttribute,
  REPLY_FILE,
  REPLY_NOTE_FILE,
  REPLY_NOTE_TABLE,
  REPLY_TABLE,
  TASK_FILE,
  TASK_NOTE_ADOPTED_TABLE,
  taskNoteMapping,
  uuid,
} from "../../../../simetra/test/support"
import { query } from "../../__tests__/support/db"
import {
  carrierTables,
  compiledFiles as compiled,
  dbs,
  engine,
  establish,
  inModelTarget,
  one,
  planned,
  promoted,
  ref,
  rehearsalOf,
  writer,
} from "./build-plan.support"

/**
 * Кроки копій носіїв на живих рядках (спека промоції §7.2). DB-рівень, бо
 * що двигун створить колонку копії до кроку, що тригери носіїв, механіки,
 * підписок і ефектів зроблять на `UPDATE` кроку і що промоція перейменує
 * таблицю до нього — вирішує Postgres на живих рядках, а не текст плану.
 * Це перший наскрізний план і перша промоція моделі з правами на базі.
 */

/**
 * Вихідна модель звичайного плану: `policyDomain()` без носіїв на `Task` і
 * без власності коментаря — тож у цільовій `task_checklist` отримує три копії
 * на одному зв'язку, а коментар і вкладення — копію шляху. Колонки з іменами
 * копій уже є з чужими значеннями (`docs/architecture/rights.md`
 * «Копії носіїв»): реквізит `legacyOwner` коментаря й `assignee` рядка ТЧ, яких
 * цільова модель не має.
 */
function sourceFiles(): Map<string, string> {
  const files = policyDomain(
    {
      [TASK_FILE]: {
        ownership: undefined,
        access: undefined,
        containerBinding: undefined,
      },
      [COMMENT_FILE]: {
        ownership: undefined,
        attributes: [
          refAttribute(6051, "task", "task_id", ref("Document", "Task")),
          refAttribute(
            6901,
            "legacyOwner",
            "task_id_assignee_id",
            ref("Catalog", "OrgMember")
          ),
        ],
      },
    },
    profileLayer()
  )
  // Рядок ТЧ `checklist` дописано у файл домену: шар зливає лише верхні ключі,
  // а повторювати всю ТЧ тут означало б копіювати фікстуру
  const task = JSON.parse(files.get(TASK_FILE)!) as {
    tabularSections: { attributes: unknown[] }[]
  }
  task.tabularSections[0]!.attributes.push(
    refAttribute(6902, "assignee", "assignee_id", ref("Catalog", "OrgMember"))
  )
  files.set(TASK_FILE, JSON.stringify(task))
  return files
}

/** Нова ТЧ коментаря в цільовій моделі: її таблицю план створює. */
const LINKS_TABLE = "task_comment_links"

/**
 * Цільова модель звичайного плану: `policyDomain()` і нова ТЧ `links`
 * коментаря, чия копія читає копію шляху коментаря. Таблицю створює двигун,
 * рядків у ній немає, тож кроку копій їй не належить — без неї вибір
 * створених таблиць у плані ніщо б не тримало.
 */
function targetFiles(): Map<string, string> {
  const files = policyDomain(profileLayer())
  const comment = JSON.parse(files.get(COMMENT_FILE)!) as {
    tabularSections: unknown[]
  }
  comment.tabularSections.push({
    id: uuid(6903),
    name: "links",
    physicalName: LINKS_TABLE,
    attributes: [
      {
        id: uuid(6904),
        name: "url",
        physicalName: "url",
        type: "String",
        length: 200,
      },
    ],
  })
  files.set(COMMENT_FILE, JSON.stringify(comment))
  return files
}

/**
 * Тригери ефектів дії (`docs/architecture/rights.md`
 * «Політики запису й ядро команди») на таблицях, за іменами.
 */
const effectsTriggers = (url: string, tables: string[]) =>
  query<{ table: string; trigger: string }>(
    url,
    `select c.relname as table, t.tgname as trigger
       from pg_trigger t
       join pg_class c on c.oid = t.tgrelid
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname = any($1)
        and t.tgname like '%simetra_effects%'
      order by 1, 2`,
    [tables]
  )

/** Повідомлення обробника підписки `CountComment` (`RAISE NOTICE`). */
const handlerNotice = (message: { message?: string }): string | undefined =>
  message.message?.startsWith("count_comment:") === true
    ? message.message
    : undefined

/** Повідомлення обробника, що надходять клієнту `client`, — у `fired`. */
function collect(client: pg.ClientBase, fired: string[]): void {
  client.on("notice", (message) => {
    const notice = handlerNotice(message)
    if (notice !== undefined) fired.push(notice)
  })
}

/** Повідомлення обробника за час одного запиту `sql` на власному з'єднанні. */
async function noticesOf(url: string, sql: string): Promise<string[]> {
  const fired: string[] = []
  const client = new pg.Client({ connectionString: url })
  collect(client, fired)
  await client.connect()
  try {
    await client.query(sql)
  } finally {
    await client.end()
  }
  return fired
}

type Connect = typeof pg.Pool.prototype.connect

/**
 * Повідомлення обробника на з'єднаннях пулу порту застосування до `url` за
 * час `fn`. Обробник лише перевіряє й сповіщає сесію, що пише, —
 * сесію раннера, тож збирач чіпляється до клієнтів пулу. Фільтр за `url`:
 * ціль кожного тесту — власна база, а тести файлу конкурентні.
 */
async function poolNotices<T>(
  url: string,
  fn: () => Promise<T>
): Promise<{ value: T; fired: string[]; connections: number }> {
  const fired: string[] = []
  let connections = 0
  const connect: Connect = pg.Pool.prototype.connect
  // Підміна прототипу — на весь файл, тож чужі виклики, зокрема `connect` зі
  // зворотним викликом усередині `pool.query`, ідуть в оригінал як є
  const observed = function (this: pg.Pool, ...args: unknown[]) {
    if (args.length > 0 || this.options.connectionString !== url)
      return Reflect.apply(connect, this, args) as unknown
    const connected = Reflect.apply(connect, this, []) as Promise<pg.PoolClient>
    return connected.then((client) => {
      connections++
      collect(client, fired)
      return client
    })
  } as Connect
  const spy = vi
    .spyOn(pg.Pool.prototype, "connect")
    .mockImplementation(observed)
  try {
    return { value: await fn(), fired, connections }
  } finally {
    spy.mockRestore()
  }
}

describe.concurrent("carrier copy steps on live rows", () => {
  it("a plain plan backfills a path copy and the tabular copy reading it", async () => {
    const before = await compiled(sourceFiles())
    const after = await compiled(targetFiles())
    const id = {
      org: randomUUID(),
      u1: randomUUID(),
      u2: randomUUID(),
      region: randomUUID(),
      project: randomUUID(),
      task: randomUUID(),
      line: randomUUID(),
      comment: randomUUID(),
      attachment: randomUUID(),
      orphan: randomUUID(),
    }
    await inModelTarget(after, async (url) => {
      await establish(url, before)
      // Кілька операторів в одному запиті не приймають параметрів, а id —
      // згенеровані uuid, тож літерали безпечні
      const inserted = await noticesOf(
        url,
        `insert into public.organization (id) values ('${id.org}');
         insert into public.org_member (id, org_id)
           values ('${id.u1}', '${id.org}'), ('${id.u2}', '${id.org}');
         insert into public.region (id, org_id) values ('${id.region}', '${id.org}');
         insert into public.project (id, org_id) values ('${id.project}', '${id.org}');
         insert into public.task (id, org_id, date, assignee_id, region_id, project_id)
           values ('${id.task}', '${id.org}', now(), '${id.u1}', '${id.region}', '${id.project}');
         insert into public.${CHECKLIST_TABLE} (id, org_id, parent_id, line_number, note, assignee_id)
           values ('${id.line}', '${id.org}', '${id.task}', 1, 'a', '${id.u2}');
         insert into public.${COMMENT_TABLE} (id, org_id, task_id)
           values ('${id.comment}', '${id.org}', '${id.task}');
         insert into public.${ATTACHMENTS_TABLE} (id, org_id, parent_id, line_number, label)
           values ('${id.attachment}', '${id.org}', '${id.comment}', 1, 'a');
         insert into public.${COMMENT_TABLE} (id, org_id, task_id, task_id_assignee_id)
           values ('${id.orphan}', '${id.org}', null, '${id.u2}');`
      )
      const commentVersion = () =>
        one<{ version: string }>(
          url,
          `select version::text from public.${COMMENT_TABLE} where id = $1`,
          [id.comment]
        )
      const versionBefore = await commentVersion()
      // Позитивний контроль: підписка `onWrite` сповістила на кожній вставці
      // коментаря, тож «повідомлень немає» нижче — не порожній висновок
      expect(inserted).toEqual(["count_comment:INSERT", "count_comment:INSERT"])

      const artifact = planned(
        await buildPlan(engine, dbs, after, { target: { url } }, [])
      )
      // Id кроків наскрізні: кроки копій продовжують нумерацію двигуна
      expect(artifact.steps.map((s) => s.id)).toEqual(
        artifact.steps.map((_, i) => `s${i + 1}`)
      )
      // Копія вкладення читає копію коментаря — її оператор пізніше;
      // створена планом таблиця `links` кроку не має
      expect(carrierTables(artifact)).toEqual([
        CHECKLIST_TABLE,
        COMMENT_TABLE,
        ATTACHMENTS_TABLE,
      ])
      // `docs/architecture/rights.md` «Копії носіїв»: `legacyOwner` коментаря й
      // `assignee` рядка ТЧ — звичайні колонки з даними під іменами копій, тож
      // їхні оператори перезаписують чужі дані: `destructive` з дозволом. Копія
      // вкладення — чисте заповнення без дозволу
      const carriers = artifact.steps.filter((s) => s.origin === "carriers")
      expect(
        carriers.map((s) => ({
          table: s.lockedTables[0]!.name,
          class: s.class,
        }))
      ).toEqual([
        { table: CHECKLIST_TABLE, class: "destructive" },
        { table: COMMENT_TABLE, class: "destructive" },
        { table: ATTACHMENTS_TABLE, class: "dataStep" },
      ])
      const overwriting = carriers
        .filter((s) => s.class === "destructive")
        .map((s) => s.id)
      const apply = (allow: string[]) =>
        executePlan(writer, { url }, artifact, {
          mode: "apply",
          planHash: artifact.planHash,
          allow,
          snapshot: canonicalSnapshot(after),
          runtimeCatalog: buildRuntimeCatalog(after),
        })
      // Без дозволу на перезапис — відмова до будь-якого запису
      const refused = await apply(
        artifact.requiredPermissions.filter((p) => !overwriting.includes(p))
      )
      expect(refused).toMatchObject({
        status: "refused",
        diagnostics: [
          {
            code: "apply.permission-required",
            params: { items: overwriting.join(", ") },
          },
        ],
      })
      const {
        value: outcome,
        fired,
        connections,
      } = await poolNotices(url, () => apply(artifact.requiredPermissions))
      // Збирач справді слухав сесію раннера: інакше `fired` нижче порожній
      // без доказу
      expect(connections).toBeGreaterThan(0)
      expect(outcome.diagnostics).toEqual([])
      expect(outcome.status).toBe("committed")

      // Створена таблиця теж несе копію: без неї відсутність її кроку вище
      // нічого б не доводила
      expect(
        await query(
          url,
          `select column_name from information_schema.columns
            where table_schema = 'public' and table_name = $1
              and column_name = 'task_id_assignee_id'`,
          [LINKS_TABLE]
        )
      ).toEqual([{ column_name: "task_id_assignee_id" }])

      // Тригери ефектів є на кожній таблиці кроку — інакше висновок
      // «тригер мовчить» нижче доводився б порожньо
      const tables = [CHECKLIST_TABLE, COMMENT_TABLE, ATTACHMENTS_TABLE]
      expect(await effectsTriggers(url, tables)).toEqual(
        tables.flatMap((table) => [
          { table, trigger: `${table}_simetra_effects` },
          { table, trigger: `${table}_simetra_effects_update` },
        ])
      )

      expect(
        await query(
          url,
          `select id, task_id_assignee_id as copy from public.${COMMENT_TABLE} order by id = $1 desc`,
          [id.comment]
        )
      ).toEqual([
        { id: id.comment, copy: id.u1 },
        // Рядок без задачі отримує NULL, а не старе значення під іменем копії
        { id: id.orphan, copy: null },
      ])
      expect(
        await one(
          url,
          `select task_id_assignee_id as copy from public.${ATTACHMENTS_TABLE} where id = $1`,
          [id.attachment]
        )
      ).toEqual({ copy: id.u1 })
      expect(
        await one(
          url,
          `select assignee_id, region_id, project_id from public.${CHECKLIST_TABLE} where id = $1`,
          [id.line]
        )
      ).toEqual({
        assignee_id: id.u1,
        region_id: id.region,
        project_id: id.project,
      })
      // Зміна лише копій — не зміна змісту: механіка й підписка мовчать
      expect(await commentVersion()).toEqual(versionBefore)
      expect(fired).toEqual([])
    })
  })

  // Спека прав контейнера §2: ланцюжок, доданий над наповненими таблицями,
  // заповнюється рівень за рівнем — копія рівня читає вже заповнену копію
  // рівня вище, тож неправильний порядок лишив би її порожньою.
  it("a chain added over filled tables backfills every level", async () => {
    const unbound = { containerBinding: undefined }
    const before = await compiled(
      policyDomain(
        containerChain(),
        {
          [COMMENT_FILE]: unbound,
          [REPLY_FILE]: unbound,
          [REPLY_NOTE_FILE]: unbound,
        },
        profileLayer()
      )
    )
    const after = await compiled(policyDomain(containerChain(), profileLayer()))
    const id = {
      org: randomUUID(),
      project: randomUUID(),
      task: randomUUID(),
      comment: randomUUID(),
      attachment: randomUUID(),
      reply: randomUUID(),
      note: randomUUID(),
    }
    await inModelTarget(after, async (url) => {
      await establish(url, before)
      await query(
        url,
        `insert into public.organization (id) values ('${id.org}');
         insert into public.project (id, org_id) values ('${id.project}', '${id.org}');
         insert into public.task (id, org_id, date, project_id)
           values ('${id.task}', '${id.org}', now(), '${id.project}');
         insert into public.${COMMENT_TABLE} (id, org_id, task_id)
           values ('${id.comment}', '${id.org}', '${id.task}');
         insert into public.${ATTACHMENTS_TABLE} (id, org_id, parent_id, line_number, label)
           values ('${id.attachment}', '${id.org}', '${id.comment}', 1, 'a');
         insert into public.${REPLY_TABLE} (id, org_id, comment_id)
           values ('${id.reply}', '${id.org}', '${id.comment}');
         insert into public.${REPLY_NOTE_TABLE} (id, org_id, reply_id)
           values ('${id.note}', '${id.org}', '${id.reply}');`
      )
      const artifact = planned(
        await buildPlan(engine, dbs, after, { target: { url } }, [])
      )
      expect(carrierTables(artifact)).toEqual([
        COMMENT_TABLE,
        REPLY_TABLE,
        REPLY_NOTE_TABLE,
        ATTACHMENTS_TABLE,
      ])
      const outcome = await executePlan(writer, { url }, artifact, {
        mode: "apply",
        planHash: artifact.planHash,
        allow: artifact.requiredPermissions,
        snapshot: canonicalSnapshot(after),
        runtimeCatalog: buildRuntimeCatalog(after),
      })
      expect(outcome.diagnostics).toEqual([])
      expect(outcome.status).toBe("committed")
      expect(
        await query(
          url,
          `select 'comment' as level, task_id_project_id as copy from public.${COMMENT_TABLE} where id = $1
           union all select 'attachment', task_id_project_id from public.${ATTACHMENTS_TABLE} where id = $2
           union all select 'reply', comment_id_project_id from public.${REPLY_TABLE} where id = $3
           union all select 'note', reply_id_project_id from public.${REPLY_NOTE_TABLE} where id = $4`,
          [id.comment, id.attachment, id.reply, id.note]
        )
      ).toEqual(
        ["comment", "attachment", "reply", "note"].map((level) => ({
          level,
          copy: id.project,
        }))
      )
    })
  })

  it("a promotion backfills the copy of the renamed table", async () => {
    const p = await promoted(
      policyDomain(promotableTaskNote(), profileLayer()),
      taskNoteMapping()
    )
    const id = {
      org: randomUUID(),
      u1: randomUUID(),
      task: randomUUID(),
      note: randomUUID(),
    }
    await inModelTarget(p.after, async (url) => {
      await establish(url, p.before)
      await query(
        url,
        `insert into public.organization (id) values ('${id.org}');
         insert into public.org_member (id, org_id) values ('${id.u1}', '${id.org}');
         insert into public.task (id, org_id, date, assignee_id)
           values ('${id.task}', '${id.org}', now(), '${id.u1}');
         insert into public.${TASK_NOTE_ADOPTED_TABLE} (id, name, task_id, org_id)
           values ('${id.note}', 'n', '${id.task}', '${id.org}');`
      )
      const artifact = planned(
        await buildPlan(engine, dbs, p.after, { target: { url } }, [p.input])
      )
      expect(carrierTables(artifact)).toEqual(["task_note"])
      const base = {
        planHash: artifact.planHash,
        allow: artifact.requiredPermissions,
        snapshot: canonicalSnapshot(p.after),
        runtimeCatalog: buildRuntimeCatalog(p.after),
      }
      const rehearsed = await executePlan(writer, { url }, artifact, {
        ...base,
        mode: "rehearse",
        rehearsal: await rehearsalOf(p.after, artifact),
      })
      if (rehearsed.status !== "rolledBack")
        throw new Error(
          `rehearsal ${rehearsed.status}: ${JSON.stringify(rehearsed.diagnostics)}`
        )
      expect(rehearsed.diagnostics).toEqual([])
      const outcome = await executePlan(writer, { url }, artifact, {
        ...base,
        mode: "apply",
        report: rehearsalReport(artifact.planHash, rehearsed.evidence),
      })
      expect(outcome.diagnostics).toEqual([])
      expect(outcome.status).toBe("committed")
      expect(
        await one(
          url,
          "select task_id_assignee_id as copy from public.task_note where id = $1",
          [id.note]
        )
      ).toEqual({ copy: id.u1 })
    })
  })
})
