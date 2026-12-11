/**
 * retrieval-guard.js (DRAFT) — turns the top retrieval score of the visitor's own question
 * into a caution level for the system prompt. It never refuses on its own: some answerable
 * questions (education, skills, work) are covered by the key facts in the prompt, so a low
 * retrieval score alone is not proof that the answer is missing.
 *
 * Thresholds come from 110 stored test questions against the live index (bge-base, top-1
 * cosine of the question embedding, no sub-queries). Re-check them after every kb:sync with
 * zone_report.py, and after any change of embedding model or enrichment.
 */

export const GUARD_THRESHOLDS = { low: 0.60, high: 0.72 };

/**
 * @param {number|null} topScore  top-1 cosine of the ORIGINAL question, or null when unknown
 *                                (embedding failed, Pinecone error). Unknown fails open.
 * @returns {{ zone: 'low'|'mid'|'high'|'unknown', topScore: number|null }}
 */
export function classifyEvidence(topScore, t = GUARD_THRESHOLDS) {
  if (typeof topScore !== 'number' || Number.isNaN(topScore)) return { zone: 'unknown', topScore: null };
  if (topScore < t.low)  return { zone: 'low',  topScore };
  if (topScore < t.high) return { zone: 'mid',  topScore };
  return { zone: 'high', topScore };
}

const NOTES = {
  low:
    'Evidence check: the retrieved context is weak or unrelated to this question. Answer only if the key facts above state it. ' +
    'If the question is not about Nishan Poojary, his work, projects or blog posts, say you can only help with questions about him.',
  mid:
    'Evidence check: the retrieved context is only loosely related to this question. Do not say Nishan did, uses or runs something ' +
    'unless a sentence in the key facts or the context says so. If the question names a tool, method or fact that does not appear ' +
    'there, say you do not have it. Do not explain the general idea or tie it to a nearby project.',
};

export function evidenceNote(zone) {
  return NOTES[zone] || '';
}

/**
 * Top score of the original question's own results. `results` is the array returned by
 * queryPinecone (already filtered at MIN_SCORE and sorted best first). A question whose
 * results are empty scored below the floor, so it counts as 0, which is the low zone.
 * Pass null when the query itself failed so the guard stays off.
 */
export function topScoreOf(results) {
  if (results === null || results === undefined) return null;
  return results.length ? results[0].score : 0;
}
