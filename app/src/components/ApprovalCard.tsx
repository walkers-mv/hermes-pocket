/**
 * RD-C1: the one approval card (Chats Pulse, Inbox: `full`; Work row: `compact`;
 * Chat dock: `docked`). It owns the network:
 *   - Approve / Deny → postApproval once|deny, bound to model.approvalId (R1, R2)
 *   - admin "Always" (PLAN.md §0) → confirm sheet with the exact glob → alwaysAllow()
 *     (custom Auto rule via PUT /approval-rules with If-Match, then `once`)
 * States: pending (countdown) · sending · answered · stale (409 approval_stale →
 * "Answered elsewhere") · expired · offline · unbound (`/health` approvals.bound
 * false → no buttons, explained). F1/F2 (R4): Approve and Always need the whole
 * command (`commandComplete`, via approvalActions); a description alone, an empty, cut
 * or fallback-derived command leaves only Deny. Never logs the command.
 */
import { router } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { ApiError } from '@/lib/api';
import { useApp } from '@/lib/AppContext';
import {
  alwaysAllow,
  AlwaysError,
  APPROVAL_ACTION_COPY,
  approvalActions,
  alwaysEligibility,
  loadRulesForAlways,
  type ApprovalCardModel,
  type ApprovalTrigger,
} from '@/lib/approvals';
import type { RulesDoc } from '@/lib/approvalRules';
import { postApproval } from '@/lib/chatSurface';
import { approvalOutcome, approvalView, canAnswer, formatCountdown, type ApprovalLocal, type ApprovalView } from '@/lib/inbox';
import { cardStyle } from './glass';
import { Sheet } from './Sheet';
import { font, radii, useTheme } from './theme';
import { ChipButton, PrimaryButton, youText } from './you/kit';
import { GlowWrap } from './work/FilterChips';

export type { ApprovalCardModel, ApprovalTrigger };

export type ApprovalCardProps = {
  model: ApprovalCardModel;
  /** Pulse/Inbox full, Work row compact ("Review"), Chat docked. */
  variant: 'full' | 'compact' | 'docked';
  /** Header tap / "Review". */
  onOpenChat?: () => void;
  /** After a successful answer, for list refresh. */
  onAnswered?: (choice: 'once' | 'deny' | 'always') => void;
  /**
   * `docked` only: the card's maxHeight (the chat dock bounds it against the viewport). When
   * set, the command sits in a ScrollView that shrinks and scrolls, so the header, title,
   * buttons and status stay put; the whole command is still rendered inside it.
   */
  maxHeight?: number;
  testID?: string;
};

export const APPROVAL_COPY = {
  unbound:
    'This box can’t take answers from the phone yet (Hermes needs the approval-binding patch). Answer it on the box; unanswered means denied.',
  offline: 'Offline: answer when you’re back online.',
  /** F1/F2: no complete command to show, so only Deny (shared with every surface). */
  noContent: APPROVAL_ACTION_COPY.incomplete,
  stale: 'Answered elsewhere',
  expired: 'Expired: unanswered, so Hermes denied it',
  alwaysTitle: 'Always allow this command?',
  alwaysBody:
    'Adds an Auto rule for exactly this command. It applies to all future commands that match, in every chat and job, until you remove it in Approval rules. Then this one is approved once.',
  rulesChanged: 'The rules changed on the box since you opened this. Check the rule again.',
  rulesUnavailable: 'Rules can’t be edited from the phone on this box, so “Always” isn’t available. Approve once, or make a rule on the box.',
  notEligible: 'This command can’t become a rule as it is (or a Block rule already names it). Approve once, or edit the rules.',
  ruleSavedStale: 'Rule saved. This approval was already answered elsewhere.',
};

/** Boxes where GET /approval-rules said 501/403: "Always" stays hidden for this app run. */
const rulesUnavailableFor = new WeakSet<object>();

const RESOLVED: Record<string, string> = { once: 'Approved once', deny: 'Denied', always: 'Approved · rule saved' };

