/**
 * @jest-environment node
 *
 * Wave 3c: expo-speech-recognition may only be imported inside src/voice/, so every
 * recognition start goes through stt.ts (on-device, fixed options). Lints snippets with
 * the app's real eslint.config.js, and scans the source tree as a backstop.
 */
// No @types/node in this app: type just what we use.
/* eslint-disable @typescript-eslint/no-require-imports */
const { readdirSync, readFileSync, statSync } = require('fs') as {
  readdirSync(p: string): string[];
  readFileSync(p: string, enc: 'utf8'): string;
  statSync(p: string): { isDirectory(): boolean };
};
const { dirname, join, relative } = require('path') as {
  dirname(p: string): string;
  join(...p: string[]): string;
  relative(a: string, b: string): string;
};
/* eslint-enable @typescript-eslint/no-require-imports */

const APP = dirname((require as unknown as { resolve(id: string): string }).resolve('../../../package.json'));

async function lint(code: string, file: string) {
  // eslint is a devDependency; loaded here so the rest of the suite doesn't pay for it.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { ESLint } = require('eslint') as typeof import('eslint');
  // The real config object, passed in: ESLint's own loader uses a dynamic import jest can't run.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const config = require(join(APP, 'eslint.config.js'));
  const eslint = new ESLint({ cwd: APP, overrideConfigFile: true, overrideConfig: config });
  const [r] = await eslint.lintText(code, { filePath: join(APP, file) });
  return r.messages.filter((m) => m.ruleId === 'no-restricted-imports');
}

const IMPORT = "import { ExpoSpeechRecognitionModule } from 'expo-speech-recognition';\nexport const m = ExpoSpeechRecognitionModule;\n";

describe('expo-speech-recognition import ban', () => {
  it.each(['src/components/Composer.tsx', 'src/app/session/[id].tsx', 'src/lib/anything.ts', 'src/app/settings/voice-diagnostics.tsx'])(
    'is an error in %s',
    async (file) => {
      const msgs = await lint(IMPORT, file);
      expect(msgs).toHaveLength(1);
      expect(msgs[0].severity).toBe(2);
    },
    30_000,
  );

  it('also bans re-exports and deep imports outside src/voice', async () => {
    expect(await lint("export { ExpoSpeechRecognitionModule } from 'expo-speech-recognition';\n", 'src/lib/x.ts')).toHaveLength(1);
    expect(await lint("import type { X } from 'expo-speech-recognition/build/ExpoSpeechRecognitionModule.types';\nexport type Y = X;\n", 'src/lib/x.ts')).toHaveLength(1);
  }, 30_000);

  it('is allowed in src/voice/', async () => {
    expect(await lint(IMPORT, 'src/voice/stt.ts')).toHaveLength(0);
  }, 30_000);

  it('no source file outside src/voice imports or requires it', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) {
          if (name !== '__tests__' && name !== 'node_modules') walk(p);
          continue;
        }
        if (!/\.(t|j)sx?$/.test(name)) continue;
        const rel = relative(APP, p);
        if (rel.startsWith(join('src', 'voice'))) continue;
        if (/(from|require\()\s*['"]expo-speech-recognition/.test(readFileSync(p, 'utf8'))) offenders.push(rel);
      }
    };
    walk(join(APP, 'src'));
    expect(offenders).toEqual([]);
  });
});
