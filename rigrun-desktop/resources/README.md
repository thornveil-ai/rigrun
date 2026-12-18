# RigRun Installer Branding Assets

This directory contains branding assets used by electron-builder for the
desktop application installers.

## Required Assets

| File | Dimensions | Format | Purpose |
|------|-----------|--------|---------|
| `icon.ico` | 256x256 (multi-resolution) | ICO | Windows application icon & installer icon |
| `icon.png` | 256x256 | PNG | Windows fallback icon |
| `icon-512.png` | 512x512 | PNG | Linux application icon (high-res) |
| `installer/installer-header.bmp` | 150x57 | BMP | NSIS installer header banner |
| `installer/installer-sidebar.bmp` | 164x314 | BMP | NSIS installer welcome/finish page sidebar |

### macOS

The macOS `.icns` icon is expected at `public/icons/icon.icns` (referenced in
`electron-builder.yml` under `mac.icon`). Generate it from the 512x512 PNG
using:

```bash
# macOS only
mkdir icon.iconset
sips -z 16 16   icon-512.png --out icon.iconset/icon_16x16.png
sips -z 32 32   icon-512.png --out icon.iconset/icon_16x16@2x.png
sips -z 32 32   icon-512.png --out icon.iconset/icon_32x32.png
sips -z 64 64   icon-512.png --out icon.iconset/icon_32x32@2x.png
sips -z 128 128 icon-512.png --out icon.iconset/icon_128x128.png
sips -z 256 256 icon-512.png --out icon.iconset/icon_128x128@2x.png
sips -z 256 256 icon-512.png --out icon.iconset/icon_256x256.png
sips -z 512 512 icon-512.png --out icon.iconset/icon_256x256@2x.png
sips -z 512 512 icon-512.png --out icon.iconset/icon_512x512.png
cp icon-512.png icon.iconset/icon_512x512@2x.png
iconutil -c icns icon.iconset -o public/icons/icon.icns
```

### Linux

Linux uses the PNG icons from `public/icons/`. electron-builder
automatically selects the appropriate size. The `icon-512.png` in this
directory serves as the source for all Linux icon sizes.

## electron-builder References

These paths are configured in `electron-builder.yml`:

```yaml
win:
  icon: resources/icon.ico

nsis:
  installerIcon: resources/icon.ico
  uninstallerIcon: resources/icon.ico
  installerHeader: resources/installer/installer-header.bmp
  installerSidebar: resources/installer/installer-sidebar.bmp
  include: resources/installer/installer.nsh

mac:
  icon: public/icons/icon.icns

linux:
  icon: public/icons
```

## Regenerating Assets

Use the asset generation script:

```bash
node scripts/generate-installer-assets.mjs
```

This creates the BMP installer assets from the source PNG icon.

## Current Status

All required Windows and NSIS installer assets are present and correctly
referenced in the electron-builder configuration:

- `icon.ico` (370 KB, multi-resolution) -- present
- `icon.png` (22 KB, 256x256) -- present
- `icon-512.png` (71 KB, 512x512) -- present
- `installer/installer-header.bmp` (26 KB, 150x57) -- present
- `installer/installer-sidebar.bmp` (155 KB, 164x314) -- present
- `installer/installer.nsh` (custom NSIS branding script) -- present

**Missing:** `public/icons/icon.icns` for macOS builds. Generate it from
`icon-512.png` using the commands above before running `npm run dist:mac`.
