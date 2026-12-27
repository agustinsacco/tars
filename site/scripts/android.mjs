// Finds the newest Android build that is complete and has the known signer, for /tars.apk and the
// guide. Fails when there is none, so the deployment stops and the live link stays as it is.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const API = 'https://api.github.com/repos/agustinsacco/tars/releases';
const file = new URL('../src/release/android.json', import.meta.url);

/** The details of one GitHub release, or undefined when it is not a build that people can install. */
export function androidBuild(release, signer) {
    const build = Number(/^android-([1-9]\d*)$/.exec(release.tag_name)?.[1]);
    const apk = release.assets?.find(({ name }) => name === 'tars.apk');
    const sha256 = /^sha256:([0-9a-f]{64})$/.exec(apk?.digest ?? '')?.[1];
    if (!build || release.draft || release.prerelease || !sha256 || apk.state !== 'uploaded')
        return;
    if (release.body?.split(/\r?\n/)[0] !== `Android signer SHA-256: ${signer}`) return;
    const url = `https://github.com/agustinsacco/tars/releases/download/android-${build}/tars.apk`;
    if (apk.browser_download_url !== url) return;
    const published = release.published_at.slice(0, 10);
    return { build, published, url, size: apk.size, sha256, signer };
}

export function newestBuild(releases, signer) {
    return releases
        .map((release) => androidBuild(release, signer))
        .filter(Boolean)
        .sort((a, b) => b.build - a.build)[0];
}

async function releases() {
    const token = process.env.GH_TOKEN;
    const all = [];
    for (let page = 1; ; page++) {
        const response = await fetch(`${API}?per_page=100&page=${page}`, {
            headers: {
                Accept: 'application/vnd.github+json',
                ...(token && { Authorization: `Bearer ${token}` })
            },
            signal: AbortSignal.timeout(20_000)
        });
        if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
        const list = await response.json();
        all.push(...list);
        if (list.length < 100) return all;
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const known = JSON.parse(readFileSync(file, 'utf8'));
    const newest = newestBuild(await releases(), known.signer);
    if (!newest) throw new Error('No Android build with the known signer');
    if (newest.build < known.build) throw new Error(`Build ${known.build} is gone from GitHub`);
    writeFileSync(file, `${JSON.stringify(newest, null, 4)}\n`);
    console.log(`Android build ${newest.build}: ${newest.sha256}`);
}
