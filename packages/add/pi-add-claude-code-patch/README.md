# @arhen/pi-add-claude-code-patch

Patches the installed [`pi-claude-code`](https://github.com/earendil-works/pi-claude-code)
provider in place, so a known upstream bug stops breaking sessions before
upstream ships the fix.

Each patch is an idempotent find/replace on one source file of that package,
keyed by the upstream issue it unblocks. No fork, no vendored copy.

## Current patches

| Issue | Effect |
| --- | --- |
| [#71](https://github.com/earendil-works/pi-claude-code/issues/71) | A tool result with text around an image no longer fails with `lost a text block` and sticks forever. Claude Code may merge or reorder that text; the patch falls back to Pi's own content for that message instead of throwing, and stops a canonical image scale note from claiming the wire copy twice. |
| [#15](https://github.com/earendil-works/pi-claude-code/pull/15) | Stops `a ttl='1h' cache_control block must not come after a ttl='5m' cache_control block` (400) on tool rounds. Claude Code 2.1.31x marks injected reminders and tool results 5m while Pi adds 1h after them; the patch demotes the later 1h markers, so the request order is legal and the cache stays warm. |
| [#58](https://github.com/earendil-works/pi-claude-code/pull/58) | Stops `all content must be type text if is_error is true` (400). A failed tool result that carries images is now sent as its joined text, which is what Claude Code sends and what Anthropic accepts; successful results keep their images. |

Before the patch, one such tool result poisons the history: every later request
in that session fails with

```
Incomplete Claude Code upstream response (status unknown, capture incomplete,
relay failure Error: Claude Code request lost a text block in user message N)
```

## How it runs

- On extension load it finds the provider: `~/.pi/agent/git/github.com/earendil-works/pi-claude-code`,
  else `~/.pi/agent/npm/node_modules/@earendil-works/pi-claude-code`.
- Each hunk is applied when its `find` text occurs exactly once and its
  replacement is not already present. Anything else is reported as upstream
  drift and left untouched.
- Notifications appear at `session_start` only when something was written or
  drifted. A fresh write lands in the next Pi start.
- `pi update` of that package restores the original source; this extension
  re-patches on the following start.

## Install
```bash
pi install npm:@arhen/pi-add-claude-code-patch
```

List this package **before** the claude-code provider in `packages` so the
source is written before that provider is imported:

```json
"packages": [
  "npm:@arhen/pi-add-claude-code-patch",
  "https://github.com/earendil-works/pi-claude-code"
]
```

## Add a patch

Append one entry to `PATCHES` in `src/patches.ts`: the issue id, the file inside
the provider package, and the hunks. Keep `find` strings verbatim from that
file, including its two-space indentation. `npm test` guards the shape; the
runtime notification tells you when a hunk no longer matches.

## Remove a patch

Delete its entry. If upstream already released the fix, the hunks report as
missing — remove the entry then, not before.
