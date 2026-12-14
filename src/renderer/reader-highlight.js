/** 收集根内可见文本节点（已在 mark 内的跳过，防止重复包裹）。 */
function collectTextNodes(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement && n.parentElement.closest('mark')
      ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  return nodes;
}

/**
 * 跨节点文本匹配包裹：把 needle 在 root 文本流中的每处命中（可跨元素边界）包上 <mark>。
 * 流程：拼流定位 → 映射回节点区间 → 同节点区间按起点倒序包裹（拆分不影响更早偏移）。
 * 跨元素命中的后续段带 data-hid 同组标记；返回每处命中的首个 mark（锚点，DOM 顺序）。
 */
export function wrapTextMatches(root, needle, { className = 'pdl-hit', caseInsensitive = false, maxHits = 500 } = {}) {
  if (!needle) return [];
  const nodes = collectTextNodes(root);
  const spans = [];
  let stream = '';
  for (const n of nodes) {
    spans.push({ node: n, start: stream.length });
    stream += n.nodeValue;
  }
  const hay = caseInsensitive ? stream.toLowerCase() : stream;
  const ned = caseInsensitive ? needle.toLowerCase() : needle;
  const ranges = [];
  let from = 0;
  while (ranges.length < maxHits) {
    const idx = hay.indexOf(ned, from);
    if (idx < 0) break;
    ranges.push([idx, idx + ned.length]);
    from = idx + ned.length;
  }
  const jobs = new Map();
  ranges.forEach(([rs, re], hid) => {
    for (const span of spans) {
      const s = Math.max(rs, span.start);
      const e = Math.min(re, span.start + span.node.nodeValue.length);
      if (s >= e) continue;
      if (!jobs.has(span.node)) jobs.set(span.node, []);
      jobs.get(span.node).push({ s: s - span.start, e: e - span.start, hid });
    }
  });
  for (const [node, segs] of jobs) {
    segs.sort((a, b) => b.s - a.s);
    for (const seg of segs) {
      try {
        const r = document.createRange();
        r.setStart(node, seg.s);
        r.setEnd(node, seg.e);
        const m = document.createElement('mark');
        m.className = className;
        m.dataset.hid = seg.hid;
        r.surroundContents(m);
      } catch { /* 包裹失败的段跳过 */ }
    }
  }
  const firstClass = className.split(' ')[0];
  return ranges.map((_, hid) => root.querySelector(`mark.${firstClass}[data-hid="${hid}"]`)).filter(Boolean);
}
