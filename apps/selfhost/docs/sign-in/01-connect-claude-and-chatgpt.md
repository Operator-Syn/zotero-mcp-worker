# Connect Claude and ChatGPT with Google sign-in

The claude.ai and ChatGPT web connectors cannot send a bearer token: they sign in with OAuth. This page puts your self-hosted server on a public https address, signs in through **your own** Google account, and adds the connector in each. Nothing here involves a Cloudflare account or any hosted Eisora service.

> **Not tried from the real apps.** Neither connector has been connected to a real instance of this server. The author had no Google OAuth client and no public address. The steps below come from Anthropic's and OpenAI's current documentation (retrieved 2026-12-25) and from running this server against a stand-in Google with `mcpjam` as the client (see [What has and has not been checked](#what-has-and-has-not-been-checked)). The first real run may find a menu that moved or a field that changed; if it does, say so on issue #358.

The default is still one bearer token for a local agent. Skip this page unless you want the web connectors. What the sign-in enforces is in [../security/02-oauth.md](../security/02-oauth.md); every setting is in [../configuration/01-environment.md](../configuration/01-environment.md).

## What you need

- **A server both vendors can reach over the public internet on port 443.** Both connectors call it from the vendor's own cloud, not from your browser. Anthropic's troubleshooting page says the name must resolve, from the public internet, to globally routable addresses: a home network behind NAT or carrier-grade NAT, or a name that only resolves on a VPN, does not work. It also says Claude's connectors are IPv4-only, so the name needs an `A` record: one with only `AAAA` records can't be reached. No connector can reach `localhost`.
- **A domain name with a valid https certificate** in front of the server. Any reverse proxy or tunnel that ends https at a public name and passes the original `Host` header on works. This server does not do TLS itself.
- **A Google account and a Google Cloud project**, to create the OAuth client that identifies this server to Google.
- The rest of the usual setup: a Zotero API key and, if you want writes, `ZOTERO_WRITE_ENABLED=true`.

## 1. Create the Google OAuth client

In the Google Cloud console, open **Google Auth Platform**. Google's help pages ([app setup](https://support.google.com/cloud/answer/15544987?hl=en) and [OAuth clients](https://support.google.com/cloud/answer/15549257?hl=en)) describe the current screens; the labels move, so follow those if these differ.

**Choose the audience first.** Google's [audience page](https://support.google.com/cloud/answer/15549945?hl=en) is the reference.

- **You are the only person who will sign in: Personal mode** (Google's "quick setup for personal use"). Authorization is limited to the one Google account that created the project, with no app verification and no unverified-app screen. It cannot be changed to External or Internal later, and any other account is refused by Google (`client_user_mismatch`), so `OAUTH_ALLOWED_EMAILS` can only usefully list that one address.
- **More than one Google account must sign in: External.** Google limits a project in Testing to 100 listed test users, but its audience page makes an exception for an app that asks only for name, email address and profile, which is the `openid` and `email` scopes, and all this server asks for: those users need not be on the list, see no warning and are not signed out after seven days. Whichever publishing status you choose, **`OAUTH_ALLOWED_EMAILS` is what limits who gets in**, not Google.
- **The accounts all belong to one Google Workspace organization: Internal**, if the project is inside that organization. Google refuses accounts outside it (`org_internal`).

Then create the client:

1. **Clients → Create client**, application type **Web application**.
2. Under **Authorized redirect URIs**, add exactly `<PUBLIC_BASE_URL>/oauth/google/callback`, for example `https://zotero.example.com/oauth/google/callback`. Same scheme, same host, no trailing slash. Google's [rules for redirect URIs](https://support.google.com/cloud/answer/6158849?hl=en) are: https (plain http only for localhost), a host name and not a raw IP address, a top-level domain on the public suffix list (a made-up internal one such as `.lan` is not), and no wildcard, fragment or user name. You do not need any JavaScript origin: that is for browser-side code, and this sign-in is made by the server.
3. Create it, then **copy the client ID and the client secret now**: Google shows the full secret only once, and afterwards only its last four characters. Put them in the server's environment, never in a repository. If you lose the secret, add a new one on the client's page (Google calls it rotation), change `GOOGLE_CLIENT_SECRET`, restart, and disable the old one.

The redirect URI is the most common thing to get wrong. Google says a change to it can take from five minutes to a few hours to take effect.

Google also deletes an OAuth client that has gone six months with neither a sign-in nor a change, after an email 30 days before, and keeps it restorable for 30 days. A server nobody signs in to for that long needs its client restored from **Deleted credentials**, or created again (the symptom is Google's `deleted_client` error).

This server asks Google for `openid email` and nothing else. It uses Google only at the moment of sign-in, to learn which verified address is signing in, and keeps no Google token afterwards.

## 2. Configure and start the server

Set these in the server's environment (a `.env` beside where you start it is read by Bun; `.env.example` has the block ready to uncomment):

```sh
MCP_AUTH_MODE=oauth
PUBLIC_BASE_URL=https://zotero.example.com
GOOGLE_CLIENT_ID=<from step 1>
GOOGLE_CLIENT_SECRET=<from step 1>
OAUTH_ALLOWED_EMAILS=you@example.com
ZOTERO_API_KEY=<your Zotero key>
```

- **`OAUTH_ALLOWED_EMAILS` is the whole access control.** Exactly the addresses listed, nobody else. An empty or missing list is a refusal to start, not "everyone". Anyone on it reaches your whole Zotero library through your one Zotero key, so list only people you would hand the key to.
- **`MCP_AUTH_MODE=oauth` turns the static `MCP_AUTH_TOKEN` off.** It is not read and not accepted, even if it is still in your `.env`. If a local agent or a script still needs the token, use `MCP_AUTH_MODE=both` instead; then `MCP_AUTH_TOKEN` is required and works as before, next to the web connectors. `oauth` is the safer choice for a server on the internet; use `both` on purpose.
- **`PUBLIC_BASE_URL` is the origin and nothing else**: `https` and no path; a trailing slash is dropped, and a path is a refusal to start. It is the name clients are told to use, so it must be the name your proxy answers on.
- **Keep the sign-in state across restarts.** It lives in `OAUTH_STATE_DIR`, by default `<STORE_DIR>/oauth`. In a container, put it on a volume; without that, each restart signs every connector out.

Start it and read the first line. For the example above it reads:

```text
eisora-selfhost listening on http://127.0.0.1:8765/mcp | google sign-in at https://zotero.example.com, 1 allowed account, static token not accepted, sign-in state in ./data/oauth | zotero writes off | page rendering not configured | copies in ./data
```

The line says how many accounts are allowed, never which, and never prints a secret. It says `static token accepted` in `both` mode.

## 3. Put it behind https

The proxy must do four things:

1. End https at the name in `PUBLIC_BASE_URL` and forward to the server (`127.0.0.1:8765` by default).
2. **Pass the original `Host` header on.** The server answers only to `PUBLIC_BASE_URL`'s host, `ALLOWED_HOSTS` and loopback, and replies `403` to anything else. It never reads `X-Forwarded-Host` or `X-Forwarded-Proto`, because a caller could write its own.
3. **Not redirect to another host** (apex to `www`, for example). Claude drops the `Authorization` header when it follows a redirect to a different host, and the connection then fails as an authorization error.
4. Answer the OAuth endpoints quickly. Claude waits up to 10 seconds for a response from discovery, registration and the token endpoint, and up to 30 for a refresh, and treats the flow as failed if nothing arrives in that time, even when the server answers later. Check any proxy or gateway in front of the server for added delay.

These are the usual forms; they have **not** been run here:

```text
# Caddy: passes Host through by default
zotero.example.com {
    reverse_proxy 127.0.0.1:8765
}
```

```text
# nginx: the default replaces Host, so set it
location / {
    proxy_pass http://127.0.0.1:8765;
    proxy_set_header Host $host;
}
```

Apache needs `ProxyPreserveHost On`. Traefik passes the Host header by default.

**Check it from outside your network**, before touching either app. This is the first thing Claude's troubleshooting page asks too:

```sh
curl -i -X POST https://zotero.example.com/mcp -H 'content-type: application/json' -d '{}'
```

You should see `401` and, in the headers:

```text
WWW-Authenticate: Bearer realm="OAuth", resource_metadata="https://zotero.example.com/.well-known/oauth-protected-resource/mcp"
```

Then `curl https://zotero.example.com/.well-known/oauth-authorization-server` should print JSON whose `issuer` is `https://zotero.example.com`, with `"code_challenge_methods_supported":["S256"]`. If you get `403`, the proxy changed `Host`. If you get a redirect, a timeout or a certificate error, the connectors will fail the same way.

If you filter by source address, Anthropic publishes its ranges at <https://platform.claude.com/docs/en/api/ip-addresses> and OpenAI at <https://openai.com/chatgpt-connectors.json>; both say the ranges change, so fetch them regularly. An address filter says the request came from the vendor, not who the person is: the Google allow-list is what decides that.

## 4. Add the connector in Claude

From Anthropic's page on adding a connector that is not in the directory, for the URL `https://zotero.example.com/mcp` (the origin plus `/mcp`, exactly):

**On Free, Pro, Max or Ultra** (a Free plan can add one custom connector):

1. Open the [Connectors directory](https://claude.ai/customize/connectors), choose **Add**, then **Add custom connector**.
2. Enter the server URL and a name, then **Continue**.
3. For sign-in, keep **OAuth**. The **OAuth client** setting is how Claude identifies itself. Anthropic's advice is to keep what Claude selected unless the server's documentation says otherwise, and this is that documentation: choose **Automatic registration (DCR)**, also labelled **Register automatically**. This server does not support Claude's published identity (a Client ID Metadata Document) and says so in its metadata, and Anthropic says Claude otherwise falls back to DCR.
4. **Add**, then **Connect**.

**On Team and Enterprise,** an Owner adds it under **Organization settings → Connectors**: **Add**, the option for a custom connector (if it asks for the connector type, choose **Web**), the same URL and settings. Each member then opens their connectors, finds the one labelled custom and clicks **Connect**. Every member who signs in needs their address on `OAUTH_ALLOWED_EMAILS`.

The Claude web, desktop and mobile apps and Cowork all use one callback, `https://claude.ai/api/mcp/auth_callback`. This server accepts it, and accepts a loopback address on any port for Claude Code.

### What you will see

1. A page from **your server**, titled "Connect <the app's name> to your Zotero library?", with whatever name the app registered under. It names the app that asked, says that the name is not verified, shows the host the access will be sent to (`claude.ai`) and whether this server can write or only read. If the host is anything other than `claude.ai`, or you did not just start this yourself, choose **Cancel**.
2. **Continue with Google**, then Google's own sign-in.
3. Back in Claude, connected.

If the address you sign in with is not on the list, the page says so and nothing is sent to Claude.

## 5. Add the connector in ChatGPT

From OpenAI's page "Add custom MCP server" (its address still ends in `developer-mode`, but the page does not ask you to switch a developer mode on; if an older article or your plan shows other menus, follow OpenAI's current page). It works in ChatGPT on the web, and workspace permissions and security restrictions, Lockdown included, apply to adding and using custom MCP servers, so on a workspace plan an admin may have to allow it first.

1. Open [ChatGPT Plugins](https://chatgpt.com/plugins), choose the plus button, then **Add custom MCP server**.
2. Enter a name. Under **Connection**, enter the server URL, `https://zotero.example.com/mcp`.
3. For authentication choose **OAuth**, not **No authentication** or **OAuth or no authentication**: this server requires a sign-in. Leave any client ID and secret empty, because OpenAI says static credentials are used if they are given. This server does not advertise Client ID Metadata Document support, so the way left is dynamic client registration (DCR); if the form lets you choose how ChatGPT registers, choose DCR.
4. Read the risk warning, choose **I understand and want to continue**, then **Create as a plugin**.
5. Install the plugin in your personal plugins or your workspace, then type `@` in a chat and pick it.

ChatGPT shows the same consent page and Google sign-in as above, with the host `chatgpt.com`. This server meets OpenAI's issuer-identification rules (RFC 9207: `authorization_response_iss_parameter_supported` is true and every authorization response carries `iss`), so ChatGPT uses its stable callback, `https://chatgpt.com/connector_platform_oauth_redirect`; if it uses the older per-connection form, `https://chatgpt.com/connector/oauth/<id>`, that is accepted too.

The form also offers OpenAI's own **Tunnel** option for a server with no public address. This guide does not cover it, and it has not been tried.

OpenAI treats a tool as a write action unless it is marked read-only, and asks you to confirm write actions by default. That is on top of `ZOTERO_WRITE_ENABLED`, which stays off unless you set it to exactly `true`.

## Ending access

| To end                                    | Do this                                                                    | Takes effect                                       |
| ----------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------- |
| One person's access                       | Take their address off `OAUTH_ALLOWED_EMAILS` and restart                  | At once: the next call with their token is refused |
| Everyone's access                         | Stop the server and delete `OAUTH_STATE_DIR`, then start it                | At once; every connector must sign in again        |
| The server's reach into your library      | Revoke or replace the Zotero key at <https://www.zotero.org/settings/keys> | At once                                            |
| Everything, if the server may have leaked | All of the above, and delete the Google client in the Cloud console        | At once                                            |

Removing the connector in Claude or ChatGPT only removes it there: it does not revoke anything on your server. Access tokens last an hour; a sign-in lasts at most thirty days from the day it was made, however often it is refreshed, and then the person signs in again.

## If you change Google accounts

The first sign-in of an address pins Google's account id for it. If the same address later belongs to a different Google account (you deleted and recreated the account, or the address was given to someone else), the sign-in is refused with "That address is on the list, but it belongs to a different Google account than the one first used here". That is the protection working. The pin only guards **new** sign-ins, though: the old Google account's access and refresh tokens are not touched by it, and keep working for as long as the address is on the list (an access token for up to an hour, a refresh for up to thirty days from the day that sign-in was made). So to reset it **on purpose**, cut the old account off first, in this order:

1. Take the address off `OAUTH_ALLOWED_EMAILS` and restart the server. The old account's next call to `/mcp` is refused, and its next refresh gets `invalid_grant`, which also revokes that grant. The grant is revoked only when that refresh actually arrives, so a holder who never refreshes leaves it standing, and it works again once the address is allowed back. If you cannot wait for that, or cannot tell, stop the server and delete the whole `OAUTH_STATE_DIR` instead: it removes every grant and forgets every pin, so you can skip the next step.
2. Stop the server and delete the one pin file for that address in `OAUTH_STATE_DIR`:

```sh
email=you@example.com
key="pin:$(printf %s "$email" | sha256sum | cut -d' ' -f1)"
rm "$OAUTH_STATE_DIR/$(printf %s "$key" | sha256sum | cut -d' ' -f1).json"
```

(`sha256sum` is GNU coreutils; on macOS use `shasum -a 256`.) The address is lower-case. The file is read at start, so it has to be removed while the server is stopped.

3. Put the address back on `OAUTH_ALLOWED_EMAILS`, start the server and sign in again with the new account.

Do not delete the pin and sign in again without step 1: the new account would work, but the old one's tokens would too.

## Troubleshooting

The server logs one line per refusal to its standard error, and never a token, a code, an address or what Google said. Check these first, in this order.

| What you see                                                                 | Likely cause and what to do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The server will not start, naming a setting                                  | The message names the setting and the rule, and never quotes a value. An empty `OAUTH_ALLOWED_EMAILS`, an `http://` `PUBLIC_BASE_URL` that is not localhost, or a path on it are the usual ones. A sign-in setting while `MCP_AUTH_MODE` is `bearer` is also refused.                                                                                                                                                                                                                                                                                        |
| Claude: "Couldn't reach the MCP server"                                      | Claude cannot complete the handshake. The name must resolve from the public internet to globally routable IPv4 addresses (an `A` record), port 443 must answer from outside, and no firewall or WAF may block Anthropic's ranges. Run the `curl` check in step 3 from another network.                                                                                                                                                                                                                                                                       |
| Claude: "Authorization with the MCP server failed"                           | Most often the URL redirects to a different host: Claude drops the `Authorization` header on a 301, 302, 307 or 308 to another host, such as apex to `www`. Or discovery returns `404` because the proxy forwards only some paths: it must forward `/.well-known/`, `/authorize`, `/oauth/` and `/mcp`. Or the token endpoint took more than 10 seconds. If the flow completes on your server but the connection still fails, Anthropic asks for a report that includes the `ofid_` reference ID that goes with the error and the timestamps from your logs. |
| `403` on every request                                                       | The proxy changed `Host`, or the name is not `PUBLIC_BASE_URL`'s host. See step 3.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| The consent page never appears, or the connector cannot register             | The connector was sent `400 invalid_redirect_uri` and the log says `oauth client-registration: callback_denied (400)`. This server accepts a redirect only on `claude.ai`, `chatgpt.com`, a host in `OAUTH_REDIRECT_HOSTS`, or an app on this computer. If a vendor has moved its callback, add that host and nothing you do not recognise: it receives the sign-in code.                                                                                                                                                                                    |
| Google: `redirect_uri_mismatch`                                              | The redirect URI in the Google client is not exactly `<PUBLIC_BASE_URL>/oauth/google/callback`. Check the scheme, the host and that there is no trailing slash, and allow for the delay Google describes after a change.                                                                                                                                                                                                                                                                                                                                     |
| Google: `client_user_mismatch`                                               | The project is in Personal mode, which only the Google account that created it can use. Sign in with that account, or create the project again as External.                                                                                                                                                                                                                                                                                                                                                                                                  |
| Google: `org_internal`                                                       | The project is Internal and the account is outside its organization.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Google: `deleted_client`                                                     | Google deleted the OAuth client, which it does after six months without use. Restore it from **Deleted credentials** within 30 days, or create a new one and update `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.                                                                                                                                                                                                                                                                                                                                           |
| The person pressed Cancel at Google, or Google reported an error             | The connector is sent `access_denied` and the log says `oauth sign-in refused: Google reported an error`. Nothing was given.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| "This Google account is not allowed"                                         | The address is not on `OAUTH_ALLOWED_EMAILS`, differs by a character, or you edited the list and did not restart. The list is read at start, and addresses are matched in lower case. The log says `oauth sign-in refused: the account is not on the allow-list`, and not which account. If the page says the address belongs to a different Google account, see "If you change Google accounts" above.                                                                                                                                                      |
| "The sign-in did not complete"; the log says `oauth sign-in refused: <word>` | `exchange_failed`: Google refused the code, or this server cannot reach `oauth2.googleapis.com` (wrong client secret, or no outbound https). `keys_unavailable`: it cannot reach Google's key endpoint. `bad_token` or `bad_claims`: Google's answer did not verify; try again, and report it if it repeats. `email_unverified`: Google does not say the address is verified.                                                                                                                                                                                |
| "This page expired"                                                          | The consent page was used already, is more than ten minutes old, or was opened in a different browser than the one that approves it. It also needs to keep a cookie from this server's address, so a browser that blocks cookies for it fails here. Start again from the app.                                                                                                                                                                                                                                                                                |
| "Too many requests" or "The server is busy"                                  | The built-in budgets on registration, consent, sign-in and token calls, or a full sign-in store (5,000 entries). Wait a minute. Someone flooding an endpoint can make a real connector wait; they cannot get a code or a token that way.                                                                                                                                                                                                                                                                                                                     |
| Connected, then asked to sign in again every hour or after each restart      | `OAUTH_STATE_DIR` is not kept between runs. Put it on a volume.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| It stopped working after you changed `PUBLIC_BASE_URL`                       | Tokens and registrations carry the old address. Remove the connector and add it again, and update the redirect URI in the Google client.                                                                                                                                                                                                                                                                                                                                                                                                                     |

To watch the protocol yourself, [`mcpjam`](https://www.npmjs.com/package/@mcpjam/cli) can drive the whole flow from a terminal: `mcpjam oauth conformance --url https://zotero.example.com/mcp --protocol-version 2025-11-25 --registration dcr --auth-mode interactive --print-url`. It prints the consent address to open, then reports each step. Its two checks that require https (`oauth_as_endpoints_https`, `oauth_resource_urls_https`) only pass on an https address.

## Trying it on one computer first

`PUBLIC_BASE_URL=http://localhost:8765` is accepted so you can try the flow with a local client such as MCP Inspector, `mcpjam` or Claude Code, with the browser on the same computer. Google accepts `http://localhost:8765/oauth/google/callback` as a redirect URI. The web connectors cannot use this: they are not on your computer. The consent page keeps its cookie as `Secure`, and browsers differ on keeping such a cookie from plain-http localhost; this has not been tried in a browser. If "This page expired" appears straight after **Continue**, that is the first thing to suspect, and an https name is the fix.

## What has and has not been checked

Checked, offline, with a stand-in for Google and no real credential:

- The whole suite in `apps/selfhost` (hostile cases included), and `tests/live/oauth-live.test.ts`, which runs discovery, registration, consent, a stand-in Google over HTTP, code exchange, refresh and `tools/list` on real sockets.
- `mcpjam` 7.3.0 as the client against a running server, with the stand-in Google: `oauth login` signs in and lists the 20 tools, and `tools list` (20), `compat` (34 of 34 hosts work) and `protocol conformance` (26 passed, 7 failed) work with the token it obtained. The bearer-token server on the same branch gives the same counts and the same seven failed checks, the known dual-era ones.
- `mcpjam oauth conformance` (protocol versions 2025-11-25 and 2026-07-28) over plain http fails only the two steps that require https. Behind a local TLS proxy that kept `Host` it fails none, passes 34 of 39 and skips 5, **and `mcpjam` still reports it as incomplete, not as a pass**, because the refresh-rotation step could not run (the suite replays an authorization code first, and the server answers a replay by withdrawing that grant). The repository's own tests cover refresh rotation.

**Not checked**, and worth knowing before you trust it:

- **Claude's web app and ChatGPT: not tried**, as at the top of this page.
- **Real Google:** its keys, claims and consent screens have not been seen by this code.
- **A real browser**, and **nginx, Caddy, Traefik or Apache**: the snippets above are the usual forms, untested here.
