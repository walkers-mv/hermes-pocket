/**
 * W2-A1 components: the native approval card (once/deny only, sending,
 * resolved, expired), the context meter (hidden when null), tool-scope badges,
 * the long-press sheet per role, and the trace sheet.
 */
import { StyleSheet } from 'react-native';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { parseCard } from '@/lib/cards';
import type { ChatItem } from '@/lib/chat';
import { messageActions, parseContext } from '@/lib/chatSurface';
import { CardView, type ApprovalProps } from '../CardView';
import { ContextMeter, ToolScopeBadges } from '../ContextMeter';
import { MessageActionSheet, TraceSheet } from '../MessageActions';
import { MessageBubble } from '../MessageBubble';

jest.mock('react-native-webview', () => ({ WebView: () => null }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('expo-speech', () => ({ speak: jest.fn(), stop: jest.fn(async () => {}), maxSpeechInputLength: 4000 }));
jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('react-native-marked', () => ({
  __esModule: true,
  Renderer: class {
    getKey() {
      return 'k';
    }
  },
  useMarkdown: () => [],
}));

const card = parseCard({
  v: 1,
  id: 'c_ap_0123456789abcd',
  kind: 'approval',
  author: 'bridge',
  actions: [
    { id: 'once', label: 'Allow once', action: { type: 'approve', approval: 'run_abc', approval_id: '0123456789abcdef0123456789abcdef', choice: 'once' } },
    { id: 'session', label: 'Allow for this chat', action: { type: 'approve', approval: 'run_abc', approval_id: '0123456789abcdef0123456789abcdef', choice: 'session' } },
    { id: 'deny', label: 'Deny', action: { type: 'approve', approval: 'run_abc', approval_id: '0123456789abcdef0123456789abcdef', choice: 'deny' } },
  ],
  text: 'Approval needed: Delete a folder — rm -rf x. Answer it in an app that supports approvals; unanswered means denied.',
  // F1/F2: the bridge's structured command is what makes Approve possible; the text is display-only.
  approval: { command: 'rm -rf x', description: 'Delete a folder', command_complete: true },
  render: { url: '/c/tok/', height: 180 },
})!;

const props = (over: Partial<ApprovalProps> = {}): ApprovalProps => ({
  local: { phase: 'idle' },
  answer: undefined,
  runLive: true,
  onAnswer: jest.fn(),
  ...over,
});

describe('approval card in chat', () => {
  it('renders natively with Approve once / Deny only, and posts the choice', async () => {
    const p = props();
    await render(<CardView card={card} baseUrl="https://box" online onAction={jest.fn()} approval={p} />);
    expect(screen.getByText('Approve once')).toBeTruthy();
    expect(screen.getByText('Deny')).toBeTruthy();
    expect(screen.queryByText(/for this chat|always/i)).toBeNull();
    // R1: the structured fields, never the (clipped) fallback text.
    expect(screen.getByTestId('approval-description')).toHaveTextContent('Delete a folder');
    expect(screen.getByTestId('approval-command')).toHaveTextContent('rm -rf x');
    expect(screen.queryByText(/Answer it in an app/)).toBeNull();
    await fireEvent.press(screen.getByTestId('approval-once'));
    expect(p.onAnswer).toHaveBeenCalledWith('once');
  });

  it('F1/F2: a card with only fallback text (no structured command) offers Deny, never Approve, and says why', async () => {
    const legacy = parseCard({
      v: 1,
      id: 'c_ap_legacy0000000',
      kind: 'approval',
      author: 'bridge',
      actions: [
        { id: 'once', label: 'Allow once', action: { type: 'approve', approval: 'run_abc', approval_id: '0123456789abcdef0123456789abcdef', choice: 'once' } },
        { id: 'deny', label: 'Deny', action: { type: 'approve', approval: 'run_abc', approval_id: '0123456789abcdef0123456789abcdef', choice: 'deny' } },
      ],
      text: 'Approval needed: Delete a folder — rm -rf x. Answer it in an app that supports approvals; unanswered means denied.',
    })!;
    const p = props();
    await render(<CardView card={legacy} baseUrl={null} online onAction={jest.fn()} approval={p} />);
    expect(screen.getByTestId('approval-once').props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(screen.getByTestId('approval-once'));
    expect(p.onAnswer).not.toHaveBeenCalled();
    expect(screen.getByTestId('approval-incomplete')).toHaveTextContent('The full command isn’t available. Open the chat or deny.');
    await fireEvent.press(screen.getByTestId('approval-deny'));
    expect(p.onAnswer).toHaveBeenCalledWith('deny');
  });

  it.each([
    ['description only', { command: '', description: 'Update the application' }],
    ['whitespace command', { command: '   ', description: '' }],
    ['cut command (bridge says incomplete)', { command: 'rm -rf /tmp/a', description: '', command_complete: false }],
  ])('F1/F2: %s → Deny only', async (_n, approval) => {
    const c = parseCard({
      v: 1,
      id: 'c_ap_desc00000000',
      kind: 'approval',
      author: 'bridge',
      actions: [
        { id: 'once', label: 'Allow once', action: { type: 'approve', approval: 'run_abc', approval_id: '0123456789abcdef0123456789abcdef', choice: 'once' } },
        { id: 'deny', label: 'Deny', action: { type: 'approve', approval: 'run_abc', approval_id: '0123456789abcdef0123456789abcdef', choice: 'deny' } },
      ],
      text: 'Approval needed: Update the application. Answer it in an app that supports approvals; unanswered means denied.',
      approval,
    })!;
    const p = props();
    await render(<CardView card={c} baseUrl={null} online onAction={jest.fn()} approval={p} />);
    await fireEvent.press(screen.getByTestId('approval-once'));
    expect(p.onAnswer).not.toHaveBeenCalled();
    expect(screen.getByTestId('approval-deny').props.accessibilityState.disabled).toBe(false);
  });

  it('sending: buttons off', async () => {
    const p = props({ local: { phase: 'sending', choice: 'deny' } });
    await render(<CardView card={card} baseUrl="https://box" online onAction={jest.fn()} approval={p} />);
    expect(screen.getByTestId('approval-status').props.children).toBe('Sending…');
    await fireEvent.press(screen.getByTestId('approval-once'));
    expect(p.onAnswer).not.toHaveBeenCalled();
  });

  it('resolved: no buttons, the outcome shown', async () => {
    await render(<CardView card={card} baseUrl={null} online onAction={jest.fn()} approval={props({ local: { phase: 'answered', choice: 'once' } })} />);
    expect(screen.queryByTestId('approval-once')).toBeNull();
    expect(screen.getByTestId('approval-status').props.children).toBe('Approved once');
  });

  it('resolved elsewhere via approval.responded', async () => {
    await render(<CardView card={card} baseUrl={null} online onAction={jest.fn()} approval={props({ answer: 'deny' })} />);
    expect(screen.getByTestId('approval-status').props.children).toBe('Denied');
  });

  it('expired: the run ended unanswered', async () => {
    await render(<CardView card={card} baseUrl={null} online onAction={jest.fn()} approval={props({ runLive: false })} />);
    expect(screen.queryByTestId('approval-deny')).toBeNull();
    expect(screen.getByTestId('approval-status').props.children).toMatch(/Expired/);
  });

  it('offline: buttons off, says why', async () => {
    const p = props();
    await render(<CardView card={card} baseUrl={null} online={false} onAction={jest.fn()} approval={p} />);
    await fireEvent.press(screen.getByTestId('approval-deny'));
    expect(p.onAnswer).not.toHaveBeenCalled();
    expect(screen.getByTestId('approval-status').props.children).toMatch(/Offline/);
  });

  it('MessageBubble wires the chat’s approval context to the card', async () => {
    const onAnswer = jest.fn();
    const item: ChatItem = { id: 'm1', role: 'assistant', content: '', status: 'streaming', tools: [], cards: [card] };
    await render(
      <MessageBubble
        item={item}
        online
        approvals={{ locals: {}, answers: undefined, runId: 'run_abc', busy: true, allCards: [card], onAnswer }}
      />,
    );
    await fireEvent.press(screen.getByTestId('approval-deny'));
    expect(onAnswer).toHaveBeenCalledWith(card, 'deny');
  });

  it('a dropped stream keeps the card answerable (the run waits on the box); a finished run expires it', async () => {
    const onAnswer = jest.fn();
    const ctx = { locals: {}, answers: undefined, runId: 'run_abc', busy: false, allCards: [card], onAnswer };
    const lost: ChatItem = { id: 'm1', role: 'assistant', content: '', status: 'error', retryable: true, tools: [], cards: [card] };
    await render(<MessageBubble item={lost} online approvals={ctx} />);
    await fireEvent.press(screen.getByTestId('approval-once'));
    expect(onAnswer).toHaveBeenCalledWith(card, 'once');
    const done: ChatItem = { ...lost, status: 'done', retryable: undefined };
    await render(<MessageBubble item={done} online approvals={ctx} />);
    expect(screen.queryByTestId('approval-once')).toBeNull();
    expect(screen.getByTestId('approval-status').props.children).toMatch(/Expired/);
  });
});

describe('context meter and tool scope', () => {
  it('hidden when the bridge has no number', async () => {
    await render(<ContextMeter context={null} />);
    expect(screen.queryByTestId('context-meter')).toBeNull();
    await render(<ContextMeter context={parseContext({ percent: null })} />);
    expect(screen.queryByTestId('context-meter')).toBeNull();
  });

  it('shows the percent and names it for screen readers', async () => {
    await render(<ContextMeter context={parseContext({ percent: 72, used_tokens: 92_000, context_window: 128_000 })} />);
    expect(screen.getByText('72%')).toBeTruthy();
    expect(screen.getByLabelText('Context 72% full (92k of 128k tokens)')).toBeTruthy();
  });

  it('badges show enabled toolsets; hidden with no data', async () => {
    await render(<ToolScopeBadges toolsets={null} onPress={jest.fn()} />);
    expect(screen.queryByTestId('tool-scope')).toBeNull();
    const onPress = jest.fn();
    await render(
      <ToolScopeBadges
        toolsets={[
          { name: 'terminal', label: 'Terminal', description: null, enabled: true },
          { name: 'browser', label: 'Browser', description: null, enabled: false },
        ]}
        onPress={onPress}
      />,
    );
    expect(screen.getByText('Terminal')).toBeTruthy();
    expect(screen.queryByText('Browser')).toBeNull();
    await fireEvent.press(screen.getByTestId('tool-scope'));
    expect(onPress).toHaveBeenCalled();
  });

  it('RX-PILLS: long labels wrap instead of clipping; every badge and +N render; truncation stays inside the pill', async () => {
    const long = ['Web Search and Extraction', 'Browser Automation Suite', 'Terminal and Processes', 'Image Generation', 'Memory'];
    await render(
      <ToolScopeBadges
        toolsets={long.map((label, i) => ({ name: `t${i}`, label, description: null, enabled: true }))}
        onPress={jest.fn()}
      />,
    );
    const strip = StyleSheet.flatten(screen.getByTestId('tool-scope').props.style);
    expect(strip.flexWrap).toBe('wrap');
    expect(strip.flexDirection).toBe('row');
    for (const label of long.slice(0, 3)) {
      const text = screen.getByText(label);
      expect(text.props.numberOfLines).toBe(1);
      expect(text.props.ellipsizeMode).toBe('tail');
      expect(StyleSheet.flatten(text.props.style)).toEqual(expect.objectContaining({ flexShrink: 1, minWidth: 0 }));
    }
    expect(screen.queryByText('Image Generation')).toBeNull();
    expect(screen.getByText('+2')).toBeTruthy();
    expect(screen.getByLabelText(/Tools: 5 toolsets on/)).toBeTruthy();
  });
});

describe('long-press sheet', () => {
  const ctx = { busy: false, isLastAssistant: true, canBranch: true, canRetry: true };
  const user: ChatItem = { id: '3', role: 'user', content: 'hi', status: 'sent', tools: [] };
  const reply: ChatItem = { id: '4', role: 'assistant', content: 'yo', status: 'done', tools: [] };

  it('a user message offers Edit & resend and Branch, not Regenerate or Trace', async () => {
    await render(<MessageActionSheet item={user} actions={messageActions(user, ctx)} speaking={false} onPick={jest.fn()} onClose={jest.fn()} />);
    for (const l of ['Copy', 'Select text', 'Share', 'Read aloud', 'Edit & resend', 'Branch from here', 'Remember this', 'Save as skill']) {
      expect(screen.getByText(l)).toBeTruthy();
    }
    expect(screen.queryByText('Regenerate…')).toBeNull();
    expect(screen.queryByText('Trace')).toBeNull();
  });

  it('a reply offers Regenerate and Trace; picking closes the sheet and passes the item', async () => {
    const onPick = jest.fn();
    const onClose = jest.fn();
    await render(<MessageActionSheet item={reply} actions={messageActions(reply, ctx)} speaking={false} onPick={onPick} onClose={onClose} />);
    expect(screen.queryByText('Edit & resend')).toBeNull();
    await fireEvent.press(screen.getByText('Regenerate…'));
    expect(onClose).toHaveBeenCalled();
    expect(onPick).toHaveBeenCalledWith('regenerate', reply);
  });

  it('Read aloud flips to Stop while speaking', async () => {
    await render(<MessageActionSheet item={reply} actions={['speak']} speaking onPick={jest.fn()} onClose={jest.fn()} />);
    expect(screen.getByText('Stop reading')).toBeTruthy();
  });

  it('a settled reply has a ⋯ button that opens the sheet (selectable text eats long-press on Android)', async () => {
    const onLongPress = jest.fn();
    await render(<MessageBubble item={reply} onLongPress={onLongPress} />);
    await fireEvent.press(screen.getByTestId('actions-4'));
    expect(onLongPress).toHaveBeenCalledWith(reply);
  });
});

describe('trace sheet', () => {
  it('loads raw history for the reply and shows calls, args and reasoning', async () => {
    const request = jest.fn(async () => ({
      data: [
        { id: 3, role: 'user', content: 'q' },
        { id: 4, role: 'assistant', content: 'done', reasoning: 'think', tool_calls: [{ function: { name: 'terminal', arguments: '{"command":"ls"}' } }] },
      ],
    }));
    const reply: ChatItem = { id: '4', role: 'assistant', content: 'done', status: 'done', tools: [] };
    await render(<TraceSheet target={reply} client={{ request }} sessionId="s1" onClose={jest.fn()} />);
    await waitFor(() => expect(screen.getByText('Call · terminal')).toBeTruthy());
    expect(request).toHaveBeenCalledWith('/sessions/s1/messages');
    expect(screen.getByText('think')).toBeTruthy();
    expect(screen.getByText('{\n  "command": "ls"\n}')).toBeTruthy();
    await act(async () => {});
  });
});
