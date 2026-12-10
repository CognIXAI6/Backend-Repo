/**
 * The conversation summary pipeline, moved out of VoiceGateway: claim, plan, generate,
 * store, notify (socket, push, email), the follow-up run for turns spoken during a run,
 * operator rebuild/regenerate, and the durable owed-summary sweep.
 *
 * Not a Nest provider: VoiceGateway constructs it and passes its dependencies as live
 * getters plus the few gateway hooks it needs, so behaviour is unchanged by the move.
 */
import { Logger } from '@nestjs/common';
import type { Socket } from '../voice.gateway';
import { randomUUID } from 'crypto';
import type { ActiveSession } from '../voice.gateway';
import type { ClaudeService } from './claude.service';
import type { ConversationService } from './conversation.service';
import type { UsersService } from '@/modules/users/users.service';
import type { EmailService } from '@/modules/email/email.service';
import type { FieldsService } from '@/modules/fields/fields.service';
import type { DocumentService } from '@/modules/documents/document.service';
import type { PushNotificationService } from '@/modules/notifications/push-notification.service';
import type { EntitlementsService } from '@/modules/entitlements/entitlements.service';
import type { UsageService } from '@/modules/entitlements/usage.service';
import type { DocumentQuota } from '@/modules/entitlements/document-quota';
import { buildCombinedSummary } from '../utils/combined-summary.util';
import { describeError } from '@/common/utils/log-safe.util';
import { MIN_RECORDING_MS_FOR_SUMMARY } from '../constants/summary-rules.constant';
import { SummaryEmailReason, classifyEmailError } from '../utils/summary-email-status.util';
import { buildStoredSessionData, buildSummaryReport, buildTranscriptItems, withSourceTranscripts } from '../utils/summary-report.util';
import { ContextCoverage, ContextPlan, SUMMARY_CONTEXT_BOUNDS, planSummaryContext, raceDeadline } from '../utils/summary-context.util';

/** How often the gateway looks for summaries still owed (lost to a restart, or failed). */
export const SUMMARY_SWEEP_INTERVAL_MS = 60_000;
/** An owed summary is only swept once it is older than the live paths' own windows (90s disconnect grace). */
export const SUMMARY_SWEEP_MIN_AGE_MS = 2 * 60_000;
/** Automatic summary attempts per request before the summary is left failed for the user to retry. */
export const SUMMARY_MAX_ATTEMPTS = 3;
/** Failure reasons a retry cannot fix. */
const NON_RETRYABLE_SUMMARY_REASONS = new Set(['context_too_large']);

export type SummaryFailureReason = 'context_too_large' | 'generation_timeout' | 'generation_error';
export const SUMMARY_FAILURE_MESSAGES: Record<SummaryFailureReason, string> = {
  context_too_large: 'This conversation is too long to summarise automatically.',
  generation_timeout: 'Summary generation took too long. We will retry it automatically in a few minutes.',
  generation_error: "We couldn't generate your conversation summary.",
};

export interface ConversationSummaryDeps {
  readonly claudeService: ClaudeService;
  readonly conversationService: ConversationService;
  readonly documentService: DocumentService;
  readonly emailService: EmailService;
  readonly entitlementsService: EntitlementsService;
  readonly fieldsService: FieldsService;
  readonly pushNotificationService: PushNotificationService;
  readonly usageService: UsageService;
  readonly usersService: UsersService;
  readonly logger: Logger;
  emitDocumentQuotaIfBlocked(client: Socket, session: ActiveSession, context: 'session_start' | 'limit_reached' | 'auto_summary_skipped'): Promise<DocumentQuota | null>;
  logLifecycle(session: ActiveSession, event: string, extra?: Record<string, string | number | boolean | null>): void;
  isShuttingDown(): boolean;
  /** A live session or a disconnect grace timer still owns this conversation's summary. */
  isConversationBusy(conversationId: string): boolean;
}

export class ConversationSummaryRunner {
  constructor(private readonly d: ConversationSummaryDeps) {}

  private summarySweepRunning = false;

