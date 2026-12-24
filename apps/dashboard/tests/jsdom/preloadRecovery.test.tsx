import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ErrorView } from '~/components/Fallbacks';
import {
  claimPreloadReload,
  installPreloadRecovery,
  PRELOAD_RELOAD_PREFIX,
  PRELOAD_RELOAD_WINDOW_MS,
  type TabName,
} from '~/lib/preloadRecovery';

function memoryTab(initial = ''): TabName {
  let value = initial;
  return {
    get: () => value,
    set: (next) => {
      value = next;
    },
  };
}

describe('stale route chunk recovery', () => {
  it('claims one reload, refuses the second inside the window, and allows a later retry', () => {
    const first = claimPreloadReload('', 1_000);
    expect(first).toBe(`${PRELOAD_RELOAD_PREFIX}1000`);
    expect(claimPreloadReload(first ?? '', 1_000 + PRELOAD_RELOAD_WINDOW_MS - 1)).toBeNull();
    expect(claimPreloadReload(first ?? '', 1_000 + PRELOAD_RELOAD_WINDOW_MS)).toBe(
      `${PRELOAD_RELOAD_PREFIX}${1_000 + PRELOAD_RELOAD_WINDOW_MS}`,
    );
  });

  it('leaves a tab name that belongs to something else alone', () => {
    expect(claimPreloadReload('some other tab name', 1_000)).toBeNull();
  });

  it('prevents Vite’s preload throw and reloads once, leaving the second failure to the boundary', () => {
    const target = new EventTarget();
    const tab = memoryTab();
    let now = 5_000;
    let reloads = 0;
    const remove = installPreloadRecovery(
      target,
      tab,
      () => {
        reloads += 1;
      },
      () => now,
    );

    const first = new Event('vite:preloadError', { cancelable: true });
    target.dispatchEvent(first);
    expect(first.defaultPrevented).toBe(true);
    expect(reloads).toBe(1);
    expect(tab.get()).toBe(`${PRELOAD_RELOAD_PREFIX}5000`);

    const second = new Event('vite:preloadError', { cancelable: true });
    target.dispatchEvent(second);
    expect(second.defaultPrevented).toBe(false);
    expect(reloads).toBe(1);

    now += PRELOAD_RELOAD_WINDOW_MS;
    const third = new Event('vite:preloadError', { cancelable: true });
    target.dispatchEvent(third);
    expect(third.defaultPrevented).toBe(true);
    expect(reloads).toBe(2);

    remove();
    const afterRemove = new Event('vite:preloadError', { cancelable: true });
    target.dispatchEvent(afterRemove);
    expect(afterRemove.defaultPrevented).toBe(false);
    expect(reloads).toBe(2);
  });

  it('does not prevent the event or reload when the tab name is already in use', () => {
    const target = new EventTarget();
    let reloads = 0;
    installPreloadRecovery(target, memoryTab('another page'), () => {
      reloads += 1;
    });
    const event = new Event('vite:preloadError', { cancelable: true });
    target.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(reloads).toBe(0);
  });
});

describe('the error sheet’s Try again', () => {
  it('reloads the document instead of navigating inside the old module graph', () => {
    let reloads = 0;
    render(
      <ErrorView
        error={new Error('Failed to fetch dynamically imported module')}
        reload={() => {
          reloads += 1;
        }}
      />,
    );
    const button = screen.getByRole('button', { name: 'Try again' });
    expect(button.getAttribute('type')).toBe('button');
    fireEvent.click(button);
    expect(reloads).toBe(1);
    cleanup();
  });
});
