// https://docs.expo.dev/guides/using-eslint/
const { defineConfig } = require('eslint/config');
const expoConfig = require('eslint-config-expo/flat');

/**
 * Wave 3c: speech recognition goes through src/voice/stt.ts only, so
 * every start() is on-device with the fixed options.
 */
const speechImportBan = {
  name: 'expo-speech-recognition',
  message: 'Use @/voice/stt: it is the only path to the recognizer (on-device only, fixed options).',
};

module.exports = defineConfig([
  expoConfig,
  {
    ignores: ['dist/*'],
  },
  {
    files: ['**/*.{js,jsx,ts,tsx}'],
    ignores: ['src/voice/**'],
    rules: {
      'no-restricted-imports': ['error', { paths: [speechImportBan], patterns: [{ group: ['expo-speech-recognition/*'], message: speechImportBan.message }] }],
    },
  },
]);
