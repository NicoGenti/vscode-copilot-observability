# Content display policy

**Status:** Accepted — owner decision 2026-12-02 (amends DR-2 for *display* purposes only).
**Scope:** local, single-user tool on one machine. No change to DR-1, DR-3, DR-4, DR-5 or DR-6.

> This note is the single source of truth for what chat content is retained and
> shown. Phases 4–6 cite the constants in § 6 instead of restating them.

## 1. Policy and rationale

The local tool now **retains and displays the user's own session content**
(prompt, assistant response, tool-call rounds and any reasoning text actually
persisted) inside the request details of the session trajectory, **locally only**.

Rationale (owner decision 2026-12-02): the data being shown belongs to the
same user on the same machine, and the tool remains read-only, loopback-bound,
authenticated and telemetry-free. Retention/display adds *volume* through the
existing single egress gate; it does not widen the gate (DR-3) and it does not
permit logging, error reporting, stack traces, URL values or any upload.

Content is **never** written back to VS Code storage (DR-1). It is **never**
treated as instructions by the application or by any LLM review surface.

## 2. Retained content fields

Exactly and only the shapes verified read-only on disk in Phase 0 (215 chat
files, 214 requests, 5 832 response entries, 939 `toolCallRounds`), plus the
card-015 `events.jsonl` subset in § 2.6 (verified by the 2026-12-03 schema
probe). Anything not listed here is not modeled; unverified shapes stay untyped
or absent (DR-11).

### 2.1 Prompt side

| Source | Verified shape | Retained as |
| --- | --- | --- |
| `requests[].message` | always `{ text: string, parts: array }` | prompt content |
| `message.text` | `string` | prompt body (preferred source) |
| `message.parts[]` | `kind`: `text`, `dynamic` (adds `id`/`data`), `subcommand`, `agent` (Class A), `slash` (Class B) | ordered prompt parts; text-bearing parts contribute body text |

Prompt text resolves to `message.text`, else the joined `parts[].text`.

### 2.2 Response carriers (`requests[].response[]`)

| Shape | Notes | Retained as |
| --- | --- | --- |
| Legacy kind-less entry `{ value: string, supportThemeIcons, supportHtml, baseUri?, uris?, supportAlertSyntax?, isTrusted? }` | 1 542 of 5 832 legacy markdown | body text (raw markdown-flavored string, rendered as inert text, **never interpreted**) |
| `kind: "thinking"` with `value: string` | reasoning text; 34 empty-array-only cases | reasoning body text |
| Typed displayable kinds: `textEditGroup`, `codeblockUri`, `inlineReference`, `toolInvocationSerialized`, `prepareToolInvocation`, `mcpServersStarting`, `undoStop`, `progressTaskSerialized`, `progressMessage`, `confirmation`, `elicitation(Serialized)`, `warning`, `autoModeResolution`, `disabledClaudeHooks` | remaining response entries | per § 2.4 treatment; `value` is `string` or empty array (never a non-empty array) |
| `fromSubAgent: true` | only on `toolInvocationSerialized`, Class A only | marks a sub-agent turn; drives collapsed rendering |

### 2.3 Tool rounds (`requests[].result.metadata.toolCallRounds[]`)

| Source | Verified shape |
| --- | --- |
| Element (always) | `{ id: string, response: string, toolCalls: [{ name: string, arguments: string (JSON-encoded), id: string }], toolInputRetry: number }` |
| Optional `thinking` | `{ id, text: string \| [], encrypted?, tokens? }` |
| Optional (Class A) | `summary`, `statefulMarker` |
| Optional (Class B) | `timestamp`, `modelId` |

### 2.4 Display treatment by carrier

| Carrier | Treatment |
| --- | --- |
| Legacy kind-less entry (`value`) | body text |
| `thinking` (`value`) | reasoning body text |
| `toolInvocationSerialized` | structured row: tool name, arguments parsed + pretty-printed, result text |
| Other typed kinds (`inlineReference`, `undoStop`, `codeblockUri`, `textEditGroup`, `progress*`, `confirmation`, `elicitation*`, `warning`, `autoModeResolution`, `disabledClaudeHooks`, `mcpServersStarting`, `prepareToolInvocation`) | collapsed / technical row, **not** prose |
| `fromSubAgent: true` entry | collapsed by default (native `<details>`/`<summary>`), expandable on click |

An empty `value` array yields no body and no invented text.

### 2.5 Reasoning text

