/**
 * RD Library search: debounced (SEARCH_DEBOUNCE_MS), at least SEARCH_MIN characters,
 * B7 or its fallback (lib/search.ts). An answer is kept only for the query + types it
 * was asked for, so a slow older answer never replaces a newer one.
 */
import { useEffect, useRef, useState } from 'react';
import type { BridgeClient } from '@/lib/api';
import { loadFallbackSources, searchLibrary, searchQuery, SEARCH_DEBOUNCE_MS, type FallbackSources, type LibType, type SearchResult } from '@/lib/search';

export type SearchState =
  | { phase: 'idle' }
  /** 1 character typed. */
  | { phase: 'short' }
  | { phase: 'loading' }
  /** No connection to the box: nothing to search with. */
  | { phase: 'offline' }
  | { phase: 'done'; result: SearchResult }
  | { phase: 'error'; message: string };

type Got = { key: string; state: SearchState };

export function useLibrarySearch(
  client: BridgeClient | null,
  query: string,
  types: readonly LibType[],
  onError?: (e: unknown) => void,
): SearchState {
  const q = searchQuery(query);
  const key = q ? `${types.join(',')}|${q}` : '';
  const [got, setGot] = useState<Got | null>(null);
  const sources = useRef<{ client: object; p: Promise<FallbackSources> } | null>(null);
  const report = useRef(onError);
  useEffect(() => {
    report.current = onError;
  }, [onError]);

  useEffect(() => {
    if (!q || !client) return;
    let alive = true;
    const t = setTimeout(() => {
      const load = () => {
        if (!sources.current || sources.current.client !== client) sources.current = { client, p: loadFallbackSources(client) };
        return sources.current.p;
      };
      searchLibrary(client, q, key.split('|')[0].split(',') as LibType[], load).then(
        (result) => alive && setGot({ key, state: { phase: 'done', result } }),
        (e: unknown) => {
          report.current?.(e);
          if (alive) setGot({ key, state: { phase: 'error', message: e instanceof Error ? e.message : 'Search failed' } });
        },
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [client, q, key]);

  if (!query.trim()) return { phase: 'idle' };
  if (!q) return { phase: 'short' };
  if (!client) return { phase: 'offline' };
  return got && got.key === key ? got.state : { phase: 'loading' };
}
