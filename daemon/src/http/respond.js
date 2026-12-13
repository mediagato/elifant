'use strict';
const { corsHeaders } = require('./gates');

function send(res, status, body) {
  const text = body == null ? '' : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    ...corsHeaders(res),
    'cache-control': 'no-store',
  });
  res.end(text);
}

function ok(res, body) { send(res, 200, body); }
function bad(res, msg, code = 400) { send(res, code, { error: msg }); }
function notFound(res, msg = 'not found') { send(res, 404, { error: msg }); }

module.exports = { corsHeaders, send, ok, bad, notFound };
