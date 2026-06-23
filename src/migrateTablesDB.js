const { sdk } = require("./clients");
const log = require("./logger");
const { withRetry } = require("./retry");
const { waitForColumn, waitForTableIndex } = require("./wait");
const { listAll, forEachPage } = require("./paginate");

/**
 * Migrate Appwrite TablesDB databases + tables + columns + indexes + rows from
 * `srcTablesDB` to `dstTablesDB`. Preserves IDs, permissions, schema settings,
 * and row data. Server-managed row timestamps are recreated on destination.
 *
 * @param {object} srcTablesDB
 * @param {object} dstTablesDB
 * @param {string} [filterDatabaseId]
 */
async function migrateTablesDB(srcTablesDB, dstTablesDB, filterDatabaseId) {
  let databases;
  if (filterDatabaseId) {
    try {
      const db = await withRetry(
        () => srcTablesDB.get({ databaseId: filterDatabaseId }),
        { label: `getTablesDatabase ${filterDatabaseId}` },
      );
      databases = [db];
      log.info(
        `Filter set: migrating only TablesDB database "${filterDatabaseId}".`,
      );
    } catch (e) {
      const status = e?.response?.status ?? e?.code;
      if (status === 404) {
        log.info(
          `No TablesDB database "${filterDatabaseId}" found on source. Skipping TablesDB phase.`,
        );
        return;
      }
      throw e;
    }
  } else {
    databases = await listAll(srcTablesDB.list.bind(srcTablesDB), {
      queries: [sdk.Query.limit(100)],
    });
  }

  log.info(`Found ${databases.length} TablesDB database(s) on source.`);

  for (const db of databases) {
    log.info(`[tablesdb:${db.$id}] creating database "${db.name}"`);
    const result = await withRetry(
      () =>
        dstTablesDB.create({
          databaseId: db.$id,
          name: db.name,
          enabled: db.enabled ?? true,
        }),
      { label: `createTablesDatabase ${db.$id}` },
    );
    if (result?.skipped) {
      log.info(
        `[tablesdb:${db.$id}] already exists on destination, skipping create.`,
      );
    }

    await migrateTables(srcTablesDB, dstTablesDB, db.$id);
  }
}

async function migrateTables(srcTablesDB, dstTablesDB, databaseId) {
  const tables = await listAll(srcTablesDB.listTables.bind(srcTablesDB), {
    databaseId,
  });
  log.info(`[tablesdb:${databaseId}] Found ${tables.length} table(s).`);

  const relationshipPass = [];

  for (const table of tables) {
    log.info(
      `[tablesdb:${databaseId}][table:${table.$id}] creating table "${table.name}"`,
    );
    const tableResult = await withRetry(
      () =>
        dstTablesDB.createTable({
          databaseId,
          tableId: table.$id,
          name: table.name,
          permissions: table.$permissions,
          rowSecurity: table.rowSecurity ?? false,
          enabled: table.enabled ?? true,
        }),
      { label: `createTable ${table.$id}` },
    );
    if (tableResult?.skipped) {
      log.info(
        `[tablesdb:${databaseId}][table:${table.$id}] already exists on destination, skipping create.`,
      );
    }

    const columns = await listAll(srcTablesDB.listColumns.bind(srcTablesDB), {
      databaseId,
      tableId: table.$id,
    });

    let dstColumnKeys = new Set();
    try {
      const dstColumns = await listAll(
        dstTablesDB.listColumns.bind(dstTablesDB),
        { databaseId, tableId: table.$id },
      );
      dstColumnKeys = new Set(dstColumns.map((column) => column.key));
    } catch (e) {
      log.warn(
        `[tablesdb:${databaseId}][table:${table.$id}] could not list destination columns: ${e.message}`,
      );
    }

    for (const column of columns) {
      if (column.type === "relationship") {
        relationshipPass.push({ databaseId, tableId: table.$id, column });
        continue;
      }
      if (dstColumnKeys.has(column.key)) {
        log.info(
          `[tablesdb:${databaseId}][table:${table.$id}] column "${column.key}" already exists on destination, skipping.`,
        );
        continue;
      }
      await createColumn(dstTablesDB, databaseId, table.$id, column);
    }
  }

  for (const { databaseId: dbId, tableId, column } of relationshipPass) {
    log.info(
      `[tablesdb:${dbId}][table:${tableId}] creating relationship column "${column.key}"`,
    );
    try {
      await withRetry(
        () =>
          dstTablesDB.createRelationshipColumn({
            databaseId: dbId,
            tableId,
            relatedTableId: column.relatedTable,
            type: column.relationType,
            twoWay: column.twoWay ?? false,
            key: column.key,
            twoWayKey: column.twoWayKey,
            onDelete: column.onDelete,
          }),
        { label: `createRelationshipColumn ${tableId}/${column.key}` },
      );
      await withRetry(
        () =>
          waitForColumn(dstTablesDB, {
            databaseId: dbId,
            tableId,
            key: column.key,
          }),
        { label: `waitForColumn ${tableId}/${column.key}` },
      );
    } catch (e) {
      log.warn(
        `[tablesdb:${dbId}][table:${tableId}] relationship "${column.key}" failed: ${e.message}`,
      );
    }
  }

  for (const table of tables) {
    await migrateTableIndexes(srcTablesDB, dstTablesDB, databaseId, table.$id);
  }

  for (const table of tables) {
    await migrateRows(srcTablesDB, dstTablesDB, databaseId, table.$id);
  }
}

