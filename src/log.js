// Issue key and message only: Jira error bodies can echo field contents, so clients set safeMessage.
export function logError(where, issueKey, err) {
  console.error(`[pitwall] ${where} ${issueKey || '-'}: ${err?.safeMessage || err?.message || 'unknown error'}`);
}
