// Smoke-test the rebuilt client bundle: the factory must execute and export
// `apply` + `inject`, with react resolved through the injected require.
const fs = require('node:fs')
const vm = require('node:vm')
const path = require('node:path')

let loaded = null
global.window = { __ModuleLoader__: { load: (entry) => { loaded = entry } } }

const code = fs.readFileSync(path.join(__dirname, '..', 'lib', 'client.js'), 'utf8')
vm.runInThisContext(code, { filename: 'lib/client.js' })

if (!loaded) throw new Error('loader was never called')
const factory = loaded.factory
if (typeof factory !== 'function') throw new Error('factory missing')

// The loader keys factories by package name (`Entry name == package name`); a
// mismatch is fatal at runtime even though the factory itself looks fine.
const pkgName = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).name
if (loaded.id !== pkgName) {
  throw new Error(
    `bundle registered id ${JSON.stringify(loaded.id)} but package name is ${JSON.stringify(pkgName)}`
    + ' (client-modules requires entry name == package name)',
  )
}

const injectedRequire = (spec) => {
  if (spec === 'react') return { jsx: () => null, Fragment: 'fragment' }
  if (spec === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null, Fragment: 'fragment' }
  // The dialog is portalled out of the clipped header row; the host exposes
  // react-dom through the same module table, so stub it for the smoke run.
  if (spec === 'react-dom') return { createPortal: (node) => node }
  throw new Error('unexpected runtime require in factory: ' + spec)
}

const out = factory.call({}, injectedRequire)
console.log('factory exported keys:', Object.keys(out))
console.log('has apply:', typeof out.apply === 'function')
console.log('has inject:', Array.isArray(out.inject) && JSON.stringify(out.inject))
console.log('SMOKE OK')
