import React, { ReactNode, useCallback, useEffect, useRef } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { APP_NAME } from '../../../appInfo';
import { APP_ICON_IMAGES } from '../../../plugins/appIconImages';
import { applyStoredAppIcon, getAppIcon, useAppIcon } from '../../../plugins/appIcon';
import { recordAccount } from '../../../plugins/connections';
import { getSoundUrl, isSoundEnabled, SoundId } from '../../../plugins/sounds';
import { pickMessageSound } from '../../../plugins/soundLogic';
import { silencesAlerts } from '../../../plugins/diddy/dnd';
import { getLocalStatus } from '../../../plugins/diddy/status';
import { useNativeStatusSync } from '../../../plugins/diddy/nativeStatusSync';
import { useSettingsSync } from '../../../plugins/diddy/useSettingsSync';
import { NotifiedEvents } from '../../../plugins/readElsewhere';
import { messageToastBody } from '../../../plugins/toastLogic';
import { makeBadgedIcon } from '../../../utils/badgedIcon';
import { notificationPermission, setFavicon } from '../../../utils/dom';
import { getMxIdLocalPart } from '../../../utils/matrix';
import { useSetting } from '../../../state/hooks/settings';
import { useUnreadLevel } from '../../../state/hooks/unread';
import { settingsAtom } from '../../../state/settings';
import { roomToUnreadAtom } from '../../../state/room/roomToUnread';
import { allInvitesAtom } from '../../../state/room-list/inviteList';
import { dismissToastAtom, pushToastAtom } from '../../../state/toasts';
import { useSelectedRoom } from '../../../hooks/router/useSelectedRoom';
import { useSelectedSpace } from '../../../hooks/router/useSelectedSpace';
import { useInboxNotificationsSelected } from '../../../hooks/router/useInbox';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import {
  useNativeRoomListState,
  useNativeRoomListStore,
} from '../../../hooks/useNativeRoomList';
import { useRoomsNotificationPreferencesContext } from '../../../hooks/useRoomsNotificationPreferences';
import { useSoundboardSync } from '../../../hooks/useSoundboardSync';
import { useNativeSpaceAutoJoinWorker } from '../../../hooks/useNativeSpaceAutoJoin';
import { useKeyDown } from '../../../hooks/useKeyDown';
import { getInboxInvitesPath, getInboxNotificationsPath } from '../../pathUtils';
import { CallFrameMenu } from '../../../components/CallFrameMenu';
import { CallUserMenu } from '../../../components/CallUserMenu';
import { UpdateNotice } from '../../../components/update-notice/UpdateNotice';
import { ToastHost } from '../../../components/toast/ToastHost';
import { MatrixIntro } from '../../../features/intro/MatrixIntro';
import { useNativeScheduledMessagesRunner } from '../../../features/room/send-later/useSendLater';
import { roomDisplayName } from '../../../../client/nativeRoomListStore';
import { extractRoomIdFromPath } from '../../../../client/nativeRoomSettings';
import {
  diffNativeUnread,
  formatNativeWindowTitle,
  isNativeNotificationMessage,
  nativeMessagePreview,
  roomsWithOwnReceipt,
  shouldTriggerEscapeMarkRead,
  snapshotNativeUnread,
  UnreadSnapshotEntry,
} from '../../../../client/nativeNotifications';
import type { BackendMessage } from '../../../../client/rustBackend';
import type { NativeSession } from '../../../../client/nativeSession';

const windowInFocus = (): boolean => document.hasFocus() && document.visibilityState === 'visible';

let soundContext: AudioContext | undefined;
const soundBuffers = new Map<string, Promise<AudioBuffer>>();

const playViaWebAudio = async (url: string): Promise<void> => {
  if (!soundContext || soundContext.state === 'closed') soundContext = new AudioContext();
  const ctx = soundContext;
  let pending = soundBuffers.get(url);
  if (!pending) {
    pending = fetch(url)
      .then((res) => res.arrayBuffer())
      .then((data) => ctx.decodeAudioData(data));
    soundBuffers.set(url, pending);
    pending.catch(() => soundBuffers.delete(url));
  }
  const buffer = await pending;
  if (ctx.state === 'suspended') await ctx.resume();
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(ctx.destination);
  source.start();
};

const NOTIFICATION_SOUND_GAP_MS = 500;
let lastNotificationSound = 0;

