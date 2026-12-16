/**
 * RD-C1 ApprovalCard: R4 (no Approve without something to show), only once/deny to the
 * run route (R2), Always eligibility (admin, safe command, rules available), the
 * confirm-sheet flow with If-Match and 409 re-ask, and the stale/expired/offline/unbound states.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import { ApiError } from '@/lib/api';
import type { ApprovalCardModel } from '@/lib/approvals';
import { ApprovalCard } from '../ApprovalCard';
import { THEMES } from '../theme';

// jest renders in the light scheme.
const theme = THEMES.light;
const flat = (st: unknown) => StyleSheet.flatten(st as never) as Record<string, unknown>;

const mockPush = jest.fn();
jest.mock('expo-router', () => ({ router: { push: (...a: unknown[]) => mockPush(...a) } }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));

type Call = { path: string; method: string; body?: unknown; headers?: Record<string, string> };
let calls: Call[] = [];
let handler: (c: Call) => unknown = () => null;
const mockRequest = jest.fn(async (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
  const c = { path, method: init.method ?? 'GET', body: init.body, headers: init.headers };
  calls.push(c);
  return handler(c);
});
let mockApp: Record<string, unknown>;
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

const health = (admin: boolean | null, bound: boolean | null = true) => ({
  bridge: true,
  upstream: true,
  apiVersion: 1,
  bridgeVersion: null,
  hermesVersion: null,
  upstreamLatencyMs: null,
  user: null,
  profile: null,
  admin,
  commands: null,
  rules: null,
  approvals: { bound, reason: null },
});

const AID = 'a'.repeat(32);
const model = (over: Partial<ApprovalCardModel> = {}): ApprovalCardModel => ({
  sessionId: 's1',
  runId: 'run_1',
  approvalId: AID,
  sessionTitle: 'Frigate keeps dropping',
  command: 'systemctl restart frigate',
  description: '',
  commandComplete: true,
  expiresAt: null,
  trigger: { label: 'Ask · service restart', rule: 'ask', patternKeys: [], smart: false },
  answered: null,
  ...over,
});
const T = `approval-card-${AID}`;
const rules = (etag: string, custom: { glob: string; rule: string }[] = []) => ({
  mode: 'manual',
  etag,
  patterns: [],
  custom,
  suggestions: [],
});
const runPosts = () => calls.filter((c) => c.method === 'POST' && c.path.includes('/runs/'));

beforeEach(() => {
  calls = [];
  handler = () => null;
  mockPush.mockClear();
  mockApp = { client: { request: mockRequest }, conn: 'ok', health: health(false), reportError: jest.fn() };
});

describe('content and R4', () => {
  it('full: header with the chat title, rule line, the command, Deny + Approve (no Always for non-admin)', async () => {
    const onOpenChat = jest.fn();
    await render(<ApprovalCard model={model()} variant="full" onOpenChat={onOpenChat} />);
    expect(screen.getByText('Approval · “Frigate keeps dropping”')).toBeTruthy();
    expect(screen.getByTestId(`${T}-rule`)).toHaveTextContent('Ask · service restart');
    expect(screen.getByTestId(`${T}-command`)).toHaveTextContent('systemctl restart frigate');
    expect(screen.getByTestId(`${T}-deny`)).toBeTruthy();
    expect(screen.getByTestId(`${T}-approve`).props.accessibilityState.disabled).toBe(false);
    expect(screen.queryByTestId(`${T}-always`)).toBeNull();
    await fireEvent.press(screen.getByTestId(`${T}-header`));
    expect(onOpenChat).toHaveBeenCalled();
  });

  it('no rule line without a trigger (bridge without B3)', async () => {
    await render(<ApprovalCard model={model({ trigger: null })} variant="docked" />);
    expect(screen.queryByTestId(`${T}-rule`)).toBeNull();
    expect(screen.getByText('Run a shell command?')).toBeTruthy();
  });

  it('never enables Approve without a command or description; says why', async () => {
    await render(<ApprovalCard model={model({ command: '', description: ' ' })} variant="full" />);
    expect(screen.getByTestId(`${T}-approve`).props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(screen.getByTestId(`${T}-approve`));
    expect(calls).toHaveLength(0);
    expect(screen.getByTestId(`${T}-status`)).toHaveTextContent('The full command isn’t available. Open the chat or deny.');
  });

  it.each([
    ['description only', { command: '', description: 'Update the application', commandComplete: false }],
    ['whitespace command', { command: '   ', commandComplete: true }],
    ['missing command', { command: '', commandComplete: false }],
    ['truncated command', { command: 'x'.repeat(4000), commandComplete: false }],
    ['fallback-derived command', { command: 'systemctl restart frigate', commandComplete: false }],
  ])('F1/F2 %s: Approve and Always off, Deny on, says why', async (_n, over) => {
    mockApp.health = health(true);
    await render(<ApprovalCard model={model(over)} variant="full" />);
    expect(screen.getByTestId(`${T}-approve`).props.accessibilityState.disabled).toBe(true);
    expect(screen.queryByTestId(`${T}-always`)).toBeNull();
    expect(screen.getByTestId(`${T}-deny`).props.accessibilityState.disabled).toBe(false);
    expect(screen.getByTestId(`${T}-status`)).toHaveTextContent('The full command isn’t available. Open the chat or deny.');
    await fireEvent.press(screen.getByTestId(`${T}-approve`));
    expect(runPosts()).toHaveLength(0);
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${T}-deny`));
    });
    expect(runPosts().map((c) => c.body)).toEqual([{ choice: 'deny', approval_id: AID }]);
  });

  it.each(['docked', 'full'] as const)('%s: a valid complete command enables Approve', async (variant) => {
    await render(<ApprovalCard model={model()} variant={variant} />);
    expect(screen.getByTestId(`${T}-approve`).props.accessibilityState.disabled).toBe(false);
  });

  it('F1: bridge 409 approval_incomplete on once → stays pending with the reason, Deny still works', async () => {
    handler = (c) => {
      if ((c.body as { choice: string }).choice === 'once') throw new ApiError('incomplete', 409, 'http', { code: 'approval_incomplete' });
      return null;
    };
    await render(<ApprovalCard model={model()} variant="docked" />);
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${T}-approve`));
    });
    expect(screen.getByTestId(`${T}-status`)).toHaveTextContent('The full command isn’t available. Open the chat or deny.');
    expect(screen.queryByText('Answered elsewhere')).toBeNull();
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${T}-deny`));
    });
    expect(screen.getByTestId(`${T}-status`)).toHaveTextContent('Denied');
  });

  it('compact: Review opens the chat; no inline answer buttons', async () => {
    const onOpenChat = jest.fn();
    await render(<ApprovalCard model={model()} variant="compact" onOpenChat={onOpenChat} />);
    expect(screen.queryByTestId(`${T}-approve`)).toBeNull();
    expect(screen.getByTestId(`${T}-review`).props.accessibilityLabel).toBe('Review approval: Approve shell command');
    await fireEvent.press(screen.getByTestId(`${T}-review`));
    expect(onOpenChat).toHaveBeenCalled();
  });
});

describe('answers', () => {
  it('Approve sends once bound to the approval id, then shows answered', async () => {
    const onAnswered = jest.fn();
    await render(<ApprovalCard model={model()} variant="full" onAnswered={onAnswered} />);
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${T}-approve`));
    });
    expect(runPosts()).toEqual([{ path: '/sessions/s1/runs/run_1/approval', method: 'POST', body: { choice: 'once', approval_id: AID }, headers: undefined }]);
    expect(onAnswered).toHaveBeenCalledWith('once');
    expect(screen.getByTestId(`${T}-status`)).toHaveTextContent('Approved once');
    expect(screen.queryByTestId(`${T}-approve`)).toBeNull();
  });

  it('Deny sends deny; Denied is neutral (not green)', async () => {
    await render(<ApprovalCard model={model()} variant="docked" />);
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${T}-deny`));
    });
    expect(runPosts().map((c) => (c.body as { choice: string }).choice)).toEqual(['deny']);
    expect(screen.getByTestId(`${T}-status`)).toHaveTextContent('Denied');
    expect(StyleSheet.flatten(screen.getByTestId(`${T}-status`).props.style).color).toBe(theme.textDim);
  });

  it('Approved is green', async () => {
    await render(<ApprovalCard model={model()} variant="docked" />);
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${T}-approve`));
    });
    expect(StyleSheet.flatten(screen.getByTestId(`${T}-status`).props.style).color).toBe(theme.successText);
  });

  it('docked owns the attention look: rounded translucent amber (warnEdge) border with margin', async () => {
    await render(<ApprovalCard model={model()} variant="docked" />);
    const st = StyleSheet.flatten(screen.getByTestId(T).props.style);
    expect(st).toMatchObject({ borderWidth: 1.5, borderRadius: 16, marginHorizontal: 12, padding: 12, borderColor: theme.warnEdge });
  });

  it('docked maxHeight: the card is bounded and only the command scrolls (whole command inside)', async () => {
    const long = `systemctl restart ${'x'.repeat(2000)}`;
    await render(<ApprovalCard model={model({ command: long })} variant="docked" maxHeight={240} />);
    expect(flat(screen.getByTestId(T).props.style).maxHeight).toBe(240);
    const scroll = screen.getByTestId(`${T}-command-scroll`);
    expect(flat(scroll.props.style).flexShrink).toBe(1);
    expect(within(scroll).getByTestId(`${T}-command`)).toHaveTextContent(long);
    // Title and buttons stay outside the scroll; Approve rules unchanged (complete command → on).
    expect(within(scroll).queryByTestId(`${T}-approve`)).toBeNull();
    expect(screen.getByTestId(`${T}-approve`).props.accessibilityState).toMatchObject({ disabled: false });
    expect(screen.getByTestId(`${T}-deny`)).toBeTruthy();
  });

  it('without maxHeight (or not docked) the command is not wrapped in a scroll', async () => {
    await render(<ApprovalCard model={model()} variant="docked" />);
    expect(screen.queryByTestId(`${T}-command-scroll`)).toBeNull();
    expect(flat(screen.getByTestId(T).props.style).maxHeight).toBeUndefined();
    await render(<ApprovalCard model={model()} variant="full" maxHeight={240} />);
    expect(screen.queryByTestId(`${T}-command-scroll`)).toBeNull();
    expect(flat(screen.getByTestId(T).props.style).maxHeight).toBeUndefined();
  });

  it('full header is a 44dp target with the title taking the free width', async () => {
    await render(<ApprovalCard model={model()} variant="full" onOpenChat={() => undefined} />);
    expect(StyleSheet.flatten(screen.getByTestId(`${T}-header`).props.style).minHeight).toBe(44);
  });

  it('a new approval handed to the same card starts clean (no inherited answer)', async () => {
    const r = await render(<ApprovalCard model={model()} variant="docked" testID="dock" />);
    await act(async () => {
      fireEvent.press(screen.getByTestId('dock-approve'));
    });
    expect(screen.queryByTestId('dock-approve')).toBeNull();
    await r.rerender(<ApprovalCard model={model({ approvalId: 'b'.repeat(32) })} variant="docked" testID="dock" />);
    expect(screen.getByTestId('dock-approve').props.accessibilityState.disabled).toBe(false);
  });

  it('a slow answer for the previous approval does not mark the next one answered', async () => {
    let release: () => void = () => undefined;
    handler = () => new Promise<null>((res) => (release = () => res(null)));
    const onAnswered = jest.fn();
    const r = await render(<ApprovalCard model={model()} variant="docked" testID="dock" onAnswered={onAnswered} />);
    await act(async () => {
      fireEvent.press(screen.getByTestId('dock-approve'));
    });
    await r.rerender(<ApprovalCard model={model({ approvalId: 'b'.repeat(32) })} variant="docked" testID="dock" onAnswered={onAnswered} />);
    await act(async () => {
      release();
    });
    expect(onAnswered).not.toHaveBeenCalled();
    expect(screen.getByTestId('dock-approve').props.accessibilityState.disabled).toBe(false);
  });

  it('409 approval_stale → "Answered elsewhere", buttons gone', async () => {
    handler = () => {
      throw new ApiError('stale', 409, 'http', { code: 'approval_stale' });
    };
    await render(<ApprovalCard model={model()} variant="full" />);
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${T}-approve`));
    });
    expect(screen.getByTestId(`${T}-status`)).toHaveTextContent('Answered elsewhere');
    expect(screen.queryByTestId(`${T}-deny`)).toBeNull();
  });

  it('expired: countdown passed → no buttons, says Hermes denied it', async () => {
    await render(<ApprovalCard model={model({ expiresAt: Date.now() / 1000 - 5 })} variant="full" />);
    expect(screen.queryByTestId(`${T}-approve`)).toBeNull();
    expect(screen.getByTestId(`${T}-status`)).toHaveTextContent(/Expired/);
  });

  it('full: countdown once, in the header (no duplicate footer)', async () => {
    await render(<ApprovalCard model={model({ expiresAt: Date.now() / 1000 + 125 })} variant="full" onOpenChat={() => undefined} />);
    expect(screen.getByTestId(`${T}-countdown`)).toHaveTextContent(/^2:0\d$/);
    expect(screen.getByTestId(`${T}-header`).props.accessibilityLabel).toMatch(/expires in 2:0\d/);
    expect(screen.queryByTestId(`${T}-status`)).toBeNull();
  });

  it('docked: the countdown is in the footer', async () => {
    await render(<ApprovalCard model={model({ expiresAt: Date.now() / 1000 + 125 })} variant="docked" />);
    expect(screen.getByTestId(`${T}-status`)).toHaveTextContent(/Expires in 2:0\d/);
  });

  it('a quiet pending docked card without a deadline has no footer line', async () => {
    await render(<ApprovalCard model={model()} variant="docked" />);
    expect(screen.queryByTestId(`${T}-status`)).toBeNull();
  });

  it('answered elsewhere (model.answered) → resolved without buttons', async () => {
    await render(<ApprovalCard model={model({ answered: { choice: 'deny' } })} variant="full" />);
    expect(screen.getByTestId(`${T}-status`)).toHaveTextContent('Denied');
    expect(screen.queryByTestId(`${T}-approve`)).toBeNull();
  });

  it('offline: buttons disabled, says so', async () => {
    mockApp.conn = 'offline';
    await render(<ApprovalCard model={model()} variant="full" />);
    expect(screen.getByTestId(`${T}-approve`).props.accessibilityState.disabled).toBe(true);
    expect(screen.getByTestId(`${T}-deny`).props.accessibilityState.disabled).toBe(true);
    expect(screen.getByTestId(`${T}-status`)).toHaveTextContent(/Offline/);
  });

  it('unbound (health.approvals.bound false): no buttons, explains', async () => {
    mockApp.health = health(true, false);
    await render(<ApprovalCard model={model()} variant="full" />);
    expect(screen.queryByTestId(`${T}-approve`)).toBeNull();
    expect(screen.queryByTestId(`${T}-always`)).toBeNull();
    expect(screen.getByTestId(`${T}-status`)).toHaveTextContent(/approval-binding patch/);
  });
});

describe('Always (admin)', () => {
  beforeEach(() => {
    mockApp.health = health(true);
  });

  it.each([
    ['a glob star', 'rm -rf /tmp/*'],
    ['a question mark', 'ls ?'],
    ['brackets', 'ls [ab]'],
    ['a newline', 'echo a\nrm b'],
  ])('hidden for a command with %s; "Make a rule…" opens the rules', async (_n, command) => {
    await render(<ApprovalCard model={model({ command })} variant="full" />);
    expect(screen.queryByTestId(`${T}-always`)).toBeNull();
    await fireEvent.press(screen.getByTestId(`${T}-make-rule`));
    expect(mockPush).toHaveBeenCalledWith('/settings/approval-rules');
  });

  it('hidden for non-admin and when admin is unknown', async () => {
    mockApp.health = health(null);
    await render(<ApprovalCard model={model()} variant="full" />);
    expect(screen.queryByTestId(`${T}-always`)).toBeNull();
  });

  it('confirm sheet shows the exact glob and "all future" copy; confirm PUTs with If-Match then sends once', async () => {
    const onAnswered = jest.fn();
    handler = (c) => {
      if (c.path === '/approval-rules' && c.method === 'GET') return rules('e1');
      if (c.path === '/approval-rules' && c.method === 'PUT') return rules('e2', [{ glob: 'systemctl restart frigate', rule: 'auto' }]);
      return null;
    };
    await render(<ApprovalCard model={model()} variant="full" onAnswered={onAnswered} />);
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${T}-always`));
    });
    expect(screen.getByTestId(`${T}-always-glob`)).toHaveTextContent('systemctl restart frigate');
    expect(screen.getByTestId(`${T}-always-sheet`)).toHaveTextContent(/all future commands/);
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${T}-always-confirm`));
    });
    const put = calls.find((c) => c.method === 'PUT')!;
    expect(put.headers).toEqual({ 'If-Match': '"e1"' });
    expect(put.body).toEqual({ patterns: [], custom: [{ glob: 'systemctl restart frigate', rule: 'auto' }] });
    expect(runPosts().map((c) => c.body)).toEqual([{ choice: 'once', approval_id: AID }]);
    expect(onAnswered).toHaveBeenCalledWith('always');
    expect(screen.getByTestId(`${T}-status`)).toHaveTextContent('Approved · rule saved');
  });

  it('Approve and Deny are off while Always is loading the rules', async () => {
    let release: (v: unknown) => void = () => undefined;
    handler = () => new Promise((res) => (release = res));
    await render(<ApprovalCard model={model()} variant="full" />);
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${T}-always`));
    });
    expect(screen.getByTestId(`${T}-approve`).props.accessibilityState.disabled).toBe(true);
    expect(screen.getByTestId(`${T}-deny`).props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(screen.getByTestId(`${T}-approve`));
    expect(runPosts()).toHaveLength(0);
    await act(async () => {
      release(rules('e1'));
    });
    expect(screen.getByTestId(`${T}-always-sheet`)).toBeTruthy();
  });

  it('a Block rule already naming the command → explained, with "Make a rule…"', async () => {
    handler = () => rules('e1', [{ glob: 'systemctl restart frigate', rule: 'block' }]);
    await render(<ApprovalCard model={model()} variant="full" />);
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${T}-always`));
    });
    expect(screen.getByTestId(`${T}-note`)).toHaveTextContent(/Block rule/);
    await fireEvent.press(screen.getByTestId(`${T}-make-rule`));
    expect(mockPush).toHaveBeenCalledWith('/settings/approval-rules');
  });

  it('the sheet content scrolls (whole glob inside); Cancel / Add rule sit outside the scroll, always reachable', async () => {
    const long = `systemctl restart ${'frigate-'.repeat(20)}end`;
    handler = (c) => (c.path === '/approval-rules' && c.method === 'GET' ? rules('e1') : null);
    await render(<ApprovalCard model={model({ command: long })} variant="full" />);
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${T}-always`));
    });
    const scroll = screen.getByTestId(`${T}-always-scroll`);
    expect(scroll.type).toBe('RCTScrollView');
    expect(flat(scroll.props.style).maxHeight).toEqual(expect.any(Number));
    expect(within(scroll).getByTestId(`${T}-always-glob`)).toHaveTextContent(long);
    expect(within(scroll).queryByTestId(`${T}-always-confirm`)).toBeNull();
    expect(within(scroll).queryByTestId(`${T}-always-cancel`)).toBeNull();
    expect(within(screen.getByTestId(`${T}-always-sheet`)).getByTestId(`${T}-always-confirm`)).toBeTruthy();
  });

  it('cancel writes nothing', async () => {
    handler = () => rules('e1');
    await render(<ApprovalCard model={model()} variant="full" />);
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${T}-always`));
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${T}-always-cancel`));
    });
    expect(calls.map((c) => c.method)).toEqual(['GET']);
    expect(screen.queryByTestId(`${T}-always-sheet`)).toBeNull();
  });

  it('PUT 409 (rules changed) → re-fetch and ask again with a notice; no approval sent', async () => {
    let gets = 0;
    handler = (c) => {
      if (c.method === 'GET') return rules(`e${++gets}`);
      if (c.method === 'PUT') throw new ApiError('changed', 409, 'http');
      return null;
    };
    await render(<ApprovalCard model={model()} variant="full" />);
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${T}-always`));
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${T}-always-confirm`));
    });
    expect(screen.getByTestId(`${T}-always-notice`)).toHaveTextContent(/rules changed/);
    expect(runPosts()).toHaveLength(0);
    // Asking again (rules now stable) uses the fresh etag the sheet showed.
    handler = (c) => (c.method === 'GET' ? rules('e2') : c.method === 'PUT' ? rules('e4') : null);
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${T}-always-confirm`));
    });
    expect(calls.filter((c) => c.method === 'PUT').pop()!.headers).toEqual({ 'If-Match': '"e2"' });
    expect(runPosts()).toHaveLength(1);
  });

  it.each([501, 403])('rules %s → Always hidden and explained', async (status) => {
    handler = () => {
      throw new ApiError('no', status, status === 403 ? 'unauthorized' : 'http');
    };
    // A fresh client so the per-box "unavailable" memory starts empty.
    mockApp.client = { request: mockRequest };
    await render(<ApprovalCard model={model()} variant="full" />);
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${T}-always`));
    });
    expect(screen.queryByTestId(`${T}-always`)).toBeNull();
    expect(screen.getByTestId(`${T}-note`)).toHaveTextContent(/can’t be edited from the phone/);
    expect(runPosts()).toHaveLength(0);
  });
});
