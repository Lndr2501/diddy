import { DependencyList, useEffect, useMemo, useSyncExternalStore } from 'react';
import { NativePager, PagerState } from '../../client/nativePager';

const IDLE: PagerState<never> = { status: 'idle', data: undefined, hasMore: false, error: undefined };
const noop = () => undefined;

/**
 * Runs a paged query (`NativePager`) for as long as the component shows it: `create` returns the
 * pager for the current inputs (or `undefined` for none, e.g. an empty search term); a new pager
 * starts when `deps` change and the old one is dropped with its late answers.
 */
export const useNativePager = <Page, D>(
  create: () => NativePager<Page, D> | undefined,
  deps: DependencyList
): { state: PagerState<D>; more: () => void; restart: () => void } => {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const pager = useMemo(create, deps);
  useEffect(() => {
    if (!pager) return undefined;
    pager.start().catch(noop);
    return () => pager.dispose();
  }, [pager]);
  const state = useSyncExternalStore(
    pager ? pager.subscribe : () => noop,
    pager ? pager.getState : () => IDLE
  ) as PagerState<D>;
  return {
    state,
    more: () => {
      pager?.more().catch(noop);
    },
    restart: () => {
      pager?.start().catch(noop);
    },
  };
};