const playNotificationSound = (audio: HTMLAudioElement | null, id: SoundId) => {
  if (!audio || !isSoundEnabled(id)) return;
  const now = Date.now();
  if (now - lastNotificationSound < NOTIFICATION_SOUND_GAP_MS) return;
  lastNotificationSound = now;
  const url = getSoundUrl(id);
  const el = audio;
  el.src = url;
  const fallback = () => {
    el.addEventListener('ended', () => el.load(), { once: true });
    el.play().catch(() => undefined);
  };
  if (!url) {
    fallback();
    return;
  }
  playViaWebAudio(url).catch(fallback);
};

function NativePageZoomFeature() {
  const [pageZoom] = useSetting(settingsAtom, 'pageZoom');

  useEffect(() => {
    if (pageZoom === 100) {
      document.documentElement.style.removeProperty('font-size');
    } else {
      document.documentElement.style.setProperty('font-size', `calc(1em * ${pageZoom / 100})`);
    }
  }, [pageZoom]);

  return null;
}

function NativeFaviconUpdater() {
  const level = useUnreadLevel(roomToUnreadAtom);
  const iconId = useAppIcon();

  useEffect(() => {
    const src = APP_ICON_IMAGES[iconId];
    let dot: string | undefined;
    if (level === 'highlight') dot = '#FF3B30';
    else if (level !== 'none') dot = '#FFD60A';
    let cancelled = false;
    makeBadgedIcon(src, dot)
      .then((url) => {
        if (!cancelled) setFavicon(url);
      })
      .catch(() => setFavicon(src));
    return () => {
      cancelled = true;
    };
  }, [level, iconId]);

  return null;
}

function NativeTitleUpdater() {
  const nativeState = useNativeRoomListState();
  const selectedSpace = useSelectedSpace();
  const selectedRoom = useSelectedRoom();

  useEffect(() => {
    const spaceSummary = selectedSpace ? nativeState?.roomsById[selectedSpace] : undefined;
    const roomSummary = selectedRoom ? nativeState?.roomsById[selectedRoom] : undefined;
    const roomName = roomSummary ? roomDisplayName(roomSummary) : selectedRoom;
    const spaceName = spaceSummary ? roomDisplayName(spaceSummary) : selectedSpace;

    document.title = formatNativeWindowTitle(roomName, spaceName, APP_NAME);
  }, [nativeState?.roomsById, selectedRoom, selectedSpace]);

  return null;
}

function NativeAppIconAndAccountFeature() {
  const session = useNativeSession();
  const userId = session?.identity()?.userId;

  useEffect(() => {
    applyStoredAppIcon();
  }, []);

  useEffect(() => {
    if (userId) recordAccount(userId);
  }, [userId]);

  return null;
}

function NativeInviteNotifications() {
  const { t } = useTranslation();
  const audioRef = useRef<HTMLAudioElement>(null);
  const session = useNativeSession();
  const nativeState = useNativeRoomListState();
  const invites = useAtomValue(allInvitesAtom);
  const prevLenRef = useRef<number | undefined>();

  const navigate = useNavigate();
  const pushToast = useSetAtom(pushToastAtom);
  const dismissToast = useSetAtom(dismissToastAtom);
  const notifRef = useRef<Notification>();
  const [showNotifications] = useSetting(settingsAtom, 'showNotifications');
  const [notificationSound] = useSetting(settingsAtom, 'isNotificationSounds');

  const notify = useCallback(
    (count: number) => {
      const noti = new window.Notification(t('nav.nonUIFeatures.invitation'), {
        icon: APP_ICON_IMAGES[getAppIcon()],
        badge: APP_ICON_IMAGES[getAppIcon()],
        body: t('nav.nonUIFeatures.youHaveCountNew', { count }),
        silent: true,
      });

      noti.onclick = () => {
        window.focus();
        if (!window.closed) navigate(getInboxInvitesPath());
        noti.close();
        if (notifRef.current === noti) notifRef.current = undefined;
      };

      notifRef.current?.close();
      notifRef.current = noti;
    },
    [navigate, t]
  );

  const playSound = useCallback(() => {
    playNotificationSound(audioRef.current, 'invite');
  }, []);

  useEffect(() => {
    if (!nativeState?.loaded) return;
    const prev = prevLenRef.current;
    prevLenRef.current = invites.length;
    // Establish baseline on the first loaded snapshot without firing startup notifications.
    if (prev === undefined) return;

    if (invites.length < prev) {
      notifRef.current?.close();
      notifRef.current = undefined;
      dismissToast('invites');
      return;
    }

    if (invites.length > prev && session?.getState() === 'syncing') {
      if (silencesAlerts(getLocalStatus())) return;
      const count = invites.length - prev;
      if (showNotifications && windowInFocus()) {
        pushToast({
          key: 'invites',
          title: t('nav.nonUIFeatures.invitation'),
          body:
            count === 1
              ? t('nav.nonUIFeatures.youHaveANew')
              : t('nav.nonUIFeatures.youHaveCountNew2', { count }),
          stamp: Date.now(),
        });
      } else if (showNotifications && notificationPermission('granted')) {
        notify(count);
      }

      if (notificationSound) {
        playSound();
      }
    }
  }, [
    nativeState?.loaded,
    invites.length,
    session,
    showNotifications,
    notificationSound,
    notify,
    playSound,
    pushToast,
    dismissToast,
    t,
  ]);

  return (
    // eslint-disable-next-line jsx-a11y/media-has-caption
    <audio ref={audioRef} style={{ display: 'none' }} />
  );
}

