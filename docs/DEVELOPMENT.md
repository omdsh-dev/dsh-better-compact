# dsh-better-compact — development guide

For maintainers, source installers, and people debugging host compatibility.
Everyday usage is in [README](../README.md). The design specs that drove this
implementation are deliberately **not** in this repository; do not add them to
commits, docs, or the npm package.

## Status and compatibility

- Host baseline: `engines.dsh` is `>=0.3.0-rc.1 <0.4.0` (verified against
  `0.3.0-rc.2` peer types in `package.json`).
- Version and exact dependencies live in [package.json](../package.json).
- `lib/index.js` / `lib/engine.js` are ESM host bundles, `lib/client.js` is the
  single-file browser bundle wrapped in the `window.__ModuleLoader__` factory,
  and `lib/types/**/*.d.ts` is the published declaration surface.
- The build is [tsdown](../tsdown.config.ts) + `tsc -p tsconfig.build.json`
  (`npm run build`). Tests run straight off the TypeScript sources through the
  `tsx` loader (`.tsx` needs JSX support that Node's native type stripping does
  not have); there is no test bundle and no build step in the test path.
- `lib/` is excluded from git in this monorepo checkout (`pretest`/`prepare`
  rebuild it automatically and the published npm tarball includes `lib/`).

## Compaction modes and orthogonal strategy

`MODES` in [src/shared/contract.ts](../src/shared/contract.ts) defines 6 modes
in UI presentation order, with `'handoff'` as the default:

| Mode | Placement / Input | Generator | Summary framing & order |
| --- | --- | --- | --- |
| `native` | Host native | Host native | 100% pass-through to `BasicCompactionEngine` |
| `handoff` (default) | `handoff` (full current surface) | `oneshot` | `[system, ...recentTail, user(SUMMARY_PREFIX + <compacted-summary>)]` |
| `pre-handoff` | `pre-handoff` (pre-recent history) | `oneshot` | `[system, user(SUMMARY_PREFIX + <compacted-summary>), ...recentTail]` |
| `agentic-handoff` | `handoff` (full current surface) | `agentic` | Sidechat fork writes `handoff_v{n}.md`; falls back to `handoff` if missing/empty |
| `agentic-pre-handoff` | `pre-handoff` (pre-recent history) | `agentic` | Sidechat fork writes `handoff_v{n}.md`; falls back to `pre-handoff` if missing/empty |
| `custom` | `customPlacement` (`handoff` / `pre-handoff`) | `customGenerator` (`oneshot` / `agentic`) | Custom `customPrompt` (supports `{{handoffPath}}`) and optional `customSummaryPrefix` |

- **Orthogonal resolution**: `resolveModeStrategy(config)` maps every non-native
  mode to `{ placement: 'handoff' | 'pre-handoff', generator: 'oneshot' | 'agentic' }`.
- **Legacy migration**: `readConfig()` gracefully normalizes legacy
  `mode: 'goal'` to `'handoff'` while still rejecting unknown modes.
- **`handoff` vs `pre-handoff` input & surface assembly**:
  - `handoff` sends the **entire current surface** (including the retained
    recent tail) to the summarizer to maximize KV-cache reuse and give the
    model full context. When a retained tail exists after `end`, the shadowed
    range is replaced by an empty-content `user/message` placeholder
    (`content: []`, `source.kind === 'compact-checkpoint'`, valid under V4
    persistence outside open steps, stripped before adapter dispatch by the
    non-native `llm/stream` listener) and the real checkpoint `user/message` is
    appended after the tail; when no tail exists (e.g. manual `/compact` with
    `retainTokens = 0`), the checkpoint replaces the shadowed range directly.
  - `pre-handoff` sends only `[system, ...shadowedSeqs]` (before the retained
    recent tail) and replaces that range in place with the checkpoint
    `user/message` before `...recentTail`.
