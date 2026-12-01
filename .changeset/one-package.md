---
"@elmeragroup/intl": minor
---

`@elmeragroup/intl` now carries the build-time tools: install this one package. `@elmeragroup/intl-tools` is never published; import its subpaths from `@elmeragroup/intl` instead:

| Before                            | Now                                                   |
| --------------------------------- | ----------------------------------------------------- |
| `@elmeragroup/intl-tools/vite`    | `@elmeragroup/intl/vite`                              |
| `@elmeragroup/intl-tools/next`    | `@elmeragroup/intl/next/plugin` (`require` works too) |
| `@elmeragroup/intl-tools/compile` | `@elmeragroup/intl/compile`                           |
| `@elmeragroup/intl-tools/po`      | `@elmeragroup/intl/po`                                |
| `@elmeragroup/intl-tools/oxlint`  | `@elmeragroup/intl/oxlint`                            |
| `@elmeragroup/intl-tools/vitest`  | `@elmeragroup/intl/vitest`                            |

The `elmera-intl` CLI is this package's bin. `vite` and `vitest` join `next`, `react`, `@tanstack/react-router` and `effect` as optional peers, so an app installs only the ones its subpaths use. The tools bundle their own `effect`, so an app that does not import `@elmeragroup/intl/effect` installs none. Installing the package needs a Node that `oxc-parser` supports (`^20.19.0 || >=22.12.0`); the tools run on Node `^24.14.0 || >=25.5.0`; the runtime's browser code targets ES2022.
