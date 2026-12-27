import { defineConfig } from 'astro/config';
import { satteri, satteriHeadingIdsPlugin } from '@astrojs/markdown-satteri';
import { guideMarkup } from './src/guide-markup.mjs';

export default defineConfig({
    site: 'https://tars.saccolabs.com',
    image: { layout: 'constrained', responsiveStyles: false },
    markdown: {
        syntaxHighlight: false,
        // Resolve Astro's slugs before turning the headings into links.
        processor: satteri({ hastPlugins: [satteriHeadingIdsPlugin(), guideMarkup] })
    }
});
