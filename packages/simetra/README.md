# simetra

The core library of [Simetra](https://github.com/VSydorenko/Simetra) — an
open-source platform for business applications described by metadata. An
application declares its objects (catalogs, documents, registers and the rest)
as JSON files, and Simetra derives the mechanical parts from them, starting
with the Postgres schema.

## Status

**Pre-alpha preview.** The API is not stable and changes between minor
versions. This release covers the metamodel, the compiler and the schema
layer; the data runtime, screens and studio are ahead on the
[roadmap](https://github.com/VSydorenko/Simetra/blob/main/docs/ROADMAP.md).

## Install

```bash
npm install simetra
npm install -D @simetrajs/designer   # command line and MCP server
```

Node.js 24 or newer. The package is ESM only.

## Entry points

| Import | What it holds |
| --- | --- |
| `simetra/model` | Zod schemas and types of the metamodel, the kind registry |
| `simetra/compiler` | The compiler: metadata files in, contracts and diagnostics out |
| `simetra/schema` | Desired database state and the schema-engine port |
| `simetra/server` | The command runtime: `createCommandRuntime` over a database port, `fromPgPool` for a `pg` pool |
| `simetra/eslint` | ESLint rules for application interface code: `simetraInterface` (flat config) and `simetraPlugin`; needs `eslint` |
| `simetra/schemas/*` | JSON Schema files for editor support of metadata files |

Most projects start with the command line from
[`@simetrajs/designer`](https://www.npmjs.com/package/@simetrajs/designer)
rather than with these imports.

## Styles and theme

The standard screens of `simetra/ui` need the platform stylesheet, which is the
only owner of their sizes. Import it once at the root of the document, so that
the first server-rendered frame already has its look. `simetra/ui` also needs
`@base-ui/react` and `lucide-react` installed beside it.

```ts
import "simetra/ui/styles.css" // includes simetra/ui/theme.css
```

With server rendering, link it from the document head instead
(`import href from "simetra/ui/styles.css?url"` in Vite). The font is Geist when
the application installs it (`@fontsource-variable/geist`), the system font
otherwise. `simetra/ui/theme.css` alone holds the design tokens and the shadcn
aliases (`--background`, `--primary`, …).

### Theme of an application

Platform rules live in the cascade layer `simetra`, so any unlayered rule of
the application wins. Override tokens, not components, and give a colour as a
light and dark pair:

```css
:root {
  --color-accent: light-dark(oklch(53% 0.188 273), oklch(71.4% 0.13 277));
  --radius-md: 4px;
}
```

Attributes on `<html>` switch what the theme offers: `data-theme` (`light`,
`dark`; without it the system setting), `data-density="compact"`, `data-accent`
(`blue`, `violet`, `teal`, `rose`, `graphite`) and `data-motion="reduced"`. The
application sets them and keeps the choice.

The row height of a list is the variable `--spacing-row`; set it on a wrapper to
change one list: `<div style={{ "--spacing-row": "32px" }}>`. Use whole pixels.
A phone screen and a narrow container have their own height.

### With Tailwind

Declare the order of layers as the first line of the application stylesheet, so
that Tailwind's base does not reset platform controls and utilities win over
platform classes:

```css
@layer theme, base, simetra, components, utilities;
```

### Browsers

The supported browsers are Chrome 123, Safari 17.5 and Firefox 128 or newer: the
theme is written with `light-dark()`. Older browsers are not fully supported.
What a person sees there depends on your bundler. A bundler that lowers
`light-dark()` for its CSS targets (Vite does by default) still paints the
theme, possibly not exactly. Without lowering the theme colours are missing:
text, field and button borders and actions keep working in the text colour, but
popups and the exit dialog have no background of their own.

## License

[Apache-2.0](https://github.com/VSydorenko/Simetra/blob/main/LICENSE)
