/** You tab (RD shell). IFACE stub: Settings and the screens hanging off it. */
import { ScrollView } from 'react-native';
import { useTheme } from '@/components/theme';
import { LinkRows } from '@/components/you/LinkRows';

export default function YouScreen() {
  const theme = useTheme();
  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.bg }} testID="you-screen">
      <LinkRows
        rows={[
          { key: 'settings', label: 'Settings', href: '/settings', testID: 'you-settings' },
          { key: 'rules', label: 'Approval rules', href: '/settings/approval-rules', testID: 'you-rules' },
          { key: 'agent', label: 'Agent & box status', href: '/agent', testID: 'you-agent' },
        ]}
      />
    </ScrollView>
  );
}