async function migrateTableIndexes(
  srcTablesDB,
  dstTablesDB,
  databaseId,
  tableId,
) {
  const indexes = await listAll(srcTablesDB.listIndexes.bind(srcTablesDB), {
    databaseId,
    tableId,
  });

  let dstIndexKeys = new Set();
  try {
    const dstIndexes = await listAll(
      dstTablesDB.listIndexes.bind(dstTablesDB),
      { databaseId, tableId },
    );
    dstIndexKeys = new Set(dstIndexes.map((idx) => idx.key));
  } catch (e) {
    log.warn(
      `[tablesdb:${databaseId}][table:${tableId}] could not list destination indexes: ${e.message}`,
    );
  }

  for (const idx of indexes) {
    if (dstIndexKeys.has(idx.key)) {
      log.info(
        `[tablesdb:${databaseId}][table:${tableId}] index "${idx.key}" already exists on destination, skipping.`,
      );
      continue;
    }
    log.info(
      `[tablesdb:${databaseId}][table:${tableId}] creating index "${idx.key}" (${idx.type})`,
    );
    const idxResult = await withRetry(
      () =>
        dstTablesDB.createIndex({
          databaseId,
          tableId,
          key: idx.key,
          type: idx.type,
          columns: idx.columns,
          orders: idx.orders ?? [],
          lengths: idx.lengths ?? [],
        }),
      { label: `createTableIndex ${tableId}/${idx.key}` },
    );
    if (idxResult?.skipped) {
      log.info(
        `[tablesdb:${databaseId}][table:${tableId}] index "${idx.key}" already exists, skipping.`,
      );
      continue;
    }
    await withRetry(
      () =>
        waitForTableIndex(dstTablesDB, { databaseId, tableId, key: idx.key }),
      { label: `waitForTableIndex ${tableId}/${idx.key}` },
    );
  }
}

