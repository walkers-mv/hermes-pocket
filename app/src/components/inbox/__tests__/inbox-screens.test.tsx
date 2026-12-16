/**
 * w1-inbox screens against a fake bridge (fake fetch): filter chips, read on
 * open, swipe/a11y dismiss, the approval card end to end (pending → approve →
 * resolved; expired disables), empty/offline states and the deep-link item page.
 * RD: approvals render the shared ApprovalCard (it answers through the BridgeClient).
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import InboxScreen from '../../../app/inbox/index';
import InboxItemScreen from '../../../app/inbox/[id]';

const mockPush = jest.fn();
const mockReplace = jest.fn();
let mockParams: Record<string, string> = {};
jest.mock('expo-router', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { useEffect } = require('react');
  return {
    router: { push: (...a: unknown[]) => mockPush(...a), replace: (...a: unknown[]) => mockReplace(...a), back: jest.fn(), canGoBack: () => false },
    Stack: { Screen: () => null },
    useLocalSearchParams: () => mockParams,
    useFocusEffect: (cb: () => void) => useEffect(cb, [cb]),
  };
});
// marked's ESM build doesn't load in jest (the other suites mock it too). This stand-in
// records what it was asked to render and turns **x** / _x_ into styled Text, so the
// tests prove the item page routes the body through <Markdown>, not marked's parser.
const mockMarkdownCalls: string[] = [];
jest.mock('react-native-marked', () => {
  const { Text } = jest.requireActual('react-native');
  class Renderer {
    private n = 0;
    getKey() {
      this.n += 1;
      return `k${this.n}`;
    }
  }
  const useMarkdown = (value: string) => {
    mockMarkdownCalls.push(value);
    return value
      .split(/(\*\*[^*]+\*\*|_[^_]+_)/)
      .filter(Boolean)
      .map((part, i) =>
        part.startsWith('**') ? (
          <Text key={i} style={{ fontWeight: '700' }}>{part.slice(2, -2)}</Text>
        ) : part.startsWith('_') && part.endsWith('_') ? (
          <Text key={i} style={{ fontStyle: 'italic' }}>{part.slice(1, -1)}</Text>
        ) : (
          <Text key={i}>{part}</Text>
        ),
      );
  };
  return { __esModule: true, Renderer, useMarkdown };
});
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }));
jest.mock('@/components/ConnectionBanner', () => ({ ConnectionBanner: () => null }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fetchMock: jest.Mock = require('expo/fetch').fetch;
let mockApp: { creds: { baseUrl: string; token: string }; client: unknown; health: unknown; conn: string; reportError: jest.Mock };
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const id = (n: number) => `evt_${String(n).padStart(16, '0')}`;
const nowSec = () => Date.now() / 1000;

type Row = Record<string, unknown>;
let rows: Row[];
let approvalStatus: number;
/** R4: what GET …/runs/run_1/approval returns (status, body). */
let pending: { status: number; body: unknown };
const AP = '0123456789abcdef0123456789abcdef';
const OTHER = 'fedcba9876543210fedcba9876543210';
const seen: string[] = [];

function row(n: number, kind: string, title: string, data: Row = {}, over: Row = {}): Row {
  return { event_id: id(n), kind, title, body: `${title} body`, data, created_at: 1000 + n, read_at: null, dismissed_at: null, ...over };
}