  /**
   * Finishes summaries recorded as owed in the database that no live path is handling:
   * runs lost to a restart (the 90s disconnect timer and in-flight runs live in memory),
   * and failed runs worth retrying. Bounded per request by SUMMARY_MAX_ATTEMPTS.
   */
  async sweepOwedSummaries(): Promise<number> {
    if (this.d.isShuttingDown() || this.summarySweepRunning) return 0;
    this.summarySweepRunning = true;
    let ran = 0;
    try {
      const owed = await this.d.conversationService.findOwedSummaries(
        new Date(Date.now() - SUMMARY_SWEEP_MIN_AGE_MS),
        SUMMARY_MAX_ATTEMPTS,
        5,
      );
      for (const row of owed) {
        if (this.d.isShuttingDown()) break;
        if (this.d.isConversationBusy(row.id) || this.summariesInFlight.has(row.id)) continue;
        if (!(await this.d.conversationService.takeSummaryAttempt(row.id, row.user_id, row.summary_attempts))) continue;
        ran++;
        this.d.logger.log(`lifecycle event=summary_sweep conversation=${row.id} attempt=${row.summary_attempts + 1}`);
        try {
          await this.regenerateSummaryForConversation(row.id, row.user_id);
        } catch (err) {
          this.d.logger.warn(`summary sweep run failed for ${row.id}: ${describeError(err)}`);
        }
        await this.settleSummaryRequest(row.id, row.user_id, { lastAttempt: row.summary_attempts + 1 >= SUMMARY_MAX_ATTEMPTS });
      }
    } finally {
      this.summarySweepRunning = false;
    }
    return ran;
  }

  /**
   * Clears the owed marker once the summary is final: ready, skipped, failed for a reason a
   * retry cannot fix, or failed on the last automatic attempt. A 'pending' or retryable
   * failure stays owed so the sweep picks it up.
   */
  async settleSummaryRequest(conversationId: string, userId: string, opts: { lastAttempt?: boolean } = {}): Promise<void> {
    try {
      const conv = (await this.d.conversationService.getConversation(conversationId, userId)) as Record<string, any> | null;
      const status = conv?.summary_status;
      const reason = conv?.summary_skip_reason ?? null;
      const final =
        status === 'ready' ||
        status === 'skipped' ||
        status === 'not_started' ||
        (status === 'failed' && (opts.lastAttempt || NON_RETRYABLE_SUMMARY_REASONS.has(reason)));
      if (final) await this.d.conversationService.clearSummaryRequest(conversationId, userId);
    } catch (err) {
      this.d.logger.warn(`Could not settle summary request for ${conversationId}: ${describeError(err)}`);
    }
  }

  /** Durable record that this conversation is owed a summary; never blocks or throws. */
  async markSummaryOwed(session: ActiveSession): Promise<void> {
    // Only a session that recorded audio can owe a summary. Typed-only chat never does.
    if (!session.receivedAudio) return;
    try {
      await this.d.conversationService.requestSummary(session.conversationId, session.userId);
    } catch (err) {
      this.d.logger.warn(`Could not record summary request (trace=${session.traceId}): ${describeError(err)}`);
    }
  }


  /**
   * Generates a brief recap document (Summary / Key Insights / Follow-up
   * Actions / Suggested Questions) the moment a conversation ends, instead
   * of waiting for the user to ask for one via chat. Obeys the exact same
   * entitlement rules as an explicitly requested document — same monthly
   * cap, same depth restriction — so this convenience path can't be used to
   * bypass the document quota a tier is supposed to enforce; it only
   * applies to conversations with enough actual content to summarize.
   */
  /**
   * Conversations whose summary this process is generating right now, and the
   * conversations that were stopped again while that was running. A Stop that
   * lands on an in-flight generation can't claim (it's 'pending'), but its newer
   * turns are not in the in-flight summary's snapshot — so it asks for exactly one
   * follow-up run, executed when the in-flight one finishes, instead of being
   * silently dropped.
   */
  readonly summariesInFlight = new Set<string>();
  readonly summaryRerunRequests = new Map<string, { client: Socket; session: ActiveSession }>();

