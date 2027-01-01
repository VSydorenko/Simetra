import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { expect, it, onTestFinished } from "vitest"
import {
  establish,
  inTarget,
  EMPTY,
} from "../schema-engine/__tests__/build-plan.support"
import {
  cat,
  col,
  ct,
  fromFile,
  moved,
  planGroup,
} from "../schema-engine/__tests__/move-group.support"
import { runTool } from "../cli/command"
import { databaseResource } from "../io/database"
import { toolByName } from "../tools/catalog"
import { invoke } from "../tools/invoke"
import type { ApplyData } from "../tools/apply-tools"
import type { InvokeOptions, ToolResult } from "../tools/types"
import {
  entries,
  model,
  moveTo,
  old,
  text,
  withCopyOf,
  writeProject,
} from "./group-tool.support"
import { connectMcp } from "./helpers/mcp-client"
import { query } from "./support/db"

/**
 * Вивід інструмента `apply` для плану з групою (спека промоції §8.2, §8.4):
 * значення, ключі й імена людей є лише в `data` репетиції, а не в
 * діагностиках, файлах `plans/` чи виводі застосування.
 */
const ENV = "SIMETRA_DATABASE_URL"
/** Група репетирує лише на копії: тут вона власна, бо контейнер — це секунди. */
const COPY = "TEST_COPY_URL"
const apply = toolByName("apply")!

/** Ключі з власним префіксом: збіг із id метаданих у файлі плану неможливий. */
const key = (n: number) =>
  `deadbeef-0000-4000-8000-${String(n).padStart(12, "0")}`
const LONG = `HEADMARK${"x".repeat(300)}TAILMARK`
const PERSON = "Zed Quillfeather"
const UNFIT = "BADPRICE-QZ"
const LOSSY = "771.005"
const MARKS = ["HEADMARK", PERSON, UNFIT, LOSSY, "deadbeef-"]

const plansText = async (root: string) =>
  (
    await Promise.all(
      (await readdir(join(root, "plans"))).map((name) =>
        readFile(join(root, "plans", name), "utf8")
      )
    )
  ).join("\n")

const data = (r: ToolResult) => r.data as ApplyData
const codes = (r: ToolResult) => r.diagnostics.map((d) => d.code)
const shown = (r: ToolResult, channel: "cli" | "mcp" = "cli") =>
  apply.present!.text!(r.data as never, {
    channel,
    ok: r.ok,
    written: r.written,
    diagnostics: r.diagnostics,
    report: "",
  })!
const clean = (output: string) => {
  for (const mark of MARKS) expect(output).not.toContain(mark)
}

