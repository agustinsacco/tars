/* global module, require */
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const {
    AndroidConfig,
    withAndroidManifest,
    withAndroidStyles,
    withAppBuildGradle,
    withDangerousMod
} = require('expo/config-plugins');

/** The release build stays unsigned. A separate CI job signs it with the TARS key, never a debug key. */
function unsignedRelease(gradle) {
    const signing =
        /^( {8}release \{\n(?: *\/\/[^\n]*\n)*) *signingConfig signingConfigs\.debug\n/m;
    if (!signing.test(gradle))
        throw new Error('Expo changed its Gradle template: check release signing');
    return gradle.replace(signing, '$1');
}

// From https://services.gradle.org/distributions/gradle-<version>-bin.zip.sha256
const GRADLE = {
    version: '9.4.1',
    sha256: '2ab2958f2a1e51120c326cad6f385153bb11ee93b3c216c5fccebfdfbb7ec6cb'
};

/** Gradle runs with full access to the build. Refuse a download that is not the published one. */
function verifiedGradle(properties) {
    const url = `distributionUrl=https\\://services.gradle.org/distributions/gradle-${GRADLE.version}-bin.zip`;
    if (!properties.split('\n').includes(url))
        throw new Error('Expo changed its Gradle version: update the checksum in this plugin');
    const rest = properties
        .split('\n')
        .filter((line) => !line.startsWith('distributionSha256Sum='));
    return `${rest.join('\n').trimEnd()}\ndistributionSha256Sum=${GRADLE.sha256}\n`;
}

/** Dialogs and the first frame are dark, whatever the phone's own theme is. */
function darkTheme(resources) {
    const theme = resources.resources.style?.find((style) => style.$.name === 'AppTheme');
    if (!theme) throw new Error('Expo changed its Android styles: AppTheme is missing');
    theme.$.parent = 'Theme.AppCompat.NoActionBar';
    theme.item = (theme.item ?? []).filter((item) => item.$.name !== 'colorAccent');
    theme.item.push({ $: { name: 'colorAccent' }, _: '#fb923c' });
    return resources;
}

module.exports = (config) => {
    config = withAppBuildGradle(config, (mod) => {
        mod.modResults.contents = unsignedRelease(mod.modResults.contents);
        return mod;
    });
    config = withAndroidStyles(config, (mod) => {
        mod.modResults = darkTheme(mod.modResults);
        return mod;
    });
    config = withDangerousMod(config, [
        'android',
        (mod) => {
            const file = join(
                mod.modRequest.platformProjectRoot,
                'gradle/wrapper/gradle-wrapper.properties'
            );
            writeFileSync(file, verifiedGradle(readFileSync(file, 'utf8')));
            return mod;
        }
    ]);
    return withAndroidManifest(config, (mod) => {
        // The conversation is its own activity above this one. Expo's singleTask would close it
        // whenever the owner comes back through the app icon.
        const main = AndroidConfig.Manifest.getMainActivityOrThrow(mod.modResults);
        main.$['android:launchMode'] = 'singleTop';
        return mod;
    });
};
module.exports.unsignedRelease = unsignedRelease;
module.exports.verifiedGradle = verifiedGradle;
module.exports.darkTheme = darkTheme;
