# What may be sent: message classes and leaving

Issue #136. Every registered template declares a class (`MailClass`, from `packages/core/src/email-consent.ts`
and re-exported by `packages/core/src/mail.ts`). This page owns what each class may contain, the consent it
needs, whether it may be quiet-houred, and how a recipient leaves. `08-mail.md` owns the mailer and its call
sites, `07-email-log.md` owns the log, and `apps/mcp/docs/17-email-consent.md` owns the removal route.

## The two classes

| Class       | Transactional? | Consent it needs                                                                                               | May be quiet-houred?                                                                                                                      | Footer and leaving                                                                                                     |
| ----------- | -------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `service`   | yes            | none beyond the action or account fact that caused it                                                          | **No.** It is exempt: a security notice is a detection control, a receipt answers a payment, a wall or deadline is needed when it happens | None. No footer and no removal link; the recipient leaves the product, not a list                                      |
| `marketing` | no             | a stored `granted` decision for the canonical address and this class, with the instant and exact wording shown | **Yes.** It must respect quiet hours: held during them and sent after, never treated as exempt                                            | Every message carries a footer and removal link appended by the mailer; refused when the address has no granted record |

**Quiet-houred** means a send is held because it falls inside the recipient's quiet hours. A `service`
message may not be quiet-houred even when it arrives at night: a security notice that waits until morning is
no longer a detection control, and a receipt or a wall is the answer to something that already happened. A
`marketing` message may be quiet-houred and must be. No quiet-hours scheduler exists in this slice; the rule
binds the sender that adds the first marketing template, which implements the window before that message
goes out.

**The address on `accounts.email` arrives with Google sign-in.** Using it to answer a receipt or a welcome is
the product answering something the person did. Using it to announce a feature is marketing, and a sign-in is
not consent to that. The class decides that, not the template author's guess: a message the customer did not
cause is `marketing`, and giving it the `service` label does not change what it is.

## The service messages

All ten registered templates are `service` today.

| Class     | Message           | Trigger                                                      | Frequency                                  |
| --------- | ----------------- | ------------------------------------------------------------ | ------------------------------------------ |
| `service` | `welcome`         | the first sign-in, by account id                             | once per account ever (#249)               |
| `service` | `key-added`       | `POST /connect/key` stored or rotated a key                  | every time (#247)                          |
| `service` | `key-removed`     | disconnect deleted the key                                   | every time (#247)                          |
| `service` | `token-created`   | an access token was stored                                   | every time (#248)                          |
| `service` | `token-revoked`   | an access token was deleted                                  | every time (#248)                          |
| `service` | `receipt`         | a donation was verified                                      | per payment (#137)                         |
| `service` | `allowance-spent` | the day's allowance reached its wall                         | per cycle (#138)                           |
| `service` | `boost-ending`    | a boost reached its last day                                 | per threshold per cycle (#138)             |
| `service` | `policy-updated`  | the legal pages' `LAST_UPDATED` moved                        | once per customer per published day (#258) |
| `service` | `farewell`        | `POST /connect/account/deletion` recorded and revoked access | once per deletion request (#334)           |

**Frequency does not make a message marketing.** A `key-added` mail that fires on every key is still the
product answering a button press. It is the class most likely to be abused for announcements later, so the
rule is stated plainly for every `service` template, whatever its trigger.

## Rules a service template obeys

- **No product news, no offers, and no extra links.** A `service` template carries no announcement, no
  promotion, no request for another donation or an upgrade, and no link other than the ones the action needs:
  the endpoint in `welcome` and `key-added`, the two policy pages in `policy-updated`, and nothing else. A
  sentence of news belongs in a new `marketing` template, with its consent, footer and refusal.
- **No footer and no removal link.** Leaving a list is not leaving the product; a `service` message has
  neither, and the mailer appends a footer only to a non-transactional message.
- **The security notices stay recognisable from the subject alone.** Someone who did not connect or remove a
  key, or create or revoke a token, must be able to tell from the subject in a notification list that a
  change happened that they did not make. The subject is a plain statement of fact naming the thing and the
  change, with no greeting, campaign name or exclamation mark. The four security subjects are:
  - `key-added`: `Your Zotero key is connected to Eisora`
  - `key-removed`: `Your Zotero key was removed from Eisora`
  - `token-created`: `An Eisora access token was created`
  - `token-revoked`: `An Eisora access token was revoked`

  This is a copy rule the class owns, not something each template decides; `packages/core/tests/email-consent.test.ts`
  pins the four subjects, and a new security template takes the same shape.

## Rules a marketing message obeys

The class and its gate are live; the product has no `marketing` template registered yet, and no route calls
one. The rules exist so the first non-transactional message cannot be added without them.

- **A durable per-address decision, with the instant and what was shown.** Migration
  `0027_email_consent.sql` adds `email_consent`, keyed `(address, mail_class)`: `address` is the canonical
  address (trimmed, lower-cased), `mail_class` is the closed non-transactional vocabulary (`marketing` is
  the first), `decision` is `granted` or `withdrawn`, `decided_at` is epoch milliseconds, and `shown_text`
  is the exact wording displayed when the decision was taken. An empty `shown_text` is refused by a CHECK
  and by the repository: a checkbox whose text nobody stored is not a record. A future consent screen calls
  `EmailConsentRepository.record` with the exact label it rendered; nothing invents the text afterwards.
- **A refusal when there is no granted record.** `sendMailWithDefinition` (the shared path behind
  `sendMail`) reads the decision for a non-transactional template after the log claim. Missing or withdrawn
  answers `{ status: 'failed', reason: 'consent', error }` with one of two named refusals:
  `no consent record for this address and class` (`CONSENT_REFUSAL_MISSING`) or `address left this class`
  (`CONSENT_REFUSAL_WITHDRAWN`). The failed call is logged as `mail: consent: <error>` through `console.error`,
  the claimed `email_log` row settles `failed` with `consent: <error>`, and the provider is never called.
  The key stays spent, as after any claimed attempt. A `service` message is not held by the record: after
  someone leaves `marketing`, a receipt or a key notice still arrives.
- **A footer on every message.** The mailer appends the footer with `withFooter` after the template renders,
  so a template cannot forget it and a `service` message never gets one. It carries the fixed sentence
  `UNSUBSCRIBE_FOOTER_TEXT`, the link label `UNSUBSCRIBE_FOOTER_LABEL`, and the removal link, in both the
  text and HTML parts. A non-transactional caller passes `unsubscribeBase` (an http(s) origin) in the
  `sendMail` input; a missing or invalid one is a `config` refusal before anything is claimed.
- **One removal token, one class, one address.** `sendMail` mints a token (`zmcpu_` plus 256 random bits),
  stores only its SHA-256 in `email_unsubscribe_tokens` with the canonical address, the class and the
  creation instant, and puts the plaintext only in the footer link
  `<unsubscribeBase>/email/unsubscribe/<token>`. The token is never stored, logged or returned by the
  repository. Clicking the link shows a confirmation page and a button; the POST ends that one class for that
  one address without a session and without answering differently for an unknown address, which is
  `apps/mcp/docs/17-email-consent.md`. The withdrawal records `UNSUBSCRIBE_CONFIRM_TEXT` as the wording
  shown and keeps the first withdrawal's instant on a repeat.
- **The address is canonical.** Consent and token rows use the trimmed, lower-cased address; the message
  still goes to the address the caller read from `accounts.email`.
