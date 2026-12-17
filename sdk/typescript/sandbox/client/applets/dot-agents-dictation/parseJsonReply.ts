/** Find the first JSON object or array in an LLM reply (tolerates ``` fences and prose). */
export function parseJsonReply<T>(text: string): T | undefined {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  for (const candidate of [fenced?.[1], text]) {
    if (!candidate) {
      continue;
    }
    const start = candidate.search(/[[{]/);
    const end = Math.max(candidate.lastIndexOf("}"), candidate.lastIndexOf("]"));
    if (start < 0 || end <= start) {
      continue;
    }
    try {
      return JSON.parse(candidate.slice(start, end + 1)) as T;
    } catch {
      // Not valid JSON: try the next candidate.
    }
  }
  return undefined;
}
