import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { buildEnv, DEFAULT_HOME } from './macos-control.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const CONTROL_SCRIPT = join(SCRIPT_DIR, 'macos-control.mjs');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function roundedBoxSdf(px, py, cx, cy, hx, hy, radius) {
  const dx = Math.abs(px - cx) - (hx - radius);
  const dy = Math.abs(py - cy) - (hy - radius);
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - radius;
}

function distToSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const lenSq = vx * vx + vy * vy;
  const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / lenSq));
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

function distToLowerSemicircle(px, py, cx, cy, radius) {
  if (py >= cy) return Math.abs(Math.hypot(px - cx, py - cy) - radius);
  return Math.min(Math.hypot(px - (cx - radius), py - cy), Math.hypot(px - (cx + radius), py - cy));
}

/** Generate a 1024x1024 RGBA PNG matching the Jarvis hexagon-and-J mark. */
export function renderAppIconPng(size = 1024) {
  const stride = 1 + size * 4;
  const raw = Buffer.alloc(size * stride);
  const scale = size / 1024;
  const half = size / 2;
  const boxHalf = 412 * scale;
  const corner = 184 * scale;

  const s = 22.5 * scale;
  const off = half - 12 * s;
  const pt = (x, y) => [off + x * s, off + y * s];
  const hex = [
    pt(12, 3), pt(4, 7.5), pt(4, 16.5), pt(12, 21), pt(20, 16.5), pt(20, 7.5),
  ];
  const [jTopX, jTopY] = pt(14.5, 8);
  const [jMidX, jMidY] = pt(14.5, 14);
  const [arcCx, arcCy] = pt(12, 14);
  const arcR = 2.5 * s;
  const strokeHalf = 19.5 * scale;
  const aa = 1.6 * scale;

  for (let y = 0; y < size; y++) {
    const row = y * stride;
    raw[row] = 0;
    const py = y + 0.5;
    for (let x = 0; x < size; x++) {
      const px = x + 0.5;
      const boxDist = roundedBoxSdf(px, py, half, half, boxHalf, boxHalf, corner);
      const outerAlpha = 1 - smoothstep(-aa, aa, boxDist);
      if (outerAlpha <= 0) continue;

      const grad = Math.max(0, Math.min(1, (px + py) / (2 * size)));
      let r = 16 + grad * 18;
      let g = 24 + grad * 26;
      let b = 56 + grad * 52;

      const rim = Math.exp(-Math.pow((boxDist + 4 * scale) / (3.2 * scale), 2));
      r += rim * 38;
      g += rim * 54;
      b += rim * 96;

      let d = distToSegment(px, py, jTopX, jTopY, jMidX, jMidY);
      d = Math.min(d, distToLowerSemicircle(px, py, arcCx, arcCy, arcR));
      for (let i = 0; i < hex.length; i++) {
        const a = hex[i];
        const next = hex[(i + 1) % hex.length];
        d = Math.min(d, distToSegment(px, py, a[0], a[1], next[0], next[1]));
      }

      const glow = Math.max(0, 1 - d / (strokeHalf * 3.2)) * 0.25;
      r = r * (1 - glow) + 120 * glow;
      g = g * (1 - glow) + 165 * glow;
      b = b * (1 - glow) + 255 * glow;

      const strokeAlpha = 1 - smoothstep(strokeHalf - aa, strokeHalf + aa, d);
      r = r * (1 - strokeAlpha) + 246 * strokeAlpha;
      g = g * (1 - strokeAlpha) + 250 * strokeAlpha;
      b = b * (1 - strokeAlpha) + 255 * strokeAlpha;

      const idx = row + 1 + x * 4;
      raw[idx] = Math.round(Math.min(255, r));
      raw[idx + 1] = Math.round(Math.min(255, g));
      raw[idx + 2] = Math.round(Math.min(255, b));
      raw[idx + 3] = Math.round(255 * outerAlpha);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const compressed = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function buildIcns(icnsPath) {
  const workDir = mkdtempSync(join(tmpdir(), 'superjarvis-icon-'));
  try {
    const iconsetDir = join(workDir, 'AppIcon.iconset');
    mkdirSync(iconsetDir, { recursive: true });
    const masterPng = join(workDir, 'master.png');
    writeFileSync(masterPng, renderAppIconPng(1024));
    const specs = [
      ['icon_16x16.png', 16],
      ['icon_16x16@2x.png', 32],
      ['icon_32x32.png', 32],
      ['icon_32x32@2x.png', 64],
      ['icon_128x128.png', 128],
      ['icon_128x128@2x.png', 256],
      ['icon_256x256.png', 256],
      ['icon_256x256@2x.png', 512],
      ['icon_512x512.png', 512],
    ];
    for (const [name, px] of specs) {
      execFileSync('sips', ['-z', String(px), String(px), masterPng, '--out', join(iconsetDir, name)], {
        stdio: 'ignore',
      });
    }
    copyFileSync(masterPng, join(iconsetDir, 'icon_512x512@2x.png'));
    const tempIcns = `${icnsPath}.${randomUUID()}.icns`;
    execFileSync('iconutil', ['-c', 'icns', iconsetDir, '-o', tempIcns], { stdio: 'ignore' });
    renameSync(tempIcns, icnsPath);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function writeAtomic(targetPath, content, mode) {
  const temp = `${targetPath}.${randomUUID()}.tmp`;
  writeFileSync(temp, content, 'utf8');
  if (mode !== undefined) chmodSync(temp, mode);
  renameSync(temp, targetPath);
}

function renderInfoPlist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>SuperJarvis</string>
  <key>CFBundleExecutable</key>
  <string>SuperJarvis</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.superjarvis.launcher</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>SuperJarvis</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
`;
}

export function installMacosEntry({
  appDir = join(homedir(), 'Applications'),
  binDir = join(homedir(), '.local/bin'),
  homePath = DEFAULT_HOME,
  nodeExec = process.execPath,
} = {}) {
  if (process.platform !== 'darwin') {
    throw new Error('macOS entry installer requires macOS (darwin).');
  }
  const resolvedAppDir = resolve(appDir);
  const resolvedBinDir = resolve(binDir);
  const resolvedHome = resolve(homePath);
  const appPath = join(resolvedAppDir, 'SuperJarvis.app');
  const contentsDir = join(appPath, 'Contents');
  const macosDir = join(contentsDir, 'MacOS');
  const resourcesDir = join(contentsDir, 'Resources');

  mkdirSync(macosDir, { recursive: true });
  mkdirSync(resourcesDir, { recursive: true });
  mkdirSync(resolvedBinDir, { recursive: true });

  const envPath = buildEnv({}, process.env, nodeExec).PATH;
  const appExecutable = join(macosDir, 'SuperJarvis');
  const appScript = `#!/usr/bin/env bash
set -euo pipefail
export PATH=${shellQuote(envPath)}
exec ${shellQuote(nodeExec)} ${shellQuote(CONTROL_SCRIPT)} open --gui --home ${shellQuote(resolvedHome)} "$@"
`;
  const plistPath = join(contentsDir, 'Info.plist');
  const icnsPath = join(resourcesDir, 'AppIcon.icns');
  const cliPath = join(resolvedBinDir, 'superjarvis');
  const cliScript = `#!/usr/bin/env bash
set -euo pipefail
export PATH=${shellQuote(envPath)}
export SUPERJARVIS_HOME="\${SUPERJARVIS_HOME:-${resolvedHome.replaceAll('"', '\\"')}}"
exec ${shellQuote(nodeExec)} ${shellQuote(CONTROL_SCRIPT)} "$@"
`;

  buildIcns(icnsPath);
  writeAtomic(plistPath, renderInfoPlist(), 0o644);
  writeAtomic(appExecutable, appScript, 0o755);
  writeAtomic(cliPath, cliScript, 0o755);

  const now = new Date();
  utimesSync(appPath, now, now);

  return { appPath, plistPath, icnsPath, appExecutable, cliPath, homePath: resolvedHome };
}

function parseInstallArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--app-dir') options.appDir = argv[++i];
    else if (arg === '--bin-dir') options.binDir = argv[++i];
    else if (arg === '--home') options.homePath = argv[++i];
    else if (arg === '-h' || arg === '--help') {
      console.log('Usage: node jarvis/dsh/install-macos-app.mjs [--app-dir <dir>] [--bin-dir <dir>] [--home <path>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const installed = installMacosEntry(parseInstallArgs(process.argv.slice(2)));
  console.log(JSON.stringify(installed, null, 2));
}
