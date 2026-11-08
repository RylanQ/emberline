# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [semantic versioning](https://semver.org/).

## [0.7.0] - 2026-11-08

### Changed
- Renamed from Pixi Studio to **Emberline**. Settings are copied over automatically the first time it starts.
- Now a desktop app for macOS (Apple silicon and Intel) and Windows (installer and portable), built with Electron. A browser version is still available for development (`npm run web`).
- Rotary Horizontal mode now mirrors by default, which matches the AlgoLaser ARR.

### Fixed
- Stopping a frame (especially *Keep tracing*) or a rotary job no longer moves the start point. Stop now lets the head come to rest before clearing the job, so the laser never loses its position, and the head drives back to where it started.
- Esc stops the machine whenever it's moving or the laser dot is on, not only during a job.
- Starting a job while the head is still moving or stopping is refused instead of mixing commands.
- A laser that restarts mid-job now ends the job instead of leaving it stuck.
- Disconnecting or quitting while the laser is working stops it first.
- Design files reached through a shortcut/symlink outside the design folder can no longer be opened.

### Security
- The app's local server now requires a per-launch secret token in the desktop app, sends a strict Content Security Policy, and blocks all outside web requests from the window.

## [0.6.0] - 2026-10

### Added
- AlgoLaser ARR rotary support (Horizontal and Vertical), auto-detected from the laser.
- Laser dot framing and aiming.
- Rotary calibration checks.

## [0.5.0] and earlier

- Library, colour layers, materials, calibration grids, text, editing tools, quality/darkness sliders, learning time estimates.
