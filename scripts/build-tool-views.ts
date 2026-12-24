/**
 * Vendor OMP's <omp-tool-view> web-component bundle for the desktop app.
 *
 * OMP ships the bundle in its npm package (`dist/tool-views.js`: one script,
 * React included, CSS inlined). It was missing from OMP 18.14 to 19.8.2 and
 * had to be built from a source checkout; the published file is back, so this
 * copies the one that belongs to the installed, pinned version.
 *
 * The output is checked in. Run this on every OMP bump, after `bun install`:
 *
 *   bun scripts/build-tool-views.ts
 *
 * `omp-pin.test.ts` fails when the committed bundle is not the one in the
 * pinned package, so a bump cannot ship stale tool cards.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const pkg = join(root, "packages/engine/node_modules/@oh-my-pi/pi-coding-agent");
const src = join(pkg, "dist/tool-views.js");
const dst = join(root, "apps/desktop/src/vendor/tool-views.generated.js");

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function readJson(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, "utf8"));
}

// The renderers read each tool's args/details shapes, which is exactly what
// changes between versions, so the bundle has to come from the pinned OMP.
const pin = String(
  readJson(join(root, "packages/engine/package.json")).dependencies["@oh-my-pi/pi-coding-agent"],
);
const installed = String(readJson(join(pkg, "package.json")).version);
if (installed !== pin) {
  fail(`OMP ${installed} is installed, but this repo pins ${pin}: run \`bun install\` first`);
}
if (!existsSync(src)) {
  fail(
    `OMP ${pin} does not ship dist/tool-views.js. Build it in an upstream checkout with packages/collab-web/scripts/build-tool-views.ts, and update this script.`,
  );
}

const js = readFileSync(src, "utf8");
if (!js.includes("omp-tool-view")) fail("the bundle does not register <omp-tool-view>");
// The app's content security policy is `script-src 'self'`: code that builds
// more code from strings would be refused at runtime, card by card.
if (/\beval\(|\bnew Function\b/.test(js)) {
  fail("the bundle evaluates strings as code, which the app's content security policy refuses");
}

const banner = `// Copied by scripts/build-tool-views.ts from OMP v${pin} (@oh-my-pi/pi-coding-agent dist/tool-views.js) - DO NOT EDIT\n`;
writeFileSync(dst, banner + js);
const kib = (Buffer.byteLength(banner + js) / 1024).toFixed(1);
console.log(`copied the omp-tool-view bundle of OMP v${pin} -> ${dst} (${kib} KiB)`);
