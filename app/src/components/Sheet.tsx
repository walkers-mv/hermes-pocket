import type { ReactNode } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { fonts, useTheme } from './theme';

/** A plain bottom sheet: tap outside or "Done" to close. */
export function Sheet({
  visible,
  title,
  onClose,
  children,
}: {
  visible: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable style={[styles.backdrop, { backgroundColor: theme.scrim }]} onPress={onClose} accessibilityLabel="Close" />
      {/* Glass: a near-opaque `sheet` surface (it floats over content) with the card's light top edge. */}
      <View style={[styles.sheet, { backgroundColor: theme.sheet, borderColor: theme.cardEdge, paddingBottom: 12 + insets.bottom }]}>
        <View style={[styles.grabber, { backgroundColor: theme.chipBorder }]} />
        <View style={styles.header}>
          <Text style={[styles.title, { color: theme.text }]} accessibilityRole="header">
            {title}
          </Text>
          <Pressable onPress={onClose} hitSlop={10} accessibilityRole="button">
            <Text style={[styles.done, { color: theme.link }]}>Done</Text>
          </Pressable>
        </View>
        {children}
      </View>
    </Modal>
  );
}

export type MenuItem = { label: string; onPress: () => void; destructive?: boolean };

/**
 * An action list in a sheet (Android's Alert caps buttons at three). `header`, when
 * given, renders under the title and above the items (e.g. the reaction row); it
 * owns its own presses, so it must close the sheet itself, like the items do.
 */
export function MenuSheet({
  visible,
  title,
  items,
  onClose,
  header,
}: {
  visible: boolean;
  title: string;
  items: MenuItem[];
  onClose: () => void;
  header?: ReactNode;
}) {
  const theme = useTheme();
  return (
    <Sheet visible={visible} title={title} onClose={onClose}>
      {header}
      {items.map((it) => (
        <Pressable
          key={it.label}
          onPress={() => {
            onClose();
            it.onPress();
          }}
          accessibilityRole="button"
          style={({ pressed }) => [styles.menuRow, { borderTopColor: theme.border, opacity: pressed ? 0.6 : 1 }]}
        >
          <Text style={[styles.menuText, { color: it.destructive ? theme.danger : theme.text }]}>{it.label}</Text>
        </Pressable>
      ))}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1 },
  sheet: {
    maxHeight: '75%',
    borderTopLeftRadius: 26,
    borderTopRightRadius: 26,
    borderTopWidth: 1,
    borderLeftWidth: 1,
    borderRightWidth: 1,
    paddingHorizontal: 20,
    paddingTop: 8,
  },
  grabber: { alignSelf: 'center', width: 36, height: 4, borderRadius: 2, marginBottom: 10 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 },
  title: { fontSize: 18, fontFamily: fonts.semibold, letterSpacing: -0.3 },
  done: { fontSize: 16, fontFamily: fonts.semibold },
  menuRow: { paddingVertical: 15, borderTopWidth: StyleSheet.hairlineWidth },
  menuText: { fontSize: 16, fontFamily: fonts.medium },
});
