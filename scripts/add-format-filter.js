const fs = require('fs');

// services.js: listBooks/countBooks 加 format 过滤
let svc = fs.readFileSync('src/electron/services.js', 'utf8');

if (!svc.includes('formatFilter')) {
  // 1. viewFilter 签名加 format
  svc = svc.replace('viewFilter(view, query) {', 'viewFilter(view, query, format) {');
  // 2. format 过滤子句
  svc = svc.replace(
    "    if (query) {",
    `    if (format) {
      clauses.push('EXISTS (SELECT 1 FROM book_file bf WHERE bf.book_id = b.id AND bf.format = ?)');
      params.push(format);
    }
    if (query) {`
  );
  // 3. listBooks 签名
  svc = svc.replace(
    "listBooks({ view = 'all', query = '', sort = 'addedDesc', offset = 0, limit = 60 } = {}) {",
    "listBooks({ view = 'all', query = '', sort = 'addedDesc', format = '', offset = 0, limit = 60 } = {}) {"
  );
  // 4. listBooks 内调用 viewFilter
  svc = svc.replace(
    'const { where, params } = this.#viewFilter(view, query);',
    'const { where, params } = this.#viewFilter(view, query, format);'
  );
  // 5. countBooks 签名
  svc = svc.replace(
    "countBooks({ view = 'all', query = '' } = {}) {",
    "countBooks({ view = 'all', query = '', format = '' } = {}) {"
  );
  // 6. countBooks 内调用
  svc = svc.replace(
    'const { where, params } = this.#viewFilter(view, query);',
    'const { where, params } = this.#viewFilter(view, query, format);'
  );
  fs.writeFileSync('src/electron/services.js', svc);
  console.log('services: format filter added');
}

// ipc.js: format 参数透传
let ipc = fs.readFileSync('src/electron/ipc.js', 'utf8');
ipc = ipc.replace(
  "({ view, query, sort, offset, limit }) =>",
  "({ view, query, sort, format, offset, limit }) =>"
);
ipc = ipc.replace(
  "({ view, query }) => services.countBooks",
  "({ view, query, format }) => services.countBooks"
);
fs.writeFileSync('src/electron/ipc.js', ipc);
console.log('ipc: format param added');
