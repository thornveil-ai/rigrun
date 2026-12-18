// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Generates branded installer assets from the RigRun mobile icon.
// Recolors from gold/amber to steel teal, creates .ico, sidebar BMP, header BMP.
//
// Usage: node scripts/generate-installer-assets.mjs

import sharp from 'sharp';
import pngToIco from 'png-to-ico';
import { writeFileSync, mkdirSync } from 'fs';
import { Buffer } from 'buffer';
import path from 'path';
import { fileURLToPath } from 'url';

// ---------------------------------------------------------------------------
// Manual 24-bit BMP writer (NSIS requires uncompressed 24-bit BMP)
// ---------------------------------------------------------------------------
function writeBmp24(rgbaBuffer, width, height) {
  // BMP rows are bottom-up and padded to 4-byte boundary
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelDataSize = rowStride * height;
  const headerSize = 14; // BITMAPFILEHEADER
  const infoSize = 40;   // BITMAPINFOHEADER
  const fileSize = headerSize + infoSize + pixelDataSize;

  const buf = Buffer.alloc(fileSize);

  // BITMAPFILEHEADER
  buf.write('BM', 0);                           // bfType
  buf.writeUInt32LE(fileSize, 2);                // bfSize
  buf.writeUInt16LE(0, 6);                       // bfReserved1
  buf.writeUInt16LE(0, 8);                       // bfReserved2
  buf.writeUInt32LE(headerSize + infoSize, 10);  // bfOffBits

  // BITMAPINFOHEADER
  buf.writeUInt32LE(infoSize, 14);               // biSize
  buf.writeInt32LE(width, 18);                   // biWidth
  buf.writeInt32LE(height, 22);                  // biHeight (positive = bottom-up)
  buf.writeUInt16LE(1, 26);                      // biPlanes
  buf.writeUInt16LE(24, 28);                     // biBitCount
  buf.writeUInt32LE(0, 30);                      // biCompression (BI_RGB)
  buf.writeUInt32LE(pixelDataSize, 34);          // biSizeImage
  buf.writeInt32LE(2835, 38);                    // biXPelsPerMeter (~72 DPI)
  buf.writeInt32LE(2835, 42);                    // biYPelsPerMeter
  buf.writeUInt32LE(0, 46);                      // biClrUsed
  buf.writeUInt32LE(0, 50);                      // biClrImportant

  // Pixel data (bottom-up, BGR order)
  const dataOffset = headerSize + infoSize;
  for (let y = 0; y < height; y++) {
    const srcRow = (height - 1 - y); // BMP is bottom-up
    for (let x = 0; x < width; x++) {
      const srcIdx = (srcRow * width + x) * 4; // RGBA
      const dstIdx = dataOffset + y * rowStride + x * 3;
      buf[dstIdx] = rgbaBuffer[srcIdx + 2];     // B
      buf[dstIdx + 1] = rgbaBuffer[srcIdx + 1]; // G
      buf[dstIdx + 2] = rgbaBuffer[srcIdx];     // R
    }
  }

  return buf;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
// Source artwork for the installer graphics. This used to reach sideways into
// rigrun_mobile/android/.../mipmap-xxxhdpi/ic_launcher.png. The mobile tree was
// split into its own repository (FINISH.md P5-9), so that path no longer exists
// here and the file is now vendored into this repository's own resources/.
// Byte-identical copy of the icon this script has always consumed.
const SOURCE_ICON = path.join(ROOT, 'resources', 'installer-source-icon.png');
const RESOURCES = path.join(ROOT, 'resources');
// [[P3-111]] -- the tray icon lives under public/, NOT resources/.
// electron-builder.yml's `files:` list ships `public/**/*` into app.asar and
// does not ship `resources/**` at all (those are build inputs plus the
// extraResources copy of resources/backend/). tray.ts resolves its icon from
// `app.getAppPath()`, which IS the asar root in a packaged build, so an icon
// written to resources/ would be there in dev and gone in the installer --
// the worst of the two failures, because it would test clean.
const PUBLIC_ICONS = path.join(ROOT, 'public', 'icons');
const INSTALLER_DIR = path.join(RESOURCES, 'installer');

// Steel teal color palette
const STEEL_TEAL = { r: 95, g: 138, b: 139 };    // #5F8A8B
const DARK_BG = { r: 18, g: 18, b: 30 };          // #12121E
const SIDEBAR_BG = { r: 15, g: 23, b: 36 };       // #0F1724
const TEXT_COLOR = { r: 220, g: 230, b: 235 };     // #DCE6EB

mkdirSync(INSTALLER_DIR, { recursive: true });
mkdirSync(PUBLIC_ICONS, { recursive: true });

// ---------------------------------------------------------------------------
// 1. Recolor icon from gold to steel teal
// ---------------------------------------------------------------------------
async function recolorIcon(inputPath) {
  // Read the source icon
  const img = sharp(inputPath);
  const { width, height, channels } = await img.metadata();

  // Get raw pixel data
  const raw = await img.ensureAlpha().raw().toBuffer();

  // Recolor: shift gold/amber/yellow hues to steel teal
  // Gold pixels have high R, medium-high G, low B
  // Steel teal has balanced medium R, higher G, higher B
  const out = Buffer.alloc(raw.length);

  for (let i = 0; i < raw.length; i += 4) {
    const r = raw[i];
    const g = raw[i + 1];
    const b = raw[i + 2];
    const a = raw[i + 3];

    // Convert to HSL to detect and shift gold hues
    const [h, s, l] = rgbToHsl(r, g, b);

    // Gold/amber hues are roughly 20-60 degrees
    // Steel teal is roughly 175-185 degrees
    if (s > 0.15 && a > 50) {
      // Shift hue from gold range to steel teal
      let newH = h;
      if (h >= 10 && h <= 70) {
        // Gold -> steel teal (shift by ~140 degrees)
        newH = 180;
      } else if (h > 70 && h <= 120) {
        // Yellow-green -> teal
        newH = 175;
      } else if (h >= 0 && h < 10) {
        // Red-orange -> slightly warmer teal
        newH = 185;
      }

      // Desaturate slightly for that "steel" feel
      const newS = Math.min(s * 0.65, 0.55);
      // Keep lightness but slightly adjust
      const newL = l * 0.95;

      const [nr, ng, nb] = hslToRgb(newH, newS, newL);
      out[i] = nr;
      out[i + 1] = ng;
      out[i + 2] = nb;
      out[i + 3] = a;
    } else {
      // Keep grays, blacks, whites unchanged
      out[i] = r;
      out[i + 1] = g;
      out[i + 2] = b;
      out[i + 3] = a;
    }
  }

  return sharp(out, { raw: { width, height, channels: 4 } });
}

// ---------------------------------------------------------------------------
// 2. Generate multi-size PNGs and .ico
// ---------------------------------------------------------------------------
async function generateIco(tealIcon) {
  const sizes = [16, 32, 48, 64, 128, 256];
  const pngBuffers = [];

  for (const size of sizes) {
    const buf = await tealIcon
      .clone()
      .resize(size, size, { kernel: 'lanczos3' })
      .png()
      .toBuffer();
    pngBuffers.push(buf);
  }

  // Save 256px PNG for Electron
  const png256 = await tealIcon.clone().resize(256, 256, { kernel: 'lanczos3' }).png().toBuffer();
  writeFileSync(path.join(RESOURCES, 'icon.png'), png256);
  console.log('  Created resources/icon.png (256x256)');

  // Also save a 512px and 1024px for high-DPI
  const png512 = await tealIcon.clone().resize(512, 512, { kernel: 'lanczos3' }).png().toBuffer();
  writeFileSync(path.join(RESOURCES, 'icon-512.png'), png512);

  // Generate .ico from PNG buffers
  const icoBuffer = await pngToIco(pngBuffers);
  writeFileSync(path.join(RESOURCES, 'icon.ico'), icoBuffer);
  console.log('  Created resources/icon.ico (16-256px)');
}

// ---------------------------------------------------------------------------
// 2b. Tray icons -- FINISH.md [[P3-111]](1)
//
// `createTray` asked for public/icons/tray-icon.png, fell back to
// public/favicon.svg, and then to `nativeImage.createEmpty()`. There was no
// public/icons directory, and `nativeImage.createFromPath` DOES NOT DECODE SVG
// -- so both named paths produced an empty image on every platform and every
// build this product has ever made, and the third branch turned that into a
// tray entry with no icon rather than an error. An asset gap wearing a
// fallback chain.
//
// Generated here, from the same recoloured source as every other brand asset,
// so the tray cannot drift from the installer and the icon is reproducible
// rather than a binary someone once dropped in.
//
// 32 and 64: Windows asks for 16 and scales, macOS wants a @2x template, and
// Linux tray implementations vary. 32 + 64 covers all three without shipping a
// 256px image for a 16px slot.
// ---------------------------------------------------------------------------
async function generateTrayIcons(tealIcon) {
  for (const [size, name] of [[32, 'tray-icon.png'], [64, 'tray-icon@2x.png']]) {
    const buf = await tealIcon.clone().resize(size, size, { kernel: 'lanczos3' }).png().toBuffer();
    writeFileSync(path.join(PUBLIC_ICONS, name), buf);
    console.log(`  Created public/icons/${name} (${size}x${size})`);
  }
}

// ---------------------------------------------------------------------------
// 3. Generate installer sidebar BMP (164x314)
// ---------------------------------------------------------------------------
async function generateSidebar(tealIcon) {
  const W = 164;
  const H = 314;

  // Create dark background with gradient
  const bg = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = (y * W + x) * 4;
      // Vertical gradient: darker at top, slightly lighter at bottom
      const gradientFactor = y / H;
      // Add subtle teal accent at the bottom
      const tealBlend = Math.max(0, (gradientFactor - 0.7) / 0.3);

      bg[idx] = Math.round(SIDEBAR_BG.r + tealBlend * (STEEL_TEAL.r - SIDEBAR_BG.r) * 0.15);
      bg[idx + 1] = Math.round(SIDEBAR_BG.g + tealBlend * (STEEL_TEAL.g - SIDEBAR_BG.g) * 0.15);
      bg[idx + 2] = Math.round(SIDEBAR_BG.b + tealBlend * (STEEL_TEAL.b - SIDEBAR_BG.b) * 0.15);
      bg[idx + 3] = 255;
    }
  }

  // Draw a thin teal accent line on the right edge
  for (let y = 0; y < H; y++) {
    for (let thickness = 0; thickness < 2; thickness++) {
      const x = W - 1 - thickness;
      const idx = (y * W + x) * 4;
      const fade = Math.sin((y / H) * Math.PI) * 0.7 + 0.3;
      bg[idx] = Math.round(STEEL_TEAL.r * fade);
      bg[idx + 1] = Math.round(STEEL_TEAL.g * fade);
      bg[idx + 2] = Math.round(STEEL_TEAL.b * fade);
      bg[idx + 3] = 255;
    }
  }

  const bgImage = sharp(bg, { raw: { width: W, height: H, channels: 4 } });

  // Resize icon to fit nicely in sidebar (about 80px)
  const iconSize = 80;
  const iconBuf = await tealIcon.clone().resize(iconSize, iconSize, { kernel: 'lanczos3' }).png().toBuffer();

  // Composite icon onto background (centered horizontally, upper third)
  const iconX = Math.round((W - iconSize) / 2);
  const iconY = 60;

  const compositedRaw = await bgImage
    .composite([{ input: iconBuf, left: iconX, top: iconY }])
    .ensureAlpha()
    .raw()
    .toBuffer();

  const sidebarBmp = writeBmp24(compositedRaw, W, H);
  writeFileSync(path.join(INSTALLER_DIR, 'installer-sidebar.bmp'), sidebarBmp);
  console.log('  Created resources/installer/installer-sidebar.bmp (164x314)');
}

