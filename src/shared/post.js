// 300-grapheme cap. Emoji = multi-codeunit single-grapheme, so use Segmenter not .length.
const POST_MAX_CHARS = 300;

const _segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
function graphemeLength(s) {
  let n = 0;
  for (const _ of _segmenter.segment(s)) n++;
  return n;
}

/**
 * Build a rollup post body that fits under Bluesky's limit. Lines are assumed
 * worst-first. If everything fits unadorned we emit the full rollup; otherwise
 * we keep the longest prefix that fits alongside a "…and N more routes" tail.
 * Returns `null` if even one line + a tail won't fit in `maxChars`.
 */
function buildRollupPost(header, lines, maxChars = POST_MAX_CHARS) {
  if (lines.length === 0) return null;
  const moreTail = (n) => `\n…and ${n} more route${n === 1 ? '' : 's'}`;

  const full = `${header}\n\n${lines.join('\n')}`;
  if (graphemeLength(full) <= maxChars) return full;

  for (let k = lines.length - 1; k >= 1; k--) {
    const dropped = lines.length - k;
    const text = `${header}\n\n${lines.slice(0, k).join('\n')}${moreTail(dropped)}`;
    if (graphemeLength(text) <= maxChars) return text;
  }
  return null;
}

/**
 * Like buildRollupPost, but instead of truncating with "…and N more" when
 * lines overflow, return an array of post bodies suitable for threading.
 * `header` and optional `footer` go on the first post; continuations are
 * just lines in worst-first order. Returns `null` if even a single line
 * can't be placed in the first post.
 */
function buildRollupThread(header, lines, { footer = null, maxChars = POST_MAX_CHARS } = {}) {
  if (lines.length === 0) return null;
  // Each entry is { text, lineCount } — lineCount tells callers which slice
  // of the input `lines` array landed in that post, so the caller can map
  // its underlying items (e.g. ghost events) back to the resulting post URI
  // for downstream linkage (related-quotes attach).
  const posts = [];
  const footerSuffix = footer ? `\n\n${footer}` : '';

  let firstCount = 0;
  for (let k = lines.length; k >= 1; k--) {
    const candidate = `${header}\n\n${lines.slice(0, k).join('\n')}${footerSuffix}`;
    if (graphemeLength(candidate) <= maxChars) {
      firstCount = k;
      posts.push({ text: candidate, lineCount: k });
      break;
    }
  }
  if (firstCount === 0) return null;

  let i = firstCount;
  while (i < lines.length) {
    let k = i;
    while (k < lines.length) {
      const candidate = lines.slice(i, k + 1).join('\n');
      if (graphemeLength(candidate) > maxChars) break;
      k++;
    }
    if (k === i) {
      // A single line exceeds maxChars on its own — skip it. Lines are
      // worst-first so the dropped entry is the least severe still pending.
      i++;
      continue;
    }
    posts.push({ text: lines.slice(i, k).join('\n'), lineCount: k - i });
    i = k;
  }
  return posts;
}

// First candidate that fits, for builders that degrade by dropping optional
// parts (most complete first). If none fits, the last one is trimmed.
function firstThatFits(candidates, maxChars = POST_MAX_CHARS) {
  const list = candidates.filter((c) => typeof c === 'string' && c.length > 0);
  for (const c of list) if (graphemeLength(c) <= maxChars) return c;
  return trimToLimit(list[list.length - 1] || '', maxChars);
}

// Last-resort cap: cut at a grapheme boundary and end with "…". Never leaves a
// half link (the facet would point at a broken URL): a trailing partial URL
// token is dropped whole.
function trimToLimit(text, maxChars = POST_MAX_CHARS) {
  if (graphemeLength(text) <= maxChars) return text;
  let out = '';
  let n = 0;
  for (const { segment } of _segmenter.segment(text)) {
    if (n >= maxChars - 1) break;
    out += segment;
    n++;
  }
  const tokenStart = Math.max(out.lastIndexOf(' '), out.lastIndexOf('\n')) + 1;
  if (/^(https?:\/\/|[a-z0-9-]+\.(app|com)\b)/i.test(out.slice(tokenStart)))
    out = out.slice(0, tokenStart);
  return `${out.trimEnd()}…`;
}

module.exports = {
  buildRollupPost,
  buildRollupThread,
  firstThatFits,
  trimToLimit,
  POST_MAX_CHARS,
  graphemeLength,
};
