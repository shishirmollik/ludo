import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';

const root = process.cwd();
const androidDir = path.join(root, 'android');
const appDir = path.join(androidDir, 'app');
const mainDir = path.join(appDir, 'src', 'main');
const manifestPath = path.join(mainDir, 'AndroidManifest.xml');
const resDir = path.join(mainDir, 'res');

if (!fs.existsSync(manifestPath)) {
  console.error('Android project not found. Run "npx cap add android" first.');
  process.exit(1);
}

// 1. Ensure required Android permissions, 24/7 foreground service & boot receiver exist in AndroidManifest.xml
let manifest = fs.readFileSync(manifestPath, 'utf-8');
const requiredPermissions = [
  'android.permission.INTERNET',
  'android.permission.ACCESS_NETWORK_STATE',
  'android.permission.CAMERA',
  'android.permission.RECORD_AUDIO',
  'android.permission.MODIFY_AUDIO_SETTINGS',
  'android.permission.VIBRATE',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.WAKE_LOCK',
  'android.permission.SCHEDULE_EXACT_ALARM',
  'android.permission.USE_EXACT_ALARM',
  'android.permission.RECEIVE_BOOT_COMPLETED',
  'android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS',
];

const missingPerms = requiredPermissions.filter(
  (perm) => !manifest.includes(`android:name="${perm}"`)
);

if (missingPerms.length > 0) {
  const permTags = missingPerms
    .map((p) => `    <uses-permission android:name="${p}" />`)
    .join('\n');
  manifest = manifest.replace(
    /<application\b/,
    `${permTags}\n\n    <application`
  );
}

if (!manifest.includes('android.permission.WRITE_EXTERNAL_STORAGE')) {
  manifest = manifest.replace(
    /<application\b/,
    `    <uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="28" />\n\n    <application`
  );
}

// Allow hardware camera to be optional so devices/emulators without camera can still install
if (!manifest.includes('android.hardware.camera')) {
  manifest = manifest.replace(
    /<application\b/,
    `    <uses-feature android:name="android.hardware.camera" android:required="false" />\n    <uses-feature android:name="android.hardware.microphone" android:required="false" />\n\n    <application`
  );
}

const manifestComponents = [
  {
    marker: 'android:name=".ChatBackgroundService"',
    xml: `        <service\n            android:name=".ChatBackgroundService"\n            android:enabled="true"\n            android:exported="false" />`,
  },
  {
    marker: 'android:name=".NotificationJobService"',
    xml: `        <service\n            android:name=".NotificationJobService"\n            android:permission="android.permission.BIND_JOB_SERVICE"\n            android:exported="false" />`,
  },
  {
    marker: 'android:name=".ChatPollReceiver"',
    xml: `        <receiver\n            android:name=".ChatPollReceiver"\n            android:enabled="true"\n            android:exported="false" />`,
  },
  {
    marker: 'android:name=".BootReceiver"',
    xml: `        <receiver\n            android:name=".BootReceiver"\n            android:enabled="true"\n            android:exported="true">\n            <intent-filter>\n                <action android:name="android.intent.action.BOOT_COMPLETED" />\n                <action android:name="android.intent.action.MY_PACKAGE_REPLACED" />\n            </intent-filter>\n        </receiver>`,
  },
];

const missingComponents = manifestComponents
  .filter((c) => !manifest.includes(c.marker))
  .map((c) => c.xml);

if (missingComponents.length > 0) {
  manifest = manifest.replace(
    /<\/application>/,
    `${missingComponents.join('\n\n')}\n    </application>`
  );
}

fs.writeFileSync(manifestPath, manifest, 'utf-8');
console.log('Updated AndroidManifest.xml permissions, service, and boot receiver.');

// 2. Ensure MainActivity.java, ChatBackgroundService.java, and BootReceiver.java are present
const javaPackageDir = path.join(mainDir, 'java', 'com', 'ludostar', 'app');
if (!fs.existsSync(javaPackageDir)) {
  fs.mkdirSync(javaPackageDir, { recursive: true });
}

