import { useEffect, useState } from 'react';

/**
 * The id of the section currently crossing a band near the top of the viewport. Starts at the first id so the
 * server render and the first client render agree.
 */
export function useActiveSection<Id extends string>(ids: readonly Id[], fallback: Id): Id {
  const [active, setActive] = useState<Id>(fallback);

  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const match = ids.find((id) => id === entry.target.id);
          if (entry.isIntersecting && match !== undefined) setActive(match);
        }
      },
      { rootMargin: '-35% 0px -55% 0px', threshold: 0 },
    );
    for (const id of ids) {
      const node = document.getElementById(id);
      if (node !== null) observer.observe(node);
    }
    return () => observer.disconnect();
  }, [ids]);

  return active;
}
