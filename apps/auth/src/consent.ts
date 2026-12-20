/**
 * The consent page. Every value that came from the client is escaped because a
 * dynamically registered client chooses its own name; the scope wording is
 * ours and is written as a sentence a person can understand.
 */

const SCOPE_TEXT: Record<string, string> = {
  'zotero.read': 'Read your Zotero library',
  'zotero.write': 'Make changes to your Zotero library',
  offline_access: 'Stay connected after this session ends',
};

export function scopeText(scope: string): string {
  return SCOPE_TEXT[scope] ?? `Use the "${scope}" permission`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

export interface ConsentPageInput {
  clientName: string;
  redirectHost: string;
  email: string;
  scopes: string[];
  pending: string;
}

export function renderConsentPage(input: ConsentPageInput): string {
  const name = escapeHtml(input.clientName);
  const scopes = input.scopes.map((scope) => `<li>${escapeHtml(scopeText(scope))}</li>`).join('\n        ');

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Authorize ${name}</title>
  </head>
  <body>
    <main>
      <h1>Allow ${name} to use your account?</h1>
      <p>Signed in as ${escapeHtml(input.email)}.</p>
      <p>This app will be able to:</p>
      <ul>
        ${scopes}
      </ul>
      <p>Access will be sent to <strong>${escapeHtml(input.redirectHost)}</strong>.</p>
      <form method="post" action="/authorize/consent">
        <input type="hidden" name="pending" value="${escapeHtml(input.pending)}">
        <button type="submit" name="decision" value="approve">Allow</button>
        <button type="submit" name="decision" value="deny">Deny</button>
      </form>
    </main>
  </body>
</html>`;
}