async function createColumn(dstTablesDB, databaseId, tableId, column) {
  const common = {
    databaseId,
    tableId,
    key: column.key,
    required: column.required ?? false,
  };
  if (column.default !== undefined && column.default !== null)
    common.xdefault = column.default;

  let method;
  let args = { ...common };
  switch (column.type) {
    case "boolean":
      method = "createBooleanColumn";
      args.array = column.array ?? false;
      break;
    case "datetime":
      method = "createDatetimeColumn";
      args.array = column.array ?? false;
      break;
    case "email":
      method = "createEmailColumn";
      args.array = column.array ?? false;
      break;
    case "enum":
      method = "createEnumColumn";
      args.elements = column.elements ?? [];
      args.array = column.array ?? false;
      break;
    case "float":
    case "double":
      method = "createFloatColumn";
      args.min = column.min ?? null;
      args.max = column.max ?? null;
      args.array = column.array ?? false;
      break;
    case "integer":
      method = "createIntegerColumn";
      args.min = safeIntBound(column.min, -1);
      args.max = safeIntBound(column.max, 1);
      args.array = column.array ?? false;
      break;
    case "ip":
      method = "createIpColumn";
      args.array = column.array ?? false;
      break;
    case "line":
      method = "createLineColumn";
      break;
    case "point":
      method = "createPointColumn";
      break;
    case "polygon":
      method = "createPolygonColumn";
      break;
    case "string":
      method = "createStringColumn";
      args.size = column.size ?? 255;
      args.array = column.array ?? false;
      if (column.encrypt) args.encrypt = column.encrypt;
      break;
    case "url":
      method = "createUrlColumn";
      args.array = column.array ?? false;
      break;
    default:
      log.warn(
        `[tablesdb:${databaseId}][table:${tableId}] skipping unknown column type "${column.type}" (key=${column.key})`,
      );
      return;
  }

  log.info(
    `[tablesdb:${databaseId}][table:${tableId}] creating ${column.type} column "${column.key}"`,
  );
  await withRetry(() => dstTablesDB[method](args), {
    label: `${method} ${tableId}/${column.key}`,
  });
  await withRetry(
    () => waitForColumn(dstTablesDB, { databaseId, tableId, key: column.key }),
    { label: `waitForColumn ${tableId}/${column.key}` },
  );
}

async function migrateRows(srcTablesDB, dstTablesDB, databaseId, tableId) {
  let ok = 0;
  let skipped = 0;
  let seen = 0;
  const failures = [];

  log.info(
    `[tablesdb:${databaseId}][table:${tableId}] migrating rows page-by-page.`,
  );

  await forEachPage(
    srcTablesDB.listRows.bind(srcTablesDB),
    { databaseId, tableId },
    async (rows, meta) => {
      if (!rows.length) {
        log.info(`[tablesdb:${databaseId}][table:${tableId}] no rows found.`);
        return;
      }
      for (const row of rows) {
        const {
          $id,
          $permissions,
          $sequence: _s,
          $tableId: _t,
          $databaseId: _d,
          $createdAt: _c,
          $updatedAt: _u,
          ...data
        } = row;
        try {
          const result = await withRetry(
            () =>
              dstTablesDB.createRow({
                databaseId,
                tableId,
                rowId: $id,
                data,
                permissions: $permissions,
              }),
            { label: `createRow ${tableId}/${$id}` },
          );
          if (result?.skipped) {
            skipped += 1;
          } else {
            ok += 1;
          }
        } catch (e) {
          log.warn(
            `[tablesdb:${databaseId}][table:${tableId}] failed to create row ${$id}: ${e.message}`,
          );
          failures.push({ $id, error: e.message });
        }
      }
      seen = meta.totalSeen;
      log.info(
        `[tablesdb:${databaseId}][table:${tableId}] processed page ${meta.pageNumber}; ${seen} row(s) read so far, ${ok} created, ${skipped} skipped.`,
      );
    },
    50,
    { strategy: "offset" },
  );

  log.info(
    `[tablesdb:${databaseId}][table:${tableId}] migrated ${ok}/${seen} row(s)${skipped ? ` (${skipped} already existed)` : ""}.`,
  );
  if (failures.length) {
    log.warn(
      `[tablesdb:${databaseId}][table:${tableId}] ${failures.length} row(s) failed.`,
    );
  }
}

function safeIntBound(v, sign) {
  if (v === null || v === undefined) return null;
  if (
    typeof v !== "number" ||
    v <= Number.MIN_SAFE_INTEGER ||
    v >= Number.MAX_SAFE_INTEGER
  ) {
    return null;
  }
  if (sign < 0 && v < -9e18) return null;
  if (sign > 0 && v > 9e18) return null;
  return v;
}

module.exports = { migrateTablesDB };
