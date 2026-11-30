interface SourceTimeRange {
  from: string;
  to: string;
}

/** Summarize the source clock while leaving event delivery order untouched. */
export function sourceTimeRange(timestamps: readonly string[]): SourceTimeRange | null {
  let from: { value: string; at: number } | undefined;
  let to: { value: string; at: number } | undefined;
  for (const value of timestamps) {
    const at = Date.parse(value);
    if (!Number.isFinite(at)) continue;
    if (!from || at < from.at) from = { value, at };
    if (!to || at > to.at) to = { value, at };
  }
  return from && to ? { from: from.value, to: to.value } : null;
}

/** Short annotation only for delayed deliveries. The date and offset disambiguate midnight. */
export function delayedSourceText(text: string, source: SourceTimeRange | null, deliveredAt: number): string {
  if (!source || deliveredAt - Date.parse(source.from) < 2000) return text;
  const clock = (iso: string) => iso.replace(/\.\d{3}(?=Z$|[+-]\d{2}:\d{2}$)/u, '');
  return `[较早收到：${clock(source.from)}${source.from === source.to ? '' : ' 至 ' + clock(source.to)}] ${text}`;
}