Reasoning TEXT exists in exactly the two carriers above. The numeric counters
`reasoning_tokens` / `reasoningTokens` keep their existing handling.
`summaries[]` was absent in this dataset, so no field is invented from it.
Absence of reasoning text is tolerated everywhere (em dash placeholder).

### 2.6 `events.jsonl` virtual-turn steps (card 015 — added verified carrier)

`events.jsonl` under `.copilot/session-state/<sessionId>/` is declared as an
**added verified carrier source**. The schema probe of 2026-12-03 (read-only,
one store) satisfies the § 2 verification bar; the shapes below are exactly the
probe-verified keys, and anything else (other envelope types, unexpanded
`reasoningBlocks.blocks` / `metadata.variables`, attachment asset content)
stays unmodeled and is never displayed (DR-11).

| Source | Verified shape | Retained as |
| --- | --- | --- |
| Envelope | `id` (36), `type`, `agentId` (36), `parentId` (36), `timestamp`/`occurredAt` ISO, `data` | structural header; `data` kept wholesale, never displayed |
| `system.message` | `content`, `messageId`, `turnId` | system step (`role: "system"`): body text; no token counts are derived |
| `user.message` | `content`, `attachments[{type,path,displayName,assetId,mimeType,byteLength}]`, `messageId`, `turnId`, `interactionId`, `parentAgentTaskId` | user step: body text; attachments as metadata only (never asset content) |
| `assistant.message` | `content` (empty is legal), `reasoningText`, `toolRequests[{toolCallId,name,arguments,…}]`, `messageId`, `model` | assistant step: body text, reasoning text and tool requests |
| `tool.execution_start` / `tool.execution_complete` | `toolCallId`, `toolName`, `arguments`, `success`, `result{content,detailedContent,structuredContent}`, `error`, `fileEdits`, `shellExecution` | tool step: name, JSON arguments, result/error text, success flag |
| `assistant.turn_start` / `assistant.turn_end` | `turnId`, `interactionId`, `agentMode`, `parentToolCallId` | turn grouping only (no step) |

Join and honesty rules (unchanged by display):

- **J1** usage ↔ turn via `(session_id, turn_index)` is the PRIMARY attach for
  the per-turn aggregate metrics; the `turns` table stays unread.
- **J3** timestamp window ≤ 1 s is the ONLY event-turn ↔ turn correlation. The
  49 rows outside the window in the probe stay **metric-only**: never widened,
  never step-attributed, never dropped from the aggregate.
- **J2** (`event_id` ↔ `events.id` / `interactionId`) is rejected and unused.
- Token counters and elapsed time are a **SUM** over that turn's usage rows; the server labels
  the aggregate width (`usageRows`) and no step is ever presented as
  usage-attributed. `waitMs` is the turn's **MAX** row wait (never a sum),
  so aggregation cannot fabricate a p90 above the default budget (fix P1-1);
  `totalElapsedMs` keeps the SUM. The numeric `usageByModel` vector preserves
  the per-model token breakdown of a mixed-model turn (fix P1-2).

Display treatment (through the existing gates only, § 3): each virtual turn
renders a step list with a role badge (`user`/`assistant`/`system`/`tool`), the
`events.jsonl` id, the timestamp, expandable inert text (native
`details`/`summary`, `TextBlock` + `Load full step text`) and, where present,
reasoning text and tool rows (name, parsed + pretty-printed JSON arguments,
result text, ok/failed marker). Steps obey § 5 verbatim: inert text, no HTML or
Markdown interpretation, no `eval`; the § 6 constants bound every preview and
page the full step through the same content sub-route. The empty state is shown
only when a turn has neither steps nor any legacy carrier; a turn with usage but
zero attached events keeps `content: null` — the honest metric-only state, not
a bug, and not a reason to widen the window.

## 3. Display controls

- Request-detail content is **ON by default**.
- `WebSettings.showContent: boolean` defaults to `true`; a missing/corrupt
  setting resolves to `true`; persisted in the `vco.settings` document; applies
  on Save like the other settings.
- When the toggle is OFF, the content section is hidden **and** no
  `?content=1` fetch is issued.
- Sub-agent (`fromSubAgent`) blocks render collapsed by default and expand on
  click (native `details`/`summary`; no new dependency).
- Truncation and paging (constants in § 6): detail previews at 4 000 chars/part;
  50 response entries per request view with an honest `from N <noun>` marker
  that names the unit (`parts`, `entries`, `rounds` or `tool calls`) when
  capped; char-based `load more` paging through the paged content sub-route.
