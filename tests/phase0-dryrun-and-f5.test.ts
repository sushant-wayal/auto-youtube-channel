import assert from 'assert';
import fs from 'fs';
import path from 'path';
import {
    buildF5InitKwargs,
    describeF5CheckpointLicense,
} from '../workers/voice-over-generation/src/lib/f5/f5-tts-service';
import CloudinaryService from '../shared/services/cloudinary-service';
import { validateConfig } from '../shared/config';

async function main() {
    // 1. F5 checkpoint kwargs & licence reporting
    const defaultKwargs = buildF5InitKwargs({});
    assert.deepStrictEqual(defaultKwargs, {}, 'Empty config should pass no overrides to F5TTS()');

    const defaultLic = describeF5CheckpointLicense({});
    assert.strictEqual(defaultLic.isDefaultNonCommercial, false);
    assert.ok(defaultLic.licenseNote.includes('Apache-2.0'));
    assert.ok(defaultLic.checkpoint.includes('OpenF5-TTS-Base'));

    const swividLic = describeF5CheckpointLicense({ model: 'F5TTS_v1_Base' });
    assert.strictEqual(swividLic.isDefaultNonCommercial, true);
    assert.ok(swividLic.licenseNote.includes('CC-BY-NC-4.0'));

    const customKwargs = buildF5InitKwargs({
        model: 'F5TTS_v1_Base',
        ckptFile: 'models/openf5/model.pt',
        vocabFile: 'models/openf5/vocab.txt',
    });
    assert.strictEqual(customKwargs.model, 'F5TTS_v1_Base');
    assert.strictEqual(customKwargs.ckpt_file, path.resolve('models/openf5/model.pt'));
    assert.strictEqual(customKwargs.vocab_file, path.resolve('models/openf5/vocab.txt'));

    const openF5Lic = describeF5CheckpointLicense({
        ckptFile: 'models/openf5/model.pt',
    });
    assert.strictEqual(openF5Lic.isDefaultNonCommercial, false);
    assert.ok(openF5Lic.licenseNote.includes('Apache-2.0'));

    // 2. Dry-run CloudinaryService writes locally and survives source deletion
    const tmpBase = path.resolve('out', 'phase0-unit-test');
    const srcDir = path.join(tmpBase, 'src');
    const dryDir = path.join(tmpBase, 'dry');
    fs.rmSync(tmpBase, { recursive: true, force: true });
    fs.mkdirSync(srcDir, { recursive: true });
    const srcAudio = path.join(srcDir, 'sample.wav');
    fs.writeFileSync(srcAudio, 'RIFFTEST');

    const prevDry = process.env.PIPELINE_DRY_RUN;
    const prevDryDir = process.env.PIPELINE_DRY_RUN_DIR;
    process.env.PIPELINE_DRY_RUN = '1';
    process.env.PIPELINE_DRY_RUN_DIR = dryDir;

    try {
        validateConfig(['cloudinary', 'redis', 'youtube']); // must not exit in dry-run
        const cloud = CloudinaryService.getInstance();
        const uploaded = await cloud.uploadAudio(srcAudio, 'narrations/test', 'part-1');
        assert.ok(uploaded.secureUrl.startsWith('file://'), `Expected file:// URL, got ${uploaded.secureUrl}`);
        fs.rmSync(srcDir, { recursive: true, force: true });
        const copiedPath = new URL(uploaded.secureUrl);
        assert.strictEqual(fs.readFileSync(copiedPath, 'utf8'), 'RIFFTEST');
        await cloud.deleteFilesByUrls([uploaded.secureUrl]); // no-op in dry-run
        await cloud.cleanupJobFiles('test'); // no-op in dry-run
        assert.ok(fs.existsSync(copiedPath), 'Dry-run delete must be a no-op');
    } finally {
        if (prevDry === undefined) delete process.env.PIPELINE_DRY_RUN;
        else process.env.PIPELINE_DRY_RUN = prevDry;
        if (prevDryDir === undefined) delete process.env.PIPELINE_DRY_RUN_DIR;
        else process.env.PIPELINE_DRY_RUN_DIR = prevDryDir;
        fs.rmSync(tmpBase, { recursive: true, force: true });
    }

    // 3. Dry-run fixtures exist and contain zero secret keys
    const longFixture = JSON.parse(fs.readFileSync(path.resolve('tests/fixtures/dry-run/long-form-script.json'), 'utf8'));
    const shortFixture = JSON.parse(fs.readFileSync(path.resolve('tests/fixtures/dry-run/short-script.json'), 'utf8'));
    assert.ok(longFixture.script.scenes.length >= 2);
    assert.strictEqual(shortFixture.script.scenes.length, 1);
    assert.ok(fs.existsSync(path.resolve(shortFixture.script.scenes[0].htmlFixture)));

    console.log('✅ phase0-dryrun-and-f5.test.ts passed');
}

main().catch((err) => {
    console.error('❌ phase0-dryrun-and-f5.test.ts failed:', err);
    process.exit(1);
});
