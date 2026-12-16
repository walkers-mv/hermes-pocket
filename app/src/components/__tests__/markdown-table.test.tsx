/** Glass: markdown tables render inside a rounded surface container (no raw square outer border). */
import { render, screen } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import { THEMES } from '@/components/theme';
import { Markdown } from '../Markdown';

jest.mock('@/lib/appearance', () => ({ useAppearance: () => ['dark', () => {}] }));
// marked's ESM build doesn't load in jest (see safe-markdown.test.tsx). The stand-in base
// renderer draws the library's table as a View carrying the style it was given, and
// useMarkdown asks the app's renderer for one table.
jest.mock('react-native-marked', () => {
  const { Text: T, View: V } = jest.requireActual('react-native');
  return {
    __esModule: true,
    Renderer: class {
      private n = 0;
      getKey() {
        this.n += 1;
        return `k${this.n}`;
      }
      table(_h: unknown, _r: unknown, tableStyle?: object) {
        return (
          <V key="grid" testID="md-grid" style={tableStyle}>
            <T>02:10</T>
          </V>
        );
      }
    },
    useMarkdown: (_v: string, opts: { renderer: { table: (h: unknown, r: unknown, s?: object) => unknown } }) => [
      opts.renderer.table([], [], { borderWidth: 1, borderColor: '#000' }),
    ],
  };
});

it('wraps a table in a 12-radius surface container that clips the hairline grid', async () => {
  await render(<Markdown value="| Time | RH % |" />);
  const grid = screen.getByTestId('md-grid');
  expect(StyleSheet.flatten(grid.props.style)).toMatchObject({ borderWidth: StyleSheet.hairlineWidth, borderColor: THEMES.dark.border });
  const container = StyleSheet.flatten(grid.parent?.parent?.props.style);
  expect(container).toMatchObject({
    borderRadius: 12,
    overflow: 'hidden',
    backgroundColor: THEMES.dark.surface,
    borderColor: THEMES.dark.chipBorder,
  });
});
