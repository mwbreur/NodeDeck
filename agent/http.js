'use strict';

/**
 * Write a JSON response with the requested HTTP status.
 * Keeping this tiny helper separate makes the status contract testable.
 */
function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

module.exports = { sendJson };
