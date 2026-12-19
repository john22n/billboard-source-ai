const packagesRoot = 'packages'
const packageInternals = `^${packagesRoot}/[^/]+/[^/]+/`
const packageTests = `^${packagesRoot}/([^/]+)/(?:tests/|.*\\.(?:test|spec)\\.[cm]?[jt]sx?$)`

module.exports = {
  forbidden: [
    {
      name: 'entrypoint-boundary-from-app',
      severity: 'error',
      from: { pathNot: `^${packagesRoot}/[^/]+/` },
      to: { path: packageInternals },
    },
    {
      name: 'entrypoint-boundary-across-packages',
      severity: 'error',
      from: { path: `^${packagesRoot}/([^/]+)/`, pathNot: packageTests },
      to: { path: packageInternals, pathNot: `^${packagesRoot}/$1/` },
    },
    {
      name: 'tests-through-entrypoints',
      severity: 'error',
      from: { path: packageTests },
      to: {
        path: [packageInternals, packageTests],
        pathNot: `^${packagesRoot}/$1/tests/`,
      },
    },
    {
      name: 'tests-folder-is-private',
      severity: 'error',
      from: { pathNot: packageTests },
      to: { path: packageTests },
    },
    {
      name: 'no-circular',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    exclude: {
      path: '^(\\.amp|\\.next|\\.git|coverage|playwright-report|test-results|node_modules)/',
    },
    doNotFollow: { path: 'node_modules' },
    tsConfig: { fileName: 'tsconfig.json' },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json'],
    },
  },
}
