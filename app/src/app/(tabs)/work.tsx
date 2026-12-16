/**
 * Work tab (RD shell IFACE stub; the worklib lane builds C1 here). Until then: plain
 * rows to the screens the drawer used to open, so nothing is unreachable.
 */
import { ScrollView } from 'react-native';
import { useTheme } from '@/components/theme';
import { LinkRows } from '@/components/you/LinkRows';

export default function WorkScreen() {
  const theme = useTheme();
  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.bg }} testID="work-screen">
      <LinkRows
        rows={[
          { key: 'inbox', label: 'All notifications', href: '/inbox', testID: 'work-inbox' },
          { key: 'jobs', label: 'All jobs', detail: 'Scheduled', href: '/jobs', testID: 'work-jobs' },
          { key: 'kanban', label: 'Board', detail: 'Kanban', href: '/kanban', testID: 'work-kanban' },
        ]}
      />
    </ScrollView>
  );
}
