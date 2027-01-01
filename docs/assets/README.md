# README / social-preview imagery

Target files (not yet captured — see issue #119):

- `dashboard.png` — the real Docker dashboard (service cards + topology),
  default theme, ~1600×1000. Shown at the top of the root README once added.
- Social preview: a 1280×640 crop of the same shot, uploaded in
  Settings → General → Social preview (GitHub does not read it from the repo).

Capture rules:

- Run the actual Docker image, never the legacy static demo, and never
  generated/mock imagery.
- Seed fictional demo services only (e.g. "Demo NAS", "Demo Router" pointing
  at local stub HTTP servers so cards show a live status). No real hostnames,
  IPs, tokens or homelab details; label the caption as demo data.
- Suggested README snippet once `dashboard.png` exists, directly under the
  intro paragraph:

  ```markdown
  ![NodeDeck dashboard — live service cards and network topology (demo data)](docs/assets/dashboard.png)
  ```
