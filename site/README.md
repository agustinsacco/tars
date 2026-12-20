# Tars documentation site

The published documentation is an Astro 7 site with React islands and Tailwind CSS. Markdown routes
live under `src/pages/`; shared navigation and search metadata live in `src/lib/navigation.ts`.

## Local development

Use Node.js 22.23.4 or a supported newer release for Astro. From the repository root:

```bash
npm ci --prefix site
npm run docs:dev
```

The development server defaults to `http://localhost:4321`.

## Production validation

```bash
npm run docs:check
npm run docs:build
npm run preview --prefix site
```

The static output is written to `site/dist/`. The CI validation workflow installs from the site
lockfile, runs the Astro check, and performs the same production build.

## Offline browser QA and screenshots

After building the site, use the companion's Playwright installation (no new site dependencies).
Install Playwright Chromium separately or set `CHROMIUM_EXECUTABLE_PATH` to a compatible executable.
From the repository root:

```bash
npm ci --prefix apps/web --ignore-scripts
node site/scripts/check-site.mjs
```

To regenerate the two landing images, build the private app first. This is not part of the public
site build. All page requests are intercepted; the script loads only local assets and fixed synthetic
responses. The phone view uses the real mobile-mode web UI, not a native APK capture.

```bash
npm run build --prefix apps/web
node site/scripts/screens.mjs
```

Review `public/phone-talk.png` and `public/web-calendar.png` before committing them. Do not use
screenshots from a paired host or real account.

## Add a page

1. Add a Markdown file under the appropriate `src/pages/` directory using `DocLayout.astro`.
2. Add its title, route, summary, and optional search keywords once in `src/lib/navigation.ts`.
3. Link to implemented behavior and state important limitations explicitly.
4. Run the production build and check that the generated route appears in the build output.

## Deployment

Changes to `site/**`, `.infra/tars-docs/**`, or the deployment workflow build a container image tagged
with the Git commit SHA and deploy its immutable registry digest to Kubernetes. The workflow waits
for rollout completion. `latest` is also published for discovery but is not the deployed rollout
identity.
