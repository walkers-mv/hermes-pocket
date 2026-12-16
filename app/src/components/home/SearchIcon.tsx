import Svg, { Circle, Path } from 'react-native-svg';

/** Magnifier glyph at the start of the Chats search field (G1). Decorative. */
export function SearchIcon({ color, size = 17 }: { color: string; size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round">
      <Circle cx={11} cy={11} r={7} />
      <Path d="M20 20l-4-4" />
    </Svg>
  );
}