beforeEach(() => {
  mockPush.mockClear();
  mockReplace.mockClear();
  seen.length = 0;
  approvalStatus = 200;
  pending = {
    status: 200,
    body: { object: 'list', run_id: 'run_1', bound: true, data: [{ approval_id: AP, command: 'rm -rf build', description: 'recursive delete', expires_at: nowSec() + 45 }] },
  };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { BridgeClient } = require('@/lib/api');
  mockApp = { creds: { baseUrl: 'https://box', token: 'tok' }, client: new BridgeClient('https://box', 'tok'), health: null, conn: 'ok', reportError: jest.fn() };
  rows = [
    // `command` in data is a decoy: the bridge never sends it, and the card must not trust it (R4).
    row(1, 'approval', 'Run a command?', { session_id: 's1', run_id: 'run_1', approval_id: AP, expires_at: nowSec() + 45, command: 'decoy from data' }, { state: 'pending' }),
    row(2, 'job_failed', 'Backup failed', { job_id: 'job9' }),
    row(3, 'alert', 'Disk 91%', { job_id: 'job3', session_id: 'cron_job3_1' }, { read_at: 5 }),
    row(4, 'brief', 'Morning brief', { job_id: 'job4', session_id: 'cron_job4_1' }),
  ];
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init: { method: string; body?: string }) => {
    const path = url.replace('https://box', '');
    seen.push(`${init.method} ${path}${init.body && path.endsWith('/approval') ? ` ${init.body}` : ''}`);
    if (path.startsWith('/notifications?')) return json({ object: 'list', data: rows.filter((r) => r.dismissed_at == null), has_more: false });
    const m = /^\/notifications\/([^/]+)(?:\/(read|dismiss))?$/.exec(path);
    if (m) {
      const r = rows.find((x) => x.event_id === m[1]);
      if (!r) return json({ error: { code: 'not_found', message: 'notification not found' } }, 404);
      if (m[2] === 'read') r.read_at = 1;
      if (m[2] === 'dismiss') r.dismissed_at = 1;
      return json(r);
    }
    if (path.endsWith('/approval') && init.method === 'GET') return json(pending.body, pending.status);
    if (path.endsWith('/approval')) {
      if (approvalStatus !== 200) {
        rows[0] = { ...rows[0], state: 'resolved' };
        return json({ error: { code: 'approval_not_active', message: 'no active approval' } }, approvalStatus);
      }
      rows[0] = { ...rows[0], state: 'resolved' };
      return json({ ok: true });
    }
    return json({}, 404);
  });
});

