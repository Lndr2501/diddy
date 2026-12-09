import React, { ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Box, Spinner, Text, config } from 'folds';
import type { NativeTimelineItem } from '../../../../client/nativeTimelineView';

/** Distance from the bottom (px) that still counts as "at the bottom". */
const BOTTOM_SLACK = 48;
/** Distance from the top (px) at which older messages are requested. */
const TOP_TRIGGER = 120;

type NativeTimelineListProps = {
  items: NativeTimelineItem[];
  hasMore: boolean;
  /** Loads the page before the oldest message; resolves to whether messages were added. */
  loadOlder: () => Promise<boolean>;
  renderItem: (item: NativeTimelineItem, jumpTo: (eventId: string) => void) => ReactNode;
  /** Whether the newest message is on screen (drives the read receipt). */
  onAtBottomChange: (atBottom: boolean) => void;
  /** Event ID to scroll into view (e.g. from pinned messages, jump-to-time, search, media). */
  focusEventId?: string;
  /** Monotonic counter so re-selecting the same event ID scrolls again. */
  focusRequestId?: number;
  empty: ReactNode;
};

/**
 * The scrolling list: sticks to the bottom while the user is there (also when images load),
 * requests older messages near the top and keeps the reading position when they arrive.
 */
export function NativeTimelineList({
  items,
  hasMore,
  loadOlder,
  renderItem,
  onAtBottomChange,
  focusEventId,
  focusRequestId,
  empty,
}: NativeTimelineListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  const loadingRef = useRef(false);
  const [loading, setLoading] = useState(false);
  const firstId = items[0]?.eventId;
  const lastId = items[items.length - 1]?.eventId;

  const setAtBottom = useCallback(
    (value: boolean) => {
      if (atBottom.current === value) return;
      atBottom.current = value;
      onAtBottomChange(value);
    },
    [onAtBottomChange]
  );

  const requestOlder = useCallback(async () => {
    const el = scrollRef.current;
    if (!el || loadingRef.current || !hasMore) return;
    loadingRef.current = true;
    setLoading(true);
    anchor.current = { height: el.scrollHeight, top: el.scrollTop };
    try {
      if (!(await loadOlder())) anchor.current = null;
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  }, [hasMore, loadOlder]);

  // Older messages arrived: keep what the user was reading where it was.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !anchor.current) return;
    el.scrollTop = el.scrollHeight - anchor.current.height + anchor.current.top;
    anchor.current = null;
  }, [firstId]);

  // A new newest message: follow it while the user is at the bottom.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [lastId]);

  // Images and media change the height after the first paint.
  useEffect(() => {
    const content = contentRef.current;
    const el = scrollRef.current;
    if (!content || !el || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => {
      if (atBottom.current && !anchor.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  // A page that does not fill the view cannot be scrolled: fetch the next one.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && hasMore && el.scrollHeight <= el.clientHeight + TOP_TRIGGER) requestOlder();
  }, [items.length, hasMore, requestOlder]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_SLACK);
    if (el.scrollTop <= TOP_TRIGGER) requestOlder();
  }, [requestOlder, setAtBottom]);

  const jumpTo = useCallback((eventId: string) => {
    const target = scrollRef.current?.querySelector(`[data-event-id="${CSS.escape(eventId)}"]`);
    target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, []);

  const lastFocusedRef = useRef<string>();
  useEffect(() => {
    if (!focusEventId) return;
    const token = `${focusEventId}:${focusRequestId ?? 0}`;
    if (lastFocusedRef.current === token) return;
    const target = scrollRef.current?.querySelector(
      `[data-event-id="${CSS.escape(focusEventId)}"]`
    );
    if (!target) return;
    lastFocusedRef.current = token;
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [focusEventId, focusRequestId, items]);

  return (
    <Box grow="Yes" direction="Column" style={{ minHeight: 0, position: 'relative' }}>
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        data-native-timeline
        style={{ flexGrow: 1, overflowY: 'auto', paddingBottom: config.space.S400 }}
      >
        <div ref={contentRef}>
          {loading && (
            <Box justifyContent="Center" style={{ padding: config.space.S200 }}>
              <Spinner variant="Secondary" size="300" />
            </Box>
          )}
          {!hasMore && items.length > 0 && (
            <Box justifyContent="Center" style={{ padding: config.space.S300 }}>
              <Text size="T200" priority="300">
                This is the start of the conversation.
              </Text>
            </Box>
          )}
          {items.length === 0 && !hasMore && empty}
          {items.map((item) => (
            <div key={item.txnId ?? item.eventId}>{renderItem(item, jumpTo)}</div>
          ))}
        </div>
      </div>
    </Box>
  );
}
