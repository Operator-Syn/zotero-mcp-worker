# Files in a tool result: page images and an embedded PDF

Two tools can put file bytes in the result itself instead of only an object key in R2. Both are opt-in (`inline: true`), both still store the copy in R2, and both are bounded, because what a client does with those bytes is the client's decision and not ours.

## What each tool sends

| Tool, with `inline: true` | Block                                                                                         | Bound                                                      |
| ------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `zotero_pdf_pages`        | One `text` caption (`Page 3 (1020x1320):`) then one `image` block (`image/png`) for each page | At most 5 pages; `MAX_INLINE_BYTES` (4 MB of PNG) in total |
| `zotero_download_pdf`     | One `text` summary then one `resource` block: `{ uri, mimeType: "application/pdf", blob }`    | `MAX_INLINE_PDF_BYTES` (8 MB); larger is stored, not sent  |

A page that does not fit its budget, and a PDF over its limit, are named in the text with what to do instead (fewer pages or a lower dpi; `zotero_fulltext`; `zotero_pdf_pages`). Nothing is dropped silently, and the R2 copy is written in every case. The caps are in `src/render.ts`; `inlineResult` and `inlinePdfResult` in `src/tools.ts` apply them.

The `resource` URI is an identifier, not an address: `zotero://<group|user>/<library id>/items/<attachment key>/<filename>`. Nothing serves it, and `resources/read` is not implemented (the Worker advertises no `resources` capability), so a client that tries to fetch it gets nothing and must use the embedded `blob`.

## What the clients are documented to do

Checked on 2026-12-20 against vendor documentation and third-party write-ups. **None of this has been observed against our server yet**; the next section is where the observations go.

- **Images in a tool result** reach the model in Claude (Claude Code and the Claude API's MCP connector). Reliable.
- **An embedded PDF `resource` blob**: accepted by Claude Code and by agent frameworks that forward it as a document block; reported as rejected or dropped by Claude Desktop and claude.ai custom connectors (Zuplo's MCP documentation). For ChatGPT no contract for a PDF in a tool result was found: its documented file mechanism, `_meta["openai/fileParams"]`, carries files into a tool, not out of one.
- **A link** (`resource_link` or a signed URL) gives the client an address, not model-visible bytes. Not built; issue #61, slice 3.

## Observed against our server

Nothing recorded yet. Each row is added when someone has run the call in that client and seen what happened (shown to the model, offered as a download, ignored, or refused with what message).

| Client | `zotero_pdf_pages` inline | `zotero_download_pdf` inline |
| ------ | ------------------------- | ---------------------------- |

## Why the numbers

A paper is usually 1 to 5 MB, so 8 MB embeds nearly all of them; base64 makes that about 10.7 MB on the wire. Pages at 120 dpi are 100 to 400 KB each, so 4 MB holds the five-page maximum with room. Both are held under the budgets assistants accept for one tool result. If a client turns out to refuse less, the constants move and this table says why.
