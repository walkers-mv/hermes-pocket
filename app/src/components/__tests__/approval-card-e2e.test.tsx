/**
 * R1 (fix round 2) end to end: bridge-shaped approval cards → parseCard → CardView.
 * fixtures/bridge-approval-cards.json is the bridge's own output (cards/model.py
 * approval_card() → CardPipeline.deliver for this app's caps), one card per length, each
 * command ending in a unique `#END<n>` marker. The native card must show the STRUCTURED
 * command whole (its last characters included), never the shorter fallback text, and
 * enable Approve only for a complete command that is on screen and that the bridge offers.
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import { parseCard } from '@/lib/cards';
import { CardView, type ApprovalProps } from '../CardView';
import cards from './fixtures/bridge-approval-cards.json';

jest.mock('react-native-webview', () => ({ WebView: () => null }));

const LENGTHS = [1199, 1200, 1201, 1799, 1800, 1801, 3999, 4000, 4001] as const;
const fixture = cards as Record<string, unknown>;

const props = (): ApprovalProps => ({ local: { phase: 'idle' }, answer: undefined, runLive: true, onAnswer: jest.fn() });

describe.each(LENGTHS)('bridge card, command of %i chars', (n) => {
  const raw = fixture[String(n)] as { approval: { command: string; command_complete: boolean }; actions: { id: string }[]; text: string };
  const card = parseCard(raw)!;
  const stored = raw.approval.command;
  const offered = raw.actions.some((a) => a.id === 'once');

  it('fixture sanity: the bridge stores ≤4000; the fallback text holds the whole command only up to 1200', () => {
    expect(stored.length).toBe(Math.min(n, 4000));
    expect(raw.approval.command_complete).toBe(n <= 4000);
    expect(card.text.includes(`#END${n}`)).toBe(n <= 1200); // above that the fallback is clipped: R1's trap
  });

  it('shows the structured command whole, including its last characters; never the fallback text', async () => {
    await render(<CardView card={card} baseUrl={null} online onAction={jest.fn()} approval={props()} />);
    const shown = screen.getByTestId('approval-command');
    expect(shown.props.children).toBe(stored);
    if (n <= 4000) expect(String(shown.props.children).endsWith(`#END${n}`)).toBe(true);
    expect(screen.getByTestId('approval-description')).toHaveTextContent('Print a long line');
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
