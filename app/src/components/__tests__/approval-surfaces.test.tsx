/**
 * F1/F2 per surface: Pulse (B1 items), Work (inbox fallback models), the chat dock
 * (bridge card → shared card). Each must keep Approve off unless the command is whole;
 * Deny stays available for a bound approval. Inbox, CardView (chat + voice) and the
 * launcher voice host have their own suites.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { approvalActions } from '@/lib/approvals';
import { parseCard } from '@/lib/cards';
import { parseInboxItem } from '@/lib/inbox';
import { parsePulse } from '@/lib/pulse';
import { ApprovalDock } from '../chat/ApprovalDock';
import { needsYou } from '../work/model';

jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
const mockRequest = jest.fn(async () => null);
jest.mock('@/lib/AppContext', () => ({
  useApp: () => ({ client: { request: mockRequest }, conn: 'ok', health: null, reportError: jest.fn() }),
}));

const AID = 'a'.repeat(32);
const ok = { canAnswer: true };
beforeEach(() => mockRequest.mockClear());

describe('Pulse (B1 needs_you.approvals)', () => {
  const pulseWith = (fields: Record<string, unknown>) =>
    parsePulse({ counts: {}, needs_you: { approvals: [{ approval_id: AID, session_id: 's1', run_id: 'r1', ...fields }] } }).needsYou.approvals[0];
  it.each([
    ['valid', { command: 'ls -la', command_complete: true }, true],
    ['description only', { command: '', description: 'Update the application' }, false],
    ['whitespace', { command: '  ', command_complete: true }, false],
    ['missing', {}, false],
    ['cut', { command: 'rm -rf /tmp/a', command_complete: false }, false],
    ['older bridge at the limit', { command: 'x'.repeat(4000) }, false],
  ])('%s → once %s, deny always', (_n, fields, once) => {
    const a = approvalActions(pulseWith(fields), ok);
    expect(a.once).toBe(once);
    expect(a.deny).toBe(true);
  });
});

describe('Work (inbox fallback, no /pulse)', () => {
  const notif = parseInboxItem({
    event_id: 'evt_0123456789abcdef',
    kind: 'approval',
    title: 'Approval',
    body: '',
    created_at: 1,
    state: 'pending',
    data: { session_id: 's1', run_id: 'r1', approval_id: AID, command: 'decoy', expires_at: Date.now() / 1000 + 60 },
  })!;
  const list = { items: [notif], hasMore: false, unread: null };
  it('no fetched detail → no command, Deny only (the notification’s own command is never used)', () => {
    const m = needsYou(null, list, null).approvals[0];
    expect(m.command).toBe('');
    expect(approvalActions(m, ok)).toMatchObject({ once: false, deny: true });
  });
  it('description-only detail → Deny only; complete detail → Approve', () => {
    const desc = needsYou(null, list, null, undefined, { [AID]: { approvalId: AID, command: '', description: 'Update', expiresAt: null, commandComplete: false } });
    expect(approvalActions(desc.approvals[0], ok).once).toBe(false);
    const full = needsYou(null, list, null, undefined, { [AID]: { approvalId: AID, command: 'ls', description: '', expiresAt: null, commandComplete: true } });
    expect(approvalActions(full.approvals[0], ok).once).toBe(true);
  });
});

describe('Chat dock (bridge card → shared docked card)', () => {
  const card = (approval: Record<string, unknown> | undefined, text = 'Approval needed: Restart — systemctl restart frigate. Answer it in an app that supports approvals; unanswered means denied.') =>
    parseCard({
      v: 1,
      id: 'c_ap_dock000000000',
      kind: 'approval',
      author: 'bridge',
      text,
      ...(approval ? { approval } : {}),
      actions: [
        { id: 'once', label: 'Allow once', action: { type: 'approve', approval: 'r1', approval_id: AID, choice: 'once' } },
        { id: 'deny', label: 'Deny', action: { type: 'approve', approval: 'r1', approval_id: AID, choice: 'deny' } },
      ],
    })!;
  const T = 'approval-dock-c_ap_dock000000000';
  const dock = (c: ReturnType<typeof card>) => (
    <ApprovalDock docked={{ card: c, itemId: 'a1' }} sessionId="s1" sessionTitle="Chat" onAnswered={jest.fn()} />
  );

  it.each([
    ['fallback text only', undefined],
    ['description only', { command: '', description: 'Update the application' }],
    ['cut command', { command: 'rm -rf /tmp/a', command_complete: false }],
  ])('%s: Approve off, Deny answers', async (_n, approval) => {
    await render(dock(card(approval)));
    expect(screen.getByTestId(`${T}-approve`).props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(screen.getByTestId(`${T}-approve`));
    expect(mockRequest).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${T}-deny`));
    });
    expect(mockRequest).toHaveBeenCalledWith('/sessions/s1/runs/r1/approval', { method: 'POST', body: { choice: 'deny', approval_id: AID } });
  });

  it('complete structured command: Approve sends once', async () => {
    await render(dock(card({ command: 'systemctl restart frigate', description: 'Restart', command_complete: true })));
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${T}-approve`));
    });
    expect(mockRequest).toHaveBeenCalledWith('/sessions/s1/runs/r1/approval', { method: 'POST', body: { choice: 'once', approval_id: AID } });
  });
});