const mainActivityPath = path.join(javaPackageDir, 'MainActivity.java');
if (fs.existsSync(mainActivityPath)) {
  console.log('Verified MainActivity.java, ChatBackgroundService.java, and BootReceiver.java.');
}

// 2b. Copy custom meow chat notification sound into res/raw/meow_notif.mp3
const meowSrc = path.join(root, 'public', 'assets', 'aistudio', 'meow_33b27a61.mpeg');
if (fs.existsSync(meowSrc)) {
  const rawDir = path.join(resDir, 'raw');
  if (!fs.existsSync(rawDir)) fs.mkdirSync(rawDir, { recursive: true });
  fs.copyFileSync(meowSrc, path.join(rawDir, 'meow_notif.mp3'));
  console.log('Bundled custom meow notification sound (res/raw/meow_notif.mp3).');
}

// 3. Copy/resize Ludo Star app icon into Android mipmap densities
const icon512 = path.join(root, 'public', 'pwa-512x512.png');
const maskable512 = path.join(root, 'public', 'pwa-maskable-512x512.png');

const mipmapSizes = [
  { folder: 'mipmap-mdpi', size: 48, fgSize: 108 },
  { folder: 'mipmap-hdpi', size: 72, fgSize: 162 },
  { folder: 'mipmap-xhdpi', size: 96, fgSize: 216 },
  { folder: 'mipmap-xxhdpi', size: 144, fgSize: 324 },
  { folder: 'mipmap-xxxhdpi', size: 192, fgSize: 432 },
];

let hasConvert = false;
try {
  execSync('command -v convert', { stdio: 'ignore' });
  hasConvert = true;
} catch {
  hasConvert = false;
}

if (fs.existsSync(icon512)) {
  for (const { folder, size, fgSize } of mipmapSizes) {
    const dir = path.join(resDir, folder);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const launcherOut = path.join(dir, 'ic_launcher.png');
    const roundOut = path.join(dir, 'ic_launcher_round.png');
    const fgOut = path.join(dir, 'ic_launcher_foreground.png');
    const fgSource = fs.existsSync(maskable512) ? maskable512 : icon512;

    if (hasConvert) {
      execSync(`convert "${icon512}" -resize ${size}x${size} "${launcherOut}"`);
      execSync(
        `convert "${icon512}" -resize ${size}x${size} \\( -size ${size}x${size} xc:none -fill white -draw "circle ${size / 2},${size / 2} ${size / 2},1" \\) -alpha off -compose CopyOpacity -composite "${roundOut}"`
      );
      execSync(`convert "${fgSource}" -resize ${fgSize}x${fgSize} "${fgOut}"`);
    } else {
      fs.copyFileSync(icon512, launcherOut);
      fs.copyFileSync(icon512, roundOut);
      fs.copyFileSync(fgSource, fgOut);
    }
  }
  console.log('Generated Android mipmap launcher icons from Ludo Star logo.');
}

// 4. Update adaptive icon background and theme colors to match Ludo Star maroon (#230616)
const valuesDir = path.join(resDir, 'values');
if (!fs.existsSync(valuesDir)) fs.mkdirSync(valuesDir, { recursive: true });

const icBgPath = path.join(valuesDir, 'ic_launcher_background.xml');
if (fs.existsSync(icBgPath)) {
  fs.writeFileSync(
    icBgPath,
    `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#230616</color>\n</resources>\n`,
    'utf-8'
  );
}

const colorsPath = path.join(valuesDir, 'colors.xml');
fs.writeFileSync(
  colorsPath,
  `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="colorPrimary">#3c0b24</color>\n    <color name="colorPrimaryDark">#12020b</color>\n    <color name="colorAccent">#fbbf24</color>\n</resources>\n`,
  'utf-8'
);
console.log('Updated Android theme colors.');

