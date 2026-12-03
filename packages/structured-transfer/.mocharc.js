'use strict';
const path = require('path');
const config = require('@mongodb-js/mocha-config-devtools');

// Specs are ES modules that Node runs with its built-in type stripping, so
// ts-node stays out. They test the compiled output in dist.
module.exports = {
  ...config,
  require: config.require.filter(
    (file) => path.basename(file) !== 'tsnode-register.js',
  ),
  spec: ['test/**/*.spec.mts'],
  extension: ['mts'],
};
