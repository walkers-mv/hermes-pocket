/**
 * Library tab (RD shell IFACE stub; the worklib lane builds C2 here). Until then: plain
 * rows to artifacts, notes, skills and the agent doc.
 */
import { ScrollView } from 'react-native';
import { useTheme } from '@/components/theme';
import { LinkRows } from '@/components/you/LinkRows';

export default function LibraryScreen() {
  const theme = useTheme();
  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.bg }} testID="library-screen">
      <LinkRows
        rows={[
          { key: 'artifacts', label: 'All artifacts', href: '/artifacts', testID: 'library-artifacts' },
          { key: 'wiki', label: 'Notes', detail: 'Wiki', href: '/wiki', testID: 'library-wiki' },
          { key: 'skills', label: 'Skills', href: '/agent/skills', testID: 'library-skills' },
          { key: 'agent', label: 'Agent', detail: 'Memory, profile and persona', href: '/agent', testID: 'library-agent' },
        ]}
      />
    </ScrollView>
  );
}
