/**
 * react-native-svg drops the alpha of a <Stop stopColor> (extractGradient keeps the RGB and
 * takes alpha from stopOpacity alone), so an rgba() token in a gradient stop renders OPAQUE.
 * Split the token: rgb for stopColor, its alpha folded into stopOpacity.
 */
export function stopProps(color: string, opacity = 1): { stopColor: string; stopOpacity: number } {
  const rgba = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(color);
  if (rgba) {
    const a = rgba[4] == null ? 1 : Number(rgba[4]);
    return { stopColor: `rgb(${rgba[1]},${rgba[2]},${rgba[3]})`, stopOpacity: a * opacity };
  }
  const hex8 = /^#([0-9a-f]{6})([0-9a-f]{2})$/i.exec(color);
  if (hex8) return { stopColor: `#${hex8[1]}`, stopOpacity: (parseInt(hex8[2], 16) / 255) * opacity };
  return { stopColor: color, stopOpacity: opacity };
}