function NativeMessageNotifications() {
  const { t } = useTranslation();
  const audioRef = useRef<HTMLAudioElement>(null);
  const notifRef = useRef<{ roomId: string; notification: Notification }>();
  const notifiedRef = useRef(new NotifiedEvents());
  const prevUnreadRef = useRef<Map<string, UnreadSnapshotEntry>>();
  const session = useNativeSession();
  const nativeState = useNativeRoomListState();
  const notificationPrefs = useRoomsNotificationPreferencesContext();

  const [showNotifications] = useSetting(settingsAtom, 'showNotifications');
  const [notificationSound] = useSetting(settingsAtom, 'isNotificationSounds');

  const navigate = useNavigate();
  const pushToast = useSetAtom(pushToastAtom);
  const dismissToast = useSetAtom(dismissToastAtom);
  const notificationSelected = useInboxNotificationsSelected();
  const selectedRoomId = useSelectedRoom();

  const clearRoomNotice = useCallback(
    (roomId: string) => {
      notifiedRef.current.forget(roomId);
      if (notifRef.current?.roomId === roomId) {
        notifRef.current.notification.close();
        notifRef.current = undefined;
      }
      dismissToast(roomId);
    },
    [dismissToast]
  );

  const notify = useCallback(
    ({ roomName, username, roomId }: { roomName: string; username: string; roomId: string }) => {
      const noti = new window.Notification(roomName, {
        icon: APP_ICON_IMAGES[getAppIcon()],
        badge: APP_ICON_IMAGES[getAppIcon()],
        body: t('nav.nonUIFeatures.newInboxNotificationFrom', { username }),
        silent: true,
      });

      noti.onclick = () => {
        window.focus();
        if (!window.closed) navigate(getInboxNotificationsPath());
        noti.close();
        if (notifRef.current?.notification === noti) notifRef.current = undefined;
        notifiedRef.current.forget(roomId);
      };

      notifRef.current?.notification.close();
      notifRef.current = { roomId, notification: noti };
    },
    [navigate, t]
  );

  const playSound = useCallback((id: 'message' | 'mention') => {
    playNotificationSound(audioRef.current, id);
  }, []);

  // Dismiss notices when a read receipt for our own user arrives from sync (read elsewhere).
  useEffect(() => {
    if (!session) return undefined;
    const myUserId = session.identity()?.userId;
    return session.subscribe((event) => {
      if (event.type !== 'sync' || !event.ephemeral?.length) return;
      roomsWithOwnReceipt(event.ephemeral, myUserId).forEach((roomId) => {
        clearRoomNotice(roomId);
      });
    });
  }, [session, clearRoomNotice]);

  // Watch unread/highlight count increases after the initial snapshot is loaded.
  useEffect(() => {
    if (!session || !nativeState?.loaded) return;
    const prev = prevUnreadRef.current;
    if (!prev) {
      prevUnreadRef.current = snapshotNativeUnread(nativeState.roomsById);
      return;
    }

    const diff = diffNativeUnread(prev, nativeState.roomsById, notificationPrefs.mute);
    prevUnreadRef.current = diff.next;

    diff.cleared.forEach((roomId) => clearRoomNotice(roomId));

    if (session.getState() !== 'syncing' || diff.increased.length === 0) return;
    if (silencesAlerts(getLocalStatus())) return;

    const myUserId = session.identity()?.userId;
    diff.increased.forEach((change) => {
      const { roomId, prevHighlight, nextHighlight, isHighlight } = change;
      if (document.hasFocus() && (selectedRoomId === roomId || notificationSelected)) return;
      const room = nativeState.roomsById[roomId];
      if (!room || room.isSpace) return;

      session
        .call<BackendMessage[]>('backend_room_messages', { roomId, limit: 1 })
        .then((messages) => {
          const latest = Array.isArray(messages) ? messages[messages.length - 1] : undefined;
          if (!isNativeNotificationMessage(latest, myUserId) || !latest) return;

          const roomName = roomDisplayName(room);
          const username = getMxIdLocalPart(latest.sender) ?? latest.sender;
          if (showNotifications) {
            notifiedRef.current.note(roomId, latest.eventId);
            if (windowInFocus()) {
              const preview = nativeMessagePreview(latest);
              pushToast({
                key: roomId,
                roomId,
                title: roomName,
                body: messageToastBody(roomName, username, preview),
                highlight: isHighlight,
                stamp: Date.now(),
              });
            } else if (notificationPermission('granted')) {
              notify({ roomName, username, roomId });
            }
          }

          if (notificationSound) {
            playSound(pickMessageSound(isHighlight, prevHighlight, nextHighlight));
          }
        })
        .catch(() => undefined);
    });
  }, [
    session,
    nativeState?.loaded,
    nativeState?.roomsById,
    notificationPrefs.mute,
    selectedRoomId,
    notificationSelected,
    showNotifications,
    notificationSound,
    notify,
    playSound,
    pushToast,
    clearRoomNotice,
  ]);

  return (
    // eslint-disable-next-line jsx-a11y/media-has-caption
    <audio ref={audioRef} style={{ display: 'none' }} />
  );
}

