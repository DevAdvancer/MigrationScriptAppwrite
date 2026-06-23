# Appwrite Cloud-to-Cloud Migration

One-shot Node.js script that copies **Databases documents**, **TablesDB tables/rows**, and **storage buckets/files** from one Appwrite Cloud project to another while preserving IDs, permissions, and schema settings wherever Appwrite allows it.

## What it copies

- **Databases**: every database, every collection, every attribute (string / integer / float / boolean / datetime / email / url / ip / enum), every index, every document.
- **TablesDB**: every database, every table, every column (boolean / integer / float / email / enum / url / ip / datetime / string / relationship / geo types), every index, every row.
- **Storage**: every bucket with all settings (permissions, file security, compression, encryption, antivirus, max file size, allowed extensions, transformations), every file (bytes + name + mime type).
- **Fidelity preserved**: `$id`, collection permissions, table permissions, document permissions, row permissions, file permissions, index definitions, and schema constraints.
- **Fidelity NOT preserved**:
  - `$createdAt` and `$updatedAt` on documents, rows, and files. Appwrite's Server SDK does not let you override these, so the destination stamps fresh values.
  - Relationship attributes are recreated via `createRelationshipAttribute` (both ends must exist; the script logs a warning when it encounters them and re-runs the relationship pass after all collections are in place).
  - Relationship columns are recreated via `createRelationshipColumn` after all destination tables exist.
  - User accounts, teams, and functions are out of scope.

## Setup

1. Install Node.js 18 or later.
2. `bun install`
3. In the Appwrite Cloud console, create a **Server API key** on each project with these scopes ticked:
   - **Classic Databases**:
     - `databases.read` (source) / `databases.write` (destination)
     - `collections.read` / `collections.write`
     - `attributes.read` / `attributes.write`
     - `indexes.read` / `indexes.write`
     - `documents.read` / `documents.write`
   - **TablesDB**:
     - `tables.read` / `tables.write`
     - `columns.read` / `columns.write`
     - `rows.read` / `rows.write`
   - `buckets.read` (source) / `buckets.write` (destination)
   - `files.read` (source) / `files.write` (destination)
4. Copy `.env.example` to `.env` and fill in the endpoint, project ID, and API key for both projects.
5. The destination's endpoint region is whatever region the project was created in (`us-east.cloud.appwrite.io`, `fra.cloud.appwrite.io`, etc.).

## Run

```bash
bun run start
```

The script runs three phases in order:

1. Classic databases, collections, attributes, indexes, documents
2. TablesDB databases, tables, columns, indexes, rows
3. Storage buckets and files

It logs phase boundaries and any per-resource failures. A non-zero exit code means the migration stopped before completion.

## Notes

- The script is **idempotent** on conflict. If the destination already has a database, collection, bucket, file, attribute, or index with the same `$id`, the script logs "already exists" and moves on. This makes it safe to re-run after a partial failure — resources that were already created are skipped, and the rest of the migration picks up from where it left off.
- The same conflict-skip behaviour applies to TablesDB databases, tables, columns, indexes, and rows.
- The script is **destructive on the destination** only in the sense that it creates resources with the source's IDs. It never overwrites or deletes an existing resource on the destination.
- Per-endpoint rate limits still apply on the Server API key path (e.g. `createDocument` 120/min, `createFile` 60/min). The script retries 429/5xx responses with exponential backoff and honours `Retry-After`.
- For very large buckets, files are streamed by the SDK in chunks; `createFile` is still the right call.
