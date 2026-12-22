import { readFileSync } from "node:fs"
import { join } from "node:path"
import { ROW_HEIGHT } from "../list/geometry"

const STYLES = readFileSync(
  join(import.meta.dirname, "../styles/styles.css"),
  "utf8"
)

/**
 * Puts the rules of `styles.css` whose selector starts with `.<prefix>` on the
 * page; returns the removal.
 */
/*
 * jsdom не читає `@import` і шарів, тож тест хоста дістає з файлу стилів пакета
 * самі потрібні правила: розмір дають вони, а не розмітка. Правило, що зникло з
 * файлу, зникає й тут.
 */
export function installStyles(prefix: string): () => void {
  const rules = STYLES.match(
    new RegExp(`^ {2}\\.${prefix}[^{}]*\\{[^}]*\\}`, "gm")
  )
  if (rules === null) throw new Error(`styles.css has no .${prefix}`)
  const sheet = document.createElement("style")
  sheet.textContent = [
    `:root { --spacing-row: ${ROW_HEIGHT}px; }`,
    ...rules,
  ].join("\n")
  document.head.append(sheet)
  return () => sheet.remove()
}
