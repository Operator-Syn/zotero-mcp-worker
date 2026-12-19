import { type FormEvent, useId, useState } from 'react';
import { INTEREST_LIST_ACTION } from '~/content/site';
import { type InterestResult, submitInterest } from '~/lib/interest';

interface InterestFormProps {
  readonly variant: 'hero' | 'closing';
}

interface Feedback {
  readonly tone: 'red' | 'blue';
  readonly stamp?: string;
  readonly text: string;
}

function feedbackFor(result: InterestResult): Feedback {
  switch (result.status) {
    case 'invalid':
      return { tone: 'red', text: result.message };
    case 'not-connected':
      return {
        tone: 'red',
        stamp: 'Not connected yet',
        text: 'Nothing was sent. The list is not set up yet, so there is nothing to join.',
      };
    case 'sent':
      return { tone: 'blue', stamp: 'Filed', text: 'You are on the list.' };
    case 'failed':
      return { tone: 'red', text: result.message };
  }
}

/** The interest-list form. It reports exactly what happened, including that nothing was sent. */
export function InterestForm({ variant }: InterestFormProps) {
  const inputId = useId();
  const messageId = useId();
  const [email, setEmail] = useState('');
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<InterestResult | null>(null);
  const [attempt, setAttempt] = useState(0);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    const next = await submitInterest(email, INTEREST_LIST_ACTION);
    setResult(next);
    setAttempt((count) => count + 1);
    setPending(false);
  }

  const feedback = result === null ? null : feedbackFor(result);
  const invalid = result?.status === 'invalid';

  return (
    <form onSubmit={onSubmit} noValidate className="w-full">
      <label htmlFor={inputId} className="block font-pen text-[1.75rem] leading-none text-ink-soft">
        {variant === 'hero' ? 'where do I send word?' : 'your email, in block capitals if you must'}
      </label>
      <div className="mt-2 flex flex-col gap-5 sm:flex-row sm:items-end">
        <input
          id={inputId}
          type="email"
          name="email"
          autoComplete="email"
          inputMode="email"
          required
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          aria-invalid={invalid}
          aria-describedby={messageId}
          placeholder="you@university.edu"
          className="min-w-0 flex-1 border-0 border-b-2 border-ink bg-transparent px-1 py-2 font-serif text-lg text-ink transition-colors placeholder:text-ink-soft/60 focus:border-red-pen"
        />
        <button type="submit" disabled={pending} className="pen-button self-start sm:self-auto">
          {pending ? 'Filing' : 'Join the list'}
        </button>
      </div>
      <div id={messageId} aria-live="polite" className="mt-4 min-h-[4.5rem]">
        {feedback !== null && (
          <div key={attempt} className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {feedback.stamp !== undefined && (
              <span
                className={`stamp animate-stamp text-sm ${feedback.tone === 'red' ? 'text-red-pen' : 'text-blue-pen'}`}
              >
                {feedback.stamp}
              </span>
            )}
            <p
              className={`font-pen text-[1.7rem] leading-[0.95] ${feedback.tone === 'red' ? 'text-red-pen' : 'text-blue-pen'}`}
            >
              {feedback.text}
            </p>
          </div>
        )}
      </div>
    </form>
  );
}
