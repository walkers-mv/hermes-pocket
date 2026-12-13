import Svg, { Line, Path, Rect } from 'react-native-svg';

/** Microphone glyph for the composer's push-to-talk button (react-native-svg, already in the build). */
export function MicIcon({ color, size = 20 }: { color: string; size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round">
      <Rect x={9} y={3} width={6} height={11} rx={3} />
      <Path d="M5 11a7 7 0 0 0 14 0" />
      <Line x1={12} y1={18} x2={12} y2={21} />
    </Svg>
  );
}
