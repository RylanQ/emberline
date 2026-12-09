// Writes the text for a GitHub release: what's new (from CHANGELOG.md), which file to download,
// what to do about the first-launch warning, and the disclaimer.
//   node scripts/release-notes.js 0.8.0 > notes.md
import fs from 'node:fs';

const version = process.argv[2] || JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
const log = fs.readFileSync('CHANGELOG.md', 'utf8');

function changelogSection(text, v) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith(`## [${v}]`));
  if (start < 0) return '';
  let end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
  if (end < 0) end = lines.length;
  return lines.slice(start + 1, end).join('\n').trim().replace(/^### /gm, '## ');
}

const changes = changelogSection(log, version);
if (!changes) { console.error(`CHANGELOG.md has no entry for ${version}. Add one before releasing.`); process.exit(1); }

process.stdout.write(`${changes}

## Download

| System | File |
| --- | --- |
| Mac with Apple silicon (M1 or later) | \`Emberline-${version}-mac-arm64.dmg\` |
| Mac with Intel | \`Emberline-${version}-mac-x64.dmg\` |
| Windows (installer) | \`Emberline-${version}-windows-setup.exe\` |
| Windows (no install, one file) | \`Emberline-${version}-windows-portable.exe\` |

To update, install over the old version: your settings are kept.

The apps aren't signed with a paid developer certificate, so the first time you open a new version:
- **macOS**: if macOS says it can't check the app, go to **System Settings → Privacy & Security** and click **Open Anyway**.
- **Windows**: if you see "Windows protected your PC", click **More info → Run anyway**.

## Disclaimer

Emberline is provided "as is", without warranty of any kind, and you use it at your own risk. Its authors accept no liability for any damage, injury, fire or loss arising from its use. Lasers are dangerous: never leave one running unattended. Not affiliated with or endorsed by AlgoLaser.
`);
