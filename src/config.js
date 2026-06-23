require('dotenv').config();
const { makeClient, sdk } = require('./clients');

const REQUIRED = [
  'SRC_APPWRITE_ENDPOINT',
  'SRC_APPWRITE_PROJECT_ID',
  'SRC_APPWRITE_API_KEY',
  'DST_APPWRITE_ENDPOINT',
  'DST_APPWRITE_PROJECT_ID',
  'DST_APPWRITE_API_KEY',
];

function loadEnv() {
  const missing = REQUIRED.filter((k) => !process.env[k] || !process.env[k].trim());
  if (missing.length) {
    throw new Error(
      `Missing required env vars: ${missing.join(', ')}. ` +
        `Copy .env.example to .env and fill them in.`
    );
  }
  // Return the full process.env (after dotenv) so optional filters like
  // SRC_APPWRITE_DATABASE_ID / DST_BUCKET_IDS are visible to callers.
  // Required keys are guaranteed non-empty by the check above.
  return Object.fromEntries(
    Object.entries(process.env).filter(([, v]) => v != null && v !== '')
  );
}

const env = loadEnv();

const srcClient = makeClient(env.SRC_APPWRITE_ENDPOINT, env.SRC_APPWRITE_PROJECT_ID, env.SRC_APPWRITE_API_KEY);
const dstClient = makeClient(env.DST_APPWRITE_ENDPOINT, env.DST_APPWRITE_PROJECT_ID, env.DST_APPWRITE_API_KEY);

const srcDatabases = new sdk.Databases(srcClient);
const dstDatabases = new sdk.Databases(dstClient);
const srcTablesDB = new sdk.TablesDB(srcClient);
const dstTablesDB = new sdk.TablesDB(dstClient);
const srcStorage   = new sdk.Storage(srcClient);
const dstStorage   = new sdk.Storage(dstClient);

module.exports = {
  env,
  sdk,
  srcDatabases,
  dstDatabases,
  srcTablesDB,
  dstTablesDB,
  srcStorage,
  dstStorage,
};
