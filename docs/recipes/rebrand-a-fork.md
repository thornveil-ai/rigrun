# Recipe: Rebrand a Fork

Per [TRADEMARKS.md](../../TRADEMARKS.md), any modified build you distribute or host for others uses its own name, app ID, and icons while keeping the `AGPL-3.0-or-later` license (`LICENSE` and `rigrun-desktop/LICENSE`) intact. Below is every file to update (using `LocalDesk` / `example/localdesk` as the example).

## 1. Desktop name, app ID, and Windows uninstaller paths

1. **`rigrun-desktop/package.json`:** change `"name": "rigrun-desktop"` to `"name": "localdesk-desktop"`.
2. **`rigrun-desktop/electron-builder.yml`:** update:
   - `appId: dev.localdesk.desktop`
   - `productName: LocalDesk` and `extraMetadata.productName: LocalDesk`
   - `nsis.shortcutName: LocalDesk`
   - `win.artifactName`, `mac.artifactName`, and `linux.artifactName` (`LocalDesk-${version}-...`)
3. **`rigrun-desktop/resources/installer/installer.nsh`:** keep the NSIS uninstaller paths in lockstep with `package.json` and `electron-builder.yml` (enforced by `rigrun-desktop/scripts/__tests__/p3-2645-the-removal-list-is-derived.test.ts` and `p0-2640-the-uninstaller-does-not-arm-the-next-install.test.ts`):
   - `RMDir /r "$LOCALAPPDATA\localdesk-desktop-updater"`
   - `RMDir /r "$APPDATA\LocalDesk"` and `RMDir /r "$APPDATA\localdesk-desktop"`
   - Update the prompt text and `RMDir /r "$PROFILE\.localdesk"` (Plus the matching literals in `p0-2640` and `p3-2645`).
4. **Visible UI strings:** update brand mentions in `rigrun-desktop/apps/desktop/src/locales/en/*.json` (and `locales/ar/*.json` so `npm run i18n:gate` stays in sync) and the system prompt identity in `go-server/internal/server/server.go`.

## 2. Icons

Replace all three icon assets:
- `rigrun-desktop/resources/icon.ico` (Windows app & NSIS installer/uninstaller icon, multi-size `.ico`)
- `rigrun-desktop/resources/icon-512.png` (macOS & Linux 512×512 PNG source)
- `rigrun-desktop/public/favicon.svg` (renderer window favicon)
- Optional NSIS wizard bitmaps: `rigrun-desktop/resources/installer/installer-header.bmp` and `installer-sidebar.bmp` (`rigrun-desktop/scripts/generate-installer-assets.mjs`).

## 3. Updater feed and public repository address

1. **`rigrun-desktop/electron-builder.yml`:** set `publish.owner` (`example`) and `publish.repo` (`localdesk`).
2. **`rigrun-desktop/apps/desktop/src/lib/public-repo.ts`:** set `RIGRUN_PUBLIC_REPO = 'example/localdesk'` (drives Settings > About).
3. **`go-server/internal/updater/updater.go`:** set `DefaultGitHubOwner = "example"` and `DefaultGitHubRepo = "localdesk"` for the CLI binary's update check.

## 4. Go module path

1. Edit line 1 of `go-server/go.mod`: `module github.com/example/localdesk`.
2. Rewrite internal imports across `go-server/**/*.go` from `github.com/thornveil-ai/rigrun/` to `github.com/example/localdesk/`.

## 5. Data folder (`~/.localdesk`)

Update both resolvers so the Electron shell and Go server agree on where `local-credential.json`, `chat/`, and `config.toml` live:
1. `go-server/internal/envutil/datadir.go` (default `.rigrun` -> `.localdesk`)
2. `go-server/internal/config/config.go` (`DefaultDataDir`, `.rigrun` -> `.localdesk`)
3. `rigrun-desktop/electron/main/data-dir.ts` (`defaultDataDir`, `'.rigrun'` -> `'.localdesk'`)
4. `go-server/internal/security/audit/event.go` (`DefaultAuditPath`, `.rigrun` -> `.localdesk`)

## 6. Verify

```bash
go -C go-server build ./...
cd rigrun-desktop && npx tsc --noEmit
npx vitest run --project unit scripts/__tests__/p0-2640-the-uninstaller-does-not-arm-the-next-install.test.ts scripts/__tests__/p3-2645-the-removal-list-is-derived.test.ts
node ../.github/scripts/check-licence.mjs
```
