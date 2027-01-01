# Dependency maintenance

Use Node.js 24 LTS, at least 24.22.3, and install the committed dependency graph
with `npm ci`. The `.nvmrc` file identifies the validated baseline. npm rejects
unsupported runtimes, and startup checks the runtime again. Do not run
`npm audit fix --force`, `npm update`, or download a supervisor during startup.
Review dependency changes and commit the resulting lockfile before installation.
Dependabot proposes patch and minor updates within the reviewed major versions.
Major migrations require an explicit compatibility review and the complete
validation sequence; they are not grouped into automatic maintenance pull requests.

The validated Node.js 24.22.3 distribution includes npm 11.19.1, recorded in the
`packageManager` field. The repository explicitly denies the optional install
scripts from `@parcel/watcher` and `mongodb-memory-server`: neither is required by
the explorer runtime or Sass compilation, and the integration test obtains its
isolated MongoDB binary at test execution time. Treat any new unreviewed install
script reported by npm as a failed dependency review; do not approve it blindly.

Run both `npm audit --omit=dev` and `npm audit`. PM2 is a runtime dependency;
development-only audit results must not be used to exclude an active supervisor.
Audit results describe advisories known to the registry at the time of the check,
not a guarantee that the application has no vulnerabilities.

## Compatibility decisions

- The explorer uses Express 4, Mongoose 9 and MongoDB driver 7. The isolated
  integration suite uses mongodb-memory-server 12. Bounded queries use
  `maxTimeMS` on the server and an `AbortSignal` on the client. Integration
  tests check the commands sent by both the native driver and Mongoose's driver.
- The obsolete request client is replaced by an Undici-backed GET adapter for
  market, price and other external HTTP integrations. It supports the options
  used in this repository: URL, JSON, headers, timeout and redirect control.
  Unsupported options fail explicitly. It honours HTTP/HTTPS proxy and
  `no_proxy` environment settings, limits decoded responses to 16 MiB and uses
  a 30-second absolute timeout unless the caller specifies another deadline.
  Core RPC continues to use its separate exact-number transport.
- PM2 is installed locally from the lockfile. The overrides for `js-yaml`
  (4.3.3), `semver` (7.8.6) and `ws` (8.23.4) apply only to its dependency
  tree. Review these pins when updating PM2. Forever commands fail with
  migration instructions; they do not start or stop any service. See the
  [installation guide](../README.md) for the supported operating commands.
- Jasmine 5's `glob` dependency is narrowly overridden to 15.0.21. Its original
  version range includes vulnerable releases. The existing synchronous discovery
  API, patterns and exclusions were checked with the current test runner. Review
  this override when updating Jasmine; do not apply a global glob override.
- Version-pinned browser assets loaded from CDNs carry Subresource Integrity
  hashes and anonymous CORS settings. Recompute and review each hash when changing
  a URL or version. Google reCAPTCHA and hCaptcha scripts are provider-managed,
  dynamic resources and cannot use SRI; they load only when the corresponding
  optional integration is enabled.

## Validation after updates

On an isolated installation, run `npm ci`, both dependency audits, `npm test`,
`npm run test:v4` and the documented real Core integration test. The focused
tests include compressed-request parser errors, proxy subnet trust, external
provider failures, redirects, timeouts, proxy exclusions and supervisor lifecycle.
Compile the distributed themes and inspect the home, rich list, market and
transaction pages on desktop and mobile. Verify activation transitions on the
same explorer process. Keep production data and private test evidence outside
the repository.
