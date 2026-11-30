/**
 * Many applications sit in an iframe (Greenhouse embedded on a company site, for
 * one). A message sent to a tab reaches only its top frame, so the panel talks to
 * every frame itself and remembers which frame owns which question.
 */

/** Ids of every frame in the tab, top frame first. Falls back to the top frame alone. */
export async function listFrames(tabId: number): Promise<number[]> {
  try {
    const res = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => 1 });
    const ids = Array.from(new Set(res.map((r) => r.frameId))).sort((a, b) => a - b);
    return ids.length ? ids : [0];
  } catch {
    return [0];
  }
}

/** Sends the same message to every frame. Frames with no content script are skipped. */
export async function sendToAllFrames<T = any>(tabId: number, message: unknown): Promise<Array<{ frameId: number; resp: T }>> {
  const frames = await listFrames(tabId);
  const out: Array<{ frameId: number; resp: T }> = [];
  await Promise.all(frames.map(async (frameId) => {
    try {
      const resp = await chrome.tabs.sendMessage(tabId, message, { frameId });
      if (resp !== undefined) out.push({ frameId, resp: resp as T });
    } catch (_) { /* no content script in this frame */ }
  }));
  return out.sort((a, b) => a.frameId - b.frameId);
}

const questionFrame = new Map<string, number>();

/** Detects questions in every frame and remembers where each one lives. */
export async function detectQuestionsAllFrames<Q extends { id: string }>(tabId: number): Promise<Q[]> {
  questionFrame.clear();
  const results = await sendToAllFrames<{ questions?: Q[] }>(tabId, { type: 'DETECT_QUESTIONS' });
  const all: Q[] = [];
  const seen = new Set<string>();
  for (const { frameId, resp } of results) {
    for (const q of resp?.questions || []) {
      if (seen.has(q.id)) continue;
      seen.add(q.id);
      questionFrame.set(q.id, frameId);
      all.push(q);
    }
  }
  return all;
}

/** Sends a message to the one frame that owns a detected question. */
export function sendToQuestionFrame<T = any>(tabId: number, qid: string, message: unknown): Promise<T> {
  const frameId = questionFrame.get(qid);
  return (frameId === undefined
    ? chrome.tabs.sendMessage(tabId, message)
    : chrome.tabs.sendMessage(tabId, message, { frameId })) as Promise<T>;
}
