/** MP: the /model sheet shows full ids, providers and prices in server order. */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import type { BridgeClient } from '@/lib/api';
import { parseModelList, type ModelList } from '@/lib/protocol';
import { ModelSheet } from '../CommandSheets';

jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));

const price = (input: string, output: string, extra: Record<string, unknown> = {}) => ({
  currency: 'USD',
  unit: 'per_million_tokens',
  input,
  output,
  cache_read: null,
  cache_write: null,
  request: null,
  ...extra,
});

const WIRE = {
  object: 'list',
  data: [
    { id: 'deepseek-v4.1-flash:1017', root: 'deepseek-v4.1-flash:1017', default: true, provider: 'ollama-cloud', price: null, price_status: 'unknown', price_note: 'No price data for provider ollama-cloud' },
    // Deliberately not sorted by price or name: the client must not re-sort.
    { id: 'zz-cheap', root: 'google/gemini-flash', default: false, provider: 'openrouter', price: price('0.075', '0.3'), price_status: 'known', price_note: null },
    { id: 'glm-5.3:1017', root: 'glm-5.3:1017', default: false, provider: 'ollama-cloud', price: null, price_status: 'unknown', price_note: 'No price data for provider ollama-cloud' },
    { id: 'anthropic/claude-opus-4.5', root: 'anthropic/claude-opus-4.5', default: false, provider: 'openrouter', price: price('5', '25', { cache_read: '0.5' }), price_status: 'known', price_note: null },
    { id: 'aa-free', root: 'meta/llama:free', default: false, provider: 'openrouter', price: price('0', '0'), price_status: 'known', price_note: null },
  ],
  selectable: { available: true, reason: null },
  pricing: { basis: 'openrouter_models_api', label: 'OpenRouter list price (models API, cached by Hermes)', fetched_at: '2026-12-03T09:30:00Z', known: 3, unknown: 2 },
};

function fakeClient(list: ModelList, current: string | null = null) {
  const setSessionModel = jest.fn(async (_id: string, model: string | null) => model);
  const client = {
    models: jest.fn(async () => list),
    sessionModel: jest.fn(async () => current),
    setSessionModel,
  } as unknown as BridgeClient;
  return { client, setSessionModel };
}

async function open(list: ModelList, current: string | null = null) {
  const f = fakeClient(list, current);
  await render(<ModelSheet visible onClose={() => {}} client={f.client} sessionId="s1" />);
  await waitFor(() => expect(screen.getAllByRole('radio').length).toBeGreaterThan(1));
  return f;
}

