# Security policy

NodeDeck handles accounts, sessions, an encrypted credential vault and
server-side probing of your home network, so security reports are taken
seriously even though this is a hobbyist-maintained project.

## Supported versions

Only the latest release (and current `main`) receives security fixes. If you
run a pinned GHCR tag, upgrade to the newest `v*` release before reporting —
the issue may already be fixed.

## Reporting a vulnerability

Please report privately, not in a public issue:

1. Preferred: GitHub private vulnerability reporting — open the repository's
   **Security** tab and choose **Report a vulnerability**.
2. If that is unavailable, contact the maintainer through the profile at
   <https://github.com/mwbreur> and ask for a private channel, without
   including exploit details in the first message.

Include, as far as you can:

- NodeDeck version (image tag or commit) and deployment mode
  (GHCR image, Compose from source, static mode, kiosk mode).
- The affected area (auth/sessions, vault, probing/SSRF surface, backups,
  API authorization, container posture, …).
- Steps to reproduce, impact, and any suggested fix.
- Redacted logs only — never send real credentials, session tokens, vault
  contents or database files.

## What to expect

This is a spare-time project: acknowledgement and fixes are best-effort, with
no guaranteed timeline. Please give the maintainer a reasonable chance to
ship a fix before disclosing publicly. Reports that only affect an
already-compromised host, a deliberately exposed unauthenticated instance, or
the legacy static demo's browser-local storage are generally out of scope,
but when in doubt, report it and let the maintainer decide.
