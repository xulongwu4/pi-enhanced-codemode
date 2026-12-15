# pi-enhanced-codemode

Enhance Pi's built-in codemode without replacing it. Scripts reject incomplete
reads and warn about truncated tool inputs. Selective catalog formatting,
compact rendering and routing enforcement are independent and off by default.

## Try it

Enable codemode and install the package. Pi installs its renderer dependency
for Git packages. For a local checkout, run `bun install --frozen-lockfile`
in the package directory before loading it, even if formatting is off.

```sh
pi install git:github.com/xulongwu4/pi-enhanced-codemode
```

If upgrading from `pi-codemode-guard`, replace its package source with the
new one instead of loading both. Disable any standalone `read-guard.ts`:
it blocks the intermediate pages the helpers need. Pi's built-in reader
works without Hashline. No context engine is required.

The helpers below are available only inside codemode. If you use a tool allowlist,
include `read`, `read_text` and `read_page` as well as `codemode`.

| Script call | Result |
| --- | --- |
| `await tools.read_text({ path })` | Complete reader text or an exception. The limit is 1 MiB of UTF-8 text or 128 pages, whichever comes first. |
| `await tools.read_page({ path, offset?, limit? })` | One page as `{ text, nextOffset }`. The line offset starts at 1. The optional limit is a maximum number of lines. |

## Optional features

Set the options you want in Pi's `settings.json` and reload. Disable any
corresponding standalone extensions (`codemode-only-guard.ts`,
`codemode-compact.ts` or `codemode-catalog.ts`) first.

```json
{
  "enhancedCodemode": {
    "blockHiddenDirectCalls": true,
    "compactRendering": true
  }
}
```

Starting with v0.4.0, rename the `pi-enhanced-codemode` or `pi-codemode-guard`
settings key to `enhancedCodemode`. Pi's package source stays the same.

### Selective tool catalog (Pi 1.10)

In codemode `only`, Pi includes full declarations for direct tools even when
`inlineBudget` is zero. Set `enhancedCodemode.catalog` to `{}` to show a name,
snippet and guidelines instead. Omit the setting to keep Pi's native catalog.

```json
{
  "codemode": { "mode": "only" },
  "enhancedCodemode": {
    "catalog": {
      "mode": "snippet",
      "includeGuidelines": true,
      "tools": {
        "read": { "mode": "native" },
        "bash": { "mode": "description" },
        "write": { "includeSchema": "args" },
        "grep": { "includeSchema": true },
        "replace": { "includeSchema": true, "argDescriptions": true }
      }
    }
  }
}
```

Set defaults under `catalog` and override individual fields under `tools.<name>`.
Use the registered tool name as the key. When it differs, the callable
JavaScript identifier appears first: `my_tool` (`my-tool`). Unknown options
or invalid values keep the affected tool native. Invalid defaults keep the
whole catalog native.

| Option | Values |
| --- | --- |
| `mode` | `"snippet"` (default) uses Pi's snippet or the first sentence. `"description"` uses the full description. `"native"` keeps the original declaration. `"deferred"` omits the entry. The last two ignore other formatting options. |
| `includeSchema` | `false` (default), `"args"` for compact arguments, `true` for compact arguments and available return fields, or `"full"` for Pi's TypeScript signature. |
| `argDescriptions` | Set to `true` for top-level argument comments in compact schemas. |
| `includeGuidelines` | Defaults to `true`. Disabling it can remove the only copy of a tool's usage rules. |
| `maxChars` | Cap description text, including the ellipsis. Use `0` for no prose or `null` for no cap (default). Names, schemas and rules are not capped. |

Formatting changes only outgoing structured prompt sections, not permissions,
routing, or the stored session. Even omitted tools remain discoverable through
`await api(name)` or `await api({ query: "..." })`. Namespaces and non-direct
tools keep Pi's wording. Pi 1.8 has no structured codemode section and is unaffected.

The `deferred` mode omits the entire entry, including guidelines, even if
`includeGuidelines` is true. It does not change Pi's tool exposure.

The extension matches each declaration against Pi 1.10's renderer. It leaves
unrecognized or ambiguous declarations alone. A forced flat system prompt takes
precedence and bypasses formatting. Warnings appear once per distinct problem
per session in the UI or on stderr when headless. Formatted sections are reused
across tool changes and rebuilt after a settings change, reload or resume.

#### Split namespace updates (experimental)

Set `enhancedCodemode.catalog.splitNamespaces` to `true` to send Pi's one-line
namespace list in a separate `enhanced_codemode_namespaces` section. The default
is `false`. This is a catalog setting, not a per-tool option. Adding a catalog
enables snippet formatting by default. Set `"mode": "native"` alongside
`"splitNamespaces": true` to keep Pi's full declarations.

