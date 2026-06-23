const { sdk } = require("./clients");
const log = require("./logger");
const { withRetry } = require("./retry");
const { waitForAttribute, waitForIndex } = require("./wait");
const { listAll, forEachPage } = require("./paginate");

/**
 * Migrate databases + collections + attributes + indexes + documents from
 * `srcDatabases` to `dstDatabases`. Preserves $id, $permissions, and schema
 * settings. $createdAt / $updatedAt are server-managed on the destination.
 *
 * @param {object} srcDatabases
 * @param {object} dstDatabases
 * @param {string} [filterDatabaseId] When set, migrate only this database
 *   (looked up by $id). When unset, migrate every database on the source.
 */
async function migrateDatabases(srcDatabases, dstDatabases, filterDatabaseId) {
  let databases;
  if (filterDatabaseId) {
    try {
      const db = await withRetry(
        () => srcDatabases.get({ databaseId: filterDatabaseId }),
        { label: `getDatabase ${filterDatabaseId}` },
      );
      databases = [db];
      log.info(`Filter set: migrating only database "${filterDatabaseId}".`);
    } catch (e) {
      const status = e?.response?.status ?? e?.code;
      if (status === 404) {
        log.info(
          `No classic database "${filterDatabaseId}" found on source. Skipping classic database phase.`,
        );
        return;
      }
      throw e;
    }
  } else {
    databases = await listAll(srcDatabases.list.bind(srcDatabases), {
      queries: [sdk.Query.limit(100)],
    });
  }
  log.info(`Found ${databases.length} database(s) on source.`);

  for (const db of databases) {
    log.info(`[db:${db.$id}] creating database "${db.name}"`);
    const result = await withRetry(
      () =>
        dstDatabases.create({
          databaseId: db.$id,
          name: db.name,
          enabled: db.enabled ?? true,
        }),
      { label: `createDatabase ${db.$id}` },
    );
    if (result?.skipped) {
      log.info(
        `[db:${db.$id}] already exists on destination, skipping create.`,
      );
    }

    await migrateCollection(srcDatabases, dstDatabases, db.$id);
  }
}

