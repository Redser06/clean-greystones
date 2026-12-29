/**
 * Same Node N13 text checks the browser runs before a report is saved.
 * The function applies them again so a client cannot skip them.
 */
export function checkPiiAndGuardrails(text: string): { ok: boolean; warnings: string[] } {
  const warnings: string[] = [];
  if (/\b\d{2,3}\s*-\s*[A-Za-z]{1,2}\s*-\s*\d{1,6}\b/.test(text)) {
    warnings.push(
      'Vehicle registration plates are prohibited under our GDPR & anti-shaming rules. Please remove the plate number.'
    );
  }
  if (/\b(house\s*(no|number)?\s*\d+|lives\s+at\s+\d+|owner\s+at\s+\d+)\b/i.test(text)) {
    warnings.push(
      'Identifying private residences or naming individual dog owners is blocked. Focus on public footpath locations and council enforcement.'
    );
  }
  return {
    ok: warnings.length === 0,
    warnings,
  };
}
