# pi-enhanced-codemode

Enhance Pi's built-in codemode without replacing it. Scripts reject incomplete
reads and warn about truncated tool inputs. Compact rendering and routing
enforcement are independent options, both off by default.

## Try it

Install the package with codemode enabled:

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

Set either or both options in Pi's `settings.json` and reload. Remove the
corresponding standalone extensions (`codemode-only-guard.ts` and
`codemode-compact.ts`) before enabling them.

```json
{
  "pi-enhanced-codemode": {
    "blockHiddenDirectCalls": true,
    "compactRendering": true
  }
}
```

### Compact rendering

Collapsed codemode rows show a script title, up to eight call rows, status,
timing and an output preview. Repeated calls are grouped. Running and failed
calls take priority when space is limited. A truncation warning appears on
its own line. Expand the row (Ctrl+O by default) for Pi's full display.
Rendering does not shorten the result sent to the model.

The compact view is inspired by `supi-extras` and pi-fabric's title hints.

### Routing guard

The old `pi-codemode-guard.blockHiddenDirectCalls` setting still works.
An explicit value in `pi-enhanced-codemode` takes precedence, including
`false`. No custom catalog extension is required.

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

Run `bun install --frozen-lockfile` and `bun test`. The tests use a scripted
model and do not require provider credentials. Tested with Pi 1.8.0 and 1.10.0,
including Hashline 7.2.1. See [follow-ups](CODEMODE-FOLLOWUPS.md) for upstream
metadata gaps and compatibility checks.