  /**
   * Operator rebuild of an existing summary document (scripts/regenerate-summary.ts --rebuild):
   * re-renders every saved session from its stored summary/insights/actions, with each
   * transcript rebuilt from the messages and speaker segments — no model calls, nothing
   * re-summarised, no document quota used. Posts the corrected document into the chat and,
   * only when asked, emails it. Refused while a summary run is in progress.
   */
  async rebuildSummaryDocument(
    conversationId: string,
    userId: string,
    opts: { email?: boolean } = {},
  ): Promise<{ documentId: string; downloadUrl: string; title: string; sessions: number; speakers: string[] }> {
    await this.d.conversationService.assertOwnership(conversationId, userId);
    const conv = (await this.d.conversationService.getConversation(conversationId, userId)) as Record<string, any>;
    if (conv?.summary_status === 'pending') throw new Error('A summary is being generated for this conversation right now — try again in a few minutes.');
    const parts = await this.d.conversationService.getSummaryParts(conversationId, userId);
    if (parts.length === 0) throw new Error('This conversation has no saved summary to rebuild — run without --rebuild to generate one.');

    const user = await this.d.usersService.findById(userId);
    const { entitlements } = await this.d.entitlementsService.getUserEntitlements(userId);
    const names = { owner: user?.name || user?.email?.split('@')[0] || 'You', other: 'Other Speaker' };
    const rebuilt = withSourceTranscripts(parts, await this.loadTranscriptSource(conversationId, userId), names);
    const conversationTitle = await this.d.conversationService.getConversationTitle(conversationId, userId);
    const combined = buildCombinedSummary(rebuilt, conversationTitle);
    const report = buildSummaryReport(rebuilt, conversationTitle);

    const result = await this.d.documentService.generateSummaryReport({
      userId,
      conversationId,
      report,
      title: combined.title,
      topic: combined.topic,
      format: 'docx',
      allowedDepths: entitlements.allowedDocumentDepths,
    });
    await this.d.conversationService.setSummaryStatus(conversationId, userId, 'ready', { documentId: result.docId });
    await this.d.conversationService.saveMessage({
      conversationId,
      userId,
      role: 'assistant',
      content: `${combined.title} is ready (updated).`,
      documentId: result.docId,
    });
    if (opts.email) {
      const session = { userId, conversationId, isGuest: false, traceId: `rebuild-${randomUUID()}` } as unknown as ActiveSession;
      await this.sendSummaryReadyEmail(session, { title: combined.title }, report, result.docId);
    }

    const speakers = [...new Set(report.sessions.flatMap((s) => s.transcript.filter((t) => t.kind === 'turn').map((t) => (t as { speaker: string }).speaker)))];
    return { documentId: result.docId, downloadUrl: result.downloadUrl, title: combined.title, sessions: report.sessions.length, speakers };
  }

  /** Messages with speaker segments for the summary transcript; empty (old behaviour) if the lookup fails. */
  async loadTranscriptSource(conversationId: string, userId: string) {
    try {
      return await this.d.conversationService.getMessagesWithSegments(conversationId, userId);
    } catch (err) {
      this.d.logger.warn(`Transcript segments unavailable for ${conversationId}, using message text: ${describeError(err)}`);
      return [];
    }
  }

  /**
   * Operator re-run of the auto-summary for one conversation, outside a live session
   * (scripts/regenerate-summary.ts). Builds the session the same way session:start does
   * (owner name, plan, field) and then runs the normal path, so the result is identical:
   * the document, the chat message that links it, the push notification and the email.
   * Ownership is checked; a summary already up to date or currently running is left alone.
   */
  async regenerateSummaryForConversation(
    conversationId: string,
    userId: string,
  ): Promise<{ summaryStatus: string | null; skipReason: string | null; documentId: string | null; events: string[] }> {
    await this.d.conversationService.assertOwnership(conversationId, userId);
    const user = await this.d.usersService.findById(userId);
    const { tier, entitlements } = await this.d.entitlementsService.getUserEntitlements(userId);
    const fieldId = await this.d.conversationService.getConversationFieldId(conversationId, userId);
    const fieldName = fieldId ? (await this.d.fieldsService.findFieldRecordForUser(userId, fieldId))?.name : undefined;

    const session = {
      userId,
      conversationId,
      isGuest: false,
      tier,
      entitlements,
      fieldId,
      fieldName,
      cachedOwnerName: user?.name || user?.email?.split('@')[0] || 'You',
      otherSpeakerName: null,
      traceId: `regenerate-${randomUUID()}`,
      isProcessingAI: false,
      inFlightTurns: new Map(),
    } as unknown as ActiveSession;
    const events: string[] = [];
    const client = { id: 'operator-regenerate', emit: (event: string) => { events.push(event); return true; } } as unknown as Socket;

    await this.autoGenerateConversationSummary(client, session);

    const conv = (await this.d.conversationService.getConversation(conversationId, userId)) as Record<string, any> | null;
    return {
      summaryStatus: conv?.summary_status ?? null,
      skipReason: conv?.summary_skip_reason ?? null,
      documentId: conv?.summary_document_id ?? null,
      events,
    };
  }

