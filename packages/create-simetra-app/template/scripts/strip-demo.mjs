// Прибирає демо-об'єкти `Client`, `Contract`, `Country`, `ClientFile` і `ClientStatus` і приклад «Склад» із копії шаблону: метадані,
// маршрути, seed і розділ `seed` у `package.json`. Код хоста демо не знає —
// його читають лише `src/demo-config.ts` і `src/server/object-modules.ts`, які
// скрипт замінює порожньою формою.
// Потім перегенеровує каталоги й дерево маршрутів, тож копія з власними
// метаданими проходить `generate`, `typecheck` і `build`.
//
//   node scripts/strip-demo.mjs [<тека копії>]   (типово — тека шаблону)
import { createRequire } from "node:module"
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { generateCatalogs } from "./generate-catalogs.mjs"
import config from "../simetra.config.ts"

const DEMO_PATHS = [
  "metadata/catalogs/Client",
  "metadata/catalogs/Contract",
  "metadata/catalogs/Country",
  "metadata/catalogs/ClientFile",
  "metadata/catalogs/Product",
  "metadata/enumerations/ClientStatus",
  "metadata/documents/GoodsReceipt",
  "metadata/documents/GoodsIssue",
  "metadata/documents/Payment",
  "metadata/accumulation-registers/Stock",
  "metadata/accumulation-registers/Sales",
  "metadata/accumulation-registers/Settlements",
  "metadata/information-registers/ProductPrices",
  "metadata/reports/Sales",
  "metadata/reports/Stock",
  "metadata/subsystems/Main",
  "metadata/subsystems/Sales",
  "metadata/subsystems/Warehouse",
  "metadata/roles/WarehouseKeeper",
  "metadata/roles/ClientFileUploader",
  "metadata/roles/ClientOwner",
  "metadata/roles/ClientReader",
  "metadata/roles/Administrator",
  "src/routes/clients",
  "src/routes/contracts",
  "src/routes/countries",
  "src/routes/products",
  "src/routes/goods-receipts",
  "src/routes/goods-issues",
  "src/routes/payments",
  "src/routes/reports",
  "src/routes/registers",
  "src/server/stock-shortage.ts",
  "scripts/seed.mjs",
]

export const EMPTY_DEMO_CONFIG = `import { Book } from "lucide-react"
import type { FrameOptions } from "simetra/shell"
import type { ReportItems } from "simetra/ui"
import type { InterfaceCodeNames } from "../generated/interface-names"

// Демо-об'єктів немає (\`scripts/strip-demo.mjs\`): додайте власні маршрути й
// заповніть ці значення за потреби.

/** Стратегія резидентності за об'єктом; решта об'єктів — вікном. */
export const RESIDENCY: Readonly<Record<string, "full" | "window">> = {}

/** Куди йде користувач після входу. */
export const HOME_PATH: string = "/"

/**
 * Меню рамки: розділи — підсистеми метаданих, усі або вкладені в \`menu\`.
 * Іконку нового об'єкта додайте сюди: пропущену називає \`tsc\`.
 */
export const FRAME: FrameOptions<InterfaceCodeNames> = {
  icons: { book: Book },
}

/** Свої пункти меню числа у звітах, за назвою звіту. */
export const REPORT_ITEMS: ReportItems = {}
`

export const EMPTY_OBJECT_MODULES = `import type { ObjectModule } from "simetra/model"

/**
 * Object modules of the application by the key "<Kind>.<Name>". Write a module
 * next to the metadata of its object (<Name>.module.ts) with defineObjectModule
 * and the entity types of generated/entities.d.ts, then add it here.
 */
export const objectModules: Readonly<Record<string, ObjectModule<object>>> = {}
`

// Реєстр Start дописує сам плагін Vite, а не генератор маршрутів: хвіст
// файла береться зі старого дерева
const START_TAIL = "\nimport type { getRouter }"

async function regenerateRouteTree(root) {
  const react = createRequire(join(root, "package.json")).resolve(
    "@tanstack/react-start/package.json"
  )
  const generator = createRequire(react).resolve("@tanstack/router-generator")
  const { Generator, getConfig } = await import(generator)
  const file = join(root, "src/routeTree.gen.ts")
  const old = readFileSync(file, "utf8")
  const tail = old.includes(START_TAIL)
    ? old.slice(old.indexOf(START_TAIL))
    : ""
  const routerConfig = getConfig(
    {
      target: "react",
      routesDirectory: "./src/routes",
      generatedRouteTree: "./src/routeTree.gen.ts",
      quoteStyle: "single",
      semicolons: false,
    },
    root
  )
  await new Generator({ config: routerConfig, root }).run()
  if (tail !== "") {
    writeFileSync(file, readFileSync(file, "utf8").trimEnd() + "\n" + tail)
  }
}

/** Прибирає демо з копії шаблону в `root` і перегенеровує похідне. */
export async function stripDemo(root) {
  // Повторний запуск затер би `demo-config.ts` і власні `Client`/`Country`
  // споживача: без жодного демо-шляху скрипт нічого не робить
  if (!DEMO_PATHS.some((path) => existsSync(join(root, path)))) {
    throw new Error(`strip-demo: ${root} has no demo objects left`)
  }
  for (const path of DEMO_PATHS)
    rmSync(join(root, path), { recursive: true, force: true })
  writeFileSync(join(root, "src/demo-config.ts"), EMPTY_DEMO_CONFIG)
  writeFileSync(
    join(root, "src/server/object-modules.ts"),
    EMPTY_OBJECT_MODULES
  )
  const manifestPath = join(root, "package.json")
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
  delete manifest.scripts?.seed
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  await regenerateRouteTree(root)
  await generateCatalogs(join(root, config.generatedDir), root)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = resolve(
    process.argv[2] ?? dirname(dirname(fileURLToPath(import.meta.url)))
  )
  try {
    await stripDemo(root)
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  }
  console.log(`strip-demo: removed the demo objects from ${root}`)
}