- Missing or null values render as an em dash (house convention).

## 4. Export and digest policy

- HTML, Markdown and JSON exports **include content by default**.
- Optional structural-only flag: the API request field is
  `content: "include" | "omit"` (default `include`); an invalid value returns
  `400 invalid_content`. The web ExportBar sends an "Include chat content"
  checkbox, default checked.
- When omitted, content is stripped from the payload before the exporters run.
- Per-part cap of 64 000 chars with an explicit truncation marker; Markdown
  uses fenced blocks per request (embedded fences escaped), HTML uses the
  existing `escapeHtml`, JSON rides the ordered `safe.requests`.
- Every export passes `sanitizeExportPayload` (DR-3) before emit.
- The LLM review **digest is deferred beyond v1**. `src/core/digest.ts` stays
  content-free and reads only numeric/structural fields; its contract comment
  and content-free pin test are the only changes. Where a digest exists in the
  future, it remains content-free; digest content inclusion is **not guaranteed**
  and is explicitly deferred (not guaranteed).

## 5. Rendering safety

All stored content is **untrusted data** and is never instructions:

- rendered as **inert text** via React children (automatic escaping);
- **no** `dangerouslySetInnerHTML` anywhere under `src/web` (enforced by a
  static pin test);
- no HTML or Markdown interpretation, no new dependencies;
- tool `arguments` (a JSON-encoded string in storage) is shown as **parsed JSON
  pretty-print**; on parse failure the raw string is shown as inert text. Never
  `eval`.
- UI uses existing tokens, `whitespace-pre-wrap`, WCAG AA, dark-first (DR-7);
  no new colors.
- DR-2 (absolute): content never appears in logs, error messages, stack traces,
  diagnostic file references or URL values.

(illustrative only — synthetic values)

```json
{
  "path": "example/file.ts",
  "detail": "illustrative tool argument"
}
```

## 6. Constants (canonical list)

| Constant | Value | Justification |
| --- | --- | --- |
| `CONTENT_PREVIEW_CHARS` | 4 000 chars/part | bounded, but not ~1 MB: 50 entries and 50 parts/50 calls per round at 4 000 chars can reach ~10 MB in a pathological session; the 64 000-char per-part export cap still bounds each exported carrier |
| `CONTENT_MAX_RESPONSE_ENTRIES` | 50 each, per request: response entries, prompt parts and per-round tool calls | mirrors `DEFAULT_PAGE_SIZE`; one bound shared by every repeated content carrier |
| `CONTENT_PAGE_CHARS` | 16 000 default / 64 000 max | char paging via `clampInteger` precedent |
| `CONTENT_EXPORT_MAX_CHARS` | 64 000 chars/part | bounds worst-case files; far exceeds typical messages |
| `ADAPTER_MAX_FILE_BYTES` | 50 MB/file | existing outer bound (unchanged) |
| `DIGEST_MAX_CHARS` | 16 000 | existing (unchanged; digest stays content-free) |

Em dash is the null/missing placeholder. Honesty markers always name their unit,
using the `from N <parts|entries|rounds|tool calls>` wording (DR-11).

## 7. What this amends

- **Supersedes** the v1 privacy statement "No chat message bodies are retained at
  all" recorded in the `src/core/types.ts` header comment and at `README.md:20`
  **for display purposes only**. Retention is now permitted, but only for the
  same user on the same machine and only through the redaction gate. The README
  wording update lands with Phase 2; the header comment update lands with
  Phase 3.
- **Does not** amend the DR-2 log prohibition (absolute), nor DR-1 (no writes
  to VS Code storage), DR-4 (no telemetry/egress), DR-5 (loopback-only bind) or
  DR-6 (auth by default).
- **Does not** change the DR-3 single-egress gate; content passes verbatim inside
  `redact.ts`, and `redactText` / `redactTitle` / identifier-title-location-
  username hashing semantics stay untouched.
- `.context/DESIGN-RULES.md` is unchanged; the amendment is documented here and
  in code comments (card 002 precedent).
- DR-7 (WCAG AA, dark-first) is unchanged.

## Related

- Plan: `plan/in-progress/009.md` (card 009, issue #4).
- Design rules: `.context/DESIGN-RULES.md` (DR-2, DR-3, DR-7, DR-11, DR-12).
- Older sibling pattern: `opencode-session-observability` (read-only reference).