  async autoGenerateConversationSummary(client: Socket, session: ActiveSession): Promise<void> {
    const id = session.conversationId;
    if (this.summariesInFlight.has(id)) {
      this.summaryRerunRequests.set(id, { client, session });
      this.d.logger.log(`Auto-summary for ${id} already running — queued one follow-up run for newer turns`);
      return;
    }

    this.summariesInFlight.add(id);
    try {
      await this.runAutoSummary(client, session);
    } finally {
      this.summariesInFlight.delete(id);
      const again = this.summaryRerunRequests.get(id);
      if (again) {
        this.summaryRerunRequests.delete(id);
        // Re-claims: succeeds only if something was said after the finished run's snapshot.
        await this.autoGenerateConversationSummary(again.client, again.session).catch((err) =>
          this.d.logger.error(`Follow-up auto-summary failed for conversation ${id}:`, err),
        );
      }
    }
  }

  async runAutoSummary(client: Socket, session: ActiveSession): Promise<void> {
    // Set 'pending' immediately so a client polling GET /conversations/:id
    // right after session:end sees real state instead of 'not_started' while
    // the gates below are still being evaluated — the live socket events
    // further down frequently never arrive (client has usually already
    // disconnected by the time any of this resolves), so this persisted
    // status is the only delivery channel a client can actually rely on.
    // The claim also sets summary_status='pending'. It's atomic, so overlapping
    // triggers (drop + reconnect + stop) collapse into one summary and one email.
    const claimed = await this.d.conversationService
      .claimSummaryGeneration(session.conversationId, session.userId)
      .catch((err) => {
        this.d.logger.warn(`Failed to claim summary for ${session.conversationId}:`, err);
        return false;
      });
    if (!claimed) {
      this.d.logger.log(`Auto-summary skipped for ${session.conversationId}: already pending or up to date`);
      return;
    }

    const entitlements = session.entitlements;
    if (!entitlements || entitlements.maxDocumentsPerMonth <= 0 || entitlements.allowedDocumentDepths.length === 0) {
      // tier doesn't include document generation — this is a bonus, not an explicit request
      await this.d.conversationService.setSummaryStatus(session.conversationId, session.userId, 'skipped', { skipReason: 'tier_no_documents' });
      await this.d.emitDocumentQuotaIfBlocked(client, session, 'auto_summary_skipped').catch(() => undefined);
      return;
    }

    // Only what was said since the last summarised part — a resumed
    // conversation gets a new part appended to the earlier ones instead of a
    // from-scratch re-summary of everything.
    const newMessages = await this.d.conversationService.getUnsummarizedMessages(session.conversationId, session.userId);
    // Complete context: nothing is dropped. Short conversations go to the model in one
    // call; longer ones are condensed in ordered chunks and summarised from all the notes;
    // past the hard bound the summary fails truthfully (see buildInsightSummary).
    const plan = planSummaryContext(newMessages.map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content })));
    if (plan.kind === 'empty') {
      // Nothing new to summarise. If an earlier part exists, the conversation's
      // summary is still current — restore 'ready' rather than 'skipped'.
      const priorParts = await this.d.conversationService.getSummaryParts(session.conversationId, session.userId);
      if (priorParts.length > 0) {
        await this.d.conversationService.setSummaryStatus(session.conversationId, session.userId, 'ready');
      } else {
        await this.d.conversationService.setSummaryStatus(session.conversationId, session.userId, 'skipped', { skipReason: 'too_short' });
      }
      return; // nothing was said — genuinely nothing to summarize
    }
    // Documents come only from recordings longer than 2 minutes. Typed chat and short
    // recordings never produce one; their messages stay unsummarised, so a later long
    // recording in this conversation still covers them.
    const recordedMs = await this.recordedMsForSummary(session);
    if (recordedMs < MIN_RECORDING_MS_FOR_SUMMARY) {
      const priorParts = await this.d.conversationService.getSummaryParts(session.conversationId, session.userId);
      await this.d.conversationService.setSummaryStatus(
        session.conversationId,
        session.userId,
        priorParts.length > 0 ? 'ready' : 'skipped',
        priorParts.length > 0 ? {} : { skipReason: 'recording_too_short' },
      );
      this.d.logger.log(`Auto-summary skipped for ${session.conversationId}: ${Math.round(recordedMs / 1000)}s recorded, under the 2 minute minimum`);
      return;
    }

    // Deliberately no minimum word count beyond that: a short conversation
    // still gets a real summary, just a short, honest one — generateConversationSummaryDocument
    // writes "Summary" unconditionally and only includes Key Insights/Follow-up
    // Actions when the conversation actually earned them, so a brief exchange
    // correctly lands as a plain recap instead of being skipped outright.

    const docStatus = await this.d.usageService.getStatus(session.userId, 'documents', entitlements.maxDocumentsPerMonth);
    if (!docStatus.canUse) {
      await this.d.conversationService.setSummaryStatus(session.conversationId, session.userId, 'skipped', { skipReason: 'quota_exceeded' });
      await this.d.emitDocumentQuotaIfBlocked(client, session, 'auto_summary_skipped').catch(() => undefined);
      return; // monthly document cap already hit
    }

    const built = await this.buildInsightSummary(session, plan);
    if (!built.ok) {
      // Truthful failure: no summary is written (or recorded as covering anything), the stored
      // messages are untouched, and the next resume + stop re-claims (failed is claimable).
      await this.d.conversationService.setSummaryStatus(session.conversationId, session.userId, 'failed', { skipReason: built.reason });
      client.emit('document:failed', { title: 'Conversation summary', reason: SUMMARY_FAILURE_MESSAGES[built.reason], reasonCode: built.reason, auto: true });
      return;
    }
    const summary = built.summary;

    // The word-for-word transcript is built in code from the stored messages (never from model output),
    // so who-said-what can't be paraphrased or hallucinated. It is kept as structured turns — each speaker's
    // words, with the AI's insights shown after the turns that prompted them — and rendered by the report.
    const speakerNames = { owner: session.cachedOwnerName, other: session.otherSpeakerName ?? 'Other Speaker' };
    // Every spoken message with its per-speaker segments: the segments, not the message row,
    // say who said what in a multi-speaker meeting. Also used to rebuild earlier sessions.
    const sourceMessages = await this.loadTranscriptSource(session.conversationId, session.userId);
    const newIds = new Set(newMessages.map((m) => m.id));
    const transcriptItems = buildTranscriptItems(
      sourceMessages.length > 0 ? sourceMessages.filter((m) => newIds.has(m.id)) : newMessages,
      speakerNames,
    );
    const sessionData = buildStoredSessionData(summary.sections, transcriptItems);
    // "Action Points / Next Steps" always last, whatever the model named the
    // equivalent section (it's asked for "Follow-up Actions").
    const actionIdx = summary.sections.findIndex((s) => /follow-?up actions?/i.test(s.heading));
    if (actionIdx !== -1) {
      const [actionSection] = summary.sections.splice(actionIdx, 1);
      summary.sections.push({ ...actionSection, heading: 'Action Points / Next Steps' });
    }

    let combined: { title: string; topic: string; sections: Array<{ heading: string; content: string }> };
    let report: ReturnType<typeof buildSummaryReport>;
    try {
      const priorParts = withSourceTranscripts(
        await this.d.conversationService.getSummaryParts(session.conversationId, session.userId),
        sourceMessages,
        speakerNames,
      );
      const conversationTitle = await this.d.conversationService.getConversationTitle(session.conversationId, session.userId);
      const thisPart = { title: summary.title, topic: summary.topic, sections: summary.sections, covers_from: new Date(newMessages[0].created_at), session_data: sessionData };
      combined = buildCombinedSummary([...priorParts, thisPart], conversationTitle);
      // One section per conversation/session, oldest first — each earlier session keeps its own date, summary and transcript.
      report = buildSummaryReport([...priorParts, thisPart], conversationTitle);
    } catch (err) {
      await this.d.conversationService.setSummaryStatus(session.conversationId, session.userId, 'failed', { skipReason: 'generation_error' });
      throw err;
    }

    client.emit('document:generating', { title: combined.title, topic: combined.topic, auto: true });

    try {
      const result = await this.d.documentService.generateSummaryReport({
        userId: session.userId,
        conversationId: session.conversationId,
        report,
        title: combined.title,
        topic: combined.topic,
        format: 'docx',
        allowedDepths: entitlements.allowedDocumentDepths,
      });

      // Recorded only after the document exists, so a failed upload leaves
      // this stretch unsummarised for the next attempt instead of "covered".
      await this.d.conversationService.addSummaryPart(session.conversationId, session.userId,
        { title: summary.title, topic: summary.topic, sections: summary.sections },
        newMessages[0].id,
        newMessages[newMessages.length - 1].id,
        sessionData,
      );

      await this.d.usageService.tryConsume(session.userId, 'documents', 1, entitlements.maxDocumentsPerMonth);
      await this.d.conversationService.setSummaryStatus(session.conversationId, session.userId, 'ready', { documentId: result.docId });
      void this.d.emitDocumentQuotaIfBlocked(client, session, 'limit_reached').catch(() => undefined);

      // Persisted, not just live-emitted — the manual "generate a document"
      // chat flow already does this (see processPrompt's onDone), and this
      // path was the one gap: without a real conversation_messages row
      // carrying document_id, the document:ready event was the ONLY place
      // this ever appeared. A client that wasn't connected at that exact
      // moment, or that simply reopens the conversation later, had no way
      // to discover it again — the document itself was never lost (still in
      // generated_documents, still linked via conversations.summary_document_id),
      // just unreachable from the conversation history a user actually looks at.
      await this.d.conversationService.saveMessage({
        conversationId: session.conversationId,
        userId: session.userId,
        role: 'assistant',
        content: `${combined.title} is ready.`,
        documentId: result.docId,
      });

      client.emit('document:ready', {
        docId: result.docId,
        title: combined.title,
        topic: combined.topic,
        format: 'docx',
        downloadUrl: result.downloadUrl,
        auto: true,
      });

      this.d.pushNotificationService
        .sendToUser(session.userId, {
          title: 'Your conversation summary is ready',
          body: combined.title,
          data: { docId: result.docId, downloadUrl: result.downloadUrl },
        })
        .catch((err) => this.d.logger.warn(`Push notification failed for auto-summary ${result.docId}: ${describeError(err)}`));

      // Fire-and-forget, same as the push notification above: for a user
      // who's already closed the app, this is the one delivery channel that
      // doesn't depend on a live connection or a notification permission.
      this.sendSummaryReadyEmail(session, { title: combined.title }, report, result.docId).catch((err) =>
        this.d.logger.warn(`Summary-ready email failed for conversation ${session.conversationId}: ${describeError(err)}`),
      );

      this.d.logger.log(`Auto-summary generated for conversation ${session.conversationId} (doc ${result.docId})`);
    } catch (err) {
      await this.d.conversationService.setSummaryStatus(session.conversationId, session.userId, 'failed', { skipReason: 'generation_error' });
      client.emit('document:failed', { title: combined.title, reason: "We couldn't generate your conversation summary.", auto: true });
      throw err;
    }
  }

  /** The larger of the stored recording time and what this live socket streamed. */
  private async recordedMsForSummary(session: ActiveSession): Promise<number> {
    const stored = await this.d.conversationService
      .getRecordedMsSinceLastSummary(session.conversationId, session.userId)
      .catch((err) => {
        this.d.logger.warn(`Recording time unavailable for ${session.conversationId}: ${describeError(err)}`);
        return 0;
      });
    return Math.max(stored, session.audioCapturedMs ?? 0);
  }

  /**
   * Turns the planned context into the structured summary using bounded model work:
   * every step has a timeout, the whole job has a total budget, and any step that fails
   * fails the whole summary — it never writes one that skips a part of the conversation.
   * Logs counts only (no content).
   */
  async buildInsightSummary(
    session: ActiveSession,
    plan: ContextPlan,
  ): Promise<
    | { ok: true; summary: { title: string; topic: string; sections: Array<{ heading: string; content: string }> }; coverage: ContextCoverage }
    | { ok: false; reason: SummaryFailureReason }
  > {
    const startedAt = Date.now();
    const finish = (outcome: string, extra: Record<string, number> = {}) =>
      this.d.logLifecycle(session, 'summary_context', {
        outcome,
        kind: plan.kind,
        messages: plan.coverage.messageCount,
        chars: plan.coverage.charCount,
        chunks: plan.coverage.chunkCount,
        elapsedMs: Date.now() - startedAt,
        ...extra,
      });

    if (plan.kind === 'too_large') {
      finish('context_too_large', { maxChars: plan.maxChars });
      return { ok: false, reason: 'context_too_large' };
    }
    if (plan.kind === 'empty') return { ok: false, reason: 'generation_error' };

    const step = async <T>(fn: () => Promise<T | null>): Promise<T | 'timeout' | null> => {
      const remaining = SUMMARY_CONTEXT_BOUNDS.TOTAL_TIMEOUT_MS - (Date.now() - startedAt);
      if (remaining <= 0) return 'timeout';
      try {
        const r = await raceDeadline(fn(), Math.min(SUMMARY_CONTEXT_BOUNDS.STEP_TIMEOUT_MS, remaining));
        return r.timedOut ? 'timeout' : r.value;
      } catch {
        return null;
      }
    };
    const fail = (reason: SummaryFailureReason) => {
      finish(reason);
      return { ok: false as const, reason };
    };

    let summary: { title: string; topic: string; sections: Array<{ heading: string; content: string }> } | 'timeout' | null;
    if (plan.kind === 'single') {
      summary = await step(() => this.d.claudeService.generateConversationSummaryDocument(plan.turns, session.fieldName));
    } else {
      const notes: string[] = [];
      for (const chunk of plan.chunks) {
        const result = await step(() =>
          this.d.claudeService.summarizeConversationChunk(
            chunk.turns,
            { index: chunk.index, total: plan.chunks.length },
            session.fieldName,
            SUMMARY_CONTEXT_BOUNDS.NOTES_MAX_CHARS,
          ),
        );
        if (result === 'timeout') return fail('generation_timeout');
        if (!result) return fail('generation_error');
        notes.push(result);
      }
      summary = await step(() => this.d.claudeService.generateConversationSummaryFromNotes(notes, session.fieldName));
    }

    if (summary === 'timeout') return fail('generation_timeout');
    if (!summary) return fail('generation_error');
    finish('ok');
    return { ok: true, summary, coverage: plan.coverage };
  }

  /**
   * PDF attachment, not the stored .docx — see EmailService.sendConversationSummaryEmail
   * for why. Generated fresh from the same sections already used for the
   * stored document, not derived from it, so no extra upload/round-trip is
   * needed just to get bytes to attach.
   */
  async sendSummaryReadyEmail(
    session: ActiveSession,
    summary: { title: string },
    report: ReturnType<typeof buildSummaryReport>,
    documentId: string,
  ): Promise<void> {
    if (session.isGuest) return;

    // Records the coarse outcome only (status + reason code). A failure to record it must
    // never affect the email or the summary's readiness, so it is swallowed (and logged coarsely).
    const record = async (status: 'pending' | 'accepted_by_provider' | 'failed' | 'skipped', reason: SummaryEmailReason | null = null) => {
      try {
        await this.d.conversationService.setSummaryEmailStatus(session.conversationId, session.userId, { status, reason, documentId });
      } catch (err) {
        this.d.logger.warn(`Could not record summary email outcome (trace=${session.traceId}): ${describeError(err)}`);
      }
    };

    let email: string | undefined;
    try {
      email = (await this.d.usersService.findById(session.userId))?.email ?? undefined;
    } catch (err) {
      await record('failed', 'unknown_error');
      throw err;
    }
    if (!email) {
      await record('skipped', 'no_recipient');
      return;
    }

    await record('pending');
    let stage: 'attachment' | 'send' = 'attachment';
    try {
      const conversationTitle = (await this.d.conversationService.getConversationTitle(session.conversationId, session.userId)) ?? summary.title;
      const pdfBuffer = await this.d.documentService.buildSummaryReportPdfBuffer(report);
      const filename = `${summary.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'conversation-summary'}.pdf`;

      stage = 'send';
      await this.d.emailService.sendConversationSummaryEmail(email, conversationTitle, {
        filename,
        content: pdfBuffer,
      });
      // Accepted by the provider for delivery — not confirmation it reached an inbox.
      await record('accepted_by_provider');
    } catch (err) {
      await record('failed', stage === 'attachment' ? 'attachment_failed' : classifyEmailError(err));
      throw err;
    }
  }
}
