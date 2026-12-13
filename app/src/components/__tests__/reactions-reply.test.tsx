/**
 * RX app half: chips in the long-press sheet (hidden without caps), one pill under a
 * reply with a recorded reaction, 👍 is a silent react() and never a send, Yes is one send bound by reply_to, Reply from the
 * long-press sheet sets the quote bar (× clears it), and the ↩ line.
 */
import { useState } from 'react';
import { StyleSheet, Text } from 'react-native';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { ChatItem } from '@/lib/chat';
import { messageActions } from '@/lib/chatSurface';
import type { ReactionKind } from '@/lib/protocol';
import { onChip, useMessageMeta, usePendingAnswers, useQuote } from '@/lib/reactions';
import { QuoteBar } from '../Composer';
import { MessageActionSheet } from '../MessageActions';
import { MessageBubble } from '../MessageBubble';
import { ReactionPill, ReactionRow } from '../Reactions';

jest.mock('react-native-webview', () => ({ WebView: () => null }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('expo-speech', () => ({ speak: jest.fn(), stop: jest.fn(async () => {}), maxSpeechInputLength: 4000 }));
jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('expo-image-picker', () => ({ getPendingResultAsync: jest.fn(async () => null) }));
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));
jest.mock('@/lib/AppContext', () => ({ useApp: () => ({ client: null, health: null, reportError: jest.fn() }) }));
jest.mock('react-native-marked', () => ({
  __esModule: true,
  Renderer: class {
    getKey() {
      return 'k';
    }
  },
  useMarkdown: () => [],
}));

const reply: ChatItem = { id: '1234', role: 'assistant', content: 'Shall I deploy\n now?', status: 'done', tools: [] };
const KINDS: ReactionKind[] = ['up', 'down', 'yes', 'no', 'too_long'];

/** RX-CHIPS: the bubble carries at most one pill; the five chips live in the long-press sheet. */
describe('bubble: no chip row, at most one pill', () => {
  it('a settled reply with no reaction renders zero chips and no pill', async () => {
    await render(<MessageBubble item={reply} onReact={jest.fn()} onLongPress={jest.fn()} />);
    for (const k of KINDS) expect(screen.queryByTestId(`react-${k}`)).toBeNull();
    expect(screen.queryByTestId('chips-1234')).toBeNull();
    expect(screen.queryByTestId('reaction-pill-1234')).toBeNull();
  });

  it('a recorded 👍 renders exactly one pill; tapping it clears through react(…, "up")', async () => {
    const onReact = jest.fn();
    await render(<MessageBubble item={reply} reaction="up" onReact={onReact} />);
    expect(screen.getAllByTestId(/^reaction-pill-/)).toHaveLength(1);
    for (const k of KINDS) expect(screen.queryByTestId(`react-${k}`)).toBeNull();
    const pill = screen.getByTestId('reaction-pill-1234');
    expect(pill).toHaveTextContent('👍');
    expect(pill.props.accessibilityRole).toBe('button');
    expect(pill.props.accessibilityLabel).toMatch(/^Thumbs up/);
    await fireEvent.press(pill);
    expect(onReact).toHaveBeenCalledTimes(1);
    expect(onReact).toHaveBeenCalledWith(reply, 'up');
  });

  it('an answer pill (restored from replies) is display-only', async () => {
    const onReact = jest.fn();
    await render(<MessageBubble item={reply} reaction="yes" onReact={onReact} />);
    expect(screen.getByTestId('reaction-pill-1234')).toHaveTextContent('Yes');
    await fireEvent.press(screen.getByTestId('reaction-pill-1234'));
    expect(onReact).not.toHaveBeenCalled();
  });

  it('no pill without caps, under a streaming reply, or on a user bubble', async () => {
    await render(<MessageBubble item={reply} reaction="up" />);
    expect(screen.queryByTestId('reaction-pill-1234')).toBeNull();
    await render(<MessageBubble item={{ ...reply, status: 'streaming' }} reaction="up" onReact={jest.fn()} />);
    expect(screen.queryByTestId('reaction-pill-1234')).toBeNull();
    await render(<MessageBubble item={{ ...reply, role: 'user', status: 'sent' }} reaction="up" onReact={jest.fn()} />);
    expect(screen.queryByTestId('reaction-pill-1234')).toBeNull();
  });
});

const ACTIONS = messageActions(reply, { busy: false, isLastAssistant: true, canBranch: false, canRetry: false, canReply: true });

