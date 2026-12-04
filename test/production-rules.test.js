'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MAX_IDEAL_RUNTIME_FACTOR, isWithinIdealRuntimeTolerance } = require('../lib/production-rules');

test('ideal-runtime validation retains the standalone prototype 10 percent tolerance without clamping OEE', () => {
  assert.equal(MAX_IDEAL_RUNTIME_FACTOR, 1.10);
  assert.equal(isWithinIdealRuntimeTolerance(600, 10, 100), true, 'exactly 100 percent is accepted');
  assert.equal(isWithinIdealRuntimeTolerance(660, 10, 100), true, 'the inclusive 110 percent boundary is accepted');
  assert.equal(isWithinIdealRuntimeTolerance(661, 10, 100), false, 'anything above the tolerance is rejected');
  assert.equal(isWithinIdealRuntimeTolerance(1, 10, 0), false, 'zero net runtime cannot accept production');
  assert.equal(isWithinIdealRuntimeTolerance(-1, 10, 100), false, 'invalid quantities do not pass the helper');
});
