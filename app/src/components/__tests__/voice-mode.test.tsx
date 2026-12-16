/**
 * V3 + V4 voice mode screen: entering (readiness → permission, refuse with reason),
 * the loop over the chat's own send path, background/Stop, and D13: an approval
 * is read aloud, the mic stays closed, and only a TAP on the card answers it.
 * stt.ts (lane voice-ptt) is mocked with the binding interface (src/voice/__mocks__/sttFake.ts).
 */
import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AppState, type AppStateStatus } from 'react-native';
import * as Speech from 'expo-speech';
import { parseCard } from '@/lib/cards';
import type { ChatItem } from '@/lib/chat';
import type { ApprovalContext } from '../MessageBubble';
import { VoiceMode } from '../VoiceMode';
import { lastListen, listens, resetSttFake, sttFake } from '../../voice/__mocks__/sttFake';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest factories can't use import
jest.mock('../../voice/stt', () => require('../../voice/__mocks__/sttFake').sttFake, { virtual: true });
jest.mock('react-native-webview', () => ({ WebView: () => null }));
jest.mock('react-native-safe-area-context', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- jest factories can't use import
  const { View } = require('react-native');
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) };
});
jest.mock('expo-speech', () => ({ speak: jest.fn(), stop: jest.fn(async () => {}), maxSpeechInputLength: 4000 }));
jest.mock('expo-keep-awake', () => ({ useKeepAwake: jest.fn() }));
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));

const cardRaw = {
  v: 1,
  id: 'c_ap_0123456789abcd',
  kind: 'approval',
  author: 'bridge',
  actions: [
    { id: 'once', label: 'Allow once', action: { type: 'approve', approval: 'run_abc', approval_id: '0123456789abcdef0123456789abcdef', choice: 'once' } },
    { id: 'deny', label: 'Deny', action: { type: 'approve', approval: 'run_abc', approval_id: '0123456789abcdef0123456789abcdef', choice: 'deny' } },
  ],
  text: 'Approval needed: Delete a folder — rm -rf x. Answer it in an app that supports approvals; unanswered means denied.',
  // F1/F2: the bridge's structured command is what makes Approve possible; the text is display-only.
  approval: { command: 'rm -rf x', description: 'Delete a folder', command_complete: true },
};
const card = parseCard(cardRaw)!;

const user = (status: ChatItem['status'] = 'sent'): ChatItem => ({ id: 'u1', role: 'user', content: 'clean up', status, tools: [] });
const reply = (status: ChatItem['status'], content = '', cards?: ChatItem['cards']): ChatItem => ({
  id: 'a1',
  role: 'assistant',
  content,
  status,
  tools: [],
  cards,
});

const ctx = (over: Partial<ApprovalContext> = {}): ApprovalContext => ({
  locals: {},
  answers: {},
  runId: 'run_abc',
  busy: true,
  allCards: [card],
  onAnswer: jest.fn(),
  ...over,
});

let appStateListener: ((s: AppStateStatus) => void) | null = null;
beforeEach(() => {
  resetSttFake();
  jest.mocked(Speech.speak).mockClear();
  appStateListener = null;
  Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_t, fn) => {
    appStateListener = fn as (s: AppStateStatus) => void;
    return { remove: jest.fn() } as never;
  });
});

const spoken = () => jest.mocked(Speech.speak).mock.calls.map((c) => c[0]).join(' ');

type P = Parameters<typeof VoiceMode>[0];
function base(over: Partial<P> = {}): P {
  return { items: [], busy: false, send: jest.fn(), approvals: ctx({ busy: false, allCards: [] }), online: true, onClose: jest.fn(), ...over };
}

describe('entering', () => {
  it('checks readiness, then asks for the mic with an explanation, then listens', async () => {
    await render(<VoiceMode {...base()} />);
    await waitFor(() => expect(sttFake.listenOnce).toHaveBeenCalledTimes(1));
    expect(sttFake.readiness).toHaveBeenCalled();
    expect(sttFake.ensureMicPermission).toHaveBeenCalledWith({ explain: expect.any(Function) });
    expect(sttFake.readiness.mock.invocationCallOrder[0]).toBeLessThan(sttFake.ensureMicPermission.mock.invocationCallOrder[0]);
    expect(sttFake.ensureMicPermission.mock.invocationCallOrder[0]).toBeLessThan(sttFake.listenOnce.mock.invocationCallOrder[0]);
    expect(screen.getByTestId('voice-phase').props.children).toBe('Listening…');
  });

  it('refuses with the reason when readiness is not READY (no permission ask, no listen)', async () => {
    sttFake.readiness.mockImplementation(async () => ({ verdict: 'MODEL_NOT_INSTALLED', reason: 'en-US_not_installed' }));
    await render(<VoiceMode {...base()} />);
    await screen.findByText(/speech model for your language isn’t installed\. \(en-US_not_installed\)/);
    expect(screen.getByTestId('voice-phase').props.children).toBe('Voice mode isn’t available');
    expect(sttFake.ensureMicPermission).not.toHaveBeenCalled();
    expect(sttFake.listenOnce).not.toHaveBeenCalled();
    expect(screen.getByTestId('voice-open-check')).toBeTruthy();
  });

  it.each(['denied', 'blocked'] as const)('refuses when the mic permission is %s', async (p) => {
    sttFake.ensureMicPermission.mockImplementation(async () => p);
    await render(<VoiceMode {...base()} />);
    await screen.findByText(/microphone access/i);
    expect(sttFake.listenOnce).not.toHaveBeenCalled();
  });
});

