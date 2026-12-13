/**
 * V0: remove the <queries> entry that expo-speech-recognition's config plugin adds
 * (package com.google.android.googlequicksearchbox + intent
 * android.speech.RecognitionService). It is package visibility, not a permission,
 * and the on-device path doesn't need it: system_server binds the OEM's on-device
 * recognizer (docs/SPIKE-voice.md §2, §4). The only manifest addition V0 allows is
 * RECORD_AUDIO. Cost: getSpeechRecognitionServices() (PackageManager
 * queryIntentServices) only sees recognizers Android already makes visible to us,
 * so the diagnostics screen labels that list "may be incomplete".
 *
 * Must be listed BEFORE "expo-speech-recognition" in app.json: withAndroidManifest
 * mods run last-registered-first, so the earlier entry sees the library's queries.
 * Checked with a temp-copy `npx expo prebuild` and
 * the manifest diff (see docs/SPIKE-voice.md §4 / V0 notes).
 */
const { withAndroidManifest } = require('expo/config-plugins');

const SPEECH_PACKAGE = 'com.google.android.googlequicksearchbox';
const SPEECH_ACTION = 'android.speech.RecognitionService';

function isSpeechQuery(query) {
  const pkgs = (query.package ?? []).map((p) => p?.$?.['android:name']);
  const actions = (query.intent ?? []).flatMap((i) => (i.action ?? []).map((a) => a?.$?.['android:name']));
  return pkgs.includes(SPEECH_PACKAGE) || actions.includes(SPEECH_ACTION);
}

function stripSpeechQueries(manifest) {
  if (!Array.isArray(manifest.queries)) return manifest;
  const kept = manifest.queries.filter((q) => !isSpeechQuery(q));
  if (kept.length === 0) delete manifest.queries;
  else manifest.queries = kept;
  return manifest;
}

const withoutSpeechQueries = (config) =>
  withAndroidManifest(config, (cfg) => {
    stripSpeechQueries(cfg.modResults.manifest);
    return cfg;
  });

module.exports = withoutSpeechQueries;
module.exports.stripSpeechQueries = stripSpeechQueries;
