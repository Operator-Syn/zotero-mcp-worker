import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useRefetchOnFocus } from '~/lib/useRefetchOnFocus';

/** Issue #186: one hook decides what a window `focus` does to a query, and both panels that poll use it. */

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useRefetchOnFocus', () => {
  it('asks again, without cancelling a fetch in flight, when the window is focused', () => {
    const refetch = vi.fn();
    renderHook(() => useRefetchOnFocus(refetch));
    expect(refetch).not.toHaveBeenCalled();

    window.dispatchEvent(new Event('focus'));
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(refetch).toHaveBeenCalledWith({ cancelRefetch: false });
  });

  it('calls the latest refetch it was given, without resubscribing', () => {
    const first = vi.fn();
    const second = vi.fn();
    const add = vi.spyOn(window, 'addEventListener');
    const { rerender } = renderHook(({ fn }) => useRefetchOnFocus(fn), { initialProps: { fn: first } });
    rerender({ fn: second });

    window.dispatchEvent(new Event('focus'));
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    expect(add.mock.calls.filter(([type]) => type === 'focus')).toHaveLength(1);
  });

  it('removes its listener on unmount, and a focus after that fires nothing', () => {
    const refetch = vi.fn();
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const { unmount } = renderHook(() => useRefetchOnFocus(refetch));
    const added = add.mock.calls.find(([type]) => type === 'focus')?.[1];
    expect(added).toBeTypeOf('function');

    unmount();
    expect(remove).toHaveBeenCalledWith('focus', added);

    window.dispatchEvent(new Event('focus'));
    expect(refetch).not.toHaveBeenCalled();
  });
});

describe('who uses it', () => {
  it('is the one implementation behind the statement and the allowance panel, and neither listens on its own', () => {
    const components = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/components');
    for (const file of ['PaymentsPage.tsx', 'UsagePanel.tsx']) {
      const source = readFileSync(resolve(components, file), 'utf8');
      expect(source, file).toContain("from '~/lib/useRefetchOnFocus'");
      expect(source, file).toMatch(/useRefetchOnFocus\(query\.refetch\)/);
      expect(source, file).not.toContain("addEventListener('focus'");
    }
  });
});
