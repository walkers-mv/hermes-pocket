/**
 * R1 (fix round 2) end to end: bridge-shaped approval cards → parseCard → CardView.
 * Two fixtures, both the bridge's own output (cards/model.py approval_card() + the
 * pipeline's text), one card per length, each command ending in a unique END<n> tail:
 *   - bridge-approval-cards.json: the pre-fix bridge (fallback clipped at 1200, Allow up
 *     to 1800): the R1 trap, kept as a regression case for older bridges.
 *   - bridge-approval-cards-fix2.json: bridge fix2 (bridge/tests/fixtures/approval_cards.json):
 *     one 1800 limit for body and fallback; Allow only when complete and ≤1800. The native card must show the STRUCTURED
 * command whole (its last characters included), never the shorter fallback text, and
 * enable Approve only for a complete command that is on screen and that the bridge offers.
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import { parseCard } from '@/lib/cards';
import { CardView, type ApprovalProps } from '../CardView';
import preFix from './fixtures/bridge-approval-cards.json';
import fix2 from './fixtures/bridge-approval-cards-fix2.json';

jest.mock('react-native-webview', () => ({ WebView: () => null }));

const LENGTHS = [1199, 1200, 1201, 1799, 1800, 1801, 3999, 4000, 4001] as const;
const FIXTURES = [
  { name: 'pre-fix bridge', cards: preFix as Record<string, unknown>, fallbackWholeUpTo: 1200 },
  { name: 'fix2 bridge', cards: fix2 as Record<string, unknown>, fallbackWholeUpTo: 1800 },
];
const CASES = FIXTURES.flatMap((f) => LENGTHS.map((n) => [f.name, n, f] as const));
const fixture = preFix as Record<string, unknown>;

const props = (): ApprovalProps => ({ local: { phase: 'idle' }, answer: undefined, runLive: true, onAnswer: jest.fn() });

describe.each(CASES)('%s card, command of %i chars', (_name, n, f) => {
  const raw = f.cards[String(n)] as { approval: { command: string; command_complete: boolean; description: string }; actions: { id: string }[]; text: string };
  const card = parseCard(raw)!;
  const stored = raw.approval.command;
  const offered = raw.actions.some((a) => a.id === 'once');

  it('fixture sanity: the bridge stores ≤4000; the fallback holds the whole command only up to its limit', () => {
    expect(stored.length).toBe(Math.min(n, 4000));
    expect(raw.approval.command_complete).toBe(n <= 4000);
    expect(card.text.includes(`END${n}`)).toBe(n <= f.fallbackWholeUpTo); // above that it's clipped/omitted: R1's trap
  });

  it('shows the structured command whole, including its last characters; never the fallback text', async () => {
    await render(<CardView card={card} baseUrl={null} online onAction={jest.fn()} approval={props()} />);
    const shown = screen.getByTestId('approval-command');
    expect(shown.props.children).toBe(stored);
    if (n <= 4000) expect(String(shown.props.children).endsWith(`END${n}`)).toBe(true);
    else expect(String(shown.props.children).endsWith(`END${n}`)).toBe(false);
    if (raw.approval.description.trim()) expect(screen.getByTestId('approval-description')).toHaveTextContent(raw.approval.description.trim());
    expect(screen.queryByText(card.text)).toBeNull();
    expect(screen.queryByText(/Answer it in an app/)).toBeNull();
  });

  it('Approve only for a complete command the bridge offers; Deny always', async () => {
    const p = props();
    await render(<CardView card={card} baseUrl={null} online onAction={jest.fn()} approval={p} />);
    const once = screen.queryByTestId('approval-once');
    if (n <= 4000 && offered) {
      expect(once!.props.accessibilityState.disabled).toBe(false);
      await fireEvent.press(once!);
      expect(p.onAnswer).toHaveBeenCalledWith('once');
    } else if (once) {
      expect(once.props.accessibilityState.disabled).toBe(true);
      await fireEvent.press(once);
      expect(p.onAnswer).not.toHaveBeenCalledWith('once');
    }
    if (n > 4000) {
      expect(once?.props.accessibilityState.disabled ?? true).toBe(true);
      expect(screen.getByTestId('approval-incomplete')).toHaveTextContent('The full command isn’t available. Open the chat or deny.');
    }
    await fireEvent.press(screen.getByTestId('approval-deny'));
    expect(p.onAnswer).toHaveBeenCalledWith('deny');
  });
});

describe('the structured command must be what is shown', () => {
  it('a card whose once button survives but whose command is cut (4001) never enables Approve', async () => {
    const raw = fixture['4001'] as Record<string, unknown> & { actions: unknown[] };
    // Worst case: an app-side bug or a hostile relay adds the once button back.
    const forged = {
      ...raw,
      actions: [
        { id: 'once', label: 'Allow once', action: { type: 'approve', approval: 'run_1', approval_id: '0123456789abcdef0123456789abcdef', choice: 'once' } },
        ...raw.actions,
      ],
    };
    const p = props();
    await render(<CardView card={parseCard(forged)!} baseUrl={null} online onAction={jest.fn()} approval={p} />);
    await fireEvent.press(screen.getByTestId('approval-once'));
    expect(p.onAnswer).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------ N2: Deny always

describe('N2: a bound approval always offers Deny', () => {
  type Raw = Record<string, unknown> & { actions: { id: string }[]; approval: Record<string, unknown> };
  const from = (n: number, actions: (a: Raw['actions']) => unknown[]) => {
    const raw = (fix2 as Record<string, unknown>)[String(n)] as Raw;
    return parseCard({ ...raw, actions: actions(raw.actions) })!;
  };

  it.each([
    ['empty actions, complete command', 1200, () => []],
    ['empty actions, cut command (4001)', 4001, () => []],
    ['missing actions', 1800, () => undefined as unknown as unknown[]],
    ['once only (upstream choices left out deny)', 1200, (a: Raw['actions']) => a.filter((b) => b.id === 'once')],
    ['deny-only fixture with its deny dropped, incomplete command', 4001, (a: Raw['actions']) => a.filter((b) => b.id === 'once')],
  ])('%s: still bound, Deny rendered and answers', async (_n, n, actions) => {
    const card = from(n, actions);
    expect(card.approval).toMatchObject({ runId: expect.any(String), approvalId: expect.any(String) });
    const p = props();
    await render(<CardView card={card} baseUrl={null} online onAction={jest.fn()} approval={p} />);
    const deny = screen.getByTestId('approval-deny');
    expect(deny.props.accessibilityState.disabled).toBe(false);
    await fireEvent.press(deny);
    expect(p.onAnswer).toHaveBeenCalledWith('deny');
  });

  it('no offered once button → no Approve, even for a complete command', async () => {
    await render(<CardView card={from(1200, () => [])} baseUrl={null} online onAction={jest.fn()} approval={props()} />);
    expect(screen.queryByTestId('approval-once')).toBeNull();
    expect(screen.getByTestId('approval-command').props.children.endsWith('END1200')).toBe(true);
  });

  it('once offered without deny: Approve for a complete shown command, plus Deny', async () => {
    const p = props();
    await render(<CardView card={from(1200, (a) => a.filter((b) => b.id === 'once'))} baseUrl={null} online onAction={jest.fn()} approval={p} />);
    expect(screen.getByTestId('approval-once').props.accessibilityState.disabled).toBe(false);
    expect(screen.getByTestId('approval-deny')).toBeTruthy();
  });

  it('once offered but the command is cut (4001): Approve stays off', async () => {
    const p = props();
    // The bridge never offers once here; forge one (as upstream `choices: ['once']` might) without deny.
    const forgedOnce = (a: Raw['actions']) =>
      a.map((b) => ({ ...b, id: 'once', label: 'Allow once', action: { ...(b as unknown as { action: object }).action, choice: 'once' } }));
    await render(<CardView card={from(4001, forgedOnce)} baseUrl={null} online onAction={jest.fn()} approval={p} />);
    const once = screen.getByTestId('approval-once');
    expect(once.props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(once);
    expect(p.onAnswer).not.toHaveBeenCalled();
  });
});
