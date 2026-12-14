const MAX_ENTRIES = 100;

/** 纯导航历史栈：push 截断前进分支，replace 原地替换，back/forward 返回目标条目或 null。 */
export function createNavHistory(initialEntry) {
  const entries = [initialEntry];
  let index = 0;
  return {
    get current() { return entries[index]; },
    get entries() { return entries; },
    get index() { return index; },
    get canBack() { return index > 0; },
    get canForward() { return index < entries.length - 1; },
    push(entry) {
      entries.splice(index + 1);
      entries.push(entry);
      index = entries.length - 1;
      if (entries.length > MAX_ENTRIES) {
        entries.splice(0, entries.length - MAX_ENTRIES);
        index = entries.length - 1;
      }
      return entry;
    },
    replace(entry) {
      entries[index] = entry;
      return entry;
    },
    back() {
      if (index <= 0) return null;
      index -= 1;
      return entries[index];
    },
    forward() {
      if (index >= entries.length - 1) return null;
      index += 1;
      return entries[index];
    },
  };
}