- **`agentic-handoff` / `agentic-pre-handoff` sidechat runner** ([src/agentic.ts](../src/agentic.ts)):
  - Uses the host's official in-memory sidechat fork with the parent agent's
    preset composition, tool schemas (never calling `tools.restrict()`), and
    resolved model/effort so KV cache stays intact.
  - Forks at the full surface sequence for `handoff` placement, or at `end`
    (last shadowed node before the retained tail) for `pre-handoff`.
  - Installs a `tools.guard` write-lock allowing writes **only** to the exact
    versioned file
    `$DSH_HOME/cache/better-compact/handoffs/<safeSessionId>/handoff_v{n}.md`
    (allocated by `prepareVersionedHandoffFile` in [src/handoff.ts](../src/handoff.ts)).
  - Tracks steps and injects two nudges: `agenticNudgeFirst(targetPath)` at step
    10 and `agenticNudgeFinal(targetPath)` at step 12 before terminating the
    sidechat if the file is still absent/empty.
  - Verifies the written file with `readVerifiedHandoffFile(path)` and cleanly
    falls back to the corresponding one-shot generator (`handoff` /
    `pre-handoff`) if missing, empty, or if sidechat creation is unavailable.
- **Model & `reasoningEffort` inheritance**:
  - When following the session model (`summarizationProvider` /
    `summarizationModel` unset) and `reasoningEffort` is blank, compaction
    inherits both the session's active model and its active `reasoningEffort`
    to preserve KV cache.
  - When overriding to a different summary model and `reasoningEffort` is
    blank, the target model's default effort is used.
- **`summaryImage`**: supported on all 5 enhanced modes (`SUMMARY_IMAGE_MODES`).
- **Removed legacy behaviors**: `goal` mode, 5-heading hard validation
  (`CHECKPOINT_SECTIONS`), automatic authoritative-state injection outside
  explicit `custom` prompt variables, regex secret redaction (`redactSecrets`),
  and automatic continuation after manual `/compact` (`_maybeContinue` /
  `handoffContinuationBlockers`). Summary validation checks only that the text
  is non-empty (`assertSummaryNonEmpty`). Manual `/compact` still keeps
  `retainTokens = 0`.

## Repository layout

