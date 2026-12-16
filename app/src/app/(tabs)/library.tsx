/**
 * RD Library tab (C2, wireframe C2-Knowledge): artifacts, notes, skills and the agent
 * docs in one searchable place.
 *   - One search (B7 GET /search, debounced, ≥2 chars; fallback: /wiki/search + a
 *     client-side filter of /library page 1, skills and the agent docs).
 *   - Type chips All · Artifacts · Notes · Skills · Agent. Without a query: All = the
 *     agenda strip + "recently touched" grid (B8; fallback: artifacts only, with a
 *     hint); Artifacts = the library list (Pages/Files/Images/Pinned) + "All artifacts";
 *     Notes = agenda, wiki roots, "All notes"; Skills = the skills list; Agent = the
 *     three agent docs + agent & box status.
 * Every old destination stays one tap away: /artifacts, /wiki, /wiki/agenda,
 * /agent/skills, /agent/doc, /agent.
 */
import { router, useFocusEffect, useNavigation } from 'expo-router';
import { useCallback, useLayoutEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Alert, Linking, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ConnectionBanner } from '@/components/ConnectionBanner';
import { AgendaStrip, EntryRows, NavRow, RecentGrid, SearchField } from '@/components/library/Parts';
import { useLibrarySearch } from '@/components/library/useLibrarySearch';
import { fonts, typography, useTheme } from '@/components/theme';
import { FilterChips, type Chip } from '@/components/work/FilterChips';
import { ErrorLine, MoreRow, Section, SectionHead } from '@/components/work/Sections';
import { DOC_FILES, DOC_TITLES, fetchAgentSkills, routeMissing, type DocKey } from '@/lib/agent';
import { useApp } from '@/lib/AppContext';
import { uploadUrl } from '@/lib/attachments';
import { fetchLibraryPage, isImage, kindText, LIBRARY_TABS, openPlan, TAB_LABELS, type LibraryItem, type LibraryTab } from '@/lib/library';
import type { Skill } from '@/lib/protocol';
import { fetchRecent, LIB_TYPES, type LibEntry, type LibType } from '@/lib/search';
import { relativeTime } from '@/lib/time';
import { fetchTasksDueToday, getRoots, isUnavailable, type WikiRoot } from '@/lib/wiki';

type LibFilter = 'all' | LibType;
const CHIPS: Chip<LibFilter>[] = [
  { key: 'all', label: 'All' },
  { key: 'artifact', label: 'Artifacts' },
  { key: 'note', label: 'Notes' },
  { key: 'skill', label: 'Skills' },
  { key: 'agent', label: 'Agent' },
];
const ARTIFACT_PREVIEW = 20;
const DOCS: DocKey[] = ['memory', 'user', 'persona'];

type Load<T> = { phase: 'loading' } | { phase: 'ready'; value: T } | { phase: 'error'; message: string };

