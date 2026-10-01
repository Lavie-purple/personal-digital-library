const fs = require('fs');

// 1) ipc.js
let ipc = fs.readFileSync('src/electron/ipc.js', 'utf8');
if (!ipc.includes('batchStatus')) {
  ipc = ipc.replace(
    "  handle('annotations:add'",
    `  handle('library:batchStatus', ({ bookIds, status }) => {
    const run = services.db.transaction(() => {
      const stmt = services.db.prepare("UPDATE book SET reading_status = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?");
      for (const id of bookIds) stmt.run(status, id);
    });
    run();
    return { updated: bookIds.length };
  });

  handle('library:batchShelf', ({ bookIds, shelfName }) => {
    const shelfId = services.libraryIndex.createShelf(shelfName);
    for (const id of bookIds) services.libraryIndex.assignShelf(id, shelfId);
    return { added: bookIds.length };
  });

  handle('annotations:add'`
  );
  fs.writeFileSync('src/electron/ipc.js', ipc);
  console.log('ipc: batch handlers added');
}

// 2) preload.js
let pre = fs.readFileSync('src/electron/preload.js', 'utf8');
if (!pre.includes('batchStatus')) {
  pre = pre.replace(
    '  // annotations',
    `  // batch
  batchStatus: (bookIds, status) => invoke('library:batchStatus', { bookIds, status }),
  batchShelf: (bookIds, shelfName) => invoke('library:batchShelf', { bookIds, shelfName }),
  // annotations`
  );
  fs.writeFileSync('src/electron/preload.js', pre);
  console.log('preload: batch methods added');
}
console.log('backend batch done');
