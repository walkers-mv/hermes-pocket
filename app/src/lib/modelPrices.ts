/**
 * Display text for the /model picker's prices. Prices stay the bridge's exact decimal
 * strings: they are trimmed as strings, never parsed to float, so "0.075" shows as
 * "$0.075" and not "$0.07500000000000001".
 */
import type { ModelChoice, ModelPricing } from './protocol';

/** "5" → "$5", "0.50" → "$0.5", "007.10" → "$7.1", "0" → "$0". Not a decimal → null. */
export function formatUsd(v: string | null): string | null {
  if (v === null) return null;
  const m = /^(\d+)(?:\.(\d+))?$/.exec(v);
  if (!m) return null;
  const whole = m[1].replace(/^0+(?=\d)/, '');
  const frac = (m[2] ?? '').replace(/0+$/, '');
  return `$${whole}${frac ? `.${frac}` : ''}`;
}

const isZero = (v: string) => /^0+(\.0+)?$/.test(v);

const PROVIDERS: Record<string, string> = { openrouter: 'OpenRouter', 'ollama-cloud': 'Ollama Cloud' };

/** Readable provider name; one the app doesn't know shows as sent. */
export function providerLabel(provider: string | null): string | null {
  if (provider === null) return null;
  return PROVIDERS[provider] ?? provider;
}

/** "$5 in · $25 out / 1M tokens · cache $0.5 read", or "Price unknown — <note>". */
export function priceText(m: Pick<ModelChoice, 'price' | 'priceNote'>): string {
  const p = m.price;
  if (!p) return m.priceNote ? `Price unknown — ${m.priceNote}` : 'Price unknown';
  let s = `${formatUsd(p.input)} in · ${formatUsd(p.output)} out / 1M tokens`;
  if (p.cacheRead !== null) s += ` · cache ${formatUsd(p.cacheRead)} read`;
  if (p.request !== null && !isZero(p.request)) s += ` · ${formatUsd(p.request)}/request`;
  return s;
}

/** Local date/time for an ISO timestamp; null when it doesn't parse. */
export function formatFetchedAt(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** The basis note under the list. */
export function pricingNote(pricing: ModelPricing | null): string {
  if (!pricing) return 'Prices unavailable from this bridge.';
  const parts = [pricing.label ?? pricing.basis ?? 'List price'];
  const at = formatFetchedAt(pricing.fetchedAt);
  parts.push(at ? `as of ${at}` : 'fetch time unknown');
  parts.push(`${pricing.unknown} without a price`);
  return parts.join(' · ');
}

export type ModelRow = {
  key: string;
  /** null = Box default (clears the session override). */
  id: string | null;
  title: string;
  sub: string | null;
  price: string;
  a11y: string;
};

function describe(m: ModelChoice): { sub: string | null; price: string; a11yParts: string[] } {
  const provider = providerLabel(m.provider);
  const root = m.root && m.root !== m.id ? m.root : null;
  const sub = [provider, root].filter(Boolean).join(' · ') || null;
  const price = priceText(m);
  return { sub, price, a11yParts: [provider ?? 'provider unknown', ...(root ? [`model ${root}`] : []), m.price ? price : 'price unknown'] };
}

/** Box default first, then every non-default model in the order received. */
export function modelRows(models: ModelChoice[]): ModelRow[] {
  const def = models.find((m) => m.isDefault);
  const rows: ModelRow[] = [];
  if (def) {
    const d = describe(def);
    rows.push({
      key: '__default',
      id: null,
      title: 'Box default',
      sub: [def.id, d.sub].filter(Boolean).join(' · '),
      price: d.price,
      a11y: ['Box default', def.id, ...d.a11yParts].join(', '),
    });
  } else {
    rows.push({ key: '__default', id: null, title: 'Box default', sub: null, price: '', a11y: 'Box default' });
  }
  models.forEach((m, i) => {
    if (m.isDefault) return;
    const d = describe(m);
    rows.push({ key: `${i}:${m.id}`, id: m.id, title: m.id, sub: d.sub, price: d.price, a11y: [m.id, ...d.a11yParts].join(', ') });
  });
  return rows;
}