async function migrateCollection(srcDatabases, dstDatabases, databaseId) {
  const collections = await listAll(
    srcDatabases.listCollections.bind(srcDatabases),
    { databaseId },
  );
  log.info(`[db:${databaseId}] Found ${collections.length} collection(s).`);

  // First pass: create every collection and its non-relationship schema.
  // Track which collections have relationship attributes so we can create
  // those in a second pass (relationships need both ends to exist).
  const relationshipPass = [];

  for (const col of collections) {
    log.info(
      `[db:${databaseId}][col:${col.$id}] creating collection "${col.name}"`,
    );
    const colResult = await withRetry(
      () =>
        dstDatabases.createCollection({
          databaseId,
          collectionId: col.$id,
          name: col.name,
          permissions: col.$permissions,
          documentSecurity: col.documentSecurity ?? false,
          enabled: col.enabled ?? true,
        }),
      { label: `createCollection ${col.$id}` },
    );
    if (colResult?.skipped) {
      log.info(
        `[db:${databaseId}][col:${col.$id}] already exists on destination, skipping create.`,
      );
    }

    const attributes = await listAll(
      srcDatabases.listAttributes.bind(srcDatabases),
      { databaseId, collectionId: col.$id },
    );

    // Read destination attributes once so we can skip ones that already exist.
    // This avoids re-creating attributes that were left in 'failed' or
    // duplicated by earlier partial runs, and avoids the "maximum number of
    // attributes" error when a collection is over its attribute-unit cap.
    let dstAttributeKeys = new Set();
    try {
      const dstAttrs = await listAll(
        dstDatabases.listAttributes.bind(dstDatabases),
        { databaseId, collectionId: col.$id },
      );
      dstAttributeKeys = new Set(dstAttrs.map((a) => a.key));
    } catch (e) {
      // If the destination collection doesn't exist yet (first run), this
      // will 404 — treat as empty so we still try to create everything.
      log.warn(
        `[db:${databaseId}][col:${col.$id}] could not list destination attributes: ${e.message}`,
      );
    }

    for (const attr of attributes) {
      if (attr.type === "relationship") {
        relationshipPass.push({ databaseId, collectionId: col.$id, attr });
        continue;
      }
      if (dstAttributeKeys.has(attr.key)) {
        log.info(
          `[db:${databaseId}][col:${col.$id}] attribute "${attr.key}" already exists on destination, skipping.`,
        );
        continue;
      }
      await createAttribute(dstDatabases, databaseId, col.$id, attr);
    }

    const indexes = await listAll(srcDatabases.listIndexes.bind(srcDatabases), {
      databaseId,
      collectionId: col.$id,
    });

    // Same pre-check for indexes.
    let dstIndexKeys = new Set();
    try {
      const dstIdx = await listAll(
        dstDatabases.listIndexes.bind(dstDatabases),
        { databaseId, collectionId: col.$id },
      );
      dstIndexKeys = new Set(dstIdx.map((i) => i.key));
    } catch (e) {
      log.warn(
        `[db:${databaseId}][col:${col.$id}] could not list destination indexes: ${e.message}`,
      );
    }

    for (const idx of indexes) {
      if (dstIndexKeys.has(idx.key)) {
        log.info(
          `[db:${databaseId}][col:${col.$id}] index "${idx.key}" already exists on destination, skipping.`,
        );
        continue;
      }
      log.info(
        `[db:${databaseId}][col:${col.$id}] creating index "${idx.key}" (${idx.type})`,
      );
      const idxResult = await withRetry(
        () =>
          dstDatabases.createIndex({
            databaseId,
            collectionId: col.$id,
            key: idx.key,
            type: idx.type,
            attributes: idx.attributes,
            orders: idx.orders ?? [],
          }),
        { label: `createIndex ${col.$id}/${idx.key}` },
      );
      if (idxResult?.skipped) {
        log.info(
          `[db:${databaseId}][col:${col.$id}] index "${idx.key}" already exists, skipping.`,
        );
        continue;
      }
      await withRetry(
        () =>
          waitForIndex(dstDatabases, {
            databaseId,
            collectionId: col.$id,
            key: idx.key,
          }),
        { label: `waitForIndex ${col.$id}/${idx.key}` },
      );
    }
  }

  // Second pass: recreate relationship attributes now that every collection
  // exists. (createRelationshipAttribute returns 202 and the relationship only
  // becomes usable once the related side is available — the wait-for step
  // below uses getAttribute, which exposes the same status field.)
  for (const { databaseId, collectionId, attr } of relationshipPass) {
    log.info(
      `[db:${databaseId}][col:${collectionId}] creating relationship attribute "${attr.key}"`,
    );
    try {
      await withRetry(
        () =>
          dstDatabases.createRelationshipAttribute({
            databaseId,
            collectionId,
            key: attr.key,
            relatedCollectionId: attr.relatedCollection,
            type: attr.relationType,
            twoWay: attr.twoWay ?? false,
            twoWayKey: attr.twoWayKey,
            onDelete: attr.onDelete,
          }),
        { label: `createRelationshipAttribute ${collectionId}/${attr.key}` },
      );
      await withRetry(
        () =>
          waitForAttribute(dstDatabases, {
            databaseId,
            collectionId,
            key: attr.key,
          }),
        { label: `waitForRelationship ${collectionId}/${attr.key}` },
      );
    } catch (e) {
      log.warn(
        `[db:${databaseId}][col:${collectionId}] relationship "${attr.key}" failed: ${e.message}`,
      );
    }
  }

  // Third pass: insert documents. Done after all schema is in place so the
  // 503 operation_in_progress window is fully closed.
  for (const col of collections) {
    await migrateDocuments(srcDatabases, dstDatabases, databaseId, col.$id);
  }
}

async function createAttribute(dstDatabases, databaseId, collectionId, attr) {
  const common = {
    databaseId,
    collectionId,
    key: attr.key,
    required: attr.required ?? false,
    array: attr.array ?? false,
  };
  // `xdefault` is the SDK's rename of the wire-level `default` field.
  if (attr.default !== undefined && attr.default !== null)
    common.xdefault = attr.default;

  let method;
  let args = { ...common };
  switch (attr.type) {
    case "string":
      method = "createStringAttribute";
      // Some source attributes come back with size=null/undefined (Appwrite
      // defaults to 256 when size is unset on create). Fall back to 256 so
      // the destination has a usable bound.
      args.size = attr.size ?? 256;
      if (attr.encrypt) args.encrypt = attr.encrypt;
      break;
    case "longtext":
      // Appwrite's "longtext" is a string with a much larger size cap.
      // The destination SDK exposes it via createStringAttribute; we send a
      // size that's safely under the documented int32 ceiling. 65535 fits
      // the 64KB string cap that longtext uses in Appwrite Cloud.
      method = "createStringAttribute";
      args.size = Math.min(attr.size ?? 65535, 65535);
      break;
    case "integer":
      method = "createIntegerAttribute";
      // The Appwire REST API returns the int64 sentinel values
      // -9223372036854775808 / 9223372036854775807 (Int64 min/max) as
      // raw JSON numbers, which lose precision in JS. Send only values
      // that round-trip safely through Number; otherwise omit so the
      // destination treats them as "no constraint".
      args.min = safeIntBound(attr.min, -1);
      args.max = safeIntBound(attr.max, 1);
      break;
    case "double":
    case "float":
      method = "createFloatAttribute";
      args.min = attr.min ?? null;
      args.max = attr.max ?? null;
      break;
    case "boolean":
      method = "createBooleanAttribute";
      break;
    case "datetime":
      method = "createDatetimeAttribute";
      break;
    case "email":
      method = "createEmailAttribute";
      break;
    case "url":
      method = "createUrlAttribute";
      break;
    case "ip":
      method = "createIpAttribute";
      break;
    case "enum":
      method = "createEnumAttribute";
      args.elements = attr.elements;
      break;
    default:
      log.warn(
        `[db:${databaseId}][col:${collectionId}] skipping unknown attribute type "${attr.type}" (key=${attr.key})`,
      );
      return;
  }

  log.info(
    `[db:${databaseId}][col:${collectionId}] creating ${attr.type} attribute "${attr.key}"`,
  );
  await withRetry(() => dstDatabases[method](args), {
    label: `${method} ${collectionId}/${attr.key}`,
  });
  await withRetry(
    () =>
      waitForAttribute(dstDatabases, {
        databaseId,
        collectionId,
        key: attr.key,
      }),
    { label: `waitForAttribute ${collectionId}/${attr.key}` },
  );
}

