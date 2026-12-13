/** RX-CHIPS: MenuSheet's optional header slot leaves header-less sheets exactly as they were. */
import { Text } from 'react-native';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { MenuSheet } from '../Sheet';

jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));

const items = (calls: string[]) => [
  { label: 'First', onPress: () => calls.push('first') },
  { label: 'Delete', onPress: () => calls.push('delete'), destructive: true },
];

describe('MenuSheet header slot', () => {
  it('without a header renders identically to header={undefined}, items close then fire', async () => {
    const calls: string[] = [];
    const onClose = () => calls.push('close');
    const plain = (await render(<MenuSheet visible title="This chat" items={items(calls)} onClose={onClose} />)).toJSON();
    const undef = (await render(<MenuSheet visible title="This chat" items={items(calls)} onClose={onClose} header={undefined} />)).toJSON();
    expect(JSON.stringify(undef)).toBe(JSON.stringify(plain));
    await fireEvent.press(screen.getByText('First'));
    expect(calls).toEqual(['close', 'first']);
  });

  it('renders the header under the title and above the items', async () => {
    await render(<MenuSheet visible title="T" items={items([])} onClose={jest.fn()} header={<Text>HEAD</Text>} />);
    const texts = screen.getAllByText(/^(T|HEAD|First|Delete)$/).map((t) => t.props.children);
    expect(texts).toEqual(['T', 'HEAD', 'First', 'Delete']);
  });

  it('hidden sheet renders no header', async () => {
    await render(<MenuSheet visible={false} title="T" items={items([])} onClose={jest.fn()} header={<Text>HEAD</Text>} />);
    expect(screen.queryByText('HEAD')).toBeNull();
  });
});