| Path | Responsibility |
| --- | --- |
| [package.json](../package.json) | npm metadata, exports, peers, `dsh.bundle.patch`, `dsh.client`. |
| [cordis.patch.yml](../cordis.patch.yml) | Standalone composition: disable host `compaction-basic`, insert host companion + host-plane engine rows. |
| [presets/better-compact.patch.yml](../presets/better-compact.patch.yml) | Selectable Web preset: `standard` copy with the compaction group's engine swapped. |
| [tsconfig.json](../tsconfig.json) | Host + test typecheck face (`strict`, `noUncheckedIndexedAccess`, classic JSX). No `paths`/`baseUrl`: `@deepseek-ai/*` types resolve through `node_modules`, linked by `scripts/link-dsh-types.mjs`. |
| [tsconfig.client.json](../tsconfig.client.json) | Browser-only typecheck face: `src/client` + `src/shared`, no Node types. |
| [tsconfig.build.json](../tsconfig.build.json) | Declaration build: emits `lib/types/**/*.d.ts` from the host half. |
| [tsdown.config.ts](../tsdown.config.ts) | Three entries: `lib/index.js`, `lib/engine.js` (ESM), `lib/client.js` (CJS closure with the ModuleLoader banner). |
| [lib/](../lib) | Generated build output (gitignored in this monorepo, rebuilt by `npm run build` / `pretest` / `prepare`, shipped in the npm tarball). Never edited by hand. |
| [src/index.ts](../src/index.ts) | Host companion row: volatile `Config`, `betterCompactConfig` service, settings policy, GET inspect/models routes and GET\|POST font route, test seams for the fence and bodies. |
| [src/font.ts](../src/font.ts) | Fixed checkpoint face: pinned Noto Sans SC artifact, integrity-checked download from npm registry (npmmirror fallback), cache under `$DSH_HOME/cache/better-compact/fonts`. |
| [src/engine.ts](../src/engine.ts) | `BetterCompactEngine extends BasicCompactionEngine`: native pass-through, orthogonal enhanced compaction transaction (`handoff` / `pre-handoff` × `oneshot` / `agentic`), model/effort inheritance, `summaryImage` attachment, preset-supersede guard, failure classification. |
| [src/agentic.ts](../src/agentic.ts) | Official in-memory sidechat fork runner, `tools.guard` write-lock to `handoff_v{n}.md`, step 10 / step 12 nudges, force termination, and usage capture. |
| [src/config.ts](../src/config.ts) | Single source of truth for defaults, schema (including `customPlacement`, `customGenerator`, `customSummaryPrefix` and legacy `'goal'` mapping), normalization, native projection, row keys. |
| [src/budget.ts](../src/budget.ts) | Clearly marked adapter re-implementing the native capacity/retention/selection formulas and fixed-prefix pricing. |
| [src/shared/prompts.ts](../src/shared/prompts.ts) | Shared `SUMMARY_PREFIX`, `<compacted-summary>` tags, `frameHandoffSummary`, `handoffInstruction`, `agenticHandoffInstruction`, `agenticNudgeFirst`, and `agenticNudgeFinal` (no `node:` imports). |
| [src/prompts.ts](../src/prompts.ts) | Re-exports `src/shared/prompts.ts`, non-empty summary check (`assertSummaryNonEmpty`), custom prompt variable expansion (including `{{handoffPath}}`), and `detectSummaryMode`. |
| [src/state.ts](../src/state.ts) | Read-only goal/timeline/todo/question/job/child collection used when a `custom` prompt references template variables. |
| [src/handoff.ts](../src/handoff.ts) | Versioned handoff file allocator (`$DSH_HOME/cache/better-compact/handoffs/<safeSessionId>/handoff_v{n}.md`), `readVerifiedHandoffFile`, and `writeHandoffFile` (POSIX `0600` proof on non-Windows). |
| [src/live.ts](../src/live.ts) | Process-local "summary in flight" and classified-failure observations for inspect only; no durable claim. |
| [src/identity.ts](../src/identity.ts) | Unwraps cordis service proxies (`symbols.original`) so preset-owned engines can be compared and recognized. |
| [src/inspect.ts](../src/inspect.ts) | Live/cold session inspection, budget/preview construction, `lastCompaction` projection, inspect error taxonomy. |
| [src/models.ts](../src/models.ts) | Read-only projection of the host's allowed summary-model candidates and their advertised efforts. |
| [src/shared/](../src/shared) | Host/client shared contract: stable paths, `MODES`, `resolveModeStrategy`, `PROMPT_VARIABLES`, `SUMMARY_IMAGE_MODES`, inspect payload types, shared prompts. Must not import `node:*`. |
| [src/summary-image.ts](../src/summary-image.ts) | Checkpoint-as-image renderer: 860px white pages, two font ladders, page cap, hand-written 8-bit greyscale PNG encoder (`deflateSync` + CRC32). `@napi-rs/canvas` is imported lazily. |
| [src/exact-strings.ts](../src/exact-strings.ts) | Lexical exact-string extraction repeated as text beside the rendered pages: paths, versions, hashes, call ids, identifiers; first-appearance order, 32 items / 1000 chars. |
| [src/client/](../src/client) | Visual settings page: 6-mode cards & diagrams, `custom` placement/generator/prefix controls, model/effort inheritance copy, budget/retention, cache, `summaryImage` (all 5 enhanced modes), session picker, Host-form save. |
| [docs/SUMMARY-IMAGE.md](../docs/SUMMARY-IMAGE.md) | The `summaryImage` option: page layout, fail-closed semantics, cost, local visual check. |
| [scripts/link-dsh-types.mjs](../scripts/link-dsh-types.mjs) | Junctions `@deepseek-ai/*` from an installed DSH runtime into `node_modules` so `tsc` resolves the peer types. |
| [scripts/runtime-smoke.mjs](../scripts/runtime-smoke.mjs) | Real-profile smoke with a temp DSH home and scripted adapter. |
| [scripts/fetch-font.mjs](../scripts/fetch-font.mjs) | Headless/CI prefetch of the pinned checkpoint face (`npm run font:fetch`). |
| [tests/fixtures/](../tests/fixtures) | Committed subset of the pinned face plus its OFL text, so renderer tests never need the network or a system font. |
| [scripts/summary-image-probe.mjs](../scripts/summary-image-probe.mjs) | Renders the sample checkpoint to temp PNGs for visual inspection; never part of `npm test`. |
| [tests/](../tests) | `node:test` unit/component tests (run directly on `.ts` / `.tsx` sources); no browser build. |
| [third-party/](../third-party) | Third-party attribution notices (`NOTICE`) and `LICENSE-MIT-dsh` for adapted DSH, OpenAI Codex, and `mattpocock/skills` material. |

## Install for development

