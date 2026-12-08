import React, { ChangeEventHandler, MouseEventHandler, useCallback, useMemo } from 'react';
import { Box, Scroll } from 'folds';
import FocusTrap from 'focus-trap-react';
import { isKeyHotkey } from 'is-hotkey';
import {
  EmojiBoardLayout,
  EmojiBoardTabs,
  EmojiGroup,
  EmojiItem,
  NoStickerPacks,
  SearchInput,
  getEmojiItemInfo,
} from '../../../components/emoji-board/components';
import * as boardCss from '../../../components/emoji-board/components/styles.css';
import { EmojiBoardTab, EmojiType } from '../../../components/emoji-board/types';
import { useEmojiGroupLabels } from '../../../components/emoji-board/useEmojiGroupLabels';
import { useAsyncSearch, UseAsyncSearchOptions } from '../../../hooks/useAsyncSearch';
import { useDebounce } from '../../../hooks/useDebounce';
import { useEmojiData } from '../../../hooks/useEmojiData';
import { useNativeMediaUrl } from '../../../hooks/useNativeMediaUrl';
import { ImagePack, ImageUsage, PackImageReader } from '../../../plugins/custom-emoji';
import { IEmoji, emojiGroups, emojis } from '../../../plugins/emoji';
import { getEmoticonSearchStr } from '../../../plugins/utils';
import { editableActiveElement, targetFromEvent } from '../../../utils/dom';
import { stopPropagation } from '../../../utils/keyboard';
import type { NativeSession } from '../../../../client/nativeSession';

const SEARCH_OPTIONS: UseAsyncSearchOptions = { limit: 1000, matchOptions: { contain: true } };

type ImageTileProps = {
  session: NativeSession;
  image: PackImageReader;
  sticker: boolean;
};

/** One custom emoji or sticker: the image comes through the sidecar's media download. */
function ImageTile({ session, image, sticker }: ImageTileProps) {
  const label = image.body || image.shortcode;
  const src = useNativeMediaUrl(session, image.url, {
    width: sticker ? 128 : 48,
    height: sticker ? 128 : 48,
    method: 'scale',
  });
  return (
    <Box
      as="button"
      type="button"
      alignItems="Center"
      justifyContent="Center"
      className={sticker ? boardCss.StickerItem : boardCss.EmojiItem}
      title={label}
      aria-label={label}
      data-emoji-type={sticker ? EmojiType.Sticker : EmojiType.CustomEmoji}
      data-emoji-data={image.url}
      data-emoji-shortcode={image.shortcode}
    >
      {src && (
        <img
          className={sticker ? boardCss.StickerImg : boardCss.CustomEmojiImg}
          alt={label}
          src={src}
        />
      )}
    </Box>
  );
}

const packLabel = (pack: ImagePack, userId: string): string => {
  if (pack.meta.name) return pack.meta.name;
  return pack.id === userId ? 'Personal pack' : 'Room pack';
};

export type NativeEmojiBoardProps = {
  session: NativeSession;
  userId: string;
  tab: EmojiBoardTab;
  onTabChange: (tab: EmojiBoardTab) => void;
  packs: ImagePack[];
  requestClose: () => void;
  onEmojiSelect: (unicode: string, shortcode: string) => void;
  onCustomEmojiSelect: (mxc: string, shortcode: string) => void;
  onStickerSelect: (mxc: string, shortcode: string, label: string) => void;
};

/**
 * The emoji and sticker board of the native composer: the unicode emoji and the custom emoji and
 * stickers of the packs the sidecar read (own, room, global). Same look as the JS board; it keeps
 * no "recent" group, which the JS board keeps in matrix-js-sdk account data.
 */