describe('Inbox list', () => {
  it('starts on Needs you (approval + job_failed); chips switch the list', async () => {
    await render(<InboxScreen />);
    await waitFor(() => expect(screen.getByText('Run a command?')).toBeTruthy());
    expect(screen.getByText('Backup failed')).toBeTruthy();
    expect(screen.queryByText('Disk 91%')).toBeNull();
    expect(screen.getByText('Needs you · 2')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('chip-alerts'));
    expect(screen.getByText('Disk 91%')).toBeTruthy();
    expect(screen.queryByText('Run a command?')).toBeNull();

    await fireEvent.press(screen.getByTestId('chip-briefs'));
    expect(screen.getByText('Morning brief')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('chip-all'));
    expect(screen.getAllByText(/^(Run a command\?|Backup failed|Disk 91%|Morning brief)$/)).toHaveLength(4);
    // Unread dots: 3 of 4 are unread.
    expect(screen.getAllByTestId('unread-dot')).toHaveLength(3);
  });

  it('opening a card marks it read and routes by kind', async () => {
    await render(<InboxScreen />);
    await waitFor(() => expect(screen.getByText('Backup failed')).toBeTruthy());
    await fireEvent.press(screen.getByTestId(`inbox-card-${id(2)}`));
    expect(mockPush).toHaveBeenLastCalledWith('/jobs/job9');
    await waitFor(() => expect(seen).toContain(`POST /notifications/${id(2)}/read`));

    await fireEvent.press(screen.getByTestId('chip-briefs'));
    await fireEvent.press(screen.getByTestId(`inbox-card-${id(4)}`));
    expect(mockPush).toHaveBeenLastCalledWith('/session/cron_job4_1');
  });

  it('list preview strips markdown: no literal ** in the 3-line body', async () => {
    rows[1] = { ...rows[1], body: '**Monday, November 30**\n- **8:00 AM-8:30 AM** standup\n- _all day_ offsite' };
    await render(<InboxScreen />);
    const card = await screen.findByTestId(`inbox-card-${id(2)}`);
    const preview = within(card).getByTestId('inbox-card-body');
    expect(preview.props.numberOfLines).toBe(3);
    const text = String(preview.props.children);
    expect(text).toContain('Monday, November 30');
    expect(text).toContain('8:00 AM-8:30 AM standup');
    expect(text).not.toMatch(/\*\*|_all day_/);
  });

  it('dismiss removes the card and posts dismiss', async () => {
    await render(<InboxScreen />);
    await waitFor(() => expect(screen.getByText('Backup failed')).toBeTruthy());
    const card = screen.getByTestId(`inbox-card-${id(2)}`);
    // The swipe row (the Animated.View around the card) carries the a11y "dismiss" action.
    let row = card.parent;
    while (row && !row.props.onAccessibilityAction) row = row.parent;
    await act(async () => {
      row!.props.onAccessibilityAction({ nativeEvent: { actionName: 'dismiss' } });
    });
    await waitFor(() => expect(screen.queryByText('Backup failed')).toBeNull());
    expect(seen).toContain(`POST /notifications/${id(2)}/dismiss`);
  });

  it('every card has a visible Dismiss button (briefs and approvals too)', async () => {
    await render(<InboxScreen />);
    await waitFor(() => expect(screen.getByText('Backup failed')).toBeTruthy());
    expect(screen.getByTestId(`inbox-card-${id(1)}-dismiss`)).toBeTruthy(); // the approval
    await act(async () => {
      await fireEvent.press(screen.getByTestId(`inbox-card-${id(2)}-dismiss`));
    });
    await waitFor(() => expect(screen.queryByText('Backup failed')).toBeNull());
    expect(seen).toContain(`POST /notifications/${id(2)}/dismiss`);
  });

  it('approval: pending → Approve once → resolved; never offers always', async () => {
    await render(<InboxScreen />);
    await waitFor(() => expect(screen.getByText('rm -rf build')).toBeTruthy());
    // The full card shows the countdown once, in its header (no pending status line).
    expect(screen.getByTestId(`inbox-approval-${id(1)}-countdown`).props.children).toMatch(/^(\d+s|\d+:\d\d)$/);
    expect(screen.queryByTestId(`inbox-approval-${id(1)}-status`)).toBeNull();
    expect(screen.queryByText(/always/i)).toBeNull();
    expect(screen.queryByText(/session/i)).toBeNull();

    expect(screen.getByText('recursive delete')).toBeTruthy();
    expect(screen.queryByText('decoy from data')).toBeNull();
    expect(seen).toContain('GET /sessions/s1/runs/run_1/approval');

    await fireEvent.press(screen.getByLabelText('Approve once'));
    await waitFor(() => expect(screen.getByText('Approved once')).toBeTruthy());
    expect(seen).toContain(`POST /sessions/s1/runs/run_1/approval {"choice":"once","approval_id":"${AP}"}`);
    expect(screen.queryByLabelText('Approve once')).toBeNull();
  });

  it('R4: Approve stays off until the command is shown; can’t fetch it → only Deny', async () => {
    pending = { status: 404, body: { error: { code: 'run_not_available', message: 'no such run' } } };
    await render(<InboxScreen />);
    await waitFor(() => expect(screen.getByText(/The full command isn’t available/)).toBeTruthy());
    expect(screen.queryByTestId(`inbox-approval-${id(1)}-command`)).toBeNull();
    expect(screen.queryByLabelText('Approve once')).toBeNull();
    expect(screen.getByTestId(`inbox-approval-${id(1)}-approve`).props.accessibilityState.disabled).toBe(true);
    expect(screen.getByLabelText('Deny').props.accessibilityState.disabled).toBe(false);
    await fireEvent.press(screen.getByTestId(`inbox-approval-${id(1)}-approve`));
    expect(seen.some((s) => s.startsWith('POST /sessions'))).toBe(false);
    await fireEvent.press(screen.getByLabelText('Deny'));
    await waitFor(() => expect(screen.getByText('Denied')).toBeTruthy());
    expect(seen).toContain(`POST /sessions/s1/runs/run_1/approval {"choice":"deny","approval_id":"${AP}"}`);
  });

  it.each([
    ['description only', { command: '', description: 'Update the application' }],
    ['command the bridge marks cut', { command: 'rm -rf /tmp/a', description: '', command_complete: false }],
    ['older bridge, command at the 4000 limit', { command: 'x'.repeat(4000), description: '' }],
  ])('F1/F2: %s → Approve off, Deny on, explained', async (_n, fields) => {
    pending = { status: 200, body: { object: 'list', data: [{ approval_id: AP, expires_at: nowSec() + 45, ...fields }] } };
    await render(<InboxScreen />);
    await waitFor(() => expect(screen.getByText(/The full command isn’t available/)).toBeTruthy());
    expect(screen.getByTestId(`inbox-approval-${id(1)}-approve`).props.accessibilityState.disabled).toBe(true);
    expect(screen.getByLabelText('Deny').props.accessibilityState.disabled).toBe(false);
    await fireEvent.press(screen.getByTestId(`inbox-approval-${id(1)}-approve`));
    expect(seen.some((x) => x.startsWith('POST /sessions'))).toBe(false);
  });

  it('R4: another approval of the same run never stands in for this one', async () => {
    pending = { status: 200, body: { object: 'list', data: [{ approval_id: OTHER, command: 'git push --force', description: '', expires_at: nowSec() + 45 }] } };
    await render(<InboxScreen />);
    await waitFor(() => expect(screen.getByText(/The full command isn’t available/)).toBeTruthy());
    expect(screen.queryByText('git push --force')).toBeNull();
    expect(screen.getByTestId(`inbox-approval-${id(1)}-approve`).props.accessibilityState.disabled).toBe(true);
  });

  it('approval: a 409 (answered elsewhere) says so and turns the buttons off', async () => {
    approvalStatus = 409;
    await render(<InboxScreen />);
    await waitFor(() => expect(screen.getByLabelText('Deny')).toBeTruthy());
    await fireEvent.press(screen.getByLabelText('Deny'));
    await waitFor(() => expect(screen.getByText('Answered elsewhere')).toBeTruthy());
    expect(screen.queryByLabelText('Deny')).toBeNull();
  });

  it('approval: the bridge already resolved it → no buttons, no per-run fetch', async () => {
    rows[0] = { ...rows[0], state: 'resolved' };
    await render(<InboxScreen />);
    await waitFor(() => expect(screen.getByText('Answered')).toBeTruthy());
    expect(screen.queryByLabelText('Deny')).toBeNull();
    expect(seen.some((s) => s.includes('/approval'))).toBe(false);
  });

  it('approval: expired disables both buttons and sends nothing', async () => {
    rows[0] = { ...rows[0], data: { ...(rows[0].data as Row), expires_at: nowSec() - 1 } };
    await render(<InboxScreen />);
    await waitFor(() => expect(screen.getByText('Expired: unanswered, so Hermes denied it')).toBeTruthy());
    expect(screen.queryByLabelText('Approve once')).toBeNull();
    expect(seen.some((s) => s.startsWith('POST') && s.includes('/approval'))).toBe(false);
  });

  it('expiry countdown reaching 0 turns the buttons off', async () => {
    jest.useFakeTimers({ now: 1_000_000, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      rows[0] = { ...rows[0], data: { ...(rows[0].data as Row), expires_at: 1000 + 3 } };
      await render(<InboxScreen />);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10);
      });
      expect(screen.getByLabelText('Approve once').props.accessibilityState.disabled).toBe(false);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(3_100);
      });
      expect(screen.getByText('Expired: unanswered, so Hermes denied it')).toBeTruthy();
      expect(screen.queryByLabelText('Approve once')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('offline: one offline line, buttons off, no command fetch until back online', async () => {
    mockApp.conn = 'unreachable';
    const view = await render(<InboxScreen />);
    await waitFor(() => expect(screen.getByText(/Offline: answer when/)).toBeTruthy());
    expect(screen.queryByText(/full command isn’t available|Can’t show the command/)).toBeNull();
    expect(screen.getByTestId(`inbox-approval-${id(1)}-approve`).props.accessibilityState.disabled).toBe(true);
    expect(screen.getByLabelText('Deny').props.accessibilityState.disabled).toBe(true);
    expect(seen.some((s) => s.includes('/approval'))).toBe(false);
    // Back online: the command is fetched and Approve comes on.
    mockApp = { ...mockApp, conn: 'ok' };
    await view.rerender(<InboxScreen />);
    await waitFor(() => expect(screen.getByText('rm -rf build')).toBeTruthy());
    expect(screen.getByLabelText('Approve once').props.accessibilityState.disabled).toBe(false);
  });

  it('a11y: an approval isn’t wrapped in one big button; its header opens the item and Approve/Deny stay reachable', async () => {
    await render(<InboxScreen />);
    await waitFor(() => expect(screen.getByText('rm -rf build')).toBeTruthy());
    const card = screen.getByTestId(`inbox-card-${id(1)}`);
    expect(card.props.accessibilityRole).toBeUndefined();
    expect(card.props.onPress).toBeUndefined();
    expect(within(card).getByLabelText('Approve once')).toBeTruthy();
    expect(within(card).getByLabelText('Deny')).toBeTruthy();
    await fireEvent.press(screen.getByTestId(`inbox-card-${id(1)}-open`));
    expect(mockPush).toHaveBeenLastCalledWith(`/inbox/${id(1)}`);
  });

  it('offline with nothing loaded: says so and offers retry', async () => {
    mockApp.conn = 'offline';
    fetchMock.mockImplementation(async () => {
      throw new TypeError('Network request failed');
    });
    await render(<InboxScreen />);
    await waitFor(() => expect(screen.getByText(/You’re offline/)).toBeTruthy());
    expect(screen.getByText('Retry')).toBeTruthy();
  });

  it('empty: explains each chip', async () => {
    rows = [];
    await render(<InboxScreen />);
    await waitFor(() => expect(screen.getByText(/Nothing needs you/)).toBeTruthy());
    await fireEvent.press(screen.getByTestId('chip-all'));
    expect(screen.getByText('Your Inbox is empty.')).toBeTruthy();
  });

  it('loading spinner before the first answer', async () => {
    let answer: (r: Response) => void = () => {};
    fetchMock.mockImplementation(() => new Promise<Response>((res) => (answer = res)));
    await render(<InboxScreen />);
    expect(screen.getByTestId('inbox-loading')).toBeTruthy();
    await act(async () => answer(json({ object: 'list', data: [], has_more: false })));
    expect(screen.queryByTestId('inbox-loading')).toBeNull();
  });
});

