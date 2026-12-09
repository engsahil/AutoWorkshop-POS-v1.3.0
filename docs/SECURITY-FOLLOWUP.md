# Dependency audit follow-up (work in progress)

`npm audit` on the baseline lockfile reports 11 affected packages: 2 critical, 2 high and 7 moderate. Package counts are not the number of distinct vulnerabilities. No forced upgrades were performed. A targeted `npm update glob minimatch` did not change the lockfile or audit result.

| Affected package | Severity | Dependency path / suggested action |
| --- | --- | --- |
| vitest | critical | Direct dev dependency. Audit recommends Vitest 5 (major); review Node, Vite and test compatibility. Do not expose its UI server. |
| tinypool | critical | Vitest worker dependency. Audit recommends updating Vitest; verify worker/plugin compatibility. |
| vite | high | Direct dev dependency. Audit recommends Vite 8 (major); review PWA and React plugin compatibility. Restrict dev/preview access. |
| react-router | high | Through react-router-dom; audit recommends React Router 7 (major). Review route behavior and migrations before upgrading. |
| react-router-dom | moderate | Direct runtime dependency affected by react-router; same major-upgrade review. |
| @vitest/mocker | moderate | Through vitest and vite; audit recommends upgrading Vitest. |
| vite-node | moderate | Through vitest and vite; review alongside Vitest/Vite upgrades. |
| esbuild | moderate | Through vite; audit recommends upgrading Vite. Restrict dev server access. |
| glob | moderate | Through vite-plugin-pwa → workbox-build; audit reports a non-forced fix, but targeted update made no change. Review compatible Workbox/glob resolution. |
| minimatch | moderate | Through glob (and other build dependencies); targeted update made no change. Review compatible resolution. |
| workbox-build | moderate | Through vite-plugin-pwa and glob; review compatible Workbox/glob versions and PWA output. |

These are development/build dependencies except the router packages; the audit output alone does not establish exploitability of each advisory in this application's configuration. Do not treat this report as a clean audit. Re-run audit and full regressions after a compatibility-reviewed upgrade.
