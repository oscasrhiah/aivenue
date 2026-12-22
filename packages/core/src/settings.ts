import * as path from 'node:path';
import { SharedJson } from './sharedFile';
import type { AppSettings } from './types';

/**
 * The appearance changes a settings file has been brought up to, kept in it as `appearanceVersion`.
 *
 * 2: the default accent changed from clay (#c96442) to blue. Every save writes the defaults along with the change, so
 * the file of nearly every earlier install holds clay whether it was picked or not. A file without this mark that holds
 * clay moves to blue once, and the mark is saved with it: clay picked after that is kept (the changelog says how).
 */
const APPEARANCE_VERSION = 2;
const OLD_DEFAULT_ACCENT = '#c96442';

const DEFAULTS: AppSettings = { locale: 'zh-TW', theme: 'system', accent: '#3156c6', appearanceVersion: APPEARANCE_VERSION };

/** The stored settings over the defaults, brought up to APPEARANCE_VERSION; `migrated` when the file was behind it. */
function upgrade(stored: Partial<AppSettings>): { settings: AppSettings; migrated: boolean } {
  const settings: AppSettings = { ...DEFAULTS, ...stored };
  // Nothing saved yet (a first run) has the current defaults; a file with the mark is up to date.
  if (!Object.keys(stored).length || (stored.appearanceVersion ?? 1) >= APPEARANCE_VERSION) return { settings, migrated: false };
  if (typeof stored.accent === 'string' && stored.accent.toLowerCase() === OLD_DEFAULT_ACCENT) settings.accent = DEFAULTS.accent;
  settings.appearanceVersion = APPEARANCE_VERSION;
  return { settings, migrated: true };
}

/** UI/app preferences persisted by the hub, shared by the desktop app, the VS Code extension and the browser (see SharedJson). */
export class SettingsStore {
  private file: SharedJson<AppSettings>;

  constructor(dataDir: string) {
    let migrated = false;
    this.file = new SharedJson<AppSettings>(path.join(dataDir, 'settings.json'), (stored) => {
      const up = upgrade(stored);
      migrated = up.migrated;
      return up.settings;
    });
    // A file from before an appearance change is written back once, with its mark, so the other hub and the next start
    // read the same. If it cannot be written now (another Aivenue keeps the lock), every read brings it up to date in
    // memory and the next saved change writes it.
    if (migrated) {
      try {
        this.set({});
      } catch {
        // written with the next change
      }
    }
  }

  get(): AppSettings {
    return this.file.get();
  }

  /** When the other hub changed them since the last call: what they were then. */
  follow(): AppSettings | undefined {
    return this.file.news();
  }

  set(patch: Partial<AppSettings>): AppSettings {
    if (patch.locale && !['zh-TW', 'en'].includes(patch.locale)) throw new Error('unsupported locale');
    if (patch.theme && !['system', 'light', 'dark'].includes(patch.theme)) throw new Error('unsupported theme');
    if (patch.accent && !/^#[0-9a-f]{6}$/i.test(patch.accent)) throw new Error('accent must be #rrggbb');
    if (patch.notify && !['all', 'waiting', 'off'].includes(patch.notify)) throw new Error('unsupported notify');
    // The app and VS Code each keep their own side of these: a change of one leaves the other as it was.
    const sides = (['sidebarHidden', 'progressPanel'] as const).filter((k) => patch[k] !== undefined);
    for (const name of sides) {
      const side: unknown = patch[name];
      if (typeof side !== 'object' || side === null || Object.entries(side).some(([k, v]) => !['app', 'vscode'].includes(k) || typeof v !== 'boolean')) throw new Error(`${name} must be { app?: boolean, vscode?: boolean }`);
    }
    return this.file.change((latest) => void Object.assign(latest, patch, Object.fromEntries(sides.map((k) => [k, { ...latest[k], ...patch[k] }]))));
  }
}