async function migrateDocuments(
  srcDatabases,
  dstDatabases,
  databaseId,
  collectionId,
) {
  let ok = 0;
  let skipped = 0;
  let seen = 0;
  const failures = [];

  log.info(
    `[db:${databaseId}][col:${collectionId}] migrating documents page-by-page.`,
  );

  await forEachPage(
    srcDatabases.listDocuments.bind(srcDatabases),
    { databaseId, collectionId },
    async (documents, meta) => {
      if (!documents.length) {
        log.info(`[db:${databaseId}][col:${collectionId}] no documents found.`);
        return;
      }
      for (const doc of documents) {
        // $createdAt / $updatedAt are server-managed on createDocument; strip them.
        const {
          $id,
          $permissions,
          $createdAt: _c,
          $updatedAt: _u,
          ...data
        } = doc;
        try {
          const result = await withRetry(
            () =>
              dstDatabases.createDocument({
                databaseId,
                collectionId,
                documentId: $id,
                data,
                permissions: $permissions,
              }),
            { label: `createDocument ${collectionId}/${$id}` },
          );
          if (result?.skipped) {
            skipped += 1;
          } else {
            ok += 1;
          }
        } catch (e) {
          log.warn(
            `[db:${databaseId}][col:${collectionId}] failed to create document ${$id}: ${e.message}`,
          );
          failures.push({ $id, error: e.message });
        }
      }
      seen = meta.totalSeen;
      log.info(
        `[db:${databaseId}][col:${collectionId}] processed page ${meta.pageNumber}; ${seen} document(s) read so far, ${ok} created, ${skipped} skipped.`,
      );
    },
    50,
    { strategy: "offset" },
  );

  log.info(
    `[db:${databaseId}][col:${collectionId}] migrated ${ok}/${seen} document(s)${skipped ? ` (${skipped} already existed)` : ""}.`,
  );
  if (failures.length) {
    log.warn(
      `[db:${databaseId}][col:${collectionId}] ${failures.length} document(s) failed.`,
    );
  }
}

module.exports = { migrateDatabases };

/**
 * Clamp an int64 attribute bound to the JS-safe range. Appwrite's REST API
 * returns Int64 min/max sentinels as raw JSON numbers; once they pass through
 * `JSON.parse` they are out of `Number.MIN_SAFE_INTEGER .. MAX_SAFE_INTEGER`
 * and the server rejects them on the next write. We return `null` for those
 * sentinel values (meaning "no constraint") and pass through any bound that
 * fits in a JS number. `sign` (-1 or 1) selects which sentinel to recognise.
 */
function safeIntBound(v, sign) {
  if (v === null || v === undefined) return null;
  const sentinel =
    sign < 0 ? Number.MIN_SAFE_INTEGER - 1 : Number.MAX_SAFE_INTEGER + 1;
  if (
    typeof v !== "number" ||
    v <= Number.MIN_SAFE_INTEGER ||
    v >= Number.MAX_SAFE_INTEGER
  ) {
    return null;
  }
  // Some SDK versions return the sentinel as a slightly imprecise Number
  // (e.g. -9.223372036854776e18). Treat anything within 1e12 of the sentinel
  // as "no constraint" rather than a literal bound.
  if (sign < 0 && v < -9e18) return null;
  if (sign > 0 && v > 9e18) return null;
  return v;
}
