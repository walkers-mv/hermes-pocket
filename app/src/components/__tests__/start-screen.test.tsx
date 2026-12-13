/**
 * APP-03: /start (reached by hermes://shortcut/new|temporary, which any app or
 * page can send) creates nothing until the user taps Start.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import StartScreen from '../../app/start';

let mockKind = 'temporary';
const mockReplace = jest.fn();
const mockPush = jest.fn();
jest.mock('expo-router', () => ({
  router: { replace: (...a: unknown[]) => mockReplace(...a), push: (...a: unknown[]) => mockPush(...a), back: jest.fn(), canGoBack: () => true },
  useLocalSearchParams: () => ({ kind: mockKind }),
}));
const mockRequest = jest.fn(async () => ({ id: 's_tmp', title: null, temporary: true, expires_at: 4_000_000_000 }));
const mockCreate = jest.fn(async () => ({ id: 's_new', title: null }));
jest.mock('@/lib/AppContext', () => ({
  useApp: () => ({ client: { request: mockRequest, createSession: mockCreate }, conn: 'ok', reportError: jest.fn() }),
}));

jest.mock('@/lib/cache', () => ({ cache: { sessions: () => [], setSessions: () => {}, forgetSession: () => {} } }));

beforeEach(() => jest.clearAllMocks());

it.each(['temporary', 'new'])('kind=%s waits for a tap, then creates once', async (kind) => {
  mockKind = kind;
  await render(<StartScreen />);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(mockRequest).not.toHaveBeenCalled();
  expect(mockCreate).not.toHaveBeenCalled();
  fireEvent.press(screen.getByTestId('start-confirm'));
  await waitFor(() => expect(mockReplace).toHaveBeenCalled());
  if (kind === 'temporary') {
    expect(mockRequest).toHaveBeenCalledTimes(1);
    expect(mockCreate).not.toHaveBeenCalled();
  } else {
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockRequest).not.toHaveBeenCalled();
  }
});
