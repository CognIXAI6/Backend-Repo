import { Knex } from 'knex';
import { ZipEntry } from './zip-writer';

/** Bumped whenever the archive layout or a file's fields change. */
export const EXPORT_FORMAT_VERSION = 1;

type Row = Record<string, any>;

function iso(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? String(v) : d.toISOString();
}

/** Copies the listed columns into camelCase keys, turning dates into UTC ISO strings. */
function pick(row: Row | undefined, columns: Record<string, string>): Row | null {
  if (!row) return null;
  const out: Row = {};
  for (const [col, key] of Object.entries(columns)) {
    const v = row[col];
    out[key] = v instanceof Date ? iso(v) : v === undefined ? null : v;
  }
  return out;
}

const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';

const PROFILE = {
  id: 'id',
  email: 'email',
  name: 'name',
  email_verified: 'emailVerified',
  auth_provider: 'authProvider',
  avatar_url: 'avatarUrl',
  onboarding_status: 'onboardingStatus',
  subscription_tier: 'subscriptionTier',
  voice_sample_skipped: 'voiceSampleSkipped',
  voice_sample_completed_at: 'voiceSampleCompletedAt',
  ai_memory: 'aiMemory',
  ai_memory_updated_at: 'aiMemoryUpdatedAt',
  created_at: 'createdAt',
  updated_at: 'updatedAt',
};
const PREFERENCES = {
  response_length: 'responseLength',
  tone: 'tone',
  language: 'language',
  custom_instructions: 'customInstructions',
  created_at: 'createdAt',
  updated_at: 'updatedAt',
};
const VERIFICATION = {
  id: 'id',
  field_id: 'fieldId',
  full_name: 'fullName',
  country: 'country',
  state_province: 'stateProvince',
  specialty: 'specialty',
  license_type: 'licenseType',
  years_of_experience: 'yearsOfExperience',
  license_document_url: 'licenseDocumentUrl',
  status: 'status',
  rejection_reason: 'rejectionReason',
  reviewed_at: 'reviewedAt',
  created_at: 'createdAt',
  updated_at: 'updatedAt',
};
const SUBSCRIPTION = {
  id: 'id',
  plan_type: 'planType',
  billing_cycle: 'billingCycle',
  status: 'status',
  current_period_start: 'currentPeriodStart',
  current_period_end: 'currentPeriodEnd',
  cancel_at_period_end: 'cancelAtPeriodEnd',
  canceled_at: 'canceledAt',
  is_admin_grant: 'isAdminGrant',
  created_at: 'createdAt',
  updated_at: 'updatedAt',
};
const USAGE = {
  period_start: 'periodStart',
  messages_used: 'messagesUsed',
  voice_seconds_used: 'voiceSecondsUsed',
  documents_used: 'documentsUsed',
  video_analyses_used: 'videoAnalysesUsed',
  web_searches_used: 'webSearchesUsed',
  updated_at: 'updatedAt',
};
const SPEAKER = { id: 'id', name: 'name', avatar_url: 'avatarUrl', is_owner: 'isOwner', created_at: 'createdAt' };
const VOICE_SAMPLE = {
  id: 'id',
  speaker_id: 'speakerId',
  audio_url: 'audioUrl',
  duration_seconds: 'durationSeconds',
  original_filename: 'originalFilename',
  mime_type: 'mimeType',
  file_size: 'fileSize',
  created_at: 'createdAt',
};
const RESOURCE = {
  id: 'id',
  field_id: 'fieldId',
  type: 'type',
  title: 'title',
  description: 'description',
  file_name: 'fileName',
  file_url: 'fileUrl',
  file_size: 'fileSize',
  mime_type: 'mimeType',
  external_url: 'externalUrl',
  extracted_content: 'extractedContent',
  created_at: 'createdAt',
  updated_at: 'updatedAt',
};
const GENERATED_DOC = {
  id: 'id',
  conversation_id: 'conversationId',
  title: 'title',
  topic: 'topic',
  depth: 'depth',
  format: 'format',
  section_count: 'sectionCount',
  download_url: 'downloadUrl',
  expires_at: 'linkExpiresAt',
  created_at: 'createdAt',
};
const CONVERSATION = {
  id: 'id',
  title: 'title',
  mode: 'mode',
  field_id: 'fieldId',
  total_messages: 'totalMessages',
  summary_status: 'summaryStatus',
  last_activity_at: 'lastActivityAt',
  created_at: 'createdAt',
  updated_at: 'updatedAt',
  deleted_at: 'deletedAt',
};
const MESSAGE = {
  id: 'id',
  role: 'role',
  content: 'content',
  transcript: 'transcript',
  speaker_label: 'speakerLabel',
  audio_url: 'audioUrl',
  audio_duration_ms: 'audioDurationMs',
  document_id: 'documentId',
  created_at: 'createdAt',
};
const SEGMENT = {
  id: 'id',
  message_id: 'messageId',
  recording_session_id: 'recordingSessionId',
  speaker_id: 'speakerId',
  speaker_label: 'speakerLabel',
  transcript: 'transcript',
  start_ms: 'startMs',
  end_ms: 'endMs',
  confidence: 'confidence',
  is_corrected: 'isCorrected',
  created_at: 'createdAt',
};
const SUMMARY_PART = {
  id: 'id',
  title: 'title',
  topic: 'topic',
  sections: 'sections',
  covers_from: 'coversFrom',
  covers_to: 'coversTo',
  created_at: 'createdAt',
};
const PARTICIPANT = {
  id: 'id',
  speaker_id: 'speakerId',
  display_name: 'displayName',
  role: 'role',
  voice_confirmed: 'voiceConfirmed',
  created_at: 'createdAt',
};
const RECORDING_SESSION = {
  id: 'id',
  started_at: 'startedAt',
  ended_at: 'endedAt',
  elapsed_ms: 'elapsedMs',
  captured_ms: 'capturedMs',
  status: 'status',
  completeness: 'completeness',
  created_at: 'createdAt',
};
const ATTACHED_DOC = {
  id: 'id',
  filename: 'filename',
  mime_type: 'mimeType',
  file_url: 'fileUrl',
  content_markdown: 'contentMarkdown',
  created_at: 'createdAt',
};
const IMAGE = { id: 'id', filename: 'filename', mime_type: 'mimeType', file_url: 'fileUrl', created_at: 'createdAt' };

