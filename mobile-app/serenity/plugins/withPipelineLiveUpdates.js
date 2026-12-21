const fs = require('fs');
const path = require('path');
const {
    withAndroidManifest,
    withAppBuildGradle,
    withDangerousMod,
    withMainApplication,
} = require('expo/config-plugins');

const KOTLIN_FILES = [
    'PipelineNotificationHelper.kt',
    'SerenityMessagingService.kt',
    'PipelineLiveNotificationModule.kt',
    'PipelineLiveNotificationPackage.kt',
];

const CORE_KTX_DEP = 'implementation("androidx.core:core-ktx:1.17.0")';
const FCM_DEP = 'implementation("com.google.firebase:firebase-messaging:24.0.1")';

function withLiveUpdateManifest(config) {
    return withAndroidManifest(config, (cfg) => {
        const manifest = cfg.modResults.manifest;

        manifest['uses-permission'] = manifest['uses-permission'] || [];
        for (const perm of [
            'android.permission.POST_NOTIFICATIONS',
            'android.permission.POST_PROMOTED_NOTIFICATIONS',
        ]) {
            const exists = manifest['uses-permission'].some((p) => p.$?.['android:name'] === perm);
            if (!exists) {
                manifest['uses-permission'].push({ $: { 'android:name': perm } });
            }
        }

        const app = manifest.application?.[0];
        if (app) {
            app.service = app.service || [];
            const hasService = app.service.some(
                (s) => s.$?.['android:name'] === '.SerenityMessagingService'
            );
            if (!hasService) {
                app.service.push({
                    $: {
                        'android:name': '.SerenityMessagingService',
                        'android:exported': 'false',
                    },
                    'intent-filter': [
                        {
                            $: { 'android:priority': '0' },
                            action: [
                                { $: { 'android:name': 'com.google.firebase.MESSAGING_EVENT' } },
                            ],
                        },
                    ],
                });
            }
        }

        return cfg;
    });
}

function withLiveUpdateGradle(config) {
    return withAppBuildGradle(config, (cfg) => {
        let contents = cfg.modResults.contents;
        const missing = [];
        if (!contents.includes('androidx.core:core-ktx:1.17.0')) missing.push(CORE_KTX_DEP);
        if (!contents.includes('com.google.firebase:firebase-messaging:')) missing.push(FCM_DEP);

        if (missing.length > 0) {
            const anchor = /implementation\((["'])com\.facebook\.react:react-android\1\)/;
            if (anchor.test(contents)) {
                contents = contents.replace(anchor, (m) => `${m}\n    ${missing.join('\n    ')}`);
            } else if (contents.includes('dependencies {')) {
                contents = contents.replace('dependencies {', `dependencies {\n    ${missing.join('\n    ')}`);
            }
        }

        cfg.modResults.contents = contents;
        return cfg;
    });
}

function withLiveUpdateMainApplication(config) {
    return withMainApplication(config, (cfg) => {
        let contents = cfg.modResults.contents;
        if (!contents.includes('PipelineLiveNotificationPackage')) {
            const commentAnchor = '// add(MyReactNativePackage())';
            const applyAnchor = /PackageList\(this\)\.packages\.apply\s*\{/;
            if (contents.includes(commentAnchor)) {
                contents = contents.replace(
                    commentAnchor,
                    `${commentAnchor}\n              add(PipelineLiveNotificationPackage())`
                );
            } else if (applyAnchor.test(contents)) {
                contents = contents.replace(
                    applyAnchor,
                    (m) => `${m}\n              add(PipelineLiveNotificationPackage())`
                );
            }
        }
        cfg.modResults.contents = contents;
        return cfg;
    });
}

function withLiveUpdateKotlinSources(config) {
    return withDangerousMod(config, [
        'android',
        async (cfg) => {
            const projectRoot = cfg.modRequest.projectRoot;
            const srcDir = path.join(projectRoot, 'plugins', 'live-updates', 'android');
            const pkg = cfg.android?.package || 'com.dashboard.app';
            const destDir = path.join(
                cfg.modRequest.platformProjectRoot,
                'app',
                'src',
                'main',
                'java',
                ...pkg.split('.')
            );

            fs.mkdirSync(destDir, { recursive: true });
            for (const file of KOTLIN_FILES) {
                const src = path.join(srcDir, file);
                const dest = path.join(destDir, file);
                if (!fs.existsSync(src)) {
                    throw new Error(`[withPipelineLiveUpdates] Missing Kotlin source: ${src}`);
                }
                let code = fs.readFileSync(src, 'utf8');
                if (pkg !== 'com.dashboard.app') {
                    code = code.replace(/^package com\.dashboard\.app$/m, `package ${pkg}`);
                }
                fs.writeFileSync(dest, code, 'utf8');
            }
            return cfg;
        },
    ]);
}

module.exports = function withPipelineLiveUpdates(config) {
    config = withLiveUpdateManifest(config);
    config = withLiveUpdateGradle(config);
    config = withLiveUpdateMainApplication(config);
    config = withLiveUpdateKotlinSources(config);
    return config;
};
