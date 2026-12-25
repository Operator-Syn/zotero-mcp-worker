# Page rendering

`zotero_pdf_pages` posts a PDF to the separate renderer, [`apps/render`](../../../render/README.md), because poppler is not something every machine has. Set `RENDER_URL` (for example `http://render:8000`) and `RENDER_TOKEN` (the same string as the renderer's token); without both, that one tool answers that rendering is not configured and the other nineteen are unaffected.

## Is https required?

No, on either side, as of this change:

- `packages/mcp-core/src/render.ts` builds `<RENDER_URL>/render` and calls `fetch`; it never inspects the scheme.
- `apps/render/app.py` serves plain HTTP and has no TLS of its own.

`apps/render/README.md` says "the Worker will not call a plain-HTTP endpoint" and its compose file says to put a TLS terminator in front. That is the hosted deployment's policy for a renderer on another host, written as prose; no code enforces it. This server therefore accepts an `http://` URL (`config.ts` requires only a valid http or https URL), which is the right choice for a renderer on the same compose network or loopback. The token travels in an `X-Render-Token` header in clear over `http`, so use `https` for any renderer reached across an untrusted network.

The core waits up to 90 s for a render, which is why the server's idle timeout is 120 s.
