/**
 * Attachments under a user message (W2-A2). Images show a thumbnail: the local
 * file for a message sent from this device, else the bridge's signed URL
 * (GET /uploads/{id}). Tapping opens the signed URL. Files show a name chip with a
 * badge from the extension (ZIP, HTML, CSV, DOCX, PDF, …; ANYFILE).
 */
import { memo, useEffect, useState, useSyncExternalStore } from 'react';
import { Image, Linking, Pressable, StyleSheet, Text, View } from 'react-native';
import { attachmentBadge, getThumbClient, subscribeThumbClient, uploadUrl, type SentAttachment } from '@/lib/attachments';
import { fonts, useTheme } from './theme';

function Thumb({ a }: { a: SentAttachment }) {
  const theme = useTheme();
  const client = useSyncExternalStore(subscribeThumbClient, getThumbClient, getThumbClient);
  const image = a.mime.startsWith('image/');
  const [remote, setRemote] = useState<string | null>(null);
  const [broken, setBroken] = useState(false);

  useEffect(() => {
    if (!image || a.localUri || !a.uploadId || !client) return;
    let live = true;
    uploadUrl(client, a.uploadId)
      .then((u) => live && setRemote(u))
      .catch(() => live && setBroken(true)); // deleted or foreign: a plain chip
    return () => {
      live = false;
    };
  }, [image, a.localUri, a.uploadId, client]);

  const open = async () => {
    if (!a.uploadId || !client) return;
    try {
      await Linking.openURL(await uploadUrl(client, a.uploadId));
    } catch {
      // nothing to open
    }
  };
  const src = !broken ? (a.localUri ?? remote) : null;
  return (
    <Pressable
      onPress={() => void open()}
      disabled={!a.uploadId}
      accessibilityRole={a.uploadId ? 'button' : undefined}
      accessibilityLabel={`Attachment ${a.name}${a.sizeText ? `, ${a.sizeText}` : ''}`}
      style={[styles.item, { borderColor: theme.border, backgroundColor: theme.surface }]}
    >
      {image && src ? (
        <Image testID="attachment-thumb" source={{ uri: src }} style={styles.image} onError={() => setBroken(true)} accessibilityIgnoresInvertColors />
      ) : (
        <View style={styles.file}>
          <Text testID="attachment-badge" style={{ color: theme.textDim, fontSize: 11, fontFamily: fonts.bold }}>
            {attachmentBadge(a)}
          </Text>
          <Text style={{ color: theme.text, fontSize: 12, fontFamily: fonts.regular }} numberOfLines={2}>
            {a.name}
          </Text>
        </View>
      )}
    </Pressable>
  );
}

function MessageAttachmentsImpl({ attachments }: { attachments: SentAttachment[] }) {
  if (!attachments.length) return null;
  return (
    <View style={styles.row}>
      {attachments.map((a, i) => (
        <Thumb key={`${a.uploadId ?? a.name}_${i}`} a={a} />
      ))}
    </View>
  );
}

export const MessageAttachments = memo(MessageAttachmentsImpl);

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 6, marginBottom: 4 },
  item: { borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  image: { width: 120, height: 120 },
  file: { width: 120, minHeight: 56, padding: 8, gap: 2 },
});
