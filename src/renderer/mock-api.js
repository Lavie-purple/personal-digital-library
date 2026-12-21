/**
 * 【仅预览】mock API：仅供"视觉样张"在无后端环境（普通浏览器）中渲染，绝不参与真实数据流。
 * Electron 内 window.pdl 存在时本文件永远不会被使用。
 */
const STATUS_ZH = { UNREAD: '未开始', READING: '阅读中', COMPLETED: '已读', PAUSED: '暂停', ABANDONED: '弃读' };

function coverDataUri(title, hue = 28) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="360">
    <rect width="240" height="360" fill="hsl(${hue},22%,86%)"/>
    <rect x="18" y="18" width="204" height="324" fill="none" stroke="hsl(${hue},25%,70%)" stroke-width="2"/>
    <text x="120" y="180" font-family="sans-serif" font-size="20" fill="hsl(${hue},30%,32%)" text-anchor="middle">${title}</text>
  </svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

const BOOKS = [
  { id: 1, title: '三体', author: '刘慈欣', progress: 7200, reading_status: 'READING', formats: ['epub', 'pdf'], cover: coverDataUri('三体') },
  { id: 2, title: 'Clean Code', author: 'Robert C. Martin', progress: 10000, reading_status: 'COMPLETED', formats: ['pdf'], cover: coverDataUri('Clean Code', 88) },
  { id: 3, title: '人类简史', author: '尤瓦尔·赫拉利', progress: 0, reading_status: 'UNREAD', formats: ['epub'], cover: coverDataUri('人类简史', 145) },
  { id: 4, title: 'Designing Data-Intensive Applications', author: 'Martin Kleppmann', progress: 3100, reading_status: 'READING', formats: ['pdf'], cover: coverDataUri('DDIA', 210) },
  { id: 5, title: '活着', author: '余华', progress: 4500, reading_status: 'PAUSED', formats: ['mobi'], cover: coverDataUri('活着', 12) },
  { id: 6, title: 'The Pragmatic Programmer', author: 'Andrew Hunt', progress: 0, reading_status: 'UNREAD', formats: ['epub', 'pdf'], cover: coverDataUri('Pragmatic', 260) },
  { id: 7, title: '围城', author: '钱锺书', progress: 10000, reading_status: 'COMPLETED', formats: ['txt'], cover: coverDataUri('围城', 320) },
  { id: 8, title: 'Deep Learning', author: 'Ian Goodfellow', progress: 1500, reading_status: 'ABANDONED', formats: ['pdf'], cover: coverDataUri('DL', 190) },
];

const health = {
  missing: 1, moved: 1, duplicates: 3, errors: 0, uncategorized: 12,
  metadataMissing: 5, reviewPending: 2, totalBooks: 8, totalFiles: 11,
};

function filtered({ view = 'all', query = '' }) {
  return BOOKS.filter((b) => {
    if (view === 'reading') return b.reading_status === 'READING';
    if (view === 'unread') return b.reading_status === 'UNREAD';
    if (view === 'completed') return b.reading_status === 'COMPLETED';
    if (view === 'paused') return b.reading_status === 'PAUSED';
    if (view === 'abandoned') return b.reading_status === 'ABANDONED';
    if (view === 'favorites') return b.id % 3 === 1;
    if (view === 'uncategorized') return true;
    if (view === 'recent') return true;
    if (query && !(b.title + b.author).toLowerCase().includes(query.toLowerCase())) return false;
    return true;
  });
}

export default {
  IS_MOCK: true,
  STATUS_ZH,
  pickFolder: async () => 'D:\\My Library（mock）',
  pickFile: async () => 'D:\\My Library\\三体.epub（mock）',
  getSettings: async () => ({ userDataDir: '%APPDATA%\\PersonalDigitalLibrary（mock）', coversDir: '…', config: {}, configPath: '…' }),
  listRoots: async () => ['D:\\My Library（mock）', 'E:\\Research（mock）'],
  addRoot: async () => [],
  removeRoot: async () => [],
  startScan: async () => ({ discovered: 0, imported: 0, duplicates: 0, attached: 0, review: 0, unchanged: 0, skipped: 0, reconnected: 0, missing: 0, moved: 0, errors: [] }),
  reconcileChanges: async () => ({ discovered: 0, reconnected: 0, missing: 0, moved: 0, errors: [] }),
  onScanProgress: () => () => {},
  listBooks: async (params) => filtered(params).slice(params.offset || 0, (params.offset || 0) + (params.limit || 60))
    .map((b) => ({ ...b, cover_path: b.cover, last_read_at: null })),
  countBooks: async (params) => filtered(params).length,
  getBook: async (id) => {
    const b = BOOKS.find((x) => x.id === id);
    return { ...b, cover_path: b.cover, files: [{ id: 1, filename: `${b.title}.${b.formats[0]}`, format: b.formats[0], size: 1_234_567, status: 'AVAILABLE', statusDetail: null, path: 'D:\\…（mock）' }], progress: { progress: b.progress, position: null, total_reading_time_ms: 3_600_000 }, annotations: [], category: null, tags: [{ id: 1, name: '科幻' }] };
  },
  getHealth: async () => health,
  listReviews: async () => [{ id: 1, existing_title: '三体', incoming_title: '三体（新版）', match_type: 'likely_same_book', score: 100 }],
  resolveReview: async () => ({}),
  moveFile: async () => ({}),
  renameFile: async () => ({}),
  relinkFile: async () => ({}),
  deleteFile: async () => ({}),
  openReader: async () => { throw new Error('阅读器在阶段 4 后半接入（先锁视觉基线）'); },
  saveReaderProgress: async () => ({}),
  closeReader: async () => ({}),
  searchInReader: async () => [],
  addAnnotation: async () => 1,
  listAnnotations: async () => [],
  listAllAnnotations: async () => [],
  setAnnotationConcepts: async () => ({}),
  listCategories: async () => [],
  createCategory: async () => 1,
  renameCategory: async () => ({}),
  deleteCategory: async () => 0,
  assignCategory: async () => 0,
  listTags: async () => [],
  assignTag: async () => 1,
  detachTag: async () => 0,
  libraryStats: async () => ({ todayMs: 0, weekMs: 0, totalMs: 0, sessionCount: 0, streakDays: 0, topBooks: [] }),
  setConfig: async () => ({}),
  aiCompleteMetadata: async () => { throw new Error('AI 补全在 Electron 内运行（mock 无网络）'); },
  getConfig: async () => ({ aiApiBase: '', aiModel: '', hasApiKey: false }),
  getAppInfo: async () => ({ version: 'mock', userDataDir: '', dbPath: '' }),
  getBackfillStatus: async () => ({ total: 0, indexed: 0 }),
  reindexFullText: async () => ({}),
  startAiBatch: async () => ({ kicked: false, reason: 'mock' }),
  onAiBatchProgress: () => () => {},
  createBackup: async () => ({}),
  exportPackage: async () => ({ dir: '', counts: {} }),
  importPackage: async () => ({}),
  getDailySeries: async () => [],
  getMonthlyStats: async () => ({ month: '2026-12', totalMs: 0, sessions: 0, readDays: 0, avgPerDayMs: 0, prevMonth: '2026-11', prevTotalMs: 0, topBook: null, bestDay: null, daysInMonth: 31 }),
  getFormatDistribution: async () => [],
  exportAnnotations: async () => ({}),
  deleteAnnotation: async () => true,
};
