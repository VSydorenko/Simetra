import {
  formatSqlFunctionsFile,
  sqlFunctionsFileSchema,
  type SqlFunctionDeclaration,
} from "simetra/model"
import { formPolicies } from "../compile"
import { diagnostic, type Diagnostic } from "../diagnostics"
import { readFiles } from "../pipeline"
import { platformFormFunctions } from "../sql/declarations"
import { qualifiedName } from "../sql/identity"
import type { PolicyFunctions } from "../sql/policy-functions"

/** Файли після переходу й попередження про ширші призначення форм. */
export interface PlatformFormTransition {
  files: Map<string, string>
  diagnostics: Diagnostic[]
}

/**
 * Перехід задекларованої функції у форму платформи (спека декларацій функцій
 * §5.1) — спільний для хвостів мутацій (`create`, `add`, далі
 * `declare-function`). Коли зміна робить задекларовану функцію формою
 * (`setFunction` виду скоупу, функція значень виміру, функція політики), її
 * `EXECUTE` задає вже не декларація, тож запис у тій самій зміні зникає:
 * інакше результат мав би нову помилку `sql.declaration-platform-form`, і мутація з режимом
 * `repair` відмовила б. Файл без записів видаляється, решта записів —
 * канонічним записом. Призначення має лише функція політики, решта форм
 * викликачів декларації просто втрачає: `EXECUTE` лишається власнику. Коли
 * призначення функції політики ширші за викликачів видаленої декларації,
 * перехід відкриває її ролям, яких автор не називав, — попередження
 * `sql.declaration-platform-form-widens` з переліком доданих ролей.
 *
 * `declineWidening` — режим автоматичного ремонту (`fix`, `declare-function`):
 * автоматика права не розширює, тож запис, перехід якого розширив би
 * `EXECUTE`, лишається в файлі (з попередженням `declined`), а решта записів
 * того ж файлу переходить як звичайно — суд над кожним записом окремо.
 * `except` — ключі функцій (`qualifiedName`), до яких `declineWidening` не
 * застосовується. `policies` — функції політик теки `files` (`formPolicies`):
 * декларація функції політики переходить у форму так само.
 */
export function toPlatformForms(
  files: ReadonlyMap<string, string>,
  policies: PolicyFunctions,
  {
    declineWidening = false,
    except,
  }: { declineWidening?: boolean; except?: ReadonlySet<string> } = {}
): PlatformFormTransition {
  const result = new Map(files)
  const diagnostics: Diagnostic[] = []
  const { project, objects, functionsFiles } = readFiles(files)
  // Зламаний проєкт чи файл декларацій не судиться тут: причину назве
  // компіляція результату.
  if (project === undefined) return { files: result, diagnostics }
  const forms = platformFormFunctions(objects, project, policies)
  for (const parsed of functionsFiles) {
    const kept: SqlFunctionDeclaration[] = []
    for (const declaration of parsed.functions) {
      const schema = declaration.function.schema ?? project.defaultSchema
      const { name } = declaration.function
      // Ключ за правилом ідентичності, а не сирий рядок: інакше декларація
      // `a."b.c"` зникла б через форму `"a.b".c`, як і в `checkDeclarations`.
      const form = forms.get(qualifiedName(schema, name))
      if (form === undefined) {
        kept.push(declaration)
        continue
      }
      const added = form.purposes.filter(
        (p) => !declaration.callers.includes(p)
      )
      if (added.length > 0) {
        // Pointer — увесь файл: запис, про який мова, уже видалено.
        diagnostics.push(
          diagnostic("sql.declaration-platform-form-widens", parsed.file, "", {
            schema,
            name,
            function: `${schema}.${name}`,
            form: form.form,
            roles: added.join(", "),
            ...(declineWidening && !except?.has(qualifiedName(schema, name))
              ? { declined: 1 }
              : {}),
          })
        )
        if (declineWidening && !except?.has(qualifiedName(schema, name)))
          kept.push(declaration)
      }
    }
    if (kept.length === parsed.functions.length) continue
    if (kept.length === 0) {
      result.delete(parsed.file)
      continue
    }
    // `$schema` — з тексту файлу: розібраний запис стадії 1 його не несе.
    const raw = sqlFunctionsFileSchema.parse(
      JSON.parse(files.get(parsed.file)!)
    )
    result.set(parsed.file, formatSqlFunctionsFile({ ...raw, functions: kept }))
  }
  return { files: result, diagnostics }
}

/**
 * Перехід у форми платформи для мутацій (`create`, `add`, `declare-function`):
 * без відмови від розширення — лише функції, що стали формами саме цією
 * зміною (форми після мінус форми до); решта записів — з `declineWidening`:
 * чужа зміна не відкриває `EXECUTE` мовчки. Розширення перехідним записом
 * лишається попередженням з ролями.
 */
export async function toPlatformFormsAfter(
  before: ReadonlyMap<string, string>,
  changed: ReadonlyMap<string, string>
): Promise<PlatformFormTransition> {
  const formKeys = (
    files: ReadonlyMap<string, string>,
    policies: PolicyFunctions
  ) => {
    const { project, objects } = readFiles(files)
    return project === undefined
      ? new Set<string>()
      : new Set(platformFormFunctions(objects, project, policies).keys())
  }
  const policies = await formPolicies(changed)
  const was = formKeys(before, await formPolicies(before))
  const became = new Set(
    [...formKeys(changed, policies)].filter((k) => !was.has(k))
  )
  return toPlatformForms(changed, policies, {
    declineWidening: true,
    except: became,
  })
}
