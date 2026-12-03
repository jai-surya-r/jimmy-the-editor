// Extra Claude Code settings for the editor's own sessions (chat panel and built-in terminal), passed with
// --settings so the user's Claude settings stay untouched. They add one hook: images Claude reads are shrunk
// to check size (bin/check-image.mjs), and the folder holding the shrunk copies is readable without asking.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { APP_DIR, DATA_DIR } from './util.js';
import { FFMPEG } from './ffmpeg.js';
import { checksDir } from './cachedir.js';

const FILE_DEFAULT = path.join(DATA_DIR, 'claude-session-settings.json');
const written = new Map(); // what each file was written with

// extra: settings from the chat's tool choices for its account (chats.js chatOffSettings: skillOverrides,
// enabledPlugins). Without extra the usual file; with, one file per content (claude reads it after it starts, so
// one shared file rewritten for another account's chat could be read with the wrong choices).
export function sessionSettingsFile(extra = {}) {
  const checks = checksDir();
  const key = JSON.stringify([checks, extra]);
  const FILE = Object.keys(extra).length ? path.join(DATA_DIR, 'chat-settings', `${createHash('sha1').update(key).digest('hex').slice(0, 12)}.json`) : FILE_DEFAULT;
  if (written.get(FILE) === key && fs.existsSync(FILE)) return FILE;
  const q = (s) => `"${s}"`;
  const settings = {
    ...extra,
    permissions: { additionalDirectories: [checks] },
    hooks: {
      PreToolUse: [{ matcher: 'Read', hooks: [{ type: 'command', timeout: 30,
        command: [process.execPath, path.join(APP_DIR, 'bin', 'check-image.mjs'), FFMPEG || 'ffmpeg', checks].map(q).join(' ') }] }],
    },
  };
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(settings, null, 2));
  written.set(FILE, key);
  return FILE;
}
