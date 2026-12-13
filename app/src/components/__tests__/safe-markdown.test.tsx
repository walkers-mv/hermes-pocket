/**
 * APP-01/APP-02: every Markdown surface renders images as a tap-to-open chip
 * (never an <Image> with a remote URI) and opens links only through the
 * confirm dialog, http/https/mailto only.
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import type { ReactElement } from 'react';
import { Alert, Linking, View } from 'react-native';
import { SafeRenderer } from '../SafeRenderer';

// marked's ESM build doesn't load in jest (the other suites mock it too); the
// renderer methods under test are SafeRenderer's own overrides.
jest.mock('react-native-marked', () => ({
  __esModule: true,
  Renderer: class {
    private n = 0;
    getKey() {
      this.n += 1;
      return `k${this.n}`;
    }
  },
  useMarkdown: () => [],
}));

const r = () => new SafeRenderer('#00f');
const mount = (node: unknown) => render(<View>{node as ReactElement}</View>);

beforeEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

describe('images', () => {
  it('never mounts an Image, for plain, svg and linked images', async () => {
    const renderer = r();
    await mount([
      renderer.image('https://evil.example/p.png?d=secret', 'x'),
      renderer.image('https://evil.example/p.svg', 'svg'),
      renderer.linkImage('https://elsewhere.example/', 'https://evil.example/q.png', 'linked'),
    ]);
    // No host component that could fetch: no Image/SVG node and no `source`/`uri` prop anywhere.
    const json = JSON.stringify(screen.toJSON());
    expect(json).not.toMatch(/"type":"(Image|RNSVG[A-Za-z]*)"/);
    expect(json).not.toMatch(/"(source|uri)":/);
    const chips = screen.getAllByTestId('md-image-placeholder');
    expect(chips).toHaveLength(3);
    expect(screen.getByText('[Image “x” · evil.example]')).toBeTruthy();
  });

  it('tapping the chip asks before opening it', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    await mount(r().image('https://img.example/a.png', 'a'));
    fireEvent.press(screen.getByTestId('md-image-placeholder'));
    expect(open).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][1]).toContain('img.example');
    const buttons = alert.mock.calls[0][2]!;
    buttons.find((b) => b.text === 'Open')!.onPress!();
    expect(open).toHaveBeenCalledWith('https://img.example/a.png');
  });

  it('a chip for a non-web URI does nothing', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    await mount(r().image('file:///sdcard/x.png', 'f'));
    fireEvent.press(screen.getByTestId('md-image-placeholder'));
    expect(alert).not.toHaveBeenCalled();
  });
});

describe('links', () => {
  it('https links confirm with the real host first', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    await mount(r().link('Open report', 'https://evil.example/r'));
    fireEvent.press(screen.getByText('Open report'));
    expect(open).not.toHaveBeenCalled();
    expect(alert.mock.calls[0][1]).toContain('evil.example');
  });

  it('other schemes are inert', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    await mount([r().link('start', 'hermes://start?kind=temporary'), r().link('call', 'tel:123')]);
    fireEvent.press(screen.getByText('start'));
    fireEvent.press(screen.getByText('call'));
    expect(alert).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
});
