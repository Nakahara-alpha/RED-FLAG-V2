---
title: Red Flag Bot
emoji: 🚩
colorFrom: red
colorTo: gray
sdk: docker
app_port: 7860
pinned: false
---

RED FLAG V2 WhatsApp bot (Mellow-MD + the RED FLAG pack).

Setup (Space settings):
1. **Volumes** → attach a Storage Bucket at `/data` (read-write). The WhatsApp link and all data live there.
2. **Variables and secrets** → `PAIRING_NUMBER` (full international number, no +), `OWNER_NUMBER`, and your AI keys. Or a `SESSION_ID`.
3. Open this Space's page while linking: the pairing code shows there.

To update: edit `DEPLOY.txt` (any change) and the Space rebuilds with the newest pack.
