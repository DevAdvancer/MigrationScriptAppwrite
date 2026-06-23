const { sdk } = require("./clients");
const { InputFile } = require("node-appwrite/file");
const log = require("./logger");
const { withRetry } = require("./retry");
const { listAll, forEachPage } = require("./paginate");

/**
 * Migrate storage buckets + files from `srcStorage` to `dstStorage`. Preserves
 * $id, $permissions, file name, mime type, and every bucket setting. $createdAt
 * / $updatedAt on files are server-managed on the destination.
 *
 * @param {object} srcStorage
 * @param {object} dstStorage
 * @param {string[]} [filterBucketIds] When set, migrate only these buckets
 *   (by $id). When unset, migrate every bucket on the source. Buckets in the
 *   filter that don't exist on the source are logged and skipped.
 */
async function migrateStorage(srcStorage, dstStorage, filterBucketIds) {
  let buckets;
  if (filterBucketIds?.length) {
    buckets = [];
    for (const id of filterBucketIds) {
      try {
        const b = await withRetry(
          () => srcStorage.getBucket({ bucketId: id }),
          { label: `getBucket ${id}` },
        );
        buckets.push(b);
      } catch (e) {
        log.warn(
          `Filter bucket "${id}" not found on source, skipping: ${e.message}`,
        );
      }
    }
    log.info(
      `Filter set: migrating ${buckets.length} of ${filterBucketIds.length} requested bucket(s).`,
    );
  } else {
    buckets = await listAll(srcStorage.listBuckets.bind(srcStorage), {
      queries: [sdk.Query.limit(100)],
    });
  }
  log.info(`Found ${buckets.length} bucket(s) on source.`);

  for (const bucket of buckets) {
    log.info(`[bucket:${bucket.$id}] creating bucket "${bucket.name}"`);
    const result = await withRetry(
      () =>
        dstStorage.createBucket({
          bucketId: bucket.$id,
          name: bucket.name,
          permissions: bucket.$permissions,
          fileSecurity: bucket.fileSecurity ?? false,
          enabled: bucket.enabled ?? true,
          maximumFileSize: bucket.maximumFileSize,
          allowedFileExtensions: bucket.allowedFileExtensions ?? [],
          compression: bucket.compression ?? "none",
          encryption: bucket.encryption ?? false,
          antivirus: bucket.antivirus ?? false,
          transformations: bucket.transformations ?? false,
        }),
      { label: `createBucket ${bucket.$id}` },
    );
    if (result?.skipped) {
      log.info(
        `[bucket:${bucket.$id}] already exists on destination, skipping create.`,
      );
    }

    await migrateFiles(srcStorage, dstStorage, bucket.$id);
  }
}

async function migrateFiles(srcStorage, dstStorage, bucketId) {
  let ok = 0;
  let skipped = 0;
  let seen = 0;
  const failures = [];

  log.info(`[bucket:${bucketId}] migrating files page-by-page.`);

  await forEachPage(
    srcStorage.listFiles.bind(srcStorage),
    { bucketId },
    async (files, meta) => {
      if (!files.length) {
        log.info(`[bucket:${bucketId}] no files found.`);
        return;
      }
      for (const file of files) {
        let nodeBuf;
        try {
          const arrayBuffer = await withRetry(
            () => srcStorage.getFileDownload({ bucketId, fileId: file.$id }),
            { label: `getFileDownload ${bucketId}/${file.$id}` },
          );
          nodeBuf = Buffer.from(new Uint8Array(arrayBuffer));
        } catch (e) {
          log.warn(
            `[bucket:${bucketId}] failed to download file ${file.$id} ("${file.name}"): ${e.message}`,
          );
          failures.push({ $id: file.$id, name: file.name, error: e.message });
          continue;
        }

        try {
          const result = await withRetry(
            () =>
              dstStorage.createFile({
                bucketId,
                fileId: file.$id,
                file: InputFile.fromBuffer(
                  nodeBuf,
                  file.name,
                  file.mimeType || "application/octet-stream",
                ),
                permissions: file.$permissions,
              }),
            { label: `createFile ${bucketId}/${file.$id}` },
          );
          if (result?.skipped) {
            skipped += 1;
          } else {
            ok += 1;
          }
        } catch (e) {
          log.warn(
            `[bucket:${bucketId}] failed to migrate file ${file.$id} ("${file.name}"): ${e.message}`,
          );
          failures.push({ $id: file.$id, name: file.name, error: e.message });
        }
      }
      seen = meta.totalSeen;
      log.info(
        `[bucket:${bucketId}] processed page ${meta.pageNumber}; ${seen} file(s) read so far, ${ok} created, ${skipped} skipped.`,
      );
    },
  );

  log.info(
    `[bucket:${bucketId}] migrated ${ok}/${seen} file(s)${skipped ? ` (${skipped} already existed)` : ""}.`,
  );
  if (failures.length) {
    log.warn(`[bucket:${bucketId}] ${failures.length} file(s) failed.`);
  }
}

module.exports = { migrateStorage };