describe('the loop', () => {
  it('sends what was heard through the chat send path and reads the reply aloud', async () => {
    const send = jest.fn();
    const p = base({ send });
    const r = await render(<VoiceMode {...p} />);
    await waitFor(() => expect(listens.length).toBe(1));
    await act(async () => lastListen().resolve({ text: 'clean up' }));
    expect(send).toHaveBeenCalledWith('clean up');
    expect(screen.getByTestId('voice-phase').props.children).toBe('Hermes is thinking…');

    await r.rerender(<VoiceMode {...p} items={[user(), reply('streaming', 'Do')]} busy />);
    await r.rerender(<VoiceMode {...p} items={[user(), reply('done', 'Done, folder removed.')]} busy={false} />);
    expect(spoken()).toContain('Done, folder removed.');
    expect(screen.getByTestId('voice-phase').props.children).toBe('Hermes is speaking');
    expect(listens.length).toBe(1); // mic closed while speaking
  });

  it('send returns false (the chat kept the text): says so in place, stays open, no reply awaited', async () => {
    const send = jest.fn(() => false);
    const p = base({ send });
    await render(<VoiceMode {...p} />);
    await waitFor(() => expect(listens.length).toBe(1));
    await act(async () => lastListen().resolve({ text: 'clean up' }));
    expect(send).toHaveBeenCalledWith('clean up');
    await waitFor(() => expect(screen.getByText(/Not sent: kept in the chat’s message box\./)).toBeTruthy());
    expect(p.onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('voice-phase').props.children).not.toBe('Hermes is thinking…');
  });

  it.each([['void', undefined], ['true', true], ['a disposition string', 'sent']])('send returns %s: taken, as before', async (_n, ret) => {
    const send = jest.fn(() => ret);
    await render(<VoiceMode {...base({ send })} />);
    await waitFor(() => expect(listens.length).toBe(1));
    await act(async () => lastListen().resolve({ text: 'clean up' }));
    await act(async () => {});
    expect(screen.getByTestId('voice-phase').props.children).toBe('Hermes is thinking…');
    expect(screen.queryByText(/Not sent/)).toBeNull();
  });

  it('survives StrictMode’s dev re-mount: still listens, not closed', async () => {
    const p = base();
    await render(
      <StrictMode>
        <VoiceMode {...p} />
      </StrictMode>,
    );
    await waitFor(() => expect(screen.getByTestId('voice-phase').props.children).toBe('Listening…'));
    expect(p.onClose).not.toHaveBeenCalled();
    expect(listens.filter((l) => !l.opts.signal?.aborted).length).toBe(1);
  });

  it('Stop ends the mode', async () => {
    const p = base();
    await render(<VoiceMode {...p} />);
    await waitFor(() => expect(listens.length).toBe(1));
    await fireEvent.press(screen.getByTestId('voice-stop'));
    expect(p.onClose).toHaveBeenCalled();
    expect(sttFake.abort).toHaveBeenCalled();
  });

  it('going to the background (or locking) ends the mode', async () => {
    const p = base();
    await render(<VoiceMode {...p} />);
    await waitFor(() => expect(listens.length).toBe(1));
    await act(async () => appStateListener?.('background'));
    expect(p.onClose).toHaveBeenCalled();
    expect(sttFake.abort).toHaveBeenCalled();
  });
});