export function NativeEmojiBoard({
  session,
  userId,
  tab,
  onTabChange,
  packs,
  requestClose,
  onEmojiSelect,
  onCustomEmojiSelect,
  onStickerSelect,
}: NativeEmojiBoardProps) {
  const emojiTab = tab === EmojiBoardTab.Emoji;
  const usage = emojiTab ? ImageUsage.Emoticon : ImageUsage.Sticker;
  const emojiData = useEmojiData();
  const labels = useEmojiGroupLabels();

  const searchList = useMemo(() => {
    let list: Array<PackImageReader | IEmoji> = [];
    list = list.concat(packs.flatMap((pack) => pack.getImages(usage)));
    if (emojiTab) list = list.concat(emojis);
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [emojiTab, usage, packs, emojiData]);

  const [result, search, resetSearch] = useAsyncSearch(
    searchList,
    getEmoticonSearchStr,
    SEARCH_OPTIONS
  );
  const searched = result?.items.slice(0, 100);

  const handleSearch: ChangeEventHandler<HTMLInputElement> = useDebounce(
    useCallback(
      (evt) => {
        const term = evt.target.value;
        if (term) search(term);
        else resetSearch();
      },
      [search, resetSearch]
    ),
    { wait: 200 }
  );

  const renderItem = (item: PackImageReader | IEmoji, index: number) =>
    'unicode' in item ? (
      <EmojiItem key={item.unicode + index} emoji={item} />
    ) : (
      <ImageTile
        key={item.shortcode + index}
        session={session}
        image={item}
        sticker={!emojiTab}
      />
    );

  const handleClick: MouseEventHandler = (evt) => {
    const target = targetFromEvent(evt.nativeEvent, 'button');
    const info = target && getEmojiItemInfo(target);
    if (!info) return;
    if (info.type === EmojiType.Emoji) onEmojiSelect(info.data, info.shortcode);
    if (info.type === EmojiType.CustomEmoji) onCustomEmojiSelect(info.data, info.shortcode);
    if (info.type === EmojiType.Sticker) onStickerSelect(info.data, info.shortcode, info.label);
    if (!evt.altKey && !evt.shiftKey) requestClose();
  };

  const packGroups = packs
    .map((pack) => ({ pack, images: pack.getImages(usage) }))
    .filter((entry) => entry.images.length > 0);

  return (
    <FocusTrap
      focusTrapOptions={{
        returnFocusOnDeactivate: false,
        initialFocus: false,
        onDeactivate: requestClose,
        clickOutsideDeactivates: true,
        allowOutsideClick: true,
        isKeyForward: (evt: KeyboardEvent) =>
          !editableActiveElement() && isKeyHotkey(['arrowdown', 'arrowright'], evt),
        isKeyBackward: (evt: KeyboardEvent) =>
          !editableActiveElement() && isKeyHotkey(['arrowup', 'arrowleft'], evt),
        escapeDeactivates: stopPropagation,
      }}
    >
      <EmojiBoardLayout
        header={
          <Box direction="Column" gap="200">
            <EmojiBoardTabs tab={tab} onTabChange={onTabChange} />
            <SearchInput key={tab} query={result?.query} onChange={handleSearch} />
          </Box>
        }
      >
        <Box grow="Yes">
          <Scroll size="400" hideTrack>
            <Box direction="Column" onClick={handleClick}>
              {searched && (
                <EmojiGroup
                  id="search"
                  label={searched.length ? 'Search results' : 'No results found'}
                >
                  {searched.map(renderItem)}
                </EmojiGroup>
              )}
              {!searched &&
                packGroups.map(({ pack, images }) => (
                  <EmojiGroup key={pack.id} id={pack.id} label={packLabel(pack, userId)}>
                    {images
                      .slice()
                      .sort((a, b) => a.shortcode.localeCompare(b.shortcode))
                      .map(renderItem)}
                  </EmojiGroup>
                ))}
              {!searched &&
                emojiTab &&
                emojiGroups.map((group) => (
                  <EmojiGroup key={group.id} id={group.id} label={labels[group.id]}>
                    {group.emojis.map(renderItem)}
                  </EmojiGroup>
                ))}
              {!emojiTab && !searched && packGroups.length === 0 && <NoStickerPacks />}
            </Box>
          </Scroll>
        </Box>
      </EmojiBoardLayout>
    </FocusTrap>
  );
}
