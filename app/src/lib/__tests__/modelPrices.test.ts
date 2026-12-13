/** MP: GET /models price fields (new + old bridge shape + junk) and price display text. */
import { formatFetchedAt, formatUsd, modelRows, priceText, pricingNote, providerLabel } from '../modelPrices';
import { parseModelList, type ModelChoice } from '../protocol';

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

const NEW_SHAPE = {
  object: 'list',
  data: [
    { id: 'deepseek-v4.1-flash:1017', root: 'deepseek-v4.1-flash:1017', default: true, provider: 'ollama-cloud', price: null, price_status: 'unknown', price_note: 'No price data for provider ollama-cloud' },
    { id: 'cheap', root: 'google/gemini-flash', default: false, provider: 'openrouter', price: price('0.075', '0.3', { cache_read: '0.01875' }), price_status: 'known', price_note: null },
    { id: 'free', root: 'meta/llama:free', default: false, provider: 'openrouter', price: price('0', '0'), price_status: 'known', price_note: null },
    { id: 'anthropic/claude-opus', root: 'anthropic/claude-opus', default: false, provider: 'openrouter', price: price('5', '25', { cache_read: '0.5', cache_write: '6.25', request: '0' }), price_status: 'known', price_note: null },
  ],
  selectable: { available: true, reason: null },
  pricing: { basis: 'openrouter_models_api', label: 'OpenRouter list price (models API, cached by Hermes)', fetched_at: '2026-12-03T09:30:00Z', known: 3, unknown: 1 },
};

describe('parseModelList — price fields', () => {
  it('parses the new shape, keeping server order and exact decimal strings', () => {
    const l = parseModelList(NEW_SHAPE);
    expect(l.models.map((m) => m.id)).toEqual(['deepseek-v4.1-flash:1017', 'cheap', 'free', 'anthropic/claude-opus']);
    expect(l.models[0]).toEqual({
      id: 'deepseek-v4.1-flash:1017',
      root: 'deepseek-v4.1-flash:1017',
      isDefault: true,
      provider: 'ollama-cloud',
      price: null,
      priceStatus: 'unknown',
      priceNote: 'No price data for provider ollama-cloud',
    });
    expect(l.models[1].price).toEqual({ currency: 'USD', unit: 'per_million_tokens', input: '0.075', output: '0.3', cacheRead: '0.01875', cacheWrite: null, request: null });
    expect(l.models[1].priceStatus).toBe('known');
    expect(l.models[2].price?.input).toBe('0');
    expect(l.models[2].priceStatus).toBe('known');
    expect(l.models[3].price).toMatchObject({ cacheRead: '0.5', cacheWrite: '6.25', request: '0' });
    expect(l.pricing).toEqual({ basis: 'openrouter_models_api', label: 'OpenRouter list price (models API, cached by Hermes)', fetchedAt: '2026-12-03T09:30:00Z', known: 3, unknown: 1 });
    expect(l.selectable).toEqual({ available: true, reason: null });
  });

  it('tolerates the old bridge shape: every price unknown, pricing null', () => {
    const l = parseModelList({ object: 'list', data: [{ id: 'hermes-agent', root: 'x', default: true }, { id: 'glm' }], selectable: { available: false, reason: 'off' } });
    expect(l.models).toEqual([
      { id: 'hermes-agent', root: 'x', isDefault: true, provider: null, price: null, priceStatus: 'unknown', priceNote: null },
      { id: 'glm', root: null, isDefault: false, provider: null, price: null, priceStatus: 'unknown', priceNote: null },
    ]);
    expect(l.pricing).toBeNull();
    expect(l.selectable).toEqual({ available: false, reason: 'off' });
  });

  it('treats junk as unknown, never as a price', () => {
    const bad = [
      { id: 'float', price_status: 'known', price: { ...price('5', '25'), input: 5 } },
      { id: 'neg', price_status: 'known', price: price('-1', '2') },
      { id: 'exp', price_status: 'known', price: price('1e-6', '2') },
      { id: 'eur', price_status: 'known', price: { ...price('5', '25'), currency: 'EUR' } },
      { id: 'unit', price_status: 'known', price: { ...price('5', '25'), unit: 'per_token' } },
      { id: 'no-output', price_status: 'known', price: { currency: 'USD', unit: 'per_million_tokens', input: '1' } },
      { id: 'status-unknown', price_status: 'unknown', price: price('1', '2'), price_note: 'why' },
      { id: 'array', price_status: 'known', price: [] },
      { id: 'provider-num', provider: 7, price_status: 'known', price: price('1', '2', { cache_read: 0.5, request: 'free' }) },
    ];
    const l = parseModelList({ data: [...bad, 'str', null, 42, { id: 3 }, { root: 'x' }], pricing: { known: -1, unknown: 'x', fetched_at: 9 } });
    expect(l.models.map((m) => m.id)).toEqual(bad.map((b) => b.id));
    for (const m of l.models.slice(0, 8)) {
      expect(m.price).toBeNull();
      expect(m.priceStatus).toBe('unknown');
    }
    expect(l.models[6].priceNote).toBe('why');
    // Bad optional fields drop to null without losing the valid in/out price.
    expect(l.models[8]).toMatchObject({ provider: null, priceStatus: 'known', price: { input: '1', output: '2', cacheRead: null, request: null } });
    expect(l.pricing).toEqual({ basis: null, label: null, fetchedAt: null, known: 0, unknown: 0 });
    expect(parseModelList(null)).toEqual({ models: [], selectable: null, pricing: null });
    expect(parseModelList({ data: {}, pricing: [] }).pricing).toBeNull();
  });
});

