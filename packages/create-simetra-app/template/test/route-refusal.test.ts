import { describe, expect, it } from "vitest"
import { routeRefusal } from "../src/server/route-refusal"
import { useJournalCapture } from "./journal-capture"

const journal = useJournalCapture({}, { reset: false })

const RID = "44444444-4444-4444-8444-444444444444"
const request = () =>
  new Request("https://app.test/x", {
    headers: { "x-simetra-request-id": RID },
  })

// Р-ПГ5Б-6: кожна причина, яку видають маршрути шаблону, має текст за
// «Messages for agents» з кодом-причиною в кінці
describe("routeRefusal", () => {
  it.each([
    ["origin", 403],
    ["unauthenticated", 401],
    ["no-user", 401],
    ["invalid", 400],
    ["session-changed", 401],
    ["unavailable", 503],
    ["files-not-configured", 404],
    ["file-forbidden", 403],
    ["file-header-invalid", 400],
    ["file-encoding-not-allowed", 415],
    ["file-type-not-allowed", 415],
    ["file-too-large", 413],
    ["files-busy", 503],
    ["file-window-expired", 408],
    ["file-upload-aborted", 400],
    ["internal", 500],
  ] as const)(
    "%s: body with reason, message and requestId, Request-Id header",
    async (reason, status) => {
      const response = routeRefusal(request(), status, reason)
      expect(response.status).toBe(status)
      expect(response.headers.get("request-id")).toBe(RID)
      const body = (await response.json()) as Record<string, unknown>
      expect(Object.keys(body).sort()).toEqual([
        "message",
        "reason",
        "requestId",
      ])
      expect(body).toMatchObject({ reason, requestId: RID })
      expect(body.message).toEqual(expect.stringMatching(/\S/))
      expect(body.message).toContain(`(${reason})`)
      if (reason === "files-not-configured")
        for (const name of [
          "SIMETRA_S3_ENDPOINT",
          "SIMETRA_S3_BUCKET",
          "SIMETRA_S3_ACCESS_KEY_ID",
          "SIMETRA_S3_SECRET_ACCESS_KEY",
          "SIMETRA_S3_REGION",
        ])
          expect(body.message).toContain(name)
    }
  )

  it("journals an info refusal below 500", () => {
    routeRefusal(request(), 401, "unauthenticated")
    expect(journal.named("host.route-refusal")).toMatchObject([
      {
        SeverityText: "INFO",
        Attributes: {
          requestId: RID,
          "http.status": 401,
          "attributes.reason": "unauthenticated",
        },
      },
    ])
  })

  // Збій 5xx журналює виклик своєю подією `warn`/`error`
  it.each([
    ["unavailable", 503],
    ["internal", 500],
  ] as const)("journals no refusal for %s (%i)", (reason, status) => {
    routeRefusal(request(), status, reason)
    expect(journal.named("host.route-refusal")).toEqual([])
  })
})