function NativeGlobalShortcuts() {
  const store = useNativeRoomListStore();
  const location = useLocation();
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
  const activeRoomId = extractRoomIdFromPath(location.pathname);

  useKeyDown(
    window,
    useCallback(
      (evt) => {
        const portalContainer = document.getElementById('portalContainer');
        const hasOpenPortal = Boolean(portalContainer && portalContainer.children.length > 0);
        if (
          shouldTriggerEscapeMarkRead({
            key: evt.key,
            defaultPrevented: evt.defaultPrevented,
            hasOpenPortal,
            activeRoomId,
          }) &&
          activeRoomId
        ) {
          store?.markAsRead(activeRoomId, hideActivity).catch(() => undefined);
        }
      },
      [store, activeRoomId, hideActivity]
    )
  );

  return null;
}

function NativeStatusFeature({ session }: { session: NativeSession }) {
  useNativeStatusSync(session);
  return null;
}

function NativeSyncFeatures() {
  const session = useNativeSession();
  useSettingsSync();
  useSoundboardSync();
  useNativeScheduledMessagesRunner();
  useNativeSpaceAutoJoinWorker();
  return session ? <NativeStatusFeature session={session} /> : null;
}

type NativeClientNonUIFeaturesProps = {
  children: ReactNode;
};

/**
 * Native-backend counterpart of `ClientNonUIFeatures.tsx`: mounts zoom, unread favicon,
 * dynamic title, notifications & sounds, read-elsewhere dismissal, local scheduled messages,
 * settings & soundboard sync, global shortcuts, call menus, update notice, intro and toasts.
 */
export function NativeClientNonUIFeatures({ children }: NativeClientNonUIFeaturesProps) {
  const [showDynamicPageTitle] = useSetting(settingsAtom, 'showDynamicPageTitle');
  const defaultTitleRef = useRef(document.title);

  useEffect(() => {
    if (!showDynamicPageTitle && document.title !== defaultTitleRef.current) {
      document.title = defaultTitleRef.current;
    }
  }, [showDynamicPageTitle]);

  return (
    <>
      <NativePageZoomFeature />
      <NativeFaviconUpdater />
      {showDynamicPageTitle && <NativeTitleUpdater />}
      <NativeInviteNotifications />
      <NativeMessageNotifications />
      <NativeAppIconAndAccountFeature />
      <NativeSyncFeatures />
      <NativeGlobalShortcuts />
      <MatrixIntro />
      <CallFrameMenu />
      <CallUserMenu />
      <UpdateNotice />
      <ToastHost />
      {children}
    </>
  );
}
