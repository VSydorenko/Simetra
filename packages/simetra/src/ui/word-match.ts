/** The words of a search, in lower case. */
export const wordsOf = (text: string): readonly string[] =>
  text
    .toLowerCase()
    .split(/[\s.]+/)
    .filter((word) => word !== "")

/** Whether the text has every word, wherever they stand in it. */
export function hasWords(text: string, words: readonly string[]): boolean {
  const whole = text.toLowerCase()
  return words.every((word) => whole.includes(word))
}
