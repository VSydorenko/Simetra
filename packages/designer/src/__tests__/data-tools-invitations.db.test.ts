import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import pg from "pg"
import { describe, expect, it } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import { PLATFORM_ROLES } from "simetra/model"
import {
  INVITATIONS,
  ORG_ADMIN_ID,
  TASK_VIEWER_ID,
  adminRoles,
  policyDomain,
  profileLayer,
} from "../../../simetra/test/support"
import { dataResource } from "../io/data"
import { dataCommandTool } from "../tools/data-tools"
import { invoke } from "../tools/invoke"
import {
  markDevelopmentDatabase,
  seedMarker,
  seedRuntimeActor,
  seedUnderMaintenance,
  withModelTarget,
  withRuntimeLogin,
} from "./support/db"
import { REQUEST_ROLE } from "./data-tools.support"

/**
 * Спека запрошень §4, крок 2: `data-command` не видає запрошень за жодних прапорців —
 * результат інструмента читає модель, і секрет ліг би в її контекст. Ціль із
 * видом із запрошеннями, учасником, що очікує, і актором, який має право
 * видати: без відмови інструмента видача з `--allow-rights-write` пройшла б,
 * тож відмову доводить відсутність запису запрошення в базі. DB — бо без
 * справжніх прав ядра видача однаково відмовила б з іншої причини.
 */

const ENV = "APP_DATA"
const MEMBER = { kind: "Catalog" as const, name: "OrgMember" }

describe("data-command and issueInvitation", () => {
  it("is refused with and without --agent and with --allow-rights-write; nothing is issued", async () => {
    const files = policyDomain(INVITATIONS, adminRoles(), profileLayer())
    const { model, diagnostics } = await compile(files)
    expect(diagnostics).toEqual([])
    const root = await mkdtemp(join(tmpdir(), "simetra-data-invitations-"))
    const dir = join(root, "metadata")
    try {
      for (const [path, content] of files) {
        await mkdir(dirname(join(dir, path)), { recursive: true })
        await writeFile(join(dir, path), content)
      }
      await withModelTarget(model!, async (url) => {
        const owner = new pg.Client({ connectionString: url })
        await owner.connect()
        try {
          await seedMarker(owner, buildRuntimeCatalog(model!))
          await markDevelopmentDatabase(url)
          const admin = await seedRuntimeActor(owner, [ORG_ADMIN_ID])
          const pending = randomUUID()
          await seedUnderMaintenance(owner, async () => {
            await owner.query(
              "INSERT INTO public.org_member (id, org_id) VALUES ($1, $2)",
              [pending, admin.org]
            )
            await owner.query(
              "INSERT INTO public.org_role_assignments (id, org_id, subject, archetype) VALUES ($1, $2, $3, $4)",
              [randomUUID(), admin.org, pending, TASK_VIEWER_ID]
            )
          })
          await withRuntimeLogin(
            url,
            [PLATFORM_ROLES.command, REQUEST_ROLE],
            async (login) => {
              const command = (o: {
                agent?: string
                allowRightsWrite: boolean
              }) =>
                invoke(
                  dataCommandTool,
                  {
                    operations: [
                      {
                        action: "issueInvitation",
                        object: MEMBER,
                        id: pending,
                      },
                    ],
                  },
                  {
                    dir,
                    readOnly: false,
                    allowDatabaseWrite: false,
                    allowDataWrite: true,
                    allowRightsWrite: o.allowRightsWrite,
                    dryRun: false,
                    confirmed: false,
                    channel: "mcp",
                    data: dataResource(
                      { [ENV]: login },
                      {
                        urlEnv: ENV,
                        as: admin.user,
                        ...(o.agent === undefined ? {} : { agent: o.agent }),
                      }
                    ),
                    dataEnv: ENV,
                  }
                )
              for (const flags of [
                { allowRightsWrite: false },
                { allowRightsWrite: true },
                { allowRightsWrite: true, agent: randomUUID() },
              ]) {
                const result = await command(flags)
                expect(result, JSON.stringify(flags)).toMatchObject({
                  ok: false,
                  refusal: { reason: "refused" },
                })
                expect(result.refusal!.message).toContain("issueInvitation")
                expect(result).not.toHaveProperty("data")
              }
              const { rows } = await owner.query(
                "SELECT count(*)::int AS n FROM simetra.invitations"
              )
              expect(rows).toEqual([{ n: 0 }])
            },
            "runtime_dti"
          )
        } finally {
          await owner.end()
        }
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 180_000)
})
