import { useAtomValue } from 'jotai';
import { selectAtom } from 'jotai/utils';
import { useMemo } from 'react';
import {
  IRoomIdToTypingMembers,
  TypingReceipt,
  roomIdToTypingMembersAtom,
} from '../state/typingMembers';

const typingReceiptEqual = (a: TypingReceipt, b: TypingReceipt): boolean =>
  a.userId === b.userId && a.ts === b.ts;

/** Shared empty list: nobody typing keeps the same reference. */
const EMPTY_TYPING: TypingReceipt[] = [];

export const equalTypingMembers = (x: TypingReceipt[], y: TypingReceipt[]): boolean => {
  if (x === y) return true;
  if (x.length !== y.length) return false;
  return x.every((a, i) => typingReceiptEqual(a, y[i]));
};

export const useRoomTypingMember = (roomId: string) => {
  const typingAtom = useMemo(
    () =>
      selectAtom(
        roomIdToTypingMembersAtom,
        (roomToTyping: IRoomIdToTypingMembers) => roomToTyping.get(roomId) ?? EMPTY_TYPING,
        equalTypingMembers
      ),
    [roomId]
  );

  const typing = useAtomValue(typingAtom);
  return typing;
};
