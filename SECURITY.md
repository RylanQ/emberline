# Security

## Reporting a problem

Please report security issues privately using GitHub's **Report a vulnerability** button on the repository's Security tab, rather than opening a public issue. You'll get a reply as soon as possible.

## How Emberline is designed

- The desktop app starts a small HTTP server bound to `127.0.0.1` on a random port. Every request must carry a random token created at launch, which only the app's own window sends, and requests with a foreign `Host` or `Origin` header are refused (protection against DNS rebinding and cross-site requests).
- The window runs with Electron's `contextIsolation` and `sandbox` enabled and Node integration disabled. It can't navigate away from the app, open new windows or load any outside web content; links open in your browser, `https:` only.
- Pages are served with a strict Content Security Policy (`script-src 'self'`). Design files are served with a sandboxing policy so they are only ever treated as data.
- Files in your design folder are read only. Paths are resolved (including symlinks) and refused if they lead outside the folder.
- The laser is capped in software at 3% power for the aiming dot, which also switches itself off after 2 minutes.
