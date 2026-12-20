# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

TanStack Start (React) with server-side rendering, built with Vite and run on a Cloudflare Worker through `@cloudflare/vite-plugin`. Package management is bun from the repository root. The user chose TanStack SSR over the static default on 2026-12-19. The workspace rules in `AGENTS.md` still hold: no secret, no D1, no Zotero credential.

## Users

Researchers and thesis students who already work with an AI assistant (a chat client that accepts remote MCP connectors) and keep their references in Zotero. The situation: writing, reading and citing against a personal library, and a group library shared with an advisor or lab. The job: let the assistant find a source, read the record and the indexed full text, and render a citation, without exporting anything or running Zotero on the same machine as the assistant.

## Product Purpose

An MCP server on Cloudflare Workers that exposes a Zotero library, the account's own and every group the key reaches, to a cloud-hosted assistant, through the Zotero Web API. Zotero's local API answers only on the machine running Zotero, so a cloud assistant cannot see it; this server sits in the middle and speaks MCP over Streamable HTTP. The planned service is multi-tenant: each customer's assistant reads that customer's own library. The first surface's job is to earn an interest-list signup, because the service is not yet open.

## Positioning

A remote server a cloud assistant can actually reach, with the library chosen per call and the destructive moves fenced: trash is the default removal, permanent delete refuses unless `confirm` matches the target exactly, every write is versioned, and writes can be switched off globally. A neighbouring product that only talks to the local Zotero API cannot truthfully claim the first part.

## Operating Context

Visitors arrive from a thesis or research workflow, often from an advisor's or peer's recommendation or a search for a Zotero connector for their assistant. They judge by whether the tools match their work (search, read a record, read annotations, pull full text, cite in a CSL style) and by whether their library is safe.

## Capabilities and Constraints

Twenty tools, twelve read and eight write. Read: `zotero_libraries`, `zotero_search`, `zotero_get_item`, `zotero_list_children`, `zotero_get_note`, `zotero_get_annotations`, `zotero_download_pdf`, `zotero_pdf_pages`, `zotero_citation`, `zotero_fulltext`, `zotero_collections`, `zotero_tags`. Write: `zotero_create_item`, `zotero_update_item`, `zotero_trash_item`, `zotero_restore_item`, `zotero_delete_item`, `zotero_create_collection`, `zotero_update_collection`, `zotero_delete_collection`. Every tool takes an optional `library` argument. A key's reach is the server's reach, so a customer chooses what the key can touch at zotero.org.

Built since this was written: sign-in with Google, a Connect page that validates the pasted key (`apps/dashboard`), read-only enforcement and usage caps in the service, and donations through PayPal invoicing — **not** prepaid terms; that model was replaced (M6). Existing in code is not permission to advertise it: what this page says about any of it is still a copy decision, and a sentence here may only describe behaviour that has been exercised in production.

Open, not to be invented: price, launch date, tier names, numeric limits, and whether Zotero's terms permit commercial access (the question is open with Zotero; see `docs/planning/01-milestones.md`). This is not a Zotero product and implies no affiliation with Zotero.

The privacy policy and terms (`/privacy`, `/terms`) describe the service as it is meant to run once it is open: a person pastes their own Zotero key and the service uses it. As of 2026-12-20 the committed MCP Worker config answers from one fixed library instead, so the pages must not be published before that changes. This is a statement about another workspace, recorded here and not enforced here. The operator's name and the 7-day expiry rule on the file bucket are settled (`apps/landing/src/content/legal.ts`); `bun run check:legal` now passes. The operator name is taken from the GitHub account name; change it there if the contract name differs.

## Brand Commitments

The product is named **Eisora**, a coinage chosen on 2026-12-20 to be unique, and its page is served from `eisora.syn-forge.com`. The name carries no claim about what the product does and no affiliation with Zotero. The MCP endpoint is a separate host: the canonical endpoint hostname in the repository is `zotero-mcp.syn-forge.com`, and the page must not present Eisora's page host as the endpoint.

## Evidence on Hand

The tool catalogue and behaviour in the repository README and `apps/mcp/AGENTS.md`; an end-to-end verify script that checks the twenty-tool list. Absent, and not to be fabricated: customers, testimonials, benchmarks, uptime figures, prices, screenshots of a real client session. Demonstration conversations may be authored if labelled synthetic.

## Product Principles

1. Say only what is true today; the service is not open to everyone, and the page says so plainly.
2. The library belongs to the researcher: safety of the records outranks convenience.
3. Show the tools doing the job, not a description of an integration.
4. Speak to a researcher mid-thesis, not to an infrastructure engineer.

## Accessibility & Inclusion

Not established with the user. Default to WCAG AA contrast and full keyboard use.
