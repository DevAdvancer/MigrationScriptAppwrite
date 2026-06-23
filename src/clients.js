const sdk = require('node-appwrite');

/**
 * Build a configured Appwrite Server SDK Client.
 * @param {string} endpoint  e.g. "https://us-east.cloud.appwrite.io/v1"
 * @param {string} projectId Cloud project ID
 * @param {string} apiKey    Server API key
 */
function makeClient(endpoint, projectId, apiKey) {
  return new sdk.Client()
    .setEndpoint(endpoint)
    .setProject(projectId)
    .setKey(apiKey);
}

module.exports = { sdk, makeClient };
