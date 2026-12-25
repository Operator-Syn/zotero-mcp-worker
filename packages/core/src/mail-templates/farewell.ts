/**
 * The farewell a customer gets when they ask for their account to be deleted.
 *
 * It goes out after `POST /connect/account/deletion` has recorded the seven-day
 * schedule and revoked every session and connected agent, as the receipt of
 * that decision: what will happen, when, what stays and how to change their
 * mind. It is a `service` message: their own request caused it, so it carries
 * no footer, no removal link and no invitation to reply.
 *
 * One var: `deletedOn`, the day the purge falls due, spelled by the caller
 * (`1 January 2027`). The number of days comes from `ACCOUNT_DELETION_GRACE_DAYS`
 * so the letter and the schedule cannot disagree.
 *
 * The copy is warm on purpose, because a goodbye is the one message that can
 * be: it thanks the person for being here and leaves the facts plain. The mark
 * goes on the line for a request the reader may not have made; every other
 * message on the same paper uses the same mark for the same reason.
 */

import { ACCOUNT_DELETION_GRACE_DAYS } from '../account-deletion';
import { compose, type RenderedMail } from './shared';

export interface FarewellVars {
  /** The day the deletion falls due, in words: `1 January 2027`. */
  deletedOn: string;
}

export const farewell = {
  /** A message the recipient's own request caused. See `docs/08-mail.md`. */
  class: 'service' as const,
  /** Every var the message reads. */
  vars: ['deletedOn'] as const,

  render(vars: FarewellVars): RenderedMail {
    if (typeof vars.deletedOn !== 'string' || vars.deletedOn.trim() === '') {
      throw new Error('farewell: deletedOn must be a non-empty string');
    }
    // A bare date here is the machine form; a letter spells the month.
    if (/^\d{4}-\d{2}-\d{2}/.test(vars.deletedOn)) {
      throw new Error('farewell: deletedOn must be words, not a machine date');
    }
    const days = ACCOUNT_DELETION_GRACE_DAYS;
    return compose('Your Eisora account is scheduled for deletion', [
      `We’re sorry to see you go. We have recorded your request to delete your Eisora account, and it is scheduled to be deleted on ${vars.deletedOn}, at the end of the ${days}-day grace period.`,
      `You are signed out on every device and browser now, and every connected assistant or MCP agent has lost its access. Until the deletion runs, your stored Zotero key, usage records and copies of your files stay as they are.`,
      `Changed your mind? Simply sign in with Google during the ${days} days and choose Cancel deletion. Your old sessions and connected agents stay revoked even after you cancel.`,
      {
        text: 'If this was not you, sign in with Google now and choose Cancel deletion, then change your Google password.',
        marked: true,
      },
      `When the ${days} days are up, we delete your account and personal data, including your stored Zotero key, access tokens, usage counts, copies of files and the records that identify you. Donation records and a log of actions stay anonymously, with your email and name removed and the account replaced by a random placeholder.`,
      'Thank you for being part of Eisora. Take care, and goodbye for now.',
    ]);
  },
};
