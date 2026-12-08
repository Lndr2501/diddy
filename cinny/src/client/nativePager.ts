/**
 * One paged server query on the native session (message search, public room directory): the
 * first page, "more" with the page token of the last answer, and nothing from a query that was
 * replaced meanwhile. Pure TypeScript; tests/nativePager.test.cjs.
 */
export type PagerStatus = 'idle' | 'loading' | 'ready' | 'loadingMore' | 'error';

export type PagerState<D> = {
  status: PagerStatus;
  /** What the pages added up to; kept when a later page fails. */
  data: D | undefined;
  /** A page token of the last answer is left. */
  hasMore: boolean;
  error: unknown;
};

export class NativePager<Page, D> {
  private state: PagerState<D> = { status: 'idle', data: undefined, hasMore: false, error: undefined };

  private token: string | null = null;

  /** Moves on with every start and dispose; an answer of an older run is dropped. */
  private run = 0;

  private readonly listeners = new Set<() => void>();

  private readonly fetchPage: (token: string | null) => Promise<Page>;

  private readonly merge: (data: D | undefined, page: Page) => D;

  private readonly nextToken: (page: Page) => string | null | undefined;

  constructor(
    fetchPage: (token: string | null) => Promise<Page>,
    merge: (data: D | undefined, page: Page) => D,
    nextToken: (page: Page) => string | null | undefined
  ) {
    this.fetchPage = fetchPage;
    this.merge = merge;
    this.nextToken = nextToken;
  }

  getState = (): PagerState<D> => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private set(next: Partial<PagerState<D>>): void {
    this.state = { ...this.state, ...next };
    this.listeners.forEach((listener) => listener());
  }

  /** Forgets everything and loads the first page. */
  start(): Promise<void> {
    this.run += 1;
    this.token = null;
    this.state = { status: 'loading', data: undefined, hasMore: false, error: undefined };
    this.listeners.forEach((listener) => listener());
    return this.load(this.run, null, false);
  }

  /** Loads the next page; does nothing while a page is on its way or after the last one. */
  more(): Promise<void> {
    const { status, hasMore } = this.state;
    if (!hasMore || this.token === null || status === 'loading' || status === 'loadingMore') {
      return Promise.resolve();
    }
    this.set({ status: 'loadingMore', error: undefined });
    return this.load(this.run, this.token, true);
  }

  /** Stops listening for good; a page that is still out is dropped. */
  dispose(): void {
    this.run += 1;
    this.listeners.clear();
  }

  private async load(run: number, token: string | null, keep: boolean): Promise<void> {
    try {
      const page = await this.fetchPage(token);
      if (run !== this.run) return;
      this.token = this.nextToken(page) || null;
      this.set({
        status: 'ready',
        data: this.merge(keep ? this.state.data : undefined, page),
        hasMore: this.token !== null,
        error: undefined,
      });
    } catch (error) {
      if (run !== this.run) return;
      // The token stays: "more" tries the same page again.
      this.set({ status: 'error', error, hasMore: keep && this.token !== null });
    }
  }
}