describe('sheet: chip row', () => {
  it('long-press opens the sheet with the chips-<id> row above the actions', async () => {
    function Open() {
      const [open, setOpen] = useState<ChatItem | null>(null);
      return (
        <>
          <MessageBubble item={reply} onLongPress={setOpen} onReact={jest.fn()} />
          <MessageActionSheet item={open} actions={ACTIONS} speaking={false} onPick={jest.fn()} onClose={() => setOpen(null)} onReact={jest.fn()} />
        </>
      );
    }
    await render(<Open />);
    expect(screen.queryByTestId('chips-1234')).toBeNull();
    await act(async () => {
      await fireEvent(screen.getByTestId('bubble-1234'), 'longPress');
    });
    const row = screen.getByTestId('chips-1234');
    for (const k of KINDS) {
      const chip = screen.getByTestId(`react-${k}`);
      expect(chip.props.accessibilityRole).toBe('button');
    }
    expect(screen.getByTestId('react-too_long').props.accessibilityLabel).toBe('Too long, ask for a shorter answer');
    expect(row).toHaveTextContent(/👍/);
    expect(screen.getByText('Reply')).toBeTruthy(); // the action list is still there
    // the ⋯ button opens the same sheet
    await act(async () => {
      await fireEvent.press(screen.getByText('Done'));
    });
    expect(screen.queryByTestId('chips-1234')).toBeNull();
    await act(async () => {
      await fireEvent.press(screen.getByTestId('actions-1234'));
    });
    expect(screen.getByTestId('chips-1234')).toBeTruthy();
  });

  it('a chip closes the sheet first, then reacts with its kind', async () => {
    const calls: string[] = [];
    const onClose = jest.fn(() => calls.push('close'));
    const onReact = jest.fn((_it: ChatItem, k: ReactionKind) => calls.push(`react:${k}`));
    await render(<MessageActionSheet item={reply} actions={ACTIONS} speaking={false} onPick={jest.fn()} onClose={onClose} onReact={onReact} />);
    await fireEvent.press(screen.getByTestId('react-yes'));
    expect(calls).toEqual(['close', 'react:yes']);
    expect(onReact).toHaveBeenCalledWith(reply, 'yes');
  });

  it('no row without caps, while streaming, on a user message, or without a Hermes id', async () => {
    const base = { actions: ACTIONS, speaking: false, onPick: jest.fn(), onClose: jest.fn() };
    await render(<MessageActionSheet item={reply} {...base} />);
    expect(screen.queryByTestId('chips-1234')).toBeNull();
    expect(screen.getByText('Reply')).toBeTruthy();
    await render(<MessageActionSheet item={{ ...reply, status: 'streaming' }} {...base} onReact={jest.fn()} />);
    expect(screen.queryByTestId('chips-1234')).toBeNull();
    await render(<MessageActionSheet item={{ ...reply, role: 'user', status: 'sent' }} {...base} onReact={jest.fn()} />);
    expect(screen.queryByTestId('chips-1234')).toBeNull();
    await render(<MessageActionSheet item={{ ...reply, id: 'local_9' }} {...base} onReact={jest.fn()} />);
    expect(screen.queryByTestId('chips-local_9')).toBeNull();
    for (const k of KINDS) expect(screen.queryByTestId(`react-${k}`)).toBeNull();
  });

  it('an answered reply: the sheet row collapses to the filled chip, display-only', async () => {
    const onReact = jest.fn();
    const onClose = jest.fn();
    await render(<MessageActionSheet item={reply} actions={ACTIONS} speaking={false} onPick={jest.fn()} onClose={onClose} reaction="yes" onReact={onReact} />);
    expect(screen.queryByTestId('react-up')).toBeNull();
    await fireEvent.press(screen.getByTestId('react-yes'));
    expect(onReact).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});

/** The screen's wiring, minus the screen: real useMessageMeta + onChip, fake client and sendWith. */
function makeClient() {
  return {
    react: jest.fn(async (_s: string, messageId: number, reaction: ReactionKind) => ({ messageId, reaction, state: 'set' as 'set' | 'cleared' })),
    reactions: jest.fn(async () => ({})),
    replies: jest.fn(async () => ({})),
  };
}

function Harness({ client, sendWith }: { client: ReturnType<typeof makeClient>; sendWith: jest.Mock }) {
  const meta = useMessageMeta(client, 's1', { reactions: true, reply: true }, 0);
  const pending = usePendingAnswers([reply]);
  const [notice, setNotice] = useState<string | null>(null);
  const [open, setOpen] = useState<ChatItem | null>(null);
  const reaction = pending.answers[1234] ?? meta.reactions[1234] ?? null;
  const onReact = (it: ChatItem, k: ReactionKind) =>
    onChip(it, k, { sendWith, react: meta.react, addPendingAnswer: pending.add, notice: setNotice });
  return (
    <>
      <MessageBubble item={reply} reaction={reaction} onReact={onReact} onLongPress={setOpen} />
      <MessageActionSheet
        item={open}
        actions={ACTIONS}
        speaking={false}
        onPick={jest.fn()}
        onClose={() => setOpen(null)}
        reaction={reaction}
        onReact={onReact}
      />
      {notice && <Text>{notice}</Text>}
    </>
  );
}

/** Long-press the reply and tap a chip in the sheet. */
async function pick(kind: ReactionKind) {
  await act(async () => {
    await fireEvent.press(screen.getByTestId('actions-1234'));
  });
  await act(async () => {
    await fireEvent.press(screen.getByTestId(`react-${kind}`));
  });
}

describe('chip taps (sheet → pill)', () => {
  it('👍 calls react() exactly once and never send(); the sheet closes and one pill shows', async () => {
    const client = makeClient();
    const sendWith = jest.fn(() => 'local_1');
    await render(<Harness client={client} sendWith={sendWith} />);
    await waitFor(() => expect(client.reactions).toHaveBeenCalled());
    await pick('up');
    expect(client.react).toHaveBeenCalledTimes(1);
    expect(client.react).toHaveBeenCalledWith('s1', 1234, 'up');
    expect(sendWith).not.toHaveBeenCalled();
    expect(screen.queryByTestId('chips-1234')).toBeNull(); // sheet closed
    expect(screen.getByTestId('reaction-pill-1234')).toHaveTextContent('👍');
  });

  it('tapping the 👍 pill clears it through react()', async () => {
    const client = makeClient();
    client.react
      .mockImplementationOnce(async (_s, messageId, reaction) => ({ messageId, reaction, state: 'set' as const }))
      .mockImplementationOnce(async (_s, messageId, reaction) => ({ messageId, reaction, state: 'cleared' as const }));
    const sendWith = jest.fn(() => 'local_1');
    await render(<Harness client={client} sendWith={sendWith} />);
    await waitFor(() => expect(client.reactions).toHaveBeenCalled());
    await pick('up');
    await act(async () => {
      await fireEvent.press(screen.getByTestId('reaction-pill-1234'));
    });
    expect(client.react).toHaveBeenCalledTimes(2);
    expect(client.react).toHaveBeenLastCalledWith('s1', 1234, 'up');
    expect(screen.queryByTestId('reaction-pill-1234')).toBeNull();
    expect(sendWith).not.toHaveBeenCalled();
  });

  it('a failed react() reverts the optimistic pill', async () => {
    const client = makeClient();
    let fail: (e: Error) => void = () => {};
    client.react.mockImplementationOnce(() => new Promise((_r, rej) => (fail = rej)));
    await render(<Harness client={client} sendWith={jest.fn()} />);
    await waitFor(() => expect(client.reactions).toHaveBeenCalled());
    await pick('down');
    expect(screen.getByTestId('reaction-pill-1234')).toHaveTextContent('👎');
    await act(async () => fail(new Error('offline')));
    expect(screen.queryByTestId('reaction-pill-1234')).toBeNull();
    expect(screen.getByText(/Couldn’t save that reaction/)).toBeTruthy();
  });

  it('Yes calls send() once with reply_to bound to that message, and no react()', async () => {
    const client = makeClient();
    const sendWith = jest.fn(() => 'local_1');
    await render(<Harness client={client} sendWith={sendWith} />);
    await waitFor(() => expect(client.reactions).toHaveBeenCalled());
    await pick('yes');
    expect(sendWith).toHaveBeenCalledTimes(1);
    expect(sendWith).toHaveBeenCalledWith('Yes', { replyTo: { messageId: 1234, snippet: 'Shall I deploy now?' } });
    expect(client.react).not.toHaveBeenCalled();
    expect(screen.getByTestId('reaction-pill-1234')).toHaveTextContent('Yes');
    // reopening the sheet: the row is collapsed to the answer
    await act(async () => {
      await fireEvent.press(screen.getByTestId('actions-1234'));
    });
    expect(screen.queryByTestId('react-up')).toBeNull();
    expect(screen.getByTestId('react-yes').props.accessibilityState).toMatchObject({ selected: true, disabled: true });
  });

  it('Too long sends the fixed text', async () => {
    const sendWith = jest.fn(() => 'local_1');
    await render(<Harness client={makeClient()} sendWith={sendWith} />);
    await pick('too_long');
    expect(sendWith).toHaveBeenCalledWith('Too long — be more concise', { replyTo: { messageId: 1234, snippet: 'Shall I deploy now?' } });
  });

  it('an answer that can’t send now leaves no pill and says why', async () => {
    const sendWith = jest.fn(() => null);
    await render(<Harness client={makeClient()} sendWith={sendWith} />);
    await pick('no');
    expect(screen.queryByTestId('reaction-pill-1234')).toBeNull();
    expect(screen.getByText(/Can’t answer while offline/)).toBeTruthy();
    await act(async () => {
      await fireEvent.press(screen.getByTestId('actions-1234'));
    });
    expect(screen.getByTestId('react-up')).toBeTruthy(); // full row again
  });
});

function ReplyHarness({ canReply }: { canReply: boolean }) {
  const q = useQuote([reply]);
  const [open, setOpen] = useState<ChatItem | null>(reply);
  const actions = messageActions(reply, { busy: false, isLastAssistant: true, canBranch: false, canRetry: false, canReply });
  return (
    <>
      <MessageActionSheet
        item={open}
        actions={actions}
        speaking={false}
        onPick={(key, it) => {
          setOpen(null);
          if (key === 'reply') q.setQuote({ messageId: 1234, role: it.role, snippet: 'Shall I deploy now?' });
        }}
        onClose={() => setOpen(null)}
      />
      {q.quote && <QuoteBar quote={q.quote} onCancel={q.cancel} />}
    </>
  );
}

describe('Reply from the sheet', () => {
  it('Reply is first; picking it sets the quote bar; × clears it', async () => {
    await render(<ReplyHarness canReply />);
    expect(screen.getByText('Hermes’s message')).toBeTruthy();
    const rows = screen.getAllByText(/^(Reply|Copy|Select text|Share|Read aloud)$/).map((t) => t.props.children);
    expect(rows).toEqual(['Reply', 'Copy', 'Select text', 'Share', 'Read aloud']);
    await act(async () => {
      await fireEvent.press(screen.getByText('Reply'));
    });
    expect(screen.getByTestId('quote-bar')).toHaveTextContent(/Replying to Hermes/);
    expect(screen.getByTestId('quote-bar')).toHaveTextContent(/Shall I deploy now\?/);
    await act(async () => {
      await fireEvent.press(screen.getByTestId('quote-cancel'));
    });
    expect(screen.queryByTestId('quote-bar')).toBeNull();
  });

  it('no Reply without the cap', async () => {
    await render(<ReplyHarness canReply={false} />);
    expect(screen.queryByText('Reply')).toBeNull();
  });
});

describe('↩ line', () => {
  const sent: ChatItem = { id: '1300', role: 'user', content: 'Yes', status: 'sent', tools: [] };
  it('renders when replies() maps the bubble', async () => {
    await render(<MessageBubble item={sent} replyLine="Shall I deploy now?" />);
    expect(screen.getByTestId('reply-line-1300')).toHaveTextContent('↩ Shall I deploy now?');
  });
  it('absent mapping renders nothing', async () => {
    await render(<MessageBubble item={sent} />);
    expect(screen.queryByTestId('reply-line-1300')).toBeNull();
    expect(screen.queryByText(/↩/)).toBeNull();
  });
});

/** RX-PILLS: compact visual pills, 44dp tap target kept by hitSlop. */
describe('chip sizing', () => {
  it('every chip (emoji and text alike) is a 36-tall full-radius pill with a hitSlop', async () => {
    await render(<ReactionRow item={reply} reaction={null} onReact={jest.fn()} onClose={jest.fn()} />);
    for (const k of KINDS) {
      const chip = screen.getByTestId(`react-${k}`);
      const style = StyleSheet.flatten(chip.props.style);
      expect(style).toEqual(expect.objectContaining({ minHeight: 36, minWidth: 44, borderRadius: 999, paddingVertical: 0, paddingHorizontal: 14 }));
      expect(style.height).toBeUndefined();
      expect(chip.props.hitSlop).toEqual({ top: 4, bottom: 4 });
    }
  });

  it('the recorded pill stays compact (28) with a full radius', async () => {
    await render(<ReactionPill item={reply} reaction="up" onReact={jest.fn()} />);
    const target = screen.getByTestId('reaction-pill-1234');
    const inner = target.children[0];
    if (typeof inner === 'string') throw new Error('expected the pill view');
    const pill = StyleSheet.flatten(inner.props.style);
    expect(pill).toEqual(expect.objectContaining({ minHeight: 28, borderRadius: 999 }));
  });
});
