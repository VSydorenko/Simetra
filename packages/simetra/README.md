# simetra

The core library of [Simetra](https://github.com/VSydorenko/Simetra) — an
open-source platform for business applications described by metadata. An
application declares its objects (catalogs, documents, registers and the rest)
as JSON files, and Simetra derives the mechanical parts from them, starting
with the Postgres schema.

## Status

**Pre-alpha preview.** The API is not stable and changes between minor
versions. The data runtime, the standard screens and the studio are still being
built; see the
[roadmap](https://github.com/VSydorenko/Simetra/blob/main/docs/ROADMAP.md).

## Install

```bash
npm install simetra
npm install -D @simetrajs/designer   # command line and MCP server
```

Node.js 24 or newer. The package is ESM only.

## Entry points

| Import                      | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `simetra/model`             | Zod schemas and types of the metamodel, the kind registry                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `simetra/compiler`          | The compiler: metadata files in, contracts and diagnostics out                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `simetra/schema`            | Desired database state and the schema-engine port                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `simetra/server`            | The command runtime: `createCommandRuntime` over a database port, `fromPgPool` for a `pg` pool                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `simetra/ui`                | The standard screens `ListHost`, `CardHost`, `RegisterHost` and `ReportHost`, the primitives for forms of the application: `Button`, `TextField`, `Notice`, `ReportSheet` for the result of a report, `useReportScreen` with `ReportFrame`, `ReportBar`, `ReportBody`, `ReportQuick` and `ReportNumbers` for a report on a screen of your own, and `PeriodPicker`; needs the stylesheet and the peers of "Styles and theme"                                                                                                                                                                                                                               |
| `simetra/ui/calendar`       | The calendar of the date fields, loaded at the first press: `simetraApp(catalog, { calendar: () => import("simetra/ui/calendar") })`, or the same `calendar` of `CatalogProvider`; needs `react-aria-components` and `@internationalized/date` installed beside the package. Without it the fields take typed dates and have no calendar button                                                                                                                                                                                                                                                                                                           |
| `simetra/shell/agent-oauth` | The authorization server for AI agents: `createAgentOauth`, `withAgentOauth`, `agentOauthKeys`, and the tables in `simetra/shell/agent-oauth/schema.sql`; needs `oidc-provider` and `srvx` installed beside the package, in the exact versions of its `peerDependencies`. Without its two key variables `agentOauthKeys` refuses to start, unless the host allows keys made by the process: `agentOauthKeys(process.env, { processKeys: process.env.NODE_ENV !== "production" })`. Allow them in development only: after a restart the clients have to connect again. Keep `process.env.NODE_ENV` as this literal: a bundler inlines only that expression |
| `simetra/eslint`            | ESLint rules for application interface code: `simetraInterface` (flat config) and `simetraPlugin`; needs `eslint`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `simetra/schemas/*`         | JSON Schema files for editor support of metadata files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Most projects start with the command line from
[`@simetrajs/designer`](https://www.npmjs.com/package/@simetrajs/designer)
rather than with these imports.

## Styles and theme

The standard screens of `simetra/ui` need the platform stylesheet, which is the
only owner of their sizes. Import it once at the root of the document, so that
the first server-rendered frame already has its look. `simetra/ui` and
`simetra/shell`, which builds on it, also need `@base-ui/react`,
`@tanstack/react-virtual` and `lucide-react` installed beside them.

```ts
import "simetra/ui/styles.css" // includes simetra/ui/theme.css
```

With server rendering, link it from the document head instead
(`import href from "simetra/ui/styles.css?url"` in Vite). The theme names
the Geist font but does not load it: install `@fontsource-variable/geist` and
import or link its stylesheet, or the system font is used. `simetra/ui/theme.css` alone holds the design tokens and the shadcn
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
application sets the last two and keeps the choice. The theme and the density are
the choice of the user: `DeviceSettingsProvider` keeps them and writes both
attributes, over what the application put there. Render it below
`DataRuntimeProvider` and around `AppFrame`, which does not work without it.

The row height of a list is the variable `--spacing-row`; set it on a wrapper to
change one list, with a CSS class or inline:

```tsx
<div style={{ "--spacing-row": "32px" } as React.CSSProperties}>
```

Use whole pixels. The standard list has its own height on a phone screen and in
a narrow container. For a `VirtualList` in your own wrapper, the height on a
phone is up to the wrapper.

### With Tailwind

Declare the order of layers so that Tailwind's base does not reset platform
controls and utilities win over platform classes:

```css
@layer theme, base, simetra, components, utilities;
```

The first appearance of a layer across all stylesheets fixes the order. So the
stylesheet with this line must load before `simetra/ui/styles.css`, or import it
itself after the line. A line in a stylesheet that loads later changes nothing.

The platform tokens use the names of Tailwind's theme (`--font-sans`,
`--text-xl`, `--radius-md`, `--color-accent`, …), and the layer `simetra` is
above the layer `theme`. So once the platform stylesheet is connected, the
platform value wins for every shared name: utilities of the whole application
(`font-sans`, `text-xl`, `rounded-md`) change, and your own value in `@theme`
has no effect. `@theme inline` changes the utilities only, and the platform
components keep their values. Put your own values in `:root` outside any layer
instead, a colour as a light and dark pair; a colour utility such as `bg-accent`
still needs its name in `@theme`:

```css
:root {
  --font-sans: "My Font", system-ui, sans-serif;
  --radius-md: 4px;
  --color-accent: light-dark(oklch(53% 0.188 273), oklch(71.4% 0.13 277));
}
```

Such a value also wins over the platform themes: a single colour would stay the
same in the dark theme, and `data-accent` no longer changes an accent you set.

### Browsers

The supported browsers are Chrome 123, Safari 17.5 and Firefox 128 or newer: the
theme is written with `light-dark()`. Older browsers are not fully supported,
and what a person sees there depends on the build of your application:

- a build that lowers `light-dark()` in CSS (Vite does with its default targets,
  as in the application template) keeps the theme colours, possibly inexact;
- without lowering, popups such as the select list and the exit dialog have a
  transparent background, and the screen is not usable. Lower `light-dark()` in
  your build to avoid this.

## License

[Apache-2.0](https://github.com/VSydorenko/Simetra/blob/main/LICENSE)