function statusLine(view: ApprovalView, always: boolean): string {
  switch (view.status) {
    case 'pending':
      return view.error ?? (view.secondsLeft === null ? 'Hermes is waiting for you.' : `Expires in ${formatCountdown(view.secondsLeft)}`);
    case 'sending':
      return 'Sending…';
    case 'resolved':
      return view.choice ? RESOLVED[always && view.choice === 'once' ? 'always' : view.choice] : 'Answered';
    case 'expired':
      return APPROVAL_COPY.expired;
    case 'closed':
      return APPROVAL_COPY.stale;
  }
}

type AlwaysState =
  | { phase: 'idle' }
  | { phase: 'loading' }
  | { phase: 'confirm'; doc: RulesDoc; glob: string; notice: string | null }
  | { phase: 'saving'; doc: RulesDoc; glob: string };

export function ApprovalCard({ model, variant, onOpenChat, onAnswered, maxHeight, testID = `approval-card-${model.approvalId}` }: ApprovalCardProps) {
  const theme = useTheme();
  const { height: windowHeight } = useWindowDimensions();
  const { client, conn, health, reportError } = useApp();
  const [local, setLocal] = useState<ApprovalLocal>({ phase: 'idle' });
  const [now, setNow] = useState(() => Date.now() / 1000);
  const [always, setAlways] = useState<AlwaysState>({ phase: 'idle' });
  const [viaAlways, setViaAlways] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  /** A Block rule already names this command (found when Always loaded the rules). */
  const [ruleConflict, setRuleConflict] = useState(false);
  const [, bump] = useState(0);

  // One card instance may be handed the next approval (the chat dock): start clean for
  // it during render, and drop any async result that belongs to the previous one.
  const [forId, setForId] = useState(model.approvalId);
  if (forId !== model.approvalId) {
    setForId(model.approvalId);
    setLocal({ phase: 'idle' });
    setAlways({ phase: 'idle' });
    setViaAlways(false);
    setNote(null);
    setRuleConflict(false);
  }
  const currentId = useRef<string | null>(model.approvalId);
  useEffect(() => {
    currentId.current = model.approvalId;
    return () => {
      currentId.current = null;
    };
  }, [model.approvalId]);
  const stale = (id: string) => currentId.current !== id;

  const answeredElsewhere = !!model.answered && local.phase !== 'answered';
  const view: ApprovalView = answeredElsewhere
    ? { status: 'resolved', choice: model.answered?.choice === 'once' || model.answered?.choice === 'deny' ? model.answered.choice : null }
    : approvalView({ approvalState: null, expiresAt: model.expiresAt }, local, now);

  const ticking = model.expiresAt !== null && (view.status === 'pending' || view.status === 'sending');
  useEffect(() => {
    if (!ticking) return;
    const t = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(t);
  }, [ticking]);

  const h = health && health !== 'error' ? health : null;
  const unbound = h?.approvals?.bound === false;
  const offline = conn !== 'ok';
  // F1/F2: Approve/Always need the whole command; a description never counts.
  const hasContent = model.commandComplete && !!model.command.trim();
  // Approve/Deny/Always are off while the Always flow is loading rules, confirming or saving.
  const open = canAnswer(view) && !offline && !unbound && !!client && always.phase === 'idle';
  const done = view.status === 'resolved' || view.status === 'expired' || view.status === 'closed';
  const rulesKnownUnavailable = !!client && rulesUnavailableFor.has(client);
  const eligibility = alwaysEligibility(model, health, rulesKnownUnavailable ? 'unavailable' : undefined);
  const showButtons = !done && !unbound;
  // The one shared rule (lib/approvals.ts): what may be sent right now.
  const actions = approvalActions(model, { canAnswer: open, health, rules: rulesKnownUnavailable ? 'unavailable' : undefined });
  const showAlways = showButtons && eligibility.ok && hasContent;
  const showMakeRule = showButtons && ((!eligibility.ok && eligibility.reason === 'unsafe_command') || (ruleConflict && h?.admin === true));

  const answer = async (choice: 'once' | 'deny') => {
    if (!client || !(choice === 'once' ? actions.once : actions.deny)) return;
    const id = model.approvalId;
    setNote(null);
    setLocal({ phase: 'sending', choice });
    try {
      await postApproval(client, model.sessionId, model.runId, id, choice);
      if (stale(id)) return;
      setLocal(approvalOutcome(choice, null));
      onAnswered?.(choice);
    } catch (e) {
      if (stale(id)) return;
      if (e instanceof ApiError && e.serverCode === 'approval_binding_unavailable') {
        setLocal({ phase: 'error', message: APPROVAL_COPY.unbound });
        return;
      }
      // F1: the bridge refuses `once` for a command it doesn't hold whole. Still pending: Deny works.
      if (e instanceof ApiError && e.serverCode === 'approval_incomplete') {
        setLocal({ phase: 'error', message: APPROVAL_ACTION_COPY.incomplete });
        return;
      }
      if (!(e instanceof ApiError && (e.status === 409 || e.status === 404 || e.status === 410))) reportError(e);
      setLocal(approvalOutcome(choice, e));
    }
  };

  const startAlways = async () => {
    if (!client || !actions.always || !eligibility.ok) return;
    const id = model.approvalId;
    setNote(null);
    setAlways({ phase: 'loading' });
    try {
      const doc = await loadRulesForAlways(client);
      if (stale(id)) return;
      const el = alwaysEligibility(model, health, doc);
      if (!el.ok) {
        setAlways({ phase: 'idle' });
        setRuleConflict(true);
        setNote(APPROVAL_COPY.notEligible);
        return;
      }
      setAlways({ phase: 'confirm', doc, glob: el.glob, notice: null });
    } catch (e) {
      if (stale(id)) return;
      setAlways({ phase: 'idle' });
      if (e instanceof AlwaysError && e.reason === 'rules_unavailable') {
        rulesUnavailableFor.add(client);
        bump((n) => n + 1);
        setNote(APPROVAL_COPY.rulesUnavailable);
      } else {
        reportError(e);
        setNote(e instanceof ApiError && e.code === 'network' ? 'Couldn’t reach your box. Try again.' : 'Couldn’t load the rules. Try again.');
      }
    }
  };

  const confirmAlways = async () => {
    if (always.phase !== 'confirm' || !client) return;
    const { doc, glob } = always;
    const id = model.approvalId;
    setAlways({ phase: 'saving', doc, glob });
    setLocal({ phase: 'sending', choice: 'once' });
    try {
      await alwaysAllow(client, model, { etag: doc.etag });
      if (stale(id)) return;
      setAlways({ phase: 'idle' });
      setViaAlways(true);
      setLocal(approvalOutcome('once', null));
      onAnswered?.('always');
    } catch (e) {
      if (stale(id)) return;
      setLocal({ phase: 'idle' });
      if (e instanceof AlwaysError) {
        if (e.reason === 'rules_changed') {
          let fresh = e.doc;
          if (!fresh) {
            try {
              fresh = await loadRulesForAlways(client);
            } catch {
              fresh = null;
            }
            if (stale(id)) return;
          }
          if (fresh) {
            setAlways({ phase: 'confirm', doc: fresh, glob, notice: APPROVAL_COPY.rulesChanged });
            return;
          }
          setAlways({ phase: 'idle' });
          setNote(APPROVAL_COPY.rulesChanged);
          return;
        }
        setAlways({ phase: 'idle' });
        if (e.reason === 'rules_unavailable') {
          rulesUnavailableFor.add(client);
          setNote(APPROVAL_COPY.rulesUnavailable);
        } else {
          setRuleConflict(true);
          setNote(APPROVAL_COPY.notEligible);
        }
        return;
      }
      // The rule went in (or failed for another reason); the answer is what failed.
      setAlways({ phase: 'idle' });
      if (e instanceof ApiError && e.serverCode === 'approval_incomplete') {
        setLocal({ phase: 'error', message: APPROVAL_ACTION_COPY.incomplete });
        return;
      }
      const out = approvalOutcome('once', e);
      if (out.phase === 'gone') setNote(APPROVAL_COPY.ruleSavedStale);
      else reportError(e);
      setLocal(out);
    }
  };

  const title = model.description.trim() || 'Run a shell command';
  const bounded = variant === 'docked' && maxHeight !== undefined;
  const command = (
    <Text selectable testID={`${testID}-command`} style={[styles.mono, { color: theme.text, backgroundColor: theme.surface, borderColor: theme.border }]}>
      {model.command}
    </Text>
  );
  // The Always sheet (Sheet caps at 75% of the window): the notice, glob and explanation
  // scroll; Cancel / Add rule stay below them, always reachable.
  const sheetScrollMax = Math.max(120, windowHeight * 0.75 - 190);
  const statusText = unbound && !done ? APPROVAL_COPY.unbound : offline && !done ? APPROVAL_COPY.offline : !hasContent && !done ? APPROVAL_COPY.noContent : statusLine(view, viaAlways);
  // Green only for an approval; Denied / unknown stay neutral.
  const approved = view.status === 'resolved' && view.choice === 'once';
  const statusColor = (view.status === 'pending' && view.error) || (unbound && !done) ? theme.danger : approved ? theme.successText : theme.textDim;
  const countdown = view.status === 'pending' && view.secondsLeft !== null ? formatCountdown(view.secondsLeft) : null;
  // A quiet pending card has no footer: `full` shows its countdown in the header; `docked`
  // keeps the footer only to carry a countdown.
  const quietPending = view.status === 'pending' && !view.error && !offline && !unbound && hasContent;
  const showStatus = !(quietPending && (variant === 'full' || countdown === null));
  const sendingChoice = view.status === 'sending' ? view.choice : null;

  if (variant === 'compact') {
    const compactTitle = model.description.trim() || 'Approve shell command';
    return (
      <View testID={testID} style={[styles.compact, { borderBottomColor: theme.border }]} accessibilityLiveRegion="polite">
        {/* A crisp dot like the Work tab's other rows (no halo). */}
        <View style={[styles.compactDot, { backgroundColor: done ? theme.textDim : theme.badge }]} />
        <View style={styles.compactBody}>
          <Text style={[styles.compactTitle, { color: theme.text }]} numberOfLines={1}>
            {compactTitle}
          </Text>
          {model.command.trim() ? (
            <Text style={[styles.monoSmall, { color: theme.textDim }]} numberOfLines={1}>
              {model.command}
            </Text>
          ) : (
            <Text style={[styles.statusSmall, { color: theme.textDim }]} numberOfLines={1}>
              Open the chat to see what it runs
            </Text>
          )}
          {(done || unbound) && (
            <Text testID={`${testID}-status`} style={[styles.statusSmall, { color: statusColor }]} numberOfLines={2}>
              {statusText}
            </Text>
          )}
        </View>
        {onOpenChat && (
          <GlowWrap lit radius={radii.iconButton} spread={6}>
            <Pressable
              onPress={onOpenChat}
              accessibilityRole="button"
              accessibilityLabel={`Review approval: ${compactTitle}`}
              testID={`${testID}-review`}
              style={({ pressed }) => [styles.review, { backgroundColor: theme.accent, opacity: pressed ? 0.85 : 1 }, styles.reviewGlow, { shadowColor: theme.accent }]}
            >
              <Text style={[styles.reviewText, { color: theme.accentText }]}>Review</Text>
            </Pressable>
          </GlowWrap>
        )}
      </View>
    );
  }

  const Header = variant === 'full' ? (
    <Pressable
      onPress={onOpenChat}
      disabled={!onOpenChat}
      accessibilityRole={onOpenChat ? 'button' : 'text'}
      accessibilityLabel={
        onOpenChat
          ? `Open chat${model.sessionTitle ? ` ${model.sessionTitle}` : ''}${countdown ? `, expires in ${countdown}` : ''}`
          : undefined
      }
      testID={`${testID}-header`}
      style={[styles.headerRow, onOpenChat && styles.headerTap]}
    >
      <Text style={[styles.headerText, styles.headerTitle, { color: theme.textDim }]} numberOfLines={1}>
        {model.sessionTitle ? `Approval · “${model.sessionTitle}”` : 'Approval'}
      </Text>
      {countdown && (
        <Text testID={`${testID}-countdown`} style={[styles.headerText, { color: theme.textDim }]}>
          {countdown}
        </Text>
      )}
    </Pressable>
  ) : null;

  return (
    <View
      testID={testID}
      accessibilityLiveRegion="polite"
      style={[
        variant === 'full' ? [cardStyle(theme), styles.full] : styles.docked,
        // Docked owns the attention look (A2 wireframe): a translucent amber edge (warnEdge) while it needs you. It floats
        // over the chat, so it takes the near-opaque sheet fill; `full` is a glass card.
        variant === 'docked' && { borderColor: !done ? theme.warnEdge : theme.cardEdge, backgroundColor: theme.sheet },
        bounded && { maxHeight },
      ]}
    >
      {Header}
      <View style={styles.titleRow}>
        <Text style={[styles.title, { color: theme.text }]} numberOfLines={3}>
          {variant === 'docked' && !model.description.trim() ? 'Run a shell command?' : title}
        </Text>
        {model.trigger?.label ? (
          <Text testID={`${testID}-rule`} accessibilityLabel={`Rule: ${model.trigger.label}`} style={[styles.rule, { color: theme.textDim }]} numberOfLines={1}>
            {model.trigger.label}
          </Text>
        ) : null}
      </View>
      {!!model.command.trim() &&
        (bounded ? (
          <ScrollView style={styles.shrink} nestedScrollEnabled testID={`${testID}-command-scroll`}>
            {command}
          </ScrollView>
        ) : (
          command
        ))}
      {showButtons && (
        <View style={styles.buttons}>
          <Btn
            label="Deny"
            testID={`${testID}-deny`}
            enabled={actions.deny}
            busy={sendingChoice === 'deny'}
            onPress={() => void answer('deny')}
            kind="outline"
          />
          {showAlways && (
            <Btn
              label="Always"
              testID={`${testID}-always`}
              enabled={actions.always && always.phase === 'idle'}
              busy={always.phase === 'loading' || always.phase === 'saving'}
              onPress={() => void startAlways()}
              kind="outline"
              a11y="Always allow this command (adds a rule)"
            />
          )}
          <Btn
            label="Approve"
            testID={`${testID}-approve`}
            enabled={actions.once}
            busy={sendingChoice === 'once'}
            onPress={() => void answer('once')}
            kind="primary"
            a11y={hasContent ? 'Approve once' : 'Approve (unavailable: the full command isn’t available)'}
          />
        </View>
      )}
      {showStatus && (
        <Text testID={`${testID}-status`} style={[styles.status, { color: statusColor }]}>
          {statusText}
        </Text>
      )}
      {note && (
        <Text testID={`${testID}-note`} style={[styles.status, { color: theme.textDim }]}>
          {note}
        </Text>
      )}
      {showMakeRule && (
        <Pressable
          onPress={() => router.push('/settings/approval-rules')}
          accessibilityRole="link"
          accessibilityLabel="Make a rule in Approval rules"
          testID={`${testID}-make-rule`}
          style={styles.makeRule}
        >
          <Text style={[styles.makeRuleText, { color: theme.link }]}>Make a rule…</Text>
        </Pressable>
      )}
      <Sheet
        visible={always.phase === 'confirm' || always.phase === 'saving'}
        title={APPROVAL_COPY.alwaysTitle}
        onClose={() => always.phase === 'confirm' && setAlways({ phase: 'idle' })}
      >
        {(always.phase === 'confirm' || always.phase === 'saving') && (
          <View style={styles.sheetBody} testID={`${testID}-always-sheet`}>
            <ScrollView style={[styles.shrink, { maxHeight: sheetScrollMax }]} contentContainerStyle={styles.sheetScroll} testID={`${testID}-always-scroll`}>
              {always.phase === 'confirm' && always.notice && (
                <Text testID={`${testID}-always-notice`} style={[styles.notice, { backgroundColor: theme.warnBg, color: theme.warnText }]}>
                  {always.notice}
                </Text>
              )}
              <Text style={[styles.sheetLabel, { color: theme.textDim }]}>New rule · Auto</Text>
              <Text selectable testID={`${testID}-always-glob`} style={[styles.mono, { color: theme.text, backgroundColor: theme.surface, borderColor: theme.border }]}>
                {always.glob}
              </Text>
              <Text style={[styles.sheetText, { color: theme.text }]}>{APPROVAL_COPY.alwaysBody}</Text>
            </ScrollView>
            <View style={styles.buttons}>
              <Btn label="Cancel" testID={`${testID}-always-cancel`} enabled={always.phase === 'confirm'} onPress={() => setAlways({ phase: 'idle' })} kind="outline" />
              <Btn
                label="Add rule & approve"
                testID={`${testID}-always-confirm`}
                enabled={always.phase === 'confirm'}
                busy={always.phase === 'saving'}
                onPress={() => void confirmAlways()}
                kind="primary"
              />
            </View>
          </View>
        )}
      </Sheet>
    </View>
  );
}

