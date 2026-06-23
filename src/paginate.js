const { sdk } = require("./clients");
const { withRetry } = require("./retry");

function getPageItems(page) {
  return (
    page.documents ??
    page.collections ??
    page.databases ??
    page.buckets ??
    page.files ??
    page.attributes ??
    page.indexes ??
    page.tables ??
    page.columns ??
    page.rows ??
    []
  );
}

/**
 * Iterate a paginated Appwrite list endpoint page by page.
 *
 * Two pagination strategies, selected per call:
 *   - `cursor` (default): sorts by $id ascending and uses `cursorAfter($id)`
 *     so the cursor is predictable across pages. Requires an index that
 *     covers the sort key (the system always has one on `$id`).
 *   - `offset`: paginates with `offset(N)` and no sort. Slower on large
 *     collections without indexes, but works where the cursor approach
 *     times out (e.g. documents in a collection that has no `$id` index).
 *
 * The caller passes a `listFn` (a method bound to the right service, e.g.
 * `srcDatabases.listDocuments.bind(srcDatabases)`) and a `params` object that
 * already includes `databaseId` / `collectionId` / `bucketId` as needed. The
 * `queries` key in `params` is overwritten on every page.
 *
 * @template T
 * @param {(args: object) => Promise<{ documents?: T[], collections?: T[], databases?: T[], buckets?: T[], files?: T[], attributes?: T[], indexes?: T[], tables?: T[], columns?: T[], rows?: T[] }>} listFn
 * @param {object} params
 * @param {(items: T[], meta: { pageNumber: number, totalSeen: number }) => Promise<void>} onPage
 * @param {number} [pageSize=100]
 * @param {{ strategy?: 'cursor' | 'offset' }} [opts]
 * @returns {Promise<number>}
 */
async function forEachPage(listFn, params, onPage, pageSize = 100, opts = {}) {
  const strategy = opts.strategy ?? "cursor";
  let cursor = null;
  let offset = 0;
  let totalSeen = 0;
  let pageNumber = 0;

  for (;;) {
    const queries = [sdk.Query.limit(pageSize)];
    if (strategy === "cursor") {
      queries.push(sdk.Query.orderAsc("$id"));
      if (cursor) queries.push(sdk.Query.cursorAfter(cursor));
    } else if (offset > 0) {
      queries.push(sdk.Query.offset(offset));
    }

    const page = await withRetry(
      () => listFn({ ...params, queries, total: false }),
      { label: listFn.name || "list" },
    );

    const items = getPageItems(page);
    pageNumber += 1;
    totalSeen += items.length;
    await onPage(items, { pageNumber, totalSeen });

    if (items.length < pageSize) return totalSeen;

    if (strategy === "cursor") {
      cursor = items[items.length - 1].$id;
    } else {
      offset += items.length;
    }
  }
}

/**
 * Drain a paginated list call into memory.
 *
 * @template T
 * @param {(args: object) => Promise<{ documents?: T[], collections?: T[], databases?: T[], buckets?: T[], files?: T[], attributes?: T[], indexes?: T[], tables?: T[], columns?: T[], rows?: T[] }>} listFn
 * @param {object} params
 * @param {number} [pageSize=100]
 * @param {{ strategy?: 'cursor' | 'offset' }} [opts]
 * @returns {Promise<T[]>}
 */
async function listAll(listFn, params, pageSize = 100, opts = {}) {
  const out = [];
  await forEachPage(
    listFn,
    params,
    async (items) => {
      out.push(...items);
    },
    pageSize,
    opts,
  );
  return out;
}

module.exports = { listAll, forEachPage };
