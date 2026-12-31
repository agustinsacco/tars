/* global process */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const { expo } = JSON.parse(read('app.json'));
const configure = require('../app.config.js');
const { unsignedRelease, verifiedGradle, darkTheme } = require('../plugins/with-android-shell.cjs');

test('updates install over earlier builds: same package, higher build number', () => {
    const before = process.env.TARS_BUILD_NUMBER;
    try {
        process.env.TARS_BUILD_NUMBER = '40';
        const { android } = configure({ config: expo });
        assert.equal(android.package, 'com.saccolabs.tars');
        assert.equal(android.versionCode, 40);
        assert.equal(android.version, '2-40');
        for (const wrong of ['0', '-1', '1.5', 'x']) {
            process.env.TARS_BUILD_NUMBER = wrong;
            assert.throws(() => configure({ config: expo }));
        }
    } finally {
        if (before === undefined) delete process.env.TARS_BUILD_NUMBER;
        else process.env.TARS_BUILD_NUMBER = before;
    }
});

test('Android can still find what earlier builds saved', () => {
    const source = 'modules/tars-companion/android/src/main/java/com/saccolabs/tars';
    const session = read(`${source}/Session.kt`);
    assert.match(session, /getSharedPreferences\("pairing"/);
    assert.match(session, /alias = "tars\.mobile\.session"/);
    // Scheduled jobs and shown notifications are stored by class name.
    const manifest = read('modules/tars-companion/android/src/main/AndroidManifest.xml');
    for (const name of ['CompanionActivity', 'ReminderJobService', 'PickerProvider'])
        assert.match(manifest, new RegExp(`android:name="com\\.saccolabs\\.tars\\.${name}"`));
});

test('the release build is never signed with a debug key', () => {
    const gradle = `        debug {
            signingConfig signingConfigs.debug
        }
        release {
            // Caution!
            signingConfig signingConfigs.debug
            minifyEnabled false
        }
`;
    const result = unsignedRelease(gradle);
    assert.equal(result.match(/signingConfig /g).length, 1);
    assert.match(result, /release \{\n {12}\/\/ Caution!\n {12}minifyEnabled false/);
    // A changed template must stop the build, not publish a debug-signed app.
    assert.throws(() => unsignedRelease(result), /release signing/);
});

test('the build checks the Gradle download', () => {
    const wrapper =
        'distributionUrl=https\\://services.gradle.org/distributions/gradle-9.4.1-bin.zip\nnetworkTimeout=1\n';
    assert.match(verifiedGradle(wrapper), /^distributionSha256Sum=[0-9a-f]{64}$/m);
    assert.equal(verifiedGradle(verifiedGradle(wrapper)), verifiedGradle(wrapper));
    assert.throws(() => verifiedGradle(wrapper.replace('9.4.1', '9.9.9')), /checksum/);
});

test('native dialogs stay dark on a phone with a light theme', () => {
    const style = { $: { name: 'AppTheme', parent: 'Theme.AppCompat.DayNight.NoActionBar' } };
    darkTheme({ resources: { style: [style] } });
    assert.equal(style.$.parent, 'Theme.AppCompat.NoActionBar');
    assert.throws(() => darkTheme({ resources: {} }), /AppTheme/);
});

test('the app asks for nothing that Expo adds by default', () => {
    for (const permission of [
        'READ_EXTERNAL_STORAGE',
        'SYSTEM_ALERT_WINDOW',
        'VIBRATE',
        'WRITE_EXTERNAL_STORAGE'
    ])
        assert.ok(expo.android.blockedPermissions.includes(`android.permission.${permission}`));
    assert.equal(expo.android.allowBackup, false);
    const [, build] = expo.plugins.find(([name]) => name === 'expo-build-properties');
    assert.equal(build.android.usesCleartextTraffic, false);
    assert.equal(expo.scheme, undefined);
});

test('another app cannot choose what the launcher opens', () => {
    assert.match(read('app/+native-intent.ts'), /redirectSystemPath\(\) \{\s+return '\/';/);
    const [, router] = expo.plugins.find(([name]) => name === 'expo-router');
    assert.equal(router.sitemap, false);
});

test('native code that the launcher never calls stays out of the app', () => {
    const { exclude } = JSON.parse(read('package.json')).expo.autolinking;
    for (const name of exclude)
        for (const file of ['src/Launcher.tsx', 'app/_layout.tsx', 'app/index.tsx'])
            assert.ok(!read(file).includes(name), `${file} uses ${name}`);
});
