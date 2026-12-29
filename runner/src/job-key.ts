/** Object keys sorted at every depth, so that two spellings of one value are the same text. */
function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(object).sort().map((key) => [key, canonicalValue(object[key])]));
  }
  return value;
}

/** Canonical JSON for a matrix combination: sorted object keys and no whitespace. */
export function canonicalMatrix(matrix: Record<string, unknown> = {}): string {
  return JSON.stringify(canonicalValue(matrix));
}

/** Stable key of one workflow job, the same for the server and the runner: [workflow file, job id, canonical matrix]. */
export function runJobKey(workflowFile: string, jobId: string, matrix: string | Record<string, unknown> = {}): string {
  const value = typeof matrix === "string" ? JSON.parse(matrix) : matrix;
  return JSON.stringify([workflowFile, jobId, canonicalValue(value)]);
}
