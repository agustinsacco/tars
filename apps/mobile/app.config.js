/* global module, process */
// CI numbers each build. Android installs an update only when this number is higher.
module.exports = ({ config }) => {
    const build = Number(process.env.TARS_BUILD_NUMBER ?? 1);
    if (!Number.isSafeInteger(build) || build < 1) throw new Error('Invalid TARS_BUILD_NUMBER');
    return {
        ...config,
        android: { ...config.android, versionCode: build, version: `2-${build}` }
    };
};
