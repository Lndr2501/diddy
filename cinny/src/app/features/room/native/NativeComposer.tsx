import React, {
  KeyboardEventHandler,
  ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { Box, Icon, IconButton, Icons, PopOut, Text } from 'folds';
import { isKeyHotkey } from 'is-hotkey';
import { Transforms } from 'slate';
import { ReactEditor } from 'slate-react';
import {
  AUTOCOMPLETE_PREFIXES,
  AutocompletePrefix,
  AutocompleteQuery,
  getAutocompleteQuery,
} from '../../../components/editor/autocomplete';
import {
  createEmoticonElement,
  getPrevWordRange,
  moveCursor,
} from '../../../components/editor/utils';
import {
  CustomEditor,
  customHtmlEqualsPlainText,
  isEmptyEditor,
  plainToEditorInput,
  resetEditor,
  resetEditorHistory,
  toMatrixCustomHTML,
  toPlainText,
  trimCustomHtml,
  useEditor,
} from '../../../components/editor';
import { EmojiBoardTab } from '../../../components/emoji-board/types';
import { ReplyLayout } from '../../../components/message/Reply';
import { useComposingCheck } from '../../../hooks/useComposingCheck';
import { useFilePasteHandler } from '../../../hooks/useFilePasteHandler';
import { useFilePicker } from '../../../hooks/useFilePicker';
import type { ImagePack } from '../../../plugins/custom-emoji';
import { ImageUsage } from '../../../plugins/custom-emoji';
import { mobileOrTablet } from '../../../utils/user-agent';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { replyPreviewText } from '../../../utils/replyPreview';
import colorMXID from '../../../../util/colorMXID';
import type { ComposedText } from '../../../../client/nativeComposer';
import { MentionNode, collectMentions, mentionContent } from '../../../../client/nativeMentions';
import type { NativeSession } from '../../../../client/nativeSession';
import type { NativeTimelineItem } from '../../../../client/nativeTimelineView';
import type { BackendRoom, BackendRoomMember } from '../../../../client/rustBackend';
import {
  NativeEmoticonAutocomplete,
  NativeRoomMentionAutocomplete,
  NativeUserMentionAutocomplete,
} from './NativeAutocomplete';
import { NativeEmojiBoard } from './NativeEmojiBoard';
import * as css from '../RoomInput.css';

/** A sticker picked on the board: the pack image it came from. */
export type PickedSticker = {
  mxc: string;
  shortcode: string;
  label: string;
  /** The `info` the pack gives it (size, MIME type), when it has one. */
  info?: Record<string, unknown>;
};

const NATIVE_PREFIXES: readonly AutocompletePrefix[] = AUTOCOMPLETE_PREFIXES.filter(
  (prefix) =>
    prefix === AutocompletePrefix.UserMention ||
    prefix === AutocompletePrefix.RoomMention ||
    prefix === AutocompletePrefix.Emoticon
);

export type NativeComposerProps = {
  session: NativeSession;
  roomId: string;
  /** Name of the editor (one per composer on a page). */
  editableName?: string;
  placeholder?: string;
  userId: string;
  /** The room's canonical alias, for `@room`. */
  roomAlias?: string;
  members: BackendRoomMember[];
  rooms: BackendRoom[];
  packs: ImagePack[];
  /** Files picked, dropped or pasted. */
  onFiles: (files: File[]) => void;
  onSticker: (sticker: PickedSticker) => void;
  /** The uploads strip shown above the editor. */
  uploads?: ReactNode;
  /** The message being answered. */
  replyTo?: NativeTimelineItem;
  /** The message being edited: its text fills the editor. */
  editing?: NativeTimelineItem;
  nameOf: (userId: string) => string;
  /**
   * Sends the text. Resolves to `true` when the editor may clear: a plain send clears at once (a
   * failure stays visible as an unsent message), an edit clears only once it went out.
   */
  onSubmit: (text: ComposedText) => Promise<boolean> | boolean;
  /** The user typed (`true`) or emptied the editor (`false`): drives typing notifications. */
  onTyping: (typing: boolean) => void;
  onCancelReply: () => void;
  onCancelEdit: () => void;
};

export function NativeComposer({
  session,
  roomId,
  editableName = 'NativeRoomInput',
  placeholder = 'Send a message',
  userId,
  roomAlias,
  members,
  rooms,
  packs,
  onFiles,
  onSticker,
  uploads,
  replyTo,
  editing,
  nameOf,
  onSubmit,
  onTyping,
  onCancelReply,
  onCancelEdit,
}: NativeComposerProps) {
  const editor = useEditor();
  const isComposing = useComposingCheck();
  const [isMarkdown] = useSetting(settingsAtom, 'isMarkdown');
  const [enterForNewline] = useSetting(settingsAtom, 'enterForNewline');
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
  const [hasText, setHasText] = useState(false);
  const [busy, setBusy] = useState(false);
  const editedId = useRef<string>();
  const [autocompleteQuery, setAutocompleteQuery] =
    useState<AutocompleteQuery<AutocompletePrefix>>();
  const [boardTab, setBoardTab] = useState<EmojiBoardTab>();
  const emojiButton = useRef<HTMLButtonElement>(null);

  const pickFile = useFilePicker(onFiles, true);
  const handlePaste = useFilePasteHandler(onFiles);

  // Fill the editor with the message being edited; clear it when the edit ends.
  useEffect(() => {
    if (editing) {
      if (editedId.current === editing.eventId) return;
      editedId.current = editing.eventId;
      resetEditor(editor);
      const [first, ...rest] = plainToEditorInput(editing.body, false);
      Transforms.insertFragment(editor, [first, ...rest]);
      setHasText(true);
      ReactEditor.focus(editor);
    } else if (editedId.current) {
      editedId.current = undefined;
      resetEditor(editor);
      resetEditorHistory(editor);
      setHasText(false);
    }
  }, [editing, editor]);

  // A new room starts with an empty editor.
  useEffect(
    () => () => {
      onTyping(false);
    },
    [roomId, onTyping]
  );

  const compose = useCallback((): ComposedText | undefined => {
    const body = toPlainText(editor.children, isMarkdown).trim();
    if (body === '') return undefined;
    const html = trimCustomHtml(
      toMatrixCustomHTML(editor.children, {
        allowTextFormatting: true,
        allowBlockMarkdown: isMarkdown,
        allowInlineMarkdown: isMarkdown,
      })
    );
    const mentioned = collectMentions(editor.children as unknown as MentionNode[], userId);
    // Answering someone mentions them (as the JS composer does).
    const alsoMention = replyTo && replyTo.sender !== userId && !editing ? [replyTo.sender] : [];
    return {
      body,
      formattedBody: customHtmlEqualsPlainText(html, body) ? undefined : html,
      mentions: mentionContent(mentioned, alsoMention),
    };
  }, [editor, isMarkdown, userId, replyTo, editing]);

  const clear = useCallback(() => {
    resetEditor(editor);
    resetEditorHistory(editor);
    setHasText(false);
    onTyping(false);
  }, [editor, onTyping]);

  const submit = useCallback(async () => {
    if (busy) return;
    const text = compose();
    if (!text) return;
    setBusy(true);
    try {
      if (await onSubmit(text)) clear();
    } finally {
      setBusy(false);
    }
  }, [busy, compose, onSubmit, clear]);

  const handleKeyDown: KeyboardEventHandler = useCallback(
    (evt) => {
      if (
        (isKeyHotkey('mod+enter', evt) || (!enterForNewline && isKeyHotkey('enter', evt))) &&
        !isComposing(evt)
      ) {
        evt.preventDefault();
        submit();
        return;
      }
      if (isKeyHotkey('escape', evt)) {
        evt.preventDefault();
        if (autocompleteQuery) setAutocompleteQuery(undefined);
        else if (editing) onCancelEdit();
        else if (replyTo) onCancelReply();
      }
    },
    [
      submit,
      enterForNewline,
      isComposing,
      autocompleteQuery,
      editing,
      replyTo,
      onCancelEdit,
      onCancelReply,
    ]
  );

  const handleKeyUp: KeyboardEventHandler = useCallback(
    (evt) => {
      if (isKeyHotkey('escape', evt)) return;
      const range = getPrevWordRange(editor);
      setAutocompleteQuery(
        range
          ? getAutocompleteQuery<AutocompletePrefix>(editor, range, NATIVE_PREFIXES)
          : undefined
      );
    },
    [editor]
  );

  const closeAutocomplete = useCallback(() => {
    setAutocompleteQuery(undefined);
    ReactEditor.focus(editor);
  }, [editor]);

  const insertEmoticon = useCallback(
    (key: string, shortcode: string) => {
      editor.insertNode(createEmoticonElement(key, shortcode));
      moveCursor(editor);
    },
    [editor]
  );

  const pickSticker = useCallback(
    (mxc: string, shortcode: string, label: string) => {
      const image = packs
        .flatMap((pack) => pack.getImages(ImageUsage.Sticker))
        .find((candidate) => candidate.url === mxc);
      onSticker({ mxc, shortcode, label, info: image?.info as Record<string, unknown> | undefined });
    },
    [packs, onSticker]
  );

  const closeBoard = useCallback(() => {
    setBoardTab((current) => {
      if (current && !mobileOrTablet()) ReactEditor.focus(editor);
      return undefined;
    });
  }, [editor]);

  const handleChange = useCallback(() => {
    const filled = !isEmptyEditor(editor);
    setHasText(filled);
    if (!hideActivity) onTyping(filled && !editing);
  }, [editor, hideActivity, onTyping, editing]);

  // Focus when a reply starts.
  useEffect(() => {
    if (replyTo) ReactEditor.focus(editor);
  }, [replyTo, editor]);

  const banner = editing ? (
    <div>
      <Box alignItems="Center" gap="300" className={css.ReplyChip}>
        <IconButton
          onClick={onCancelEdit}
          variant="SurfaceVariant"
          fill="None"
          size="300"
          radii="Pill"
          aria-label="Cancel edit"
        >
          <Icon src={Icons.Cross} size="50" />
        </IconButton>
        <Text size="T300" truncate>
          Editing message
        </Text>
      </Box>
    </div>
  ) : (
    replyTo && (
      <div>
        <Box alignItems="Center" gap="300" className={css.ReplyChip}>
          <IconButton
            onClick={onCancelReply}
            variant="SurfaceVariant"
            fill="None"
            size="300"
            radii="Pill"
            aria-label="Cancel reply"
          >
            <Icon src={Icons.Cross} size="50" />
          </IconButton>
          <ReplyLayout
            userColor={colorMXID(replyTo.sender)}
            username={
              <Text size="T300" truncate>
                <b>{nameOf(replyTo.sender)}</b>
              </Text>
            }
          >
            <Text size="T300" truncate>
              {replyPreviewText(replyTo.body)}
            </Text>
          </ReplyLayout>
        </Box>
      </div>
    )
  );

  return (
    <div className={css.Composer}>
      {uploads}
      {autocompleteQuery?.prefix === AutocompletePrefix.UserMention && (
        <NativeUserMentionAutocomplete
          session={session}
          roomId={roomId}
          roomAlias={roomAlias}
          members={members}
          selfUserId={userId}
          editor={editor}
          query={autocompleteQuery}
          requestClose={closeAutocomplete}
        />
      )}
      {autocompleteQuery?.prefix === AutocompletePrefix.RoomMention && (
        <NativeRoomMentionAutocomplete
          roomId={roomId}
          rooms={rooms}
          editor={editor}
          query={autocompleteQuery}
          requestClose={closeAutocomplete}
        />
      )}
      {autocompleteQuery?.prefix === AutocompletePrefix.Emoticon && (
        <NativeEmoticonAutocomplete
          session={session}
          packs={packs}
          editor={editor}
          query={autocompleteQuery}
          requestClose={closeAutocomplete}
        />
      )}
      <CustomEditor
        editableName={editableName}
        editor={editor}
        placeholder={placeholder}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
        onPaste={handlePaste}
        onChange={handleChange}
        top={banner}
        before={
          !editing && (
            <IconButton
              size="300"
              variant="SurfaceVariant"
              fill="None"
              radii="Pill"
              className={css.ComposerIconButton}
              aria-label="Attach files"
              title="Attach files"
              onClick={() => pickFile('')}
            >
              <Icon src={Icons.PlusCircle} />
            </IconButton>
          )
        }
        after={
          <>
            {!editing && (
              <PopOut
                offset={16}
                alignOffset={-44}
                position="Top"
                align="End"
                anchor={
                  boardTab === undefined
                    ? undefined
                    : emojiButton.current?.getBoundingClientRect() ?? undefined
                }
                content={
                  boardTab && (
                    <NativeEmojiBoard
                      session={session}
                      userId={userId}
                      tab={boardTab}
                      onTabChange={setBoardTab}
                      packs={packs}
                      requestClose={closeBoard}
                      onEmojiSelect={insertEmoticon}
                      onCustomEmojiSelect={insertEmoticon}
                      onStickerSelect={pickSticker}
                    />
                  )
                }
              >
                <IconButton
                  aria-pressed={boardTab === EmojiBoardTab.Sticker}
                  aria-label="Stickers"
                  title="Stickers"
                  onClick={() => setBoardTab(EmojiBoardTab.Sticker)}
                  variant="SurfaceVariant"
                  fill="None"
                  className={css.ComposerIconButton}
                  size="300"
                  radii="Pill"
                >
                  <Icon src={Icons.Sticker} filled={boardTab === EmojiBoardTab.Sticker} />
                </IconButton>
                <IconButton
                  ref={emojiButton}
                  aria-pressed={boardTab === EmojiBoardTab.Emoji}
                  aria-label="Emoji"
                  title="Emoji"
                  onClick={() => setBoardTab(EmojiBoardTab.Emoji)}
                  variant="SurfaceVariant"
                  fill="None"
                  className={css.ComposerIconButton}
                  size="300"
                  radii="Pill"
                >
                  <Icon src={Icons.Smile} filled={boardTab === EmojiBoardTab.Emoji} />
                </IconButton>
              </PopOut>
            )}
            <IconButton
              onClick={submit}
              disabled={busy}
              variant="Primary"
              size="300"
              radii="Pill"
              className={css.SendButton}
              data-ready={hasText}
              aria-label={editing ? 'Save edit' : 'Send message'}
            >
              <Icon src={editing ? Icons.Check : Icons.Send} />
            </IconButton>
          </>
        }
      />
    </div>
  );
}
