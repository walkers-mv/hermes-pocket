/** W3b-A Agent status / memory parsing: lenient per part, patch banner, Telegram (D11), revoke rules. */
import { ApiError } from '../api';
import {
  canRevoke,
  fetchAgentSkills,
  parseAgentMemory,
  parseAgentStatus,
  patchSummary,
  revokeDevice,
  revokeErrorText,
  rulesRow,
  routeMissing,
  skillsMarkdown,
  telegramText,
} from '../agent';

const FULL = {
  bridge: { version: '1.8.0', commit: 'abcdef1234567', started_at: 1_700_000_000, undeployed: true, chat_path: 'runs' },
  gateway: { state: 'running', version: '0.19.0', active_agents: 1, busy: false, platforms: { telegram: { state: 'connected', error: null } } },
  patches: [
    { name: 'cancel-on-disconnect', applied: true, detail: null },
    { name: 'rewind', applied: false, detail: 'hunk 2 failed' },
  ],
  model: { default: 'deepseek-v4.1-flash', fallbacks: ['deepseek-v4-pro', 'glm-5.3-flash'], routes: { fast: 'glm-5.3-flash' } },
  jobs: { total: 4, paused: 1 },
  devices: [
    { id: 1, name: 'Pixel', last_seen: 1_700_000_100, this_device: true },
    { id: 'd2', name: 'Tablet', last_seen: null, this_device: false },
  ],
};

it('parses every part of a full status', () => {
  const s = parseAgentStatus(FULL);
  expect(s.bridge).toEqual({ version: '1.8.0', commit: 'abcdef1234567', startedAt: 1_700_000_000, undeployed: true, chatPath: 'runs' });
  expect(s.gateway?.telegram).toEqual({ state: 'connected', error: null });
  expect(s.model).toEqual({ default: 'deepseek-v4.1-flash', fallbacks: ['deepseek-v4-pro', 'glm-5.3-flash'], routes: ['fast → glm-5.3-flash'] });
  expect(s.jobs).toEqual({ total: 4, paused: 1 });
  expect(s.devices?.map((d) => [d.id, d.thisDevice])).toEqual([
    ['1', true],
    ['d2', false],
  ]);
  expect(s.errors).toEqual([]);
});

it('a failed part is null and named in errors; the rest still parses', () => {
  const s = parseAgentStatus({ ...FULL, patches: null, gateway: null, errors: { patches: 'check script timed out', gateway: 'upstream 502' } });
  expect(s.patches).toBeNull();
  expect(s.gateway).toBeNull();
  expect(s.model?.default).toBe('deepseek-v4.1-flash');
  expect(s.errors).toEqual([
    { part: 'patches', message: 'check script timed out' },
    { part: 'gateway', message: 'upstream 502' },
  ]);
  // also tolerates a list form
  expect(parseAgentStatus({ errors: [{ part: 'jobs', message: 'x' }, 'y'] }).errors).toEqual([
    { part: 'jobs', message: 'x' },
    { part: '', message: 'y' },
  ]);
});

it('garbage never throws', () => {
  for (const raw of [null, 3, 'x', [], { bridge: 5, patches: 'no', devices: {} }]) {
    expect(() => parseAgentStatus(raw)).not.toThrow();
  }
});

it('patch summary is red when any patch is not applied', () => {
  const s = patchSummary(parseAgentStatus(FULL).patches);
  expect(s.tone).toBe('bad');
  expect(s.text).toMatch(/1 of 2 patches not applied\. Re-apply after a hermes update/);
  expect(s.tone === 'bad' && s.missing).toEqual(['rewind']);
  expect(patchSummary([{ name: 'a', applied: true, detail: null }]).tone).toBe('ok');
  expect(patchSummary(null).tone).toBe('unknown');
});

