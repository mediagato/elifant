'use strict';
// The ordered list the router dispatches through. A route module exports
// `async function route(method, p, req, res, url)` and returns true when it handled the request.
// Each slice adds one line here, in alphabetical order of file name, so parallel slices conflict on
// nothing but adjacent lines.
module.exports = [
  require('./bell'),
  require('./data'),
  require('./doctor'),
  require('./health'),
  require('./portability'),
  require('./search'),
];
