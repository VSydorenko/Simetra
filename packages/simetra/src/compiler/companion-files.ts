export const MODULE_SUFFIX = ".module.ts"
export const FORM_SUFFIX = ".form.ts"

/**
 * The hand-written code files of an object beside its `<Name>.meta.json`: the
 * server module and the form code.
 */
// Один перелік для читача диска, промоції й зворотної генерації: файл, якого
// котрийсь із них не знає, зник би мовчки разом із кодом людини.
export const OBJECT_CODE_SUFFIXES: readonly string[] = [
  MODULE_SUFFIX,
  FORM_SUFFIX,
]
