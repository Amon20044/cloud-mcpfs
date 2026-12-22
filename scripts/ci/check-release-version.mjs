#!/usr/bin/env node
// Only the combined npm distribution is public. Workspace versions are internal.
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const tag = process.argv[2] ?? ''
const pkg = JSON.parse(readFileSync('release/npm/package.json', 'utf8'))
assert.match(tag, /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
assert.equal(pkg.name, 'cloud-mcpfs')
assert.equal(tag, 'v' + pkg.version, 'Tag must match the public npm manifest')
assert.ok(!pkg.private)
console.log('Verified', pkg.name, pkg.version)
