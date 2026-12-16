/**
 * HARDEN R1: the red "Block rules NOT enforced" banner (Agent tab, Settings → Approval rules).
 * Shown only for a definite enforced === false from the bridge: Block rules are in
 * config.yaml but Hermes lacks approval_rules.deny (a `hermes update` dropped the patch).
 */
import { StyleSheet, Text, View } from 'react-native';
import { rulesNotEnforced, type RulesStatus } from '@/lib/protocol';
import { fonts, useTheme } from './theme';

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
      <Text style={[styles.title, { color: theme.onDanger }]}>{RULES_NOT_ENFORCED}</Text>
      {rules?.reason ? <Text style={[styles.sub, { color: theme.onDanger }]}>{rules.reason}</Text> : null}
      <Text style={[styles.sub, { color: theme.onDanger }]}>{RULES_FIX}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: { borderRadius: 16, padding: 14, marginBottom: 12, gap: 4 },
  title: { fontSize: 15, fontFamily: fonts.bold },
  sub: { fontSize: 13, lineHeight: 18, fontFamily: fonts.regular },
});