describe('ModelSheet prices', () => {
  it('renders Box default first, then every model in server order with full ids', async () => {
    await open(parseModelList(WIRE));
    const radios = screen.getAllByRole('radio');
    expect(radios.map((r) => r.props.accessibilityLabel.split(', ')[0])).toEqual([
      'Box default',
      'zz-cheap',
      'glm-5.3:1017',
      'anthropic/claude-opus-4.5',
      'aa-free',
    ]);
    // Full ids, not truncated: no numberOfLines on the title.
    for (const id of ['glm-5.3:1017', 'anthropic/claude-opus-4.5']) {
      const t = screen.getByText(id);
      expect(t.props.numberOfLines).toBeUndefined();
    }
    // Default model id and its (unknown) price under Box default.
    const def = within(radios[0]);
    expect(def.getByText('deepseek-v4.1-flash:1017 · Ollama Cloud')).toBeTruthy();
    expect(def.getByText('Price unknown — No price data for provider ollama-cloud')).toBeTruthy();
  });

  it('shows provider, root, price lines and unknown notes', async () => {
    await open(parseModelList(WIRE));
    expect(screen.getByText('OpenRouter · google/gemini-flash')).toBeTruthy();
    expect(screen.getByText('$0.075 in · $0.3 out / 1M tokens')).toBeTruthy();
    expect(screen.getByText('$5 in · $25 out / 1M tokens · cache $0.5 read')).toBeTruthy();
    expect(screen.getByText('$0 in · $0 out / 1M tokens')).toBeTruthy();
    const glm = within(screen.getByTestId('model-row-2:glm-5.3:1017'));
    expect(glm.getByText('Ollama Cloud')).toBeTruthy();
    expect(glm.getByText('Price unknown — No price data for provider ollama-cloud')).toBeTruthy();
  });

  it('states the pricing basis and how many lack a price', async () => {
    await open(parseModelList(WIRE));
    const note = screen.getByTestId('model-pricing-note');
    expect(note.props.children).toMatch(/^OpenRouter list price \(models API, cached by Hermes\) · as of .+ · 2 without a price$/);
  });

  it('says prices are unavailable on an old bridge, and still lists models', async () => {
    await open(parseModelList({ data: [{ id: 'hermes-agent', root: 'x', default: true }, { id: 'glm-5.3:1017' }], selectable: { available: true } }));
    expect(screen.getByTestId('model-pricing-note').props.children).toBe('Prices unavailable from this bridge.');
    expect(screen.getByText('glm-5.3:1017')).toBeTruthy();
    expect(screen.getAllByText('Price unknown')).toHaveLength(2);
  });

  it('a11y labels carry id, provider and price; radio state and 44px targets', async () => {
    await open(parseModelList(WIRE), 'anthropic/claude-opus-4.5');
    const opus = screen.getByTestId('model-row-3:anthropic/claude-opus-4.5');
    expect(opus.props.accessibilityLabel).toBe('anthropic/claude-opus-4.5, OpenRouter, $5 in · $25 out / 1M tokens · cache $0.5 read');
    expect(opus.props.accessibilityState).toMatchObject({ checked: true, disabled: false });
    expect(screen.getByTestId('model-row-2:glm-5.3:1017').props.accessibilityLabel).toBe('glm-5.3:1017, Ollama Cloud, price unknown');
    expect(screen.getByTestId('model-row-__default').props.accessibilityState).toMatchObject({ checked: false });
    for (const r of screen.getAllByRole('radio')) {
      const style = [r.props.style].flat(Infinity).reduce((a: object, s: object) => ({ ...a, ...s }), {});
      expect(style.minHeight).toBeGreaterThanOrEqual(44);
    }
  });

  it('selecting calls setSessionModel with the exact id; Box default sends null', async () => {
    const { setSessionModel } = await open(parseModelList(WIRE));
    await fireEvent.press(screen.getByTestId('model-row-2:glm-5.3:1017'));
    expect(setSessionModel).toHaveBeenLastCalledWith('s1', 'glm-5.3:1017');
    await waitFor(() => expect(screen.getByTestId('model-row-2:glm-5.3:1017').props.accessibilityState.checked).toBe(true));
    await fireEvent.press(screen.getByTestId('model-row-__default'));
    expect(setSessionModel).toHaveBeenLastCalledWith('s1', null);
  });

  it('locked: rows disabled and taps do nothing', async () => {
    const { setSessionModel } = await open(parseModelList({ ...WIRE, selectable: { available: false, reason: 'Model routes are off' } }));
    expect(screen.getByText('Model routes are off')).toBeTruthy();
    const row = screen.getByTestId('model-row-1:zz-cheap');
    expect(row.props.accessibilityState).toMatchObject({ disabled: true });
    await fireEvent.press(row);
    expect(setSessionModel).not.toHaveBeenCalled();
  });

  it('94 rows: virtualised list keeps server order for the first window', async () => {
    const data = [WIRE.data[0], ...Array.from({ length: 93 }, (_, i) => ({ id: `m${93 - i}:1017`, provider: 'openrouter', price: price(String(i), String(i * 2)), price_status: 'known' }))];
    await open(parseModelList({ ...WIRE, data }));
    const labels = screen.getAllByRole('radio').map((r) => r.props.accessibilityLabel.split(', ')[0]);
    expect(labels[0]).toBe('Box default');
    expect(labels.slice(1, 6)).toEqual(['m93:1017', 'm92:1017', 'm91:1017', 'm90:1017', 'm89:1017']);
    expect(labels.length).toBeLessThan(95); // virtualised, not all mounted at once
  });
});
