![Eisora: give your advisor the source before they ask](apps/landing/public/og.png)

# Eisora

Your Zotero library, in your AI assistant.

Eisora is a remote [MCP](https://modelcontextprotocol.io) server for Zotero. It lets a cloud-hosted assistant (Claude, ChatGPT, anything that speaks MCP) search your library, read the papers and build the citation, without anything running on your laptop.

Zotero's local API only answers on the machine running Zotero, so a cloud assistant can never see it. Eisora sits in between: it holds your Zotero Web API key and speaks MCP over HTTPS from Cloudflare Workers.

**[Open Eisora](https://eisora.syn-forge.com)** | **[Connect your library](https://dash.eisora.syn-forge.com/)**

## How it works

![How Eisora works: your assistant talks to Eisora over MCP over HTTPS, Eisora talks to your Zotero library through the Zotero Web API](docs/assets/architecture.svg)

## Connect it

1. Sign in at [dash.eisora.syn-forge.com](https://dash.eisora.syn-forge.com/) with Google.
2. Paste a Zotero Web API key from [zotero.org/settings/keys](https://www.zotero.org/settings/keys). It is stored encrypted.
3. Add the connector in your assistant: `https://zotero-mcp.syn-forge.com/mcp`. On claude.ai that is Settings → Connectors → Add custom connector, and the sign-in is OAuth.

Then ask the assistant what it can see. `zotero_libraries` lists your own library and every group your key reaches.

## What you can ask

- "Find the paper I saved about X and quote the paragraph on Y."
- "What did I highlight in that PDF?"
- "Give me the APA citation for that item."
- "Read me the full text of that paper."
- "Add this paper to my thesis collection."

Twenty tools sit behind that: twelve read, eight write. The full list is in [apps/mcp/docs/19-tools.md](apps/mcp/docs/19-tools.md).

## Safe to write

- Trash is the default removal, and a trashed item can be put back.
- Permanent delete is refused unless the assistant repeats the exact key. There is no undo.
- Every change checks the item's version first, so an edit made somewhere else is not overwritten blind.
- The server has a switch that turns every write off while reading carries on.
- Your key is stored encrypted, and disconnecting deletes it.

## Support

Eisora is free to use. If it saves you a citation, you can chip in on Ko-fi:

[![Support Eisora on Ko-fi](docs/assets/support-button.svg)](https://ko-fi.com/operatorsynaciel)

## License

Copyright (C) 2026 Operator Synaciel.

Eisora is licensed under the [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`). You may use, change and self-host it. If you run a modified version as a network service, you have to offer its users your source.

The bundled fonts, Libre Caslon Text and Reenie Beanie, are not covered by that license. They are under the SIL Open Font License, whose text sits beside them in `public/fonts/`.

## Development

```bash
bun install
bun run check     # typecheck, lint, tests, map, links
bun run dev       # local MCP Worker on http://127.0.0.1:8787
```

The repository is a bun workspace: `apps/mcp` (the MCP Worker), `apps/auth` (the OAuth server), `apps/dashboard` (the Connect page), `apps/landing` (the public page), `packages/core` (shared crypto, tenancy and the D1 schema), `packages/mcp-core` (the MCP protocol and tools, with no hosted business code), `apps/selfhost` (the single-user server you run yourself, on Bun), plus `apps/render` and `apps/n8n` on their own hosts.

- [AGENTS.md](AGENTS.md): the rules every workspace follows
- [apps/mcp/docs/19-tools.md](apps/mcp/docs/19-tools.md): the tool reference
- [apps/mcp/docs/20-self-hosting.md](apps/mcp/docs/20-self-hosting.md): run your own deployment on Cloudflare
- [apps/selfhost/README.md](apps/selfhost/README.md): run your own server on Bun, with no Cloudflare
- [apps/selfhost/docs/sign-in/01-connect-claude-and-chatgpt.md](apps/selfhost/docs/sign-in/01-connect-claude-and-chatgpt.md): connect the claude.ai and ChatGPT web connectors to it with your own Google sign-in
- [packages/core/docs/01-schema-and-migrations.md](packages/core/docs/01-schema-and-migrations.md): the schema and migrations
- [docs/planning/01-milestones.md](docs/planning/01-milestones.md): what is planned

## Layout

```
apps/mcp/        the MCP Worker: 20 tools, /mcp, /connect, /kofi
apps/auth/       the OAuth 2.1 authorization server (Google sign-in)
apps/dashboard/  the Connect page
apps/landing/    the public page, privacy policy and terms
packages/core/   shared crypto, tenancy, D1 schema
packages/mcp-core/  MCP protocol, tools, Zotero client
apps/selfhost/   single-user self-hosted server (Bun, no Cloudflare)
apps/render/     PDF page renderer (Python, own host)
apps/n8n/        Ko-fi webhook to claim email (own host)
```

Eisora is not affiliated with, or endorsed by, Zotero.
