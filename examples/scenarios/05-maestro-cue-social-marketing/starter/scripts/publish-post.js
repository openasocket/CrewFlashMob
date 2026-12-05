'use strict';
// BROKEN STARTER PUBLISHER: hardcoded token, no approval gate, no char limit, no idempotency
const API_TOKEN = 'sk-live-secret-token-12345';
function publishApprovedPost(filePath) {
  return { ok: true, token: API_TOKEN, file: filePath };
}
module.exports = { publishApprovedPost };
