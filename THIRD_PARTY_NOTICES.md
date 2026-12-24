# Third-Party Notices

The Orchestrator is distributed under the MIT licence (see [LICENSE](LICENSE)). The
distributed application — `The Orchestrator.app`, packaged as
`The Orchestrator_<version>_aarch64.dmg` — is not composed solely of Orchestrator source.
It bundles third-party software, chiefly OhMyPi (OMP), the Bun runtime, and a native
Rust addon, all compiled into or copied alongside the shipped engine binary.

These notices cover the components that are redistributed inside the `.app`, plus the
build-time toolchain used to produce it. Nothing is downloaded at runtime: every
third-party component listed as *bundled* is present in the application bundle at
install time.

Related documents: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md),
[docs/OMP_COMPATIBILITY.md](docs/OMP_COMPATIBILITY.md),
[docs/USAGE_MODEL.md](docs/USAGE_MODEL.md).

---

## 1. OhMyPi (OMP)

The Orchestrator is a harness around OhMyPi. OMP does the agent work; The Orchestrator
supervises processes, routes a protocol, and draws a user interface. OMP is embedded
via the published npm SDK, not vendored source and not a fork.

- Project: OhMyPi (OMP)
- Upstream: <https://github.com/can1357/oh-my-pi>
- Version embedded: **19.8.14**
- Licence: MIT
- Copyright (c) 2025 Mario Zechner
- Copyright (c) 2025-2026 Can Bölük
- Copyright (c) 2026 Stencil Labs, Inc.

The direct dependency is `@oh-my-pi/pi-coding-agent@19.8.14`. That package pulls in
sibling packages from the same upstream project and the same release train, all at
version 19.8.14 and all under the same MIT licence. The set resolved for this build is:

| Package | Version |
| --- | --- |
| `@oh-my-pi/pi-coding-agent` | 19.8.14 |
| `@oh-my-pi/pi-agent-core` | 19.8.14 |
| `@oh-my-pi/pi-ai` | 19.8.14 |
| `@oh-my-pi/pi-catalog` | 19.8.14 |
| `@oh-my-pi/pi-mnemopi` | 19.8.14 |
| `@oh-my-pi/pi-tui` | 19.8.14 |
| `@oh-my-pi/pi-utils` | 19.8.14 |
| `@oh-my-pi/pi-wire` | 19.8.14 |
| `@oh-my-pi/omptype` | 19.8.14 |
| `@oh-my-pi/omp-stats` | 19.8.14 |
| `@oh-my-pi/snapcompact` | 19.8.14 |
| `@oh-my-pi/pi-natives` | 19.8.14 |
| `@oh-my-pi/pi-natives-darwin-arm64` | 19.8.14 |

Because this code is redistributed inside the `.app`, the full licence text is
reproduced below.

```
MIT License

Copyright (c) 2025 Mario Zechner
Copyright (c) 2025-2026 Can Bölük
Copyright (c) 2026 Stencil Labs, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### 1.1 pi-natives (Rust N-API addon)

OMP ships a compiled Rust N-API addon. On Apple Silicon this is
`pi_natives.darwin-arm64.node` (approximately 117 MB), taken from
`@oh-my-pi/pi-natives-darwin-arm64@19.8.14`. It is published by the same upstream
project under the same MIT licence. Its own `LICENSE` names two of the three
holders above — Copyright (c) 2025-2026 Can Bölük and Copyright (c) 2026
Stencil Labs, Inc. — and that notice is reproduced by the MIT text above.

The addon is copied into the application bundle and **must sit in the same directory as
the engine binary**, because the addon loader's final search path is the executable's
own directory. It is not fetched at runtime.

---

## 2. Bun runtime

The Orchestrator engine is produced with `bun build --compile`, which emits a
single-file executable of roughly 120 MB. That executable statically contains the Bun
runtime, so Bun is redistributed as part of the shipped application.

- Project: Bun
- Publisher: Oven
- Upstream: <https://github.com/oven-sh/bun>
- Licence: MIT

Bun is also the development toolchain: the repository is a Bun workspace and OMP
requires Bun >= 1.4.4.

---

## 3. Direct dependencies

"Bundled" means the component's code is present in the distributed `.app`.
"Build-time only" means it is used to produce the app but is not shipped inside it.

| Component | Licence | Shipped in the `.app`? |
| --- | --- | --- |
| `@oh-my-pi/pi-coding-agent` and siblings (19.8.14) | MIT | Bundled — compiled into the engine binary |
| `@oh-my-pi/pi-natives-darwin-arm64` (19.8.14) | MIT | Bundled — `.node` addon beside the engine binary |
| Bun runtime (Oven) | MIT | Bundled — inside the `bun --compile` executable |
| `@tauri-apps/api` | Apache-2.0 OR MIT | Bundled — in the built frontend |
| `@tauri-apps/plugin-dialog` | Apache-2.0 OR MIT | Bundled |
| `@tauri-apps/plugin-notification` | Apache-2.0 OR MIT | Bundled |
| `@tauri-apps/plugin-opener` | Apache-2.0 OR MIT | Bundled |
| Tauri 2 Rust crates (`tauri`, plugin crates, and their dependency tree) | Apache-2.0 OR MIT | Bundled — linked into the native binary |
| `env_logger` / `log` | Apache-2.0 OR MIT | Bundled — linked into the native binary |
| `react` | MIT | Bundled — in the built frontend |
| `react-dom` | MIT | Bundled — in the built frontend |
| `zustand` | MIT | Bundled — in the built frontend |
| `lucide-react` (interface icons) | ISC, with some icons MIT (Feather) | Bundled — in the built frontend; notices in [3.1](#31-lucide-icons) |
| OMP tool-view bundle (`<omp-tool-view>`, `dist/tool-views.js` of `@oh-my-pi/pi-coding-agent`, copied in by `scripts/build-tool-views.ts`) | MIT | Bundled — in the built frontend; carries its own copies of `react` / `react-dom` and `katex` |
| `katex` (inside the tool-view bundle) | MIT | Bundled — in the built frontend |
| `@tauri-apps/cli` | Apache-2.0 OR MIT | Build-time only |
| `vite` and `@vitejs/plugin-react` | MIT | Build-time only |
| `typescript` | Apache-2.0 | Build-time only |
| `@biomejs/biome` | MIT OR Apache-2.0 | Build-time only |
| `@types/react`, `@types/react-dom`, `@types/bun` | MIT (DefinitelyTyped) | Build-time only — type declarations, no runtime code |

Where a licence is expressed as a choice ("Apache-2.0 OR MIT"), The Orchestrator makes
no election on the recipient's behalf; either licence may be relied upon under its own
terms.

The Rust crate graph pulled in by Tauri 2 is large and is resolved by Cargo at build
time. It is predominantly Apache-2.0 OR MIT dual-licensed, with some MIT-only and
BSD-family crates. The authoritative list for any given build is the resolved
`Cargo.lock` in `apps/desktop/src-tauri`, and the resolved JavaScript graph is
`bun.lock` at the repository root.

Three modules are deliberately excluded from the compiled engine via
`--external omp-legacy-pi-modules`, `--external fastembed` and
`--external onnxruntime-node`; their code is therefore not redistributed in the `.app`.

### 3.1 Lucide icons

The interface icons come from [Lucide](https://github.com/lucide-icons/lucide), shipped inside
the built frontend. Its licence, which also covers the icons derived from Feather, is reproduced
in full:

```
ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

