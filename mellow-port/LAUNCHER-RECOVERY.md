# OptikLink launcher recovery

For the crash `fatal: destination path 'mellow-md' already exists and is not an empty directory`.

1. Stop the server in OptikLink.
2. Upload `container-index.js` into `/home/container/`, replacing the existing
   `/home/container/index.js` (rename the uploaded file to `index.js`).
3. Keep the existing `/home/container/mellow-md/` directory.
4. Leave `BOT_JS_FILE=index.js` and start the server.

The replacement restores missing Mellow base files through a temporary checkout.
It keeps existing configuration, session files, databases, plugins and customized
files. When usable Git history exists, recovery uses the installed revision;
otherwise it fetches Mellow upstream. Recovery requires Git/network access for
upstream and enough disk space for a temporary base checkout and dependencies.

Expect `[RF] Restoring missing Mellow files; existing files will be kept.`,
then `[RF] Mellow base files ready.`, then dependency checks and PM2 startup.
If recovery or dependency installation fails, the launcher reports the failure
and does not try to start PM2. Keep the next full startup log for diagnosis.

The module-type warning and npm audit notice in the reported log did not cause
this clone crash. Do not copy this staging folder's minimal `package.json` over
the actual Mellow package manifest.

Local regression checks (Git/network, package installation and WhatsApp startup
are mocked; config/auth/database preservation uses temporary fixture files):

```sh
node --experimental-vm-modules --test mellow-port/tests/container-index.test.mjs
node --check mellow-port/container-index.js
```
