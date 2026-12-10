/**
 * Documents are produced only by the automatic summary of a recorded conversation,
 * and only when at least this much audio was recorded since the last summary.
 * Typed chat turns and spoken chat turns never generate a document.
 */
export const MIN_RECORDING_MS_FOR_SUMMARY = 2 * 60_000;

/** What the assistant says when someone asks for a document in chat. Shown to users: no em dashes. */
export const RECORDING_DOCUMENT_RULE_MESSAGE =
  'Documents are created automatically when you record a conversation that is longer than 2 minutes. Typed messages and shorter recordings do not create documents.';
