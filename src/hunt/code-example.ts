function fenceOn(line: string): { width: number; suffix: string } | undefined {
  let start = 0;
  while (start < 3 && line[start] === ' ') start++;
  if (!line.startsWith('```', start)) return undefined;
  let end = start + 3;
  while (line[end] === '`') end++;
  return { width: end - start, suffix: line.slice(end) };
}

export function hasCodeExample(text: string): boolean {
  // Keep the separators: a fence can start after any JS line terminator, but
  // the opening info string ends only at LF or CRLF and cannot contain CR or backticks.
  const lines = text.split(/(\r\n|[\r\n\u2028\u2029])/);
  const nextClose: number[] = [];
  const matches: { opening: number; body: number; closing: number }[] = [];
  let body: number | undefined;
  for (let i = lines.length - 1; i >= 0; i -= 2) {
    const line = lines[i] ?? '';
    const separator = lines[i + 1];
    if (separator !== '\u2028' && separator !== '\u2029') {
      body = separator?.endsWith('\n') ? i + 2 : undefined;
    }
    const fence = fenceOn(line);
    if (fence) {
      const { width, suffix } = fence;
      const closing = nextClose[width];
      if (body !== undefined && closing !== undefined && !suffix.includes('`')) {
        matches.push({ opening: i, body, closing });
      }
      if (/^[ \t]*$/.test(suffix)) {
        // A closing fence can be longer. Charge each update to one backtick
        // on this line, so even a very long fence takes only linear time.
        for (let size = 3; size <= width; size++) nextClose[size] = i;
      }
    }
    if (line.includes('`')) body = undefined;
  }

  // Use the first opener with a matching closer, even if other openers occur
  // inside it. An empty example consumes its closer before scanning resumes.
  let consumed = -1;
  for (const { opening, body, closing } of matches.reverse()) {
    if (opening <= consumed) continue;
    for (let i = body; i < closing; i += 2) {
      if (lines[i]?.trim()) return true;
    }
    consumed = closing;
  }
  return false;
}
