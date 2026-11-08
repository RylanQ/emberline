<p align="center"><img src="build/icon.png" width="128" alt=""></p>

<h1 align="center">Emberline</h1>

<p align="center">A simple, local laser engraving app for the <b>AlgoLaser Pixi</b> and other GRBL diode lasers.<br>macOS and Windows. Free and open source.</p>

---

Emberline is for everyday jobs: open a design, say which colours engrave and which cut, pick the material, and send it to the laser over Wi-Fi or USB.

- **Design library**: point it at the folder with your design packs and get a searchable list with thumbnails.
- **Opens** SVG, PDF, AI, DXF, PNG, JPG, BMP, WebP and GIF.
- **Colour layers**: black = engrave, red = cut, or whatever you like; exact or nearest-colour matching.
- **Photos**: greyscale or dithered, with a preview of how they'll burn.
- **Text** with 13 free fonts, including curved text for baubles.
- **Editing**: split sheets of designs, pick the ones you want, move, resize, rotate, mirror, grid copies, outlines and weld.
- **Materials and calibration**: built-in starting points, test grids to find the right power and speed, and time estimates that learn from your real jobs.
- **Quality and darkness sliders** for quick global adjustments.
- **Rotary (AlgoLaser ARR)** in Horizontal and Vertical modes, detected automatically from the laser.
- **Laser dot framing** for lining things up, and a safe **Stop** that keeps the start point.

See the **[user guide](docs/USER_GUIDE.md)** for everything it does.

## Install

Download the latest version from the **[Releases](../../releases/latest)** page.

| System | File |
| --- | --- |
| Mac with Apple silicon (M1 or later) | `Emberline-<version>-mac-arm64.dmg` |
| Mac with Intel | `Emberline-<version>-mac-x64.dmg` |
| Windows (installer) | `Emberline-<version>-windows-setup.exe` |
| Windows (no install, one file) | `Emberline-<version>-windows-portable.exe` |

**The first time you open it**, your computer may warn you, because the app isn't signed with a paid Apple/Microsoft developer certificate:

- **macOS**: open the `.dmg` and drag Emberline to Applications. Open it once; if macOS says it can't check the app, go to **System Settings → Privacy & Security**, scroll down and click **Open Anyway**.
- **Windows**: if you see “Windows protected your PC”, click **More info → Run anyway**.

You only need to do this once. To update, install the new version over the old one; your settings are kept.

## Privacy and safety

- Everything runs on your computer. There are no accounts, no tracking and no analytics.
- The app's internal server only listens on `127.0.0.1` and only answers its own window (each launch uses a secret token), so other devices and web pages can't reach it.
- It only **reads** your design folder; it never changes, moves or deletes your files.
- The only network connections are to your laser, and to GitHub when you choose **Check for Updates** (or turn on the automatic check in the Help menu).
- The full source is in this repository. The only third-party code shipped is Mozilla's [pdf.js](https://github.com/mozilla/pdf.js) (Apache 2.0) for reading PDF/AI files, plus the open-licensed fonts in `public/fonts`. The desktop shell is [Electron](https://www.electronjs.org/).

Lasers are dangerous. Never leave a running laser unattended, use the lid and ventilation, and don't look into the beam.

## Development

You need [Node.js](https://nodejs.org) 20 or newer.

```sh
npm install        # installs Electron and electron-builder (build tools only)
npm start          # run the desktop app
npm run web        # or run it in your browser at http://127.0.0.1:8765
npm run sim        # a pretend laser on 127.0.0.1:2323 for testing without hardware
npm test           # unit and integration tests (no install needed)
npm run dist:mac   # build the macOS app into dist/
npm run dist:win   # build the Windows app into dist/
```

Layout:

```
electron/main.js    desktop window, menus, update check
server/             local server (HTTP + live events) and the GRBL connection (Wi-Fi/USB)
public/             the app UI (plain JavaScript modules, no build step)
tools/grbl-sim.js   simulated GRBL laser
test/               node:test suites
```

The app itself has no runtime npm dependencies; `npm install` only fetches the Electron build tools.

### Releasing

1. Update `version` in `package.json` and add an entry to `CHANGELOG.md`.
2. Commit, then tag and push: `git tag v0.7.0 && git push origin main --tags`.
3. GitHub Actions builds the macOS and Windows apps, runs the tests, and attaches the files to a **draft release**. Check it, then press **Publish**.

Signing is optional. To sign and notarize, add these repository secrets: `MAC_CERT_P12_BASE64`, `MAC_CERT_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` (macOS) and `WIN_CERT_P12_BASE64`, `WIN_CERT_PASSWORD` (Windows).

## Licence

[MIT](LICENSE). Emberline isn't affiliated with or endorsed by AlgoLaser.