```sh
npm install                          # build/test toolchain + test-only React/js-yaml/jsdom
node scripts/link-dsh-types.mjs      # point node_modules/@deepseek-ai at a DSH runtime
npm run typecheck                    # host face + client face
npm test                             # node --import tsx --test
npm run build                        # tsdown + tsc declarations -> lib/
npm run font:fetch                   # prefetch the fixed face (image checkpoints, ~29 MB)
```

`@deepseek-ai/*` is a runtime peer the host provides, not a dependency of this
plugin, so `npm install` brings no types for it. Run
[scripts/link-dsh-types.mjs](../scripts/link-dsh-types.mjs) once after cloning:
it junctions each DSH package into `node_modules/@deepseek-ai`, taking the
source from `$DSH_PACKAGE_ROOT`, `--from <dir>`, or the isolated
`.dsh-dev/runtime` checkout — in that order. **Re-run it after every
`npm install`**: installing rewrites `node_modules` and drops the junctions, which
makes `typecheck` fail with `Cannot find module '@deepseek-ai/…'`.

Source conventions (`strict` + `noUncheckedIndexedAccess`):

- A relative import carries its `.ts` extension (`from './config.ts'`).
- Keep everything erasable — no `enum`, no `namespace`, no parameter
  properties. Modules are loaded by `tsx`/`tsdown`, never transpiled by `tsc`.
- `tsconfig.json` uses the **classic** JSX runtime (`"jsx": "react"`), so every
  `.tsx` file imports React explicitly (`import React from 'react'`) and does not
  rely on `react/jsx-runtime` being injected.

Install this checkout into a throwaway profile to try it interactively:

```sh
npm run build
dsh plugin --profile <profile> add /absolute/path/to/dsh-better-compact
# restart the DSH process for the new profile wiring
```

Inside the Web UI choose the **Better Compact** preset for the session (or set
it as the default). Headless/TUI profiles use the host-plane engine directly.

## Architecture decisions

These are host-driven and should not be "simplified" without re-verifying the
installed build:

1. **Two rows, one package.** `dsh-better-compact` is the host companion (config
   schema/service/inspect/client), `dsh-better-compact/engine` is the compaction
   provider. The companion never registers `ctx.compaction`; the engine never
   owns UI/config parsing.
2. **One provider per realm.** `BasicCompactionEngine` provides the
   `compaction` service. Web presets isolate that service per agent; the
   `better-compact` preset mounts our engine inside the same group as
   `command-compact` and `tool-result-pruner`.
3. **Host-plane engine guard.** The standalone bundle also inserts a host-plane
   engine for headless/TUI. Agent events are delivered to untagged root
   listeners, so in Web the host engine would otherwise see every preset agent.
   Native automatic listeners are gated by
   `ctx.agentPresets.serviceFor(agent, 'compaction')`, and Cordis proxies are
   unwrapped through `symbols.original` before comparison.
4. **Frozen snapshot + live current.** The Loader's volatile config fields make
   saves live without remounting. The engine intentionally does not follow them:
   load-time snapshot keeps one coherent strategy. `inspect` compares the saved
   value with the snapshot and returns `requiresReload`.
5. **Orthogonal enhanced modes; untouched `native`.** `native` delegates
   directly to the inherited `BasicCompactionEngine`. All 5 enhanced modes
   resolve `{ placement, generator }`, reuse the native warm prefix/cache shape
   for one-shot calls or fork an in-memory sidechat with identical preset/tools
   for agentic runs, wrap output with `frameHandoffSummary`, and validate only
   that the summary text is non-empty.
