import { atom, useAtomValue, useSetAtom } from 'jotai';
import { selectAtom } from 'jotai/utils';
import { useMemo } from 'react';
import { Settings, settingsAtom as sAtom } from '../settings';

export type SettingSetter<K extends keyof Settings> =
  | Settings[K]
  | ((s: Settings[K]) => Settings[K]);

export const useSetSetting = <K extends keyof Settings>(settingsAtom: typeof sAtom, key: K) => {
  const setterAtom = useMemo(
    () =>
      atom<null, [SettingSetter<K>], undefined>(null, (get, set, value) => {
        const prev = get(settingsAtom);
        const next = typeof value === 'function' ? value(prev[key]) : value;
        // an unchanged value writes nothing (no new settings object, no localStorage write)
        if (Object.is(next, prev[key])) return;
        set(settingsAtom, { ...prev, [key]: next });
      }),
    [settingsAtom, key]
  );

  return useSetAtom(setterAtom);
};

export const useSetting = <K extends keyof Settings>(
  settingsAtom: typeof sAtom,
  key: K
): [Settings[K], ReturnType<typeof useSetSetting<K>>] => {
  const settingAtom = useMemo(
    () => selectAtom(settingsAtom, (s: Settings) => s[key]),
    [settingsAtom, key]
  );
  const setting = useAtomValue(settingAtom);

  const setter = useSetSetting(settingsAtom, key);
  return [setting, setter];
};
