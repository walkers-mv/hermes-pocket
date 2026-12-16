/* global describe, it, expect */
const fs = require('fs');
const os = require('os');
const path = require('path');
const withQuickSettingsTile = require('../withQuickSettingsTile');
const {
  TILE_SERVICE_NAME,
  TILE_STRING_NAME,
  TILE_ICON_NAME,
  TILE_LABEL,
  TILE_PATH,
  TILE_PERMISSION,
  TILE_ACTION,
  applyTileService,
  tileIconXml,
  tileServiceKt,
} = withQuickSettingsTile;

const app = require('../../app.json').expo;

function fakeManifest() {
  return {
    manifest: {
      application: [{ $: { 'android:name': '.MainApplication' }, service: [] }],
    },
  };
}

describe('withQuickSettingsTile config plugin', () => {
  it('is registered in app.json plugins without altering version or versionCode', () => {
    expect(app.plugins).toContain('./plugins/withQuickSettingsTile');
    expect(app.version).toBe('1.21.0');
    expect(app.android.versionCode).toBe(29);
  });

  it('adds the TileService entry with BIND_QUICK_SETTINGS_TILE and QS_TILE intent filter (idempotently)', () => {
    const manifest = fakeManifest();
    applyTileService(manifest, 'io.github.walkersmv.hermes');
    applyTileService(manifest, 'io.github.walkersmv.hermes'); // idempotent

    const services = manifest.manifest.application[0].service;
    expect(services).toHaveLength(1);
    expect(services[0].$).toEqual({
      'android:name': `.${TILE_SERVICE_NAME}`,
      'android:label': `@string/${TILE_STRING_NAME}`,
      'android:icon': `@drawable/${TILE_ICON_NAME}`,
      'android:permission': TILE_PERMISSION,
      'android:exported': 'true',
    });
    expect(services[0]['intent-filter']).toEqual([
      {
        action: [{ $: { 'android:name': TILE_ACTION } }],
      },
    ]);
  });

  it('generates a monochrome white 24dp vector icon drawable', () => {
    const xml = tileIconXml();
    expect(xml).toContain('<vector xmlns:android="http://schemas.android.com/apk/res/android"');
    expect(xml).toContain('android:width="24dp"');
    expect(xml).toContain('android:height="24dp"');
    expect(xml).toContain('android:fillColor="#FFFFFF"');
  });

  it('generates Kotlin TileService targeting MainActivity with API 34+ PendingIntent and pre-34 Intent overloads', () => {
    const kt = tileServiceKt('io.github.walkersmv.hermes', 'hermes');
    expect(kt).toContain('package io.github.walkersmv.hermes');
    expect(kt).toContain(`class ${TILE_SERVICE_NAME} : TileService()`);
    expect(kt).toContain(`Uri.parse("hermes://${TILE_PATH}")`);
    expect(kt).toContain('Intent.ACTION_VIEW');
    expect(kt).toContain(`ComponentName(this@${TILE_SERVICE_NAME}, MainActivity::class.java)`);
    expect(kt).toContain('if (isLocked)');
    expect(kt).toContain('unlockAndRun(launch)');
    expect(kt).toContain('Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE');
    expect(kt).toContain('PendingIntent.getActivity(');
    expect(kt).toContain('PendingIntent.FLAG_IMMUTABLE');
    expect(kt).toContain('startActivityAndCollapse(pending)');
    expect(kt).toContain('startActivityAndCollapse(intent)');
  });

  it('rejects invalid package or scheme', () => {
    expect(() => tileServiceKt('bad pkg!', 'hermes')).toThrow();
    expect(() => tileServiceKt('io.github.walkersmv.hermes', 'bad scheme')).toThrow();
  });

  it('runs the plugin pipeline against a fake config and writes Kotlin source, icon, strings, and manifest entry', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-qs-tile-'));
    try {
      const baseConfig = {
        name: 'Hermes Pocket',
        slug: 'hermes-pocket',
        scheme: 'hermes',
        android: { package: 'io.github.walkersmv.hermes' },
      };

      const configured = withQuickSettingsTile(baseConfig);
      expect(configured.mods).toBeDefined();
      expect(configured.mods.android).toBeDefined();

      // Execute strings mod
      const stringsRes = await configured.mods.android.strings({
        ...configured,
        modRequest: { platformProjectRoot: tmpRoot },
        modResults: { resources: { string: [] } },
      });
      const labelEntry = stringsRes.modResults.resources.string.find((s) => s.$?.name === TILE_STRING_NAME);
      expect(labelEntry).toBeDefined();
      expect(labelEntry._).toBe(TILE_LABEL);

      // Execute manifest mod
      const manifestRes = await configured.mods.android.manifest({
        ...configured,
        modRequest: { platformProjectRoot: tmpRoot },
        modResults: fakeManifest(),
      });
      const svc = manifestRes.modResults.manifest.application[0].service.find(
        (s) => s.$?.['android:name'] === `.${TILE_SERVICE_NAME}`,
      );
      expect(svc).toBeDefined();
      expect(svc.$['android:permission']).toBe(TILE_PERMISSION);

      // Execute dangerous mod (file writes)
      await configured.mods.android.dangerous({
        ...configured,
        modRequest: { platformProjectRoot: tmpRoot },
        modResults: null,
      });

      const ktPath = path.join(
        tmpRoot,
        'app',
        'src',
        'main',
        'java',
        'io',
        'github',
        'walkersmv',
        'hermes',
        `${TILE_SERVICE_NAME}.kt`,
      );
      const iconPath = path.join(tmpRoot, 'app', 'src', 'main', 'res', 'drawable', `${TILE_ICON_NAME}.xml`);

      expect(fs.existsSync(ktPath)).toBe(true);
      expect(fs.existsSync(iconPath)).toBe(true);
      expect(fs.readFileSync(ktPath, 'utf8')).toContain(`Uri.parse("hermes://${TILE_PATH}")`);
      expect(fs.readFileSync(iconPath, 'utf8')).toContain('android:fillColor="#FFFFFF"');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