export const EXPORT_README = `CognixAI account data export
============================

This archive holds the personal data CognixAI stores for your account, as JSON
files (UTF-8). Times are UTC, in ISO 8601 format.

manifest.json                        What this export contains and when it was made
account/profile.json                 Your profile, sign-in method and saved AI memory
account/preferences.json             Response length, tone, language and custom instructions
account/fields.json                  The fields you selected, including custom fields
account/professional-verifications.json  Professional verification submissions
billing/subscriptions.json           Subscription history (no card details are stored by CognixAI)
billing/usage.json                   Monthly usage counters
voice/speakers.json                  Saved speakers
voice/voice-samples.json             Voice sample recordings (details and links)
library/resources.json               Uploaded or linked resources, with their extracted text and tags
library/generated-documents.json     Documents CognixAI generated for you (details and links)
conversations/index.json             Every conversation, including ones you deleted that are still stored
conversations/<id>.json              One conversation: messages, transcripts, summaries,
                                     participants, recording sessions, attached documents and images

Audio, images and uploaded or generated files are stored with our media
provider. This archive lists them with their links rather than including the
files themselves, and some links may stop working after a time.

Not included: passwords, sign-in and session tokens, device push tokens,
payment card details (held by our payment providers) and internal voice
recognition identifiers.
`;

