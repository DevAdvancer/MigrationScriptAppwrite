const log = require('./logger');
const {
  env,
  srcDatabases,
  dstDatabases,
  srcTablesDB,
  dstTablesDB,
  srcStorage,
  dstStorage,
} = require('./config');
const { migrateDatabases } = require('./migrateDatabases');
const { migrateTablesDB } = require('./migrateTablesDB');
const { migrateStorage } = require('./migrateStorage');

const filterDatabaseId = env.SRC_APPWRITE_DATABASE_ID?.trim() || undefined;
const filterBucketIds = (env.SRC_APPWRITE_BUCKET_IDS?.trim() || env.DST_BUCKET_IDS?.trim())
  ? (env.SRC_APPWRITE_BUCKET_IDS || env.DST_BUCKET_IDS)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  : undefined;

(async () => {
  log.info('Starting Appwrite project-to-project migration.');
  if (filterDatabaseId) {
    log.info(`Filter: only database "${filterDatabaseId}" will be migrated.`);
  }
  if (filterBucketIds?.length) {
    log.info(`Filter: only bucket(s) ${filterBucketIds.join(', ')} will be migrated.`);
  }
  log.info('Phase 1/3: databases, collections, attributes, indexes, documents.');
  await migrateDatabases(srcDatabases, dstDatabases, filterDatabaseId);

  log.info('Phase 2/3: TablesDB databases, tables, columns, indexes, rows.');
  await migrateTablesDB(srcTablesDB, dstTablesDB, filterDatabaseId);

  log.info('Phase 3/3: storage buckets and files.');
  await migrateStorage(srcStorage, dstStorage, filterBucketIds);

  log.info('Migration complete.');
  process.exit(0);
})().catch((err) => {
  log.error('Migration failed:', err?.message ?? err);
  if (err?.stack) log.error(err.stack);
  process.exit(1);
});