6. **Versioned handoff cache files.** Agentic handoff documents live under
   `$DSH_HOME/cache/better-compact/handoffs/<safeSessionId>/handoff_v{n}.md`
   (matching `src/font.ts`'s `@deepseek-ai/dsh-home-paths` convention). On
   POSIX, `writeHandoffFile` verifies `0600`; on `win32` that assertion is
   skipped while keeping read-back verification.
7. **Inspect must name the engine it is looking at.** A Web session can run a
   preset-owned native engine (the shipped `standard` preset). `serviceFor`
   plus `symbols.original` distinguishes host, our preset, and a foreign preset;
   foreign sessions get `engine.inspectApplies: false` with `budget`/`preview`
   null while `lastCompaction` still comes from their real events.
8. **The inspect route fails closed.** It is registered only when both
   `webServer` and `connection` exist; if the fence service disappears the
   handler returns 503.
9. **The preview upper bound includes active checkpoint framing.**
   `checkpointFramingTokensForConfig(activeConfig)` prices the framing actually
   written for the active mode: `NATIVE_CHECKPOINT_FRAMING_TOKENS` for
   `native`, `frameHandoffSummary([], customSummaryPrefix)` for `custom` when a
   custom prefix is set, and `HANDOFF_CHECKPOINT_FRAMING_TOKENS` otherwise, so
   `afterUpperBoundTokens` is a true upper bound.
10. **The native formulas are mirrored in one adapter.** DSH's installed build
    is bundled and does not export `resolveCompactSpec`, `resolveTargetPolicy`,
    or `selectCompactableRange`. `src/budget.ts` reproduces them for the inspect
    preview and the summary budget.
11. **No new session events, no second history, no write API.** Successful work
    produces native compaction events/replacement; inspect is a GET projection
    over those events plus the singleton token meter. Manual `/compact` commits
    the checkpoint and stops cleanly (no automatic continuation).
12. **The visual page reads over GET and writes only through the Host form.**
    `/better-compact/api/models` is a metadata projection of the optional host
    `subagentModelSelection` service plus `llm.resolveModelInfo` efforts. The
    page's only write path is `form.mutate(ops, expectedRevision)`.
13. **The checkpoint face is pinned, not discovered.** `src/font.ts` owns the
    only artifact the renderer may draw with (`$DSH_HOME/cache/better-compact/fonts`).
    `summaryImage` fails closed until it is installed and applies to all 5
    enhanced modes.
14. **The image-capability check reads the next step.** `agent.model.current()`
    names the model the next request will use during model switches.

## Test coverage

`npm test` runs `node --import tsx --test` over the TypeScript sources (with
`pretest` running `npm run build` first):

- `config.test.ts` — 6-mode schema defaults, legacy `'goal'` → `'handoff'`
  normalization, `customPlacement` / `customGenerator` / `customSummaryPrefix`,
  volatile fields, cross-field validation, unknown key rejection, native
  projection stripping.
- `budget.test.ts` — exact native threshold/retention arithmetic, per-target
  overrides, capacity/retention errors, safe-cut tail retention, tool-pairing
  boundaries, fixed-prefix pricing.
- `prompts.test.ts` — `SUMMARY_PREFIX`, `<compacted-summary>` framing,
  `handoffInstruction`, `agenticHandoffInstruction`, step 10 / step 12 nudges,
  non-empty summary check, custom variables (including `{{handoffPath}}`),
  `detectSummaryMode`.
- `handoff.test.ts` — `$DSH_HOME/cache/better-compact/handoffs/<safeSessionId>/handoff_v{n}.md`
  monotonic versioning, `readVerifiedHandoffFile`, `writeHandoffFile` POSIX
  `0600` and Windows paths, empty-body rejection, path-safe session ids.
- `agentic.test.ts` — official in-memory sidechat fork (placement-aware fork
  point), `tools.guard` write-lock to exact `handoff_v{n}.md`, step 10 / step 12
  nudges, force stop, usage accumulation, fallback handling.
- `engine.test.ts` — frozen snapshot, native pass-through, `handoff`
  full-history input and `[system, ...recentTail, checkpoint]` assembly,
  `pre-handoff` pre-recent input and `[system, checkpoint, ...recentTail]`
  assembly, `agentic-*` execution and one-shot fallback, `custom` combinations,
  `reasoningEffort` inheritance vs override, `summaryImage` across all 5
  enhanced modes, no secret redaction, no auto-continuation.
- `state.test.ts` — read-only goal/timeline/todo/question/job/child collection
  used by `custom` prompt variables.
- `inspect.test.ts` — `lastCompaction` projection, budget/preview math,
  engine ownership, diagnostics, 404/503 mapping, cold `observeSession` path.
- `fence.test.ts` / `models.test.ts` / `font-route.test.ts` — HTTP auth fences,
  methods, media types, response shapes, and `no-store` headers.
- `client.test.tsx` / `draft.test.ts` / `inspect-client.test.tsx` — 6-mode
  cards & diagrams, `custom` controls, `summaryImage` on all 5 enhanced modes,
  `reasoningEffort` inheritance copy, form ops/revision/conflict handling,
  read-only inspect rendering.
- `exact-strings.test.ts` / `summary-image.test.ts` / `font.test.ts` —
  summary-image rendering, pinned font install pipeline, and exact-string block.
- `link-dsh-types.test.ts` / `package.test.ts` — type-link resolution, npm
  contract, built `lib/` artifacts, patch/preset comparison, docs & hygiene.

Run with the baseline preset comparison enabled:

```sh
DSH_PACKAGE_ROOT="../.dsh-dev/runtime/node_modules/@deepseek-ai/dsh" npm test
```

## Real-profile smoke

```sh
npm run build   # the smoke installs the published layout, so lib/ must exist
DSH_PACKAGE_ROOT="/path/to/node_modules/@deepseek-ai/dsh" npm run smoke
```

The smoke creates a temp `DSH_HOME` and an `it` profile with a scripted LLM
adapter, verifying real-host boot, authenticated HTTP inspect/models routes,
preset isolation, and compaction behavior across reloads.

## Debugging notes

- Save settings through the Host configForms revision/CAS path and restart the
  DSH process to apply; `requiresReload` reflects whether saved volatile fields
  differ from the engine's load-time snapshot.
- In `native` mode, enhanced effort/cache/image controls do not apply while
  their saved values remain intact.
- If `agentic-*` falls back to one-shot `handoff` / `pre-handoff`, inspect host
  logs for the warning explaining whether the sidechat factory was unavailable
  or `handoff_v{n}.md` was not written before the step 12 limit.
- Legacy `mode: 'goal'` in an existing profile config is automatically mapped to
  `'handoff'` by `readConfig()`.
- `custom` prompt variables (`{{goal}}`, `{{timeline}}`, `{{todos}}`,
  `{{questions}}`, `{{jobs}}`, `{{children}}`, `{{handoffPath}}`, etc.) are
  expanded only when explicitly present in `customPrompt`.
- Unknown configuration keys are rejected at load, including keys inside a
  `modelPolicies` entry.
- The inspect route fails closed: no `connection` service means no route.
- `engine.owner`/`inspectApplies` distinguishes host, our preset, and a foreign
  preset session.
- Do not add mutating verbs to inspect; settings writes go through the host
  `settings`/configForms pipeline only.

## Inspect and models contract notes for the visual settings page

- Keys: `activeConfig`, `requiresReload`, `sessionId`, `engine`, `diagnostics`,
  `budget`, `preview`, `lastCompaction`, `handoffContinuation` (deprecated;
  always `null` in the current release).
- `diagnostics` is always a `string[]` (empty when nothing is wrong).
- `engine.owner`/`inspectApplies` decide whether budget/preview are meaningful;
  a foreign preset session returns `budget: null` / `preview: null`.
- Unknown values stay `null`; `measurement` distinguishes `measured`,
  `estimated`, and `unavailable`.
- `afterUpperBoundTokens` includes the summary output budget and
  `checkpointFramingTokensForConfig(activeConfig)` (native framing for
  `native`, custom prefix framing for `custom` when configured, or
  `HANDOFF_CHECKPOINT_FRAMING_TOKENS` otherwise).
- `GET /better-compact/api/models` shares the same fence and returns
  `{enabled, routes:[{provider,model,efforts,defaultEffort}]}`.

## Updating the DSH baseline

1. Read the installed `@deepseek-ai/dsh-compaction-basic` source and re-check
   `resolveCompactSpec`, `resolveTargetPolicy`, `selectCompactableRange`,
   `summarizeWithLlm`, `frameSummary`, and the manual/overflow retain rules
   against `src/budget.ts` / `src/engine.ts`.
2. Refresh `presets/better-compact.patch.yml` from the new
   `@deepseek-ai/dsh-web-app/presets/standard.patch.yml` and change only the
   preset identity/metadata and the compaction group engine row.
3. Re-check the Web composition and sidechat fork APIs (`buildForkSeed`,
   `ArraySessionData`, `createFromData`, `tools.guard`).
4. Re-run unit tests and the smoke.

## Known unverified areas

- Real-model summary fidelity and adherence (controlled scripted output only).
- Real provider cache-read/write hits and cost effects.
- Reasoning-effort quality (capability validation is tested; model behavior is
  not).
- Current-GUI visual/keyboard acceptance pass across light/dark/390px/dirty
  states.
