'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { makeTempWorkspace, makeTestContext, makeEntry } = require('./helpers');

test('DedupService：exact_duplicate（同 hash）', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { libraryIndex, dedup } = makeTestContext(ws);
    const entry = await makeEntry(ws.root, '三体.epub', 'content');
    const { bookId } = libraryIndex.createBookWithFile({
      fields: { title: { value: '三体', source: 'import' }, author: { value: '刘慈欣', source: 'import' } },
      entry,
      format: 'epub',
      hash: 'H1',
    });
    const match = dedup.findMatch({ hash: 'H1' });
    assert.equal(match.type, 'exact_duplicate');
    assert.equal(match.bookId, bookId);
  } finally {
    await ws.cleanup();
  }
});

test('DedupService：same_book（同 ISBN）→ 允许自动归并', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { libraryIndex, dedup } = makeTestContext(ws);
    const entry = await makeEntry(ws.root, '三体.epub', 'content');
    libraryIndex.createBookWithFile({
      fields: { title: { value: '三体', source: 'import' }, isbn: { value: '9787536692930', source: 'import' } },
      entry,
      format: 'epub',
      hash: 'H1',
    });
    assert.equal(dedup.findMatch({ isbn: '9787536692930' }).type, 'same_book');
  } finally {
    await ws.cleanup();
  }
});

test('DedupService：likely_same_book（归一化后书名+作者精确相等，空白标点差异视为相同）', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { libraryIndex, dedup } = makeTestContext(ws);
    const entry = await makeEntry(ws.root, '三体.epub', 'content');
    const { bookId } = libraryIndex.createBookWithFile({
      fields: { title: { value: '三体', source: 'import' }, author: { value: '刘慈欣', source: 'import' } },
      entry,
      format: 'epub',
      hash: 'H1',
    });
    const match = dedup.findMatch({ title: '三 体！', author: '刘慈欣。' });
    assert.equal(match.type, 'likely_same_book');
    assert.equal(match.bookId, bookId);
  } finally {
    await ws.cleanup();
  }
});

test('DedupService 反例1：《三体》与《三体Ⅱ：黑暗森林》不得命中同书', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { libraryIndex, dedup } = makeTestContext(ws);
    const entry = await makeEntry(ws.root, '三体.epub', 'content');
    libraryIndex.createBookWithFile({
      fields: { title: { value: '三体', source: 'import' }, author: { value: '刘慈欣', source: 'import' } },
      entry,
      format: 'epub',
      hash: 'H1',
    });
    const match = dedup.findMatch({ title: '三体Ⅱ：黑暗森林', author: '刘慈欣' });
    assert.notEqual(match.type, 'likely_same_book');
    assert.notEqual(match.type, 'same_book');
    assert.equal(match.type, 'none');
  } finally {
    await ws.cleanup();
  }
});

test('DedupService 反例2：同名不同作者不得命中（连 possible 都不算）', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { libraryIndex, dedup } = makeTestContext(ws);
    const entry = await makeEntry(ws.root, '活着.epub', 'content');
    libraryIndex.createBookWithFile({
      fields: { title: { value: '活着', source: 'import' }, author: { value: '余华', source: 'import' } },
      entry,
      format: 'epub',
      hash: 'H1',
    });
    const match = dedup.findMatch({ title: '活着', author: '另一个同名作者' });
    assert.equal(match.type, 'none');
  } finally {
    await ws.cleanup();
  }
});

test('DedupService：possible_same_book（作者未知时的模糊命中，必须进 Review 而非自动归并）', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { libraryIndex, dedup } = makeTestContext(ws);
    const entry = await makeEntry(ws.root, '三体.epub', 'content');
    const { bookId } = libraryIndex.createBookWithFile({
      fields: { title: { value: '三体', source: 'import' }, author: { value: '刘慈欣', source: 'import' } },
      entry,
      format: 'epub',
      hash: 'H1',
    });
    // 同一归一化书名、作者未知 → 可能同书，只能进 Review
    const match = dedup.findMatch({ title: '三 体!', author: null });
    assert.equal(match.type, 'possible_same_book');
    assert.equal(match.bookId, bookId);
    assert.ok(match.score >= 82);
  } finally {
    await ws.cleanup();
  }
});
