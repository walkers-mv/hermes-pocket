/**
 * Settings → Approval rules screen against a fake bridge: HARDLINE rows locked, the
 * confirm sheet with the exact diff before every save, If-Match PUT, 409 refetch,
 * 501 read-only, smart banner, suggestions, custom glob rules.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { ApiError } from '@/lib/api';
import { COPY } from '@/lib/approvalRules';
import ApprovalRulesScreen from '../../app/settings/approval-rules';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native');
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) };
});
let mockDismissed: string[] = [];
jest.mock('@/lib/cache', () => ({
  cache: { dismissedSuggestions: () => mockDismissed, setDismissedSuggestions: (k: string[]) => (mockDismissed = k) },
}));

const base = () => ({
  mode: 'smart',
  cron_mode: 'deny',
  etag: 'v1',
  patterns: [
    { key: 'recursive delete', description: 'recursive delete', hardline: false, rule: 'ask' },
    { key: 'disk copy', description: 'disk copy', hardline: false, rule: 'auto' },
    { key: 'fork bomb', description: 'fork bomb', hardline: true, rule: 'block' },
  ],
  custom: [{ glob: 'git status*', rule: 'auto' }],
  suggestions: [{ key: 'recursive delete', count: 4, days: 30, last_at: 1 }],
});
let doc = base();
let getStatus: number | null = null;
let putStatus: number | null = null;
const puts: { body: unknown; headers?: Record<string, string> }[] = [];
const mockRequest = jest.fn(async (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
  if (path !== '/approval-rules') throw new ApiError('Not Found', 404, 'not_found');
  if ((init.method ?? 'GET') === 'GET') {
    if (getStatus) throw new ApiError(`Bridge error ${getStatus}`, getStatus, 'http');
    return doc;
  }
  puts.push({ body: init.body, headers: init.headers });
  if (putStatus) throw new ApiError(`Bridge error ${putStatus}`, putStatus, 'http');
  if (init.headers?.['If-Match'] !== `"${doc.etag}"`) throw new ApiError('changed', 409, 'http');
  const b = init.body as { patterns: { key: string; rule: string }[]; custom: { glob: string; rule: string }[]; mode?: string };
  const m = new Map(b.patterns.map((p) => [p.key, p.rule]));
  doc = {
    ...doc,
    etag: `${doc.etag}+`,
    mode: b.mode ?? doc.mode,
    patterns: doc.patterns.map((p) => (p.hardline ? p : { ...p, rule: m.get(p.key) ?? 'ask' })),
    custom: b.custom,
  };
  return doc;
});
const mockApp: { client: unknown; reportError: jest.Mock; health: unknown } = { client: { request: mockRequest }, reportError: jest.fn(), health: null };
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

beforeEach(() => {
  doc = base();
  getStatus = null;
  putStatus = null;
  puts.length = 0;
  mockDismissed = [];
  mockApp.health = null;
  jest.clearAllMocks();
});

const loaded = async () => {
  await render(<ApprovalRulesScreen />);
  await screen.findByTestId('pattern-recursive delete');
};
const diffLines = () => screen.getAllByTestId('diff-line').map((n) => (n.props.children as unknown[]).join(''));

it('HARDLINE rows are locked: no Auto/Ask/Block control, with the explanation', async () => {
  await loaded();
  const hard = screen.getByTestId('hardline-fork bomb');
  expect(within(hard).queryAllByRole('radio')).toHaveLength(0);
  expect(hard).toHaveTextContent(/Block \(locked\)/);
  expect(screen.getByText(COPY.hardline)).toBeTruthy();
  expect(within(screen.getByTestId('pattern-recursive delete')).getAllByRole('radio')).toHaveLength(3);
});

it('a category change shows the exact diff, then PUTs with If-Match; nothing is sent before Save', async () => {
  await loaded();
  await fireEvent.press(screen.getByLabelText('recursive delete: Block'));
  expect(screen.getByTestId('confirm-sheet')).toBeTruthy();
  expect(diffLines()).toEqual(['• recursive delete: Ask → Block']);
  expect(puts).toHaveLength(0);
  await act(async () => {
    await fireEvent.press(screen.getByTestId('confirm-save'));
  });
  expect(puts).toHaveLength(1);
  expect(puts[0].headers).toEqual({ 'If-Match': '"v1"' });
  expect(puts[0].body).toEqual({
    patterns: [
      { key: 'recursive delete', rule: 'block' },
      { key: 'disk copy', rule: 'auto' },
    ],
    custom: [{ glob: 'git status*', rule: 'auto' }],
  });
  await waitFor(() => expect(screen.getByLabelText('recursive delete: Block').props.accessibilityState.selected).toBe(true));
});

it('Cancel on the confirm sheet sends nothing', async () => {
  await loaded();
  await fireEvent.press(screen.getByLabelText('disk copy: Ask'));
  await fireEvent.press(screen.getByText('Cancel'));
  expect(puts).toHaveLength(0);
  expect(screen.getByLabelText('disk copy: Auto').props.accessibilityState.selected).toBe(true);
});

it('409: refetches and says "changed elsewhere"', async () => {
  await loaded();
  doc = { ...doc, etag: 'box', custom: [...doc.custom, { glob: 'ls*', rule: 'auto' }] };
  await fireEvent.press(screen.getByLabelText('disk copy: Block'));
  await act(async () => {
    await fireEvent.press(screen.getByTestId('confirm-save'));
  });
  expect(await screen.findByTestId('rules-notice')).toHaveTextContent(COPY.changedElsewhere);
  expect(screen.getByTestId('custom-ls*')).toBeTruthy();
  expect(screen.getByLabelText('disk copy: Auto').props.accessibilityState.selected).toBe(true);
});

it('501: "Needs the Hermes rules patch" and nothing editable', async () => {
  getStatus = 501;
  await render(<ApprovalRulesScreen />);
  expect(await screen.findByTestId('rules-unavailable')).toHaveTextContent(COPY.unavailable);
  expect(screen.queryAllByRole('radio')).toHaveLength(0);
  expect(screen.queryByTestId('add-custom')).toBeNull();
  expect(mockApp.reportError).not.toHaveBeenCalled();
});

it('smart banner → Switch to manual goes through the confirm; cron_mode is shown read-only', async () => {
  await loaded();
  expect(screen.getByTestId('smart-banner')).toHaveTextContent(COPY.smartBanner, { exact: false });
  expect(screen.getByTestId('cron-mode')).toHaveTextContent(/deny/);
  await fireEvent.press(screen.getByText(COPY.switchToManual));
  expect(diffLines()).toEqual(['• Approval mode: Smart → Manual']);
  await act(async () => {
    await fireEvent.press(screen.getByTestId('confirm-save'));
  });
  expect((puts[0].body as { mode?: string }).mode).toBe('manual');
  await waitFor(() => expect(screen.queryByTestId('smart-banner')).toBeNull());
});

it('suggestions: Accept proposes Auto; Dismiss hides it and remembers locally', async () => {
  await loaded();
  const sug = screen.getByTestId('suggestion-recursive delete');
  expect(sug).toHaveTextContent(/approved “recursive delete” 4 times in 30 days/);
  await fireEvent.press(within(sug).getByText('Accept'));
  expect(diffLines()).toEqual(['• recursive delete: Ask → Auto']);
  await fireEvent.press(screen.getByText('Cancel'));
  await fireEvent.press(within(screen.getByTestId('suggestion-recursive delete')).getByText('Dismiss'));
  expect(screen.queryByTestId('suggestion-recursive delete')).toBeNull();
  expect(mockDismissed).toEqual(['recursive delete']);
  expect(puts).toHaveLength(0);
});

it('custom rules: add (validated), edit, delete each confirm with their diff', async () => {
  await loaded();
  await fireEvent.press(screen.getByTestId('add-custom'));
  await fireEvent.changeText(screen.getByTestId('glob-input'), '*');
  await fireEvent.press(screen.getByTestId('glob-done'));
  expect(screen.getByText(/bare \* would match every command/)).toBeTruthy();
  await fireEvent.changeText(screen.getByTestId('glob-input'), 'npm test*');
  await fireEvent.press(screen.getByTestId('glob-done'));
  expect(diffLines()).toEqual(['• Add “npm test*”: Auto']);
  await act(async () => {
    await fireEvent.press(screen.getByTestId('confirm-save'));
  });
  expect(await screen.findByTestId('custom-npm test*')).toBeTruthy();

  await fireEvent.press(screen.getByLabelText('Delete git status*'));
  expect(diffLines()).toEqual(['• Remove “git status*” (was Auto; it goes back to Ask)']);
  await act(async () => {
    await fireEvent.press(screen.getByTestId('confirm-save'));
  });
  await waitFor(() => expect(screen.queryByTestId('custom-git status*')).toBeNull());

  await fireEvent.press(screen.getByLabelText('Edit npm test*'));
  await fireEvent.press(screen.getByLabelText('Block'));
  await fireEvent.press(screen.getByTestId('glob-done'));
  expect(diffLines()).toEqual(['• “npm test*”: Auto → Block']);
});

it('423: the lock message, the rules stay as they were', async () => {
  await loaded();
  putStatus = 423;
  await fireEvent.press(screen.getByLabelText('disk copy: Block'));
  await act(async () => {
    await fireEvent.press(screen.getByTestId('confirm-save'));
  });
  expect(await screen.findByTestId('rules-notice')).toHaveTextContent(COPY.locked);
  expect(screen.getByLabelText('disk copy: Auto').props.accessibilityState.selected).toBe(true);
});


describe('HARDEN R1: Block rules not enforced', () => {
  const NOT = { enforced: false, state: 'not_enforced', reason: '2 Block rule(s) in config.yaml, but Hermes has no approval_rules.deny', denyRules: 2 };
  const health = (rules: unknown) => ({ bridge: true, upstream: true, commands: null, rules });

  it('red banner over the rules when /health says enforced: false', async () => {
    mockApp.health = health(NOT);
    await loaded();
    const b = screen.getByTestId('rules-banner');
    expect(b).toHaveTextContent(/Block rules NOT enforced/);
    expect(b).toHaveTextContent(/Hermes has no approval_rules\.deny/);
  });

  it('also on the 501 (S5 not live) screen', async () => {
    mockApp.health = health(NOT);
    getStatus = 501;
    await render(<ApprovalRulesScreen />);
    await screen.findByTestId('rules-unavailable');
    expect(screen.getByTestId('rules-banner')).toBeTruthy();
  });

  it.each([
    ['enforced', health({ ...NOT, enforced: true, state: 'enforced' })],
    ['unknown', health({ ...NOT, enforced: null, state: 'unknown' })],
    ['older bridge (no rules)', health(null)],
    ['health error', 'error'],
  ])('no banner when %s', async (_n, h) => {
    mockApp.health = h;
    await loaded();
    expect(screen.queryByTestId('rules-banner')).toBeNull();
  });
});
