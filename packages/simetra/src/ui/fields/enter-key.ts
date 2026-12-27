import type { KeyboardEvent } from "react"

/** `Enter` of the person, not the one that ends the composition of a character. */
// Enter, що завершує набір IME, Safari шле вже після нього, з кодом 229.
export const isEnter = ({ key, keyCode, nativeEvent }: KeyboardEvent) =>
  key === "Enter" && !nativeEvent.isComposing && keyCode !== 229
