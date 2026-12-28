import { compile, type CompiledModel } from "simetra/compiler"
import {
  acceptDebt,
  policyDomain,
  runtimeValuesLayer,
} from "../../../../simetra/test/support"
import { withObjectModule } from "./object-module"

const GAUGE_FILE = "catalogs/Gauge/Gauge.meta.json"

/** Файли проєкту, де `Gauge` оголошує подію `filling` і має модуль. */
export async function fillingProject(): Promise<ReadonlyMap<string, string>> {
  const files = new Map(policyDomain(runtimeValuesLayer()))
  const gauge = JSON.parse(files.get(GAUGE_FILE)!) as Record<string, unknown>
  files.set(
    GAUGE_FILE,
    JSON.stringify({ ...gauge, events: [{ event: "filling" }] })
  )
  return acceptDebt(withObjectModule(files, GAUGE_FILE))
}

export async function modelWithFilling(): Promise<CompiledModel> {
  const { model, diagnostics } = await compile(await fillingProject())
  if (model === undefined) throw new Error(JSON.stringify(diagnostics))
  return model
}
