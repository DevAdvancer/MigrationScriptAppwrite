const { withRetry } = require('./retry');

/**
 * Poll an attribute until it reaches `status: 'available'`. Throws on `failed`.
 * Tolerates 404s from getAttribute (the resource can 404 briefly while it's
 * still being inserted on the server).
 */
async function waitForAttribute(databases, { databaseId, collectionId, key }, intervalMs = 250) {
  for (;;) {
    let attr;
    try {
      attr = await databases.getAttribute({ databaseId, collectionId, key });
    } catch (e) {
      const status = e?.response?.status ?? e?.code;
      if (status === 404) {
        await sleep(intervalMs);
        continue;
      }
      throw e;
    }
    if (attr.status === 'available') return attr;
    if (attr.status === 'failed') {
      throw new Error(`Attribute ${key} failed: ${attr.error ?? 'unknown error'}`);
    }
    await sleep(intervalMs);
  }
}

/**
 * Poll an index until it reaches `status: 'available'`. Throws on `failed`.
 */
async function waitForIndex(databases, { databaseId, collectionId, key }, intervalMs = 500) {
  for (;;) {
    let idx;
    try {
      idx = await databases.getIndex({ databaseId, collectionId, key });
    } catch (e) {
      const status = e?.response?.status ?? e?.code;
      if (status === 404) {
        await sleep(intervalMs);
        continue;
      }
      throw e;
    }
    if (idx.status === 'available') return idx;
    if (idx.status === 'failed') {
      throw new Error(`Index ${key} failed: ${idx.error ?? 'unknown error'}`);
    }
    await sleep(intervalMs);
  }
}

/**
 * Poll a table column until it reaches `status: 'available'`. Throws on
 * `failed` or `stuck`.
 */
async function waitForColumn(tablesDB, { databaseId, tableId, key }, intervalMs = 250) {
  for (;;) {
    let column;
    try {
      column = await tablesDB.getColumn({ databaseId, tableId, key });
    } catch (e) {
      const status = e?.response?.status ?? e?.code;
      if (status === 404) {
        await sleep(intervalMs);
        continue;
      }
      throw e;
    }
    if (column.status === 'available') return column;
    if (column.status === 'failed' || column.status === 'stuck') {
      throw new Error(`Column ${key} failed: ${column.error ?? 'unknown error'}`);
    }
    await sleep(intervalMs);
  }
}

/**
 * Poll a table index until it reaches `status: 'available'`. Throws on
 * `failed` or `stuck`.
 */
async function waitForTableIndex(tablesDB, { databaseId, tableId, key }, intervalMs = 500) {
  for (;;) {
    let idx;
    try {
      idx = await tablesDB.getIndex({ databaseId, tableId, key });
    } catch (e) {
      const status = e?.response?.status ?? e?.code;
      if (status === 404) {
        await sleep(intervalMs);
        continue;
      }
      throw e;
    }
    if (idx.status === 'available') return idx;
    if (idx.status === 'failed' || idx.status === 'stuck') {
      throw new Error(`Index ${key} failed: ${idx.error ?? 'unknown error'}`);
    }
    await sleep(intervalMs);
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = {
  waitForAttribute,
  waitForIndex,
  waitForColumn,
  waitForTableIndex,
  sleep,
  withRetry,
};
