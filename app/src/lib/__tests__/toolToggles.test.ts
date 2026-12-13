import { parseHealth } from '../protocol';
import {
  allOn,
  fetchToolsets,
  isOn,
  narrowed,
  parseToolsets,
  toggle,
  toggleSummary,
  toolsetsForSend,
  toolTogglesVisible,
  type Toolset,
} from '../toolToggles';

const wire = {
  data: [
    { name: 'web', label: 'Web', description: 'Search and fetch', enabled: true },
    { name: 'terminal', label: 'Terminal', description: 'Run commands', enabled: true },
    { name: 'image_gen', label: 'Images', description: '', enabled: false },
    { name: 'memory', label: '', enabled: true },
    { name: 'web', label: 'dup', enabled: true },
    { label: 'no name', enabled: true },
    'junk',
  ],
};

describe('GET /toolsets', () => {
  it('keeps only enabled toolsets, once each, with a label fallback', () => {
    expect(parseToolsets(wire)).toEqual([
      { name: 'web', label: 'Web', description: 'Search and fetch' },
      { name: 'terminal', label: 'Terminal', description: 'Run commands' },
      { name: 'memory', label: 'memory', description: null },
    ]);
    expect(parseToolsets(null)).toEqual([]);
    expect(parseToolsets({ data: 'x' })).toEqual([]);
  });
  it('reads /toolsets', async () => {
    const request = jest.fn(async () => wire);
    expect(await fetchToolsets({ request })).toHaveLength(3);
    expect(request).toHaveBeenCalledWith('/toolsets');
  });
});

describe('narrow and reset', () => {
  const all: Toolset[] = parseToolsets(wire);

  it('defaults to all on: not narrowed, no toolsets field', () => {
    expect(narrowed(allOn, all)).toBe(false);
    expect(toolsetsForSend(allOn, all, true)).toBeUndefined();
    expect(toggleSummary(allOn, all)).toBeNull();
  });
  it('switching one off sends the names still on', () => {
    const s = toggle(allOn, all, 'terminal');
    expect(isOn(s, 'terminal')).toBe(false);
    expect(narrowed(s, all)).toBe(true);
    expect(toolsetsForSend(s, all, true)).toEqual(['web', 'memory']);
    expect(toggleSummary(s, all)).toBe('Tools: 2 of 3');
  });
  it('switching it back on is not narrowed any more', () => {
    const s = toggle(toggle(allOn, all, 'terminal'), all, 'terminal');
    expect(narrowed(s, all)).toBe(false);
    expect(toolsetsForSend(s, all, true)).toBeUndefined();
  });
  it('never switches off the last one (an empty set is a 400 on the box)', () => {
    let s = toggle(toggle(allOn, all, 'web'), all, 'terminal');
    s = toggle(s, all, 'memory');
    expect(isOn(s, 'memory')).toBe(true);
    expect(toolsetsForSend(s, all, true)).toEqual(['memory']);
  });
  it('ignores a name that is not offered (never widens)', () => {
    expect(toggle(allOn, all, 'image_gen')).toBe(allOn);
  });
  it('resetting to allOn after a send drops the narrowing', () => {
    const s = toggle(allOn, all, 'web');
    expect(toolsetsForSend(s, all, true)).toBeDefined();
    expect(toolsetsForSend(allOn, all, true)).toBeUndefined();
  });
  it('a hidden control never sends toolsets, even with a stale narrowing', () => {
    expect(toolsetsForSend(toggle(allOn, all, 'web'), all, false)).toBeUndefined();
  });
});

describe('hidden unless /health commands.tool_toggles.available', () => {
  it('hidden with no health, an error, an old bridge, or available:false', () => {
    expect(toolTogglesVisible(null)).toBe(false);
    expect(toolTogglesVisible('error')).toBe(false);
    expect(toolTogglesVisible(parseHealth({ status: 'ok' }))).toBe(false);
    expect(toolTogglesVisible(parseHealth({ commands: { new: { available: true } } }))).toBe(false);
    expect(
      toolTogglesVisible(parseHealth({ commands: { tool_toggles: { available: false, reason: 'Hermes lacks run_toolsets' } } })),
    ).toBe(false);
  });
  it('shown when available:true', () => {
    expect(toolTogglesVisible(parseHealth({ commands: { tool_toggles: { available: true } } }))).toBe(true);
  });
});
