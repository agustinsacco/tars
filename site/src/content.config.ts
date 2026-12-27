import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';

const guide = defineCollection({
    loader: glob({ base: './src/guide', pattern: '*.md' }),
    schema: z.object({
        title: z.string(),
        heading: z.string(),
        description: z.string(),
        group: z.enum(['Set up', 'Use', 'Know']),
        order: z.number().int().positive(),
        steps: z.boolean().optional()
    })
});

export const collections = { guide };