it("shows the row findings of a group rehearsal, asks for loss: at apply and keeps values out of everything else", async () => {
  const before = await entries({
    [ct("Item")]: old(8101, "Item", [
      col(8111, "title", "title", { ...text, notNull: true }),
      col(8112, "price", "price", text),
      col(8113, "tag", "tag", text),
      col(8114, "keeper", "keeper", text),
    ]),
    [ct("Note")]: old(8102, "Note", [col(8121, "body", "body", text)]),
  })
  const after = await entries({
    [cat("Item")]: moveTo(8101, "Item", [
      col(8112, "price", "price", {
        type: "Numeric",
        precision: 9,
        scale: 2,
      }),
      col(8113, "tag", "tag", { type: "String", length: 9 }),
      // Назва з пробілом: пункт `loss:` мусить пережити оболонку
      col(8114, "keeper", "keeper name", { type: "String", length: 3 }),
    ]),
    [cat("Note")]: moveTo(8102, "Note", []),
  })
  const beforeModel = await model(before)
  const afterModel = await model(after)
  await inTarget(EMPTY, async (url) => {
    await establish(url, beforeModel)
    // 25 втрат ціни — більше за межу показу
    await query(
      url,
      `insert into app.items (id, title, price)
         select ('deadbeef-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 't', '${LOSSY}'
         from generate_series(1, 25) n;
       insert into app.items (id, title, price, tag, keeper) values
         ('${key(90)}', 't', '1', '${LONG}', '${PERSON}'),
         ('${key(91)}', 't', '${UNFIT}', null, null)`
    )
    const artifact = fromFile(
      await planGroup(url, afterModel, [
        moved("items", {
          id: "id",
          description: "title",
          price: "price",
          tag: "tag",
          "keeper name": "keeper",
        }),
        moved("notes", { id: "id", description: "body" }),
      ])
    )
    const p = await writeProject(artifact, after)
    const options: InvokeOptions = {
      dir: p.dir,
      readOnly: false,
      allowDatabaseWrite: true,
      dryRun: false,
      confirmed: true,
      channel: "cli",
      database: databaseResource({ [ENV]: url }, { url: ENV }),
    }
    const env: Record<string, string> = { [ENV]: url }
    /** Копія з теперішніх рядків цілі. */
    const onCopy = <T>(fn: () => Promise<T>) =>
      withCopyOf(url, (copy) => {
        env[COPY] = copy
        return fn()
      })
    const run = (input: Record<string, unknown>) =>
      invoke(
        apply,
        {
          plan: p.plan,
          planHash: artifact.planHash,
          allow: artifact.requiredPermissions,
          ...input,
        },
        { ...options, env }
      )
    const diagnostics: unknown[] = []

    // Без звіту репетиції пунктів `loss:` судити нічим
    expect(codes(await run({}))).toEqual(["apply.rehearsal-required"])

    // Вада, яку треба виправити: відмова, і саме вона несе список
    const client = await connectMcp({
      dir: p.dir,
      readOnly: false,
      allowDatabaseWrite: true,
      database: options.database,
      env,
    })
    onTestFinished(() => client.close())
    const [refused, cli] = await onCopy(
      async () =>
        [
          await client.callTool({
            name: "apply",
            arguments: {
              plan: p.plan,
              planHash: artifact.planHash,
              allow: artifact.requiredPermissions,
              rehearse: true,
              copyUrlEnv: COPY,
              confirm: true,
            },
          }),
          await runTool(
            apply,
            {
              _: [p.plan, p.dir],
              "plan-hash": artifact.planHash,
              allow: artifact.requiredPermissions.join(","),
              rehearse: true,
              "copy-url-env": COPY,
              yes: true,
            },
            () => Promise.resolve(""),
            process.cwd(),
            env
          ),
        ] as const
    )
    expect(refused.isError).toBe(true)
    const structured = refused.structuredContent as unknown as ApplyData & {
      diagnostics: { code: string }[]
    }
    expect(structured.status).toBe("refused")
    expect(structured.diagnostics.map((d) => d.code)).toEqual([
      "apply.promotion-rows",
    ])
    diagnostics.push(structured.diagnostics)
    const found = JSON.stringify(structured.rows)
    for (const mark of MARKS) expect(found).toContain(mark)
    // Довге значення обрізане з позначкою
    expect(found).not.toContain("TAILMARK")
    expect(found).toContain(`(truncated, ${LONG.length} characters)`)
    const listed = (refused.content as { text: string }[])[0]!.text
    expect(listed).toContain(UNFIT)
    expect(listed).toContain(
      "not checked: app.notes has no rows in this database"
    )
    // Перелік обмежений, кількість повна, решта — запитом із налаштуваннями
    expect(listed).toContain("20 of 25 rows shown")
    expect(listed).toContain("set_config('search_path'")
    expect(listed).toContain('"loss:app.items.price","loss:app.items.tag"')

    // Командний рядок: той самий список і код 1
    expect(cli.exitCode, cli.stderr).toBe(1)
    expect(cli.stdout).toContain("rehearse: refused by the row checks")
    expect(cli.stdout).toContain(UNFIT)
    // Рядок згоди годиться дослівно: пункти самого плану разом із `loss:`
    expect(artifact.requiredPermissions).not.toEqual([])
    const consent = [
      ...artifact.requiredPermissions,
      "loss:app.items.price",
      "loss:app.items.tag",
      'loss:app.items."keeper name"',
    ]
    expect(cli.stdout).toContain(`--allow '${consent.join(",")}'`)

    await query(url, `update app.items set price = '1' where id = '${key(91)}'`)
    const rehearsed = await onCopy(() =>
      run({ rehearse: true, copyUrlEnv: COPY })
    )
    expect(rehearsed.diagnostics).toEqual([])
    expect(data(rehearsed).report).not.toBeNull()
    expect(JSON.stringify(data(rehearsed).rows)).toContain(PERSON)
    expect(shown(rehearsed)).toContain(`--allow '${consent.join(",")}'`)
    expect(shown(rehearsed)).toContain(
      "not checked: app.notes has no rows in this database"
    )

    // Без згоди на втрати — відмова ще до бази, за пунктами звіту
    const allow = data(rehearsed).rows!.allow
    expect(allow).toEqual(consent)
    const loss = consent.filter((item) => item.startsWith("loss:"))
    const denied = await run({})
    expect(codes(denied)).toEqual(["apply.permission-required"])
    for (const item of loss)
      expect(denied.diagnostics[0]!.message).toContain(item)

    // Нова вада після репетиції: застосування спиняє під замками
    await query(
      url,
      `insert into app.items (id, title, price) values ('${key(92)}', 't', '${UNFIT}')`
    )
    const blocked = await run({
      allow,
    })
    expect(codes(blocked)).toEqual(["apply.promotion-rows"])
    await query(url, `delete from app.items where id = '${key(92)}'`)

    const applied = await run({ allow })
    expect(applied.diagnostics).toEqual([])
    expect(data(applied).status).toBe("committed")
    expect(
      data(applied).losses!.map((l) => [l.columns.join(), l.rows])
    ).toEqual([
      ["price", 25],
      ["tag", 1],
      ["keeper name", 1],
    ])
    expect(shown(applied)).toContain("loss app.items (price): 25 row(s)")

    for (const r of [denied, blocked, applied])
      clean(`${JSON.stringify(r)}\n${shown(r)}`)
    clean(JSON.stringify([diagnostics, rehearsed.diagnostics]))
    clean(await plansText(p.root))
  })
}, 180_000)
