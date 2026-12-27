# TARS public site

Astro builds the home page, guide and 404 as static HTML. The site uses one stylesheet,
local Latin fonts and small browser scripts. Use Node.js 22.23.4 or a supported newer release.

## Local development

From `site/`:

```sh
npm ci
npm run dev
```

The development server defaults to `http://localhost:4321`. Run `npm run preview` to serve a
production build from `dist/`.

## Guide

Each page is a Markdown file in `src/guide/`. Its name determines the URL. The front matter
(`src/content.config.ts`) supplies the navigation title, heading, description, group and order.
Set `steps: true` for numbered sections with a progress row. Other pages with five or more
second-level headings get a local contents list.

Use one command per `sh` fence; other fences get a copy button without a prompt. Put screenshots
with synthetic data in `src/assets/` and link them as `![Description](../assets/name.webp)`.
The build reads `src/release/tars.json` for the footer and `src/release/android.json` for the
Phone page. The deployment refreshes both files. Nginx sends `/tars.apk` and the addresses in
`scripts/moved.json` to their new place, using `scripts/moved.mjs`.

The tables between HTML comments in `privacy.md` and `reference.md` come from the program. After a
change to a command, a setting or a permission, run this from the repository root:

```sh
UPDATE_GUIDE=1 npx vitest run src/tests/unit/guide.test.ts
```

To take the screenshots again, build the web client first (`npm run build` in the root), then run
`node scripts/screens.mjs`. Every name and message in them is made up.

## Validation

```sh
npm run check
npm run build
node scripts/check-site.mjs
```

The last command uses the web client's Playwright installation. Install it with
`npm ci --prefix ../apps/web --ignore-scripts` if needed. Install Playwright Chromium separately
or set `CHROMIUM_EXECUTABLE_PATH` to a compatible executable. Browser requests are intercepted
and served from the local build only.
