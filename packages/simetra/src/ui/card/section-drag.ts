/**
 * Takes the lines far below the screen out of the layout while a border of a
 * column moves; the result puts them back.
 */
// Усі рядки частини стоять у розмітці, і кадр руху перемальовував би кожен: на
// 300 рядках — понад 60 мс. Тягнуть за шапку, тож вона на екрані, а далекі рядки
// лише під ним. Запас в екран — на прокрутку коліщатком посеред руху.
export function holdFarLines(table: HTMLElement): () => void {
  const edge = 2 * window.innerHeight
  const rows = [...table.querySelectorAll<HTMLElement>("tbody > tr")]
  const first = rows.findIndex((row) => row.getBoundingClientRect().top > edge)
  if (first === -1) return () => {}
  const far = rows.slice(first)
  // Місце лишається: інакше низ таблиці й смуга прокрутки сторінки стрибнули б.
  const room =
    table.getBoundingClientRect().bottom - far[0]!.getBoundingClientRect().top
  for (const row of far) row.style.display = "none"
  table.style.marginBlockEnd = `${room}px`
  return () => {
    for (const row of far) row.style.removeProperty("display")
    table.style.removeProperty("margin-block-end")
  }
}
