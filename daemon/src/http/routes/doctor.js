'use strict';
// The Doctor page (doctor.js). Like every route it sits behind the gates; with the owner key on a browser cannot send the
// proof, so it answers 401 there.
const config = require('../../config');
const doctorHtml = require('../../doctor');

async function route(method, p, req, res) {
  if (method !== 'GET') return false;
  if (p === '/') {
    res.writeHead(302, { location: '/doctor', 'cache-control': 'no-store' });
    res.end();
    return true;
  }
  if (p === '/doctor') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(doctorHtml({ name: config.resolveDisplayName() }));
    return true;
  }
  return false;
}

const routes = [
  { method: 'GET', path: '/' },
  { method: 'GET', path: '/doctor' },
];

module.exports = { route, routes };
