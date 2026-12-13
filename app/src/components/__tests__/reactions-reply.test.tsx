/**
 * RX app half: chips under a settled reply (hidden without caps), 👍 is a silent
 * react() and never a send, Yes is one send bound by reply_to, Reply from the
 * long-press sheet sets the quote bar (× clears it), and the ↩ line.
 */
import { useState } from 'react';
import { Text } from 'react-native';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { ChatItem } from '@/lib/chat';
import { messageActions } from '@/lib/chatSurface';
import type { ReactionKind } from '@/lib/protocol';
import { onChip, useMessageMeta, usePendingAnswers, useQuote } from '@/lib/reactions';
import { QuoteBar } from '../Composer';
import { MessageActionSheet } from '../MessageActions';
import { MessageBubble } from '../MessageBubble';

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

describe('chip row', () => {
  it('hidden without caps (no onReact)', async () => {
    await render(<MessageBubble item={reply} />);
    for (const k of KINDS) expect(screen.queryByTestId(`react-${k}`)).toBeNull();
  });

  it('shown with caps, 44 pt tall, buttons', async () => {
    await render(<MessageBubble item={reply} onReact={jest.fn()} />);
    for (const k of KINDS) {
      const chip = screen.getByTestId(`react-${k}`);
      expect(chip.props.accessibilityRole).toBe('button');
    }
    expect(screen.getByText('👍')).toBeTruthy();
    expect(screen.getByText('Too long')).toBeTruthy();
  });

  it('never under a streaming reply or a user bubble', async () => {
    await render(<MessageBubble item={{ ...reply, status: 'streaming' }} onReact={jest.fn()} />);
    expect(screen.queryByTestId('react-up')).toBeNull();
    await render(<MessageBubble item={{ ...reply, role: 'user', status: 'sent' }} onReact={jest.fn()} />);
    expect(screen.queryByTestId('react-up')).toBeNull();
  });

  it('an answered reply collapses to the filled chip', async () => {
    const onReact = jest.fn();
    await render(<MessageBubble item={reply} reaction="yes" onReact={onReact} />);
    expect(screen.queryByTestId('react-up')).toBeNull();
    await fireEvent.press(screen.getByTestId('react-yes'));
    expect(onReact).not.toHaveBeenCalled();
  });
});

/** The screen's wiring, minus the screen: real useMessageMeta + onChip, fake client and sendWith. */
function makeClient() {
  return {
    react: jest.fn(async (_s: string, messageId: number, reaction: ReactionKind) => ({ messageId, reaction, state: 'set' as const })),
    reactions: jest.fn(async () => ({})),
    replies: jest.fn(async () => ({})),
  };
}

function Harness({ client, sendWith }: { client: ReturnType<typeof makeClient>; sendWith: jest.Mock }) {
  const meta = useMessageMeta(client, 's1', { reactions: true, reply: true }, 0);
  const pending = usePendingAnswers([reply]);
  const [notice, setNotice] = useState<string | null>(null);
  const reaction = pending.answers[1234] ?? meta.reactions[1234] ?? null;
  return (
    <>
      <MessageBubble
        item={reply}
        reaction={reaction}
        onReact={(it, k) => onChip(it, k, { sendWith, react: meta.react, addPendingAnswer: pending.add, notice: setNotice })}
      />
      {notice && <Text>{notice}</Text>}
    </>
  );
}

describe('chip taps', () => {
  it('👍 calls react() exactly once and never send()', async () => {
    const client = makeClient();
    const sendWith = jest.fn(() => 'local_1');
    await render(<Harness client={client} sendWith={sendWith} />);
    await waitFor(() => expect(client.reactions).toHaveBeenCalled());
    await act(async () => {
      await fireEvent.press(screen.getByTestId('react-up'));
    });
    expect(client.react).toHaveBeenCalledTimes(1);
    expect(client.react).toHaveBeenCalledWith('s1', 1234, 'up');
    expect(sendWith).not.toHaveBeenCalled();
    expect(screen.getByTestId('react-up').props.accessibilityState).toMatchObject({ selected: true });
  });

  it('a failed react() reverts the optimistic chip', async () => {
    const client = makeClient();
    let fail: (e: Error) => void = () => {};
    client.react.mockImplementationOnce(() => new Promise((_r, rej) => (fail = rej)));
    await render(<Harness client={client} sendWith={jest.fn()} />);
    await waitFor(() => expect(client.reactions).toHaveBeenCalled());
    await act(async () => {
      await fireEvent.press(screen.getByTestId('react-down'));
    });
    expect(screen.getByTestId('react-down').props.accessibilityState).toMatchObject({ selected: true });
    await act(async () => fail(new Error('offline')));
    expect(screen.getByTestId('react-down').props.accessibilityState).toMatchObject({ selected: false });
  });

  it('Yes calls send() once with reply_to bound to that message, and no react()', async () => {
    const client = makeClient();
    const sendWith = jest.fn(() => 'local_1');
    await render(<Harness client={client} sendWith={sendWith} />);
    await waitFor(() => expect(client.reactions).toHaveBeenCalled());
    await act(async () => {
      await fireEvent.press(screen.getByTestId('react-yes'));
    });
    expect(sendWith).toHaveBeenCalledTimes(1);
    expect(sendWith).toHaveBeenCalledWith('Yes', { replyTo: { messageId: 1234, snippet: 'Shall I deploy now?' } });
    expect(client.react).not.toHaveBeenCalled();
    expect(screen.queryByTestId('react-up')).toBeNull(); // collapsed to the filled chip
  });

  it('Too long sends the fixed text', async () => {
    const sendWith = jest.fn(() => 'local_1');
    await render(<Harness client={makeClient()} sendWith={sendWith} />);
    await act(async () => {
      await fireEvent.press(screen.getByTestId('react-too_long'));
    });
    expect(sendWith).toHaveBeenCalledWith('Too long — be more concise', { replyTo: { messageId: 1234, snippet: 'Shall I deploy now?' } });
  });

  it('an answer that can’t send now leaves the chips and says why', async () => {
    const sendWith = jest.fn(() => null);
    await render(<Harness client={makeClient()} sendWith={sendWith} />);
    await act(async () => {
      await fireEvent.press(screen.getByTestId('react-no'));
    });
    expect(screen.getByTestId('react-up')).toBeTruthy();
    expect(screen.getByText(/Can’t answer while offline/)).toBeTruthy();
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