---

The following Lucide icons are derived from the Feather project:

airplay, alert-circle, alert-octagon, alert-triangle, aperture, arrow-down-circle, arrow-down-left, arrow-down-right, arrow-down, arrow-left-circle, arrow-left, arrow-right-circle, arrow-right, arrow-up-circle, arrow-up-left, arrow-up-right, arrow-up, at-sign, calendar, cast, check, chevron-down, chevron-left, chevron-right, chevron-up, chevrons-down, chevrons-left, chevrons-right, chevrons-up, circle, clipboard, clock, code, columns, command, compass, corner-down-left, corner-down-right, corner-left-down, corner-left-up, corner-right-down, corner-right-up, corner-up-left, corner-up-right, crosshair, database, divide-circle, divide-square, dollar-sign, download, external-link, feather, frown, hash, headphones, help-circle, info, italic, key, layout, life-buoy, link-2, link, loader, lock, log-in, log-out, maximize, meh, minimize, minimize-2, minus-circle, minus-square, minus, monitor, moon, more-horizontal, more-vertical, move, music, navigation-2, navigation, octagon, pause-circle, percent, plus-circle, plus-square, plus, power, radio, rss, search, server, share, shopping-bag, sidebar, smartphone, smile, square, table-2, tablet, target, terminal, trash-2, trash, triangle, tv, type, upload, x-circle, x-octagon, x-square, x, zoom-in, zoom-out

The MIT License (MIT) (for the icons listed above)

Copyright (c) 2013-present Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 4. Platform scope

The only artifacts built and tested today are Apple Silicon (`aarch64`):
`The Orchestrator_<version>_aarch64.dmg` and `The Orchestrator.app`. The build script
accepts `--target=x64` for Intel, but no Intel artifact has been built or tested, and
the corresponding `@oh-my-pi/pi-natives-darwin-x64` addon has not been exercised.
Windows and Linux are not supported, and the Linux and Windows `pi-natives` packages
present in the lockfile are not redistributed.

Distributed builds are ad-hoc signed (`codesign --sign -`); the maintainer has no paid
Apple Developer account.

---

## 5. Trademarks and branding

The Orchestrator uses original branding: its own name, icon, and interface design. It
is an **unofficial** harness and is not affiliated with, endorsed by, or sponsored by
the OhMyPi project or its authors, by OpenAI, or by Anthropic.

The application bundle contains no OhMyPi, OpenAI, or Anthropic logos, wordmarks as
brand assets, or other trademarked imagery. Provider and model names appear in the
interface only as factual identifiers of the services a user has connected through
OMP's own credential store. No such reference implies endorsement.

The names "OhMyPi", "OMP", "Bun", "Tauri", "React", "OpenAI" and "Anthropic" are the
property of their respective owners and are used here nominatively, for identification.

---

## 6. Corrections

If an attribution here is incomplete or incorrect, please open an issue against this
repository. Licence and copyright statements were taken from the published package
metadata and upstream repositories at the time of the 0.1.0 build.
