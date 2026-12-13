/**
 * HARDEN R1: the red "Block rules NOT enforced" banner (Agent tab, Settings → Approval rules).
 * Shown only for a definite enforced === false from the bridge: Block rules are in
 * config.yaml but Hermes lacks approval_rules.deny (a `hermes update` dropped the patch).
 */
import { StyleSheet, Text, View } from 'react-native';
import { rulesNotEnforced, type RulesStatus } from '@/lib/protocol';
import { useTheme } from './theme';

export const RULES_NOT_ENFORCED = 'Block rules NOT enforced';
export const RULES_FIX = 'Commands you set to Block can run. Re-apply the Hermes patches (runbook: After hermes update).';

export function RulesBanner({ rules }: { rules: RulesStatus | null | undefined }) {
  const theme = useTheme();
  if (!rulesNotEnforced(rules)) return null;
  return (
    <View
      testID="rules-banner"
      accessibilityRole="alert"
      accessibilityLabel={`${RULES_NOT_ENFORCED}. ${rules?.reason ?? ''} ${RULES_FIX}`}
      style={[styles.banner, { backgroundColor: theme.danger }]}
    >
      <Text style={styles.title}>{RULES_NOT_ENFORCED}</Text>
      {rules?.reason ? <Text style={styles.sub}>{rules.reason}</Text> : null}
      <Text style={styles.sub}>{RULES_FIX}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: { borderRadius: 10, padding: 12, marginBottom: 12, gap: 4 },
  title: { color: '#FFFFFF', fontSize: 15, fontWeight: '700' },
  sub: { color: '#FFFFFF', fontSize: 13, lineHeight: 18 },
});