describe('price display', () => {
  it('formats decimal strings exactly, with no float artefacts', () => {
    expect(formatUsd('5')).toBe('$5');
    expect(formatUsd('0.075')).toBe('$0.075');
    expect(formatUsd('0')).toBe('$0');
    expect(formatUsd('0.50')).toBe('$0.5');
    expect(formatUsd('5.000')).toBe('$5');
    expect(formatUsd('007.10')).toBe('$7.1');
    expect(formatUsd('0.000001')).toBe('$0.000001');
    expect(formatUsd('0.1')).toBe('$0.1');
    expect(formatUsd('1e-6')).toBeNull();
    expect(formatUsd(null)).toBeNull();
  });

  const m = (p: ModelChoice['price'], note: string | null = null) => ({ price: p, priceNote: note });
  const P = (input: string, output: string, x: Partial<NonNullable<ModelChoice['price']>> = {}): NonNullable<ModelChoice['price']> => ({
    currency: 'USD',
    unit: 'per_million_tokens',
    input,
    output,
    cacheRead: null,
    cacheWrite: null,
    request: null,
    ...x,
  });

  it('builds the price line', () => {
    expect(priceText(m(P('5', '25')))).toBe('$5 in · $25 out / 1M tokens');
    expect(priceText(m(P('5', '25', { cacheRead: '0.5', cacheWrite: '6.25' })))).toBe('$5 in · $25 out / 1M tokens · cache $0.5 read');
    expect(priceText(m(P('0', '0')))).toBe('$0 in · $0 out / 1M tokens');
    expect(priceText(m(P('0', '0', { cacheRead: '0' })))).toBe('$0 in · $0 out / 1M tokens · cache $0 read');
    expect(priceText(m(P('1', '2', { request: '0' })))).toBe('$1 in · $2 out / 1M tokens');
    expect(priceText(m(P('1', '2', { request: '0.005' })))).toBe('$1 in · $2 out / 1M tokens · $0.005/request');
    expect(priceText(m(null, 'No price data for provider ollama-cloud'))).toBe('Price unknown — No price data for provider ollama-cloud');
    expect(priceText(m(null))).toBe('Price unknown');
  });

  it('names providers, passing unknown ones through', () => {
    expect(providerLabel('openrouter')).toBe('OpenRouter');
    expect(providerLabel('ollama-cloud')).toBe('Ollama Cloud');
    expect(providerLabel('custom-box')).toBe('custom-box');
    expect(providerLabel(null)).toBeNull();
  });

  it('states the pricing basis, or that this bridge has none', () => {
    const at = formatFetchedAt('2026-12-03T09:30:00Z');
    expect(at).not.toBeNull();
    expect(pricingNote(parseModelList(NEW_SHAPE).pricing)).toBe(`OpenRouter list price (models API, cached by Hermes) · as of ${at} · 1 without a price`);
    expect(pricingNote({ basis: 'b', label: null, fetchedAt: null, known: 0, unknown: 93 })).toBe('b · fetch time unknown · 93 without a price');
    expect(pricingNote(null)).toBe('Prices unavailable from this bridge.');
    expect(formatFetchedAt('not a date')).toBeNull();
  });

  it('row view-models: Box default first, then server order, full ids, a11y with price', () => {
    const rows = modelRows(parseModelList(NEW_SHAPE).models);
    expect(rows.map((r) => r.id)).toEqual([null, 'cheap', 'free', 'anthropic/claude-opus']);
    expect(rows[0]).toMatchObject({
      title: 'Box default',
      sub: 'deepseek-v4.1-flash:1017 · Ollama Cloud',
      price: 'Price unknown — No price data for provider ollama-cloud',
    });
    expect(rows[0].a11y).toBe('Box default, deepseek-v4.1-flash:1017, Ollama Cloud, price unknown');
    expect(rows[1]).toMatchObject({ title: 'cheap', sub: 'OpenRouter · google/gemini-flash', price: '$0.075 in · $0.3 out / 1M tokens · cache $0.01875 read' });
    expect(rows[1].a11y).toBe('cheap, OpenRouter, model google/gemini-flash, $0.075 in · $0.3 out / 1M tokens · cache $0.01875 read');
    expect(rows[3]).toMatchObject({ title: 'anthropic/claude-opus', sub: 'OpenRouter' });
    expect(modelRows([])).toEqual([{ key: '__default', id: null, title: 'Box default', sub: null, price: '', a11y: 'Box default' }]);
  });
});
