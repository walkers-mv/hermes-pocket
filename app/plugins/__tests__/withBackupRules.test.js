/* global describe, it, expect, __dirname */
const fs = require('fs');
const path = require('path');
const { applyBackupAttributes, backupRulesXml, extractionRulesXml, EXCLUDED_PREFS } = require('../withBackupRules');

const app = require('../../app.json').expo;

function manifest() {
  return { manifest: { application: [{ $: { 'android:name': '.MainApplication', 'android:allowBackup': 'true' } }] } };
}

describe('R2 backup rules', () => {
  it('points the manifest at our rules, not expo-secure-store\'s', () => {
    const m = applyBackupAttributes(manifest());
    const a = m.manifest.application[0].$;
    expect(a['android:fullBackupContent']).toBe('@xml/hermes_backup_rules');
    expect(a['android:dataExtractionRules']).toBe('@xml/hermes_data_extraction_rules');
  });

  it('expo-secure-store has its own backup config turned off, and our plugin is registered', () => {
    const ss = app.plugins.find((p) => (Array.isArray(p) ? p[0] : p) === 'expo-secure-store');
    expect(ss).toEqual(['expo-secure-store', { configureAndroidBackup: false }]);
    expect(app.plugins).toContain('./plugins/withBackupRules');
  });

  for (const [name, xml] of [['full-backup-content', backupRulesXml()], ['data-extraction-rules', extractionRulesXml()]]) {
    it(`${name}: allowlist of sharedpref only, so the SQLite caches are never included`, () => {
      const includes = [...xml.matchAll(/<include domain="([^"]+)" path="([^"]*)"\/>/g)].map((m) => m[1]);
      expect(includes.length).toBeGreaterThan(0); // an include makes it an allowlist
      expect(new Set(includes)).toEqual(new Set(['sharedpref']));
      expect(xml).not.toMatch(/domain="(file|database|root|external)"/);
      for (const p of EXCLUDED_PREFS) expect(xml).toContain(`<exclude domain="sharedpref" path="${p}.xml"/>`);
    });
  }

  it('data-extraction-rules covers both cloud backup and device transfer the same way', () => {
    const xml = extractionRulesXml();
    const cloud = xml.match(/<cloud-backup>([\s\S]*?)<\/cloud-backup>/)[1].trim();
    const d2d = xml.match(/<device-transfer>([\s\S]*?)<\/device-transfer>/)[1].trim();
    expect(cloud).toBe(d2d);
  });

  it('carries every exclude that expo-secure-store\'s own rules have (so dropping them loses nothing)', () => {
    const dir = path.dirname(require.resolve('expo-secure-store/package.json'));
    for (const f of ['secure_store_backup_rules.xml', 'secure_store_data_extraction_rules.xml']) {
      const lib = fs.readFileSync(path.join(dir, 'android/src/main/res/xml', f), 'utf8');
      const excludes = [...lib.matchAll(/<exclude domain="([^"]+)" path="([^"]*)"\/>/g)];
      expect(excludes.length).toBeGreaterThan(0);
      for (const [, domain, p] of excludes) {
        const file = domain === 'sharedpref' && !p.endsWith('.xml') ? `${p}.xml` : p;
        expect(backupRulesXml()).toContain(`<exclude domain="${domain}" path="${file}"/>`);
        expect(extractionRulesXml()).toContain(`<exclude domain="${domain}" path="${file}"/>`);
      }
    }
  });

  it('the push credential prefs name matches CredStore.kt', () => {
    const kt = fs.readFileSync(
      path.join(__dirname, '../../modules/hermes-push/android/src/main/java/io/github/walkersmv/hermes/push/CredStore.kt'),
      'utf8',
    );
    expect(kt).toMatch(/const val PREFS = "hermes_push"/);
  });
});