With `codemode.inlineBudget: 0`, a server changing from connecting to ready can
update just the namespace list. Changes to direct tools still update `codemode`.
Namespace-only catalogs, inline namespace declarations and unrecognized layouts
stay unsplit. If any namespace name contains characters other than ASCII letters,
digits, underscores, dots or hyphens, the whole list stays in `codemode`.

Earlier messages keep their projected sections. Changing this setting mid-session
can invalidate the provider's prompt cache. If namespaces first appear mid-session,
providers that combine system messages may place the new section last instead of
after `codemode`. This change in order may also affect prompt caching.

### Compact rendering

Collapsed codemode rows show a script title, up to eight call rows, status,
timing and an output preview. Repeated calls are grouped. Running and failed
calls take priority when space is limited. A truncation warning appears on
its own line. Expand the row (Ctrl+O by default) for Pi's full display.
Rendering does not shorten the result sent to the model.

The compact view is inspired by `supi-extras` and pi-fabric's title hints.

### Routing guard

No custom catalog extension is required.

When codemode is active, the guard uses Pi's hidden tool list at the start
of each run, not the configured mode. This respects SDK mode overrides.
If Pi hides tools, the guard adds a routing instruction and rejects direct
calls to those tools with a retry hint. Nested calls and model-only tools
still work. This is a routing aid, not a permissions boundary.

If the active tool selection differs when the guard checks a hidden call,
it allows the call and stops blocking until the next run. Changes to hidden
declarations alone after the snapshot may not be reflected until then.

## Reading files in codemode

`await tools.read(...)` throws if Pi or Hashline reports that the read hit its size limit or skipped a long line. A requested range that fits still works. The read checks apply only inside codemode.

Pi's built-in `read` can append a pagination notice even when the requested range fits. Use `read_page` for text without the notice. A plain Hashline read can warn about a long line beyond the current page, so a truncated page reports `[READ_INCOMPLETE]` first.

For editable Hashline anchors, use `tools.read({ path, anchors: true, offset: 1, limit: 100 })`. The helpers below return text, not anchors. If your grep tool returns editable anchors, you can also use it to locate a match.

- `[READ_INCOMPLETE]`: retry the original offset with a smaller limit. When Hashline reports a verifiable range, the error suggests the number of rows that fit there. Keep an anchor offset as an anchor so Hashline can detect stale references. Follow each successful read's `nextOffset` until you cover the required range. Later pages may fit fewer rows. Before editing based on a missing match, check the entire relevant range.
- `[READ_LINE_TOO_LONG]`: an individual line cannot fit. Narrow the range to exclude that line, or use a shell command to process it.

For a calculation over a whole file, use `const log = await tools.read_text({ path: "events.log" })`. For larger files, follow `nextOffset` until it is `null`. A page can be shorter than the requested limit. Page text includes the line break before the next page, so do not add a separator.

```js
let offset = 1;
let errors = 0;
do {
    const page = await tools.read_page({ path: "events.log", offset });
    errors += (page.text.match(/^ERROR/gm) ?? []).length;
    offset = page.nextOffset;
} while (offset !== null);
return errors;
```

Both helpers call the active `read` tool through Pi on every page. Permissions and remote filesystem access still apply. Use them on files that do not change between calls. They reject images, oversized lines and inconsistent page metadata. Custom readers must follow Pi's or Hashline's result format; the guard cannot detect an unmarked prefix.

The helpers return the reader's text, not raw bytes. Hashline strips a UTF-8 BOM, normalizes CRLF and lone CR to LF, and can omit a final newline. The helpers reject reported decoding errors, but Pi's built-in reader can silently replace invalid UTF-8 with `U+FFFD`.

A complete read fails on the first page when the reader's metadata proves the file exceeds the budget. Hashline's displayed byte count includes anchors, so the guard counts returned text instead. Each page can rescan the entire file. For large logs, prefer a single shell command that computes the result where the file lives and returns only the summary.

## Other codemode inputs

If a non-read tool reports truncated input, the guard lists it once in a warning at the start of the **final script result**. The script still runs with the original data. Check completeness inside the script before taking actions that depend on it.

- `bash` and `powershell`: a shortened display alone does not count. The script's `truncated` flag takes precedence over display truncation. A nonzero exit can still return structured output, so the guard checks it too.
- Pi `grep`, `ls` and `find`: byte, line and count limits trigger a warning, even for an explicit count limit.
- Extensions and MCP: the guard checks for a boolean `truncated` flag in structured output (including the MCP server payload) or `details.truncation.truncated`. No tool registration is needed for these checks. The guard does not infer truncation from search result text, a cursor or `hasMore`. Follow pagination to get all pages.

## Development

Run `bun install --frozen-lockfile` and `bun test`. The default SDK is Pi 1.10.0
so the structured catalog integration tests run. The tests use a scripted
model and do not require provider credentials. See [follow-ups](CODEMODE-FOLLOWUPS.md)
for compatibility checks, including Pi 1.8.0 and Hashline 7.2.1.
