/**
 * What a client may ask for when it registers itself.
 *
 * Registration is open to anyone who can reach this server: Claude and ChatGPT have no credential yet when they
 * register, which is the point of it (RFC 7591). So the provider library's own checks (a well-formed request, https or
 * loopback redirect addresses) are not enough, and this adds the ones that matter for a server that holds someone's
 * library:
 *
 * - **Where access may be sent.** Every redirect address is on a host the operator allows (Claude's and ChatGPT's by
 *   default) or on this computer for an app that runs here. A person approving a consent page is approving a name
 *   they can read, and a client that names its own server there could not be told apart from Claude.
 * - **Nothing the server would have to fetch or verify.** No key set address (`jwks_uri`), no keys of its own, no
 *   signed statement, no private-key sign-in: each would have this server act on an address or a key a stranger chose.
 * - **Only the flow this server has.** The authorization code with PKCE and refresh tokens, nothing else.
 * - **Small.** A few addresses and a short name; the body is already capped, this keeps one record small.
 */

import { LOOPBACK_HOSTS } from '../config';

export interface RegistrationProblem {
  /** The RFC 7591 error code. */
  code: 'invalid_redirect_uri' | 'invalid_client_metadata';
  /** Fixed wording: it never repeats what the client sent. */
  description: string;
}

export const MAX_REDIRECT_URIS = 5;
export const MAX_REDIRECT_URI_LENGTH = 2048;
export const MAX_CLIENT_NAME_LENGTH = 200;

const AUTH_METHODS: readonly string[] = ['none', 'client_secret_post', 'client_secret_basic'];
const GRANT_TYPES: readonly string[] = ['authorization_code', 'refresh_token'];
const RESPONSE_TYPES: readonly string[] = ['code'];
/** Each makes the server fetch or trust something a stranger named. */
const REFUSED_FIELDS: readonly string[] = ['jwks_uri', 'jwks', 'software_statement'];

/** Printable ASCII only: a space, a control character or a non-ASCII character is how one address reads as another. */
const PLAIN_ADDRESS = /^[\x21-\x7e]+$/;

const refuse = (code: RegistrationProblem['code'], description: string): RegistrationProblem => ({ code, description });

/** True when `uri` is somewhere access may be sent: an allowed https host, or an app on this computer. */
export function redirectAllowed(uri: unknown, redirectHosts: readonly string[]): boolean {
  if (typeof uri !== 'string' || uri.length > MAX_REDIRECT_URI_LENGTH) return false;
  if (!PLAIN_ADDRESS.test(uri) || uri.includes('\\') || uri.includes('#')) return false;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.username !== '' || url.password !== '') return false;
  if (LOOPBACK_HOSTS.includes(url.hostname)) return url.protocol === 'http:' || url.protocol === 'https:';
  // The default port only: `claude.ai:8443` is not Claude.
  return url.protocol === 'https:' && url.port === '' && redirectHosts.includes(url.hostname);
}

function listOf(value: unknown, allowed: readonly string[]): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && allowed.includes(item));
}

/** Why this registration must be refused, or null when it may go on to the provider library's own checks. */
export function registrationProblem(
  metadata: Record<string, unknown>,
  redirectHosts: readonly string[],
): RegistrationProblem | null {
  const uris = metadata.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS) {
    return refuse('invalid_redirect_uri', `redirect_uris must list from 1 to ${MAX_REDIRECT_URIS} addresses`);
  }
  if (!uris.every((uri) => redirectAllowed(uri, redirectHosts))) {
    return refuse(
      'invalid_redirect_uri',
      'every redirect address must be on a host this server allows, or an app on this computer',
    );
  }
  const asked = REFUSED_FIELDS.find((field) => metadata[field] !== undefined);
  if (asked !== undefined) {
    return refuse(
      'invalid_client_metadata',
      `${asked} is not accepted: this server fetches and verifies nothing a client names`,
    );
  }
  const method = metadata.token_endpoint_auth_method;
  if (method !== undefined && !(typeof method === 'string' && AUTH_METHODS.includes(method))) {
    return refuse(
      'invalid_client_metadata',
      'token_endpoint_auth_method must be none, client_secret_post or client_secret_basic',
    );
  }
  if (metadata.grant_types !== undefined && !listOf(metadata.grant_types, GRANT_TYPES)) {
    return refuse('invalid_client_metadata', 'grant_types may only be authorization_code and refresh_token');
  }
  if (metadata.response_types !== undefined && !listOf(metadata.response_types, RESPONSE_TYPES)) {
    return refuse('invalid_client_metadata', 'response_types may only be code');
  }
  const name = metadata.client_name;
  if (name !== undefined && !(typeof name === 'string' && name.length <= MAX_CLIENT_NAME_LENGTH)) {
    return refuse(
      'invalid_client_metadata',
      `client_name must be text of at most ${MAX_CLIENT_NAME_LENGTH} characters`,
    );
  }
  return null;
}
