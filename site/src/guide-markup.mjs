const element = (tagName, properties, children = []) => ({
    type: 'element',
    tagName,
    properties,
    children
});

function progress(steps) {
    const label = element('span', {}, [{ type: 'text', value: `Step 1 of ${steps.length}` }]);
    const links = steps.map(({ slug, text }, i) =>
        element('a', {
            href: `#${slug}`,
            'aria-label': `Step ${i + 1}: ${text}`,
            ...(!i && { 'aria-current': 'step' })
        })
    );
    return element('nav', { className: ['progress'], 'aria-label': 'Step progress' }, [
        label,
        ...links
    ]);
}

export const guideMarkup = {
    name: 'guide-markup',
    element: [
        {
            filter: ['h2', 'h3'],
            visit(node, ctx) {
                const { headings, frontmatter } = ctx.data.astro;
                const { id } = node.properties;
                if (frontmatter.steps && node.tagName === 'h2') {
                    const steps = headings.filter((h) => h.depth === 2);
                    if (id === steps[0].slug) ctx.insertBefore(node, progress(steps));
                }
                const anchor = element('a', { href: `#${id}` }, node.children);
                ctx.replaceNode(node, element(node.tagName, { id }, [anchor]));
            }
        },
        {
            filter: ['table'],
            visit(table, ctx) {
                // Keep column names beside values when Markdown rows stack on phones.
                const parts = (node) => node.children.filter((child) => child.type === 'element');
                const [head, body] = parts(table);
                if (head?.tagName !== 'thead' || body?.tagName !== 'tbody') return;
                const labels = parts(parts(head)[0]).map((cell) => ctx.textContent(cell));
                for (const row of parts(body)) {
                    parts(row).forEach((cell, i) => ctx.setProperty(cell, 'data-title', labels[i]));
                }
            }
        }
    ]
};