it('Telegram status text and tone (no switch, D11)', () => {
  const g = parseAgentStatus(FULL).gateway;
  expect(telegramText(g)).toEqual({ text: 'connected', tone: 'ok' });
  const bad = parseAgentStatus({ gateway: { platforms: { telegram: { state: 'fatal', error: 'token rejected' } } } }).gateway;
  expect(telegramText(bad)).toEqual({ text: 'fatal: token rejected', tone: 'bad' });
  expect(telegramText(parseAgentStatus({ gateway: { platforms: {} } }).gateway).text).toBe('Not configured');
  expect(telegramText(null).tone).toBe('dim');
});

it('memory: {text, mtime} or null per doc, with errors', () => {
  const m = parseAgentMemory({
    memory: { text: '# Memory\n- likes tea', mtime: 1_700_000_000 },
    user: null,
    persona: { text: '', mtime: 1_700_000_000_000 },
    errors: { user: 'too large' },
  });
  expect(m.memory).toEqual({ text: '# Memory\n- likes tea', mtime: 1_700_000_000 });
  expect(m.user).toBeNull();
  expect(m.persona).toEqual({ text: '', mtime: 1_700_000_000 });
  expect(m.errors).toEqual([{ part: 'user', message: 'too large' }]);
});

it('skills: same shape as /skills, rendered as grouped markdown', async () => {
  const request = jest.fn(async () => ({ data: [{ name: 'b', description: 'Bee', category: 'web' }, { name: 'a', description: null, category: null }] }));
  const skills = await fetchAgentSkills({ request } as never);
  expect(request).toHaveBeenCalledWith('/agent/skills');
  const md = skillsMarkdown(skills);
  expect(md).toBe('### web\n\n- **b** — Bee\n\n### Other\n\n- **a**');
  expect(skillsMarkdown([])).toMatch(/No skills/);
});

it('revoke: never this phone; DELETE /devices/{id}; 409 explains', async () => {
  expect(canRevoke({ id: '1', name: 'p', lastSeen: null, thisDevice: true })).toBe(false);
  expect(canRevoke({ id: '2', name: 't', lastSeen: null, thisDevice: false })).toBe(true);
  const request = jest.fn(async () => null);
  await revokeDevice({ request } as never, 'd/2');
  expect(request).toHaveBeenCalledWith('/devices/d%2F2', { method: 'DELETE' });
  expect(revokeErrorText(new ApiError('x', 409, 'http', { code: 'cannot_revoke_self' }))).toMatch(/this phone/);
  expect(revokeErrorText(new ApiError('x', 404, 'not_found'))).toMatch(/already gone/);
});

it('routeMissing: bare 404 / 405 only', () => {
  expect(routeMissing(new ApiError('Not Found', 404, 'not_found'))).toBe(true);
  expect(routeMissing(new ApiError('x', 405))).toBe(true);
  expect(routeMissing(new ApiError('device not found', 404, 'not_found'))).toBe(false);
  expect(routeMissing(new Error('x'))).toBe(false);
});

test('HARDEN R1: /agent/status rules → the Agent tab row', () => {
  const st = parseAgentStatus({ rules: { enforced: false, state: 'not_enforced', reason: 'r', deny_rules: 1 } });
  expect(st.rules).toEqual({ enforced: false, state: 'not_enforced', reason: 'r', denyRules: 1 });
  expect(rulesRow(st.rules)).toEqual({ value: 'Block rules NOT enforced', tone: 'bad' });
  expect(rulesRow({ enforced: true, state: 'no_rules', reason: null, denyRules: 0 })).toEqual({ value: 'No Block rules set', tone: 'ok' });
  expect(rulesRow({ enforced: true, state: 'enforced', reason: null, denyRules: 2 })).toEqual({ value: 'Block rules enforced', tone: 'ok' });
  expect(rulesRow({ enforced: null, state: 'unknown', reason: null, denyRules: null })).toEqual({ value: 'Unknown', tone: 'dim' });
  expect(parseAgentStatus({}).rules).toBeNull();
  expect(rulesRow(null)).toBeNull();
});