describe('Inbox item page (hermes://inbox/{id})', () => {
  it('loads the item, marks it read, links on to the cron session', async () => {
    mockParams = { id: id(4) };
    await render(<InboxItemScreen />);
    await waitFor(() => expect(screen.getByText('Morning brief')).toBeTruthy());
    expect(screen.getByText('Morning brief body')).toBeTruthy();
    await waitFor(() => expect(seen).toContain(`POST /notifications/${id(4)}/read`));
    await fireEvent.press(screen.getByText('Open run'));
    expect(mockPush).toHaveBeenLastCalledWith('/session/cron_job4_1');
  });

  it('renders a markdown body formatted, with no literal ** or _ markers', async () => {
    rows[3] = { ...rows[3], body: '**Monday** — _all day_' };
    mockParams = { id: id(4) };
    await render(<InboxItemScreen />);
    await waitFor(() => expect(screen.getByText('Morning brief')).toBeTruthy());
    expect(mockMarkdownCalls).toContain('**Monday** — _all day_');
    const body = screen.getByTestId('inbox-card-body');
    expect(within(body).getByText('Monday')).toBeTruthy();
    expect(within(body).getByText('all day')).toBeTruthy();
    const shown = within(body).queryAllByText(/./).map((n) => String(n.props.children));
    expect(shown.join(' ')).not.toMatch(/\*\*|_all|day_/);
    expect(screen.queryByText(/\*\*Monday\*\*/)).toBeNull();
  });

  it('answers an approval from the page', async () => {
    mockParams = { id: id(1) };
    await render(<InboxItemScreen />);
    await waitFor(() => expect(screen.getByLabelText('Deny')).toBeTruthy());
    await fireEvent.press(screen.getByLabelText('Deny'));
    await waitFor(() => expect(screen.getByText('Denied')).toBeTruthy());
    expect(seen).toContain(`POST /sessions/s1/runs/run_1/approval {"choice":"deny","approval_id":"${AP}"}`);
  });

  it('a dismissed/unknown id says it is gone', async () => {
    mockParams = { id: id(99) };
    await render(<InboxItemScreen />);
    await waitFor(() => expect(screen.getByText(/This notification is gone/)).toBeTruthy());
    await fireEvent.press(screen.getByText('Go to Inbox'));
    expect(mockReplace).toHaveBeenCalledWith('/inbox');
  });
});