describe('approvals (D13): read aloud, mic closed, tap only', () => {
  const pendingItems = () => [user(), reply('streaming', '', [card])];

  it('reads the tool + preview aloud, never listens while pending, and only a tap answers', async () => {
    const approvals = ctx();
    const p = base({ items: pendingItems(), busy: true, approvals });
    await render(<VoiceMode {...p} />);
    await waitFor(() => expect(spoken()).toContain('Delete a folder — rm -rf x'));
    expect(spoken()).toMatch(/^Approval needed\./);
    expect(screen.getByTestId('voice-phase').props.children).toBe('Approval needed');

    // Taps anywhere on the screen do not open the mic or answer.
    await fireEvent.press(screen.getByTestId('voice-surface'));
    await fireEvent.press(screen.getByTestId('voice-surface'));
    await new Promise((r) => setTimeout(r, 400)); // longer than the re-listen delay
    expect(sttFake.listenOnce).not.toHaveBeenCalled();
    expect(approvals.onAnswer).not.toHaveBeenCalled();

    // The card's own button is the only way to answer.
    await fireEvent.press(screen.getByTestId('approval-once'));
    expect(approvals.onAnswer).toHaveBeenCalledWith(card, 'once');
    expect(sttFake.listenOnce).not.toHaveBeenCalled();
  });

  it('R1: a 1201-char bridge card (fallback clipped at 1200) shows the whole command on screen and never reads a clipped one', async () => {
    const long = parseCard(require('./fixtures/bridge-approval-cards.json')['1201'])!;
    const approvals = ctx({ runId: 'run_1', allCards: [long] });
    await render(<VoiceMode {...base({ items: [user(), reply('streaming', '', [long])], busy: true, approvals })} />);
    await waitFor(() => expect(spoken()).toMatch(/^Approval needed\./));
    expect(spoken()).toContain('Print a long line — the command is on the screen');
    expect(spoken()).not.toContain('aaaa');
    const shown = screen.getByTestId('approval-command');
    expect(shown.props.children).toBe(long.approval!.command);
    expect(String(shown.props.children).endsWith('#END1201')).toBe(true);
    expect(screen.getByTestId('voice-approval-scroll')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('approval-once'));
    expect(approvals.onAnswer).toHaveBeenCalledWith(long, 'once');
  });

  it('N2: a bound card with no actions still stops voice mode and offers Deny', async () => {
    const bare = parseCard({ ...cardRaw, actions: [], approval: { ...cardRaw.approval, run_id: 'run_abc', approval_id: '0123456789abcdef0123456789abcdef' } })!;
    const approvals = ctx({ allCards: [bare] });
    await render(<VoiceMode {...base({ items: [user(), reply('streaming', '', [bare])], busy: true, approvals })} />);
    await waitFor(() => expect(screen.getByTestId('voice-phase').props.children).toBe('Approval needed'));
    expect(screen.queryByTestId('approval-once')).toBeNull();
    await fireEvent.press(screen.getByTestId('approval-deny'));
    expect(approvals.onAnswer).toHaveBeenCalledWith(bare, 'deny');
  });

  it('R1: description only → read aloud, Approve off, Deny on', async () => {
    const desc = parseCard({ ...JSON.parse(JSON.stringify(cardRaw)), approval: { command: '', description: 'Update the application' } })!;
    const approvals = ctx({ allCards: [desc] });
    await render(<VoiceMode {...base({ items: [user(), reply('streaming', '', [desc])], busy: true, approvals })} />);
    await waitFor(() => expect(spoken()).toContain('Update the application'));
    await fireEvent.press(screen.getByTestId('approval-once'));
    expect(approvals.onAnswer).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('approval-deny'));
    expect(approvals.onAnswer).toHaveBeenCalledWith(desc, 'deny');
  });

  it('a transcript of "approve" in flight when the approval arrives is dropped, not sent or answered', async () => {
    const approvals = ctx({ busy: false });
    const send = jest.fn();
    const p = base({ items: [user(), reply('done', 'Ok.')], busy: false, approvals, send });
    const r = await render(<VoiceMode {...p} />);
    await waitFor(() => expect(listens.length).toBe(1));
    const inFlight = lastListen();

    // An approval shows up while the mic is open: the listen is aborted.
    await r.rerender(<VoiceMode {...p} items={[user(), reply('streaming', '', [card])]} busy approvals={ctx()} />);
    expect(inFlight.opts.signal?.aborted).toBe(true);
    expect(sttFake.abort).toHaveBeenCalled();

    await act(async () => inFlight.resolve({ text: 'approve' }));
    await act(async () => inFlight.resolve({ text: 'yes, approve once', partial: true }));
    expect(send).not.toHaveBeenCalled();
    expect(approvals.onAnswer).not.toHaveBeenCalled();
    expect(listens.length).toBe(1);
  });

  it('resumes after the card is answered: speaks the finished reply, then listens', async () => {
    const approvals = ctx();
    const p = base({ items: pendingItems(), busy: true, approvals });
    const r = await render(<VoiceMode {...p} />);
    await waitFor(() => expect(screen.getByTestId('voice-phase').props.children).toBe('Approval needed'));

    const answered = ctx({ busy: false, locals: { [card.id]: { phase: 'answered', choice: 'once' } } });
    await r.rerender(<VoiceMode {...p} items={[user(), reply('done', 'Removed it.', [card])]} busy={false} approvals={answered} />);
    expect(spoken()).toContain('Removed it.');
    expect(sttFake.listenOnce).not.toHaveBeenCalled();
  });
});