/** Every account data category in the archive, as ZIP entries. Reads only rows owned by userId. */
export async function collectAccountExport(
  db: Knex,
  userId: string,
  exportId: string,
  generatedAt: Date,
): Promise<ZipEntry[]> {
  const user = await db('users').where('id', userId).whereNull('deleted_at').first();
  if (!user) throw Object.assign(new Error('Account not found'), { code: 'account_unavailable' });

  const [preferences, selectedFields, customFields, verifications, subscriptions, usage, speakers, samples] =
    await Promise.all([
      db('user_preferences').where('user_id', userId).first(),
      db('user_fields as uf')
        .leftJoin('fields as f', 'f.id', 'uf.field_id')
        .leftJoin('custom_fields as cf', 'cf.id', 'uf.custom_field_id')
        .where('uf.user_id', userId)
        .orderBy('uf.created_at')
        .select('uf.field_id', 'f.name as field_name', 'uf.custom_field_id', 'cf.name as custom_name', 'uf.is_primary', 'uf.created_at'),
      db('custom_fields').where('user_id', userId).orderBy('created_at').select('id', 'name', 'description', 'created_at'),
      db('professional_verifications').where('user_id', userId).orderBy('created_at'),
      db('subscriptions').where('user_id', userId).orderBy('created_at'),
      db('usage_counters').where('user_id', userId).orderBy('period_start'),
      db('speakers').where('user_id', userId).orderBy('created_at'),
      db('voice_samples').where('user_id', userId).orderBy('created_at'),
    ]);

  const resources = await db('resources').where('user_id', userId).orderBy('created_at');
  const resourceIds = resources.map((r: Row) => r.id);
  const tags = resourceIds.length
    ? await db('resource_tags').whereIn('resource_id', resourceIds).orderBy('created_at').select('resource_id', 'tag')
    : [];
  const generatedDocs = await db('generated_documents').where('user_id', userId).orderBy('created_at');
  const conversations = await db('conversations').where('user_id', userId).orderBy('created_at');

  const entries: ZipEntry[] = [];
  const counts: Record<string, number> = {};
  const add = (name: string, value: unknown, count?: number) => {
    entries.push({ name, data: json(value) });
    if (count !== undefined) counts[name] = count;
  };

  add('account/profile.json', pick(user, PROFILE));
  add('account/preferences.json', pick(preferences, PREFERENCES));
  add(
    'account/fields.json',
    {
      selected: selectedFields.map((f: Row) => ({
        fieldId: f.field_id,
        customFieldId: f.custom_field_id,
        name: f.field_name ?? f.custom_name ?? null,
        isPrimary: f.is_primary,
        createdAt: iso(f.created_at),
      })),
      customFields: customFields.map((f: Row) => ({ id: f.id, name: f.name, description: f.description, createdAt: iso(f.created_at) })),
    },
    selectedFields.length,
  );
  add('account/professional-verifications.json', verifications.map((r: Row) => pick(r, VERIFICATION)), verifications.length);
  add('billing/subscriptions.json', subscriptions.map((r: Row) => pick(r, SUBSCRIPTION)), subscriptions.length);
  add('billing/usage.json', usage.map((r: Row) => pick(r, USAGE)), usage.length);
  add('voice/speakers.json', speakers.map((r: Row) => pick(r, SPEAKER)), speakers.length);
  add('voice/voice-samples.json', samples.map((r: Row) => pick(r, VOICE_SAMPLE)), samples.length);
  add(
    'library/resources.json',
    resources.map((r: Row) => ({
      ...pick(r, RESOURCE),
      tags: tags.filter((t: Row) => t.resource_id === r.id).map((t: Row) => t.tag),
    })),
    resources.length,
  );
  add('library/generated-documents.json', generatedDocs.map((r: Row) => pick(r, GENERATED_DOC)), generatedDocs.length);
  add(
    'conversations/index.json',
    conversations.map((c: Row) => ({ ...pick(c, { id: 'id', title: 'title', created_at: 'createdAt', deleted_at: 'deletedAt' }), file: `conversations/${c.id}.json` })),
    conversations.length,
  );

  let messageCount = 0;
  for (const c of conversations) {
    const cid = c.id;
    const [messages, segments, summaries, participants, sessions, docs, images, links] = await Promise.all([
      db('conversation_messages').where('conversation_id', cid).orderBy([{ column: 'created_at' }, { column: 'id' }]),
      db('conversation_transcript_segments').where('conversation_id', cid).orderBy([{ column: 'start_ms' }, { column: 'created_at' }]),
      db('conversation_summary_parts').where('conversation_id', cid).orderBy('created_at'),
      db('conversation_participants').where('conversation_id', cid).orderBy('created_at'),
      db('conversation_recording_sessions').where({ conversation_id: cid, user_id: userId }).orderBy('started_at'),
      db('conversation_documents').where({ conversation_id: cid, user_id: userId }).orderBy('created_at'),
      db('conversation_images').where({ conversation_id: cid, user_id: userId }).orderBy('created_at').select('id', 'filename', 'mime_type', 'file_url', 'created_at'),
      db('resource_conversations').where('conversation_id', cid).select('resource_id'),
    ]);
    messageCount += messages.length;
    add(`conversations/${cid}.json`, {
      ...pick(c, CONVERSATION),
      linkedResourceIds: links.map((l: Row) => l.resource_id),
      participants: participants.map((r: Row) => pick(r, PARTICIPANT)),
      messages: messages.map((r: Row) => pick(r, MESSAGE)),
      transcriptSegments: segments.map((r: Row) => pick(r, SEGMENT)),
      summaryParts: summaries.map((r: Row) => pick(r, SUMMARY_PART)),
      recordingSessions: sessions.map((r: Row) => pick(r, RECORDING_SESSION)),
      attachedDocuments: docs.map((r: Row) => pick(r, ATTACHED_DOC)),
      images: images.map((r: Row) => pick(r, IMAGE)),
    });
  }

  const manifest = {
    formatVersion: EXPORT_FORMAT_VERSION,
    exportId,
    accountId: userId,
    generatedAt: generatedAt.toISOString(),
    counts: { ...counts, messages: messageCount },
    files: entries.map((e) => e.name),
  };
  return [
    { name: 'README.txt', data: EXPORT_README },
    { name: 'manifest.json', data: json(manifest) },
    ...entries,
  ];
}
