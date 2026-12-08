import React, { KeyboardEventHandler, useCallback, useEffect, useRef, useState } from 'react';
import { Box, Icon, IconButton, Icons, Text } from 'folds';
import { isKeyHotkey } from 'is-hotkey';
import { Transforms } from 'slate';
import { ReactEditor } from 'slate-react';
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
import { ReplyLayout } from '../../../components/message/Reply';
import { useComposingCheck } from '../../../hooks/useComposingCheck';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { replyPreviewText } from '../../../utils/replyPreview';
import colorMXID from '../../../../util/colorMXID';
import type { ComposedText } from '../../../../client/nativeComposer';
import type { NativeTimelineItem } from '../../../../client/nativeTimelineView';
import * as css from '../RoomInput.css';

export type NativeComposerProps = {
  roomId: string;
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
  roomId,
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
    return { body, formattedBody: customHtmlEqualsPlainText(html, body) ? undefined : html };
  }, [editor, isMarkdown]);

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
        if (editing) onCancelEdit();
        else if (replyTo) onCancelReply();
      }
    },
    [submit, enterForNewline, isComposing, editing, replyTo, onCancelEdit, onCancelReply]
  );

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
      <CustomEditor
        editableName="NativeRoomInput"
        editor={editor}
        placeholder="Send a message"
        onKeyDown={handleKeyDown}
        onChange={handleChange}
        top={banner}
        after={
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
        }
      />
    </div>
  );
}
