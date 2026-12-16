import * as Clipboard from 'expo-clipboard';
import { memo, useMemo, useState, type ReactNode } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View, type TextStyle, type ViewStyle } from 'react-native';
import { useMarkdown } from 'react-native-marked';
import { SafeRenderer } from './SafeRenderer';
import { fonts, useTheme, type Theme } from './theme';

function CodeBlock({ text, language, theme }: { text: string; language?: string; theme: Theme }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await Clipboard.setStringAsync(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <View style={[styles.code, { backgroundColor: theme.code, borderColor: theme.border }]}>
      <View style={[styles.codeHeader, { borderBottomColor: theme.border }]}>
        <Text style={[styles.codeLang, { color: theme.textDim }]}>{language || 'code'}</Text>
        <Pressable onPress={copy} hitSlop={10} accessibilityRole="button" accessibilityLabel="Copy code">
          <Text style={[styles.copy, { color: theme.link }]}>{copied ? 'Copied' : 'Copy'}</Text>
        </Pressable>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        <Text selectable style={[styles.codeText, { color: theme.text }]}>
          {text.replace(/\n$/, '')}
        </Text>
      </ScrollView>
    </View>
  );
}

/** Links and images go through SafeRenderer (no remote image loads, confirmed links only). */
class AppRenderer extends SafeRenderer {
  constructor(private readonly theme: Theme) {
    super(theme.link); // accent is a fill; link text uses `link`
  }
  code(text: string, language?: string, _c?: ViewStyle, _t?: TextStyle): ReactNode {
    return <CodeBlock key={this.getKey()} text={text} language={language} theme={this.theme} />;
  }
  /** Glass: a table sits in a rounded surface container; its grid is hairlines, its outer edge is the container's. */
  table(header: ReactNode[][], rows: ReactNode[][][], tableStyle?: ViewStyle, rowStyle?: ViewStyle, cellStyle?: ViewStyle): ReactNode {
    const t = this.theme;
    return (
      <View key={this.getKey()} style={[styles.table, { backgroundColor: t.surface, borderColor: t.chipBorder }]}>
        {/* The grid's own outer hairline sits just outside the clip, under the container's edge. */}
        <View style={styles.tableGrid}>
          {super.table(header, rows, { ...tableStyle, borderWidth: StyleSheet.hairlineWidth, borderColor: t.border }, rowStyle, cellStyle)}
        </View>
      </View>
    );
  }
}

function MarkdownImpl({ value }: { value: string }) {
  const theme = useTheme();
  const renderer = useMemo(() => new AppRenderer(theme), [theme]);
  const elements = useMarkdown(value, {
    renderer,
    colorScheme: theme.dark ? 'dark' : 'light',
    theme: {
      colors: { text: theme.text, link: theme.link, border: theme.border, code: theme.code },
    },
    styles: {
      text: { fontSize: 16, lineHeight: 23, color: theme.text, fontFamily: fonts.regular },
      strong: { fontFamily: fonts.semibold, fontWeight: 'normal' },
      h1: { fontFamily: fonts.semibold, fontWeight: 'normal', letterSpacing: -0.4 },
      h2: { fontFamily: fonts.semibold, fontWeight: 'normal', letterSpacing: -0.3 },
      h3: { fontFamily: fonts.semibold, fontWeight: 'normal' },
      h4: { fontFamily: fonts.semibold, fontWeight: 'normal' },
      h5: { fontFamily: fonts.semibold, fontWeight: 'normal' },
      h6: { fontFamily: fonts.semibold, fontWeight: 'normal' },
      paragraph: { marginVertical: 4 },
      codespan: { fontFamily: 'monospace', fontSize: 14, backgroundColor: theme.code },
    },
  });
  return <View>{elements}</View>;
}

export const Markdown = memo(MarkdownImpl);

const styles = StyleSheet.create({
  table: { borderWidth: 1, borderRadius: 12, overflow: 'hidden', marginVertical: 6 },
  tableGrid: { margin: -StyleSheet.hairlineWidth },
  code: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, marginVertical: 6, overflow: 'hidden' },
  codeHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  codeLang: { fontSize: 12, fontFamily: 'monospace' },
  copy: { fontSize: 13, fontFamily: fonts.semibold },
  codeText: { fontFamily: 'monospace', fontSize: 13, lineHeight: 19, padding: 10 },
});