// ---------------------------------------------------------------------------
// 4. Generate installer header BMP (150x57)
// ---------------------------------------------------------------------------
async function generateHeader(tealIcon) {
  const W = 150;
  const H = 57;

  // Dark background
  const bg = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = (y * W + x) * 4;
      bg[idx] = DARK_BG.r;
      bg[idx + 1] = DARK_BG.g;
      bg[idx + 2] = DARK_BG.b;
      bg[idx + 3] = 255;
    }
  }

  // Draw bottom accent line
  for (let x = 0; x < W; x++) {
    const idx = ((H - 1) * W + x) * 4;
    const fade = x / W;
    bg[idx] = Math.round(STEEL_TEAL.r * fade);
    bg[idx + 1] = Math.round(STEEL_TEAL.g * fade);
    bg[idx + 2] = Math.round(STEEL_TEAL.b * fade);
    bg[idx + 3] = 255;
  }

  const bgImage = sharp(bg, { raw: { width: W, height: H, channels: 4 } });

  // Small icon in header
  const iconSize = 40;
  const iconBuf = await tealIcon.clone().resize(iconSize, iconSize, { kernel: 'lanczos3' }).png().toBuffer();

  const compositedRaw = await bgImage
    .composite([{ input: iconBuf, left: W - iconSize - 8, top: Math.round((H - iconSize) / 2) }])
    .ensureAlpha()
    .raw()
    .toBuffer();

  const headerBmp = writeBmp24(compositedRaw, W, H);
  writeFileSync(path.join(INSTALLER_DIR, 'installer-header.bmp'), headerBmp);
  console.log('  Created resources/installer/installer-header.bmp (150x57)');
}

// ---------------------------------------------------------------------------
// HSL helpers
// ---------------------------------------------------------------------------
function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, s = 0;
  const l = (max + min) / 2;

  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
  }
  return [h, s, l];
}

function hslToRgb(h, s, l) {
  h /= 360;
  let r, g, b;
  if (s === 0) {
    r = g = b = l;
  } else {
    const hue2rgb = (p, q, t) => {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1/6) return p + (q - p) * 6 * t;
      if (t < 1/2) return q;
      if (t < 2/3) return p + (q - p) * (2/3 - t) * 6;
      return p;
    };
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = hue2rgb(p, q, h + 1/3);
    g = hue2rgb(p, q, h);
    b = hue2rgb(p, q, h - 1/3);
  }
  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  console.log('Generating RigRun installer assets...');
  console.log(`Source: ${SOURCE_ICON}`);

  const tealIcon = await recolorIcon(SOURCE_ICON);
  console.log('  Recolored icon to steel teal');

  await generateIco(tealIcon);
  await generateTrayIcons(tealIcon);
  await generateSidebar(tealIcon);
  await generateHeader(tealIcon);

  console.log('\nDone! All assets generated in resources/');
}

main().catch((err) => {
  console.error('Failed:', err);
  process.exit(1);
});