/** Approve / Add rule: the accent GlowButton; Deny / Always / Cancel: a surface chip. */
function Btn({
  label,
  testID,
  enabled,
  busy = false,
  onPress,
  kind,
  a11y,
}: {
  label: string;
  testID: string;
  enabled: boolean;
  busy?: boolean;
  onPress: () => void;
  kind: 'primary' | 'outline';
  a11y?: string;
}) {
  const common = {
    label,
    testID,
    busy,
    onPress,
    disabled: !enabled,
    size: 44,
    accessibilityLabel: a11y ?? label,
    accessibilityState: { disabled: !enabled, busy },
  };
  return kind === 'primary' ? <PrimaryButton {...common} style={styles.primary} /> : <ChipButton {...common} style={styles.outline} />;
}

const styles = StyleSheet.create({
  full: { padding: 16, gap: 12 },
  docked: { marginHorizontal: 12, borderWidth: 1.5, borderRadius: 16, padding: 12, gap: 8 },
  headerRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8, minHeight: 20 },
  // A tappable header is a full 44dp target (the card's own padding absorbs the extra).
  headerTap: { minHeight: 44, marginVertical: -10 },
  headerTitle: { flex: 1 },
  headerText: { ...youText.meta, fontSize: 12 },
  // The rule line stacks full-width under the title (no squeeze beside a long title).
  titleRow: { gap: 4 },
  title: { fontSize: 15, ...font('600') },
  rule: { fontSize: 12, ...font('400') },
  mono: { ...youText.mono, fontSize: 12, lineHeight: 17, borderRadius: 12, borderWidth: 1, overflow: 'hidden', paddingHorizontal: 12, paddingVertical: 10 },
  monoSmall: { ...youText.mono, fontSize: 11 },
  buttons: { flexDirection: 'row', gap: 8 },
  primary: { flex: 1.3 },
  outline: { flex: 1, paddingHorizontal: 8 },
  status: { fontSize: 12, ...font('400') },
  statusSmall: { fontSize: 11, ...font('400') },
  makeRule: { minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start' },
  makeRuleText: { fontSize: 13, ...font('600') },
  compact: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth },
  compactBody: { flex: 1, minWidth: 0, gap: 2 },
  compactTitle: { fontSize: 14, ...font('500') },
  compactDot: { width: 8, height: 8, borderRadius: 4 },
  // Subtle accent glow: iOS shadow here; elsewhere GlowWrap's halo (elevation can't be coloured).
  reviewGlow: Platform.OS === 'ios' ? { shadowOpacity: 0.35, shadowRadius: 8, shadowOffset: { width: 0, height: 2 } } : {},
  review: { height: 44, minWidth: 64, borderRadius: radii.iconButton, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center' },
  reviewText: { fontSize: 13, ...font('600') },
  // Sheet already pads 16 on each side.
  sheetBody: { gap: 12, paddingTop: 4, flexShrink: 1 },
  sheetScroll: { gap: 10 },
  shrink: { flexShrink: 1, minHeight: 56 },
  sheetLabel: { ...youText.label, marginBottom: 0, marginLeft: 0 },
  sheetText: { fontSize: 14, lineHeight: 20, ...font('400') },
  notice: { fontSize: 13, borderRadius: 12, overflow: 'hidden', padding: 10, ...font('400') },
});
