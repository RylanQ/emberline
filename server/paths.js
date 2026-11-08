// Where Emberline keeps its own data (settings, presets, projects, thumbnails).
// It lives outside the app so updating or reinstalling never touches it.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const APP_NAME = 'Emberline';

// The per-user application folder, matching Electron's app.getPath('userData').
export function userDataDir(name = APP_NAME) {
  const home = os.homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', name);
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), name);
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), name);
}

export function defaultDataDir() { return path.join(userDataDir(), 'data'); }

// Folders used by earlier versions, when the app was called Pixi Studio.
export function legacyDataDirs() {
  const home = os.homedir();
  return [userDataDir('Pixi Studio'), path.join(home, '.pixi-studio')];
}

// Copy (never move) the newest earlier data into a fresh data folder, once.
// Returns the folder it copied from, or null.
export function migrateLegacyData(dataDir, candidates = legacyDataDirs()) {
  if (fs.existsSync(path.join(dataDir, 'settings.json'))) return null;
  for (const dir of candidates) {
    try {
      if (!fs.existsSync(path.join(dir, 'settings.json'))) continue;
      fs.mkdirSync(dataDir, { recursive: true });
      fs.cpSync(dir, dataDir, { recursive: true, errorOnExist: false, force: false });
      return dir;
    } catch { /* try the next one */ }
  }
  return null;
}
