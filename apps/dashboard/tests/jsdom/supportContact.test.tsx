import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Colophon } from '~/components/Colophon';
import { CONTACT_EMAIL } from '~/content/site';

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

describe('the dashboard footer support link', () => {
  afterEach(cleanup);

  it('opens a mailto address for support, with the address visible and named for a screen reader', () => {
    render(<Colophon />);
    const link = screen.getByRole('link', { name: `Email support at ${CONTACT_EMAIL}` });
    expect(link.getAttribute('href')).toBe(`mailto:${CONTACT_EMAIL}`);
    expect(link.textContent).toContain(CONTACT_EMAIL);
    expect(link.textContent).toContain('Email support');
  });

  it('is rendered on the Connect and Payments pages through the shared footer', () => {
    expect(read('../../src/components/ConnectPage.tsx')).toContain('<Colophon />');
    expect(read('../../src/components/PaymentsPage.tsx')).toContain('<Colophon />');
  });
});
