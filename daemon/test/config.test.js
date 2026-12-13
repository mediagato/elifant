'use strict';
// Config is resolved when asked, never at require time.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const config = require('../src/config');

beforeEach(() => config.reset());

test('requiring the module reads no environment: a later change is seen', () => {
  const was = process.env.ELIFANT_PORT;
  try {
    process.env.ELIFANT_PORT = '23456';
    assert.equal(config.resolvePort([]), 23456);
    process.env.ELIFANT_PORT = '23457';
    assert.equal(config.resolvePort([]), 23457);
  } finally { if (was === undefined) delete process.env.ELIFANT_PORT; else process.env.ELIFANT_PORT = was; }
});

test('port order: flag, ELIFANT_PORT, default; the old product names are ignored', () => {
  assert.equal(config.resolvePort(['--port', '1111'], { ELIFANT_PORT: '2222' }), 1111);
  assert.equal(config.resolvePort(['--port=1112'], {}), 1112);
  assert.equal(config.resolvePort([], { ELIFANT_PORT: '2222' }), 2222, 'CONTROL: the engine\'s own name is honoured');
  assert.equal(config.resolvePort([], { MRMAGS_API_PORT: '3333' }), config.DEFAULT_PORT, 'the old product name is ignored');
  assert.equal(config.resolvePort([], { ELIFANT_PORT: '2222', MRMAGS_API_PORT: '3333' }), 2222);
  assert.equal(config.resolvePort([], {}), config.DEFAULT_PORT);
  assert.equal(config.resolvePort(['--port', '0'], {}), 0, '0 is a valid port: the OS picks one');
});

test('data dir order: flag, ELIFANT_DATA_DIR, platform default; the old product name is ignored', () => {
  assert.equal(config.resolveDataDir(['--data-dir', '/a'], { ELIFANT_DATA_DIR: '/b' }), '/a');
  assert.equal(config.resolveDataDir(['--data-dir=/a2'], {}), '/a2');
  assert.equal(config.resolveDataDir([], { ELIFANT_DATA_DIR: '/b' }), '/b', 'CONTROL: the engine\'s own name is honoured');
  const ignored = config.resolveDataDir([], { MRMAGS_DATA_DIR: '/c', XDG_CONFIG_HOME: '/x', APPDATA: '/x' });
  assert.notEqual(ignored, '/c', 'the old product name is ignored');
  assert.equal(path.basename(ignored), config.DATA_DIR_NAME, 'and the platform default is what is used');
  const dflt = config.resolveDataDir([], { XDG_CONFIG_HOME: '/x', APPDATA: '/x' });
  assert.equal(path.basename(dflt), config.DATA_DIR_NAME);
  if (process.platform === 'linux') assert.equal(dflt, path.join('/x', 'Elifant'));
});

test('a value that was given and cannot be used is a ConfigError that names it, never a fallback', () => {
  const bad = [
    [['--port', 'abc'], {}, /--port "abc" is not a port/],
    [['--port', '99999'], {}, /--port "99999" is not a port/],
    [['--port', '-1'], {}, /--port "-1" is not a port/],
    [['--port', '1.5'], {}, /--port "1.5" is not a port/],
    [['--port=abc'], {}, /--port "abc" is not a port/],
    [['--port'], {}, /--port needs a value/],
    [['--port='], {}, /--port needs a value/],
    [['--port', '--data-dir', '/x'], {}, /--port needs a value/],
    [[], { ELIFANT_PORT: 'abc' }, /ELIFANT_PORT "abc" is not a port/],
  ];
  for (const [argv, env, re] of bad) {
    assert.throws(() => config.resolvePort(argv, env), (e) => e instanceof config.ConfigError && re.test(e.message), JSON.stringify([argv, env]));
  }
  // an invalid flag does not hide a valid environment value, and does not fall back to it either
  assert.throws(() => config.resolvePort(['--port', 'abc'], { ELIFANT_PORT: '2222' }), config.ConfigError);
  for (const argv of [['--data-dir'], ['--data-dir='], ['--data-dir', '--port', '5']]) {
    assert.throws(() => config.resolveDataDir(argv, {}), (e) => e instanceof config.ConfigError && /--data-dir needs a value/.test(e.message), JSON.stringify(argv));
  }
});

test('configure() overrides win and merge; undefined is ignored', () => {
  config.configure({ dataDir: '/d', port: 4444, name: 'host', version: '9.9.9' });
  assert.equal(config.resolveDataDir(['--data-dir', '/other'], {}), '/d');
  assert.equal(config.resolvePort([], { ELIFANT_PORT: '1' }), 4444);
  assert.equal(config.resolveName(), 'host');
  assert.equal(config.resolveVersion(), '9.9.9');
  config.configure({ port: undefined });
  assert.equal(config.resolvePort([], {}), 4444, 'undefined did not clear it');
  config.reset();
  assert.equal(config.resolveName(), 'elifantd');
});

test('the constants', () => {
  assert.equal(config.HOST, '127.0.0.1');
  assert.equal(config.DEFAULT_PORT, 11436);
  assert.equal(config.API_HEADER, 'x-elifant');
});
