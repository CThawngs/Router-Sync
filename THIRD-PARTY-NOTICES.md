# Third-Party Notices

RouterSync is distributed under the [MIT License](LICENSE). It depends on the
third-party open-source packages listed below, each of which retains its own
copyright notice and license terms.

The production dependency inventory below was generated and verified with
`pnpm licenses list --prod --json` across the root workspace and all nine
`@routersync/*` workspace packages (`adapter-9router`, `adapter-omniroute`,
`adapter-sdk`, `cli`, `core`, `daemon`, `mcp-server`, `sources`, and `ui`).

## Summary (Production Dependencies)

| License | Package Count |
|---|---:|
| MIT | 89 |
| ISC | 8 |
| OFL-1.1 | 2 |
| BSD-3-Clause | 2 |
| BSD-2-Clause | 1 |

Total: **102** production packages across **5** permissive/open-font licenses.

**Zero Copyleft or Commercial-Restriction Conflicts:** No `GPL`, `AGPL`, `LGPL`,
`SSPL`, `CPAL`, `Commons Clause`, or unknown-license package exists anywhere in
the production or development dependency tree.

### Font License Notice (`OFL-1.1`)

The two `OFL-1.1` (SIL Open Font License 1.1) packages —
`@fontsource/jetbrains-mono` (`5.3.0`) and `@fontsource/plus-jakarta-sans`
(`5.3.0`) — are self-hosted web-interface fonts bundled into the private local
dashboard build (`@routersync/ui`, `"private": true`) so the local UI makes zero
external requests to third-party font CDNs. Under the SIL Open Font License 1.1:
- Bundling and redistributing the unmodified font files alongside the RouterSync
  software is expressly permitted.
- The font files themselves may not be sold **by themselves** (standalone), and
  any modified derivative font files must not use the Reserved Font Names
  (`JetBrains Mono`, `Plus Jakarta Sans`) without permission of their respective
  copyright holders.

## Production Package Inventory

### MIT (89 packages)

`@hono/node-server`, `@modelcontextprotocol/sdk`, `accepts`, `ajv`,
`ajv-formats`, `better-sqlite3`, `body-parser`, `bytes`,
`call-bind-apply-helpers`, `call-bound`, `commander`, `content-disposition`,
`content-type`, `cookie`, `cookie-signature`, `cors`, `cross-spawn`, `debug`,
`depd`, `dunder-proto`, `ee-first`, `encodeurl`, `es-define-property`,
`es-errors`, `es-object-atoms`, `escape-html`, `etag`, `eventsource`,
`eventsource-parser`, `express`, `express-rate-limit`, `fast-deep-equal`,
`finalhandler`, `forwarded`, `fresh`, `function-bind`, `get-intrinsic`,
`get-proto`, `gopd`, `has-symbols`, `hasown`, `hono`, `http-errors`,
`iconv-lite`, `ip-address`, `ipaddr.js`, `is-promise`, `jose`, `js-tokens`,
`json-schema-traverse`, `loose-envify`, `math-intrinsics`, `media-typer`,
`merge-descriptors`, `mime-db`, `mime-types`, `ms`, `negotiator`,
`node-addon-api`, `object-assign`, `object-inspect`, `on-finished`,
`parseurl`, `path-key`, `path-to-regexp`, `pkce-challenge`, `proxy-addr`,
`range-parser`, `raw-body`, `react`, `react-dom`, `require-from-string`,
`router`, `safer-buffer`, `scheduler`, `send`, `serve-static`,
`shebang-command`, `shebang-regex`, `side-channel`, `side-channel-list`,
`side-channel-map`, `side-channel-weakmap`, `statuses`, `toidentifier`,
`type-is`, `unpipe`, `vary`, `zod`

### ISC (8 packages)

`inherits`, `isexe`, `once`, `setprototypeof`, `which`, `wrappy`, `yaml`,
`zod-to-json-schema`

### OFL-1.1 (2 packages)

`@fontsource/jetbrains-mono`, `@fontsource/plus-jakarta-sans`

### BSD-3-Clause (2 packages)

`fast-uri`, `qs`

### BSD-2-Clause (1 package)

`json-schema-typed`

## Development-Only Dependencies (Not Shipped in Published Tarballs)

Test, type-checking, and build tooling (`251` total packages across production +
development) is excluded from published `@routersync/*` npm tarballs and is
licensed exclusively under MIT-compatible permissive licenses:
- `MIT` (220 total), `ISC` (14 total), `Apache-2.0` (6: `aria-query`,
  `baseline-browser-mapping`, `expect-type`, `playwright-core`, `typescript`,
  `xml-name-validator`), `BSD-3-Clause` (4 total), `BSD-2-Clause` (3 total),
  `OFL-1.1` (2 total), `MIT-0` (1: `@csstools/color-helpers`), and `CC-BY-4.0`
  (1: `caniuse-lite`, used only at build time by CSS/Vite tooling and never
  shipped in published CLI/library tarballs).

## External Public Catalog Attribution

At runtime, `@routersync/sources` may read model pricing and context-window
metadata published by the **LiteLLM** project
(`BerriAI/litellm`, `model_prices_and_context_window.json`), which is licensed
under the **MIT License**, alongside public catalog endpoints (`openrouter.ai`,
`models.dev`, `huggingface.co`) and official provider deprecation documentation
referenced in `registry/sources.yaml`.

## How to Reproduce

```bash
pnpm licenses list --prod --json
pnpm licenses list --json
```
