'use strict';
// "@mediagato/elifantd/http": what a shell's own routes answer and read with. A shell that writes its own readJsonBody
// can lose the content-type gate (gates.js), so it takes this one.
const { ok, bad, notFound, send } = require('./respond');
const { corsHeaders, readJsonBody, readBinaryBody } = require('./gates');

module.exports = { ok, bad, notFound, send, readJsonBody, readBinaryBody, corsHeaders };