export default function LibraryScreen() {
  const theme = useTheme();
  const navigation = useNavigation();
  const { client, conn, reportError } = useApp();
  const online = conn === 'ok' && !!client;

  useLayoutEffect(() => {
    navigation.setOptions?.({ headerShown: false });
  }, [navigation]);

  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<LibFilter>('all');
  const [artTab, setArtTab] = useState<LibraryTab>('pages');
  const [recent, setRecent] = useState<Load<{ items: LibEntry[]; partial: boolean }>>({ phase: 'loading' });
  const [due, setDue] = useState<number | null | 'off'>(null);
  const [arts, setArts] = useState<Partial<Record<LibraryTab, Load<LibraryItem[]>>>>({});
  const [skills, setSkills] = useState<Load<Skill[]> | null>(null);
  const [roots, setRoots] = useState<WikiRoot[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const types = useMemo<readonly LibType[]>(() => (filter === 'all' ? LIB_TYPES : [filter]), [filter]);
  const search = useLibrarySearch(online ? client : null, query, types, reportError);

  const loadRecent = useCallback(async () => {
    if (!client) return;
    try {
      setRecent({ phase: 'ready', value: await fetchRecent(client) });
    } catch (e) {
      reportError(e);
      setRecent((r) => (r.phase === 'ready' ? r : { phase: 'error', message: e instanceof Error ? e.message : 'Couldn’t load' }));
    }
  }, [client, reportError]);

  const loadAgenda = useCallback(async () => {
    if (!client) return;
    try {
      const t = await fetchTasksDueToday(client);
      setDue(isUnavailable(t) ? 'off' : t.length);
    } catch (e) {
      if (!routeMissing(e)) reportError(e);
    }
  }, [client, reportError]);

  const loadArts = useCallback(
    async (tab: LibraryTab) => {
      if (!client) return;
      try {
        const p = await fetchLibraryPage(client, tab, null, ARTIFACT_PREVIEW);
        setArts((a) => ({ ...a, [tab]: { phase: 'ready', value: p.items } }));
      } catch (e) {
        if (!routeMissing(e)) reportError(e);
        setArts((a) => ({
          ...a,
          [tab]: { phase: 'error', message: routeMissing(e) ? 'Your bridge can’t list these yet. Open All artifacts.' : e instanceof Error ? e.message : 'Couldn’t load' },
        }));
      }
    },
    [client, reportError],
  );

  const loadSkills = useCallback(async () => {
    if (!client) return;
    try {
      const s = await fetchAgentSkills(client).catch((e: unknown) => (routeMissing(e) ? client.skills() : Promise.reject(e)));
      setSkills({ phase: 'ready', value: s });
    } catch (e) {
      reportError(e);
      setSkills({ phase: 'error', message: e instanceof Error ? e.message : 'Couldn’t load skills' });
    }
  }, [client, reportError]);

  const loadRoots = useCallback(async () => {
    if (!client) return;
    try {
      const r = await getRoots(client);
      setRoots(isUnavailable(r) ? [] : r);
    } catch (e) {
      reportError(e);
    }
  }, [client, reportError]);

  /** What the current chip shows without a query. */
  const loadFor = useCallback(
    async (f: LibFilter, tab: LibraryTab) => {
      if (!online) return;
      if (f === 'all') await Promise.all([loadRecent(), loadAgenda()]);
      else if (f === 'artifact') await loadArts(tab);
      else if (f === 'note') await Promise.all([loadAgenda(), loadRoots(), loadRecent()]);
      else if (f === 'skill') await loadSkills();
    },
    [online, loadRecent, loadAgenda, loadArts, loadRoots, loadSkills],
  );

  useFocusEffect(
    useCallback(() => {
      void loadFor(filter, artTab);
    }, [loadFor, filter, artTab]),
  );

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await loadFor(filter, artTab);
    setRefreshing(false);
  }, [loadFor, filter, artTab]);

  const openItem = async (item: LibraryItem) => {
    const plan = openPlan(item);
    if (plan.kind === 'artifact') {
      router.push({ pathname: '/artifact/[id]', params: { id: plan.id } });
      return;
    }
    try {
      const url = plan.kind === 'external' ? plan.url : client ? await uploadUrl(client, plan.id) : null;
      if (!url) throw new Error('Not connected');
      await Linking.openURL(url);
    } catch (e) {
      reportError(e);
      Alert.alert('Couldn’t open', e instanceof Error ? e.message : 'Try again when connected.');
    }
  };

  const searching = search.phase !== 'idle';

  const agenda = due === 'off' ? null : (
    <Section testID="library-section-agenda">
      <AgendaStrip due={due} />
    </Section>
  );

  const body = () => {
    if (searching) {
      return (
        <Section testID="library-section-results">
          <View accessibilityLiveRegion="polite">
            {search.phase === 'short' ? (
              <Text style={[styles.hint, { color: theme.textDim }]}>Type at least 2 characters.</Text>
            ) : search.phase === 'offline' ? (
              <Text style={[styles.hint, { color: theme.textDim }]} testID="library-search-offline">
                Search needs a connection to your box.
              </Text>
            ) : search.phase === 'loading' ? (
              <ActivityIndicator testID="library-searching" color={theme.textDim} style={styles.spinner} />
            ) : search.phase === 'error' ? (
              <Text style={[styles.hint, { color: theme.danger }]}>{search.message}</Text>
            ) : search.result.items.length === 0 ? (
              <Text style={[styles.hint, { color: theme.textDim }]} testID="library-no-results">
                Nothing matches “{query.trim()}”.
              </Text>
            ) : (
              <EntryRows items={search.result.items} testID="library-results" />
            )}
          </View>
          {search.phase === 'done' && search.result.fallback ? (
            <Text style={[styles.hint, { color: theme.textDim }]} testID="library-search-fallback">
              Searching titles and notes only. Update the bridge to search everything, artifact text included.
            </Text>
          ) : null}
          {search.phase === 'done' && search.result.truncated ? (
            <Text style={[styles.hint, { color: theme.textDim }]}>Showing the first matches. Narrow the search for more.</Text>
          ) : null}
        </Section>
      );
    }
    switch (filter) {
      case 'all':
        return (
          <>
            {agenda}
            <Section testID="library-section-recent">
              <Text style={[styles.recentHead, { color: theme.textDim }]} accessibilityRole="header">
                Recently touched by you or Hermes
              </Text>
              {recent.phase === 'loading' ? (
                online ? <ActivityIndicator color={theme.textDim} style={styles.spinner} /> : <Text style={[styles.hint, { color: theme.textDim }]}>Loads when your box is reachable.</Text>
              ) : recent.phase === 'error' ? (
                <ErrorLine text={recent.message} onRetry={() => void loadRecent()} testID="library-recent-error" />
              ) : recent.value.items.length === 0 ? (
                <Text style={[styles.hint, { color: theme.textDim }]}>Nothing yet. Pages Hermes makes and notes you edit show up here.</Text>
              ) : (
                <RecentGrid items={recent.value.items} />
              )}
              {recent.phase === 'ready' && recent.value.partial ? (
                <Text style={[styles.hint, { color: theme.textDim }]} testID="library-recent-partial">
                  Showing artifacts only. Update the bridge to see notes and skills here too.
                </Text>
              ) : null}
            </Section>
            <Section testID="library-section-browse">
              <SectionHead title="Browse" />
              <NavRow label="All artifacts" detail="Pages, files, images, pinned" onPress={() => router.push('/artifacts')} testID="library-artifacts" />
              <NavRow label="Notes" detail="Wiki" onPress={() => router.push('/wiki')} testID="library-wiki" />
              <NavRow label="Skills" onPress={() => router.push('/agent/skills')} testID="library-skills" />
              <NavRow label="Agent" detail="Memory, profile, persona and box status" onPress={() => router.push('/agent')} testID="library-agent" />
            </Section>
          </>
        );
      case 'artifact': {
        const st = arts[artTab] ?? (online ? { phase: 'loading' as const } : null);
        return (
          <Section testID="library-section-artifacts">
            <View style={styles.subChips}>
              <FilterChips
                chips={LIBRARY_TABS.map((t) => ({ key: t, label: TAB_LABELS[t] }))}
                value={artTab}
                onChange={setArtTab}
                testIDPrefix="library-art"
                secondary
              />
            </View>
            {st === null ? (
              <Text style={[styles.hint, { color: theme.textDim }]} testID="library-artifacts-offline">
                Loads when your box is reachable.
              </Text>
            ) : st.phase === 'loading' ? (
              <ActivityIndicator color={theme.textDim} style={styles.spinner} />
            ) : st.phase === 'error' ? (
              <ErrorLine text={st.message} onRetry={() => void loadArts(artTab)} testID="library-artifacts-error" />
            ) : st.value.length === 0 ? (
              <Text style={[styles.hint, { color: theme.textDim }]}>Nothing here yet.</Text>
            ) : (
              st.value.map((i) => (
                <NavRow
                  key={`${i.kind}:${i.id}`}
                  label={i.title}
                  detail={[kindText(i), relativeTime(i.createdAt), i.pinned ? 'Pinned' : null].filter(Boolean).join(' · ')}
                  onPress={() => void openItem(i)}
                  thumbUrl={isImage(i) ? i.thumbUrl : null}
                  testID={`library-item-${i.id}`}
                />
              ))
            )}
            <MoreRow label="All artifacts" onPress={() => router.push({ pathname: '/artifacts', params: { tab: artTab } })} testID="library-artifacts" />
          </Section>
        );
      }
      case 'note':
        return (
          <>
            {agenda}
            <Section testID="library-section-notes">
              <SectionHead title="Notes" />
              <NavRow label="All notes" detail="Browse the wiki" onPress={() => router.push('/wiki')} testID="library-wiki" />
              {(roots ?? []).map((r) => (
                <NavRow key={r.id} label={r.title} detail={r.writable ? null : 'Read only'} onPress={() => router.push({ pathname: '/wiki', params: { root: r.id } })} testID={`library-root-${r.id}`} />
              ))}
            </Section>
            {recent.phase === 'ready' && recent.value.items.some((e) => e.type === 'note') ? (
              <Section testID="library-section-recent-notes">
                <SectionHead title="Recently edited" />
                <EntryRows items={recent.value.items.filter((e) => e.type === 'note')} testID="library-recent-notes" />
              </Section>
            ) : null}
          </>
        );
      case 'skill':
        return (
          <Section testID="library-section-skills">
            {!skills && !online ? (
              <Text style={[styles.hint, { color: theme.textDim }]} testID="library-skills-offline">
                Loads when your box is reachable.
              </Text>
            ) : !skills || skills.phase === 'loading' ? (
              <ActivityIndicator color={theme.textDim} style={styles.spinner} />
            ) : skills.phase === 'error' ? (
              <ErrorLine text={skills.message} onRetry={() => void loadSkills()} testID="library-skills-error" />
            ) : skills.value.length === 0 ? (
              <Text style={[styles.hint, { color: theme.textDim }]}>No skills installed.</Text>
            ) : (
              skills.value.map((s) => <NavRow key={s.name} label={s.name} detail={s.description} onPress={() => router.push('/agent/skills')} testID={`library-skill-${s.name}`} />)
            )}
            <MoreRow label="All skills" onPress={() => router.push('/agent/skills')} testID="library-skills" />
          </Section>
        );
      case 'agent':
        return (
          <Section testID="library-section-agent">
            {DOCS.map((k) => (
              <NavRow key={k} label={DOC_TITLES[k]} detail={DOC_FILES[k]} onPress={() => router.push({ pathname: '/agent/doc', params: { which: k } })} testID={`library-doc-${k}`} />
            ))}
            <NavRow label="Agent & box status" detail="Models, jobs, patches, devices" onPress={() => router.push('/agent')} testID="library-agent" />
          </Section>
        );
    }
  };

  return (
    <SafeAreaView edges={['top']} style={styles.flex} testID="library-screen">
      <View style={styles.header}>
        <Text style={[styles.h1, { color: theme.text }]} accessibilityRole="header">
          Library
        </Text>
      </View>
      <ConnectionBanner />
      <View style={styles.searchWrap}>
        <SearchField value={query} onChange={setQuery} />
      </View>
      <View>
        <FilterChips chips={CHIPS} value={filter} onChange={setFilter} testIDPrefix="library-chip" />
      </View>
      <ScrollView
        testID="library-scroll"
        style={styles.flex}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void onRefresh()} tintColor={theme.textDim} />}
      >
        {body()}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { paddingHorizontal: 20, paddingTop: 22, paddingBottom: 14 },
  h1: { ...typography.title },
  searchWrap: { paddingHorizontal: 20, paddingBottom: 4 },
  content: { paddingTop: 4, paddingBottom: 32 },
  subChips: { marginHorizontal: -20 },
  recentHead: { fontSize: 14, fontFamily: fonts.regular, marginBottom: 12 },
  hint: { ...typography.meta, paddingVertical: 8 },
  spinner: { paddingVertical: 16 },
});
